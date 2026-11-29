import { describe, it, expect } from 'vitest'
import { describeNetworkError, rawNetworkCode } from '../src/main/errors'

/**
 * 这一组用例保护的是「用户看得懂」与「排查查得到」两件事，缺一不可：
 * 只有中文 → 用户来问「连不上」时我们只能猜；
 * 只有原始码 → 用户看到的就是改造前那句 net::ERR_CONNECTION_REFUSED。
 */
describe('describeNetworkError', () => {
  // 逐个故障族单独隔离：把某一条规则的文案改错时，只有对应的那条会红。
  // 合成一条「包含中文」的断言的话，任何一条规则坏掉都不会被发现。
  const CASES: { raw: string; zh: string; code: string }[] = [
    { raw: 'net::ERR_CERT_AUTHORITY_INVALID', zh: '服务器证书不被信任', code: 'net::ERR_CERT_AUTHORITY_INVALID' },
    { raw: 'net::ERR_CERT_DATE_INVALID', zh: '服务器证书不被信任', code: 'net::ERR_CERT_DATE_INVALID' },
    { raw: 'DEPTH_ZERO_SELF_SIGNED_CERT', zh: '服务器证书不被信任', code: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
    { raw: 'net::ERR_CONNECTION_REFUSED', zh: '连不上服务器，请检查地址与网络', code: 'net::ERR_CONNECTION_REFUSED' },
    { raw: 'ECONNREFUSED', zh: '连不上服务器，请检查地址与网络', code: 'ECONNREFUSED' },
    { raw: 'net::ERR_NAME_NOT_RESOLVED', zh: '找不到这个服务器地址（域名解析失败）', code: 'net::ERR_NAME_NOT_RESOLVED' },
    { raw: 'ENOTFOUND', zh: '找不到这个服务器地址（域名解析失败）', code: 'ENOTFOUND' },
    { raw: 'net::ERR_CONNECTION_TIMED_OUT', zh: '连接服务器超时', code: 'net::ERR_CONNECTION_TIMED_OUT' },
    { raw: 'ETIMEDOUT', zh: '连接服务器超时', code: 'ETIMEDOUT' },
    { raw: 'net::ERR_CONNECTION_RESET', zh: '连接被重置', code: 'net::ERR_CONNECTION_RESET' },
    { raw: 'ECONNRESET', zh: '连接被重置', code: 'ECONNRESET' },
    { raw: 'net::ERR_UNKNOWN_URL_SCHEME', zh: '服务器地址格式不对，需要以 http:// 或 https:// 开头', code: 'net::ERR_UNKNOWN_URL_SCHEME' },
    // C3：`ERR_INVALID_URL` 与上面那条**分开**。协议不被支持时说「你该写 http://」
    // 是对的；整条地址没通过解析时未必——协议头写对了、后面写错也会落到这里。
    { raw: 'ERR_INVALID_URL', zh: '服务器地址没法解析：检查是否漏了 http:// 或 https:// 开头，或地址里有写错的字符', code: 'ERR_INVALID_URL' },
    // Node 那条栈抛的整句原文里抠不出码（没有下划线 token、也没有 errno），
    // 于是按既定的兜底规则**原样附上整条信息**——长一点，但可归因。
    { raw: 'Failed to parse URL from 192.168.1.5:11026', zh: '服务器地址没法解析：检查是否漏了 http:// 或 https:// 开头，或地址里有写错的字符', code: 'Failed to parse URL from 192.168.1.5:11026' },
    { raw: 'net::ERR_INTERNET_DISCONNECTED', zh: '本机当前没有网络连接', code: 'net::ERR_INTERNET_DISCONNECTED' },
    { raw: 'net::ERR_ADDRESS_UNREACHABLE', zh: '网络不可达', code: 'net::ERR_ADDRESS_UNREACHABLE' },
    { raw: 'ENETUNREACH', zh: '网络不可达', code: 'ENETUNREACH' },
    // C2：这两族原来都并进了别的规则里，说的都不是它们自己的意思。
    { raw: 'net::ERR_CONNECTION_CLOSED', zh: '连接被服务器关闭', code: 'net::ERR_CONNECTION_CLOSED' },
    { raw: 'net::ERR_CONNECTION_ABORTED', zh: '连接被中断，多半是本机超时或取消了这次请求', code: 'net::ERR_CONNECTION_ABORTED' },
    { raw: 'ECONNABORTED', zh: '连接被中断，多半是本机超时或取消了这次请求', code: 'ECONNABORTED' },
    { raw: 'net::ERR_NETWORK_CHANGED', zh: '本机网络在请求过程中发生了切换，这次请求中断了', code: 'net::ERR_NETWORK_CHANGED' },
    { raw: 'net::ERR_SSL_PROTOCOL_ERROR', zh: '加密连接（HTTPS）握手失败', code: 'net::ERR_SSL_PROTOCOL_ERROR' },
  ]

  for (const c of CASES) {
    it(`${c.raw} → 「${c.zh}（${c.code}）」`, () => {
      expect(describeNetworkError(c.raw)).toBe(`${c.zh}（${c.code}）`)
    })
  }

  // 下面三条钉的是「规则拆开了」这件事本身。
  // 拆开不是为了文案好看：三种故障的**修法**不同（查本机/取消、查路由、查地址写法），
  // 谁要是图省事把两条又并回一条，这里就会红。
  it('C2：ECONNABORTED（本端超时/取消）不再说成「被服务器关闭」', () => {
    expect(describeNetworkError('ECONNABORTED'))
      .toBe('连接被中断，多半是本机超时或取消了这次请求（ECONNABORTED）')
    // 对照：真正被对端关掉的那一条仍然是原来那句话
    expect(describeNetworkError('net::ERR_CONNECTION_CLOSED'))
      .toBe('连接被服务器关闭（net::ERR_CONNECTION_CLOSED）')
  })

  it('C2：ERR_NETWORK_CHANGED（本机换了网络）不再说成「网络不可达」', () => {
    expect(describeNetworkError('net::ERR_NETWORK_CHANGED')).not.toContain('不可达')
    expect(describeNetworkError('ENETUNREACH')).toBe('网络不可达（ENETUNREACH）')
  })

  it('C3：ERR_INVALID_URL 与 ERR_UNKNOWN_URL_SCHEME 说的是两件事', () => {
    const scheme = describeNetworkError('net::ERR_UNKNOWN_URL_SCHEME')
    const invalid = describeNetworkError('ERR_INVALID_URL')
    expect(scheme).not.toBe(invalid)
    // 漏了协议头是 ERR_INVALID_URL 最常见的情形，新句子必须仍然提到它；
    // 但不许把原因说死——协议头在、后面写坏也会落到同一个码上。
    expect(invalid).toContain('http://')
    expect(invalid).not.toBe(scheme)
  })

  it('原始码永远附在中文后面（可归因是硬要求，不是可选项）', () => {
    const out = describeNetworkError('net::ERR_CERT_AUTHORITY_INVALID')
    expect(out).toContain('net::ERR_CERT_AUTHORITY_INVALID')
    expect(out.startsWith('服务器证书不被信任')).toBe(true)
  })

  it('码混在长句里也能抠出来（undici 的 cause.message 就是这种形状）', () => {
    // 抠不出码就退回整条信息：同样是可归因的，只是长一点。
    expect(describeNetworkError('connect ECONNREFUSED 127.0.0.1:49999'))
      .toBe('连不上服务器，请检查地址与网络（ECONNREFUSED）')
  })

  it('认不出来的信息原样返回，不套一句看不懂的中文', () => {
    expect(describeNetworkError('something odd')).toBe('something odd')
    expect(describeNetworkError('音频加载失败（code 4）')).toBe('音频加载失败（code 4）')
  })

  it('空串 / 空白原样返回', () => {
    expect(describeNetworkError('')).toBe('')
    expect(describeNetworkError('   ')).toBe('')
  })

  it('幂等：翻译过的文案再进来一次不会套娃', () => {
    // 错误会在层与层之间传递（client 的网络分支 → relay 的 502 body），
    // 同一条消息可能被翻两次。不幂等就会变成「中文（中文（码））」。
    const once = describeNetworkError('net::ERR_CONNECTION_REFUSED')
    expect(describeNetworkError(once)).toBe(once)
  })
})

describe('rawNetworkCode', () => {
  it('保留 net:: 前缀（用户的浏览器/日志里就是带前缀的）', () => {
    expect(rawNetworkCode('net::ERR_CERT_AUTHORITY_INVALID')).toBe('net::ERR_CERT_AUTHORITY_INVALID')
  })
  it('带下划线的大写 token', () => {
    expect(rawNetworkCode('boom DEPTH_ZERO_SELF_SIGNED_CERT end')).toBe('DEPTH_ZERO_SELF_SIGNED_CERT')
  })
  it('Node 的 errno 形状', () => {
    expect(rawNetworkCode('fetch failed: ECONNRESET')).toBe('ECONNRESET')
  })
  it('抠不出来就返回整条信息', () => {
    expect(rawNetworkCode('something odd')).toBe('something odd')
  })
})
