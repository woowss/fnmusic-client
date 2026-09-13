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
    { raw: 'ERR_INVALID_URL', zh: '服务器地址格式不对，需要以 http:// 或 https:// 开头', code: 'ERR_INVALID_URL' },
    { raw: 'net::ERR_INTERNET_DISCONNECTED', zh: '本机当前没有网络连接', code: 'net::ERR_INTERNET_DISCONNECTED' },
    { raw: 'net::ERR_ADDRESS_UNREACHABLE', zh: '网络不可达', code: 'net::ERR_ADDRESS_UNREACHABLE' },
    { raw: 'net::ERR_SSL_PROTOCOL_ERROR', zh: '加密连接（HTTPS）握手失败', code: 'net::ERR_SSL_PROTOCOL_ERROR' },
  ]

  for (const c of CASES) {
    it(`${c.raw} → 「${c.zh}（${c.code}）」`, () => {
      expect(describeNetworkError(c.raw)).toBe(`${c.zh}（${c.code}）`)
    })
  }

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
