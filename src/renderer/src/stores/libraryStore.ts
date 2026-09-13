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

const INITIAL = {
  tracks: [] as Track[],
  tracksTotal: 0,
  tracksLoading: false,
  lastPage: 0,
  albums: [] as Album[],
  artists: [] as Artist[],
  error: null as string | null,
}

export const useLibraryStore = create<LibraryState>((set, get) => ({
  ...INITIAL,

  async loadTracks(page = 1) {
    // 在途守卫：同一个 tick 内连点两次「加载更多」时，两次调用都会通过
    // 「还有下一页」的判断，各自把第 N 页追加一遍。loading 在 await 之前就置位，
    // 因此第二次调用必被拦下。
    if (get().tracksLoading) return
    set({ tracksLoading: true, error: null })
    const r = await window.fnmusic.library.tracks(page, PAGE_SIZE)
    if (r.ok) {
      // 第 1 页是「重新开始」，其余页是「往后追加」。
      // 一律追加会让换库 / 重载后列表越滚越长，一律覆盖则翻页只能看到最后一页。
      const merged = page === 1 ? r.value.list : [...get().tracks, ...r.value.list]
      set({ tracks: merged, tracksTotal: r.value.total, lastPage: page, tracksLoading: false })
    } else {
      set({ error: r.error.message, tracksLoading: false })
    }
  },

  async loadAlbums() {
    const r = await window.fnmusic.library.albums(1, 200)
    if (r.ok) set({ albums: r.value.list })
    else set({ error: r.error.message })
  },

  async loadArtists() {
    const r = await window.fnmusic.library.artists(1, 200)
    if (r.ok) set({ artists: r.value.list })
    else set({ error: r.error.message })
  },

  /**
   * 清空到「刚启动」的状态。
   *
   * 这是模块级单例：登出再登录（Task 11 的侧边栏）时若不重置，
   * **上一个服务器的曲目会先渲染出来**，直到新的 loadTracks(1) 返回才被替换。
   */
  reset() {
    set({ ...INITIAL })
  },
}))
