import { createHash } from 'node:crypto'
// ServerConfig 本任务未直接使用，但它是本客户端消费的服务端配置契约，
// Task 7 的启动探测会用到，提前固定下来。
import type { LoginResult, ServerConfig } from '@shared/types'
import { CookieJar } from './cookies'
import { ACCESS_CODE_PATH, API_PREFIX, EP } from './endpoints'
import { FnMusicApiError, parseEnvelope } from './envelope'
import { describeNetworkError } from '../errors'

export interface ClientOptions {
  origin: string
  /** 便于测试注入；默认用全局 fetch */
  fetchImpl?: typeof fetch
}

/**
 * 飞牛音乐 HTTP 客户端。
 *
 * 本任务只交付访问码这一段（verifyAccessCode）——它是整条链路上最容易出错的一环：
 * 端点不在 API 前缀下、编码必须是 UTF-8、成功与否只能看状态码。先把它单独验证干净，
 * 再在其上叠加登录态。login / get / post / getPublic 在 Task 5 补全。
 *
 * 凭据（访问码、密码、token）只存在于主进程内存，绝不写日志。
 */
export class FnMusicClient {
  private origin: string
  private fetchImpl: typeof fetch
  private jar = new CookieJar()
  private accessCode: string | null = null

  constructor(opts: ClientOptions) {
    // 归一化：允许用户填 http://host:5666 或 http://host:5666/
    this.origin = opts.origin.replace(/\/+$/, '')
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  private url(path: string): string {
    return `${this.origin}${path}`
  }

  /** 带访问码头与 cookie 的底层请求 */
  private async raw(
    method: string,
    path: string,
    init: {
      body?: unknown
      headers?: Record<string, string>
      signal?: AbortSignal
      redirect?: RequestRedirect
    } = {}
  ): Promise<Response> {
    const headers: Record<string, string> = { 'x-access-source': 'app', ...init.headers }
    if (this.accessCode !== null) {
      // base64 必须基于 UTF-8 字节：btoa 或 latin1 会把非 ASCII 访问码编坏
      headers['x-access-code'] = Buffer.from(this.accessCode, 'utf8').toString('base64')
    }
    // C7：不再手动拼 Cookie 头。生产走 net.fetch（Chromium 栈）会静默丢弃手动
    // Cookie 头、改由 Chromium 自己的 cookie 存储（按 host 隔离）自动携带；
    // 这里再拼一个只会误导读者以为它在干活。cookie 的携带交给注入的 fetchImpl
    // 这一层（生产是 net.fetch，测试注入自己的实现）。jar 仍保留 hasToken /
    // setFromResponse，供「是否已登录」与测试内省使用。

    let payload: string | undefined
    if (init.body !== undefined) {
      payload = JSON.stringify(init.body)
      headers['Content-Type'] = 'application/json'
    }

    let res: Response
    try {
      res = await this.fetchImpl(this.url(path), {
        method,
        headers,
        body: payload,
        redirect: init.redirect ?? 'manual',
        signal: init.signal,
      })
    } catch (err) {
      if (init.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err
      }
      // 两条栈的故障码形状不同，都要取到：
      // - undici（Node 的 fetch）把码放在 `err.cause.code`，如 'ECONNREFUSED'
      // - net.fetch（Chromium）直接放在 `err.message`，如 'net::ERR_CONNECTION_REFUSED'
      // 这里**只翻译、不加料**：中文在前、原始码原样附在后面，
      // 因为用户与后续排查都靠那个码区分「证书不被信任」和「端口没开」。
      const cause = (err as { cause?: { code?: string } })?.cause?.code
      throw new FnMusicApiError('network', describeNetworkError(cause || (err as Error).message))
    }
    this.jar.setFromResponse(res)
    return res
  }

  /**
   * 校验访问码。
   * 成功为 HTTP 204（空 body）；失败为 401 / 403 / 429，三者对用户都是「访问码错误」。
   *
   * 注意：成功时响应头里【仍然】带 X-Trim-Safe-Code-Challenge: 1，
   * 因此绝不能拿这个头判断是否通过——只能看状态码。
   */
  async verifyAccessCode(code: string): Promise<void> {
    this.accessCode = code
    const res = await this.raw('GET', ACCESS_CODE_PATH)
    if (res.status >= 200 && res.status < 300) return

    // 失败即丢弃，避免把错误凭据留在后续请求里
    this.accessCode = null
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      throw new FnMusicApiError('access-code', '访问码错误', null, res.status)
    }
    throw new FnMusicApiError('server', `访问码校验失败（HTTP ${res.status}）`, null, res.status)
  }

