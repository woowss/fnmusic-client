import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Track } from '@shared/types'
import { readQueue, readVolume, writeQueue, writeVolume, PLAYER_VOLUME_KEY_PREFIX } from './playerPersistence'
import { usePlayerStore } from './playerStore'

class MemoryStorage implements Storage {
  private values = new Map<string, string>()
  get length(): number { return this.values.size }
  clear(): void { this.values.clear() }
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null }
  removeItem(key: string): void { this.values.delete(key) }
  setItem(key: string, value: string): void { this.values.set(key, String(value)) }
}

const track: Track = {
  guid: 'online:track:nm:raw-guid', title: '测试曲目', coverId: 'cover-1', year: null,
  discNo: null, trackNo: 1, isrc: null, duration: 120_000, isCue: false,
  createdAt: 1, updatedAt: 2,
  album: { guid: 'album-1', name: '测试专辑', coverId: null, releaseDate: null, barcode: null, createdAt: 1, updatedAt: 2 },
  artists: [{ guid: 'artist-1', name: '测试艺人', coverId: null, createdAt: 1, updatedAt: 2 }],
  genres: [],
  audioSpec: {
    bitDepth: 24, sampleRate: 96_000, channel: 2, bitrate: 3_000_000, codec: 'flac',
    container: 'flac', duration: 120_000, format: 'flac', path: 'D:\\private\\secret.flac', size: 45_000_000,
  },
  isFavorite: true,
}

let storage: MemoryStorage

afterEach(() => {
  usePlayerStore.getState().setSessionIdentity(null)
  vi.unstubAllGlobals()
})

describe('播放状态本地持久化', () => {
  it('音量按登录会话分别保存，缺失或无效值使用安全默认值', () => {
    storage = new MemoryStorage()
    vi.stubGlobal('localStorage', storage)

    expect(readVolume(null)).toBe(1)
    writeVolume('nas-a:user-a', 0.35)
    writeVolume('nas-b:user-a', 0.8)
    expect(readVolume('nas-a:user-a')).toBe(0.35)
    expect(readVolume('nas-b:user-a')).toBe(0.8)
    expect(readVolume('nas-c:user-a')).toBe(1)

    storage.setItem(`${PLAYER_VOLUME_KEY_PREFIX}broken`, '2')
    expect(readVolume('broken')).toBe(1)
  })

  it('队列按会话隔离，只保存可安全恢复的曲目信息，不保存本地路径或凭据', () => {
    storage = new MemoryStorage()
    vi.stubGlobal('localStorage', storage)
    const state = { queue: [track], currentIndex: 0, shuffle: true, repeatMode: 'all' as const }

    writeQueue('account-a', state)
    const saved = storage.getItem('fnmusic.player.queue.v1:account-a')
    expect(saved).not.toBeNull()
    expect(saved).not.toContain('D:\\private\\secret.flac')
    expect(saved).not.toContain('audioSpec')
    expect(saved).not.toMatch(/token|cookie|https?:\/\//i)

    const restored = readQueue('account-a')
    expect(restored?.tracks[0]?.guid).toBe(track.guid)
    expect(restored?.tracks[0]?.audioSpec.path).toBe('')
    expect(restored?.currentIndex).toBe(0)
    expect(restored?.shuffle).toBe(true)
    expect(restored?.repeatMode).toBe('all')
    expect(readQueue('account-b')).toBeNull()
  })

  it('恢复队列只恢复曲目和模式，不自动开始播放，并按会话恢复音量', () => {
    storage = new MemoryStorage()
    vi.stubGlobal('localStorage', storage)
    writeQueue('account-a', { queue: [track], currentIndex: 0, shuffle: false, repeatMode: 'off' })
    writeQueue('account-b', { queue: [], currentIndex: -1, shuffle: true, repeatMode: 'one' })
    writeVolume('account-a', 0.2)
    writeVolume('account-b', 0.7)

    usePlayerStore.getState().setSessionIdentity('account-a')
    expect(usePlayerStore.getState().current?.guid).toBe(track.guid)
    expect(usePlayerStore.getState().queue).toHaveLength(1)
    expect(usePlayerStore.getState().volume).toBe(0.2)
    expect(usePlayerStore.getState().playing).toBe(false)
    expect(usePlayerStore.getState().restoredNeedsPlay).toBe(true)

    usePlayerStore.getState().setSessionIdentity(null)
    usePlayerStore.getState().setSessionIdentity('account-b')
    expect(usePlayerStore.getState().queue).toHaveLength(0)
    expect(usePlayerStore.getState().volume).toBe(0.7)
    expect(usePlayerStore.getState().playing).toBe(false)
  })
})
