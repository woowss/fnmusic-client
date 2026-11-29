import { create } from 'zustand'
import type { Paged, Playlist, Result, Track } from '@shared/types'
import { PAGE_SIZE } from './libraryStore'
import { createPagedList } from './pagedList'
import { useNavStore } from './navStore'
import { usePlayerStore } from './playerStore'

interface PlaylistState {
  playlists: Playlist[]
  playlistTotal: number
  playlistsLoading: boolean
  playlistsError: string | null
  playlistsLastPage: number
  loadPlaylists(): Promise<void>

  activePlaylist: Playlist | null
  playlistDetailLoading: boolean
  playlistDetailError: string | null
  selectPlaylist(target: Playlist): Promise<void>
  retryPlaylistDetail(): Promise<void>
  invalidateSelection(guid: string): void

  playAllLoading: boolean
  playAllError: string | null
  playAllLoaded: number
  playAll(): Promise<void>
  cancelPlayAll(): void
  resetSession(): void
}

const NO_PLAYLIST_TRACKS = '没有选中歌单'

function failed(message: string) {
  return { kind: 'unknown' as const, code: null, status: null, message }
}

function safeTotal(total: unknown): number {
  return typeof total === 'number' && Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0
}

function isPlaylistTrackPage(value: unknown): value is Paged<Track> {
  if (typeof value !== 'object' || value === null) return false
  const page = value as Record<string, unknown>
  return Array.isArray(page.list)
    && typeof page.total === 'number'
    && Number.isFinite(page.total)
    && page.total >= 0
}

/** 不修剪或格式化 guid：在线歌单的 `online:playlist:nm:<id>` 是 opaque ID。 */
function normalizePlaylist(raw: unknown, fallback?: Playlist): Playlist | null {
  if (typeof raw !== 'object' || raw === null) return fallback ?? null
  const value = raw as Record<string, unknown>
  const guid = typeof value.guid === 'string' ? value.guid : fallback?.guid
  if (typeof guid !== 'string' || guid.length === 0) return null

  const name = typeof value.name === 'string' ? value.name : fallback?.name ?? '未命名歌单'
  const coverId = typeof value.coverId === 'string' || value.coverId === null
    ? value.coverId
    : fallback?.coverId ?? null
  const trackCount = typeof value.trackCount === 'number' && Number.isFinite(value.trackCount)
    ? Math.max(0, Math.floor(value.trackCount))
    : fallback?.trackCount ?? 0
  const createdAt = typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)
    ? value.createdAt
    : fallback?.createdAt
  const updatedAt = typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)
    ? value.updatedAt
    : fallback?.updatedAt
  const isDaily = typeof value.isDaily === 'boolean' ? value.isDaily : fallback?.isDaily
  const source = typeof value.source === 'string' ? value.source : fallback?.source
  const provider = typeof value.provider === 'string' ? value.provider : fallback?.provider

  return {
    guid,
    name,
    coverId,
    trackCount,
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(isDaily === undefined ? {} : { isDaily }),
    ...(source === undefined ? {} : { source }),
    ...(provider === undefined ? {} : { provider }),
  }
}

let sessionGeneration = 0
let targetGeneration = 0
let playAllGeneration = 0
let playAllResume: {
  guid: string
  sessionGen: number
  targetGen: number
  queueRevision: number
  total: number
  tracks: Track[]
  nextPage: number
} | null = null

function isCurrentTarget(guid: string, targetGen: number, sessionGen: number): boolean {
  return sessionGeneration === sessionGen
    && targetGeneration === targetGen
    && usePlaylistStore.getState().activePlaylist?.guid === guid
    && useNavStore.getState().playlistTarget?.guid === guid
}

async function fetchPlaylistDetail(
  target: Playlist,
  targetGen: number,
  sessionGen: number,
): Promise<void> {
  usePlaylistStore.setState({ playlistDetailLoading: true, playlistDetailError: null })
  try {
    const result = await window.fnmusic.library.playlistDetail(target.guid)
    if (!isCurrentTarget(target.guid, targetGen, sessionGen)) return
    if (!result.ok) {
      usePlaylistStore.setState({ playlistDetailError: result.error.message })
      return
    }

    // 以用户实际选中的 guid 为准，防止响应对象改变 opaque ID。
    const detail = normalizePlaylist(result.value, target)
    if (!detail) {
      usePlaylistStore.setState({ playlistDetailError: '歌单详情格式无效' })
      return
    }
    usePlaylistStore.setState({ activePlaylist: { ...detail, guid: target.guid } })
  } catch (error) {
    if (!isCurrentTarget(target.guid, targetGen, sessionGen)) return
    usePlaylistStore.setState({
      playlistDetailError: error instanceof Error ? error.message : String(error),
    })
  } finally {
    if (isCurrentTarget(target.guid, targetGen, sessionGen)) {
      usePlaylistStore.setState({ playlistDetailLoading: false })
    }
  }
}

