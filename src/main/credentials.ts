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
  return typeof o.origin === 'string' && typeof o.username === 'string'
}

/**
 * 依赖注入式凭据存储，便于在无 Electron 的测试环境中验证。
 * 真实实现见 src/main/credentials.electron.ts。
 *
 * 安全约定：加密不可用时【抛错】而不是降级写明文。
 */
export function createCredentialStore(deps: CredentialStoreDeps): CredentialStore {
  return {
    load(): StoredCredentials | null {
      const buf = deps.read(deps.filePath)
      if (!buf) return null
      try {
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
