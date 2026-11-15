import { session } from 'electron'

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
  // C9：URL().hostname 会给 IPv6 字面量套上方括号（'[::1]'），而 Chromium 的
  // request.hostname 是去括号的 '::1'。两者指同一主机，必须归一成同一形态，
  // 否则 IPv6 自签 NAS 会被白名单误拒。去掉两端的方括号即可。
  return host.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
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
 * 为什么不能用 `app.on('certificate-error')`：
 * 主进程所有真实流量都走 `net.fetch`（Chromium 网络栈），渲染进程按设计不发请求、
 * relay 是 127.0.0.1 明文 HTTP。`certificate-error` 是 Chromium 栈里【渲染进程加载
 * 页面/子资源】时才有的页面级事件，主进程的 fetch 流量（无论 undici 还是 net.fetch）
 * 都不会触发它。实测（Electron 33，本机自签 HTTPS 服务端）：
 *   - 全局 fetch（undici）                     → 失败 DEPTH_ZERO_SELF_SIGNED_CERT
 *   - net.fetch 单独                           → 失败 net::ERR_CERT_AUTHORITY_INVALID
 *   - app.on('certificate-error')              → 两条栈都不触发，0 次
 *   - net.fetch + setCertificateVerifyProc     → 成功 HTTP 200
 * 因此必须用 `session.defaultSession.setCertificateVerifyProc`：它是 Chromium 网络栈
 * 在【每次服务器证书校验】时都会调用的钩子，net.fetch 走的正是这条栈。
 * 两半必须一起做，只做一件都不通（见上表）。
 *
 * 只对用户显式配置的那一个主机放行（callback(0)），其余拒绝（callback(-2)）。
 * 绝不全局 app.commandLine.appendSwitch('ignore-certificate-errors')。
 *
 * C10：setCertificateVerifyProc 的决定会被网络服务按 host 缓存（同一 host 的后续
 * 请求可能不再回调本 proc）。对本应用是无害的——白名单只放行一个固定主机、且按
 * 精确相等判定，缓存命中只会复用同一个「放行/拒绝」结论；仅在此记录，防止后人
 * 误以为「改了白名单却没立刻生效」是本模块的 bug。
 *
 * 幂等：重复调用只安装一次（重复安装会让同一个决定回调多次）；
 * 但**选项会更新**——调用方带着新的 getAllowedHost 再来一次是合理需求，
 * 静默沿用旧闭包会非常难查。
 */
export function installCertificatePolicy(opts: CertificatePolicyOptions): void {
  currentOpts = opts
  if (installed) return
  installed = true

  session.defaultSession.setCertificateVerifyProc((request, callback) => {
    const opts0 = currentOpts
    const allowed = opts0 === null ? null : safeAllowedHost(opts0)

    // request.hostname 就是被校验的主机名，不再需要自己解析 URL。
    // 0 = 放行、-2 = 拒绝、-3 = 交给 Chromium 默认策略：
    //   - 用户配置的目标 NAS 主机（含自签证书）→ callback(0) 放行；
    //   - 其它主机若已通过 Chromium 系统 CA 校验（errorCode === 0，例如在线音源
    //     302 跳转到的公网 HTTPS CDN）→ callback(-3) 沿用 Chromium 校验结果；
    //   - 其它主机校验未通过（errorCode !== 0，例如自签伪装站点）→ callback(-2) 拒绝并通知。
    if (isAllowedHost(request.hostname, allowed)) {
      callback(0)
      return
    }

    if (request.errorCode === 0) {
      callback(-3)
      return
    }

    // 先交付决定，再通知 UI。onRejected 是调用方提供的代码，
    // 它若抛出，后面的 callback 就不会执行，请求会一直挂着而不是被拒绝。
    callback(-2)
    try {
      opts0?.onRejected?.(request.hostname, request.verificationResult || String(request.errorCode))
    } catch {
      // UI 通知失败不应影响证书决策
    }
  })
}
