import { create } from 'zustand'
import type { AuthStatus, LoginInput } from '@shared/types'
import { useLibraryStore } from './libraryStore'
import { usePlayerStore } from './playerStore'

interface AuthState {
  status: AuthStatus
  loading: boolean
  error: string | null
  refresh(): Promise<void>
  login(input: LoginInput): Promise<boolean>
  logout(): Promise<void>
  clearError(): void
}

const INITIAL: AuthStatus = {
  loggedIn: false,
  userName: null,
  serverName: null,
  rememberPassword: false,
  savedUsername: null,
}

export const useAuthStore = create<AuthState>((set, get) => ({
  status: INITIAL,
  loading: false,
  error: null,

  async refresh() {
    const status = await window.fnmusic.auth.status()
    set({ status })
  },

  async login(input) {
    set({ loading: true, error: null })
    try {
      const r = await window.fnmusic.auth.login(input)
      if (r.ok) {
        set({ status: r.value, loading: false })
        return true
      }
      set({ error: r.error.message, loading: false })
      return false
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), loading: false })
      return false
    }
  },

  async logout() {
    await window.fnmusic.auth.logout()
    // 音乐库是模块级单例，登出时必须一并清空：否则登出再登录后，
    // 上一个服务器的曲目会先渲染出来，直到新的 loadTracks(1) 返回才被替换。
    useLibraryStore.getState().reset()
    // 播放器同理，而且更刺眼：它还是本任务自己新建的状态。不重置的话，
    // `current` 会活过登出，重新登录后上一会话的曲目连同陈旧的错误信息
    // 一起回到播放栏上。reset() 同时会把引擎停掉、清源（登出后界面上
    // 已经没有能停它的按钮了），并递增代次作废在途的取地址请求。
    usePlayerStore.getState().reset()
    set({ status: INITIAL })
    void get().refresh()
  },

  clearError() {
    set({ error: null })
  },
}))
