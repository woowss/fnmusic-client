import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Playlist, Track } from '@shared/types'
import { useNavStore } from './navStore'
import { usePlayerStore } from './playerStore'
import { usePlaylistStore } from './playlistStore'

const fakeEngine = vi.hoisted(() => ({
  setVolume: vi.fn(), load: vi.fn(), play: vi.fn(async () => undefined),
  pause: vi.fn(), stop: vi.fn(), seek: vi.fn(),
}))

vi.mock('../audio/engine', () => ({
  AudioEngine: vi.fn(() => fakeEngine),
}))

const firstPlaylist: Playlist = { guid: 'playlist-a', name: '歌单 A', coverId: null, trackCount: 3 }
const secondPlaylist: Playlist = { guid: 'playlist-b', name: '歌单 B', coverId: null, trackCount: 1 }

function track(index: number): Track {
  return {
    guid: `track-${index}`, title: `曲目 ${index}`, coverId: null, year: null,
    discNo: null, trackNo: index, isrc: null, duration: 1000, isCue: false,
    createdAt: 1, updatedAt: 1, album: null, artists: [], genres: [],
    audioSpec: { bitDepth: 0, sampleRate: 0, channel: 0, bitrate: 0, codec: '', container: '', duration: 1000, format: '', path: '', size: 0 },
    isFavorite: false,
  }
}

function okPage(list: Track[], total: number) {
  return { ok: true as const, value: { list, total } }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20 && !predicate(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  expect(predicate()).toBe(true)
}

function setupBridge(playlistTracks: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('window', {
    fnmusic: {
      library: {
        playlistTracks,
        playlistDetail: vi.fn(async (guid: string) => ({
          ok: true, value: guid === firstPlaylist.guid ? firstPlaylist : secondPlaylist,
        })),
        playlists: vi.fn(async () => okPage([], 0)),
      },
      player: { streamUrl: vi.fn(async () => ({ ok: true, value: 'http://mock/audio' })) },
    },
  })
}

function prepareTarget(target = firstPlaylist) {
  usePlaylistStore.getState().resetSession()
  useNavStore.getState().openPlaylist(target)
  usePlaylistStore.setState({ activePlaylist: target })
}

afterEach(() => {
  usePlaylistStore.getState().resetSession()
  useNavStore.getState().closePlaylist()
  usePlayerStore.getState().setSessionIdentity(null)
  usePlayerStore.getState().reset()
  fakeEngine.load.mockClear()
  fakeEngine.play.mockClear()
  vi.unstubAllGlobals()
})

describe('歌单播放全部', () => {
  it('第一页到达即开始播放，后续页在后台追加到原队列', async () => {
    const nextPage = deferred<ReturnType<typeof okPage>>()
    const playlistTracks = vi.fn((_guid: string, page: number) => page === 1
      ? Promise.resolve(okPage([track(1), track(2)], 3))
      : nextPage.promise)
    setupBridge(playlistTracks)
    prepareTarget()

    const operation = usePlaylistStore.getState().playAll()
    await waitFor(() => playlistTracks.mock.calls.some(([, page]) => page === 2))

    expect(usePlayerStore.getState().queue.map((item) => item.guid)).toEqual(['track-1', 'track-2'])
    expect(usePlayerStore.getState().current?.guid).toBe('track-1')
    expect(usePlaylistStore.getState()).toMatchObject({ playAllLoading: true, playAllLoaded: 2 })

    nextPage.resolve(okPage([track(3)], 3))
    await operation
    expect(usePlayerStore.getState().queue.map((item) => item.guid)).toEqual(['track-1', 'track-2', 'track-3'])
    expect(usePlaylistStore.getState()).toMatchObject({ playAllLoading: false, playAllLoaded: 3, playAllError: null })
  })

  it('第一页等待期间用户换曲，迟到的歌单响应不替换新队列', async () => {
    const firstPage = deferred<ReturnType<typeof okPage>>()
    const playlistTracks = vi.fn(() => firstPage.promise)
    setupBridge(playlistTracks)
    prepareTarget()

    const operation = usePlaylistStore.getState().playAll()
    await waitFor(() => playlistTracks.mock.calls.length === 1)

    await usePlayerStore.getState().playQueue([track(99)], 0)
    firstPage.resolve(okPage([track(1), track(2)], 2))
    await operation

    expect(usePlayerStore.getState().queue.map((item) => item.guid)).toEqual(['track-99'])
    expect(usePlayerStore.getState().current?.guid).toBe('track-99')
  })

  it('取消后台分页后，迟到响应不会再追加队列', async () => {
    const nextPage = deferred<ReturnType<typeof okPage>>()
    const playlistTracks = vi.fn((_guid: string, page: number) => page === 1
      ? Promise.resolve(okPage([track(1), track(2)], 3))
      : nextPage.promise)
    setupBridge(playlistTracks)
    prepareTarget()

    const operation = usePlaylistStore.getState().playAll()
    await waitFor(() => playlistTracks.mock.calls.some(([, page]) => page === 2))
    usePlaylistStore.getState().cancelPlayAll()
    nextPage.resolve(okPage([track(3)], 3))
    await operation

    expect(usePlayerStore.getState().queue.map((item) => item.guid)).toEqual(['track-1', 'track-2'])
    expect(usePlaylistStore.getState().playAllLoading).toBe(false)
  })

  it('切到另一个歌单后，旧歌单分页响应不能追加进队列', async () => {
    const nextPage = deferred<ReturnType<typeof okPage>>()
    const playlistTracks = vi.fn((guid: string, page: number) => {
      if (page === 2) return nextPage.promise
      return Promise.resolve(guid === firstPlaylist.guid
        ? okPage([track(1), track(2)], 3)
        : okPage([track(20)], 1))
    })
    setupBridge(playlistTracks)
    prepareTarget()

    const operation = usePlaylistStore.getState().playAll()
    await waitFor(() => playlistTracks.mock.calls.some(([, page]) => page === 2))

    useNavStore.getState().openPlaylist(secondPlaylist)
    await usePlaylistStore.getState().selectPlaylist(secondPlaylist)
    nextPage.resolve(okPage([track(3)], 3))
    await operation

    expect(usePlaylistStore.getState().activePlaylist?.guid).toBe(secondPlaylist.guid)
    expect(usePlayerStore.getState().queue.map((item) => item.guid)).toEqual(['track-1', 'track-2'])
  })
})
