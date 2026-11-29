import { describe, it, expect, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { FnMusicClient } from '../src/main/api/client'
import { startMockServer, header, json, type MockRoute } from './helpers/mockServer'

const USER = 'testuser'
const PASS = 'hunter2'
const SHA = createHash('sha256').update(PASS, 'utf8').digest('hex')
const TOKEN = 'a'.repeat(32)
/** 访问码 cookie 的值：契约规定由服务端在 /access_code_verify 成功时 Set-Cookie 下发 */
const ACCESS_COOKIE = 'ac123'

let cleanup: (() => Promise<void>) | null = null
afterEach(async () => {
  if (cleanup) { await cleanup(); cleanup = null }
})

interface Captured {
  loginBody?: { username?: string; password?: string; deviceId?: string }
  listCalled?: boolean
  postBody?: string
  postContentType?: string
}

function routes(cap: Captured): MockRoute[] {
  return [
    {
      method: 'GET',
      path: '/access_code_verify',
      handler: (_r, res) => {
        res.writeHead(204, { 'set-cookie': `os-access-code=${ACCESS_COOKIE}; Path=/` })
        res.end()
      },
    },
    {
      method: 'POST',
      path: '/music/api/v1/user/password-login',
      handler: (req, res, body) => {
        cap.loginBody = JSON.parse(body)
        json(res, 200, {
          code: 0, msg: '',
          data: { userToken: TOKEN, user: { guid: 'g1', name: USER, role: 'admin', lastAccessedAt: null, createdAt: 1, updatedAt: 2 } },
        })
      },
    },
    {
      method: 'GET',
      path: '/music/api/v1/track/list',
      handler: (_req, res) => {
        // C7：client 不再手动拼 Cookie 头，token 的携带是注入 fetch 层的职责，
        // 因此这里的 mock 也不再按 cookie 门禁（那份验证移到 app 层 onSessionToken 与 E2E）。
        cap.listCalled = true
        json(res, 200, { code: 0, msg: '', data: { list: [], total: 0, sort: 'title,asc' } })
      },
    },
    {
      method: 'POST',
      path: '/music/api/v1/user/logout',
      handler: (req, res, body) => {
        cap.postBody = body
        cap.postContentType = header(req, 'content-type')
        json(res, 200, { code: 0, msg: '', data: { done: true } })
      },
    },
    {
      method: 'GET',
      path: '/music/api/v1/sys/config',
      handler: (_r, res) => json(res, 200, {
        code: 0, msg: '',
        data: { nasOAuth: { clientId: 'X' }, serverGUID: 'sg', serverName: 'my-nas', serverVersion: '1.0.1', mediasrvVersion: '0.8.41' },
      }),
    },
  ]
}

async function loggedInClient(): Promise<{ client: FnMusicClient; cap: Captured }> {
  const cap: Captured = {}
  const srv = await startMockServer(routes(cap))
  cleanup = srv.close
  const client = new FnMusicClient({ origin: srv.baseUrl })
  await client.verifyAccessCode('code')
  await client.login(USER, PASS)
  return { client, cap }
}

describe('FnMusicClient.login', () => {
  it('提交 sha256(密码) 的 hex，而非明文', async () => {
    const { cap } = await loggedInClient()
    expect(cap.loginBody?.password).toBe(SHA)
    expect(cap.loginBody?.password).not.toBe(PASS)
    expect(cap.loginBody?.password).toHaveLength(64)
  })

  it('提交 username 与 32 位 hex 的 deviceId', async () => {
    const { cap } = await loggedInClient()
    expect(cap.loginBody?.username).toBe(USER)
    expect(cap.loginBody?.deviceId).toMatch(/^[0-9a-f]{32}$/)
  })

  it('deviceId 在同一客户端内保持不变', async () => {
    const { client, cap } = await loggedInClient()
    const first = cap.loginBody?.deviceId
    await client.login(USER, PASS)
    expect(cap.loginBody?.deviceId).toBe(first)
  })

  it('返回 userToken 与 user', async () => {
    const { client } = await loggedInClient()
    expect(client.hasToken).toBe(true)
    const r = await client.login(USER, PASS)
    expect(r.userToken).toBe(TOKEN)
    expect(r.user.name).toBe(USER)
  })

  it('账号密码错误（code 120001）抛出 kind=server 且 code=120001，而非 unauthorized', async () => {
    // 必须【同时】断言 kind：只断言 code 的话，把 120001 映射成 unauthorized
    // （"登录失败 = 鉴权失败" 是很自然的错法）照样能通过，而后果是上层
    // 触发重新登录循环——这正是本任务要避免的。
    const srv = await startMockServer([
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(204); res.end() } },
      {
        method: 'POST', path: '/music/api/v1/user/password-login',
        handler: (_r, res) => json(res, 200, { code: 120001, msg: '账号或密码错误', data: null }),
      },
    ])
    cleanup = srv.close
    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.verifyAccessCode('code')
    await expect(client.login(USER, 'bad')).rejects.toMatchObject({ code: 120001, kind: 'server' })
    // 反向确认：错误密码不应该把登录态"写坏"成已登录
    expect(client.hasToken).toBe(false)
  })

  it('响应 code=0 但缺少 userToken 时抛错，而不是把空 token 存进 jar', async () => {
    // 守卫：少了这道判断，jar 里会出现字面量 undefined 的 music-token，
    // hasToken 变 true、后续请求全部 401，故障点与原因相隔极远。
    const srv = await startMockServer([
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(204); res.end() } },
      {
        method: 'POST', path: '/music/api/v1/user/password-login',
        handler: (_r, res) => json(res, 200, { code: 0, msg: '', data: { user: null } }),
      },
    ])
    cleanup = srv.close
    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.verifyAccessCode('code')
    await expect(client.login(USER, PASS)).rejects.toMatchObject({ kind: 'server' })
    expect(client.hasToken).toBe(false)
    expect(client.cookieHeader()).not.toContain('music-token')
  })
})