async function fetchPlaylistPage(guid: string, page: number, size: number) {
  if (useNavStore.getState().playlistTarget?.guid !== guid) {
    return { ok: false as const, error: failed(NO_PLAYLIST_TRACKS) }
  }
  const result: Result<Paged<Track>> = await window.fnmusic.library.playlistTracks(guid, page, size)
  if (!result.ok) return result
  if (!isPlaylistTrackPage(result.value)) {
    return {
      ok: false as const,
      error: failed('歌单曲目分页响应格式无效：list 必须是数组，total 必须是非负有限数'),
    }
  }
  return { ok: true as const, value: result.value }
}

export const usePlaylistStore = create<PlaylistState>((set, get) => ({
  playlists: [],
  playlistTotal: 0,
  playlistsLoading: false,
  playlistsError: null,
  playlistsLastPage: 0,

  async loadPlaylists() {
    if (get().playlistsLoading) return
    const sessionGen = sessionGeneration
    let page = get().playlistsLastPage + 1
    const seen = new Set(get().playlists.map((playlist) => playlist.guid))
    set({ playlistsLoading: true, playlistsError: null })

    try {
      while (true) {
        if (sessionGeneration !== sessionGen) return
        const result = await window.fnmusic.library.playlists(page, PAGE_SIZE)
        if (sessionGeneration !== sessionGen) return
        if (!result.ok) {
          set({ playlistsError: result.error.message })
          return
        }

        const response = result.value as Paged<Playlist>
        if (!response || !Array.isArray(response.list)) {
          set({ playlistsError: '歌单列表格式无效' })
          return
        }

        const additions: Playlist[] = []
        for (const raw of response.list) {
          const playlist = normalizePlaylist(raw)
          if (!playlist || seen.has(playlist.guid)) continue
          seen.add(playlist.guid)
          additions.push(playlist)
        }

        const playlists = [...get().playlists, ...additions]
        const playlistTotal = safeTotal(response.total)
        // 扩展可能会在每个分页响应里重复同一批推荐歌单。按 opaque guid 去重，
        // 同时以去重后的真实进度判断结束，避免重复项伪装成一整页新内容。
        set({
          playlists,
          playlistTotal,
          playlistsLastPage: page,
        })

        if (playlists.length >= playlistTotal || additions.length === 0) return
        page += 1
      }
    } catch (error) {
      if (sessionGeneration !== sessionGen) return
      set({ playlistsError: error instanceof Error ? error.message : String(error) })
    } finally {
      if (sessionGeneration === sessionGen) set({ playlistsLoading: false })
    }
  },

  activePlaylist: null,
  playlistDetailLoading: false,
  playlistDetailError: null,

  async selectPlaylist(rawTarget) {
    const target = normalizePlaylist(rawTarget)
    if (!target || useNavStore.getState().playlistTarget?.guid !== target.guid) return

    const sessionGen = sessionGeneration
    const targetGen = ++targetGeneration
    playAllGeneration += 1
    playAllResume = null
    playlistTrackPages.resetAll()
    set({
      activePlaylist: target,
      playlistDetailLoading: true,
      playlistDetailError: null,
      playAllLoading: false,
      playAllError: null,
      playAllLoaded: 0,
    })
    // The target is committed before this request starts, and the detail view opts out of
    // TrackList's auto-load so a newly opened playlist cannot request the previous GUID.
    void playlistTrackPages.useStore.getState().load(1)
    await fetchPlaylistDetail(target, targetGen, sessionGen)
  },

  async retryPlaylistDetail() {
    const target = get().activePlaylist
    if (!target) return
    await fetchPlaylistDetail(target, targetGeneration, sessionGeneration)
  },

  invalidateSelection(guid) {
    if (get().activePlaylist?.guid !== guid) return
    targetGeneration += 1
    playAllGeneration += 1
    playAllResume = null
    playlistTrackPages.resetAll()
    set({
      activePlaylist: null,
      playlistDetailLoading: false,
      playlistDetailError: null,
      playAllLoading: false,
      playAllError: null,
      playAllLoaded: 0,
    })
  },

  playAllLoading: false,
  playAllError: null,
  playAllLoaded: 0,

  async playAll() {
    if (get().playAllLoading) {
      get().cancelPlayAll()
      return
    }

    const target = get().activePlaylist
    if (!target || useNavStore.getState().playlistTarget?.guid !== target.guid) return
    const sessionGen = sessionGeneration
    const targetGen = targetGeneration
    const operationGen = ++playAllGeneration
    const isCurrentOperation = (): boolean =>
      operationGen === playAllGeneration && isCurrentTarget(target.guid, targetGen, sessionGen)

    set({ playAllLoading: true, playAllError: null })
    try {
      let resume = playAllResume
      if (!resume
        || resume.guid !== target.guid
        || resume.sessionGen !== sessionGen
        || resume.targetGen !== targetGen
        || resume.queueRevision !== usePlayerStore.getState().queueRevision) {
        playAllResume = null
        const expectedQueueRevision = usePlayerStore.getState().queueRevision
        const first = await fetchPlaylistPage(target.guid, 1, PAGE_SIZE)
        if (!isCurrentOperation()) return
        if (usePlayerStore.getState().queueRevision !== expectedQueueRevision) {
          playAllResume = null
          return
        }
        if (!first.ok) throw new Error(`第 1 页加载失败：${first.error.message}`)
        const total = safeTotal(first.value.total)
        const tracks = first.value.list.slice(0, total)
        if (total === 0 || tracks.length === 0) throw new Error('这个歌单没有曲目')

        // 首屏到达即替换队列并开始播放。队列提交发生在 playQueue 的首个 await 前，
        // 后台分页稍后只会追加到这个队列 revision，用户换队列时即停止追加。
        const startPlaying = usePlayerStore.getState().playQueue(tracks, 0)
        const queueRevision = usePlayerStore.getState().queueRevision
        resume = {
          guid: target.guid,
          sessionGen,
          targetGen,
          queueRevision,
          total,
          tracks,
          nextPage: 2,
        }
        playAllResume = resume
        set({ playAllLoaded: tracks.length })
        void startPlaying
      }

      while (resume.tracks.length < resume.total) {
        if (!isCurrentOperation()) return
        const page: number = resume.nextPage
        const result = await fetchPlaylistPage(target.guid, page, PAGE_SIZE)
        if (!isCurrentOperation()) return
        if (!result.ok) throw new Error(`第 ${page} 页加载失败：${result.error.message}`)

        const remaining = resume.total - resume.tracks.length
        const batch = result.value.list.slice(0, remaining)
        if (batch.length === 0) throw new Error(`第 ${page} 页没有新曲目，完整歌单尚未加载`)
        const combined: Track[] = [...resume.tracks, ...batch]
        const appended = usePlayerStore.getState().appendQueueBatch(
          resume.queueRevision,
          batch,
          combined,
          resume.tracks.length,
        )
        if (!appended) {
          playAllResume = null
          return
        }
        resume = { ...resume, tracks: combined, nextPage: page + 1 }
        playAllResume = resume
        set({ playAllLoaded: combined.length })
      }

      if (!isCurrentOperation()) return
      playAllResume = null
      set({ playAllError: null })
    } catch (error) {
      if (!isCurrentOperation()) return
      set({ playAllError: error instanceof Error ? error.message : String(error) })
    } finally {
      if (isCurrentOperation()) set({ playAllLoading: false })
    }
  },

  cancelPlayAll() {
    if (!get().playAllLoading) return
    playAllGeneration += 1
    set({ playAllLoading: false, playAllError: null })
  },

  resetSession() {
    sessionGeneration += 1
    targetGeneration += 1
    playAllGeneration += 1
    playAllResume = null
    playlistTrackPages.resetAll()
    set({
      playlists: [],
      playlistTotal: 0,
      playlistsLoading: false,
      playlistsError: null,
      playlistsLastPage: 0,
      activePlaylist: null,
      playlistDetailLoading: false,
      playlistDetailError: null,
      playAllLoading: false,
      playAllError: null,
      playAllLoaded: 0,
    })
  },
}))

const playlistTrackPages = createPagedList<Track>({
  fetch: (page, size) => {
    const guid = usePlaylistStore.getState().activePlaylist?.guid
    if (!guid) return Promise.resolve({ ok: false, error: failed(NO_PLAYLIST_TRACKS) })
    return fetchPlaylistPage(guid, page, size)
  },
  pageSize: PAGE_SIZE,
})

export const usePlaylistTrackStore = playlistTrackPages.useStore
