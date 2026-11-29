import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describeNetworkError } from './errors'

export interface RelayHandle {
  port: number
  /** 带一次性令牌的本地播放地址 */
  url(guid: string): string
  /** 带一次性令牌的本地封面地址 */
  coverUrl(coverId: string): string
  close(): Promise<void>
}

export interface RelayDeps {
  /**
   * 音频上游。第三个参数是 AbortSignal：客户端断开时 relay 会 abort 它。
   * 生产上游是 net.fetch——Chromium 栈的 `reader.cancel()` 只会取消读，
   * **不会**关掉底层连接（与 undici 不同），必须靠 signal 真正中断上游，
   * 否则每次拖进度条都会漏一条 300MB 的流、直到耗尽连接池。
   */
  upstream: (guid: string, headers: Record<string, string>, signal: AbortSignal) => Promise<Response>
  /** 封面上游，同样收 AbortSignal */
  upstreamCover: (coverId: string, signal: AbortSignal) => Promise<Response>
  /** 一次性令牌，请求必须带 ?t=<token> */
  token: string
  /** 测试用；生产不传（等价 0），由系统分配随机端口 */
  bindPort?: number
}

/** 只转发这些请求头。整体转发 req.headers 会把同源 cookie / 内部头一并带出去。 */
const FORWARD_REQUEST_HEADERS = ['range', 'if-range', 'if-none-match', 'if-modified-since']
/** 只回传这些响应头。缺了 content-range / accept-ranges，播放器就无法拖进度。 */
const FORWARD_RESPONSE_HEADERS = [
  'content-type', 'content-length', 'content-range',
  'accept-ranges', 'etag', 'last-modified', 'cache-control',
]

const STREAM_ROUTE = /^\/stream\/([^/]+)$/
const COVER_ROUTE = /^\/cover\/([^/]+)$/

/**
 * 本地音频流代理。
 *
 * 存在的理由：<audio> 元素无法自定义请求头，而 track/stream 需要
 * Cookie: music-token；实例多为自签证书，渲染进程直连还会被证书校验拦住。
 * 代理只绑 127.0.0.1 并在主进程内注入凭据。
 *
 * 必须原样透传 Range / 206，否则大 FLAC 拖进度条会失效
 * （播放器退化成从 0 重新下载，而不是跳到目标偏移）。
 */
