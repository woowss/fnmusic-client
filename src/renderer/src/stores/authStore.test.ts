import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuthStatus, DetailTarget, Track } from '@shared/types'
import { useAuthStore } from './authStore'
import { useDetailStore } from './detailStore'
import { useNasSaveStore } from './nasSaveStore'
import { useNavStore } from './navStore'
import { usePlayerStore } from './playerStore'

const loggedOut: AuthStatus = {
  loggedIn: false, sessionId: null, userName: null, serverName: null,
  rememberPassword: false, savedUsername: null, savedOrigin: null, canAutoLogin: false,
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20 && !predicate(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  expect(predicate()).toBe(true)
}

const loginInput = {
  origin: 'http://127.0.0.1', accessCode: '', username: 'test-user', password: 'test-password', rememberPassword: false,
}

const loggedInA: AuthStatus = { ...loggedOut, loggedIn: true, sessionId: 'session-a', userName: 'A' }
const loggedInB: AuthStatus = { ...loggedOut, loggedIn: true, sessionId: 'session-b', userName: 'B' }
const albumA: DetailTarget = { kind: 'album', guid: 'album-a', name: '专辑 A', coverId: 'cover-a' }

function detailTrack(): Track {
  return {
    guid: 'detail-track', title: '详情曲目', coverId: null, year: null, discNo: null, trackNo: 1,
    isrc: null, duration: 1000, isCue: false, createdAt: 1, updatedAt: 1, album: null, artists: [], genres: [],
    audioSpec: { bitDepth: 0, sampleRate: 0, channel: 0, bitrate: 0, codec: '', container: '', duration: 1000, format: '', path: '', size: 0 },
    isFavorite: false,
  }
}

afterEach(() => {
  useAuthStore.setState({ status: loggedOut, loading: false, booting: true, error: null, bootError: null })
  useDetailStore.getState().reset()
  useNasSaveStore.getState().reset()
  useNavStore.getState().closeDetail()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('开机自动登录反馈', () => {
  it('status IPC 失败时显示固定启动错误，重试成功后清除错误并应用状态', async () => {
    const status = vi.fn()
      .mockRejectedValueOnce(new Error('private IPC detail'))
      .mockResolvedValueOnce(loggedOut)
    vi.stubGlobal('window', { fnmusic: { auth: { status, autoLogin: vi.fn() } } })

    await useAuthStore.getState().boot()

    expect(useAuthStore.getState()).toMatchObject({
      booting: false,
      bootError: '无法检查登录状态，请确认应用连接后重试。',
      error: null,
    })
    expect(useAuthStore.getState().bootError).not.toContain('private IPC detail')

    await useAuthStore.getState().boot()

    expect(status).toHaveBeenCalledTimes(2)
    expect(useAuthStore.getState()).toMatchObject({ booting: false, bootError: null, status: loggedOut })
  })

  it('连续启动检查失败后仍能再次重试', async () => {
    const status = vi.fn()
      .mockRejectedValueOnce(new Error('first'))
      .mockRejectedValueOnce(new Error('second'))
      .mockResolvedValueOnce(loggedOut)
    vi.stubGlobal('window', { fnmusic: { auth: { status, autoLogin: vi.fn() } } })

    await useAuthStore.getState().boot()
    await useAuthStore.getState().boot()

    expect(useAuthStore.getState()).toMatchObject({ booting: false, bootError: '无法检查登录状态，请确认应用连接后重试。' })

    await useAuthStore.getState().boot()

    expect(status).toHaveBeenCalledTimes(3)
    expect(useAuthStore.getState()).toMatchObject({ booting: false, bootError: null, status: loggedOut })
  })

  it('autoLogin IPC rejection 使用启动错误，不暴露异常详情', async () => {
    const withCredentials = { ...loggedOut, canAutoLogin: true, rememberPassword: true }
    const status = vi.fn().mockResolvedValue(withCredentials)
    const autoLogin = vi.fn().mockRejectedValue(new Error('private auth rejection'))
    vi.stubGlobal('window', { fnmusic: { auth: { status, autoLogin } } })

    await useAuthStore.getState().boot()

    expect(useAuthStore.getState()).toMatchObject({
      status: withCredentials,
      booting: false,
      bootError: '无法检查登录状态，请确认应用连接后重试。',
      error: null,
    })
    expect(useAuthStore.getState().bootError).not.toContain('private auth rejection')
  })

  it('自动登录返回失败后，第二次 status IPC rejection 保留登录失败语义并提示重试', async () => {
    const withCredentials = { ...loggedOut, canAutoLogin: true, rememberPassword: true }
    const status = vi.fn()
      .mockResolvedValueOnce(withCredentials)
      .mockRejectedValueOnce(new Error('private status detail'))
    const autoLogin = vi.fn().mockResolvedValue({
      ok: false,
      error: { kind: 'server', code: 100001, status: 200, message: '密码错误' },
    })
    vi.stubGlobal('window', { fnmusic: { auth: { status, autoLogin } } })

    await useAuthStore.getState().boot()

    expect(useAuthStore.getState()).toMatchObject({
      status: withCredentials,
      booting: false,
      bootError: '无法检查登录状态，请确认应用连接后重试。',
      error: '自动登录失败：密码错误',
    })
  })

  it('没有已保存凭据时安静显示登录表单，不伪报自动登录错误', async () => {
    const status = vi.fn().mockResolvedValue(loggedOut)
    const autoLogin = vi.fn()
    vi.stubGlobal('window', { fnmusic: { auth: { status, autoLogin } } })

    await useAuthStore.getState().boot()

    expect(autoLogin).not.toHaveBeenCalled()
    expect(useAuthStore.getState()).toMatchObject({ booting: false, bootError: null, error: null, status: loggedOut })
  })

  it('已保存凭据的自动登录失败时，在登录表单状态中留下明确错误', async () => {
    const statusWithCredentials = { ...loggedOut, canAutoLogin: true, rememberPassword: true }
    const status = vi.fn()
      .mockResolvedValueOnce(statusWithCredentials)
      .mockResolvedValueOnce(statusWithCredentials)
    const autoLogin = vi.fn().mockResolvedValue({
      ok: false,
      error: { kind: 'server', code: 100001, status: 200, message: '密码错误' },
    })
    vi.stubGlobal('window', { fnmusic: { auth: { status, autoLogin } } })

    await useAuthStore.getState().boot()

    expect(autoLogin).toHaveBeenCalledTimes(1)
    expect(useAuthStore.getState().booting).toBe(false)
    expect(useAuthStore.getState().error).toBe('自动登录失败：密码错误')
    expect(useAuthStore.getState().bootError).toBeNull()
  })

  it('输入时清理普通登录错误不会清除启动检查错误', () => {
    useAuthStore.setState({ error: '登录失败', bootError: '无法检查登录状态，请确认应用连接后重试。' })

    useAuthStore.getState().clearError()

    expect(useAuthStore.getState()).toMatchObject({ error: null, bootError: '无法检查登录状态，请确认应用连接后重试。' })
  })

  it('手动登录成功后清除旧启动检查错误', async () => {
    const loggedIn: AuthStatus = {
      ...loggedOut,
      loggedIn: true,
      sessionId: 'session-1',
      userName: 'test-user',
      serverName: 'test-server',
    }
    const login = vi.fn().mockResolvedValue({ ok: true, value: loggedIn })
    vi.stubGlobal('window', { fnmusic: { auth: { login } } })
    useAuthStore.setState({ bootError: '无法检查登录状态，请确认应用连接后重试。' })

    const succeeded = await useAuthStore.getState().login({
      origin: 'http://127.0.0.1', accessCode: '', username: 'test-user', password: 'test-password', rememberPassword: false,
    })

    expect(succeeded).toBe(true)
    expect(useAuthStore.getState()).toMatchObject({ status: loggedIn, loading: false, bootError: null })
  })
})

describe('boot 与手动登录互斥', () => {
  it('登录 IPC pending 时 boot 不清提示状态，也不发送 status IPC', async () => {
    const loginGate = deferred<unknown>()
    const login = vi.fn().mockReturnValue(loginGate.promise)
    const status = vi.fn()
    vi.stubGlobal('window', { fnmusic: { auth: { login, status } } })
    useAuthStore.setState({ booting: false, status: loggedOut })

    const loginPromise = useAuthStore.getState().login(loginInput)
    expect(useAuthStore.getState().loading).toBe(true)
    useAuthStore.setState({ error: '保留登录提示', bootError: '保留启动提示' })

    await useAuthStore.getState().boot()

    expect(status).not.toHaveBeenCalled()
    expect(useAuthStore.getState()).toMatchObject({
      status: loggedOut,
      loading: true,
      booting: false,
      error: '保留登录提示',
      bootError: '保留启动提示',
    })

    loginGate.resolve({ ok: false, error: { message: '手动登录失败' } })
    await expect(loginPromise).resolves.toBe(false)
    expect(useAuthStore.getState()).toMatchObject({ loading: false, error: '手动登录失败' })
  })

  it('boot IPC pending 时 login 返回 false，不重置认证状态或发送 login IPC', async () => {
    const statusGate = deferred<AuthStatus>()
    const status = vi.fn().mockReturnValue(statusGate.promise)
    const login = vi.fn()
    vi.stubGlobal('window', { fnmusic: { auth: { status, login } } })

    const bootPromise = useAuthStore.getState().boot()
    expect(status).toHaveBeenCalledTimes(1)
    const preservedStatus: AuthStatus = {
      ...loggedOut,
      loggedIn: true,
      sessionId: 'preserved-session',
      userName: 'preserved-user',
    }
    useAuthStore.setState({ status: preservedStatus, error: '保留登录提示', bootError: '保留启动提示' })

    await expect(useAuthStore.getState().login(loginInput)).resolves.toBe(false)

    expect(login).not.toHaveBeenCalled()
    expect(useAuthStore.getState()).toMatchObject({
      status: preservedStatus,
      loading: false,
      booting: true,
      error: '保留登录提示',
      bootError: '保留启动提示',
    })

    statusGate.resolve(loggedOut)
    await bootPromise
    expect(useAuthStore.getState()).toMatchObject({ booting: false, status: loggedOut })
  })

  it('重复 boot 在第一次完成前不清提示状态或重复请求', async () => {
    const statusGate = deferred<AuthStatus>()
    const status = vi.fn().mockReturnValue(statusGate.promise)
    vi.stubGlobal('window', { fnmusic: { auth: { status } } })

    const firstBoot = useAuthStore.getState().boot()
    expect(status).toHaveBeenCalledTimes(1)
    useAuthStore.setState({ error: '保留登录提示', bootError: '保留启动提示' })

    await useAuthStore.getState().boot()

    expect(status).toHaveBeenCalledTimes(1)
    expect(useAuthStore.getState()).toMatchObject({
      booting: true,
      error: '保留登录提示',
      bootError: '保留启动提示',
    })

    statusGate.resolve(loggedOut)
    await firstBoot
    expect(useAuthStore.getState()).toMatchObject({ booting: false, status: loggedOut })
  })

  it('重复 login 在第一次完成前不重置播放器或重复请求', async () => {
    const loginGate = deferred<unknown>()
    const login = vi.fn().mockReturnValue(loginGate.promise)
    vi.stubGlobal('window', { fnmusic: { auth: { login } } })
    useAuthStore.setState({ booting: false, status: loggedOut })
    const playerReset = vi.spyOn(usePlayerStore.getState(), 'reset')

    const firstLogin = useAuthStore.getState().login(loginInput)
    expect(login).toHaveBeenCalledTimes(1)
    expect(playerReset).toHaveBeenCalledTimes(1)
    const preservedStatus: AuthStatus = {
      ...loggedOut,
      loggedIn: true,
      sessionId: 'preserved-session',
      userName: 'preserved-user',
    }
    useAuthStore.setState({ status: preservedStatus, error: '保留登录提示', bootError: '保留启动提示' })

    await expect(useAuthStore.getState().login(loginInput)).resolves.toBe(false)

    expect(login).toHaveBeenCalledTimes(1)
    expect(playerReset).toHaveBeenCalledTimes(1)
    expect(useAuthStore.getState()).toMatchObject({
      status: preservedStatus,
      loading: true,
      booting: false,
      error: '保留登录提示',
      bootError: '保留启动提示',
    })

    loginGate.resolve({ ok: false, error: { message: '手动登录失败' } })
    await expect(firstLogin).resolves.toBe(false)
    expect(useAuthStore.getState()).toMatchObject({ loading: false, error: '手动登录失败' })
  })

  it('boot IPC rejection 后释放互斥标记，可再次重试成功', async () => {
    const firstStatus = deferred<AuthStatus>()
    const status = vi.fn()
      .mockReturnValueOnce(firstStatus.promise)
      .mockResolvedValueOnce(loggedOut)
    vi.stubGlobal('window', { fnmusic: { auth: { status } } })

    const failedBoot = useAuthStore.getState().boot()
    firstStatus.reject(new Error('private status rejection'))
    await failedBoot
    expect(useAuthStore.getState()).toMatchObject({
      booting: false,
      bootError: '无法检查登录状态，请确认应用连接后重试。',
    })

    await useAuthStore.getState().boot()

    expect(status).toHaveBeenCalledTimes(2)
    expect(useAuthStore.getState()).toMatchObject({ booting: false, bootError: null, status: loggedOut })
  })

  it('登录失败后释放互斥标记，可再次手动登录成功', async () => {
    const firstLogin = deferred<unknown>()
    const loggedIn: AuthStatus = {
      ...loggedOut,
      loggedIn: true,
      sessionId: 'session-1',
      userName: 'test-user',
      serverName: 'test-server',
    }
    const login = vi.fn()
      .mockReturnValueOnce(firstLogin.promise)
      .mockResolvedValueOnce({ ok: true, value: loggedIn })
    vi.stubGlobal('window', { fnmusic: { auth: { login } } })
    useAuthStore.setState({ booting: false, bootError: '旧启动错误' })

    const failedLogin = useAuthStore.getState().login(loginInput)
    firstLogin.resolve({ ok: false, error: { message: '密码错误' } })
    await expect(failedLogin).resolves.toBe(false)
    expect(useAuthStore.getState()).toMatchObject({ loading: false, error: '密码错误' })

    await expect(useAuthStore.getState().login(loginInput)).resolves.toBe(true)

    expect(login).toHaveBeenCalledTimes(2)
    expect(useAuthStore.getState()).toMatchObject({ status: loggedIn, loading: false, bootError: null })
  })
})

describe('详情状态与认证会话绑定', () => {
  it('账号切换清空详情并使旧账号在途分页响应失效', async () => {
    const page = deferred<{ ok: true; value: { list: Track[]; total: number } }>()
    const albumTracks = vi.fn(() => page.promise)
    vi.stubGlobal('window', {
      fnmusic: {
        auth: { status: vi.fn().mockResolvedValue(loggedInB) },
        library: { albumTracks, artistTracks: vi.fn() },
      },
    })
    useAuthStore.setState({ status: loggedInA, booting: false })
    useNavStore.getState().openDetail(albumA)

    const loading = useDetailStore.getState().load(1)
    await waitFor(() => albumTracks.mock.calls.length === 1)
    await useAuthStore.getState().refresh()

    expect(useNavStore.getState().detail).toBeNull()
    expect(useDetailStore.getState()).toMatchObject({ items: [], total: 0, lastPage: 0, loading: false })
    page.resolve({ ok: true, value: { list: [detailTrack()], total: 1 } })
    await loading
    expect(useDetailStore.getState().items).toEqual([])
  })

  it('同一会话 refresh 保留当前详情与已加载分页', async () => {
    vi.stubGlobal('window', { fnmusic: { auth: { status: vi.fn().mockResolvedValue(loggedInA) } } })
    useAuthStore.setState({ status: loggedInA, booting: false })
    useNavStore.getState().openDetail(albumA)
    useDetailStore.setState({ items: [detailTrack()], total: 1, loading: false, error: null, lastPage: 1 })

    await useAuthStore.getState().refresh()

    expect(useNavStore.getState().detail).toEqual(albumA)
    expect(useDetailStore.getState().items.map((item) => item.guid)).toEqual(['detail-track'])
  })

  it('logout 立即清空详情并丢弃旧会话的迟到分页响应', async () => {
    const page = deferred<{ ok: true; value: { list: Track[]; total: number } }>()
    const albumTracks = vi.fn(() => page.promise)
    vi.stubGlobal('window', {
      fnmusic: {
        auth: { logout: vi.fn(), status: vi.fn().mockResolvedValue(loggedOut) },
        library: { albumTracks, artistTracks: vi.fn() },
      },
    })
    useAuthStore.setState({ status: loggedInA, booting: false })
    useNavStore.getState().openDetail(albumA)

    const loading = useDetailStore.getState().load(1)
    await waitFor(() => albumTracks.mock.calls.length === 1)
    const logout = useAuthStore.getState().logout()

    expect(useNavStore.getState().detail).toBeNull()
    expect(useDetailStore.getState()).toMatchObject({ items: [], total: 0, lastPage: 0, loading: false })
    page.resolve({ ok: true, value: { list: [detailTrack()], total: 1 } })
    await loading
    await logout

    expect(useDetailStore.getState().items).toEqual([])
    expect(useNavStore.getState().detail).toBeNull()
  })

  it('boot 检查到新登录会话时清空此前残留的详情导航', async () => {
    vi.stubGlobal('window', { fnmusic: { auth: { status: vi.fn().mockResolvedValue(loggedInA) } } })
    useAuthStore.setState({ status: loggedOut, booting: true })
    useNavStore.getState().openDetail(albumA)
    useDetailStore.setState({ items: [detailTrack()], total: 1, loading: false, error: null, lastPage: 1 })

    await useAuthStore.getState().boot()

    expect(useNavStore.getState().detail).toBeNull()
    expect(useDetailStore.getState().items).toEqual([])
  })

  it('手动换账号时在 IPC 等待前就清空详情', async () => {
    const loginGate = deferred<{ ok: false; error: { message: string } }>()
    vi.stubGlobal('window', { fnmusic: { auth: { login: vi.fn(() => loginGate.promise) } } })
    useAuthStore.setState({ status: loggedInA, booting: false })
    useNavStore.getState().openDetail(albumA)
    useDetailStore.setState({ items: [detailTrack()], total: 1, loading: false, error: null, lastPage: 1 })

    const login = useAuthStore.getState().login(loginInput)
    expect(useNavStore.getState().detail).toBeNull()
    expect(useDetailStore.getState().items).toEqual([])
    loginGate.resolve({ ok: false, error: { message: '登录失败' } })
    await expect(login).resolves.toBe(false)
  })

  it('logout 清空 NAS 保存工作台状态避免跨会话残留', async () => {
    vi.stubGlobal('window', {
      fnmusic: {
        auth: {
          logout: vi.fn().mockResolvedValue(loggedOut),
          status: vi.fn().mockResolvedValue(loggedOut),
        },
      },
    })
    useAuthStore.setState({ status: loggedInA, booting: false })
    useNasSaveStore.setState({ keyword: '晴天', notice: '已保存', searchError: '旧提示' })

    await useAuthStore.getState().logout()

    expect(useNasSaveStore.getState().keyword).toBe('')
    expect(useNasSaveStore.getState().notice).toBeNull()
    expect(useNasSaveStore.getState().searchError).toBeNull()
  })
})
