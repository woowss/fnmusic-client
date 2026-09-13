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
  const rejected: string[] = []
  return { get allowed() { return allowed }, get prevented() { return prevented }, rejected,
    run(allowedHost: string | null) {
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
    f.run('nas.local')
    expect(f.allowed).toBe(true)
    expect(f.prevented).toBe(true)
  })

  it('大写的配置主机同样放行（URL().hostname 是小写的）', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'NAS.local' })
    const f = fire('https://nas.local:11026/')
    f.run('NAS.local')
    expect(f.allowed).toBe(true)
  })

  it('后缀伪装的主机被拒', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('https://nas.local.attacker.net/')
    f.run('nas.local')
    expect(f.allowed).toBe(false)
    expect(f.prevented).toBe(false)
  })

  it('前缀伪装的主机被拒', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('https://evil-nas.local/')
    f.run('nas.local')
    expect(f.allowed).toBe(false)
  })

  it('未配置主机时一律拒绝', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => null })
    const f = fire('https://nas.local/')
    f.run(null)
    expect(f.allowed).toBe(false)
  })

  it('端口不同不影响判断（比较的是 hostname）', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('https://nas.local:9999/')
    f.run('nas.local')
    expect(f.allowed).toBe(true)
  })

  it('URL 非法时拒绝而不是抛出', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('not a url')
    expect(() => f.run('nas.local')).not.toThrow()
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
    f.run('nas.local')
    expect(rejected).toEqual(['evil.local'])
  })

  it('onRejected 抛出时仍然交付拒绝决定', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({
      getAllowedHost: () => 'nas.local',
      onRejected: () => { throw new Error('UI 炸了') },
    })
    const f = fire('https://evil.local/')
    expect(() => f.run('nas.local')).not.toThrow()
    expect(f.allowed).toBe(false)
  })

  it('重复调用只安装一次监听器', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    expect(listeners).toHaveLength(1)
  })
})