export async function startStreamRelay(deps: RelayDeps): Promise<RelayHandle> {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      // 先鉴权再路由：未鉴权的请求既不暴露路由表，也不会打到上游。
      if (url.searchParams.get('t') !== deps.token) {
        res.writeHead(403)
        res.end()
        return
      }

      type Route = { kind: 'stream'; id: string } | { kind: 'cover'; id: string }
      let route: Route | null = null

      const streamMatch = STREAM_ROUTE.exec(url.pathname)
      const coverMatch = COVER_ROUTE.exec(url.pathname)
      if (streamMatch) route = { kind: 'stream', id: decodeURIComponent(streamMatch[1]) }
      else if (coverMatch) route = { kind: 'cover', id: decodeURIComponent(coverMatch[1]) }

      if (!route) {
        res.writeHead(404)
        res.end()
        return
      }

      const fwd: Record<string, string> = {}
      for (const h of FORWARD_REQUEST_HEADERS) {
        const v = req.headers[h]
        // 同名头重复时 Node 给数组；Range 只认单值，多值一律丢弃。
        if (typeof v === 'string') fwd[h] = v
      }

      // 每个请求一个 AbortController：客户端断开时 abort 它，让上游（net.fetch）
      // 真正中断底层连接，而不是只取消读。
      const ac = new AbortController()
      const upstreamRes = route.kind === 'stream'
        ? await deps.upstream(route.id, fwd, ac.signal)
        : await deps.upstreamCover(route.id, ac.signal)

      const outHeaders: Record<string, string> = {}
      for (const h of FORWARD_RESPONSE_HEADERS) {
        const v = upstreamRes.headers.get(h)
        if (v !== null) outHeaders[h] = v
      }

      // 状态码原样透传：206 / 404 / 401 都必须能被渲染进程看见。
      res.writeHead(upstreamRes.status, outHeaders)

      if (req.method === 'HEAD' || !upstreamRes.body) {
        res.end()
        return
      }

      const reader = upstreamRes.body.getReader()

      // 客户端断开（拖一次进度条就断一次）后 socket 被销毁，
      // res.write 会恒返回 false，而 'drain' 再也不会触发。
      // 只等 drain 会把本 handler 永久挂起，reader.cancel() 永远不执行，
      // 带着 music-token 的上游连接就会一直挂到 undici 的 bodyTimeout（约 5 分钟）。
      // 因此必须同时监听 'close'。
      //
      // 【必须用 res.destroyed 初始化，而不是 false】：
      // 到这里之前已经 await 过一次上游请求（一次到 NAS 的网络往返）。
      // 客户端若在那个窗口内断开，'close' 事件早已发生过且不会重放，
      // 后挂的监听器永远收不到——同一个泄漏会原样复现。
      let clientGone = res.destroyed
      const onClose = () => {
        clientGone = true
        // 先 abort 上游：net.fetch 的 reader.cancel() 不会关底层连接，必须靠
        // AbortSignal 真正中断（否则拖进度条会漏连接、耗尽连接池）。
        ac.abort()
        // 若此刻正挂在对上游的 read 上，cancel 能让它立刻返回；
        // 否则要等到下一个 chunk 或者 bodyTimeout 才发现客户端已经走了。
        void reader.cancel().catch(() => { /* 已结束，忽略 */ })
      }
      res.on('close', onClose)

      try {
        for (;;) {
          if (clientGone) break
          const { done, value } = await reader.read()
          if (done) break
          if (!res.write(Buffer.from(value))) {
            // 大 FLAC 整段推流时必然触发背压，不等待 drain 会让内存无限增长。
            await new Promise<void>((resolve) => {
              const settle = () => {
                res.off('drain', settle)
                res.off('close', settle)
                resolve()
              }
              res.once('drain', settle)
              res.once('close', settle)
            })
          }
        }
      } finally {
        // 无论正常读完、客户端断开还是中途抛错，都必须释放上游 reader、
        // 中断上游连接，且监听器不能活得比 handler 久。
        res.off('close', onClose)
        ac.abort()
        await reader.cancel().catch(() => { /* 已结束，忽略 */ })
      }

      if (!clientGone) res.end()
    } catch (err) {
      if (!res.headersSent) {
        // 上游不可达时给一个明确的状态码，别让 <audio> 挂在那里等。
        // body 里放的是上游那句原始错误（relay 自己不产生错误文案），
        // 但它同样过一遍中文映射：拿到这个 502 去排查时，
        // 看到的应当是「连不上服务器，请检查地址与网络（net::ERR_CONNECTION_REFUSED）」
        // 而不是一串只有协议栈才懂的英文——原始码仍然原样留着。
        res.writeHead(502)
        res.end(describeNetworkError(String((err as Error).message ?? err)))
        return
      }
      // 响应头已发出、body 已经开始：此时往音频流里追加错误文本会污染二进制内容；
      // 若追加后总长超过已转发的 content-length，Node 会抛
      // ERR_HTTP_CONTENT_LENGTH_MISMATCH —— 而这段代码本身就在 catch 里，
      // 其 async 函数的 promise 无人观察，会变成 unhandled rejection。
      // 直接销毁连接，交给播放器按「流中断」处理。
      res.destroy()
    }
  })

  await new Promise<void>((resolve) => server.listen(deps.bindPort ?? 0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  return {
    port,
    url: (guid: string) => `http://127.0.0.1:${port}/stream/${encodeURIComponent(guid)}?t=${deps.token}`,
    coverUrl: (coverId: string) => `http://127.0.0.1:${port}/cover/${encodeURIComponent(coverId)}?t=${deps.token}`,
    close: () => new Promise<void>((r) => {
      // 先断开在途连接：<audio> 还在拉流时只调 server.close() 会一直等那条连接
      // （实测不返回），而 app 层登出 / 换服务器都会 await 这里 —— 会直接挂住。
      server.closeAllConnections()
      server.close(() => r())
    }),
  }
}
