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
  artists: Artist[]
  error: string | null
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
    artists: [],
    error: null,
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

export const useLibraryStore = create<LibraryState>((set, get) => ({
  ...freshState(),

  async loadTracks(page = 1) {
    // 在途守卫：同一个 tick 内连点两次「加载更多」时，两次调用都会通过
    // 「还有下一页」的判断，各自把第 N 页追加一遍。loading 在 await 之前就置位，
    // 因此第二次调用必被拦下。
    if (get().tracksLoading) return
    const gen = generation
    set({ tracksLoading: true, error: null })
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
        set({ error: r.error.message, tracksLoading: false })
      }
    } catch (err) {
      if (gen !== generation) return
      // invoke 被拒（主进程 handler 抛了、通道没了）时若不复位 loading，
      // 它会永远停在 true：「加载更多」永久隐藏，且在在途守卫下后续每次加载都被挡，
      // 屏幕上还不显示任何错误——用户既不知道出了什么事，也点不动。
      set({ error: err instanceof Error ? err.message : String(err), tracksLoading: false })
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
    try {
      const r = await window.fnmusic.library.albums(1, 200)
      if (gen !== generation) return
      if (r.ok) set({ albums: r.value.list })
      else set({ error: r.error.message })
    } catch (err) {
      if (gen !== generation) return
      set({ error: err instanceof Error ? err.message : String(err) })
    }
  },

  async loadArtists() {
    const gen = generation
    try {
      const r = await window.fnmusic.library.artists(1, 200)
      if (gen !== generation) return
      if (r.ok) set({ artists: r.value.list })
      else set({ error: r.error.message })
    } catch (err) {
      if (gen !== generation) return
      set({ error: err instanceof Error ? err.message : String(err) })
    }
  },

  /**
   * 清空到「刚启动」的状态。
   *
   * 这是模块级单例：登出再登录（Task 11 的侧边栏）时若不重置，
   * **上一个服务器的曲目会先渲染出来**，直到新的 loadTracks(1) 返回才被替换。
   *
   * 同时递增代次：已经飞出去、还没落地的请求全部作废。
   */
  reset() {
    generation += 1
    set(freshState())
  },
}))
