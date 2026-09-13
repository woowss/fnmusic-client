import { describe, it, expect, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { createConnection } from 'node:net'
import { createApp, type AppState } from '../src/main/app'
import { FETCH_BLOCKED_PORTS, header, startMockServer, json, type MockRoute } from './helpers/mockServer'
import type { CredentialStore, StoredCredentials } from '../src/main/credentials'
import type { RelayDeps, RelayHandle } from '../src/main/relay'

// 只记录 startStreamRelay 建出来的 handle，实现仍然走真的。
// 「并发登录泄漏了一个监听端口」这件事在测试里没有别的观察点：
// 那个孤儿代理的地址从未被返回给任何人，只能从建过几个 handle 入手查。
const relaySpy = vi.hoisted(() => ({ started: [] as Array<{ port: number }> }))

vi.mock('../src/main/relay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/relay')>()
  return {
    ...actual,
    startStreamRelay: async (deps: RelayDeps): Promise<RelayHandle> => {
      const handle = await actual.startStreamRelay(deps)
      relaySpy.started.push(handle)
      return handle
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
})

/** mock 服务端实际收到的请求。mock 只按 pathname 匹配，query 与 Cookie 必须自己留证。 */
type RequestLog = { url: string; cookie: string | undefined }
/** 记录 login 请求体的容器，用来断言口令只以 sha256 形态上线 */
type Capture = { loginBody?: string; requests: RequestLog[] }

function newCapture(): Capture {
  return { requests: [] }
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
      data: { nasOAuth: { clientId: 'x' }, serverGUID: 'sg', serverName: 'kotomi', serverVersion: '1.0.1', mediasrvVersion: '0.8.41' },
    }) },
    { method: 'GET', path: '/music/api/v1/track/list', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [TRACK], total: 1, sort: 'title,asc' } }) },
    { method: 'GET', path: '/music/api/v1/album/list', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [{ guid: 'al1', name: '专辑', coverId: null, releaseDate: null, barcode: null, createdAt: 1, updatedAt: 1, artists: [], trackCount: 3 }], total: 1 } }) },
    { method: 'GET', path: '/music/api/v1/artist/list', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [{ guid: 'ar1', name: '歌手', coverId: null, createdAt: 1, updatedAt: 1, trackCount: 3, albumCount: 1 }], total: 1 } }) },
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
      capture.requests.push({ url: req.url ?? '', cookie: header(req, 'cookie') })
      r.handler(req, res, body)
    },
  }))
}

