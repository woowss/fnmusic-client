import { app } from 'electron'

export interface CertificatePolicyOptions {
  /** 获取用户配置的 NAS 主机名；返回 null 表示尚未配置 */
  getAllowedHost(): string | null
  /** 记录被拒绝的证书，供 UI 提示 */
  onRejected?(host: string, error: string): void
}

/**
 * 自签证书处理。
 *
 * 只对用户显式配置的那一个主机放行，其余一律按 Electron 默认策略处理。
 * 绝不能全局 app.commandLine.appendSwitch('ignore-certificate-errors')。
 */
export function installCertificatePolicy(opts: CertificatePolicyOptions): void {
  app.on('certificate-error', (event, _webContents, url, error, _cert, callback) => {
    const allowed = opts.getAllowedHost()
    let host: string | null = null
    try {
      host = new URL(url).hostname
    } catch {
      host = null
    }

    if (allowed !== null && host === allowed) {
      event.preventDefault()
      callback(true)
      return
    }

    opts.onRejected?.(host ?? url, error)
    callback(false)
  })
}
