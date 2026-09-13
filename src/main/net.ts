import { app } from 'electron'

export interface CertificatePolicyOptions {
  /** 获取用户配置的 NAS 主机名；返回 null 表示尚未配置 */
  getAllowedHost(): string | null
  /** 记录被拒绝的证书，供 UI 提示。调用方代码，可能抛出。 */
  onRejected?(host: string, error: string): void
}

/** 调用方提供的取主机函数可能抛出；抛出按「未配置」处理（fail closed） */
function safeAllowedHost(opts: CertificatePolicyOptions): string | null {
  try {
    const v: unknown = opts.getAllowedHost()
    // 类型系统声明了 string | null，但 Task 8 接的是【用户可编辑的配置文件】。
    // 手改成数字（如 host: 11026）会让 normalizeHost 抛 TypeError，
    // 而那不在 try 内 —— 与「getAllowedHost 抛出」是同一个失败模式，
    // 只是换了输入：callback 不会被调用，请求挂住，异常冒成未捕获异常。
    return typeof v === 'string' ? v : null
  } catch {
    return null
  }
}

/**
 * 把用户可能填出的各种形态归一成 hostname。
 *
 * 用户很可能整段粘进来：`https://nas.local:11026` 或 `nas.local:11026`，
 * 也可能带上 FQDN 根点 `nas.local.`。这些都应该能被认出来。
 */
function normalizeHost(raw: string): string {
  const t = raw.trim()
  if (!t) return ''
  let host = t
  try {
    // 借 URL 解析器规范化：顺带处理协议、端口与大小写
    host = new URL(t.includes('://') ? t : `https://${t}`).hostname
  } catch {
    host = t.toLowerCase()
  }
  // URL 解析器【不会】去掉 FQDN 根点（'nas.local.' 原样保留），
  // 而 nas.local. 与 nas.local 是同一个 DNS 名字，必须视为相等。
  return host.toLowerCase().replace(/\.$/, '')
}

/** 判断 host 是否就是被允许的那一个（归一化后精确相等，不做后缀/前缀放宽） */
export function isAllowedHost(host: string | null, allowed: string | null): boolean {
  // 注意是 falsy 判断而非 null 判断：空串同样是「没配置」，
  // 而 '' === '' 会让它意外走进放行分支。
  if (!host || !allowed) return false
  const h = normalizeHost(host)
  const a = normalizeHost(allowed)
  // 归一化【之后】还要再判一次空：normalizeHost 可能把不同的非空输入
  // 都塌缩成空串（'.' 会被 URL 解析出 hostname '.'，再去根点就成了 ''），
  // 那会让两个无关的值相等。归一化后的空 host 一律拒绝。
  if (h === '' || a === '') return false
  return h === a
}

let installed = false
let currentOpts: CertificatePolicyOptions | null = null

/**
 * 自签证书处理。
 *
 * 只对用户显式配置的那一个主机放行，其余一律按 Electron 默认策略处理。
 * 绝不能全局 app.commandLine.appendSwitch('ignore-certificate-errors')。
 *
 * 幂等：重复调用只安装一次监听器（重复安装会让同一个决定回调多次，
 * 而 certificate-error 的回调被重复触发属未定义行为）；
 * 但**选项会更新**——调用方带着新的 getAllowedHost 再来一次是合理需求，
 * 静默沿用旧闭包会非常难查。
 */
export function installCertificatePolicy(opts: CertificatePolicyOptions): void {
  currentOpts = opts
  if (installed) return
  installed = true

  app.on('certificate-error', (event, _webContents, url, error, _cert, callback) => {
    let host: string | null = null
    try {
      host = new URL(url).hostname
    } catch {
      host = null
    }

    const opts0 = currentOpts
    const allowed = opts0 === null ? null : safeAllowedHost(opts0)

    if (isAllowedHost(host, allowed)) {
      event.preventDefault()
      callback(true)
      return
    }

    // 先交付决定，再通知 UI。onRejected 是调用方提供的代码，
    // 它若抛出，后面的 callback 就不会执行，请求会一直挂着而不是被拒绝。
    callback(false)
    try {
      opts0?.onRejected?.(host ?? url, error)
    } catch {
      // UI 通知失败不应影响证书决策
    }
  })
}
