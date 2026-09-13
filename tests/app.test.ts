import { describe, it, expect, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { createApp, type AppState } from '../src/main/app'
import { FETCH_BLOCKED_PORTS, startMockServer, json, type MockRoute } from './helpers/mockServer'
import type { CredentialStore, StoredCredentials } from '../src/main/credentials'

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

/** 记录 login 请求体的容器，用来断言口令只以 sha256 形态上线 */
type Capture = { loginBody?: string }

function routes(capture?: Capture): MockRoute[] {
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
    { method: 'GET', path: '/music/api/v1/track/stream', handler: (_r, res) => {
      res.writeHead(206, { 'content-type': 'audio/flac', 'accept-ranges': 'bytes', 'content-range': 'bytes 0-3/100' })
      res.end(Buffer.from('fLaC'))
    } },
  ]
}

async function makeApp(store: CredentialStore | null = null, mkRoutes: MockRoute[] = routes()) {
  const srv = await startMockServer(mkRoutes)
  const app = createApp({ credentialStore: store })
  cleanup = async () => { await app.close(); await srv.close() }
  return { app, origin: srv.baseUrl }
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

  it('登录成功后写入凭据；未勾选记住密码时不落盘口令', async () => {
    const { store, saves } = recordingStore()
    const { app, origin } = await makeApp(store)
    const r = await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    expect(r.ok).toBe(true)
    expect(saves).toHaveLength(1)
    expect(saves[0].origin).toBe(origin)
    expect(saves[0].username).toBe(USER)
    expect(saves[0].accessCode).toBe('c')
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
    const capture: Capture = {}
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
