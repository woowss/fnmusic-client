import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  createCredentialStore,
  type CredentialStore,
} from './credentials'

/** 生产环境的凭据存储：用 safeStorage（Windows 走 DPAPI）加密 */
export function createElectronCredentialStore(): CredentialStore {
  const filePath = join(app.getPath('userData'), 'credentials.bin')
  return createCredentialStore({
    filePath,
    read: (p) => (existsSync(p) ? readFileSync(p) : null),
    write: (p, b) => {
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, b)
    },
    remove: (p) => {
      if (existsSync(p)) rmSync(p)
    },
    encrypt: (s) => safeStorage.encryptString(s),
    decrypt: (b) => safeStorage.decryptString(b),
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  })
}
