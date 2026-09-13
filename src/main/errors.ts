/**
 * 原始网络错误 → 中文提示。
 *
 * 存在的理由：主进程的网络栈（生产是 `net.fetch`，也就是 Chromium 那一套）
 * 失败时抛出的是 `net::ERR_CERT_AUTHORITY_INVALID`、`net::ERR_CONNECTION_REFUSED`
 * 这类**面向协议栈**的字符串。它们会原样出现在登录表单的错误框和曲目表的
 * 错误提示条里——用户看到的是「net::ERR_CONNECTION_REFUSED」，
 * 既不知道发生了什么，也不知道该改什么。
 *
 * **但绝不把原始码丢掉。** 这个项目的每一轮排查都靠「错误可归因」：
 * 一句干净的中文提示如果没有那个码，用户来问「连不上」时我们只能猜；
 * 带上码，就能一眼区分「证书不被信任」和「端口没开」——
 * 这两件事的修法完全不同。所以输出是「中文（原始码）」。
 *
 * 纯函数、无副作用、不依赖 Electron：client 与 relay 两层都要用它，
 * 而 relay 与 api/* 是刻意 Electron-free 的（它们由普通 Node 直接测试）。
 */

export interface NetworkErrorRule {
  /** 命中判据，作用在**整条原始信息**上 */
  readonly test: RegExp
  /** 中文说法。只描述「发生了什么」，不带猜测性的操作建议之外的判断 */
  readonly text: string
}

/**
 * 顺序即优先级：先匹配到的先用。
 *
 * 每一族都把两套命名放在同一条里，因为同一个故障可能来自两条栈：
 * - `net::ERR_*` —— Chromium 的 `net.fetch`（生产路径，见 index.ts 的 fetchImpl）
 * - `E*` / `*_CERT` —— Node 的 undici `fetch`（单测与任何回落路径）
 * 只认其中一套的话，换栈时中文提示会静默失效——那正是这个文件要防的事。
 */
const RULES: readonly NetworkErrorRule[] = [
  // 证书族。自签 NAS 是最常见的场景，而它**不是**「网络不通」：
  // 连 TCP 都通了、只是证书没被信任，把它说成「连不上」会把人引到错误的方向。
  { test: /CERT_|_CERT\b|SELF_SIGNED|UNABLE_TO_VERIFY|CERTIFICATE_VERIFY_FAILED|ALTNAME/i, text: '服务器证书不被信任' },
  { test: /ERR_UNKNOWN_URL_SCHEME|ERR_INVALID_URL|Failed to parse URL/i, text: '服务器地址格式不对，需要以 http:// 或 https:// 开头' },
  // 注意两条命名不是同一个词：Chromium 写 CONNECTION_REFUSED，
  // Node 的 errno 是 ECONNREFUSED（ECONN + REFUSED）。只认其中一条，
  // 换栈时这条提示会静默失效——正是这个文件要防的那类回归。
  { test: /CONNECTION_REFUSED|ECONNREFUSED/i, text: '连不上服务器，请检查地址与网络' },
  { test: /NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|ENOTFOUND/i, text: '找不到这个服务器地址（域名解析失败）' },
  { test: /TIMED_OUT|ETIMEDOUT|ERR_TIMEOUT/i, text: '连接服务器超时' },
  { test: /CONNECTION_RESET|ECONNRESET/i, text: '连接被重置' },
  { test: /CONNECTION_CLOSED|CONNECTION_ABORTED|ECONNABORTED/i, text: '连接被服务器关闭' },
  { test: /INTERNET_DISCONNECTED/i, text: '本机当前没有网络连接' },
  { test: /ADDRESS_UNREACHABLE|ENETUNREACH|EHOSTUNREACH|ERR_NETWORK_CHANGED/i, text: '网络不可达' },
  { test: /SSL_PROTOCOL_ERROR|ERR_SSL_|EPROTO/i, text: '加密连接（HTTPS）握手失败' },
  { test: /EMPTY_RESPONSE/i, text: '服务器没有返回任何内容' },
]

/**
 * 从原始信息里抠出「那个码」。
 *
 * 两种形状：
 * - `net::ERR_CONNECTION_REFUSED` / `DEPTH_ZERO_SELF_SIGNED_CERT` —— 带下划线的大写 token
 * - `ECONNREFUSED` —— Node 的 errno 风格（无下划线）
 * 都抠不出来就退回整条信息：宁可长一点，也不能让用户拿到一句无从查证的中文。
 */
const UNDERSCORE_CODE = /(?:net::)?[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+/
const ERRNO_CODE = /\bE[A-Z]{2,}\b/

export function rawNetworkCode(message: string): string {
  return UNDERSCORE_CODE.exec(message)?.[0] ?? ERRNO_CODE.exec(message)?.[0] ?? message
}

/**
 * 把原始网络错误翻成中文，并把原始码附在后面。
 *
 * 认不出来的一律**原样返回**——这个函数不是「清洗器」：
 * 与其把一条看不懂的信息换成另一条看不懂的中文，不如让它原样透出去。
 *
 * 幂等：已经是「中文（码）」形状的输入会原样返回。relay 的 502 body 与
 * client 的错误消息都可能被二次经过这里（错误在层与层之间传递），
 * 不幂等的话会套娃成「中文（中文（码））」。
 */
export function describeNetworkError(raw: string): string {
  const message = typeof raw === 'string' ? raw.trim() : ''
  if (!message) return message
  const rule = RULES.find((r) => r.test.test(message))
  if (!rule) return message
  if (message.startsWith(rule.text)) return message
  return `${rule.text}（${rawNetworkCode(message)}）`
}
