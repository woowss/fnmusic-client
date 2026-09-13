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
  albums: Album[]
  artists: Artist[]
  error: string | null
  loadTracks(page?: number): Promise<void>
  loadAlbums(): Promise<void>
  loadArtists(): Promise<void>
}

export const useLibraryStore = create<LibraryState>((set, get) => ({
  tracks: [],
  tracksTotal: 0,
  tracksLoading: false,
  albums: [],
  artists: [],
  error: null,

  async loadTracks(page = 1) {
    set({ tracksLoading: true, error: null })
    const r = await window.fnmusic.library.tracks(page, PAGE_SIZE)
    if (r.ok) {
      // 第 1 页是「重新开始」，其余页是「往后追加」。
      // 一律追加会让换库 / 重载后列表越滚越长，一律覆盖则翻页只能看到最后一页。
      const merged = page === 1 ? r.value.list : [...get().tracks, ...r.value.list]
      set({ tracks: merged, tracksTotal: r.value.total, tracksLoading: false })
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
}))
