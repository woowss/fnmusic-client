import { describe, it, expect, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { createConnection } from 'node:net'
import { createApp, type AppState } from '../src/main/app'
import { createSessionTokenWriter } from '../src/main/sessionCookie'
import { FETCH_BLOCKED_PORTS, header, startMockServer, json, type MockRoute } from './helpers/mockServer'
import type { CredentialStore, StoredCredentials } from '../src/main/credentials'
import type { RelayDeps, RelayHandle } from '../src/main/relay'

// 只记录 startStreamRelay 建出来的 handle，实现仍然走真的。
// 「并发登录泄漏了一个监听端口」这件事在测试里没有别的观察点：
// 那个孤儿代理的地址从未被返回给任何人，只能从建过几个 handle 入手查。
const relaySpy = vi.hoisted(() => ({
  started: [] as Array<{ port: number; close: () => Promise<void> }>,
  closeControl: null as null | { port: number | null; gate: Promise<void>; started: () => void },
}))

vi.mock('../src/main/relay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/relay')>()
  return {
    ...actual,
    startStreamRelay: async (deps: RelayDeps): Promise<RelayHandle> => {
      const handle = await actual.startStreamRelay(deps)
      const tracked: RelayHandle = {
        port: handle.port,
        url: handle.url.bind(handle),
        coverUrl: handle.coverUrl.bind(handle),
        close: async () => {
          const control = relaySpy.closeControl
          if (control && (control.port === null || control.port === handle.port)) {
            control.port = handle.port
            control.started()
            await control.gate
          }
          await handle.close()
        },
      }
      relaySpy.started.push(tracked)
      return tracked
    },
  }
})

const TOKEN = 'b'.repeat(32)
const USER = 'testuser'
const PASS = 'pw'
const PASS_SHA = createHash('sha256').update(PASS, 'utf8').digest('hex')

/** 只用于「不得出现在序列化结果里」的断言：太短的口令做子串判断会因 'password' 里的 'pw' 误报 */
const SECRET_PW = 'pw-secret-1234'
const ACCESS = 'ac-secret-9000'

const TRACK = {
  guid: 't1', title: '온도', coverId: 'track_abc', year: null, discNo: null, trackNo: 1,
  isrc: null, duration: 258071, isCue: false, createdAt: 1, updatedAt: 1,
  album: null, artists: [], genres: [],
  audioSpec: { bitDepth: 24, sampleRate: 192000, channel: 2, bitrate: 5406202, codec: 'flac',
               container: '', duration: 258071, format: 'flac', path: '/vol1/x.flac', size: 174395026 },
  isFavorite: false,
}

let cleanup: (() => Promise<void>) | null = null
afterEach(async () => {
  if (cleanup) { await cleanup(); cleanup = null }
  relaySpy.closeControl = null
})

/** mock 服务端实际收到的请求。mock 只按 pathname 匹配，query 与 Cookie 必须自己留证。 */
type RequestLog = { url: string; method: string | undefined; cookie: string | undefined; body: string }
/** 记录 login 请求体的容器，用来断言口令只以 sha256 形态上线 */
type Capture = { loginBody?: string; requests: RequestLog[] }

function newCapture(): Capture {
  return { requests: [] }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

/** 除 track/stream 以外的全部路由；302 用例要自己换掉 stream 那一条 */
function baseRoutes(capture?: Capture): MockRoute[] {
  return [
    {
      method: 'GET',
      path: '/access_code_verify',
      handler: (_r, res) => {
        // 真实服务端校验通过时下发 os-access-code（见 docs/api-contract.md §1.1）
        res.writeHead(204, { 'set-cookie': 'os-access-code=ac123; Path=/' })
        res.end()
      },
    },
    {
      method: 'POST', path: '/music/api/v1/user/password-login',
      handler: (_r, res, body) => {
        if (capture) capture.loginBody = body
        json(res, 200, {
          code: 0, msg: '',
          data: { userToken: TOKEN, user: { guid: 'g', name: USER, role: 'admin', lastAccessedAt: null, createdAt: 1, updatedAt: 1 } },
        })
      },
    },
    { method: 'GET', path: '/music/api/v1/sys/config', handler: (_r, res) => json(res, 200, {
      code: 0, msg: '',
      data: { nasOAuth: { clientId: 'x' }, serverGUID: 'sg', serverName: 'my-nas', serverVersion: '1.0.1', mediasrvVersion: '0.8.41' },
    }) },
    { method: 'GET', path: '/music/api/v1/track/list', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [TRACK], total: 1, sort: 'title,asc' } }) },
    { method: 'GET', path: '/music/api/v1/album/list', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [{ guid: 'al1', name: '专辑', coverId: null, releaseDate: null, barcode: null, createdAt: 1, updatedAt: 1, artists: [], trackCount: 3 }], total: 1 } }) },
    { method: 'GET', path: '/music/api/v1/artist/list', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [{ guid: 'ar1', name: '歌手', coverId: null, createdAt: 1, updatedAt: 1, trackCount: 3, albumCount: 1 }], total: 1 } }) },
    { method: 'GET', path: '/music/api/v1/favorite-track/list', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [TRACK], total: 1 } }) },
    { method: 'POST', path: '/music/api/v1/favorite-track/create', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: null }) },
    { method: 'POST', path: '/music/api/v1/favorite-track/delete', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: null }) },
    { method: 'GET', path: '/music/api/v1/play-history/list', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [TRACK], total: 1 } }) },
    { method: 'GET', path: '/music/api/v1/search/track', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [TRACK], total: 1 } }) },
    { method: 'GET', path: '/music/api/v1/search/album', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [], total: 0 } }) },
    { method: 'GET', path: '/music/api/v1/search/artist', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [], total: 0 } }) },
    { method: 'GET', path: '/music/api/v1/static/cover', handler: (_r, res) => {
      res.writeHead(200, { 'content-type': 'image/jpeg' })
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))
    } },
  ]
}

function routes(capture?: Capture): MockRoute[] {
  return [
    ...baseRoutes(capture),
    { method: 'GET', path: '/music/api/v1/track/stream', handler: (_r, res) => {
      res.writeHead(206, { 'content-type': 'audio/flac', 'accept-ranges': 'bytes', 'content-range': 'bytes 0-3/100' })
      res.end(Buffer.from('fLaC'))
    } },
  ]
}

/**
 * 给每条路由包一层记录。
 * mock 服务端只按 pathname 匹配：丢掉 page/size、把参数写反、少带 coverId，
 * 或者上游不再注入 Cookie，测试全都照样绿。把「实际收到的 url 与 cookie」
 * 留证下来，上面那些变异才有断言可打。
 */
function record(capture: Capture, list: MockRoute[]): MockRoute[] {
  return list.map((r) => ({
    ...r,
    handler: (req, res, body) => {
      capture.requests.push({ url: req.url ?? '', method: req.method, cookie: header(req, 'cookie'), body })
      r.handler(req, res, body)
    },
  }))
}

/**
 * 记录 app 上游每次 fetch 收到的 init（url / redirect / cookie），再交给真实 fetch。
 * 用来看「上游闭包究竟传了什么」：C5 要求 redirect:'follow'（net.fetch 下 manual 会抛），
 * C7 要求不再手动拼 Cookie 头（那是注入 fetch 层 / Chromium 的职责）。
 */
function spyFetch(): {
  fetchImpl: typeof fetch
  calls: Array<{ url: string; redirect: string | undefined; cookie: string | undefined }>
} {
  const calls: Array<{ url: string; redirect: string | undefined; cookie: string | undefined }> = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : String(input)
    const h = new Headers(init?.headers)
    calls.push({ url, redirect: init?.redirect, cookie: h.get('cookie') ?? undefined })
    return fetch(input, init)
  }
  return { fetchImpl, calls }
}

async function makeApp(
  store: CredentialStore | null = null,
  mkRoutes: MockRoute[] = routes(),
  fetchImpl?: typeof fetch,
) {
  const capture = newCapture()
  const srv = await startMockServer(record(capture, mkRoutes))
  const app = createApp({ credentialStore: store, fetchImpl })
  cleanup = async () => { await app.close(); await srv.close() }
  return { app, origin: srv.baseUrl, capture }
}

/**
 * 登录，并保证【代理端口】落在 fetch 能用的端口上。
 *
 * 代理自己的监听端口由 app 内部选（bindPort 为 0），内核偶尔会把 fetch 规范的
 * 禁用端口分给它——那时 `fetch(代理地址)` 会在建连【之前】就抛 'bad port'，
 * 用例随即以「fetch failed」变红，和被测代码毫无关系（本机临时端口范围与禁用表
 * 有 19 个交集，约 0.14%/次；本文件约 20 次登录 → 每轮全量约 2~3% 概率变红）。
 * relay.test.ts 的 launch() 就是为同一原因写的，只是它的端口可以自己指定；
 * 这里的端口由 app 内部产生，所以只能在拿到地址后判一次、分到就重登（会换一个新端口）。
 */
