import { create } from 'zustand'

interface FavoriteState {
  overrides: Record<string, boolean>
  pending: Record<string, boolean>
  errors: Record<string, string>
  setFavorite(guid: string, favorite: boolean): Promise<boolean>
  resetSession(): void
}

let sessionGeneration = 0

export const useFavoriteStore = create<FavoriteState>((set, get) => ({
  overrides: {},
  pending: {},
  errors: {},

  async setFavorite(guid, favorite) {
    if (get().pending[guid]) return false
    const generation = sessionGeneration
    set((state) => ({
      pending: { ...state.pending, [guid]: true },
      errors: Object.fromEntries(Object.entries(state.errors).filter(([key]) => key !== guid)),
    }))

    try {
      const result = await window.fnmusic.library.setFavorite(guid, favorite)
      if (generation !== sessionGeneration) return false
      if (!result.ok) {
        const message = result.error.kind === 'network'
          ? `收藏结果未确认：${result.error.message}。请刷新收藏列表后再试。`
          : `收藏失败：${result.error.message}`
        set((state) => ({ errors: { ...state.errors, [guid]: message } }))
        return false
      }

      set((state) => ({ overrides: { ...state.overrides, [guid]: favorite } }))
      return true
    } catch (error) {
      if (generation !== sessionGeneration) return false
      set((state) => ({
        errors: {
          ...state.errors,
          [guid]: `收藏结果未确认：${error instanceof Error ? error.message : String(error)}。请刷新收藏列表后再试。`,
        },
      }))
      return false
    } finally {
      if (generation === sessionGeneration) {
        set((state) => ({ pending: Object.fromEntries(Object.entries(state.pending).filter(([key]) => key !== guid)) }))
      }
    }
  },

  resetSession() {
    sessionGeneration += 1
    set({ overrides: {}, pending: {}, errors: {} })
  },
}))
