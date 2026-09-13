import { CookieJar } from './cookies'
import { ACCESS_CODE_PATH } from './endpoints'
import { FnMusicApiError } from './envelope'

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
    init: { body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<Response> {
    const headers: Record<string, string> = { 'x-access-source': 'app', ...init.headers }
    if (this.accessCode !== null) {
      // base64 必须基于 UTF-8 字节：btoa 或 latin1 会把非 ASCII 访问码编坏
      headers['x-access-code'] = Buffer.from(this.accessCode, 'utf8').toString('base64')
    }
    const cookie = this.jar.header()
    if (cookie) headers['Cookie'] = cookie

    let payload: string | undefined
    if (init.body !== undefined) {
      payload = JSON.stringify(init.body)
      headers['Content-Type'] = 'application/json'
    }

    let res: Response
    try {
      res = await this.fetchImpl(this.url(path), { method, headers, body: payload, redirect: 'manual' })
    } catch (err) {
      const cause = (err as { cause?: { code?: string } })?.cause?.code
      throw new FnMusicApiError('network', cause || (err as Error).message)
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
}
