import { describe, it, expect } from 'vitest'
import { parseEnvelope, isUnauthorized, toApiError } from '../src/main/api/envelope'

describe('parseEnvelope', () => {
  it('解析成功信封并返回 data', () => {
    const r = parseEnvelope<{ n: number }>(200, { code: 0, msg: '', data: { n: 7 } })
    expect(r).toEqual({ n: 7 })
  })

  it('code 非 0 时抛出，并携带错误码', () => {
    expect(() => parseEnvelope(200, { code: 100002, msg: 'invalid arguments', data: null }))
      .toThrowError(/invalid arguments/)
  })

  it('code 99999 判定为 unauthorized', () => {
    const err = (() => {
      try { parseEnvelope(401, { code: 99999, msg: 'INVALID TOKEN', data: null }) }
      catch (e) { return e as Error }
      return null
    })()
    expect(err).not.toBeNull()
    expect((err as { kind?: string }).kind).toBe('unauthorized')
  })

  it('业务错误即使 HTTP 200 也抛出', () => {
    expect(() => parseEnvelope(200, { code: 500, msg: 'boom', data: null })).toThrowError()
  })
})

describe('isUnauthorized', () => {
  it('识别 code 99999', () => {
    expect(isUnauthorized(401, { code: 99999, msg: 'INVALID TOKEN', data: null })).toBe(true)
  })
  it('识别 msg 含 INVALID TOKEN（大小写不敏感）', () => {
    expect(isUnauthorized(200, { code: 0, msg: 'invalid token', data: null })).toBe(true)
  })
  it('正常响应返回 false', () => {
    expect(isUnauthorized(200, { code: 0, msg: '', data: {} })).toBe(false)
  })
})

describe('toApiError', () => {
  it('把访问码 401 映射为 access-code', () => {
    const e = toApiError({ status: 401, inAccessCodeCheck: true })
    expect(e.kind).toBe('access-code')
  })
  it('把网络异常映射为 network', () => {
    const e = toApiError({ networkMessage: 'ECONNREFUSED' })
    expect(e.kind).toBe('network')
    expect(e.message).toContain('ECONNREFUSED')
  })
})
