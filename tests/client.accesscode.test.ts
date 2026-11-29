import { describe, it, expect, afterEach } from 'vitest'
import type { IncomingMessage } from 'node:http'
import { FnMusicClient } from '../src/main/api/client'
import { startMockServer, accessCodeHeader, header, json, type MockRoute } from './helpers/mockServer'

const CODE = 'test-access-code'
/** 非 ASCII 访问码：用来区分 base64(UTF-8) 与 base64(latin1) —— 纯 ASCII 时两者结果相同，测不出来 */
const NON_ASCII_CODE = '访问码-abcd-テスト-🎵'
const EXPECTED_B64 = Buffer.from(CODE, 'utf8').toString('base64')

interface Captured {
  code?: string
  source?: string
  cookie?: string
  path?: string
  method?: string
}

/** 本文件启动过的服务端，afterEach 统一关闭，避免端口与句柄泄漏 */
const servers: Array<{ close(): Promise<void> }> = []
afterEach(async () => {
  while (servers.length) await servers.pop()!.close()
})

async function start(routes: MockRoute[]) {
  const srv = await startMockServer(routes)
  servers.push(srv)
  return srv
}

/** 记录请求头与路径，供断言使用 */
function record(into: Captured) {
  return (req: IncomingMessage): void => {
    into.code = accessCodeHeader(req)
    into.source = header(req, 'x-access-source')
    into.cookie = header(req, 'cookie')
    into.path = req.url
    into.method = req.method
  }
}

/** 单条成功路由：记录请求后回 204（可附加额外响应头） */
function okRoute(into: Captured, extraHeaders: Record<string, string> = {}): MockRoute {
  return {
    method: 'GET',
    path: '/access_code_verify',
    handler: (req, res) => {
      record(into)(req)
      res.writeHead(204, extraHeaders)
      res.end()
    },
  }
}

/** 单条失败路由：无条件返回给定状态码，不看任何请求头 —— 保证失败用例不会因「头没发对」而假绿 */
function statusRoute(status: number, into?: Captured): MockRoute {
  return {
    method: 'GET',
    path: '/access_code_verify',
    handler: (req, res) => {
      if (into) record(into)(req)
      res.writeHead(status)
      res.end()
    },
  }
}