async function loginOnFetchableRelay(app: AppState, origin: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const r = await app.login({
      origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false,
    })
    if (!r.ok) throw new Error(`预热登录失败：${r.error.message}`)
    const su = await app.streamUrl('t1')
    if (su.ok && !FETCH_BLOCKED_PORTS.has(Number(new URL(su.value).port))) return
    // login 开头会先关掉旧代理，重登不会泄漏端口
    app.logout()
  }
  throw new Error('连续 10 次都分到 fetch 禁用端口，无法继续')
}

describe('createApp 登录流程', () => {
  it('初始状态为未登录', async () => {
    const { app } = await makeApp()
    expect(app.status().loggedIn).toBe(false)
    expect(app.status().userName).toBeNull()
  })

  it('登录成功后 status 反映用户名与服务器名', async () => {
    const { app, origin } = await makeApp()
    const r = await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    expect(r.ok).toBe(true)
    expect(app.status().loggedIn).toBe(true)
    expect(app.status().userName).toBe(USER)
    expect(app.status().serverName).toBe('my-nas')
  })

  it('访问码错误时返回 ok:false 且 kind=access-code', async () => {
    const srv = await startMockServer([
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(401); res.end() } },
    ])
    const app = createApp({ credentialStore: null })
    cleanup = async () => { await app.close(); await srv.close() }
    const r = await app.login({ origin: srv.baseUrl, accessCode: 'bad', username: USER, password: PASS, rememberPassword: false })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.kind).toBe('access-code')
  })

  it('密码错误时返回 ok:false 且 kind=server', async () => {
    const srv = await startMockServer([
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(204); res.end() } },
      { method: 'POST', path: '/music/api/v1/user/password-login',
        handler: (_r, res) => json(res, 200, { code: 120001, msg: '账号或密码错误', data: null }) },
    ])
    const app = createApp({ credentialStore: null })
    cleanup = async () => { await app.close(); await srv.close() }
    const r = await app.login({ origin: srv.baseUrl, accessCode: 'c', username: USER, password: 'bad', rememberPassword: false })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.kind).toBe('server')
  })

  it('logout 后状态回到未登录', async () => {
    const { app, origin } = await makeApp()
    await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    app.logout()
    expect(app.status().loggedIn).toBe(false)
  })
})

describe('会话 token 回调（onSessionToken，net.fetch 的 cookie 同步）', () => {
  it('登录成功回调 (origin, token)，登出回调 (origin, null)', async () => {
    const events: Array<{ origin: string; token: string | null }> = []
    const app = createApp({
      credentialStore: null,
      onSessionToken: (origin, token) => { events.push({ origin, token }) },
    })
    const srv = await startMockServer(routes())
    cleanup = async () => { await app.close(); await srv.close() }

    const r = await app.login({ origin: srv.baseUrl, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    expect(r.ok).toBe(true)
    // token 只回调给主进程边界（这里就是 app 的调用方），绝不进 status / 不进渲染进程。
    expect(events).toEqual([{ origin: srv.baseUrl, token: TOKEN }])

    app.logout()
    expect(events).toEqual([
      { origin: srv.baseUrl, token: TOKEN },
      { origin: srv.baseUrl, token: null },
    ])
  })

  it('login() 等 onSessionToken 落定之后才返回（C6）', async () => {
    // C6：token 写入是异步的。若 login() 不 await 它，渲染进程会在 cookie 落进
    // Chromium 存储之前就开始拉 listTracks，一个强制鉴权的 NAS 会 401 掉第一次请求。
    let tokenWritten = false
    const app = createApp({
      credentialStore: null,
      onSessionToken: async (origin, token) => {
        if (token === null) return
        await new Promise((r) => setTimeout(r, 50))
        tokenWritten = true
      },
    })
    const srv = await startMockServer(routes())
    cleanup = async () => { await app.close(); await srv.close() }

    const r = await app.login({ origin: srv.baseUrl, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    expect(r.ok).toBe(true)
    // login 返回时 token 已经就位；若不 await，这里会在 50ms 的写入完成之前读到 false。
    expect(tokenWritten).toBe(true)
  })

  it('登录失败时同样以 (origin, null) 移除会话 token（C8）', async () => {
    const events: Array<{ origin: string; token: string | null }> = []
    const app = createApp({
      credentialStore: null,
      onSessionToken: (origin, token) => { events.push({ origin, token }) },
    })
    const srv = await startMockServer([
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(401); res.end() } },
    ])
    cleanup = async () => { await app.close(); await srv.close() }

    const r = await app.login({ origin: srv.baseUrl, accessCode: 'bad', username: USER, password: PASS, rememberPassword: false })
    expect(r.ok).toBe(false)
    // 失败路径也要把会话凭据清掉，否则重登失败后旧的 music-token 会悬在 Chromium
    // 会话 cookie 存储里——「会话结束即移除凭据」必须是真不变量，不只成功路径成立。
    expect(events).toEqual([{ origin: srv.baseUrl, token: null }])
  })
})

describe('createApp 音乐库与播放', () => {
  it('未登录时 library.tracks 返回 unauthorized', async () => {
    const { app } = await makeApp()
    const r = await app.listTracks(1, 10)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.kind).toBe('unauthorized')
  })

  it('登录后 listTracks 返回曲目与 total', async () => {
    const { app, origin } = await makeApp()
    await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    const r = await app.listTracks(1, 10)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.total).toBe(1)
      expect(r.value.list[0].title).toBe('온도')
      expect(r.value.list[0].duration).toBe(258071)
    }
  })

  it('streamUrl 返回 127.0.0.1 的本地代理地址', async () => {
    const { app, origin } = await makeApp()
    await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    const r = await app.streamUrl('t1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      const u = new URL(r.value)
      expect(u.hostname).toBe('127.0.0.1')
      expect(u.pathname).toBe('/stream/t1')
    }
  })

  it('本地代理能取到音频且 206 状态被保留', async () => {
    const { app, origin } = await makeApp()
    await loginOnFetchableRelay(app, origin)
    const r = await app.streamUrl('t1')
    if (!r.ok) throw new Error('streamUrl failed')
    const audio = await fetch(r.value, { headers: { Range: 'bytes=0-3' } })
    expect(audio.status).toBe(206)
    expect(await audio.text()).toBe('fLaC')
  })
})

// ——————————————————————————————————————————————————————————————
// 以下用例用于关掉「按任务书实现也能过」的变异（见 task-8 brief 的变异清单）。
// 每条都刻意让它【只在某一个具体行为被改坏时】变红。
// ——————————————————————————————————————————————————————————————

describe('凭据落盘（变异 1：删除 save 调用）', () => {
  function recordingStore(): { store: CredentialStore; saves: StoredCredentials[] } {
    const saves: StoredCredentials[] = []
    return {
      saves,
      store: {
        load: () => null,
        save: (c) => { saves.push(c) },
        clear: () => { /* 本任务不校验清除路径 */ },
      },
    }
  }

  it('登录成功后写入凭据；未勾选记住密码时不落盘口令，也不落盘访问码', async () => {
    const { store, saves } = recordingStore()
    const { app, origin } = await makeApp(store)
    const r = await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    expect(r.ok).toBe(true)
    expect(saves).toHaveLength(1)
    expect(saves[0].origin).toBe(origin)
    expect(saves[0].username).toBe(USER)
    // C3：accessCode 不再持久化——Phase 1 没有任何代码消费它，少存一个秘密。
    expect(saves[0].accessCode).toBeUndefined()
    expect(saves[0].password).toBeUndefined()
  })

  it('勾选记住密码时一并写入口令', async () => {
    const { store, saves } = recordingStore()
    const { app, origin } = await makeApp(store)
    const r = await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: true })
    expect(r.ok).toBe(true)
    expect(saves).toHaveLength(1)
    expect(saves[0].password).toBe(PASS)
  })

  it('登录失败时不写任何凭据，且不留下半登录状态', async () => {
    const { store, saves } = recordingStore()
    const srv = await startMockServer([
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(401); res.end() } },
    ])
    const app = createApp({ credentialStore: store })
    cleanup = async () => { await app.close(); await srv.close() }
    const r = await app.login({ origin: srv.baseUrl, accessCode: 'bad', username: USER, password: PASS, rememberPassword: true })
    expect(r.ok).toBe(false)
    // 失败路径写凭据会把错误口令永久留在磁盘上，且下次启动会自动重试一个坏凭据。
    expect(saves).toHaveLength(0)
    expect(app.status().loggedIn).toBe(false)
    expect(app.currentOrigin()).toBeNull()
  })
})

