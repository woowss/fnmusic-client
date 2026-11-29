import { describe, it, expect } from 'vitest'
import {
  parseEnvelope,
  isUnauthorized,
  toApiError,
  errorToApiError,
  FnMusicApiError,
} from '../src/main/api/envelope'

/** 断言调用必定抛出，并把错误取出来供逐字段断言 */
function captureError(fn: () => unknown): { kind: string; code: number | null; status: number | null; message: string } {
  try {
    fn()
  } catch (e) {
    return e as never
  }
  throw new Error('预期该调用抛出，但它没有')
}

describe('parseEnvelope', () => {
  it('解析成功信封并返回 data', () => {
    const r = parseEnvelope<{ n: number }>(200, { code: 0, msg: '', data: { n: 7 } })
    expect(r).toEqual({ n: 7 })
  })

  it('接受其它 2xx 成功状态', () => {
    const r = parseEnvelope<{ n: number }>(201, { code: 0, msg: '', data: { n: 8 } })
    expect(r).toEqual({ n: 8 })
  })

  it('code 100002 抛出，且 kind 映射为 bad-request、code 被保留', () => {
    const err = captureError(() => parseEnvelope(200, { code: 100002, msg: 'invalid arguments', data: null }))
    expect(err.kind).toBe('bad-request')
    expect(err.code).toBe(100002)
    expect(err.message).toBe('invalid arguments')
  })

  it('业务错误即使 HTTP 200 也抛出，且 kind 为 server', () => {
    const err = captureError(() => parseEnvelope(200, { code: 500, msg: 'boom', data: null }))
    expect(err.kind).toBe('server')
    expect(err.code).toBe(500)
  })

  // 下面三条各自【隔离】token 失效的三个信号之一。
  // 不能合并成一条：真实服务端三个信号同时出现，合并写的话任何一个分支被改坏
  // 其余分支都会兜住，测试永远绿——等于没有回归保护。
  it('隔离 status 分支：HTTP 401 单独出现即判定 unauthorized', () => {
    const err = captureError(() => parseEnvelope(401, { code: 500, msg: 'boom', data: null }))
    expect(err.kind).toBe('unauthorized')
    expect(err.status).toBe(401)
  })

  it('HTTP 401 + code 0 仍优先判定 unauthorized', () => {
    const err = captureError(() => parseEnvelope(401, { code: 0, msg: '', data: null }))
    expect(err.kind).toBe('unauthorized')
    expect(err.code).toBe(0)
    expect(err.status).toBe(401)
  })

  it('HTTP 500 + code 0 不能作为成功信封返回', () => {
    const err = captureError(() => parseEnvelope(500, { code: 0, msg: '', data: null }))
    expect(err.kind).toBe('server')
    expect(err.code).toBe(0)
    expect(err.status).toBe(500)
  })

  it('隔离 code 分支：HTTP 200 + code 99999 即判定 unauthorized', () => {
    // msg 必须【不】含 INVALID TOKEN。
    // 若同时带上那串文本，本条会被 msg 分支兜住，
    // code 分支被改坏时它依然绿——名义上隔离，实际没有。
    const err = captureError(() => parseEnvelope(200, { code: 99999, msg: 'boom', data: null }))
    expect(err.kind).toBe('unauthorized')
    expect(err.code).toBe(99999)
  })

  it('隔离 msg 分支：HTTP 500 + msg 含 INVALID TOKEN 即判定 unauthorized', () => {
    const err = captureError(() => parseEnvelope(500, { code: 500, msg: 'invalid token', data: null }))
    expect(err.kind).toBe('unauthorized')
  })
})

describe('isUnauthorized', () => {
  it('识别 code 99999', () => {
    expect(isUnauthorized(200, { code: 99999, msg: '', data: null })).toBe(true)
  })
  it('识别 msg 含 INVALID TOKEN（大小写不敏感）', () => {
    expect(isUnauthorized(200, { code: 0, msg: 'invalid token', data: null })).toBe(true)
  })
  it('仅凭 HTTP 401 即判定', () => {
    expect(isUnauthorized(401, { code: 0, msg: '', data: null })).toBe(true)
  })
  it('正常响应返回 false', () => {
    expect(isUnauthorized(200, { code: 0, msg: '', data: {} })).toBe(false)
  })
})

describe('toApiError', () => {
  it('把访问码 401 映射为 access-code', () => {
    const e = toApiError({ status: 401, inAccessCodeCheck: true })
    expect(e.kind).toBe('access-code')
    expect(e.status).toBe(401)
  })
  it('把网络异常映射为 network', () => {
    const e = toApiError({ networkMessage: 'ECONNREFUSED' })
    expect(e.kind).toBe('network')
    expect(e.message).toContain('ECONNREFUSED')
  })
})

describe('errorToApiError', () => {
  it('原样透传 FnMusicApiError 的 kind / code / status', () => {
    const e = errorToApiError(new FnMusicApiError('unauthorized', '未登录', 99999, 401))
    expect(e).toEqual({ kind: 'unauthorized', code: 99999, status: 401, message: '未登录' })
  })
  it('非 Error 的抛出物归为 unknown 并保留字符串化信息', () => {
    const e = errorToApiError('something odd')
    expect(e.kind).toBe('unknown')
    expect(e.message).toBe('something odd')
  })

  // C4：unknown 这一支也过一遍网络错误映射。今天 client.ts 的 raw() 先接住了
  // 网络异常，所以走不到这里；但不能让「网络错误只有一个收口」这句话靠
  // 「恰好走不到」来维持。describeNetworkError 对非网络输入是空操作，
  // 所以下面两条一起看：网络码被翻，别的原样透传。
  it('C4：unknown 分支里的网络码照样被翻成中文（附原始码）', () => {
    const e = errorToApiError(new Error('net::ERR_CONNECTION_REFUSED'))
    expect(e.kind).toBe('unknown')
    expect(e.message).toBe('连不上服务器，请检查地址与网络（net::ERR_CONNECTION_REFUSED）')
  })

  it('C4：非网络信息在 unknown 分支里原样透传（映射不是清洗器）', () => {
    const e = errorToApiError(new Error('something odd'))
    expect(e.message).toBe('something odd')
  })
})
