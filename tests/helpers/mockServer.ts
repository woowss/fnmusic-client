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
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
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