describe('登出（变异 3：身份字段未清空）', () => {
  it('logout 一并清空 userName / serverName / currentOrigin', async () => {
    const { app, origin } = await makeApp()
    await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    // 先确认它们确实被填上了，否则下面的 toBeNull 可能因「本来就是 null」而空过
    expect(app.status().userName).toBe(USER)
    expect(app.status().serverName).toBe('my-nas')
    expect(app.currentOrigin()).toBe(origin)

    app.logout()

    expect(app.status().loggedIn).toBe(false)
    expect(app.status().userName).toBeNull()
    expect(app.status().serverName).toBeNull()
    expect(app.currentOrigin()).toBeNull()
  })

  it('登出后音乐库调用重新变回 unauthorized', async () => {
    const { app, origin } = await makeApp()
    await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    expect((await app.listTracks(1, 10)).ok).toBe(true)
    app.logout()
    const r = await app.listTracks(1, 10)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.kind).toBe('unauthorized')
  })

  it('登出后旧代理地址不再出流（凭据注入代理随会话一起关闭）', async () => {
    const { app, origin } = await makeApp()
    await loginOnFetchableRelay(app, origin)
    const r = await app.streamUrl('t1')
    if (!r.ok) throw new Error('streamUrl failed')

    // 锚点：登出前该地址确实能出流
    const before = await fetch(r.value, { headers: { Range: 'bytes=0-3' } })
    expect(before.status).toBe(206)
    await before.body?.cancel()

    app.logout()

    expect(await relayIsDown(r.value)).toBe(true)
  })
})

/** 轮询到代理不再接受连接为止；超时仍活着返回 false（即「代理没被关掉」） */
async function relayIsDown(url: string): Promise<boolean> {
  const deadline = Date.now() + 2000
  for (;;) {
    try {
      const r = await fetch(url, { headers: { Range: 'bytes=0-3' } })
      if (r.body) await r.body.cancel().catch(() => { /* 已结束 */ })
      if (Date.now() > deadline) return false
    } catch {
      return true
    }
    await new Promise((res) => setTimeout(res, 40))
  }
}

describe('代理生命周期', () => {
  it('close() 之后代理端口不再接受连接', async () => {
    const { app, origin } = await makeApp()
    await loginOnFetchableRelay(app, origin)
    const r = await app.streamUrl('t1')
    if (!r.ok) throw new Error('streamUrl failed')

    const before = await fetch(r.value, { headers: { Range: 'bytes=0-3' } })
    expect(before.status).toBe(206)
    await before.body?.cancel()

    await app.close()

    expect(await relayIsDown(r.value)).toBe(true)
  })
})

describe('本地代理不可被绕过（变异 4：streamUrl 直连上游）', () => {
  it('streamUrl 走代理自己的端口，且缺一次性令牌取不到流', async () => {
    const { app, origin } = await makeApp()
    await loginOnFetchableRelay(app, origin)
    const r = await app.streamUrl('t1')
    expect(r.ok).toBe(true)
    if (!r.ok) return

    const u = new URL(r.value)
    // 上游与代理都在 127.0.0.1，只比 hostname 区分不出「直连」还是「走代理」，
    // 必须比端口：直连上游时端口就是 mock 服务端的端口。
    expect(u.port).not.toBe(new URL(origin).port)
    expect(u.searchParams.get('t')).toBeTruthy()

    // 去掉令牌后打到的是代理：代理回 403；直连上游会回 206/404 —— 两者不可能混淆。
    const noToken = await fetch(`${u.origin}${u.pathname}`, { headers: { Range: 'bytes=0-3' } })
    expect(noToken.status).toBe(403)
    await noToken.body?.cancel()
  })

  it('coverUrl 同样走代理，且能取到封面字节', async () => {
    const { app, origin } = await makeApp()
    await loginOnFetchableRelay(app, origin)
    const r = await app.coverUrl('track_abc')
    expect(r.ok).toBe(true)
    if (!r.ok) return

    const u = new URL(r.value)
    expect(u.hostname).toBe('127.0.0.1')
    expect(u.port).not.toBe(new URL(origin).port)
    expect(u.pathname).toBe('/cover/track_abc')

    const img = await fetch(r.value)
    expect(img.status).toBe(200)
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))
  })
})

describe('凭据不外泄', () => {
  it('status() 只含会话展示字段，不含 token / 口令 / 访问码', async () => {
    const { app, origin } = await makeApp()
    await app.login({ origin, accessCode: ACCESS, username: USER, password: SECRET_PW, rememberPassword: true })

    const st = app.status()
    // 字段集固定：多出 token / password 之类的字段必须让用例变红。
    // savedOrigin / canAutoLogin 是「记住登录」新加的两个**非秘密**字段：
    // 服务器地址本来就要预填（用户就是不想每次手打它），canAutoLogin 是个布尔位。
    // 秘密仍然是秘密，下面照旧逐条钉住。
    expect(Object.keys(st).sort()).toEqual(
      ['canAutoLogin', 'credentialWarning', 'loggedIn', 'rememberPassword', 'savedOrigin', 'savedUsername', 'serverName', 'sessionId', 'userName']
    )
    expect(st.sessionId).toMatch(/^[0-9a-f]{64}$/)
    const serialized = JSON.stringify(st)
    expect(serialized).not.toContain(TOKEN)
    expect(serialized).not.toContain(SECRET_PW)
    expect(serialized).not.toContain(ACCESS)
    // login 的返回值同样会被 IPC 送回渲染进程，不能夹带凭据
    const r = await app.login({ origin, accessCode: ACCESS, username: USER, password: SECRET_PW, rememberPassword: true })
    expect(r.ok).toBe(true)
    const rSerialized = JSON.stringify(r)
    expect(rSerialized).not.toContain(TOKEN)
    expect(rSerialized).not.toContain(SECRET_PW)
    expect(rSerialized).not.toContain(ACCESS)
  })

  it('登录请求体里只有 sha256 后的口令，明文绝不上线', async () => {
    const capture = newCapture()
    const { app, origin } = await makeApp(null, routes(capture))
    await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })

    expect(capture.loginBody).toBeTruthy()
    const sent = JSON.parse(capture.loginBody!) as { password: string; username: string; deviceId: string }
    expect(sent.password).toBe(PASS_SHA)
    // 逐字段比精确值：明文口令若被塞进任何字段都会变红
    expect(Object.values(sent)).not.toContain(PASS)
    expect(sent.username).toBe(USER)
  })
})

describe('列表接口', () => {
  it('登录后 albums / artists 各自的端点被调用，未登录一律 unauthorized', async () => {
    const { app, origin } = await makeApp()
    for (const call of [() => app.listAlbums(1, 10), () => app.listArtists(1, 10), () => app.listTracks(1, 10)]) {
      const r = await call()
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error.kind).toBe('unauthorized')
    }

    await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })

    const albums = await app.listAlbums(1, 10)
    expect(albums.ok).toBe(true)
    if (albums.ok) expect(albums.value.list[0].name).toBe('专辑')

    const artists = await app.listArtists(1, 10)
    expect(artists.ok).toBe(true)
    if (artists.ok) {
      expect(artists.value.list[0].name).toBe('歌手')
      expect(artists.value.list[0].albumCount).toBe(1)
    }
  })
})

describe('畸形入参不跨进程抛异常', () => {
  it('login 收到非法结构时返回 Result 错误而不是抛出', async () => {
    const { app } = await makeApp()
    // 渲染进程是 IPC 的调用方，handler 的参数无法在运行时保证形状。
    // 约束是「所有 IPC 调用返回 Result<T>，不跨进程抛异常」——
    // 于是这里必须拿到 ok:false，而不是一个 rejected promise。
    for (const bad of [undefined, null, 42, {}, { origin: 1 }]) {
      const r = await app.login(bad as never)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error.kind).toBe('unknown')
    }
    expect(app.status().loggedIn).toBe(false)
  })
})

/** 端口是否已无人监听。走裸 TCP：fetch 对规范里的禁用端口会在建连【之前】就抛，分不清「已关闭」和「被禁用」。 */
function portIsClosed(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ port, host: '127.0.0.1' })
    sock.once('connect', () => { sock.destroy(); resolve(false) })
    sock.once('error', () => { sock.destroy(); resolve(true) })
  })
}

// ——————————————————————————————————————————————————————————————
// R1（修订）：上游重定向与凭据注入。
//
// 换 net.fetch（Chromium 栈）后，凭据不再由上游闭包手动注入——manual Cookie 头会被
// Chromium 静默丢弃，music-token 经 onSessionToken 写进会话 cookie 存储、由 Chromium
// 按 host 隔离自动携带。本组钉死的新契约是：
//   - 上游用 redirect:'follow'（C5：net.fetch 下 manual 会抛 "Redirect was cancelled"）；
//   - 上游不再手动拼 Cookie 头（C7）。
// 跨源重定向的「第二跳收不到凭据」由 Chromium 的 cookie 作用域保证，unit 层用 undici
// 复现不了，改由 E2E 的 REDIRECT 模式用真 net.fetch 证明。
// ——————————————————————————————————————————————————————————————

