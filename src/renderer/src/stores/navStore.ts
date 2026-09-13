import { create } from 'zustand'

export type NavSection = 'tracks' | 'albums' | 'artists' | 'favorites' | 'history'

interface NavState {
  section: NavSection
  setSection(section: NavSection): void
}

export const useNavStore = create<NavState>((set) => ({
  section: 'tracks',
  setSection: (section) => set({ section }),
}))
