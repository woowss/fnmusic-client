import type { ApiError, ApiErrorKind, Envelope } from '@shared/types'
import { describeNetworkError } from '../errors'

export class FnMusicApiError extends Error implements ApiError {
  kind: ApiErrorKind
  code: number | null
  status: number | null

  constructor(kind: ApiErrorKind, message: string, code: number | null = null, status: number | null = null) {
    super(message)
    this.name = 'FnMusicApiError'
    this.kind = kind
    this.code = code
    this.status = status
  }
}

/** token 失效判定：HTTP 401，或 code 99999，或 msg 含 INVALID TOKEN（大小写不敏感） */
export function isUnauthorized(status: number, body: unknown): boolean {
  if (status === 401) return true
  if (body && typeof body === 'object') {
    const b = body as Partial<Envelope<unknown>>
    if (b.code === 99999) return true
    if (typeof b.msg === 'string' && /invalid token/i.test(b.msg)) return true
  }
  return false
}

/**
 * 先检查 HTTP / 认证错误，再检查业务 code。业务错误通常仍是 HTTP 200，
 * 但非 2xx 的响应即使带着 code === 0 也不能作为成功处理。
 */
export function parseEnvelope<T>(status: number, body: unknown): T {
  const env = body && typeof body === 'object' ? body as Partial<Envelope<T>> : null

  if (isUnauthorized(status, body)) {
    const message = typeof env?.msg === 'string' && env.msg ? env.msg : 'INVALID TOKEN'
    const code = typeof env?.code === 'number' ? env.code : null
    throw new FnMusicApiError('unauthorized', message, code, status)
  }

  if (status < 200 || status >= 300) {
    const message = typeof env?.msg === 'string' && env.msg ? env.msg : `请求失败（HTTP ${status}）`
    const code = typeof env?.code === 'number' ? env.code : null
    throw new FnMusicApiError('server', message, code, status)
  }

  if (!env) {
    throw new FnMusicApiError('server', `响应不是合法的 JSON 信封（HTTP ${status}）`, null, status)
  }
  if (typeof env.code !== 'number') {
    throw new FnMusicApiError('server', '响应缺少 code 字段', null, status)
  }
  if (env.code === 0) {
    return env.data as T
  }
  const kind: ApiErrorKind = env.code === 100002 ? 'bad-request' : 'server'
  throw new FnMusicApiError(kind, env.msg || `请求失败（code ${env.code}）`, env.code, status)
}

export function toApiError(input: {
  status?: number
  code?: number | null
  msg?: string
  networkMessage?: string
  inAccessCodeCheck?: boolean
}): ApiError {
  if (input.networkMessage) {
    // 网络异常一律先过中文映射（原始码保留在括号里）。这里是「网络错误」
    // 唯一的收口，和 client.ts 的 raw() catch 用的是同一个函数——
    // 两处只要有一处忘了翻，用户就会在同一次故障里看到两种语言。
    return { kind: 'network', code: null, status: null, message: describeNetworkError(input.networkMessage) }
  }
  if (input.inAccessCodeCheck) {
    return { kind: 'access-code', code: null, status: input.status ?? null, message: '访问码错误' }
  }
  return {
    kind: 'server',
    code: input.code ?? null,
    status: input.status ?? null,
    message: input.msg || '未知错误',
  }
}

export function errorToApiError(err: unknown): ApiError {
  if (err instanceof FnMusicApiError) {
    return { kind: err.kind, code: err.code, status: err.status, message: err.message }
  }
  const message = err instanceof Error ? err.message : String(err)
  // 这一支今天走不到：网络异常在 client.ts 的 raw() 里就已被接住、翻成
  // FnMusicApiError 了。但**收口只有一个**（toApiError 的 networkMessage 分支）
  // 这件事不能靠「今天恰好走不到」来维持——一旦哪天有别的层把裸错误直接扔到这里，
  // 用户会在同一次故障里看到两种语言。在这里也过一遍映射是免费的：
  // describeNetworkError 对认不出来的输入**原样返回**，所以对非网络错误是空操作。
  return { kind: 'unknown', code: null, status: null, message: describeNetworkError(message) }
}
