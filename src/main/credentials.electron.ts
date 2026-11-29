import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  createCredentialStore,
  type CredentialStore,
} from './credentials'
import { writeFileAtomically } from './atomicWrite'

/** 生产环境的凭据存储：用 safeStorage（Windows 走 DPAPI）加密 */
export function createElectronCredentialStore(): CredentialStore {
  const filePath = join(app.getPath('userData'), 'credentials.bin')
  return createCredentialStore({
    filePath,
    read: (p) => {
      try {
        return existsSync(p) ? readFileSync(p) : null
      } catch {
        // 文件被占用 / 被替换成目录 / 权限不足：当作「没有凭据」，
        // 绝不能让读取异常掀翻主进程。
        return null
      }
    },
    write: (p, b) => {
      // 临时密文与正式文件同目录，rename 在同一卷内原子替换；旧凭据在新文件
      // 完整写好以前保持原样。0o600：凭据密文不该是 world-readable。
      writeFileAtomically(p, b, 0o600)
    },
    remove: (p) => {
      try {
        if (existsSync(p)) rmSync(p)
      } catch {
        // 删不掉不是致命问题：下次 load 可能仍读到旧凭据，
        // 但那比让退出流程崩掉好；且凭据本身是加密的。
      }
    },
    encrypt: (s) => safeStorage.encryptString(s),
    decrypt: (b) => safeStorage.decryptString(b),
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  })
}