describe('凭据注入闭包', () => {
  it('stream 上游用 redirect:follow，且不再手动注入 Cookie', async () => {
    const spy = spyFetch()
    const { app, origin } = await makeApp(null, routes(), spy.fetchImpl)
    await loginOnFetchableRelay(app, origin)
    const r = await app.streamUrl('t1')
    if (!r.ok) throw new Error('streamUrl failed')
    const audio = await fetch(r.value, { headers: { Range: 'bytes=0-3' } })
    expect(audio.status).toBe(206)
    await audio.arrayBuffer()

    const hit = spy.calls.find((c) => c.url.includes('/track/stream'))
    expect(hit).toBeDefined()
    // C5：net.fetch 下 redirect:'manual' 会 reject（"Redirect was cancelled"），必须 follow
    expect(hit?.redirect).toBe('follow')
    // C7：不再手动拼 Cookie 头——头是注入 fetch 层（Chromium）的职责
    expect(hit?.cookie).toBeUndefined()
  })

  it('cover 上游用 redirect:follow，且不再手动注入 Cookie', async () => {
    const spy = spyFetch()
    const { app, origin } = await makeApp(null, routes(), spy.fetchImpl)
    await loginOnFetchableRelay(app, origin)
    const r = await app.coverUrl('track_abc')
    if (!r.ok) throw new Error('coverUrl failed')
    const img = await fetch(r.value)
    expect(img.status).toBe(200)
    await img.arrayBuffer()

    const hit = spy.calls.find((c) => c.url.includes('/static/cover'))
    expect(hit).toBeDefined()
    expect(hit?.redirect).toBe('follow')
    expect(hit?.cookie).toBeUndefined()
  })

  it('跨源 302：redirect:follow 让网盘曲目照常播放（不再是 manual 的 502 死分支）', async () => {
    // 第二台 mock 服务端 = 第三方 CDN（端口不同即源不同）
    const cdnCapture = newCapture()
    const cdn = await startMockServer(record(cdnCapture, [
      { method: 'GET', path: '/cdn/audio.flac', handler: (_r, res) => {
        res.writeHead(200, { 'content-type': 'audio/flac' })
        res.end(Buffer.from('CDN!'))
      } },
    ]))

    const srv = await startMockServer(record(newCapture(), [
      ...baseRoutes(),
      { method: 'GET', path: '/music/api/v1/track/stream', handler: (_r, res) => {
        // 网盘来源的曲目就是这样 302 出去的
        res.writeHead(302, { location: `${cdn.baseUrl}/cdn/audio.flac` })
        res.end()
      } },
    ]))

    const spy = spyFetch()
    const app = createApp({ credentialStore: null, fetchImpl: spy.fetchImpl })
    cleanup = async () => { await app.close(); await srv.close(); await cdn.close() }

    await loginOnFetchableRelay(app, srv.baseUrl)
    const r = await app.streamUrl('t1')
    if (!r.ok) throw new Error('streamUrl failed')
    const audio = await fetch(r.value)
    expect(audio.status).toBe(200)
    expect(await audio.text()).toBe('CDN!')

    // 第一跳确实用 follow（manual 会在这里把 302 变成 502）
    const hop1 = spy.calls.find((c) => c.url.includes('/track/stream'))
    expect(hop1?.redirect).toBe('follow')

    // 第二跳（CDN）确实被访问到了
    expect(cdnCapture.requests).toHaveLength(1)
    expect(cdnCapture.requests[0].url).toBe('/cdn/audio.flac')

    // 第二跳收不到 music-token 的安全属性由 Chromium 按 host 隔离的 cookie 作用域保证，
    // unit 层用 undici 复现不了——由 E2E 的 REDIRECT 模式用真 net.fetch 证明。
    // 这里只钉死「app 不再手动注入 Cookie 头」这一前提。
    expect(hop1?.cookie).toBeUndefined()
  })

  it('同源 302：redirect:follow 让第二跳照常完成', async () => {
    const capture = newCapture()
    const srv = await startMockServer(record(capture, [
      ...baseRoutes(),
      { method: 'GET', path: '/music/api/v1/track/stream', handler: (_r, res) => {
        // 相对 Location = 同源跳转
        res.writeHead(302, { location: '/cdn/audio.flac' })
        res.end()
      } },
      { method: 'GET', path: '/cdn/audio.flac', handler: (_r, res) => {
        res.writeHead(200, { 'content-type': 'audio/flac' })
        res.end(Buffer.from('SAME'))
      } },
    ]))
    const spy = spyFetch()
    const app = createApp({ credentialStore: null, fetchImpl: spy.fetchImpl })
    cleanup = async () => { await app.close(); await srv.close() }

    await loginOnFetchableRelay(app, srv.baseUrl)
    const r = await app.streamUrl('t1')
    if (!r.ok) throw new Error('streamUrl failed')
    const audio = await fetch(r.value)
    expect(audio.status).toBe(200)
    expect(await audio.text()).toBe('SAME')

    const hop1 = spy.calls.find((c) => c.url.includes('/track/stream'))
    expect(hop1?.redirect).toBe('follow')
    const hop2 = capture.requests.find((q) => q.url === '/cdn/audio.flac')
    expect(hop2).toBeDefined()
  })
})

// ——————————————————————————————————————————————————————————————
// R3：读回已存凭据。Task 9 的登录表单靠这两个字段预填。
// ——————————————————————————————————————————————————————————————

describe('已存凭据的回填（R3）', () => {
  function storeWith(saved: StoredCredentials | null): CredentialStore {
    return {
      load: () => saved,
      save: () => { /* 本组不关心落盘 */ },
      clear: () => { /* 本组不关心清除 */ },
    }
  }

  it('createApp 即回填 savedUsername / savedOrigin / rememberPassword，且不夹带口令与访问码', async () => {
    const app = createApp({
      credentialStore: storeWith({
        origin: 'https://nas.local:5666',
        username: 'saved-user',
        password: 'saved-pw-1234',
        accessCode: 'saved-ac-9000',
      }),
    })
    cleanup = async () => { await app.close() }

    const st = app.status()
    expect(st.savedUsername).toBe('saved-user')
    expect(st.rememberPassword).toBe(true)
    // 四样俱全，所以开机可以自动登录
    expect(st.canAutoLogin).toBe(true)
    // 回填不等于已登录：磁盘上有凭据也要等自动登录那次调用（或用户点登录）才成会话
    expect(st.loggedIn).toBe(false)
    expect(st.userName).toBeNull()

    // 跨出主进程的只有服务器地址、用户名和两个布尔位 —— 两个秘密一个都不出去。
    //
    // 「连 source 都不出去」这条旧约定在这里**被有意放宽**：用户要的正是
    // 「别再让我手打服务器地址」。地址不是秘密——它由用户自己填、还印在侧边栏上；
    // 而口令与访问码仍然只存在于主进程的加密存储里。
    expect(Object.keys(st).sort()).toEqual(
      ['canAutoLogin', 'credentialWarning', 'loggedIn', 'rememberPassword', 'savedOrigin', 'savedUsername', 'serverName', 'sessionId', 'userName']
    )
    expect(st.savedOrigin).toBe('https://nas.local:5666')
    const serialized = JSON.stringify(st)
    expect(serialized).not.toContain('saved-pw-1234')
    expect(serialized).not.toContain('saved-ac-9000')
  })

  it('存了用户名但没存口令时 rememberPassword 为 false', async () => {
    const app = createApp({
      credentialStore: storeWith({ origin: 'https://nas.local:5666', username: 'u2', accessCode: 'ac' }),
    })
    cleanup = async () => { await app.close() }

    expect(app.status().savedUsername).toBe('u2')
    expect(app.status().rememberPassword).toBe(false)
  })

  it('没有已存凭据、或根本没有凭据存储时仍是 null / false', async () => {
    const empty = createApp({ credentialStore: storeWith(null) })
    cleanup = async () => { await empty.close() }
    expect(empty.status().savedUsername).toBeNull()
    expect(empty.status().rememberPassword).toBe(false)

    const bare = createApp({ credentialStore: null })
    expect(bare.status().savedUsername).toBeNull()
    expect(bare.status().rememberPassword).toBe(false)
  })
})

// ——————————————————————————————————————————————————————————————
// R4：落盘失败不该把已经成功的登录报成失败。
// ——————————————————————————————————————————————————————————————

