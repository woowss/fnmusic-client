import { create } from 'zustand'
import type { Album, Artist, Track } from '@shared/types'

/**
 * 每页条数。
 * 导出而不是写死在视图里：真实曲库有 1066 首，翻页步长必须与
 * 「加载更多」算下一页页码的口径一致，两处各写一个 100 迟早会错位。
 */
export const PAGE_SIZE = 100

interface LibraryState {
  tracks: Track[]
  tracksTotal: number
  tracksLoading: boolean
  /**
   * 已成功加载到的页码，下一页 = lastPage + 1。
   *
   * 不能从 `Math.floor(tracks.length / PAGE_SIZE) + 1` 推算：那只在「每页都恰好
   * 返回 PAGE_SIZE 行」时成立。某页少返（权限过滤、曲目被删、accessStatus 过滤）
   * 时算术会重算出同一个页码，把这一页再追加一遍——重复行、重复 key={t.guid}、
   * 重复序号，渲染结果还与 tracksTotal 对不上。页码是「请求过什么」的事实，
   * 只能由发起请求的这一层记下来。
   */
  lastPage: number
  albums: Album[]
  albumsLoading: boolean
  artists: Artist[]
  artistsLoading: boolean
  /**
   * 每个资源**各有一个**错误槽位，而不是共用一个 `error`。
   *
   * 共用一个槽位时会出三种错，第三种最致命：
   * 1. 「专辑加载成功」也会显示加载失败——`loadAlbums` 不清 `error`，
   *    冷启动 NAS 不可达置位后，NAS 恢复也永远擦不掉；
   * 2. 曲目表会弹出**专辑**的错误，而它的「重试」打的是 `loadTracks`，
   *    清了专辑的错误却没有重试专辑；
   * 3. 只要 `/track/list` 坏掉，专辑与艺术家两页就**永远进不去**（重启也一样），
   *    因为两个视图读的是同一个槽位。反过来，任何一次后来的曲目失败
   *    （比如「加载更多」翻页失败）都会把已经渲染好的专辑网格替换成错误页。
   *
   * 槽位分开之后，「谁失败谁置位、谁重试谁清空」是各自两条不相交的路径。
   */
  tracksError: string | null
  albumsError: string | null
  artistsError: string | null
  loadTracks(page?: number): Promise<void>
  loadAlbums(): Promise<void>
  loadArtists(): Promise<void>
  reset(): void
}

/** 状态里「纯数据」的那一半，函数另算。 */
type LibraryData = Omit<LibraryState, 'loadTracks' | 'loadAlbums' | 'loadArtists' | 'reset'>

/**
 * 造一份全新的初始状态。
 *
 * 必须是函数而不是模块级常量：常量会让 `tracks`/`albums`/`artists` 在
 * 启动态与每一次 `reset()` 之间共用同一批数组实例。今天安全（只整体替换、
 * 从不原地改），但只要将来有人写一句 `tracks.push(...)`，
 * 就会把那份常量永久污染，此后每次 reset 都会带出脏数据。
 */
function freshState(): LibraryData {
  return {
    tracks: [],
    tracksTotal: 0,
    tracksLoading: false,
    lastPage: 0,
    albums: [],
    albumsLoading: false,
    artists: [],
    artistsLoading: false,
    tracksError: null,
    albumsError: null,
    artistsError: null,
  }
}

/**
 * 登录态代次。`reset()` 递增；请求落地前比对自己出发时的代次，不符即丢弃。
 *
 * 为什么在途守卫（tracksLoading）挡不住：`reset()` 恰好会把 tracksLoading 清成 false，
 * 于是「上一个服务器的请求还在飞」这件事在状态里完全看不到了。
 * 场景：对服务器 A 的第 2 页请求还在飞，用户登出（reset）再登入 B；
 * B 的第 1 页先到（100 行、lastPage = 1），随后 A 的第 2 页响应走**追加**分支——
 * 200 行里第 101–200 行是 A 的歌，lastPage 变成 2，而 A 的第 1 页永远缺失；
 * 若 A 的响应先到，就是「登出后仍渲染上一个服务器的曲目」。
 */
let generation = 0

/**
 * 被在途守卫丢弃的「重新开始」（第 1 页）请求，见 `loadTracks` 的开头。
 *
 * 为什么放模块级而不是状态里：它是「请求层」的事实（还有一件事没做），
 * 不该让任何视图订阅它，重渲染一次也不会改变它。`reset()` 会清掉它——
 * 换会话之后补发旧会话的「重新开始」是没有意义的。
 */
let pendingRestart = false

