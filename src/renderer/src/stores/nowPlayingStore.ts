import { create } from 'zustand'

interface NowPlayingState {
  open: boolean
  show(): void
  hide(): void
  toggle(): void
}

/**
 * 全屏播放页（歌词页）是否展开。
 *
 * 放在 store 里而不是 App 的 useState：打开它的入口有两处（点播放栏的曲目信息、
 * 按 Esc/空格以外的键盘操作），而关掉它的入口在它自己内部。做成 store 之后
 * 谁都不必往上抛回调。
 */
export const useNowPlayingStore = create<NowPlayingState>((set, get) => ({
  open: false,
  show: () => set({ open: true }),
  hide: () => set({ open: false }),
  toggle: () => set({ open: !get().open }),
}))