describe('凭据落盘失败不影响已建立的会话（R4）', () => {
  it('save 抛错时 login 仍返回 ok:true，本次会话照常可用', async () => {
    let saves = 0
    const store: CredentialStore = {
      load: () => null,
      save: () => { saves++; throw new Error('safeStorage 不可用') },
      clear: () => { /* 本组不关心清除 */ },
    }
    const { app, origin } = await makeApp(store)

    const r = await app.login({
      origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: true,
    })

    // 先确认真的走到了会抛的那条路径，否则整个用例是空过的
    expect(saves).toBe(1)
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error(`落盘失败把成功的登录报成了失败：${r.error.message}`)
    expect(r.value.loggedIn).toBe(true)
    expect(app.status().loggedIn).toBe(true)

    // 会话本身完好：代理确实起来了
    const su = await app.streamUrl('t1')
    expect(su.ok).toBe(true)
  })
})

// ——————————————————————————————————————————————————————————————
// R5：登录失败不留「status 说已登录、代理却已关」的半状态。
// ——————————————————————————————————————————————————————————————

describe('重新登录失败不留半状态（R5）', () => {
  it('第二次登录失败时清空会话，status 与真实能力保持一致', async () => {
    const good = await startMockServer(record(newCapture(), baseRoutes()))
    const bad = await startMockServer(record(newCapture(), [
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(401); res.end() } },
    ]))
    const app = createApp({ credentialStore: null })
    cleanup = async () => { await app.close(); await good.close(); await bad.close() }

    const first = await app.login({
      origin: good.baseUrl, accessCode: 'c', username: USER, password: PASS, rememberPassword: false,
    })
    expect(first.ok).toBe(true)
    expect(app.status().loggedIn).toBe(true)

    // login 开头就把旧代理关掉了，随后才失败
    const second = await app.login({
      origin: bad.baseUrl, accessCode: 'bad', username: USER, password: PASS, rememberPassword: false,
    })
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.error.kind).toBe('access-code')

    const st = app.status()
    expect(st.loggedIn).toBe(false)
    expect(st.userName).toBeNull()
    expect(st.serverName).toBeNull()
    expect(app.currentOrigin()).toBeNull()

    // 半状态的具体表现就是这个：status 说已登录，却什么地址都拿不到。
    // 清掉 client 之后必须是「未登录」而不是「代理未启动」。
    const su = await app.streamUrl('t1')
    expect(su.ok).toBe(false)
    if (!su.ok) expect(su.error.kind).toBe('unauthorized')
  })
})

// ——————————————————————————————————————————————————————————————
// R6：query 参数（mock 只按 pathname 匹配，丢参数/写反原本完全不可见）。
// ——————————————————————————————————————————————————————————————

describe('列表与封面的查询参数（R6）', () => {
  it('page / size 原样到达各自的端点，coverId 也带上了', async () => {
    const { app, origin, capture } = await makeApp()
    await loginOnFetchableRelay(app, origin)

    const tracks = await app.listTracks(2, 25)
    expect(tracks.ok).toBe(true)
    const albums = await app.listAlbums(3, 15)
    expect(albums.ok).toBe(true)
    const artists = await app.listArtists(4, 5)
    expect(artists.ok).toBe(true)

    const cv = await app.coverUrl('track_abc')
    if (!cv.ok) throw new Error('coverUrl failed')
    const img = await fetch(cv.value)
    await img.arrayBuffer()

    // 整串比对：丢掉 page、丢掉 size、把两者写反，得到的都是不同的字符串
    const urls = capture.requests.map((q) => q.url)
    expect(urls).toContain('/music/api/v1/track/list?page=2&size=25')
    expect(urls).toContain('/music/api/v1/album/list?page=3&size=15')
    expect(urls).toContain('/music/api/v1/artist/list?page=4&size=5')
    expect(urls).toContain('/music/api/v1/static/cover?coverId=track_abc')

    // 封面请求只有这一条，没有多余参数混进来
    const covers = capture.requests.filter((q) => q.url.startsWith('/music/api/v1/static/cover'))
    expect(covers).toHaveLength(1)
  })

  it('收藏 / 历史 / 搜索的 page、size 原样到达，搜索用 q 而不是 keyword', async () => {
    const { app, origin, capture } = await makeApp()
    await loginOnFetchableRelay(app, origin)

    const favorites = await app.listFavorites(2, 30)
    expect(favorites.ok).toBe(true)
    const history = await app.listHistory(3, 40)
    expect(history.ok).toBe(true)
    // 参数名是 q：写 keyword 会得到 code 100002（HTTP 仍是 200，极易漏）。
    const search = await app.searchTracks('love', 1, 25)
    expect(search.ok).toBe(true)
    expect((await app.searchAlbums('love', 2, 15)).ok).toBe(true)
    expect((await app.searchArtists('love', 3, 10)).ok).toBe(true)

    const urls = capture.requests.map((q) => q.url)
    expect(urls).toContain('/music/api/v1/favorite-track/list?page=2&size=30')
    expect(urls).toContain('/music/api/v1/play-history/list?page=3&size=40')
    expect(urls).toContain('/music/api/v1/search/track?q=love&page=1&size=25')
    expect(urls).toContain('/music/api/v1/search/album?q=love&page=2&size=15')
    expect(urls).toContain('/music/api/v1/search/artist?q=love&page=3&size=10')
    // 搜索请求绝不允许出现 keyword（那是写反参数的信号）
    expect(urls.some((u) => u.includes('keyword'))).toBe(false)
  })

  it('收藏写入只打官方 create/delete 路径，并原样透传 trackGUID', async () => {
    const { app, origin, capture } = await makeApp(null, routes())
    await loginOnFetchableRelay(app, origin)

    const guid = 'online:track:nm:00123'
    expect((await app.setFavorite(guid, true)).ok).toBe(true)
    expect((await app.setFavorite(guid, false)).ok).toBe(true)

    const writes = capture.requests.filter((request) => request.method === 'POST'
      && request.url.startsWith('/music/api/v1/favorite-track/'))
    expect(writes.map(({ url, body }) => [url, JSON.parse(body)])).toEqual([
      ['/music/api/v1/favorite-track/create', { trackGUID: guid }],
      ['/music/api/v1/favorite-track/delete', { trackGUID: guid }],
    ])
  })

  it('服务端拒绝收藏时返回失败，不尝试任何推测路由', async () => {
    const rejectedRoutes = routes().filter((route) => route.path !== '/music/api/v1/favorite-track/create')
    rejectedRoutes.push({
      method: 'POST', path: '/music/api/v1/favorite-track/create',
      handler: (_request, res) => json(res, 200, { code: 100002, msg: '在线曲目不支持收藏', data: null }),
    })
    const { app, origin, capture } = await makeApp(null, rejectedRoutes)
    await loginOnFetchableRelay(app, origin)

    const result = await app.setFavorite('online:track:nm:denied', true)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.message).toBe('在线曲目不支持收藏')
    const writes = capture.requests.filter((request) => request.method === 'POST'
      && request.url.startsWith('/music/api/v1/favorite-track/'))
    expect(writes.map((request) => request.url)).toEqual(['/music/api/v1/favorite-track/create'])
  })

  it.each([
    { status: 401, kind: 'unauthorized' },
    { status: 500, kind: 'server' },
  ])('HTTP $status + code 0 收藏响应返回失败', async ({ status, kind }) => {
    const failingRoutes = routes().filter((route) => route.path !== '/music/api/v1/favorite-track/create')
    failingRoutes.push({
      method: 'POST', path: '/music/api/v1/favorite-track/create',
      handler: (_request, res) => json(res, status, { code: 0, msg: '', data: null }),
    })
    const { app, origin } = await makeApp(null, failingRoutes)
    await loginOnFetchableRelay(app, origin)

    const result = await app.setFavorite('online:track:nm:http-error', true)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.kind).toBe(kind)
      expect(result.error.status).toBe(status)
      expect(result.error.code).toBe(0)
    }
  })

  it('旧登录会话里的收藏响应不能被报告为新会话成功', async () => {
    let releaseResponse!: () => void
    const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve })
    const delayedRoutes = routes().filter((route) => route.path !== '/music/api/v1/favorite-track/create')
    delayedRoutes.push({
      method: 'POST', path: '/music/api/v1/favorite-track/create',
      handler: async (_request, res) => {
        await responseGate
        json(res, 200, { code: 0, msg: '', data: null })
      },
    })
    const { app, origin, capture } = await makeApp(null, delayedRoutes)
    await loginOnFetchableRelay(app, origin)

    const oldWrite = app.setFavorite('online:track:nm:stale', true)
    for (let attempt = 0; attempt < 100 && !capture.requests.some((request) => request.url === '/music/api/v1/favorite-track/create'); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(capture.requests.some((request) => request.url === '/music/api/v1/favorite-track/create')).toBe(true)

    const replacementLogin = await app.login({
      origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false,
    })
    expect(replacementLogin.ok).toBe(true)
    releaseResponse()

    const staleResult = await oldWrite
    expect(staleResult.ok).toBe(false)
    if (!staleResult.ok) expect(staleResult.error.kind).toBe('unauthorized')
    expect(app.status().loggedIn).toBe(true)
  })
})

