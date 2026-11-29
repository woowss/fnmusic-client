import { afterEach, describe, expect, it } from 'vitest'
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomically, type AtomicWriteOps } from '../src/main/atomicWrite'

let directory: string | null = null

afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = null
})

function tempDirectory(): string {
  directory = mkdtempSync(join(tmpdir(), 'fnmusic-credentials-'))
  return directory
}

function ops(overrides: Partial<AtomicWriteOps> = {}): AtomicWriteOps {
  return {
    mkdir: (path) => { /* already created by mkdtempSync */ void path },
    open: (path, flags, mode) => openSync(path, flags, mode),
    write: (fd, data) => { writeFileSync(fd, data) },
    close: (fd) => { closeSync(fd) },
    rename: (from, to) => { renameSync(from, to) },
    remove: (path) => { rmSync(path, { force: true }) },
    nonce: () => 'probe',
    ...overrides,
  }
}

describe('credential atomic file replacement', () => {
  it('replaces the official file only after the ciphertext is fully written', () => {
    const file = join(tempDirectory(), 'credentials.bin')
    writeFileSync(file, Buffer.from('old-ciphertext'))

    writeFileAtomically(file, Buffer.from('new-ciphertext'), 0o600, ops())

    expect(readFileSync(file).toString()).toBe('new-ciphertext')
    expect(readdirSync(directory!)).toEqual(['credentials.bin'])
  })

  it('a rename failure preserves the old official file and removes the temporary file', () => {
    const file = join(tempDirectory(), 'credentials.bin')
    writeFileSync(file, Buffer.from('old-ciphertext'))

    expect(() => writeFileAtomically(file, Buffer.from('new-ciphertext'), 0o600, ops({
      rename: () => { throw new Error('simulated rename failure') },
    }))).toThrow('simulated rename failure')

    expect(readFileSync(file).toString()).toBe('old-ciphertext')
    expect(readdirSync(directory!)).toEqual(['credentials.bin'])
  })

  it('a temporary write failure preserves the old official file and removes the partial file', () => {
    const file = join(tempDirectory(), 'credentials.bin')
    writeFileSync(file, Buffer.from('old-ciphertext'))

    expect(() => writeFileAtomically(file, Buffer.from('new-ciphertext'), 0o600, ops({
      write: (fd) => {
        writeFileSync(fd, Buffer.from('partial'))
        throw new Error('simulated write failure')
      },
    }))).toThrow('simulated write failure')

    expect(readFileSync(file).toString()).toBe('old-ciphertext')
    expect(readdirSync(directory!)).toEqual(['credentials.bin'])
  })
})