describe('FnMusicClient 鉴权请求', () => {
  it('登录后 get() 正常返回数据', async () => {
    // C7：client 不再手动拼 Cookie 头——music-token 的携带是注入 fetch 层
    // （生产 net.fetch + Chromium cookie 存储，经 app 层 onSessionToken 写入）的职责。
    // 这里只验证登录态（hasToken）与请求本身真的发出去了。
    const { client, cap } = await loggedInClient()
    expect(client.hasToken).toBe(true)
    const paged = await client.get<{ list: unknown[]; total: number }>('/track/list', { page: 1, size: 3 })
    expect(paged.total).toBe(0)
    expect(cap.listCalled).toBe(true)
  })

  it('访问码与登录态两个 cookie 都确实存进了 jar', async () => {
    // 不能拿「没抛错」当作 cookie 已存下的证据。
    // CookieJar 的兜底守卫只能发现 getSetCookie() 方法缺失，
    // 发现不了它存在但返回空数组的情形（例如在 Chromium 渲染进程里
    // Set-Cookie 会被过滤）。直接断言 jar 的真实内容才可靠。
    const { client } = await loggedInClient()
    const header = client.cookieHeader()
    expect(header).toContain(`music-token=${TOKEN}`)
    expect(header).toContain(`os-access-code=${ACCESS_COOKIE}`)
  })

  it('未登录时 get() 抛出 kind=unauthorized', async () => {
    // 服务端确实被问到了：本用例的 401 来自服务端（code 99999），
    // 不是客户端凭「没有 token」自己造了一个 unauthorized——mock 只回 401，
    // 客户端要拿到 unauthorized 必须真的走完一次网络往返。
    let listCalled = false
    const srv = await startMockServer([
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(204); res.end() } },
      { method: 'GET', path: '/music/api/v1/track/list', handler: (_r, res) => {
        listCalled = true
        json(res, 401, { code: 99999, msg: 'INVALID TOKEN', data: null })
      } },
    ])
    cleanup = srv.close
    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.verifyAccessCode('code')
    await expect(client.get('/track/list')).rejects.toMatchObject({ kind: 'unauthorized' })
    expect(listCalled).toBe(true)
  })

  it('clearToken 后 hasToken 为 false，且访问码 cookie 仍保留', async () => {
    const { client } = await loggedInClient()
    client.clearToken()
    expect(client.hasToken).toBe(false)
    // clearToken 只清登录态：连访问码一起清掉会让后续请求失去放行凭据
    expect(client.cookieHeader()).not.toContain('music-token')
    expect(client.cookieHeader()).toContain(`os-access-code=${ACCESS_COOKIE}`)
  })

  it('getPublic 不需要 token', async () => {
    const srv = await startMockServer(routes({}))
    cleanup = srv.close
    const client = new FnMusicClient({ origin: srv.baseUrl })
    const cfg = await client.getPublic<{ serverName: string }>('/sys/config')
    expect(cfg.serverName).toBe('my-nas')
  })

  it('get() 把查询参数拼进 URL', async () => {
    let seenUrl = ''
    const srv = await startMockServer([
      {
        method: 'GET', path: '/music/api/v1/search/track',
        handler: (req, res) => {
          seenUrl = req.url ?? ''
          json(res, 200, { code: 0, msg: '', data: { list: [], total: 0 } })
        },
      },
    ])
    cleanup = srv.close
    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.get('/search/track', { q: 'love', page: 1, size: 3 })
    expect(seenUrl).toBe('/music/api/v1/search/track?q=love&page=1&size=3')
  })

  it('post() 发送 JSON body 且 content-type 正确', async () => {
    const { client, cap } = await loggedInClient()
    const r = await client.post<{ done: boolean }>('/user/logout', { reason: 'quit' })
    expect(r.done).toBe(true)
    expect(cap.postBody).toBe('{"reason":"quit"}')
    expect(cap.postContentType).toContain('application/json')
  })

  it('响应体不是 JSON 时归为 server，而不是让 SyntaxError 逃逸', async () => {
    // 隔离 readJson 的 try/catch。删掉它，JSON.parse 会抛 SyntaxError，
    // 直接穿透 login()/get() 的错误分类，调用方拿到的是一个
    // 与 ApiError 无关的异常。
    const srv = await startMockServer([
      {
        method: 'GET',
        path: '/music/api/v1/track/list',
        handler: (_r, res) => {
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end('<html>not json</html>')
        },
      },
    ])
    cleanup = srv.close
    const client = new FnMusicClient({ origin: srv.baseUrl })
    // 同时断言 status：只查 kind 的话，若前缀写错打到 mock 的 404 兜底页，
    // 同样是 'server'，本用例会因错误的原因通过。
    await expect(client.get('/track/list')).rejects.toMatchObject({ kind: 'server', status: 200 })
  })
})
