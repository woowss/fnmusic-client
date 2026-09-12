/**
 * 极简 cookie jar。
 * Node 的 fetch 不维护 cookie，而飞牛音乐同时依赖
 * os-access-code（访问码放行）与 music-token（登录态）两个 cookie，
 * 因此必须自己维护。
 */
export class CookieJar {
  private jar = new Map<string, string>()

  set(name: string, value: string): void {
    this.jar.set(name, value)
  }

  get(name: string): string | undefined {
    return this.jar.get(name)
  }

  delete(name: string): void {
    this.jar.delete(name)
  }

  /** 只清登录态，保留访问码凭据 */
  clearToken(): void {
    this.delete('music-token')
  }

  header(): string {
    return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  /** 吸收响应里的 set-cookie */
  setFromResponse(res: Response): void {
    const raw: string[] = typeof (res.headers as { getSetCookie?: () => string[] }).getSetCookie === 'function'
      ? (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie()
      : []
    for (const c of raw) {
      const pair = c.split(';')[0] ?? ''
      const idx = pair.indexOf('=')
      if (idx > 0) this.jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
    }
  }
}
