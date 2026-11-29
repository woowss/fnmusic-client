import { create } from 'zustand'
import type { DetailTarget, Track } from '@shared/types'
import { PAGE_SIZE } from './libraryStore'
import { fetchDetailPage } from './detailStore'
import { useNavStore } from './navStore'
import { usePlayerStore } from './playerStore'
import { useDetailStore } from './detailStore'

interface DetailPlayAllState {
  playAllLoading: boolean
  playAllError: string | null
  playAllLoaded: number
  playAll(): Promise<void>
  cancelPlayAll(): void
  resetForView(): void
  resetSession(): void
}

interface PlayAllResume {
  target: Pick<DetailTarget, 'kind' | 'guid'>
  sessionId: string | null
  sessionGeneration: number
  queueRevision: number
  total: number
  tracks: Track[]
  nextPage: number
}

let sessionGeneration = 0
let operationGeneration = 0
let resume: PlayAllResume | null = null

function sameTarget(a: DetailTarget | null, b: Pick<DetailTarget, 'kind' | 'guid'>): boolean {
  return a?.kind === b.kind && a.guid === b.guid
}

function validTotal(total: number): boolean {
  return Number.isFinite(total) && total >= 0
}

export const useDetailPlayAllStore = create<DetailPlayAllState>((set, get) => ({
  playAllLoading: false,
  playAllError: null,
  playAllLoaded: 0,

  async playAll() {
    if (get().playAllLoading) {
      get().cancelPlayAll()
      return
    }

    const target = useNavStore.getState().detail
    if (!target) return
    const playerAtStart = usePlayerStore.getState()
    const sessionId = playerAtStart.sessionId
    const currentSessionGeneration = sessionGeneration
    const operation = ++operationGeneration
    const isCurrentOperation = (): boolean =>
      operation === operationGeneration
      && currentSessionGeneration === sessionGeneration
      && usePlayerStore.getState().sessionId === sessionId
      && sameTarget(useNavStore.getState().detail, target)

    set({ playAllLoading: true, playAllError: null })

    try {
      let current: PlayAllResume | null = resume
      if (!current
        || !sameTarget(useNavStore.getState().detail, current.target)
        || current.sessionId !== sessionId
        || current.sessionGeneration !== currentSessionGeneration
        || current.queueRevision !== usePlayerStore.getState().queueRevision) {
        resume = null
        const visible = useDetailStore.getState()
        if (visible.lastPage === 0 || visible.items.length === 0) {
          throw new Error('详情曲目尚未加载')
        }
        if (!validTotal(visible.total)) throw new Error('详情曲目总数无效')

        // 捕获用户当前队列版本后立即提交已加载曲目；playQueue 在第一个 await 前同步换队列。
        const originalQueueRevision = usePlayerStore.getState().queueRevision
        if (!isCurrentOperation() || usePlayerStore.getState().queueRevision !== originalQueueRevision) return
        const total = Math.floor(visible.total)
        const tracks = visible.items.slice(0, total)
        if (tracks.length === 0 || total === 0) throw new Error('这个详情没有曲目')

        const startPlaying = usePlayerStore.getState().playQueue(tracks, 0)
        current = {
          target: { kind: target.kind, guid: target.guid },
          sessionId,
          sessionGeneration: currentSessionGeneration,
          queueRevision: usePlayerStore.getState().queueRevision,
          total,
          tracks,
          nextPage: visible.lastPage + 1,
        }
        resume = current
        set({ playAllLoaded: tracks.length })
        void startPlaying
      }

      if (!current) return
      while (current.tracks.length < current.total) {
        if (!isCurrentOperation()) return
        if (usePlayerStore.getState().queueRevision !== current.queueRevision) {
          resume = null
          return
        }

        const page: number = current.nextPage
        const result = await fetchDetailPage(target, page, PAGE_SIZE)
        if (!isCurrentOperation()) return
        if (usePlayerStore.getState().queueRevision !== current.queueRevision) {
          resume = null
          return
        }
        if (!result.ok) throw new Error(`第 ${page} 页加载失败：${result.error.message}`)

        const remaining = current.total - current.tracks.length
        const batch = result.value.list.slice(0, remaining)
        if (batch.length === 0) throw new Error(`第 ${page} 页没有新曲目，完整详情尚未加载`)

        const combined: Track[] = [...current.tracks, ...batch]
        const appended = usePlayerStore.getState().appendQueueBatch(
          current.queueRevision,
          batch,
          combined,
          current.tracks.length,
        )
        if (!appended) {
          resume = null
          return
        }

        current = { ...current, tracks: combined, nextPage: page + 1 }
        resume = current
        set({ playAllLoaded: combined.length })
      }

      if (!isCurrentOperation()) return
      resume = null
      set({ playAllError: null })
    } catch (error) {
      if (!isCurrentOperation()) return
      set({ playAllError: error instanceof Error ? error.message : '详情播放列表加载失败' })
    } finally {
      if (operation === operationGeneration) set({ playAllLoading: false })
    }
  },

  cancelPlayAll() {
    operationGeneration += 1
    set({ playAllLoading: false, playAllError: null })
  },

  resetForView() {
    sessionGeneration += 1
    operationGeneration += 1
    resume = null
    set({ playAllLoading: false, playAllError: null, playAllLoaded: 0 })
  },

  resetSession() {
    sessionGeneration += 1
    operationGeneration += 1
    resume = null
    set({ playAllLoading: false, playAllError: null, playAllLoaded: 0 })
  },
}))
