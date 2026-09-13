import { app } from 'electron'

export interface CertificatePolicyOptions {
  /** 获取用户配置的 NAS 主机名；返回 null 表示尚未配置 */
  getAllowedHost(): string | null
  /** 记录被拒绝的证书，供 UI 提示。调用方代码，可能抛出。 */
  onRejected?(host: string, error: string): void
}

/** 判断 host 是否就是被允许的那一个（精确匹配，不做后缀/前缀放宽） */
export function isAllowedHost(host: string | null, allowed: string | null): boolean {
  if (host === null || allowed === null) return false
  // 必须归一化后再比。URL().hostname 是【小写】的（WHATWG 主机名规范化），
  // 而用户配置里完全可能写成 NAS.local —— 不归一化会把用户自己的证书拒掉，
  // 表现为「连不上」且没有任何安全提示，极难排查。
  return host.trim().toLowerCase() === allowed.trim().toLowerCase()
}

let installed = false

/**
 * 自签证书处理。
 *
 * 只对用户显式配置的那一个主机放行，其余一律按 Electron 默认策略处理。
 * 绝不能全局 app.commandLine.appendSwitch('ignore-certificate-errors')。
 *
 * 幂等：重复调用只安装一次监听器。否则同一个决定会回调多次，
 * 而 certificate-error 的回调被重复触发属未定义行为。
 */
export function installCertificatePolicy(opts: CertificatePolicyOptions): void {
  if (installed) return
  installed = true

  app.on('certificate-error', (event, _webContents, url, error, _cert, callback) => {
    let host: string | null = null
    try {
      host = new URL(url).hostname
    } catch {
      host = null
    }

    if (isAllowedHost(host, opts.getAllowedHost())) {
      event.preventDefault()
      callback(true)
      return
    }

    // 先交付决定，再通知 UI。onRejected 是调用方提供的代码，
    // 它若抛出，后面的 callback 就不会执行，请求会一直挂着而不是被拒绝。
    callback(false)
    try {
      opts.onRejected?.(host ?? url, error)
    } catch {
      // UI 通知失败不应影响证书决策
    }
  })
}