  private deviceIdValue: string | null = null

  private deviceId(): string {
    if (this.deviceIdValue === null) {
      // 32 位 hex，同一客户端内复用
      this.deviceIdValue = Array.from({ length: 32 }, () =>
        Math.floor(Math.random() * 16).toString(16)
      ).join('')
    }
    return this.deviceIdValue
  }

  get hasToken(): boolean {
    return this.jar.get('music-token') !== undefined
  }

  clearToken(): void {
    this.jar.clearToken()
  }

  /**
   * 登录。
   * 注意：token 在响应 body 的 data.userToken 里，不是 Set-Cookie，
   * 必须手动写入 cookie jar，否则后续请求全部 401。
   */
  async login(username: string, password: string): Promise<LoginResult> {
    const sha256hex = createHash('sha256').update(password, 'utf8').digest('hex')
    const res = await this.raw('POST', `${API_PREFIX}${EP.passwordLogin}`, {
      body: { username, password: sha256hex, deviceId: this.deviceId() },
    })
    const body = await this.readJson(res)
    const data = parseEnvelope<LoginResult>(res.status, body)
    if (!data?.userToken) {
      throw new FnMusicApiError('server', '登录响应缺少 userToken', null, res.status)
    }
    this.jar.set('music-token', data.userToken)
    return data
  }

  private async readJson(res: Response): Promise<unknown> {
    const text = await res.text()
    try {
      return JSON.parse(text)
    } catch {
      return null
    }
  }

  /** EP 里的路径都是相对 API_PREFIX 的：get/post/getPublic 收的是相对路径 */
  private api(path: string): string {
    return `${API_PREFIX}${path}`
  }

  private query(path: string, params?: Record<string, string | number>): string {
    if (!params) return path
    const qs = new URLSearchParams(
      Object.entries(params).map(([k, v]) => [k, String(v)])
    ).toString()
    return qs ? `${path}?${qs}` : path
  }

  /** 免鉴权 GET */
  async getPublic<T>(path: string, params?: Record<string, string | number>): Promise<T> {
    const res = await this.raw('GET', this.query(this.api(path), params))
    return parseEnvelope<T>(res.status, await this.readJson(res))
  }

  /** 携带 token 的 GET */
  async get<T>(path: string, params?: Record<string, string | number>, signal?: AbortSignal): Promise<T> {
    const res = await this.raw('GET', this.query(this.api(path), params), { signal })
    return parseEnvelope<T>(res.status, await this.readJson(res))
  }

  /** 携带 token 的 POST */
  async post<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await this.raw('POST', this.api(path), { body, signal })
    return parseEnvelope<T>(res.status, await this.readJson(res))
  }

  /**
   * 调用 fnOS AppCenter 网关下的扩展接口（如 `/app/fnmusic-ext/api/manual-save/*`）。
   * 使用 `redirect: 'manual'` 以便识别登录重定向，并附带 `x-access-code` 与自定义头。
   */
  async appGatewayRequest(
    method: 'GET' | 'POST',
    path: string,
    init: {
      params?: Record<string, string | number>
      body?: unknown
      headers?: Record<string, string>
      signal?: AbortSignal
    } = {}
  ): Promise<{ status: number; contentType: string; json: unknown }> {
    const res = await this.raw(method, this.query(path, init.params), {
      body: init.body,
      headers: init.headers,
      signal: init.signal,
      redirect: 'manual',
    })
    const contentType = (res.headers.get('content-type') || '').toLowerCase()
    const json = contentType.includes('json') ? await this.readJson(res) : null
    return { status: res.status, contentType, json }
  }

  /** 供流代理使用：返回当前 cookie 头 */
  cookieHeader(): string {
    return this.jar.header()
  }

  get baseOrigin(): string {
    return this.origin
  }
}
