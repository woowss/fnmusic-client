import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface MockRoute {
  method: string
  path: string
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void
}

export interface MockServer {
  baseUrl: string
  close(): Promise<void>
}

/**
 * fetch 规范里的「危险端口」表（undici 用它在 mainFetch 里做 bad-port 检查）。
 *
 * 请求打到这些端口时，fetch **在建连之前**就抛 `TypeError: fetch failed`
 * （cause.message === 'bad port'），因此监听在这些端口上的 mock 服务端
 * 一定会让用例以 `fetch failed` 变红——和被测代码毫无关系。
 */
export const FETCH_BLOCKED_PORTS = new Set([
  21, 22, 23, 25, 53, 69, 110, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515,
  526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995,
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

// 注：161 在表内，162 不在——曾误加 162，实测逐端口枚举后移除。
// 该表只需覆盖本机临时端口范围（1024~15000）内真实被禁的端口。

/**
 * 监听 0 号端口，直到内核分到一个 fetch 可用的端口。
 *
 * 本机动态端口范围是 1024~15000（13977 个），与上面的禁用表有 19 个交集
 * （1719/1720/1723/2049/3659/4045/4190/5060/5061/6000/6566/6665~6669/6679/6697/10080），
 * 于是每个用例约 0.14% 的概率被分到禁用端口，整个测试文件随之随机变红
 * （实测每次跑全量约 30 个服务端 → 约 4% 的轮次会红，与「1/8~1/40」吻合）。
 * 分到就关掉重听，内核会继续往后分配。
 */
async function listenOnFetchablePort(server: Server): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    if (!FETCH_BLOCKED_PORTS.has(port)) return port
    await new Promise<void>((r) => server.close(() => r()))
  }
  throw new Error('mockServer 连续 10 次都分到 fetch 禁用端口，无法启动')
}

/**
 * 启动一个模拟飞牛音乐服务端，返回 baseUrl（http://127.0.0.1:<port>）。
 *
 * 只注册显式声明的路由；未命中的请求返回 404 + HTML —— 刻意模仿真实服务端的
 * SPA 兜底页：把端点打到错误路径（例如漏了站点根路径、误挂到 /music 前缀下）时，
 * 得到的不是「干净的失败」而是一个 404，从而能被测试立刻看见。
 * 端口固定为 0（由内核分配），因此可并行启动多个实例。
 */
export async function startMockServer(routes: MockRoute[]): Promise<MockServer> {
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', 'http://localhost')
      const route = routes.find((r) => r.method === req.method && r.path === url.pathname)
      if (!route) {
        res.writeHead(404, { 'content-type': 'text/html' })
        res.end('<!doctype html><html><body>SPA fallback</body></html>')
        return
      }
      route.handler(req, res, body)
    })
  })
  const port = await listenOnFetchablePort(server)
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((r) => {
        // 先断开 keep-alive 连接再关服务。否则 server.close() 会等待空闲的
        // keep-alive 连接自然结束，测试进程可能挂住而不是失败。
        // 不加可选链：keep-alive 已启用，若运行时不支持该方法，
        // server.close() 会等待空闲连接而挂住 afterEach —— 报错比挂住好排查。
        //
        // 注：曾一度把「偶发 fetch failed」归因于 undici 连接池复用刚关闭的
        // socket——那个诊断是错的。真实原因是上面的 FETCH_BLOCKED_PORTS：
        // 内核把禁用端口分给了 mock 服务端，fetch 在建连前就拒绝。
        server.closeAllConnections()
        server.close(() => r())
      }),
  }
}

/** 取出单值请求头（同名头重复时取第一个） */
export function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()]
  return Array.isArray(v) ? v[0] : v
}

/** 从请求头取出 x-access-code */
export function accessCodeHeader(req: IncomingMessage): string | undefined {
  return header(req, 'x-access-code')
}

export function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}