describe('FnMusicClient.verifyAccessCode', () => {
  it('正确访问码返回 204 且不抛错', async () => {
    const captured: Captured = {}
    const srv = await start([
      {
        method: 'GET',
        path: '/access_code_verify',
        handler: (req, res) => {
          record(captured)(req)
          // 以「访问码头 == base64(UTF-8(code))」作为放行条件，与真实服务端一致
          if (captured.code !== EXPECTED_B64) {
            res.writeHead(401)
            res.end()
            return
          }
          res.writeHead(204, { 'set-cookie': 'os-access-code=abc123; Path=/' })
          res.end()
        },
      },
    ])

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await expect(client.verifyAccessCode(CODE)).resolves.toBeUndefined()
    // 仅断言 resolves 会放过「压根不发请求」的空实现，因此必须确认请求真的发生过、
    // 且带上了正确的访问码头（mock 只在这两者都成立时才回 204）。
    expect(captured.code).toBe(EXPECTED_B64)
    expect(captured.path).toBe('/access_code_verify')
  })

  it('请求打在站点根路径，且方法为 GET', async () => {
    // 隔离「路径不能挂在 /music 前缀下」这条契约：mock 只注册了根路径的 GET，
    // 若实现把端点挂到 API_PREFIX 下、或改用别的 HTTP 方法，路由不匹配 → 404 →
    // verifyAccessCode 抛出 server 错误，本用例变红。
    const captured: Captured = {}
    const srv = await start([okRoute(captured)])

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.verifyAccessCode(CODE)

    expect(captured.path).toBe('/access_code_verify')
    expect(captured.method).toBe('GET')
  })

  it('访问码按 base64(UTF-8) 编码（非 ASCII 访问码）', async () => {
    // 隔离编码方式：用 btoa(原始字符串) 或 Buffer.from(code,'latin1') 都会得到不同的结果。
    // 访问码是用户自己设的，含中文/emoji 完全可能。
    const captured: Captured = {}
    const srv = await start([okRoute(captured)])

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.verifyAccessCode(NON_ASCII_CODE)

    const utf8 = Buffer.from(NON_ASCII_CODE, 'utf8').toString('base64')
    const latin1 = Buffer.from(NON_ASCII_CODE, 'latin1').toString('base64')
    // 先证明这个访问码确实能区分两种编码，否则本用例是空转（ASCII 样例下二者相同）
    expect(utf8).not.toBe(latin1)
    expect(captured.code).toBe(utf8)
    expect(captured.code).not.toBe(latin1)
  })

  it('x-access-source 恰为 app（不是 web）', async () => {
    const captured: Captured = {}
    const srv = await start([okRoute(captured)])

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.verifyAccessCode(CODE)

    expect(captured.source).toBe('app')
  })

  // 契约：401 / 403 / 429 三种都表示「访问码错误」。逐个状态码单独跑，
  // 少映射任意一种（例如漏了 403）都会让对应那条变红。
  it.each([401, 403, 429])('HTTP %i 映射为 kind=access-code', async (status) => {
    const captured: Captured = {}
    const srv = await start([statusRoute(status, captured)])

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await expect(client.verifyAccessCode(CODE)).rejects.toMatchObject({
      kind: 'access-code',
      status,
    })
    // 请求确实发出去了，排除「压根没请求就抛错」的假绿
    expect(captured.path).toBe('/access_code_verify')
  })

  it('其他非 2xx（HTTP 500）映射为 kind=server，而非 access-code', async () => {
    // 负向对照：没有这条，「所有失败都判成访问码错误」的实现照样能通过上面三个用例，
    // 用户会被告知「访问码错误」而实际问题在服务端。
    const srv = await start([
      {
        method: 'GET',
        path: '/access_code_verify',
        handler: (_req, res) => json(res, 500, { code: 500, msg: 'internal error', data: null }),
      },
    ])

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await expect(client.verifyAccessCode(CODE)).rejects.toMatchObject({
      kind: 'server',
      status: 500,
    })
  })

  it('成功响应仍带 X-Trim-Safe-Code-Challenge: 1 时，照样视为成功', async () => {
    // 契约明确记录的陷阱：成功时该响应头依旧存在，只能看状态码。
    // 若实现改成「有该头即判定未通过」，本用例变红。
    const captured: Captured = {}
    const srv = await start([okRoute(captured, { 'x-trim-safe-code-challenge': '1' })])

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await expect(client.verifyAccessCode(CODE)).resolves.toBeUndefined()
    expect(captured.path).toBe('/access_code_verify')
  })

  it('连接失败时抛出 kind=network', async () => {
    // 端口必须【不在】mockServer 的 FETCH_BLOCKED_PORTS 表里。
    // 用 127.0.0.1:1 是错的：1 本身就被 fetch 禁用，undici 在建连前就抛
    // bad port，根本走不到 ECONNREFUSED——用例会因错误的原因通过。
    // 取一个高位、未被禁用且无人监听的端口。
    const client = new FnMusicClient({ origin: 'http://127.0.0.1:49999' })
    await expect(client.verifyAccessCode(CODE)).rejects.toMatchObject({ kind: 'network' })
  })

  it('fetch 抛错时映射为 kind=network（确定性隔离 catch 分支）', async () => {
    // 不依赖操作系统的连接行为，确定性地走 raw() 的 catch 分支；
    // 若没有这个 catch，抛出的会是原始 TypeError，本用例变红。
    const failing: typeof fetch = () => Promise.reject(new TypeError('fetch failed'))
    const client = new FnMusicClient({ origin: 'http://127.0.0.1:1', fetchImpl: failing })

    await expect(client.verifyAccessCode(CODE)).rejects.toMatchObject({ kind: 'network' })
  })

  it('吸收成功响应的 Set-Cookie 到 jar（cookie 的发送交给注入的 fetch 层）', async () => {
    // C7：client 不再手动拼 Cookie 头——生产走 net.fetch（Chromium 栈）会丢弃手动
    // 头、改由 Chromium 自己的 cookie 存储（按 host 隔离）自动携带。因此这里能验证的
    // 只剩 jar 的「吸收 Set-Cookie」能力：它让 cookieHeader()（hasToken / 测试内省）
    // 保持可见。删掉 setFromResponse 调用，jar 里就不会出现 os-access-code。
    const seen: Captured[] = []
    const srv = await start([
      {
        method: 'GET',
        path: '/access_code_verify',
        handler: (req, res) => {
          const c: Captured = {}
          record(c)(req)
          seen.push(c)
          res.writeHead(204, { 'set-cookie': 'os-access-code=abc123; Path=/; HttpOnly' })
          res.end()
        },
      },
    ])

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.verifyAccessCode(CODE)
    await client.verifyAccessCode(CODE)

    // 两次请求都不再手动拼 Cookie 头（第一次本来就没有，第二次也因 C7 而不再拼）
    expect(seen[0]?.cookie).toBeUndefined()
    expect(seen[1]?.cookie).toBeUndefined()
    // 但 jar 确实吸收了 Set-Cookie，供内省使用
    expect(client.cookieHeader()).toBe('os-access-code=abc123')
  })

  it('origin 结尾的斜杠被归一化，不会拼出 //access_code_verify', async () => {
    // 隔离 origin 归一化分支：不剥尾斜杠会请求到 //access_code_verify，mock 返回 404。
    const captured: Captured = {}
    const srv = await start([okRoute(captured)])

    const client = new FnMusicClient({ origin: `${srv.baseUrl}/` })
    await client.verifyAccessCode(CODE)

    expect(captured.path).toBe('/access_code_verify')
  })

  it('不跟随重定向：302 必须判为失败，而非跟到登录页拿到 2xx', async () => {
    // 隔离 raw() 里的 redirect: 'manual'。
    // 去掉那一行，fetch 会跟随 302 到 /login 并拿到 200，verifyAccessCode 就会
    // 【误判访问码正确】—— 错误访问码被接受。Task 5 的 get()/post() 复用同一个 raw()，
    // 这个洞会被一直继承下去。
    const srv = await start([
      {
        method: 'GET',
        path: '/access_code_verify',
        handler: (_req, res) => {
          res.writeHead(302, { location: '/login' })
          res.end()
        },
      },
      {
        method: 'GET',
        path: '/login',
        handler: (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end('<html>login</html>')
        },
      },
    ])

    const client = new FnMusicClient({ origin: srv.baseUrl })
    // 302 不在 2xx 内，落到「其他非 2xx」分支 → kind=server。
    // 必须【同时】断言 status：只断言 kind 的话，302 / 404 / 500 都映射到
    // 'server'，一旦 /login 路由写错、302 跟到 mock 的 404 兜底，
    // 本用例会因错误的原因而通过，上面那个变异就静默存活了。
    await expect(client.verifyAccessCode('any')).rejects.toMatchObject({ kind: 'server', status: 302 })
  })
})
