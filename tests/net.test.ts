import { describe, it, expect, beforeEach, vi } from 'vitest'

// 必须在导入被测模块之前 mock。
// net.ts 的 installCertificatePolicy 有模块级 installed 标志（幂等保护），
// 因此每个用例都要 vi.resetModules() 后重新动态导入，否则只有第一个用例能装上监听器。
type CertListener = (
  event: { preventDefault(): void },
  wc: unknown,
  url: string,
  error: string,
  cert: unknown,
  cb: (ok: boolean) => void,
) => void

let listeners: CertListener[] = []

vi.mock('electron', () => ({
  app: {
    on: (channel: string, fn: CertListener) => {
      if (channel === 'certificate-error') listeners.push(fn)
    },
  },
}))

async function loadNet() {
  vi.resetModules()
  listeners = []
  return await import('../src/main/net')
}

/** 触发一次证书错误，返回决策结果 */
function fire(url: string) {
  let allowed: boolean | null = null
  let prevented = false
  return {
    get allowed() { return allowed },
    get prevented() { return prevented },
    /** 触发现有监听器一次。放行哪个主机由注册时传入的 getAllowedHost 决定。 */
    run() {
      listeners[listeners.length - 1]!(
        { preventDefault: () => { prevented = true } }, {}, url,
        'ERR_CERT_AUTHORITY_INVALID', {},
        (ok) => { allowed = ok },
      )
    },
  }
}

describe('installCertificatePolicy', () => {
  beforeEach(() => { listeners = [] })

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
    // 上面那条 URL 的 hostname 是 nas.local，压根走不到 '' === '' 那条分支；
    // 真正要钉死的是「空主机名 + 空配置」不得放行。
    // file: URL 的 hostname 就是空串，用它把那个分支真正走一遍。
    const g = fire('file:///tmp/music')
    g.run()
    expect(g.allowed).toBe(false)
    expect(g.prevented).toBe(false)
  })

  it('重复调用会更新选项，而不是沿用旧闭包', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'old.local' })
    net.installCertificatePolicy({ getAllowedHost: () => 'new.local' })
    const f = fire('https://new.local/')
    f.run()
    expect(f.allowed).toBe(true)
    expect(listeners).toHaveLength(1)
  })

  it('重复调用只安装一次监听器', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    expect(listeners).toHaveLength(1)
  })
})
