import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

export interface AtomicWriteOps {
  mkdir(path: string): void
  open(path: string, flags: string, mode: number): number
  write(fd: number, data: Buffer): void
  close(fd: number): void
  rename(from: string, to: string): void
  remove(path: string): void
  nonce(): string
}

const fsOps: AtomicWriteOps = {
  mkdir: (path) => { mkdirSync(path, { recursive: true }) },
  open: (path, flags, mode) => openSync(path, flags, mode),
  write: (fd, data) => { writeFileSync(fd, data) },
  close: (fd) => { closeSync(fd) },
  rename: (from, to) => { renameSync(from, to) },
  remove: (path) => { rmSync(path, { force: true }) },
  nonce: randomUUID,
}

/** Write beside the official file, then replace it with a same-volume rename. */
export function writeFileAtomically(
  filePath: string,
  data: Buffer,
  mode = 0o600,
  ops: AtomicWriteOps = fsOps,
): void {
  const directory = dirname(filePath)
  ops.mkdir(directory)
  const tempPath = join(directory, `.${basename(filePath)}.${ops.nonce()}.tmp`)
  let created = false
  try {
    const fd = ops.open(tempPath, 'wx', mode)
    created = true
    try {
      ops.write(fd, data)
    } finally {
      ops.close(fd)
    }
    ops.rename(tempPath, filePath)
    created = false
  } catch (error) {
    if (created) {
      try { ops.remove(tempPath) } catch { /* best-effort temporary-file cleanup */ }
    }
    throw error
  }
}
