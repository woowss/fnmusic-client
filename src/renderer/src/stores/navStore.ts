import { create } from 'zustand'
import type { DetailTarget, Playlist } from '@shared/types'

/**
 * 内容区的分区。
 *
 * `search` 是【目的地而不是数据源】：搜索框提交后把分区切到这里，
 * 结果由 searchPaged 这个独立的列表承载。没有它，搜索结果只能挂在
 * 「全部曲目」那一栏上，与用户真正的曲库混在一起。
 */
export type NavSection = 'tracks' | 'albums' | 'artists' | 'favorites' | 'history' | 'search' | 'playlists' | 'nas-save' | 'local-pipe'

interface NavState {
  section: NavSection
  /** 当前打开的歌单。关闭或切换栏目时清空，GUID 保持服务端返回的原样。 */
  playlistTarget: Playlist | null
  /**
   * 非空时内容区显示的是**详情**（某个专辑 / 歌手下的曲目），而不是网格本身。
   *
   * 点开一张专辑时侧边栏的高亮必须留在「专辑」上（官方就是这样），
   * 所以这不是「换了分区」，而是同一分区里下沉了一层。
   * `setSection` 会把它清掉——点侧边栏 = 回到那一栏的顶层。
   */
  detail: DetailTarget | null
  setSection(section: NavSection): void
  openDetail(target: DetailTarget): void
  closeDetail(): void
  openPlaylist(target: Playlist): void
  closePlaylist(): void
}

export const useNavStore = create<NavState>((set) => ({
  section: 'tracks',
  playlistTarget: null,
  detail: null,
  setSection: (section) => set({ section, detail: null, playlistTarget: null }),
  openDetail: (detail) => set({ detail, playlistTarget: null }),
  closeDetail: () => set({ detail: null }),
  openPlaylist: (playlistTarget) => set({ section: 'playlists', detail: null, playlistTarget }),
  closePlaylist: () => set({ playlistTarget: null }),
}))
