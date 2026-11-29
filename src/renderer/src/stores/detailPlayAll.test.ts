import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DetailKind, DetailTarget, Track } from '@shared/types'
import { useDetailPlayAllStore } from './detailPlayAllStore'
import { useDetailStore } from './detailStore'
import { useNavStore } from './navStore'
import { usePlayerStore } from './playerStore'

const fakeEngine = vi.hoisted(() => ({
  setVolume: vi.fn(), load: vi.fn(), play: vi.fn(async () => undefined),
  pause: vi.fn(), stop: vi.fn(), seek: vi.fn(),
}))

vi.mock('../audio/engine', () => ({ AudioEngine: vi.fn(() => fakeEngine) }))

type TrackPage = { ok: true; value: { list: Track[]; total: number } }

function track(index: number): Track {
  return {
    guid: `track-${index}`, title: `曲目 ${index}`, coverId: null, year: null,
    discNo: null, trackNo: index, isrc: null, duration: 1000, isCue: false,
    createdAt: 1, updatedAt: 1, album: null, artists: [], genres: [],
    audioSpec: { bitDepth: 0, sampleRate: 0, channel: 0, bitrate: 0, codec: '', container: '', duration: 1000, format: '', path: '', size: 0 },
    isFavorite: false,
  }
}

function okPage(list: Track[], total: number): TrackPage {
  return { ok: true, value: { list, total } }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 30 && !predicate(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  expect(predicate()).toBe(true)
}

function target(kind: DetailKind, guid = `${kind}-a`): DetailTarget {
  return { kind, guid, name: `${kind} A`, coverId: null }
}

function setup(kind: DetailKind, fetchPage: (guid: string, page: number, size: number) => Promise<unknown>) {
  useNavStore.getState().openDetail(target(kind))
  useDetailStore.setState({ items: Array.from({ length: 100 }, (_, i) => track(i + 1)), total: 205, loading: false, error: null, lastPage: 1 })
  usePlayerStore.setState({ sessionId: 'session-a' })
  vi.stubGlobal('window', {
    fnmusic: {
      library: {
        albumTracks: fetchPage,
        artistTracks: fetchPage,
      },
      player: { streamUrl: vi.fn(async () => ({ ok: true, value: 'http://mock/audio' })) },
    },
  })
}

afterEach(() => {
  useDetailPlayAllStore.getState().resetSession()
  useDetailStore.getState().reset()
  useNavStore.getState().closeDetail()
  usePlayerStore.getState().setSessionIdentity(null)
  usePlayerStore.getState().reset()
  fakeEngine.load.mockClear()
  fakeEngine.play.mockClear()
  vi.unstubAllGlobals()
})

describe('专辑与歌手完整播放', () => {
  it.each(['album', 'artist'] as const)('%s 播放全部先起播首批，再按页追加 205 首且不打断当前曲目', async (kind) => {
    const secondPage = deferred<TrackPage>()
    const thirdPage = deferred<TrackPage>()
    const fetchPage = vi.fn((_guid: string, page: number) => page === 2 ? secondPage.promise : thirdPage.promise)
    setup(kind, fetchPage)

    const operation = useDetailPlayAllStore.getState().playAll()
    await waitFor(() => fetchPage.mock.calls.some(([, page]) => page === 2))
    expect(usePlayerStore.getState().queue).toHaveLength(100)
    expect(usePlayerStore.getState().current?.guid).toBe('track-1')

    secondPage.resolve(okPage(Array.from({ length: 100 }, (_, i) => track(i + 101)), 205))
    await waitFor(() => fetchPage.mock.calls.some(([, page]) => page === 3))
    expect(usePlayerStore.getState().queue).toHaveLength(200)
    expect(usePlayerStore.getState().current?.guid).toBe('track-1')

    thirdPage.resolve(okPage(Array.from({ length: 5 }, (_, i) => track(i + 201)), 205))
    await operation

    expect(fetchPage.mock.calls.map(([, page]) => page)).toEqual([2, 3])
    expect(usePlayerStore.getState().queue.map((item) => item.guid)).toEqual(Array.from({ length: 205 }, (_, i) => `track-${i + 1}`))
    expect(useDetailPlayAllStore.getState()).toMatchObject({ playAllLoading: false, playAllLoaded: 205, playAllError: null })
  })

  it('后页失败时保留部分队列并显示错误，重试只补失败页', async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: { message: '模拟分页失败' } })
      .mockResolvedValueOnce(okPage(Array.from({ length: 100 }, (_, i) => track(i + 101)), 205))
      .mockResolvedValueOnce(okPage(Array.from({ length: 5 }, (_, i) => track(i + 201)), 205))
    setup('album', fetchPage)

    await useDetailPlayAllStore.getState().playAll()
    expect(usePlayerStore.getState().queue).toHaveLength(100)
    expect(useDetailPlayAllStore.getState()).toMatchObject({ playAllLoading: false, playAllError: '第 2 页加载失败：模拟分页失败', playAllLoaded: 100 })

    await useDetailPlayAllStore.getState().playAll()
    expect(fetchPage.mock.calls.map(([, page]) => page)).toEqual([2, 2, 3])
    expect(usePlayerStore.getState().queue).toHaveLength(205)
    expect(useDetailPlayAllStore.getState().playAllError).toBeNull()
  })

  it('后页 IPC rejection 保留部分队列并重试同一页', async () => {
    const fetchPage = vi.fn()
      .mockRejectedValueOnce(new Error('temporary IPC rejection'))
      .mockResolvedValueOnce(okPage(Array.from({ length: 100 }, (_, i) => track(i + 101)), 205))
      .mockResolvedValueOnce(okPage(Array.from({ length: 5 }, (_, i) => track(i + 201)), 205))
    setup('album', fetchPage)

    await useDetailPlayAllStore.getState().playAll()
    expect(usePlayerStore.getState().queue).toHaveLength(100)
    expect(useDetailPlayAllStore.getState()).toMatchObject({
      playAllLoading: false,
      playAllLoaded: 100,
      playAllError: 'temporary IPC rejection',
    })

    await useDetailPlayAllStore.getState().playAll()
    expect(fetchPage.mock.calls.map(([, page]) => page)).toEqual([2, 2, 3])
    expect(usePlayerStore.getState().queue).toHaveLength(205)
    expect(useDetailPlayAllStore.getState().playAllError).toBeNull()
  })

  it('格式错误的分页响应保留部分队列并重试同一页', async () => {
    const malformed = { ok: true, value: { list: [track(101)], total: '205' } }
    const fetchPage = vi.fn()
      .mockResolvedValueOnce(malformed)
      .mockResolvedValueOnce(okPage(Array.from({ length: 100 }, (_, i) => track(i + 101)), 205))
      .mockResolvedValueOnce(okPage(Array.from({ length: 5 }, (_, i) => track(i + 201)), 205))
    setup('artist', fetchPage)

    await useDetailPlayAllStore.getState().playAll()
    expect(usePlayerStore.getState().queue).toHaveLength(100)
    expect(useDetailPlayAllStore.getState()).toMatchObject({
      playAllLoaded: 100,
      playAllError: '第 2 页加载失败：详情曲目分页响应格式无效',
    })

    await useDetailPlayAllStore.getState().playAll()
    expect(fetchPage.mock.calls.map(([, page]) => page)).toEqual([2, 2, 3])
    expect(usePlayerStore.getState().queue).toHaveLength(205)
    expect(useDetailPlayAllStore.getState().playAllError).toBeNull()
  })

  it('空后页显示错误且只在重试成功后推进队列', async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce(okPage([], 205))
      .mockResolvedValueOnce(okPage(Array.from({ length: 100 }, (_, i) => track(i + 101)), 205))
      .mockResolvedValueOnce(okPage(Array.from({ length: 5 }, (_, i) => track(i + 201)), 205))
    setup('artist', fetchPage)

    await useDetailPlayAllStore.getState().playAll()
    expect(useDetailPlayAllStore.getState().playAllError).toContain('第 2 页没有新曲目')
    expect(usePlayerStore.getState().queue).toHaveLength(100)

    await useDetailPlayAllStore.getState().playAll()
    expect(fetchPage.mock.calls.map(([, page]) => page)).toEqual([2, 2, 3])
    expect(usePlayerStore.getState().queue).toHaveLength(205)
  })

  it.each(['cancel', 'target change', 'session reset', 'user queue change'] as const)('后台页 pending 时%s会使迟到响应失效', async (action) => {
    const secondPage = deferred<TrackPage>()
    const fetchPage = vi.fn(() => secondPage.promise)
    setup('album', fetchPage)
    const operation = useDetailPlayAllStore.getState().playAll()
    await waitFor(() => fetchPage.mock.calls.length === 1)

    if (action === 'cancel') useDetailPlayAllStore.getState().cancelPlayAll()
    if (action === 'target change') useNavStore.getState().openDetail(target('artist', 'artist-b'))
    if (action === 'session reset') useDetailPlayAllStore.getState().resetSession()
    if (action === 'user queue change') await usePlayerStore.getState().playQueue([track(900)], 0)

    secondPage.resolve(okPage(Array.from({ length: 100 }, (_, i) => track(i + 101)), 205))
    await operation

    expect(usePlayerStore.getState().queue.map((item) => item.guid)).toEqual(
      action === 'user queue change' ? ['track-900'] : Array.from({ length: 100 }, (_, i) => `track-${i + 1}`),
    )
  })
})
