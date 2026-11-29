import { create } from 'zustand'
import type { AuthStatus, LoginInput } from '@shared/types'
import { useLibraryStore } from './libraryStore'
import { resetAllPagedLists } from './pagedList'
import { usePlayerStore } from './playerStore'
import { useLyricStore } from './lyricStore'
import { useNowPlayingStore } from './nowPlayingStore'
import { usePlaylistStore } from './playlistStore'
import { useNavStore } from './navStore'
import { useFavoriteStore } from './favoriteStore'
import { useDetailStore } from './detailStore'
import { useDetailPlayAllStore } from './detailPlayAllStore'
import { useNasSaveStore } from './nasSaveStore'

interface AuthState {
  status: AuthStatus
  loading: boolean
  /**
   * 开机中：正在取状态，必要时正在用落盘的凭据自动登录。
   *
   * 这一段必须和「没登录」分开。否则开着「记住登录」的用户每次启动都会先看到
   * 一闪而过的空表单（密码框是空的），再跳进主界面——看起来就像没记住。
   */
  booting: boolean
  error: string | null
  /** 开机状态检查或自动登录的 IPC 异常；与用户手动登录错误分开显示。 */
  bootError: string | null
  boot(): Promise<void>
  refresh(): Promise<void>
  login(input: LoginInput): Promise<boolean>
  logout(): Promise<void>
  clearError(): void
}

const INITIAL: AuthStatus = {
  loggedIn: false,
  sessionId: null,
  userName: null,
  serverName: null,
  rememberPassword: false,
  savedUsername: null,
  savedOrigin: null,
  canAutoLogin: false,
}

const BOOT_ERROR_MESSAGE = '无法检查登录状态，请确认应用连接后重试。'

type AuthOperation = 'boot' | 'login'

// boot 和手动登录会读取或修改同一份认证状态；在它们之间保留一个同步互斥标记，
// 防止重复点击或组件并发调用时，较晚的操作覆盖较早操作的结果。
let authOperation: AuthOperation | null = null

function resetPlaylistSession(): void {
  usePlaylistStore.getState().resetSession()
  useNavStore.getState().closePlaylist()
}

/** 详情导航、可见分页和完整播放请求属于当前认证会话，必须一起作废。 */
function resetDetailSession(): void {
  useDetailPlayAllStore.getState().resetSession()
  useDetailStore.getState().reset()
  useNavStore.getState().closeDetail()
}

function resetSessionNavigation(): void {
  resetPlaylistSession()
  resetDetailSession()
  useNasSaveStore.getState().reset()
}

function sessionChanged(previous: AuthStatus, next: AuthStatus): boolean {
  if (previous.loggedIn !== next.loggedIn) return true
  return previous.loggedIn && previous.sessionId !== next.sessionId
}

export const useAuthStore = create<AuthState>((set, get) => ({
  status: INITIAL,
  loading: false,
  booting: true,
  error: null,
  bootError: null,

  /**
   * 开机流程：取状态 → 有条件地自动登录 → 再取一次状态。
   *
   * 自动登录【只在开机时尝试这一次】（App 的 effect 依赖为空），所以
   * 用户点「退出登录」之后不会被立刻又登回去——那会让退出按钮看起来失灵。
   */
  async boot() {
    if (authOperation !== null || get().loading) return
    authOperation = 'boot'
    const previousStatus = get().status
    let status: AuthStatus | null = null
    let autoLoginError: string | null = null
    try {
      set({ booting: true, bootError: null, error: null })
      status = await window.fnmusic.auth.status()
      if (!status.loggedIn && status.canAutoLogin) {
        const result = await window.fnmusic.auth.autoLogin()
        if (!result.ok && result.error.message !== '没有已保存的登录信息') {
          autoLoginError = `自动登录失败：${result.error.message}`
        }
        status = await window.fnmusic.auth.status()
      }
      // 成功与否都以主进程的状态为准，不拿返回值自己推断。
      if (status.loggedIn) usePlayerStore.getState().setSessionIdentity(status.sessionId)
      else usePlayerStore.getState().setSessionIdentity(null)
      if (sessionChanged(previousStatus, status)) resetSessionNavigation()
      useFavoriteStore.getState().resetSession()
      set({ status, booting: false, error: autoLoginError, bootError: null })
    } catch {
      // status / autoLogin 的 IPC 异常都用固定提示，避免把异常细节带到界面。
      // 若首次 status 已成功，保留它提供的非敏感账号状态与自动登录错误。
      if (status) {
        usePlayerStore.getState().setSessionIdentity(status.loggedIn ? status.sessionId : null)
        if (sessionChanged(previousStatus, status)) resetSessionNavigation()
        useFavoriteStore.getState().resetSession()
        set({ status })
      }
      set({ booting: false, bootError: BOOT_ERROR_MESSAGE, error: autoLoginError })
    } finally {
      authOperation = null
    }
  },

  async refresh() {
    const status = await window.fnmusic.auth.status()
    if (sessionChanged(get().status, status)) {
      resetSessionNavigation()
      resetAllPagedLists()
      useLibraryStore.getState().reset()
      useFavoriteStore.getState().resetSession()
      usePlayerStore.getState().setSessionIdentity(status.loggedIn ? status.sessionId : null)
    }
    set({ status })
  },

  async login(input) {
    if (authOperation !== null || get().loading) return false
    authOperation = 'login'
    try {
      // Invalidate old session requests before IPC login awaits. This prevents a playlist page
      // or whole-playlist load from finishing into the newly authenticated session.
      resetSessionNavigation()
      useFavoriteStore.getState().resetSession()
      usePlayerStore.getState().setSessionIdentity(null)
      usePlayerStore.getState().reset()
      set({ loading: true, error: null })
      const r = await window.fnmusic.auth.login(input)
      if (r.ok) {
        usePlayerStore.getState().setSessionIdentity(r.value.sessionId)
        set({ status: r.value, loading: false, bootError: null })
        return true
      }
      set({ error: r.error.message, loading: false })
      return false
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), loading: false })
      return false
    } finally {
      authOperation = null
    }
  },

  async logout() {
    resetSessionNavigation()
    useFavoriteStore.getState().resetSession()
    usePlayerStore.getState().setSessionIdentity(null)
    await window.fnmusic.auth.logout()
    // 分页列表（曲目 / 收藏 / 历史 / 搜索）是模块级单例，登出时必须一并清空：
    // 否则登出再登录后，上一个服务器的数据会先渲染出来，直到新的 load(1) 返回才被替换。
    // 它们各自注册在 pagedList 的注册表里，一次作废全部，替代手工逐个 reset。
    resetAllPagedLists()
    // 相册 / 艺术家不是分页列表（一次拉 200 行），仍走 libraryStore 自己的 reset。
    useLibraryStore.getState().reset()
    // 播放器同理，而且更刺眼：不重置的话，`current` 会活过登出，
    // 重新登录后上一会话的曲目连同陈旧的错误信息一起回到播放栏上。
    usePlayerStore.getState().reset()
    // 歌词与全屏播放页同理：留着的话，重新登录后一打开播放页就是
    // 上一个会话那首歌的歌词，而播放器里根本没有歌。
    useLyricStore.getState().reset()
    useNowPlayingStore.getState().hide()
    set({ status: INITIAL })
    void get().refresh()
  },

  clearError() {
    set({ error: null })
  },
}))
