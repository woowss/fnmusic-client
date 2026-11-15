import { describe, it, expect, beforeEach } from 'vitest'
import {
  createCredentialStore,
  type CredentialStoreDeps,
} from '../src/main/credentials'

function memDeps(): CredentialStoreDeps & { files: Map<string, Buffer>; cleared: number } {
  const files = new Map<string, Buffer>()
  const state = { files, cleared: 0 }
  return {
    ...state,
    get files() { return files },
    get cleared() { return state.cleared },
    read: (p) => files.get(p) ?? null,
    write: (p, b) => { files.set(p, b) },
    remove: (p) => { files.delete(p) },
    // 测试替身：真正不可逆的加密不在本文件职责内，
    // 但替身必须是「不是明文」的变换，否则「落盘不含明文」的断言不可能成立。
    encrypt: (s) => Buffer.from(`enc:${Buffer.from(s, 'utf8').toString('base64')}`, 'utf8'),
    decrypt: (b) => Buffer.from(b.toString('utf8').replace(/^enc:/, ''), 'base64').toString('utf8'),
    isEncryptionAvailable: () => true,
    filePath: 'creds.json',
  }
}

describe('credential store', () => {
  it('保存后能读回', () => {
    const store = createCredentialStore(memDeps())
    store.save({ origin: 'https://nas:11026', username: 'testuser', password: 'p', accessCode: 'c' })
    expect(store.load()).toEqual({
      origin: 'https://nas:11026', username: 'testuser', password: 'p', accessCode: 'c',
    })
  })

  it('落盘内容是加密过的，不含明文密码', () => {
    const deps = memDeps()
    const store = createCredentialStore(deps)
    store.save({ origin: 'o', username: 'u', password: 'SUPERSECRET', accessCode: 'c' })
    const raw = deps.files.get('creds.json')!.toString('utf8')
    expect(raw).not.toContain('SUPERSECRET')
  })

  it('未保存过时 load() 返回 null', () => {
    expect(createCredentialStore(memDeps()).load()).toBeNull()
  })

  it('clear() 后 load() 返回 null', () => {
    const store = createCredentialStore(memDeps())
    store.save({ origin: 'o', username: 'u' })
    store.clear()
    expect(store.load()).toBeNull()
  })

  it('加密不可用时 save() 抛错，且【什么都没落盘】', () => {
    const deps = memDeps()
    deps.isEncryptionAvailable = () => false
    const store = createCredentialStore(deps)
    expect(() => store.save({ origin: 'o', username: 'u', password: 'p' })).toThrowError(/加密/)
    // 只断言「抛了」是不够的：先写明文再抛的实现同样满足，
    // 那样明文已经躺在磁盘上了。必须同时断言没有产生任何写入——
    // 这才是「不降级为明文」的真正含义。
    expect(deps.files.size).toBe(0)
  })

  it('替换旧凭据时加密失败会保留原始密文且仍可读回旧账号', () => {
    const deps = memDeps()
    const store = createCredentialStore(deps)
    const previous = { origin: 'https://nas-a', username: 'account-A', password: 'old-password', accessCode: 'old-code' }
    store.save(previous)
    const oldCiphertext = Buffer.from(deps.files.get('creds.json')!)
    deps.encrypt = () => { throw new Error('simulated encryption failure') }

    expect(() => store.save({ origin: 'https://nas-b', username: 'account-B' })).toThrow('simulated encryption failure')

    expect(deps.files.get('creds.json')).toEqual(oldCiphertext)
    deps.decrypt = (data) => Buffer.from(data.toString('utf8').replace(/^enc:/, ''), 'base64').toString('utf8')
    expect(store.load()).toEqual(previous)
  })

  it('损坏的文件不会导致抛错，只返回 null', () => {
    const deps = memDeps()
    deps.files.set('creds.json', Buffer.from('not-json'))
    expect(createCredentialStore(deps).load()).toBeNull()
  })

  it('不保存密码时，读回也不含 password 字段', () => {
    const store = createCredentialStore(memDeps())
    store.save({ origin: 'o', username: 'u' })
    const loaded = store.load()
    expect(loaded).not.toBeNull()
    expect(loaded!.password).toBeUndefined()
  })

  // ---- 以下为加强用例：上面 7 条不足以杀死全部错误实现 ----

  it('落盘的是密文而非明文 JSON，且密文解回来就是原始字段', () => {
    const deps = memDeps()
    createCredentialStore(deps).save({
      origin: 'o', username: 'u', password: 'p', accessCode: 'c',
    })
    const buf = deps.files.get('creds.json')
    // 必须真的写了东西（否则「不含明文」会无辜通过）
    expect(buf).toBeInstanceOf(Buffer)
    const raw = buf!.toString('utf8')
    // 明文 JSON 的形态特征一个都不能出现
    expect(raw).not.toContain('"origin"')
    expect(raw).not.toContain('"password"')
    // 且密文确实是这份内容，不是随便写点什么
    expect(JSON.parse(deps.decrypt(buf!))).toEqual({
      origin: 'o', username: 'u', password: 'p', accessCode: 'c',
    })
  })

  it('省略 password 时，密文里连 password 键都不存在（不是空串/未定义字面量）', () => {
    const deps = memDeps()
    createCredentialStore(deps).save({ origin: 'o', username: 'u', accessCode: 'c' })
    const parsed = JSON.parse(deps.decrypt(deps.files.get('creds.json')!)) as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(parsed, 'password')).toBe(false)
  })

  it('空串等同未提供，不会写出空密码', () => {
    const deps = memDeps()
    createCredentialStore(deps).save({ origin: 'o', username: 'u', password: '' })
    const parsed = JSON.parse(deps.decrypt(deps.files.get('creds.json')!)) as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(parsed, 'password')).toBe(false)
  })

  it.each([
    ['缺 username', '{"origin":"o"}'],
    ['缺 origin', '{"username":"u"}'],
    ['字段类型不对', '{"origin":1,"username":"u"}'],
    // 可选字段存在时必须是 string。否则 password: 123 这种 blob 会穿过守卫，
    // 被当成 StoredCredentials 返回，而声明类型是 string。
    ['password 类型不对', '{"origin":"o","username":"u","password":123}'],
    ['accessCode 类型不对', '{"origin":"o","username":"u","accessCode":{"nested":1}}'],
    ['JSON null', 'null'],
    ['JSON 字符串', '"just-a-string"'],
    ['JSON 数组', '[1,2,3]'],
    ['无关对象', '{"foo":1}'],
  ])('文件是合法 JSON 但形状不对（%s）时 load() 返回 null', (_name, payload) => {
    const deps = memDeps()
    deps.files.set('creds.json', deps.encrypt(payload))
    expect(createCredentialStore(deps).load()).toBeNull()
  })

  it('读写删都用注入的 filePath，不是硬编码的路径', () => {
    const deps = memDeps()
    deps.filePath = 'data/creds-2.bin'
    const store = createCredentialStore(deps)
    store.save({ origin: 'o', username: 'u' })
    expect([...deps.files.keys()]).toEqual(['data/creds-2.bin'])
    expect(store.load()).toEqual({ origin: 'o', username: 'u' })
    store.clear()
    expect([...deps.files.keys()]).toEqual([])
  })

  it('decrypt 抛错（密钥失效等）时 load() 返回 null 而不是崩主进程', () => {
    const deps = memDeps()
    deps.files.set('creds.json', Buffer.from('whatever', 'utf8'))
    deps.decrypt = () => { throw new Error('DPAPI unavailable') }
    expect(createCredentialStore(deps).load()).toBeNull()
  })

  // read 本身抛错也要被吞掉。生产实现是
  // `existsSync(p) ? readFileSync(p) : null`：
  // EACCES（文件被占用/权限不足）、EISDIR（credentials.bin 被替换成目录，
  // 此时 existsSync 仍为 true）都会在 readFileSync 上抛。
  // 契约是「坏文件不能让主进程崩」，所以 try 必须覆盖读取，而不只是解析。
  it('read 抛错（EACCES/EISDIR 等）时 load() 返回 null 而不是崩主进程', () => {
    const deps = memDeps()
    deps.read = () => { throw new Error('EACCES: permission denied') }
    expect(createCredentialStore(deps).load()).toBeNull()
  })
})