describe('收藏 / 历史 / 搜索：未登录一律 unauthorized', () => {
  it('三个新端点未登录时都返回 kind=unauthorized', async () => {
    const { app } = await makeApp()
    for (const call of [() => app.listFavorites(1, 10), () => app.setFavorite('t1', true), () => app.listHistory(1, 10), () => app.searchTracks('x', 1, 10), () => app.searchAlbums('x', 1, 10), () => app.searchArtists('x', 1, 10)]) {
      const r = await call()
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error.kind).toBe('unauthorized')
    }
  })
})

// ——————————————————————————————————————————————————————————————
// R7：并发登录。先发起的那次若也把代理建出来又不关掉，
// 就会留下一个监听端口——它的令牌从未下发，但会按【当前】会话注入凭据。
// ——————————————————————————————————————————————————————————————

describe('并发登录（R7）', () => {
  it('同时发起的两次登录只活下来一个代理，另一个端口必须被关掉', async () => {
    const { app, origin } = await makeApp()
    const baseline = relaySpy.started.length

    const [a, b] = await Promise.all([
      app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false }),
      app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false }),
    ])

    // 先发起的那次被取代：代次核对在提交状态之前
    expect(a.ok).toBe(false)
    expect(b.ok).toBe(true)
    expect(app.status().loggedIn).toBe(true)

    // 两次登录各建了一个代理（都真的走到了 startStreamRelay），
    // 但代次可能已让败者提前退出；若它已经建出代理，则必须已关闭。
    const started = relaySpy.started.slice(baseline)
    expect(started.length).toBeGreaterThanOrEqual(1)
    expect(started.length).toBeLessThanOrEqual(2)

    const su = await app.streamUrl('t1')
    if (!su.ok) throw new Error('streamUrl failed')
    const winnerPort = Number(new URL(su.value).port)
    expect(await portIsClosed(winnerPort)).toBe(false)
    for (const h of started) {
      if (h.port !== winnerPort) expect(await portIsClosed(h.port)).toBe(true)
    }
  })

  it('登出后，仍在途的那次登录不许把会话提交回来', async () => {
    const { app, origin } = await makeApp()
    const baseline = relaySpy.started.length

    // 调用 app.login() 时，函数体已经同步跑完 ++loginGeneration 并停在第一次网络往返上，
    // 所以这里的顺序是确定的：登出一定发生在它提交状态之前。
    const pending = app.login({
      origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false,
    })
    app.logout()
    const r = await pending

    expect(r.ok).toBe(false)
    expect(app.status().loggedIn).toBe(false)
    expect(app.currentOrigin()).toBeNull()

    // 若请求推进到代理创建阶段，代理必须自己关掉；更早被代次拦住时则不应创建。
    const started = relaySpy.started.slice(baseline)
    expect(started.length).toBeLessThanOrEqual(1)
    for (const handle of started) expect(await portIsClosed(handle.port)).toBe(true)
  })

  it('Cookie set pending 时对外仍未登录，logout 排队清除迟到 token 并关闭代理', async () => {
    const firstSetGate = deferred<void>()
    const setStarted = deferred<void>()
    const removalFinished = deferred<void>()
    let cookie: string | null = null
    const writer = createSessionTokenWriter({
      set: async ({ value }) => {
        setStarted.resolve()
        await firstSetGate.promise
        cookie = value
      },
      remove: async () => {
        cookie = null
        removalFinished.resolve()
      },
    })
    const baseline = relaySpy.started.length
    const srv = await startMockServer(routes())
    const save = vi.fn()
    const app = createApp({
      credentialStore: { load: () => null, save, clear: () => undefined },
      onSessionToken: writer,
    })
    cleanup = async () => { await app.close(); await srv.close() }

    const pendingLogin = app.login({
      origin: srv.baseUrl, accessCode: 'c', username: USER, password: PASS, rememberPassword: true,
    })
    await setStarted.promise
    expect(app.status().loggedIn).toBe(false)
    expect((await app.listTracks(1, 10))).toMatchObject({ ok: false, error: { kind: 'unauthorized' } })

    app.logout()
    firstSetGate.resolve()
    const result = await pendingLogin
    await removalFinished.promise

    expect(result.ok).toBe(false)
    expect(app.status().loggedIn).toBe(false)
    expect(cookie).toBeNull()
    expect(save).not.toHaveBeenCalled()
    const started = relaySpy.started.slice(baseline)
    expect(started).toHaveLength(1)
    expect(await portIsClosed(started[0].port)).toBe(true)
  })

  it('同源并发登录时胜者 token 与身份最终一致，输家 relay 被关闭', async () => {
    const firstSetGate = deferred<void>()
    const firstSetStarted = deferred<void>()
    const winnerCleanupQueued = deferred<void>()
    let cookie: string | null = null
    const cookieEvents: string[] = []
    const writer = createSessionTokenWriter({
      set: async ({ value }) => {
        cookieEvents.push(`set:start:${value}`)
        if (value === 'loser-token') {
          firstSetStarted.resolve()
          await firstSetGate.promise
        }
        cookie = value
        cookieEvents.push(`set:end:${value}`)
      },
      remove: async () => { cookieEvents.push('remove'); cookie = null },
    })
    const loginPath = '/music/api/v1/user/password-login'
    const customRoutes = routes().map((route) => route.path !== loginPath ? route : ({
      ...route,
      handler: (_request: Parameters<MockRoute['handler']>[0], response: Parameters<MockRoute['handler']>[1], body: string) => {
        const username = (JSON.parse(body) as { username: string }).username
        const isWinner = username === 'winner'
        json(response, 200, {
          code: 0, msg: '',
          data: {
            userToken: isWinner ? 'winner-token' : 'loser-token',
            user: { guid: username, name: `${username}-user`, role: 'admin', lastAccessedAt: null, createdAt: 1, updatedAt: 1 },
          },
        })
      },
    }))
    const baseline = relaySpy.started.length
    const srv = await startMockServer(customRoutes)
    const onSessionToken = (origin: string, token: string | null): Promise<void> => {
      // A same-origin replacement first queues removal of the pending origin's cookie.
      // The replacement cannot reach its own set until that removal finishes, so this is the
      // deterministic boundary proving login B has joined the FIFO behind login A's pending set.
      if (token === null) winnerCleanupQueued.resolve()
      return writer(origin, token)
    }
    const app = createApp({ credentialStore: null, onSessionToken })
    cleanup = async () => { await app.close(); await srv.close() }

    const loser = app.login({ origin: srv.baseUrl, accessCode: 'c', username: 'loser', password: PASS, rememberPassword: false })
    await firstSetStarted.promise
    const winner = app.login({ origin: srv.baseUrl, accessCode: 'c', username: 'winner', password: PASS, rememberPassword: false })
    await winnerCleanupQueued.promise
    expect(app.status().loggedIn).toBe(false)

    firstSetGate.resolve()
    const [loserResult, winnerResult] = await Promise.all([loser, winner])
    expect(loserResult.ok).toBe(false)
    expect(winnerResult.ok).toBe(true)
    expect(cookieEvents).toEqual([
      'set:start:loser-token',
      'set:end:loser-token',
      'remove',
      'set:start:winner-token',
      'set:end:winner-token',
    ])
    expect(cookie).toBe('winner-token')
    expect(app.status()).toMatchObject({ loggedIn: true, userName: 'winner-user' })
    expect((await app.listTracks(1, 10)).ok).toBe(true)

    const started = relaySpy.started.slice(baseline)
    expect(started).toHaveLength(2)
    const stream = await app.streamUrl('t1')
    if (!stream.ok) throw new Error('streamUrl failed')
    const winnerPort = Number(new URL(stream.value).port)
    expect(await portIsClosed(winnerPort)).toBe(false)
    expect(await portIsClosed(started.find((relay) => relay.port !== winnerPort)!.port)).toBe(true)
  })

  it('失败登录清理等待 relay.close 时若新登录已成功，不得移除胜者 cookie', async () => {
    const closeGate = deferred<void>()
    const closeStarted = deferred<void>()
    relaySpy.closeControl = { port: null, gate: closeGate.promise, started: () => closeStarted.resolve() }
    const baseline = relaySpy.started.length
    const cookieEvents: string[] = []
    let cookie: string | null = null
    const writer = createSessionTokenWriter({
      set: async ({ value }) => {
        cookieEvents.push(`set:${value}`)
        if (value === 'loser-token') throw new Error('simulated cookie failure')
        cookie = value
      },
      remove: async () => {
        cookieEvents.push('remove')
        cookie = null
      },
    })
    const loginPath = '/music/api/v1/user/password-login'
    const customRoutes = routes().map((route) => route.path !== loginPath ? route : ({
      ...route,
      handler: (_request: Parameters<MockRoute['handler']>[0], response: Parameters<MockRoute['handler']>[1], body: string) => {
        const username = (JSON.parse(body) as { username: string }).username
        const isWinner = username === 'winner'
        json(response, 200, {
          code: 0, msg: '',
          data: {
            userToken: isWinner ? 'winner-token' : 'loser-token',
            user: { guid: username, name: `${username}-user`, role: 'admin', lastAccessedAt: null, createdAt: 1, updatedAt: 1 },
          },
        })
      },
    }))
    const srv = await startMockServer(customRoutes)
    const app = createApp({ credentialStore: null, onSessionToken: writer })
    let loser: Promise<unknown> | null = null
    cleanup = async () => {
      closeGate.resolve()
      if (loser) await loser
      await app.close()
      for (const handle of relaySpy.started.slice(baseline)) await handle.close()
      await srv.close()
    }

    loser = app.login({ origin: srv.baseUrl, accessCode: 'c', username: 'loser', password: PASS, rememberPassword: false })
    await closeStarted.promise
    const losingRelayPort = relaySpy.closeControl.port
    expect(losingRelayPort).not.toBeNull()

    const winner = await app.login({ origin: srv.baseUrl, accessCode: 'c', username: 'winner', password: PASS, rememberPassword: false })
    expect(winner.ok).toBe(true)
    expect(app.status()).toMatchObject({ loggedIn: true, userName: 'winner-user' })
    expect(cookie).toBe('winner-token')

    closeGate.resolve()
    const loserResult = await loser
    expect(loserResult).toMatchObject({ ok: false })
    expect(cookieEvents).toEqual(['set:loser-token', 'set:winner-token'])
    expect(cookie).toBe('winner-token')
    expect(app.status()).toMatchObject({ loggedIn: true, userName: 'winner-user' })
    expect((await app.listTracks(1, 10)).ok).toBe(true)
    const stream = await app.streamUrl('t1')
    if (!stream.ok) throw new Error('winner streamUrl failed')
    const winnerPort = Number(new URL(stream.value).port)
    expect(await portIsClosed(winnerPort)).toBe(false)
    expect(await portIsClosed(losingRelayPort!)).toBe(true)
  })

  it.each([
    { label: 'null', origin: null },
    { label: 'object', origin: {} },
    { label: 'malformed string', origin: 'http://%' },
  ])('换服务器时 $label origin 也会可靠关闭旧 relay', async ({ origin: invalidOrigin }) => {
    const srv = await startMockServer(routes())
    const app = createApp({ credentialStore: null })
    const baseline = relaySpy.started.length
    cleanup = async () => {
      await app.close()
      for (const handle of relaySpy.started.slice(baseline)) await handle.close()
      await srv.close()
    }
    const initial = await app.login({
      origin: srv.baseUrl, accessCode: 'c', username: USER, password: PASS, rememberPassword: false,
    })
    expect(initial.ok).toBe(true)
    const oldRelay = relaySpy.started[relaySpy.started.length - 1]
    expect(await portIsClosed(oldRelay.port)).toBe(false)

    const failed = await app.login({
      origin: invalidOrigin as string, accessCode: 'c', username: USER, password: PASS, rememberPassword: false,
    })
    expect(failed.ok).toBe(false)
    expect(await portIsClosed(oldRelay.port)).toBe(true)
    await app.close()
    expect(await portIsClosed(oldRelay.port)).toBe(true)
  })
})

