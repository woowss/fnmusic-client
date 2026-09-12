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

  /**
   * 吸收响应里的 set-cookie。
   *
   * 服务端【同时】依赖 os-access-code 与 music-token 两个 cookie，
   * 若在缺少 getSetCookie() 的运行时静默退化成空数组，两个 cookie 全都不会被存下，
   * 故障会推迟到很久之后、以「原因不明的 401 / INVALID TOKEN」的形式出现，
   * 距离真正的原因极远。因此这里【直接抛错】而不是降级。
   * 目标运行时不会触发（Node 18.14+ 具备该方法；Electron 33 内置 Node 20.18），
   * 但真触发时必须立刻可见。
   */
  setFromResponse(res: Response): void {
    const headers = res.headers as { getSetCookie?: () => string[] }
    if (typeof headers.getSetCookie !== 'function') {
      throw new Error('当前运行时缺少 Headers.getSetCookie()，无法可靠读取 cookie')
    }
    for (const c of headers.getSetCookie()) {
      const pair = c.split(';')[0] ?? ''
      const idx = pair.indexOf('=')
      if (idx > 0) this.jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
    }
  }
}