async function makeApp(store: CredentialStore | null = null, mkRoutes: MockRoute[] = routes()) {
  const capture = newCapture()
  const srv = await startMockServer(record(capture, mkRoutes))
  const app = createApp({ credentialStore: store })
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
    expect(app.status().serverName).toBe('kotomi')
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

  it('登录失败不回调 token', async () => {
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
    expect(events).toEqual([])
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
    expect(app.status().serverName).toBe('kotomi')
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
    // 字段集固定：多出 token / password 之类的字段必须让用例变红
    expect(Object.keys(st).sort()).toEqual(
      ['loggedIn', 'rememberPassword', 'savedUsername', 'serverName', 'userName']
    )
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
// R1：凭据注入闭包。
//
// relay 存在的**唯一**理由就是 <audio>/<img> 带不了请求头。下面几条把
// 「上游究竟收到了什么」钉死：删掉三处 Cookie、或把同源/跨源剥离写反，必须变红。
// 其中「永远保留」那个方向最危险——它会把 music-token 交给任意 CDN 主机。
// ——————————————————————————————————————————————————————————————

describe('凭据注入闭包', () => {
  it('stream 上游收到含 music-token 的 Cookie', async () => {
    const { app, origin, capture } = await makeApp()
    await loginOnFetchableRelay(app, origin)
    const r = await app.streamUrl('t1')
    if (!r.ok) throw new Error('streamUrl failed')
    const audio = await fetch(r.value, { headers: { Range: 'bytes=0-3' } })
    expect(audio.status).toBe(206)
    await audio.arrayBuffer()

    const hit = capture.requests.find((q) => q.url.startsWith('/music/api/v1/track/stream'))
    expect(hit).toBeDefined()
    // 比到 token 的值为止：只比 'music-token=' 的话，注入空值或别人的凭据也会绿
    expect(hit?.cookie).toContain(`music-token=${TOKEN}`)
  })

  it('cover 上游收到含 music-token 的 Cookie', async () => {
    const { app, origin, capture } = await makeApp()
    await loginOnFetchableRelay(app, origin)
    const r = await app.coverUrl('track_abc')
    if (!r.ok) throw new Error('coverUrl failed')
    const img = await fetch(r.value)
    expect(img.status).toBe(200)
    await img.arrayBuffer()

    const hit = capture.requests.find((q) => q.url.startsWith('/music/api/v1/static/cover'))
    expect(hit).toBeDefined()
    expect(hit?.cookie).toContain(`music-token=${TOKEN}`)
  })

  it('跨源 302：第二跳的 CDN 一个 cookie 都收不到', async () => {
    // 第二台 mock 服务端 = 第三方 CDN（端口不同即源不同）
    const cdnCapture = newCapture()
    const cdn = await startMockServer(record(cdnCapture, [
      { method: 'GET', path: '/cdn/audio.flac', handler: (_r, res) => {
        res.writeHead(200, { 'content-type': 'audio/flac' })
        res.end(Buffer.from('CDN!'))
      } },
    ]))

    const originCapture = newCapture()
    const srv = await startMockServer(record(originCapture, [
      ...baseRoutes(),
      { method: 'GET', path: '/music/api/v1/track/stream', handler: (_r, res) => {
        // 网盘来源的曲目就是这样 302 出去的
        res.writeHead(302, { location: `${cdn.baseUrl}/cdn/audio.flac` })
        res.end()
      } },
    ]))

    const app = createApp({ credentialStore: null })
    cleanup = async () => { await app.close(); await srv.close(); await cdn.close() }

    await loginOnFetchableRelay(app, srv.baseUrl)
    const r = await app.streamUrl('t1')
    if (!r.ok) throw new Error('streamUrl failed')
    const audio = await fetch(r.value)
    expect(audio.status).toBe(200)
    expect(await audio.text()).toBe('CDN!')

    // 锚点：第一跳**必须**带凭据。少了它，「第二跳没 cookie」就可能只是
    // 「压根没注入」的另一种表现，本用例会因错误的原因通过。
    const hop1 = originCapture.requests.find((q) => q.url.startsWith('/music/api/v1/track/stream'))
    expect(hop1?.cookie).toContain(`music-token=${TOKEN}`)

    // 第二跳是别人的主机：什么 cookie 都不许带（os-access-code 同理）
    expect(cdnCapture.requests).toHaveLength(1)
    expect(cdnCapture.requests[0].url).toBe('/cdn/audio.flac')
    expect(cdnCapture.requests[0].cookie).toBeUndefined()
  })

  it('同源 302：第二跳仍然带着 music-token', async () => {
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
    const app = createApp({ credentialStore: null })
    cleanup = async () => { await app.close(); await srv.close() }

    await loginOnFetchableRelay(app, srv.baseUrl)
    const r = await app.streamUrl('t1')
    if (!r.ok) throw new Error('streamUrl failed')
    const audio = await fetch(r.value)
    expect(audio.status).toBe(200)
    expect(await audio.text()).toBe('SAME')

    const hop2 = capture.requests.find((q) => q.url === '/cdn/audio.flac')
    expect(hop2).toBeDefined()
    // 同源必须保留：一律剥离的话，网盘曲目的第二跳会直接 401
    expect(hop2?.cookie).toContain(`music-token=${TOKEN}`)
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

  it('createApp 即回填 savedUsername / rememberPassword，且不夹带口令与访问码', async () => {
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
    // 回填不等于已登录：磁盘上有凭据也要用户点一次登录
    expect(st.loggedIn).toBe(false)
    expect(st.userName).toBeNull()

    // 跨出主进程的只有用户名与一个布尔位
    expect(Object.keys(st).sort()).toEqual(
      ['loggedIn', 'rememberPassword', 'savedUsername', 'serverName', 'userName']
    )
    const serialized = JSON.stringify(st)
    expect(serialized).not.toContain('saved-pw-1234')
    expect(serialized).not.toContain('saved-ac-9000')
    // 连源都不出去：渲染进程只需要用户名，origin 由用户在表单里填
    expect(serialized).not.toContain('nas.local')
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
    // 因此「多余的有没有被关掉」才有内容可查。
    const started = relaySpy.started.slice(baseline)
    expect(started).toHaveLength(2)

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

    // 它中途建出来的代理必须自己关掉，不能留成孤儿
    const started = relaySpy.started.slice(baseline)
    expect(started).toHaveLength(1)
    expect(await portIsClosed(started[0].port)).toBe(true)
  })
})