export const useLibraryStore = create<LibraryState>((set, get) => ({
  ...freshState(),

  async loadTracks(page = 1) {
    // 在途守卫：同一个 tick 内连点两次「加载更多」时，两次调用都会通过
    // 「还有下一页」的判断，各自把第 N 页追加一遍。loading 在 await 之前就置位，
    // 因此第二次调用必被拦下。
    //
    // 但被丢弃的不全是重复点击：视图重挂载时发的是 `loadTracks(1)`（「重新开始」），
    // 它被丢弃就意味着**用户切回「全部曲目」后仍停在原来的第 N 页**
    // （场景：点「加载更多」→ 立刻切到「专辑」→ 很快切回来）。
    // 不产生重复行，但回到第 1 页是这次切换的语义，所以记下来，等
    // 在飞的那次落地后再补发一次——只记一个布尔量：
    // 「重新开始」是覆盖语义，补发两次与一次等价。
    if (get().tracksLoading) {
      if (page === 1) pendingRestart = true
      return
    }
    // 我这次就是最新的请求：之前记下的「重新开始」由我（或即将由我）完成。
    pendingRestart = false
    const gen = generation
    set({ tracksLoading: true, tracksError: null })
    try {
      const r = await window.fnmusic.library.tracks(page, PAGE_SIZE)
      // 先比代次再动状态。丢弃分支**不能**碰 tracksLoading：
      // 那是新登录态那次请求的 loading，被这里清掉就再也回不来了。
      if (gen !== generation) return
      if (r.ok) {
        // 第 1 页是「重新开始」，其余页是「往后追加」。
        // 一律追加会让换库 / 重载后列表越滚越长，一律覆盖则翻页只能看到最后一页。
        const merged = page === 1 ? r.value.list : [...get().tracks, ...r.value.list]
        set({ tracks: merged, tracksTotal: r.value.total, lastPage: page, tracksLoading: false })
      } else {
        set({ tracksError: r.error.message, tracksLoading: false })
      }
    } catch (err) {
      if (gen !== generation) return
      // invoke 被拒（主进程 handler 抛了、通道没了）时若不复位 loading，
      // 它会永远停在 true：「加载更多」永久隐藏，且在在途守卫下后续每次加载都被挡，
      // 屏幕上还不显示任何错误——用户既不知道出了什么事，也点不动。
      set({ tracksError: err instanceof Error ? err.message : String(err), tracksLoading: false })
    } finally {
      // 代次不符时说明这是上一个会话的响应，补发的意义已经没有了
      // （`reset()` 也会把 pendingRestart 清掉，这里是第二道保险）。
      if (gen === generation && pendingRestart) {
        pendingRestart = false
        // 此刻 tracksLoading 已在上面两条分支里复位，这次一定不会被守卫挡下。
        void get().loadTracks(1)
      }
    }
  },

  /**
   * 相册 / 艺术家与曲目共用同一个代次。
   *
   * 今天全仓没有调用点，但 Task 11 的侧边栏就是第一个：它一挂载就会开始拉数据，
   * 而它同样跑在「登出 → reset() → 登入下一个服务器」这条路上。
   * 少了下面这处代次比对，上一个服务器的响应落地时照样会覆盖新会话的 albums/artists
   * ——R9 为 tracks 修好的「陈旧响应污染」会原封不动地在这两个字段上重演。
   *
   * try/catch 的理由同 loadTracks：invoke 被拒时不处理会留下一个既不显示数据、
   * 也不显示错误的空洞（且这里没有 loading 开关来自证）。
   */
  async loadAlbums() {
    const gen = generation
    // 与 loadTracks 一致：请求出发时就清掉自己那一格错误，并置位自己的 loading。
    // 少了这一步，「重试」会先被自己的旧错误挡住（视图按 error 短路），
    // 空曲库也分不出「还没加载」和「加载完了但是空的」。
    set({ albumsLoading: true, albumsError: null })
    try {
      const r = await window.fnmusic.library.albums(1, 200)
      if (gen !== generation) return
      if (r.ok) set({ albums: r.value.list, albumsLoading: false })
      else set({ albumsError: r.error.message, albumsLoading: false })
    } catch (err) {
      if (gen !== generation) return
      set({
        albumsError: err instanceof Error ? err.message : String(err),
        albumsLoading: false,
      })
    }
  },

  async loadArtists() {
    const gen = generation
    set({ artistsLoading: true, artistsError: null })
    try {
      const r = await window.fnmusic.library.artists(1, 200)
      if (gen !== generation) return
      if (r.ok) set({ artists: r.value.list, artistsLoading: false })
      else set({ artistsError: r.error.message, artistsLoading: false })
    } catch (err) {
      if (gen !== generation) return
      set({
        artistsError: err instanceof Error ? err.message : String(err),
        artistsLoading: false,
      })
    }
  },

  /**
   * 清空到「刚启动」的状态。
   *
   * 这是模块级单例：登出再登录（Task 11 的侧边栏）时若不重置，
   * **上一个服务器的曲目会先渲染出来**，直到新的 loadTracks(1) 返回才被替换。
   *
   * 同时递增代次：已经飞出去、还没落地的请求全部作废。
   * 待补发的「重新开始」一并作废：它是上一个会话留下的意图。
   */
  reset() {
    generation += 1
    pendingRestart = false
    set(freshState())
  },
}))
