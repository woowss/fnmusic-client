import { create } from 'zustand'

/**
 * 内容区的分区。
 *
 * `search` 是【目的地而不是数据源】：搜索框提交后把分区切到这里，
 * 结果由 searchPaged 这个独立的列表承载。没有它，搜索结果只能挂在
 * 「全部曲目」那一栏上，与用户真正的曲库混在一起。
 */
export type NavSection = 'tracks' | 'albums' | 'artists' | 'favorites' | 'history' | 'search'

interface NavState {
  section: NavSection
  setSection(section: NavSection): void
}

export const useNavStore = create<NavState>((set) => ({
  section: 'tracks',
  setSection: (section) => set({ section }),
}))
