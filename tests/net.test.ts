import { describe, it, expect, beforeEach, vi } from 'vitest'

// 必须在导入被测模块之前 mock。
// net.ts 的 installCertificatePolicy 有模块级 installed 标志（幂等保护），
// 因此每个用例都要 vi.resetModules() 后重新动态导入，否则只有第一个用例能装上 proc。
type VerifyProc = (
  request: { hostname: string; verificationResult: string; errorCode: number },
  callback: (result: number) => void,
) => void

let procs: VerifyProc[] = []

vi.mock('electron', () => ({
  session: {
    defaultSession: {
      setCertificateVerifyProc: (fn: VerifyProc) => { procs.push(fn) },
    },
  },
}))

async function loadNet() {
  vi.resetModules()
  procs = []
  return await import('../src/main/net')
}

/**
 * 触发一次证书校验，返回决策结果。
 *
 * setCertificateVerifyProc 收到的是 `request.hostname`（不再是 URL），回调参数是
 * 校验结果码：0 = 放行、-2 = 拒绝。这里模拟 Electron 把 hostname 喂给 proc。
 * 旧的 certificate-error 里 `preventDefault` 只在放行时调用，等价于 code === 0。
 */
function fire(url: string, errorCode = -202, verificationResult = 'net::ERR_CERT_AUTHORITY_INVALID') {
  let code: number | null = null
  let hostname: string
  try {
    // 与真实栈一致：hostname 是解析出来的主机名。
    // 解析失败就原样传入——net.ts 不再自己解析 URL，normalizeHost 对任意
    // 字符串都能安全地给出「不匹配」，且绝不抛出。
    hostname = new URL(url).hostname
  } catch {
    hostname = url
  }
  return {
    get code() { return code },
    get allowed() { return code === 0 },
    get prevented() { return code === 0 },
    run() {
      procs[procs.length - 1]!(
        { hostname, verificationResult, errorCode },
        (result) => { code = result },
      )
    },
  }
}

describe('installCertificatePolicy', () => {
  beforeEach(() => { procs = [] })

  it('配置的主机放行，且调用 preventDefault', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('https://nas.local:11026/music/')
    f.run()
    expect(f.allowed).toBe(true)
    expect(f.prevented).toBe(true)
  })

  it('大写的配置主机同样放行（URL().hostname 是小写的）', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'NAS.local' })
    const f = fire('https://nas.local:11026/')
    f.run()
    expect(f.allowed).toBe(true)
  })

  it('后缀伪装的主机被拒', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('https://nas.local.attacker.net/')
    f.run()
    expect(f.allowed).toBe(false)
    expect(f.prevented).toBe(false)
  })

  it('前缀伪装的主机被拒', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('https://evil-nas.local/')
    f.run()
    expect(f.allowed).toBe(false)
  })

  it('未配置主机时一律拒绝', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => null })
    const f = fire('https://nas.local/')
    f.run()
    expect(f.allowed).toBe(false)
  })

  it('端口不同不影响判断（比较的是 hostname）', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('https://nas.local:9999/')
    f.run()
    expect(f.allowed).toBe(true)
  })

  it('URL 非法时拒绝而不是抛出', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('not a url')
    expect(() => f.run()).not.toThrow()
    expect(f.allowed).toBe(false)
  })

  it('被拒时通知 onRejected', async () => {
    const net = await loadNet()
    const rejected: string[] = []
    net.installCertificatePolicy({
      getAllowedHost: () => 'nas.local',
      onRejected: (h) => { rejected.push(h) },
    })
    const f = fire('https://evil.local/')
    f.run()
    expect(rejected).toEqual(['evil.local'])
  })

  it('onRejected 抛出时仍然交付拒绝决定', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({
      getAllowedHost: () => 'nas.local',
      onRejected: () => { throw new Error('UI 炸了') },
    })
    const f = fire('https://evil.local/')
    expect(() => f.run()).not.toThrow()
    expect(f.allowed).toBe(false)
  })

  it('getAllowedHost 抛出时拒绝，而不是让请求挂住', async () => {
    // 取主机函数是调用方代码，可能抛出（配置损坏、读配置文件失败）。
    // 不包 try 的话 callback 根本不会被调用：请求既不通过也不拒绝，
    // 异常还会从 Electron 事件监听器冒成主进程未捕获异常——
    // 这正是本模块其他几处修复要消灭的失败模式。
    const net = await loadNet()
    net.installCertificatePolicy({
      getAllowedHost: () => { throw new Error('配置损坏') },
    })
    const f = fire('https://nas.local/')
    expect(() => f.run()).not.toThrow()
    expect(f.allowed).toBe(false)
    expect(f.prevented).toBe(false)
  })

  // 与上一条【同一个失败模式，不同输入】：抛出已经被 safeAllowedHost 的 try 接住，
  // 但返回一个真值非字符串（配置被手改成 host: 11026）会走到 try 之外的
  // normalizeHost，抛 TypeError —— callback 同样不会被调用，请求挂住，
  // 异常从监听器冒成未捕获异常。类型系统拦得住编译期，拦不住用户手改的配置文件。
  const badHostValues: Array<[string, unknown]> = [
    ['数字', 11026],
    ['布尔', true],
    ['对象', { host: 'nas.local' }],
  ]

  it.each(badHostValues)(
    'getAllowedHost 返回非字符串（%s）时拒绝，而不是抛错让请求挂住',
    async (_label, bad) => {
      const net = await loadNet()
      net.installCertificatePolicy({
        getAllowedHost: () => bad as unknown as string,
      })
      const f = fire('https://nas.local/')
      expect(() => f.run()).not.toThrow()
      expect(f.allowed).toBe(false)
      expect(f.prevented).toBe(false)
    },
  )

  it('配置里带协议与端口也能匹配', async () => {
    // 用户很可能把地址整段粘进来
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'https://nas.local:11026' })
    const f = fire('https://nas.local:11026/music/')
    f.run()
    expect(f.allowed).toBe(true)
  })

  it('FQDN 根点不影响匹配', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local.' })
    const f = fire('https://nas.local/')
    f.run()
    expect(f.allowed).toBe(true)
  })

  it('空的配置主机不会意外放行空主机名', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => '' })
    const f = fire('https://nas.local/')
    f.run()
    expect(f.allowed).toBe(false)
    // 上一轮这里用 file:/// 的合成 URL（其 hostname 恰为空串）把 '' === '' 那条分支
    // 走了一遍。现在「归一化成空串」这一类由下面 isAllowedHost 的直接表测试覆盖，
    // 且覆盖得更准（'.' 与 '   ' 归一化后都成 ''，是本类里真正会被误判的形状），
    // 因此删掉了那段合成 URL；本用例保留它对监听器的端到端断言。
  })

  it('重复调用会更新选项，而不是沿用旧闭包', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'old.local' })
    net.installCertificatePolicy({ getAllowedHost: () => 'new.local' })
    const f = fire('https://new.local/')
    f.run()
    expect(f.allowed).toBe(true)
    expect(procs).toHaveLength(1)
  })

  it('重复调用只安装一次监听器', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    expect(procs).toHaveLength(1)
  })

  it('非目标主机的公网受信任 HTTPS（errorCode=0）交给 Chromium 默认策略且不触发 onRejected', async () => {
    const net = await loadNet()
    const rejected: string[] = []
    net.installCertificatePolicy({
      getAllowedHost: () => 'nas.local',
      onRejected: (h) => { rejected.push(h) },
    })
    const f = fire('https://m701.music.126.net/test.flac', 0, 'net::OK')
    f.run()
    expect(f.code).toBe(-3)
    expect(rejected).toEqual([])
  })
})

