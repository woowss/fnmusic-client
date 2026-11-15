import type { Track } from '@shared/types'

export const PLAYER_VOLUME_KEY_PREFIX = 'fnmusic.player.volume.v1:'
const QUEUE_KEY_PREFIX = 'fnmusic.player.queue.v1:'
const MAX_SAVED_TRACKS = 5000

export interface SavedQueue {
  tracks: Track[]
  currentIndex: number
  shuffle: boolean
  repeatMode: 'off' | 'all' | 'one'
}

interface QueueStateLike {
  queue: Track[]
  currentIndex: number
  shuffle: boolean
  repeatMode: 'off' | 'all' | 'one'
}

function localStorageOrNull(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function shortText(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.slice(0, 1000) : fallback
}

function savedTrack(track: Track): Record<string, unknown> {
  return {
    guid: shortText(track.guid),
    title: shortText(track.title, '未知曲目'),
    coverId: typeof track.coverId === 'string' ? shortText(track.coverId) : null,
    duration: Number.isFinite(track.duration) ? Math.max(0, track.duration) : 0,
    albumName: track.album ? shortText(track.album.name) : null,
    artists: Array.isArray(track.artists)
      ? track.artists.slice(0, 20).map((artist) => ({ guid: shortText(artist.guid), name: shortText(artist.name) }))
      : [],
  }
}

function restoreTrack(raw: unknown): Track | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.guid !== 'string' || value.guid.length === 0) return null
  const artists = Array.isArray(value.artists)
    ? value.artists.slice(0, 20).flatMap((entry) => {
      if (typeof entry !== 'object' || entry === null) return []
      const artist = entry as Record<string, unknown>
      if (typeof artist.name !== 'string') return []
      return [{
        guid: shortText(artist.guid), name: shortText(artist.name), coverId: null,
        createdAt: 0, updatedAt: 0,
      }]
    })
    : []
  const duration = typeof value.duration === 'number' && Number.isFinite(value.duration)
    ? Math.max(0, value.duration)
    : 0
  const albumName = typeof value.albumName === 'string' ? shortText(value.albumName) : null
  const coverId = typeof value.coverId === 'string' ? shortText(value.coverId) : null

  return {
    guid: value.guid,
    title: shortText(value.title, '未知曲目'),
    coverId,
    year: null,
    discNo: null,
    trackNo: null,
    isrc: null,
    duration,
    isCue: false,
    createdAt: 0,
    updatedAt: 0,
    album: albumName === null ? null : {
      guid: '', name: albumName, coverId: null, releaseDate: null, barcode: null,
      createdAt: 0, updatedAt: 0,
    },
    artists,
    genres: [],
    audioSpec: {
      bitDepth: 0, sampleRate: 0, channel: 0, bitrate: 0, codec: '', container: '',
      duration, format: '', path: '', size: 0,
    },
    isFavorite: false,
  }
}

function volumeStorageKey(sessionId: string): string {
  return `${PLAYER_VOLUME_KEY_PREFIX}${encodeURIComponent(sessionId)}`
}

export function readVolume(sessionId: string | null): number {
  if (!sessionId) return 1
  const storage = localStorageOrNull()
  if (!storage) return 1
  try {
    const stored = storage.getItem(volumeStorageKey(sessionId))
    if (stored === null || stored.trim() === '') return 1
    const volume = Number(stored)
    return Number.isFinite(volume) && volume >= 0 && volume <= 1 ? volume : 1
  } catch {
    return 1
  }
}

export function writeVolume(sessionId: string, volume: number): void {
  const storage = localStorageOrNull()
  if (!storage) return
  try { storage.setItem(volumeStorageKey(sessionId), String(volume)) } catch { /* unavailable or full */ }
}

function queueStorageKey(sessionId: string): string {
  return `${QUEUE_KEY_PREFIX}${encodeURIComponent(sessionId)}`
}

export function readQueue(sessionId: string): SavedQueue | null {
  const storage = localStorageOrNull()
  if (!storage) return null
  try {
    const raw = storage.getItem(queueStorageKey(sessionId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (parsed.version !== 1 || !Array.isArray(parsed.tracks)) return null
    const tracks = parsed.tracks.slice(0, MAX_SAVED_TRACKS).flatMap((entry) => {
      const track = restoreTrack(entry)
      return track ? [track] : []
    })
    const rawIndex = parsed.currentIndex
    const currentIndex = typeof rawIndex === 'number' && Number.isInteger(rawIndex)
      && rawIndex >= 0 && rawIndex < tracks.length ? rawIndex : -1
    const repeatMode = parsed.repeatMode === 'all' || parsed.repeatMode === 'one' ? parsed.repeatMode : 'off'
    return {
      tracks,
      currentIndex,
      shuffle: parsed.shuffle === true,
      repeatMode,
    }
  } catch {
    return null
  }
}

export function writeQueue(sessionId: string, state: QueueStateLike): void {
  const storage = localStorageOrNull()
  if (!storage) return
  try {
    const tracks = state.queue.slice(0, MAX_SAVED_TRACKS).map(savedTrack)
    const currentIndex = state.currentIndex >= 0 && state.currentIndex < tracks.length ? state.currentIndex : -1
    storage.setItem(queueStorageKey(sessionId), JSON.stringify({
      version: 1,
      tracks,
      currentIndex,
      shuffle: state.shuffle,
      repeatMode: state.repeatMode,
    }))
  } catch { /* unavailable, invalid storage, or quota exceeded */ }
}