// ======================================================================
// 开机自动登录（「记住登录」）
//
// 这一组要钉的是「记住登录」从「只记用户名」变成「下次打开不用输任何东西」
// 之后的行为边界：什么时候能自动登录、凭据何时落盘、退出登录之后还算不算数，
// 以及自动登录绝不能变成一条绕过访问码校验、或由渲染进程塞凭据进来的路。
// ======================================================================
describe('开机自动登录（记住登录）', () => {
  /** 一个带「内存磁盘」的凭据存储：既能看落盘了几次，也能看落盘的**内容**。 */
  function memStore(initial: StoredCredentials | null) {
    let current = initial
    const saves: StoredCredentials[] = []
    const clears: number[] = []
    const store: CredentialStore = {
      load: () => current,
      save: (c) => { saves.push(c); current = c },
      clear: () => { clears.push(1); current = null },
    }
    return { store, saves, clears, current: () => current }
  }

  /** 起一台 mock NAS —— 自动登录用的凭据必须指向一个真实存在的服务端。 */
  async function serverWith(capture: Capture, mk: MockRoute[] = routes(capture)) {
    return startMockServer(record(capture, mk))
  }

  it('四样俱全时 autoLogin 走完整条链路：校验访问码 → 登录 → 下发令牌 → 起代理', async () => {
    const capture = newCapture()
    const srv = await serverWith(capture)
    const mem = memStore({
      origin: srv.baseUrl, username: USER, password: SECRET_PW, accessCode: ACCESS,
    })
    const app = createApp({ credentialStore: mem.store })
    cleanup = async () => { await app.close(); await srv.close() }

    // 开机那一刻：磁盘上有凭据，但还没登录
    expect(app.status().loggedIn).toBe(false)
    expect(app.status().canAutoLogin).toBe(true)
    expect(app.status().savedOrigin).toBe(srv.baseUrl)

    const r = await app.autoLogin()
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error('unreachable')
    expect(r.value.loggedIn).toBe(true)
    expect(r.value.userName).toBe(USER)
    // 服务器名来自 /sys/config，证明那一步也真的跑了
    expect(r.value.serverName).toBe('my-nas')

    // 访问码真的送到了上游，而不是被跳过
    expect(capture.requests.some((q) => q.url.startsWith('/access_code_verify'))).toBe(true)
    // 口令以 sha256 形态上线（与手填登录同一条链路）
    expect(capture.loginBody).toBeTruthy()
    expect(JSON.parse(capture.loginBody!).password).toBe(createHash('sha256').update(SECRET_PW).digest('hex'))

    // 代理起来了：能拿到播放地址（startStreamRelay 真的跑过）
    expect((await app.streamUrl('t1')).ok).toBe(true)

    // 自动登录**不重复落盘**：磁盘上那份就是它自己读来的，没有新信息可写
    expect(mem.saves).toHaveLength(0)
  })

  it('磁盘上没有凭据：明确失败、不建会话、一个网络请求都不发', async () => {
    const capture = newCapture()
    const srv = await serverWith(capture)
    const mem = memStore(null)
    const app = createApp({ credentialStore: mem.store })
    cleanup = async () => { await app.close(); await srv.close() }

    const r = await app.autoLogin()
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('unreachable')
    // 给的是明确的 kind，渲染进程据此安静地回落到表单
    expect(r.error.kind).toBe('unauthorized')
    expect(app.status().loggedIn).toBe(false)
    expect(capture.requests).toHaveLength(0)
  })

  it('少了访问码（旧版 credentials.bin 的形状）就不能自动登录', async () => {
    const capture = newCapture()
    const srv = await serverWith(capture)
    // C3 那一版落盘的就是这个形状：有 origin/username/password，没有 accessCode
    const mem = memStore({ origin: srv.baseUrl, username: USER, password: SECRET_PW })
    const app = createApp({ credentialStore: mem.store })
    cleanup = async () => { await app.close(); await srv.close() }

    // canAutoLogin 交给界面：为 false 时渲染进程根本不会去试
    expect(app.status().canAutoLogin).toBe(false)
    expect(app.status().rememberPassword).toBe(true)

    const r = await app.autoLogin()
    expect(r.ok).toBe(false)
    // 一次网络请求都没发：没有访问码，连第一步都过不去
    expect(capture.requests).toHaveLength(0)
  })

  it('自动登录失败（口令已失效）时不建会话、也不把令牌留在 cookie 里', async () => {
    const capture = newCapture()
    // 这台 NAS 拒绝登录
    const srv = await serverWith(capture, [
      ...baseRoutes(capture).filter((x) => x.path !== '/music/api/v1/user/password-login'),
      {
        method: 'POST',
        path: '/music/api/v1/user/password-login',
        handler: (_r, res, body) => {
          capture.loginBody = body
          json(res, 200, { code: 100001, msg: '密码错误', data: null })
        },
      },
    ])
    const tokens: Array<string | null> = []
    const mem = memStore({ origin: srv.baseUrl, username: USER, password: 'stale-pw', accessCode: ACCESS })
    const app = createApp({
      credentialStore: mem.store,
      onSessionToken: (_o, t) => { tokens.push(t) },
    })
    cleanup = async () => { await app.close(); await srv.close() }

    const r = await app.autoLogin()
    expect(r.ok).toBe(false)
    expect(app.status().loggedIn).toBe(false)
    expect(app.status().userName).toBeNull()
    // 失败路径也要把会话令牌清掉（C8）：否则磁盘上留着旧的 music-token，
    // 而 client 已经没了 —— 成了一枚悬空凭据。
    expect(tokens).toContain(null)
    expect(tokens).not.toContain(TOKEN)
    // 失败不动磁盘：口令错了是用户的事，删掉凭据会连「地址与用户名已预填」都失去
    expect(mem.saves).toHaveLength(0)
    expect(mem.current()?.password).toBe('stale-pw')
  })

  it('autoLogin 只认磁盘上的凭据，塞进来的参数一概不理会', async () => {
    const capture = newCapture()
    const srv = await serverWith(capture)
    const mem = memStore({ origin: srv.baseUrl, username: USER, password: SECRET_PW, accessCode: ACCESS })
    const app = createApp({ credentialStore: mem.store })
    cleanup = async () => { await app.close(); await srv.close() }

    // 类型上不接受参数；运行时即使有人塞了，也必须是「以磁盘为准」。
    // 这一条挡的是「把自动登录做成一条能注入凭据 / 跳过访问码的 IPC」。
    await (app.autoLogin as unknown as (x: unknown) => Promise<unknown>)({
      origin: 'https://evil.example', accessCode: 'evil', username: 'evil', password: 'evil',
    })

    expect(capture.requests.filter((q) => q.url.includes('password-login'))).toHaveLength(1)
    // 请求打到的是磁盘上那台服务器（mock），不是参数里那台
    expect(capture.requests.some((q) => q.url.includes('evil.example'))).toBe(false)
  })

  it('勾了记住登录：origin / username / password / accessCode 四样都落盘', async () => {
    const mem = memStore(null)
    const { app, origin } = await makeApp(mem.store)
    await app.login({ origin, accessCode: ACCESS, username: USER, password: SECRET_PW, rememberPassword: true })

    expect(mem.saves).toHaveLength(1)
    expect(mem.saves[0]).toEqual({ origin, username: USER, password: SECRET_PW, accessCode: ACCESS })
    // 落盘成功后视图状态立刻跟上，不必等重启
    expect(app.status().canAutoLogin).toBe(true)
    expect(app.status().savedOrigin).toBe(origin)
  })

  it('没勾记住登录：只落盘 origin 与 username，两个秘密一个都不写', async () => {
    const mem = memStore(null)
    const { app, origin } = await makeApp(mem.store)
    await app.login({ origin, accessCode: ACCESS, username: USER, password: SECRET_PW, rememberPassword: false })

    expect(mem.saves).toHaveLength(1)
    // 用键集合钉住：写成 {..., password: undefined} 也是一条泄漏路径，
    // 任何一处「顺手」的展开都可能把 undefined 换成真值。
    expect(Object.keys(mem.saves[0]).sort()).toEqual(['origin', 'username'])
    expect(app.status().canAutoLogin).toBe(false)
    // 但地址与用户名仍要预填：下次只剩两个秘密字段要打
    expect(app.status().savedOrigin).toBe(origin)
    expect(app.status().savedUsername).toBe(USER)
  })

  it('落盘失败（safeStorage 不可用）时不会谎报「下次能自动登录」', async () => {
    const failing: CredentialStore = {
      load: () => null,
      save: () => { throw new Error('系统加密不可用') },
      clear: () => { /* 无关 */ },
    }
    const { app, origin } = await makeApp(failing)
    // 登录本身必须成功：落盘失败只意味着「下次还得手打」
    const r = await app.login({ origin, accessCode: ACCESS, username: USER, password: SECRET_PW, rememberPassword: true })
    expect(r.ok).toBe(true)
    expect(app.status().loggedIn).toBe(true)
    // 但界面不能被承诺一个并不存在的自动登录
    expect(app.status().canAutoLogin).toBe(false)
  })

  it('取消记住登录但保存失败时保留旧账号四字段并显示固定警告，登出后警告仍可见', async () => {
    const previous: StoredCredentials = {
      origin: 'https://nas-a.local:5666', username: 'account-A', password: 'old-secret', accessCode: 'old-access',
    }
    const failing: CredentialStore = {
      load: () => previous,
      save: () => { throw new Error('private disk failure') },
      clear: () => undefined,
    }
    const { app, origin } = await makeApp(failing)

    const result = await app.login({ origin, accessCode: ACCESS, username: 'account-B', password: SECRET_PW, rememberPassword: false })

    expect(result.ok).toBe(true)
    expect(app.status()).toMatchObject({
      loggedIn: true,
      rememberPassword: true,
      savedUsername: 'account-A',
      savedOrigin: previous.origin,
      canAutoLogin: true,
    })
    expect(app.status().credentialWarning).toContain('下次启动仍可能使用之前保存的账号自动登录')
    expect(JSON.stringify(app.status())).not.toContain('private disk failure')
    expect(JSON.stringify(app.status())).not.toContain('old-secret')

    app.logout()
    expect(app.status().loggedIn).toBe(false)
    expect(app.status().credentialWarning).toContain('下次启动仍可能使用之前保存的账号自动登录')
  })

  it('旧账号凭据保存失败后，新账号后续保存成功会整体替换状态并清除警告', async () => {
    const previous: StoredCredentials = {
      origin: 'https://nas-a.local:5666', username: 'account-A', password: 'old-secret', accessCode: 'old-access',
    }
    let stored: StoredCredentials | null = previous
    let failSave = true
    const store: CredentialStore = {
      load: () => stored,
      save: (credentials) => {
        if (failSave) throw new Error('private disk failure')
        stored = credentials
      },
      clear: () => { stored = null },
    }
    const { app, origin } = await makeApp(store)

    const failed = await app.login({ origin, accessCode: ACCESS, username: 'account-B', password: SECRET_PW, rememberPassword: false })
    expect(failed.ok).toBe(true)
    expect(app.status()).toMatchObject({
      rememberPassword: true,
      savedUsername: 'account-A',
      savedOrigin: previous.origin,
      canAutoLogin: true,
    })
    expect(app.status().credentialWarning).toContain('下次启动仍可能使用之前保存的账号自动登录')

    failSave = false
    const succeeded = await app.login({ origin, accessCode: ACCESS, username: 'account-B', password: SECRET_PW, rememberPassword: false })

    expect(succeeded.ok).toBe(true)
    expect(stored).toEqual({ origin, username: 'account-B' })
    expect(app.status()).toMatchObject({
      rememberPassword: false,
      savedUsername: 'account-B',
      savedOrigin: origin,
      canAutoLogin: false,
      credentialWarning: null,
    })
  })

  it('Cookie set 失败时登录回滚，受保护 API 保持 unauthorized 且关闭候选代理', async () => {
    const save = vi.fn()
    const store: CredentialStore = { load: () => null, save, clear: () => undefined }
    const baseline = relaySpy.started.length
    const srv = await startMockServer(record(newCapture(), routes()))
    const app = createApp({
      credentialStore: store,
      onSessionToken: async (_origin, token) => {
        if (token !== null) throw new Error('private cookie failure')
      },
    })
    cleanup = async () => { await app.close(); await srv.close() }
    const origin = srv.baseUrl
    const result = await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: true })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.message).toBe('无法保存登录会话，请检查连接后重试登录。')
    expect(app.status().loggedIn).toBe(false)
    expect(app.currentOrigin()).toBeNull()
    expect((await app.listTracks(1, 10))).toMatchObject({ ok: false, error: { kind: 'unauthorized' } })
    expect(save).not.toHaveBeenCalled()
    const candidateRelays = relaySpy.started.slice(baseline)
    expect(candidateRelays).toHaveLength(1)
    expect(await portIsClosed(candidateRelays[0].port)).toBe(true)
  })

  it('退出登录不抹掉已保存的凭据（下次开机仍然自动登录）', async () => {
    const capture = newCapture()
    const srv = await serverWith(capture)
    const mem = memStore({ origin: srv.baseUrl, username: USER, password: SECRET_PW, accessCode: ACCESS })
    const app = createApp({ credentialStore: mem.store })
    cleanup = async () => { await app.close(); await srv.close() }

    await app.autoLogin()
    expect(app.status().loggedIn).toBe(true)
    app.logout()

    expect(app.status().loggedIn).toBe(false)
    // 会话没了，凭据还在
    expect(mem.clears).toHaveLength(0)
    expect(mem.current()).toEqual({ origin: srv.baseUrl, username: USER, password: SECRET_PW, accessCode: ACCESS })
    expect(app.status().canAutoLogin).toBe(true)
    // 退出后立刻再自动登录仍然有效（真实触发时机由渲染进程保证只在开机跑一次）
    expect((await app.autoLogin()).ok).toBe(true)
  })
})
