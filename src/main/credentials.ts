export interface StoredCredentials {
  origin: string
  username: string
  password?: string
  accessCode?: string
}

export interface CredentialStoreDeps {
  filePath: string
  read(path: string): Buffer | null
  write(path: string, data: Buffer): void
  remove(path: string): void
  encrypt(plain: string): Buffer
  decrypt(data: Buffer): string
  isEncryptionAvailable(): boolean
}

export interface CredentialStore {
  load(): StoredCredentials | null
  save(c: StoredCredentials): void
  clear(): void
}

function isStoredCredentials(v: unknown): v is StoredCredentials {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  if (typeof o.origin !== 'string' || typeof o.username !== 'string') return false
  // 可选字段【存在时】必须是字符串。
  // 否则 password 为数字/对象的 blob 会通过守卫，被当成 StoredCredentials 返回，
  // 而它的声明类型是 string —— 守卫存在就是为了防这个，不能在类型边界上撒谎。
  if (o.password !== undefined && typeof o.password !== 'string') return false
  if (o.accessCode !== undefined && typeof o.accessCode !== 'string') return false
  return true
}

/**
 * 依赖注入式凭据存储，便于在无 Electron 的测试环境中验证。
 * 真实实现见 src/main/credentials.electron.ts。
 *
 * 安全约定：加密不可用时【抛错】而不是降级写明文。
 *
 * 一个反直觉但真实存在的性质，写在这里免得日后被当成 bug 查：
 * **在全新的 profile 上「写成功但事后解不开」是可能的。**
 * Windows 上 safeStorage 是 DPAPI 包装的 OSCrypt 密钥，而那把密钥存在 profile 的
 * `Local State` 里、由 Chromium 在正常退出时落盘。于是「全新 profile 的第一次运行
 * 里写了凭据、然后进程被硬杀（任务管理器 / 崩溃 / 断电）」之后，`Local State`
 * 里根本没有那把密钥，刚写下的密文从此永久解不开。
 *
 * 结论不是「要修 save」，而是「load 必须能承受它」：load() 把这种情况和
 * 「没有凭据」一视同仁地返回 null（用户重新登录一次就好，失败方向是安全的）。
 * 独立探针复现过：优雅退出 → 可解密；同一 profile 硬杀 → 同一个 146 字节的
 * 文件 decryptString 直接报错。
 */
export function createCredentialStore(deps: CredentialStoreDeps): CredentialStore {
  return {
    load(): StoredCredentials | null {
      try {
        // deps.read 必须【在 try 内】。生产实现用 readFileSync：
        // 文件被占用（EACCES）、被替换成目录（EISDIR，existsSync 仍为 true）
        // 等都会抛。本方法的契约是「坏文件不能让主进程崩」，
        // 那个 try 必须覆盖读取本身，而不只是解析。
        const buf = deps.read(deps.filePath)
        if (!buf) return null
        const parsed: unknown = JSON.parse(deps.decrypt(buf))
        return isStoredCredentials(parsed) ? parsed : null
      } catch {
        return null
      }
    },

    save(c: StoredCredentials): void {
      if (!deps.isEncryptionAvailable()) {
        throw new Error('系统加密不可用，拒绝以明文保存凭据')
      }
      const clean: StoredCredentials = { origin: c.origin, username: c.username }
      if (c.password) clean.password = c.password
      if (c.accessCode) clean.accessCode = c.accessCode
      deps.write(deps.filePath, deps.encrypt(JSON.stringify(clean)))
    },

    clear(): void {
      deps.remove(deps.filePath)
    },
  }
}