// isAllowedHost 已导出，但此前只被 installCertificatePolicy 的监听器间接跑到。
// 把这四条性质集中钉在一张表里，安全核心不再依赖「某个用例恰好路过它」：
//   1) 两个伪装方向都拒绝 —— 只有精确相等，绝不放宽为前后缀匹配
//   2) 等价形态：大小写 / 两侧空白 / FQDN 根点 / 协议+端口
//   3) 归一化成空串类：'.' 与 '   ' 本是两个无关的非空值，归一化后都是 ''，
//      不得因此相等（归一化【之后】必须再判一次空）
//   4) 「没配」与「空主机名」都不放行
describe('isAllowedHost（直接表测试）', () => {
  const cases: Array<[string, string | null, string | null, boolean]> = [
    ['后缀伪装 nas.local.attacker.net 被拒', 'nas.local.attacker.net', 'nas.local', false],
    ['前缀伪装 evil-nas.local 被拒', 'evil-nas.local', 'nas.local', false],
    ['大小写不同视为同一主机', 'NAS.LOCAL', 'nas.local', true],
    ['两侧空白被忽略', '  nas.local  ', 'nas.local', true],
    ['FQDN 根点被忽略', 'nas.local.', 'nas.local', true],
    ['配置里的协议与端口被忽略', 'https://nas.local:11026', 'nas.local', true],
    ['两侧都带协议与端口也视为等价', 'https://nas.local:11026', 'nas.local:11026', true],
    // C9：URL().hostname 给 IPv6 字面量套方括号（'[::1]'），而 Chromium 的 request.hostname
    // 是去括号的 '::1'。两者指同一主机，必须视为相等，否则 IPv6 自签 NAS 会被误拒。
    ['IPv6：Chromium 去括号的请求主机 vs 配置里带括号的 URL 视为同一主机', '::1', '[::1]', true],
    ['IPv6：配置也是去括号时同样匹配', '::1', '::1', true],
    ['IPv6：不同地址被拒', '::2', '::1', false],
    ["归一化成空串：'.' vs '   ' 不得相等", '.', '   ', false],
    ["归一化成空串：'' vs '' 不得相等", '', '', false],
    ['未配置主机（null）不放行', 'nas.local', null, false],
    ['空主机名不放行', null, 'nas.local', false],
  ]

  it.each(cases)('%s', async (_name, host, allowed, expected) => {
    const { isAllowedHost } = await loadNet()
    expect(isAllowedHost(host, allowed)).toBe(expected)
  })
})
