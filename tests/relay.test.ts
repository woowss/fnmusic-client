import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, it, expect } from 'vitest'
import { startStreamRelay, type RelayDeps, type RelayHandle } from '../src/main/relay'
import { FETCH_BLOCKED_PORTS } from './helpers/mockServer'

const AUDIO = Buffer.from('fLaC' + 'x'.repeat(4092)) // 4096 字节，前 4 字节为 FLAC magic

let handle: RelayHandle | null = null
afterEach(async () => {
  if (handle) { await handle.close(); handle = null }
})

/** 模拟上游：支持 Range */
async function upstream(guid: string, headers: Record<string, string>): Promise<Response> {
  if (guid !== 'g1') {
    return new Response('not found', { status: 404 })
  }
  const range = headers['range'] ?? headers['Range']
  if (range) {
    const m = /bytes=(\d+)-(\d*)/.exec(range)
    const start = Number(m?.[1] ?? 0)
    const end = m?.[2] ? Number(m[2]) : start + 1023
    const slice = AUDIO.subarray(start, end + 1)
    return new Response(slice, {
      status: 206,
      headers: {
        'content-type': 'audio/flac',
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${AUDIO.length}`,
        'content-length': String(slice.length),
      },
    })
  }
  return new Response(AUDIO, {
    status: 200,
    headers: { 'content-type': 'audio/flac', 'accept-ranges': 'bytes', 'content-length': String(AUDIO.length) },
  })
}

/** 模拟封面上游：返回 PNG */
async function upstreamCover(coverId: string): Promise<Response> {
  if (!coverId.startsWith('track_')) return new Response('not found', { status: 404 })
  return new Response(Buffer.from('89504e470d0a1a0a', 'hex'), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })
}

// —— 上游探针 ————————————————————————————————————————————————
// 只断言「本地响应是 206 / 有 Content-Range」是不够的：本地伪造一个 206 也会绿。
// 下面记录上游**实际收到**的 guid 与请求头，把「真的转发了」与「本地编的」区分开。
interface UpstreamCall { guid: string; headers: Record<string, string> }
let upstreamCalls: UpstreamCall[] = []
let coverCalls: string[] = []
beforeEach(() => { upstreamCalls = []; coverCalls = [] })

async function spyUpstream(guid: string, headers: Record<string, string>): Promise<Response> {
  upstreamCalls.push({ guid, headers: { ...headers } })
  return upstream(guid, headers)
}

async function spyUpstreamCover(coverId: string): Promise<Response> {
  coverCalls.push(coverId)
  return upstreamCover(coverId)
}

/** 启动代理；内核偶尔会把 fetch 禁用端口分给我们，分到就关掉重听（与 mockServer 同因）。 */
async function launch(overrides: Partial<RelayDeps> = {}): Promise<RelayHandle> {
  const deps: RelayDeps = { upstream: spyUpstream, upstreamCover: spyUpstreamCover, token: 'secret', ...overrides }
  for (;;) {
    const h = await startStreamRelay(deps)
    if (deps.bindPort !== undefined || !FETCH_BLOCKED_PORTS.has(h.port)) return h
    await h.close()
  }
}

/** 统一构造，避免每处都写两个上游 */
function makeRelay(): Promise<RelayHandle> {
  return launch()
}

/** 断言连接确实被内核拒绝（ECONNREFUSED），而不是「随便抛了个错」 */
async function expectRefused(url: string): Promise<void> {
  let err: unknown = null
  try {
    await fetch(url)
  } catch (e) {
    err = e
  }
  expect(err, `${url} 本应连接被拒，却请求成功了`).toBeInstanceOf(Error)
  const cause = (err as Error & { cause?: { code?: string } }).cause
  expect(cause?.code).toBe('ECONNREFUSED')
}

/** 取一个 fetch 能用的空闲端口（先监听再关闭，交给代理去绑） */
async function findFreePort(): Promise<number> {
  for (;;) {
    const probe = createServer()
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>((r) => probe.close(() => r()))
    if (!FETCH_BLOCKED_PORTS.has(port)) return port
  }
}

describe('startStreamRelay', () => {
  it('仅绑定 127.0.0.1', async () => {
    handle = await makeRelay()
    expect(handle.port).toBeGreaterThan(0)
  })

  it('缺少或错误的令牌返回 403', async () => {
    handle = await makeRelay()
    const r = await fetch(`http://127.0.0.1:${handle.port}/stream/g1`)
    expect(r.status).toBe(403)
  })

  it('正确令牌返回 200 与音频体', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.url('g1'))
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('audio/flac')
    const buf = Buffer.from(await r.arrayBuffer())
    expect(buf.length).toBe(AUDIO.length)
    expect(buf.subarray(0, 4).toString()).toBe('fLaC')
  })

  it('透传 Range 并原样返回 206 与 Content-Range', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.url('g1'), { headers: { Range: 'bytes=0-1023' } })
    expect(r.status).toBe(206)
    expect(r.headers.get('content-range')).toBe(`bytes 0-1023/${AUDIO.length}`)
    const buf = Buffer.from(await r.arrayBuffer())
    expect(buf.length).toBe(1024)
  })

  it('透传 Accept-Ranges 供播放器判断可拖进度', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.url('g1'), { headers: { Range: 'bytes=0-1023' } })
    expect(r.headers.get('accept-ranges')).toBe('bytes')
  })

  it('上游 404 原样透传', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.url('nope'))
    expect(r.status).toBe(404)
  })

  it('未知路径返回 404', async () => {
    // 带令牌——否则命中的是令牌闸门（403），断言 404 就成了「因为另一个原因通过」。
    handle = await makeRelay()
    const r = await fetch(`http://127.0.0.1:${handle.port}/nope?t=secret`)
    expect(r.status).toBe(404)
  })

  it('令牌是查询参数的一部分，guid 被正确解析', async () => {
    handle = await makeRelay()
    const u = new URL(handle.url('g1'))
    expect(u.pathname).toBe('/stream/g1')
    expect(u.searchParams.get('t')).toBe('secret')
  })

  it('封面路由返回 PNG 且 content-type 正确', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.coverUrl('track_abc'))
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('image/png')
  })

  it('封面路由缺少令牌同样返回 403', async () => {
    handle = await makeRelay()
    const r = await fetch(`http://127.0.0.1:${handle.port}/cover/track_abc`)
    expect(r.status).toBe(403)
  })

  it('封面路由的上游 404 原样透传', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.coverUrl('album_xyz'))
    expect(r.status).toBe(404)
  })

  it('coverUrl 的路径与令牌正确', async () => {
    handle = await makeRelay()
    const u = new URL(handle.coverUrl('track_abc'))
    expect(u.pathname).toBe('/cover/track_abc')
    expect(u.searchParams.get('t')).toBe('secret')
  })

  // —— 以下为补强用例：每条都对应一种「能骗过上面用例」的错实现 ————

  it('令牌错误（而非缺失）同样是 403', async () => {
    // 隔离「只判空」的实现：写成 `if (!t)` 时，一个错误但非空的令牌会被放行。
    handle = await makeRelay()
    const r = await fetch(`http://127.0.0.1:${handle.port}/stream/g1?t=wrong`)
    expect(r.status).toBe(403)
    expect(upstreamCalls).toHaveLength(0)
  })

  it('只接受 127.0.0.1：连本机回环别名 127.0.0.2 被拒', async () => {
    // 隔离「绑到 0.0.0.0」的实现。绑 127.0.0.1 时内核只把该地址的连接交给它；
    // 绑 0.0.0.0（或 ::）时会连上 127.0.0.2，本用例随即变红。
    handle = await makeRelay()
    await expectRefused(`http://127.0.0.2:${handle.port}/stream/g1?t=secret`)
    const ok = await fetch(handle.url('g1'))
    expect(ok.status).toBe(200)
  })

  it('令牌闸门先于路由：未知路径无令牌是 403 而不是 404', async () => {
    // 先鉴权后路由，未鉴权请求不暴露路由表、更不会打到上游。
    handle = await makeRelay()
    const r = await fetch(`http://127.0.0.1:${handle.port}/nope`)
    expect(r.status).toBe(403)
    expect(upstreamCalls).toHaveLength(0)
  })

  it('Range 头确实到达上游，且响应体是上游切片（不是本地伪造的 206）', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.url('g1'), { headers: { Range: 'bytes=0-1023' } })
    expect(r.status).toBe(206)
    expect(upstreamCalls).toHaveLength(1)
    expect(upstreamCalls[0].guid).toBe('g1')
    expect(upstreamCalls[0].headers.range).toBe('bytes=0-1023')
    // 字节级比对：本地拿全量再自己切 0~1023 并伪造 206 也能骗过长度断言，
    // 但伪造者拿不到上游才算得出的 Content-Range；两条断言合起来才锁死「透传」。
    const buf = Buffer.from(await r.arrayBuffer())
    expect(buf.equals(AUDIO.subarray(0, 1024))).toBe(true)
    expect(r.headers.get('content-range')).toBe(`bytes 0-1023/${AUDIO.length}`)
    expect(r.headers.get('content-length')).toBe('1024')
  })

  it('透传非零起始的 Range，进度条跳转才有效', async () => {
    // 隔离「只认 bytes=0- 或用固定 0-1023 硬编码」的实现。
    handle = await makeRelay()
    const r = await fetch(handle.url('g1'), { headers: { Range: 'bytes=1024-2047' } })
    expect(r.status).toBe(206)
    expect(r.headers.get('content-range')).toBe(`bytes 1024-2047/${AUDIO.length}`)
    const buf = Buffer.from(await r.arrayBuffer())
    expect(buf.length).toBe(1024)
    expect(buf.equals(AUDIO.subarray(1024, 2048))).toBe(true)
    expect(upstreamCalls[0].headers.range).toBe('bytes=1024-2047')
  })

  it('只向上游转发白名单请求头，客户端其余头一律丢弃', async () => {
    // 凭据只应存在于主进程：若实现把 req.headers 整体转发，
    // 未来的同源 cookie / 内部头就会被带出去。
    handle = await makeRelay()
    const r = await fetch(handle.url('g1'), {
      headers: { Range: 'bytes=0-1023', 'x-evil': '1', cookie: 'leaked=1' },
    })
    expect(r.status).toBe(206)
    const sent = upstreamCalls[0].headers
    expect(sent.range).toBe('bytes=0-1023')
    const allowed = new Set(['range', 'if-range', 'if-none-match', 'if-modified-since'])
    for (const name of Object.keys(sent)) {
      expect(allowed.has(name), `不该向上游转发 ${name}`).toBe(true)
    }
  })

  it('上游的 401 也原样透传（不吞成 200/404）', async () => {
    // 隔离「状态码按自己规则改写」的实现；音频上游 token 失效时必须能被看见。
    handle = await launch({
      upstream: async () => new Response('unauthorized', { status: 401 }),
    })
    const r = await fetch(handle.url('g1'))
    expect(r.status).toBe(401)
  })

  it('上游抛错时返回 502，不挂起连接', async () => {
    handle = await launch({
      upstream: async () => { throw new Error('upstream down') },
    })
    const r = await fetch(handle.url('g1'))
    expect(r.status).toBe(502)
  })

  it('guid 与 coverId 编码进本地 URL，到上游时还原成原值', async () => {
    // 隔离「本地 URL 编码了、到上游却没解码」的实现：pathname 会被原样当成 id。
    handle = await makeRelay()
    expect(new URL(handle.url('a b/c')).pathname).toBe('/stream/a%20b%2Fc')
    await fetch(handle.url('a b/c'))
    expect(upstreamCalls[0].guid).toBe('a b/c')

    await fetch(handle.coverUrl('track_a b'))
    expect(coverCalls[0]).toBe('track_a b')
  })

  it('HEAD 只探测元数据，不把上游整段音频拉下来', async () => {
    // 隔离「去掉 HEAD 短路」的实现：那条分支存在的意义就是让 <audio> 的探测
    // 请求不触发整文件下载；去掉后 Node 虽仍不吐 body，但上游体已被读完。
    // 队列里只放一块且不 close：队列被读空后再读才会触发 pull，
    // 于是 pull 被调用 == 上游体真的被消费了。pull 里直接 error，
    // 免得去掉短路后代理一直等数据把用例挂住而不是判红。
    let bodyPulled = false
    const stream = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(AUDIO) },
      pull(c) { bodyPulled = true; c.error(new Error('上游不该被读')) },
    })
    handle = await launch({
      upstream: async () => new Response(stream, {
        status: 200,
        headers: { 'content-type': 'audio/flac', 'content-length': String(AUDIO.length) },
      }),
    })
    const r = await fetch(handle.url('g1'), { method: 'HEAD' })
    expect(r.status).toBe(200)
    expect(r.headers.get('content-length')).toBe(String(AUDIO.length))
    expect((await r.arrayBuffer()).byteLength).toBe(0)
    expect(bodyPulled).toBe(false)
  })

  it('close() 之后端口不再接受连接', async () => {
    const h = await launch()
    await h.close()
    await expectRefused(`http://127.0.0.1:${h.port}/stream/g1?t=secret`)
  })

  it('close() 会断开在途流，不因音频仍在播放而挂住', async () => {
    // app 层登出 / 换服务器都会 await relay.close()，而 <audio> 可能正拉着流。
    // 只调 server.close() 会一直等那条在途连接（实测不返回）→ 用例超时变红。
    let push: ((x: Uint8Array) => void) | null = null
    const stream = new ReadableStream<Uint8Array>({
      start(c) { push = (x) => c.enqueue(x); c.enqueue(AUDIO) },
    })
    const h = await launch({
      upstream: async () => new Response(stream, {
        status: 200,
        headers: { 'content-type': 'audio/flac' },
      }),
    })
    const r = await fetch(h.url('g1'))
    const reader = r.body!.getReader()
    await reader.read() // 连接已建立、流进行中
    push!(AUDIO)

    const outcome = await Promise.race([
      h.close().then(() => 'closed' as const),
      new Promise<'timeout'>((res) => setTimeout(() => res('timeout'), 1000)),
    ])
    reader.cancel().catch(() => {})
    h.close().catch(() => {}) // 不 await：未修复时会一直等
    expect(outcome).toBe('closed')
  })

  it('bindPort 生效（生产传 0 由系统分配）', async () => {
    const port = await findFreePort()
    handle = await launch({ bindPort: port })
    expect(handle.port).toBe(port)
    const r = await fetch(handle.url('g1'))
    expect(r.status).toBe(200)
  })

  it('客户端在等待上游期间就断开，同样不泄漏', async () => {
    // 隔离「close 监听器挂在 await 之后」这个窗口。
    // 客户端在 await 上游期间断开时，'close' 事件已经发生过且不会重放；
    // 若只用 `let clientGone = false` 初始化，这个窗口会被完全漏掉，
    // 挂起与未 cancel 的 reader 原样复现。
    let cancelled = false

    const slowUpstream = async (): Promise<Response> => {
      // 模拟一次到 NAS 的网络往返
      await new Promise((r) => setTimeout(r, 400))
      return new Response(
        new ReadableStream({
          pull(controller) { controller.enqueue(new Uint8Array(256 * 1024)) },
          cancel() { cancelled = true },
        }),
        { status: 200, headers: { 'content-type': 'audio/flac', 'accept-ranges': 'bytes' } }
      )
    }

    handle = await launch({ upstream: slowUpstream })

    const ac = new AbortController()
    const pending = fetch(handle.url('g1'), { signal: ac.signal }).catch(() => null)
    await new Promise((r) => setTimeout(r, 100))   // 此刻仍在 await 上游
    ac.abort()
    await pending
    await new Promise((r) => setTimeout(r, 600))

    expect(cancelled).toBe(true)
  })

  it('客户端断开时取消上游 reader，不留挂起的连接', async () => {
    // 隔离 drain/close 竞争与 finally 里的 reader.cancel()。
    // 只等 drain 的实现：客户端断开后 socket 被销毁，write 恒返回 false，
    // drain 永不触发 → handler 永久挂起 → reader 永不 cancel，
    // 上游连接（携带 music-token）会挂到 undici 的 bodyTimeout。
    // 触发场景就是拖进度条：每拖一次断一次连接。
    let cancelled = false
    let pulled = 0

    const endlessUpstream = async (): Promise<Response> =>
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled += 1
            if (pulled > 200) { controller.close(); return }
            controller.enqueue(new Uint8Array(256 * 1024))
          },
          cancel() { cancelled = true },
        }),
        { status: 200, headers: { 'content-type': 'audio/flac', 'accept-ranges': 'bytes' } }
      )

    handle = await launch({ upstream: endlessUpstream })

    const ac = new AbortController()
    const res = await fetch(handle.url('g1'), { signal: ac.signal })
    const bodyReader = res.body!.getReader()
    await bodyReader.read()   // 先读一点，确保流已真正开始
    ac.abort()                // 模拟播放器断开

    await new Promise((r) => setTimeout(r, 300))

    expect(cancelled).toBe(true)
    // 顺带确认没有被背压之外的逻辑把整个大文件拉下来
    expect(pulled).toBeLessThan(50)
  })

  it('客户端断开时 abort 上游的 AbortSignal（net.fetch 靠它真正中断）', async () => {
    // net.fetch 的 reader.cancel() 只取消读、不关底层连接（与 undici 不同）；
    // 必须靠 signal 真正中断上游，否则拖进度条会漏连接、耗尽 Chromium 连接池。
    // 这里断言 relay 把「客户端断开」翻译成「上游 signal 被 abort」。
    let aborted = false
    const signalUpstream = async (
      _guid: string, _headers: Record<string, string>, signal: AbortSignal,
    ): Promise<Response> => {
      signal.addEventListener('abort', () => { aborted = true })
      return new Response(
        new ReadableStream({
          pull(controller) { controller.enqueue(new Uint8Array(256 * 1024)) },
        }),
        { status: 200, headers: { 'content-type': 'audio/flac', 'accept-ranges': 'bytes' } }
      )
    }

    handle = await launch({ upstream: signalUpstream })

    const ac = new AbortController()
    const res = await fetch(handle.url('g1'), { signal: ac.signal })
    const bodyReader = res.body!.getReader()
    await bodyReader.read()   // 流已建立
    ac.abort()                // 模拟播放器断开（拖进度条）

    await new Promise((r) => setTimeout(r, 300))
    expect(aborted).toBe(true)
  })

  it('上游只发一个 chunk 后停住时，断开仍能释放 reader', async () => {
    // 隔离 onClose 里的 reader.cancel() —— 去掉那一行，本用例会红。
    //
    // 上游先给一个远小于 highWaterMark 的 chunk（不触发背压），
    // 之后第二次 pull 起永久停住。此时 handler 正挂在 reader.read() 上，
    // 循环顶部的 clientGone 检查根本没有机会执行。
    // 若 onClose 只置标志而不 cancel，这个 read 要等到「下一个 chunk」
    // 或 bodyTimeout 才返回 —— 期间 reader 一直不释放。
    let cancelled = false
    let filled = false

    const stallingUpstream = async (): Promise<Response> =>
      new Response(
        new ReadableStream({
          async pull(controller) {
            if (!filled) {
              filled = true
              controller.enqueue(new Uint8Array(1024))   // 1KiB << highWaterMark，不触发背压
              return
            }
            await new Promise<void>(() => { /* 永久停住 */ })
          },
          cancel() { cancelled = true },
        }),
        { status: 200, headers: { 'content-type': 'audio/flac', 'accept-ranges': 'bytes' } }
      )

    handle = await launch({ upstream: stallingUpstream })

    const ac = new AbortController()
    const res = await fetch(handle.url('g1'), { signal: ac.signal })
    const bodyReader = res.body!.getReader()
    await bodyReader.read()   // 确保那一个 chunk 已被转发，handler 已进入下一次 read
    ac.abort()

    await new Promise((r) => setTimeout(r, 300))
    expect(cancelled).toBe(true)
  })
})
