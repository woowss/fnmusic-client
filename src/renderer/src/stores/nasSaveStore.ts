import { create } from 'zustand'
import type {
  NasAutoSyncEvent,
  NasAutoSyncStateSnapshot,
  NasAutoSyncSubscribeOptions,
  NasBackfillScanResult,
  NasSavePlaylistJobSummary,
  NasSavePlaylistOption,
  NasSavePlaylistPositionRow,
  NasSavePlaylistSnapshot,
  NasSaveQuality,
  NasSaveSearchItem,
  NasSaveStatusSnapshot,
  NasSaveTrackOutcome,
} from '@shared/types'

export type NasSaveTab = 'search' | 'playlist' | 'backfill'
export type NasBackfillFilter = 'missing' | 'present' | 'unavailable' | 'all'

const JOB_TERMINAL_STATES = new Set([
  'cancelled',
  'partial',
  'completed_with_issues',
  'completed_bytes_reported',
  'reconciliation_required',
  'paused',
])

const ADVANCE_BACKOFF_BASE_MS = 600
const ADVANCE_BACKOFF_MAX_MS = 3000
const MAX_TRANSIENT_BUSY = 5
const MAX_NO_WORK = 5
const PLAYLIST_JOB_ID_RE = /^[0-9a-f]{48}$/

let sessionGeneration = 0

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function parseNetEasePlaylistId(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let digits = ''
  if (/^[1-9][0-9]{0,18}$/.test(trimmed)) {
    digits = trimmed
  } else {
    const idMatch = trimmed.match(/[?&#/]id=([1-9][0-9]{0,18})(?:[&#/]|$)/i)
    const pathMatch = trimmed.match(/\/playlist\/([1-9][0-9]{0,18})(?:[?#/]|$)/i)
    digits = idMatch?.[1] ?? pathMatch?.[1] ?? ''
  }
  if (!digits) return null
  const num = Number(digits)
  if (!Number.isSafeInteger(num) || num <= 0) return null
  return num
}

export function isNasSaveJobTerminal(state: string | undefined): boolean {
  return Boolean(state && JOB_TERMINAL_STATES.has(state))
}

function mergeCloudSnapshot(
  s: NasSaveState,
  snap: NasAutoSyncStateSnapshot,
): Partial<NasSaveState> {
  const bf = snap.backfill
  if (!bf) {
    return { autoSync: snap }
  }
  const samePlaylist = !s.backfillResult || Number(s.backfillResult.playlistId) === bf.playlistId
  const mergedTrackStates = samePlaylist ? { ...s.backfillTrackStates, ...bf.itemsStatus } : s.backfillTrackStates
  let nextResult = s.backfillResult
  if (s.backfillResult && samePlaylist && Object.keys(bf.itemsStatus).length > 0) {
    let delta = 0
    const nextItems = s.backfillResult.items.map((entry) => {
      const st = bf.itemsStatus[entry.item.songId]
      if (entry.status === 'missing' && st && (st.state === 'saved' || st.state === 'conflict')) {
        delta += 1
        return {
          ...entry,
          status: 'present' as const,
          reason: st.state === 'saved' ? `NAS 已补全 (${st.text})` : 'NAS 已存在同名文件',
        }
      }
      return entry
    })
    if (delta > 0) {
      nextResult = {
        ...s.backfillResult,
        presentCount: s.backfillResult.presentCount + delta,
        missingCount: Math.max(0, s.backfillResult.missingCount - delta),
        items: nextItems,
      }
    }
  }
  return {
    autoSync: snap,
    backfillRunning: bf.running,
    backfillProgress: bf.progressText || s.backfillProgress,
    backfillTrackStates: mergedTrackStates,
    backfillResult: nextResult,
  }
}

interface NasSaveState {
  status: NasSaveStatusSnapshot | null
  statusLoading: boolean
  authorizing: boolean
  tab: NasSaveTab
  keyword: string
  searching: boolean
  searchError: string | null
  searchSubmitted: boolean
  items: NasSaveSearchItem[]
  selectedQualities: Record<number, NasSaveQuality>
  savingSongIds: Record<number, boolean>
  trackOutcomes: Record<number, NasSaveTrackOutcome>
  trackErrors: Record<number, string>

  playlists: NasSavePlaylistOption[]
  playlistsLoading: boolean
  playlistsError: string | null
  selectedPlaylistId: number | null
  customPlaylistInput: string

  previewTracks: NasSaveSearchItem[]
  previewTotal: number
  previewTruncated: boolean
  previewLoading: boolean
  previewError: string | null
  selectedTrackIds: Record<number, boolean>

  batchRunning: boolean
  batchStopRequested: boolean
  batchStatus: string
  batchTrackStates: Record<number, { state: 'saving' | 'saved' | 'conflict' | 'error'; text: string }>

  snapshot: NasSavePlaylistSnapshot | null
  snapshotLoading: boolean
  snapshotMessage: string

  job: NasSavePlaylistJobSummary | null
  positions: NasSavePlaylistPositionRow[]
  jobMessage: string
  advancing: boolean
  advanceStopRequested: boolean

  notice: string | null
  autoSync: NasAutoSyncStateSnapshot | null
  autoSyncBusy: boolean

  backfillScanning: boolean
  backfillError: string | null
  backfillResult: NasBackfillScanResult | null
  backfillFilter: NasBackfillFilter
  backfillDefaultQuality: NasSaveQuality
  backfillRunning: boolean
  backfillStopRequested: boolean
  backfillProgress: string
  backfillTrackStates: Record<number, { state: 'saving' | 'saved' | 'conflict' | 'error'; text: string }>

  setTab(tab: NasSaveTab): void
  setKeyword(keyword: string): void
  setTrackQuality(songId: number, quality: NasSaveQuality): void
  setSelectedPlaylistId(id: number | null): void
  setCustomPlaylistInput(value: string): void
  toggleTrackSelection(songId: number): void
  selectAllPreviewTracks(mode: 'toggle-all' | 'playable'): void
  clearNotice(): void
  reset(): void

  loadStatus(opts?: { loadPlaylists?: boolean }): Promise<NasSaveStatusSnapshot | null>
  authorize(): Promise<void>
  search(keyword?: string): Promise<void>
  prepareSearch(keyword: string): Promise<void>
  saveTrack(songId: number, quality?: NasSaveQuality): Promise<void>
  loadPlaylists(): Promise<void>
  resolvePlaylistId(): number | null
  loadPlaylistTracks(): Promise<void>
  readPlaylistSnapshot(): Promise<void>
  startPlaylistJob(): Promise<void>
  refreshPlaylistJob(jobId?: string): Promise<boolean>
  stopAdvanceLoop(): void
  cancelPlaylistJob(): Promise<void>
  saveSelectedPlaylistTracks(): Promise<void>
  stopBatchSave(): void
  loadAutoSyncState(): Promise<void>
  setAutoSyncConfig(opts: { enabled?: boolean; intervalMin?: number }): Promise<void>
  subscribeCurrentAutoSync(baselineOnly: boolean): Promise<void>
  unsubscribeAutoSync(playlistId: number): Promise<void>
  runAutoSyncNow(playlistId?: number): Promise<void>
  clearAutoSyncLogs(): Promise<void>
  applyAutoSyncEvent(event: NasAutoSyncEvent): void
  setBackfillFilter(filter: NasBackfillFilter): void
  setBackfillDefaultQuality(quality: NasSaveQuality): void
  scanPlaylistBackfill(): Promise<void>
  runBackfillMissing(): Promise<void>
  stopBackfillMissing(): void
}

export const useNasSaveStore = create<NasSaveState>((set, get) => ({
  status: null,
  statusLoading: false,
  authorizing: false,
  tab: 'search',
  keyword: '',
  searching: false,
  searchError: null,
  searchSubmitted: false,
  items: [],
  selectedQualities: {},
  savingSongIds: {},
  trackOutcomes: {},
  trackErrors: {},

  playlists: [],
  playlistsLoading: false,
  playlistsError: null,
  selectedPlaylistId: null,
  customPlaylistInput: '',

  previewTracks: [],
  previewTotal: 0,
  previewTruncated: false,
  previewLoading: false,
  previewError: null,
  selectedTrackIds: {},

  batchRunning: false,
  batchStopRequested: false,
  batchStatus: '',
  batchTrackStates: {},

  snapshot: null,
  snapshotLoading: false,
  snapshotMessage: '',

  job: null,
  positions: [],
  jobMessage: '',
  advancing: false,
  advanceStopRequested: false,

  notice: null,
  autoSync: null,
  autoSyncBusy: false,

  backfillScanning: false,
  backfillError: null,
  backfillResult: null,
  backfillFilter: 'missing',
  backfillDefaultQuality: 'auto',
  backfillRunning: false,
  backfillStopRequested: false,
  backfillProgress: '',
  backfillTrackStates: {},

  setTab: (tab) => set({ tab }),
  setKeyword: (keyword) => set({ keyword }),
  setTrackQuality: (songId, quality) =>
    set((s) => ({ selectedQualities: { ...s.selectedQualities, [songId]: quality } })),
  setSelectedPlaylistId: (id) =>
    set({
      selectedPlaylistId: id,
      snapshot: null,
      snapshotMessage: '',
      previewTracks: [],
      previewTotal: 0,
      previewTruncated: false,
      previewError: null,
      selectedTrackIds: {},
      batchTrackStates: {},
      batchStatus: '',
    }),
  setCustomPlaylistInput: (value) =>
    set({
      customPlaylistInput: value,
      snapshot: null,
      snapshotMessage: '',
    }),
  toggleTrackSelection: (songId) =>
    set((s) => ({
      selectedTrackIds: {
        ...s.selectedTrackIds,
        [songId]: !s.selectedTrackIds[songId],
      },
    })),
  selectAllPreviewTracks: (mode) =>
    set((s) => {
      const next: Record<number, boolean> = {}
      if (mode === 'playable') {
        for (const t of s.previewTracks) {
          next[t.songId] = !t.playableStatus || t.playableStatus === 'ok'
        }
      } else {
        const allSelected =
          s.previewTracks.length > 0 && s.previewTracks.every((t) => s.selectedTrackIds[t.songId])
        for (const t of s.previewTracks) {
          next[t.songId] = !allSelected
        }
      }
      return { selectedTrackIds: next }
    }),
  clearNotice: () => set({ notice: null }),
  reset: () => {
    sessionGeneration += 1
    set({
      status: null,
      statusLoading: false,
      authorizing: false,
      keyword: '',
      searching: false,
      searchError: null,
      searchSubmitted: false,
      items: [],
      savingSongIds: {},
      trackOutcomes: {},
      trackErrors: {},
      playlists: [],
      playlistsLoading: false,
      playlistsError: null,
      selectedPlaylistId: null,
      customPlaylistInput: '',
      previewTracks: [],
      previewTotal: 0,
      previewTruncated: false,
      previewLoading: false,
      previewError: null,
      selectedTrackIds: {},
      batchRunning: false,
      batchStopRequested: true,
      batchStatus: '',
      batchTrackStates: {},
      snapshot: null,
      snapshotLoading: false,
      snapshotMessage: '',
      job: null,
      positions: [],
      jobMessage: '',
      advancing: false,
      advanceStopRequested: true,
      notice: null,
      autoSync: null,
      autoSyncBusy: false,
      backfillScanning: false,
      backfillError: null,
      backfillResult: null,
      backfillFilter: 'missing',
      backfillDefaultQuality: 'auto',
      backfillRunning: false,
      backfillStopRequested: true,
      backfillProgress: '',
      backfillTrackStates: {},
    })
  },

  async loadStatus(opts) {
    const gen = sessionGeneration
    set({ statusLoading: true })
    const res = await window.fnmusic.nasSave.status()
    if (gen !== sessionGeneration) return null
    if (!res.ok) {
      set({
        statusLoading: false,
        status: { authState: 'error', message: res.error.message, status: null },
      })
      return null
    }
    set({ statusLoading: false, status: res.value })
    if (res.value.authState === 'authorized' && opts?.loadPlaylists && get().playlists.length === 0) {
      void get().loadPlaylists()
    }
    return res.value
  },

  async authorize() {
    const gen = sessionGeneration
    set({ authorizing: true, notice: null })
    try {
      const res = await window.fnmusic.nasSave.authorize()
      if (gen !== sessionGeneration) return
      if (!res.ok) {
        set({
          status: { authState: 'error', message: res.error.message, status: null },
          notice: res.error.message,
        })
        return
      }
      set({ status: res.value })
      if (res.value.authState === 'authorized') {
        void get().loadPlaylists()
        const pendingKeyword = get().keyword.trim()
        if (pendingKeyword && get().tab === 'search' && get().items.length === 0) {
          void get().search(pendingKeyword)
        }
      }
    } finally {
      if (gen === sessionGeneration) {
        set({ authorizing: false })
      }
    }
  },

  async search(rawKeyword) {
    const keyword = (rawKeyword ?? get().keyword).trim()
    set({ keyword })
    if (!keyword) {
      set({ searchError: '请输入歌名、歌手或网易云歌曲 ID', items: [], searchSubmitted: false })
      return
    }
    const gen = sessionGeneration
    set({ searching: true, searchError: null, searchSubmitted: true })
    const res = await window.fnmusic.nasSave.search(keyword)
    if (gen !== sessionGeneration) return
    if (!res.ok) {
      if (res.error.status === 401 || res.error.status === 403) {
        void get().loadStatus()
      }
      set({ searching: false, searchError: res.error.message, items: [] })
      return
    }
    set({ searching: false, items: res.value.items, searchError: null })
  },

  async prepareSearch(keyword) {
    const gen = sessionGeneration
    const clean = keyword.trim()
    set({ tab: 'search', keyword: clean })
    const snap = get().status ?? (await get().loadStatus())
    if (gen !== sessionGeneration) return
    if (snap?.authState === 'authorized' && clean) {
      await get().search(clean)
    }
  },

  async saveTrack(songId, quality) {
    const gen = sessionGeneration
    const chosenQuality = quality ?? get().selectedQualities[songId] ?? 'auto'
    set((s) => {
      const nextErrors = { ...s.trackErrors }
      delete nextErrors[songId]
      return {
        savingSongIds: { ...s.savingSongIds, [songId]: true },
        trackErrors: nextErrors,
        notice: null,
      }
    })
    const res = await window.fnmusic.nasSave.saveTrack(songId, chosenQuality)
    if (gen !== sessionGeneration) return
    set((s) => {
      const nextSaving = { ...s.savingSongIds }
      delete nextSaving[songId]
      if (!res.ok) {
        if (res.error.status === 401 || res.error.status === 403) {
          void get().loadStatus()
        }
        return {
          savingSongIds: nextSaving,
          trackErrors: { ...s.trackErrors, [songId]: res.error.message },
        }
      }
      const outcome = res.value
      const nextNotice = outcome.ok
        ? `已保存到 NAS：${outcome.title || `#${songId}`}`
        : outcome.code === 'conflict'
          ? `NAS 已存在同名文件：${outcome.title || `#${songId}`}`
          : null
      return {
        savingSongIds: nextSaving,
        trackOutcomes: { ...s.trackOutcomes, [songId]: outcome },
        trackErrors:
          !outcome.ok && outcome.code !== 'conflict'
            ? { ...s.trackErrors, [songId]: outcome.message || '保存失败' }
            : s.trackErrors,
        notice: nextNotice ?? s.notice,
      }
    })
  },

  async loadPlaylists() {
    const gen = sessionGeneration
    set({ playlistsLoading: true, playlistsError: null })
    const res = await window.fnmusic.nasSave.listPlaylists()
    if (gen !== sessionGeneration) return
    if (!res.ok) {
      set({ playlistsLoading: false, playlistsError: res.error.message })
      return
    }
    const list = res.value
    set((s) => ({
      playlistsLoading: false,
      playlists: list,
      selectedPlaylistId:
        s.selectedPlaylistId && list.some((p) => p.playlistId === s.selectedPlaylistId)
          ? s.selectedPlaylistId
          : list[0]?.playlistId ?? null,
    }))
  },

  resolvePlaylistId() {
    const custom = get().customPlaylistInput.trim()
    if (custom) return parseNetEasePlaylistId(custom)
    return get().selectedPlaylistId
  },

  async loadPlaylistTracks() {
    const custom = get().customPlaylistInput.trim()
    if (custom && !parseNetEasePlaylistId(custom)) {
      set({ previewError: '无法识别网易云歌单链接或 ID，请输入完整链接或正整数 ID' })
      return
    }
    const id = get().resolvePlaylistId()
    if (!id) {
      set({ previewError: '请先选择歌单或输入歌单链接 / ID' })
      return
    }
    const gen = sessionGeneration
    set({
      previewLoading: true,
      previewError: null,
      batchStatus: '',
      batchTrackStates: {},
    })
    const res = await window.fnmusic.nasSave.listPlaylistTracks(id)
    if (gen !== sessionGeneration) return
    if (!res.ok) {
      set({ previewLoading: false, previewError: res.error.message })
      return
    }
    const selectedTrackIds: Record<number, boolean> = {}
    for (const track of res.value.tracks) {
      if (!track.playableStatus || track.playableStatus === 'ok') {
        selectedTrackIds[track.songId] = true
      }
    }
    set({
      previewLoading: false,
      previewTracks: res.value.tracks,
      previewTotal: res.value.total,
      previewTruncated: res.value.truncated,
      selectedTrackIds,
    })
  },

  async readPlaylistSnapshot() {
    const custom = get().customPlaylistInput.trim()
    if (custom && !parseNetEasePlaylistId(custom)) {
      set({ snapshotMessage: '无法识别网易云歌单链接或 ID' })
      return
    }
    const id = get().resolvePlaylistId()
    if (!id) {
      set({ snapshotMessage: '请先选择歌单或输入歌单链接 / ID' })
      return
    }
    const gen = sessionGeneration
    set({ snapshotLoading: true, snapshot: null, snapshotMessage: '正在校验歌单完整清单…' })
    const res = await window.fnmusic.nasSave.snapshotPlaylist(id)
    if (gen !== sessionGeneration) return
    if (!res.ok) {
      set({ snapshotLoading: false, snapshot: null, snapshotMessage: res.error.message })
      return
    }
    const snap = res.value
    set({
      snapshotLoading: false,
      snapshot: snap,
      snapshotMessage: `已就绪：共 ${snap.trackCount} 首（含 ${snap.duplicatePositionCount} 个重复位置），可创建整单保存任务。`,
    })
  },

  async startPlaylistJob() {
    const gen = sessionGeneration
    const snap = get().snapshot
    if (!snap || !snap.enumerationComplete) {
      set({ snapshotMessage: '请先校验歌单快照，再创建保存任务' })
      return
    }
    set({ jobMessage: '正在创建任务…' })
    const res = await window.fnmusic.nasSave.createPlaylistJob(snap.playlistId, snap.sourceFingerprint)
    if (gen !== sessionGeneration) return
    if (!res.ok) {
      set({ jobMessage: res.error.message })
      return
    }
    const job = res.value.job
    set({ job, positions: [], jobMessage: '任务已创建，正在逐首保存到 NAS…' })
    await get().refreshPlaylistJob(job.jobId)
    if (gen !== sessionGeneration) return

    if (isNasSaveJobTerminal(get().job?.state) || get().advancing) return

    set({ advancing: true, advanceStopRequested: false })
    let transient = 0
    let noWork = 0
    try {
      while (gen === sessionGeneration && !get().advanceStopRequested) {
        const curJob = get().job
        if (!curJob || isNasSaveJobTerminal(curJob.state) || curJob.state === 'cancelling') break

        const adv = await window.fnmusic.nasSave.advancePlaylistJob(job.jobId)
        if (gen !== sessionGeneration) break
        if (!adv.ok) {
          if (adv.error.status === 409) {
            transient += 1
            if (transient >= MAX_TRANSIENT_BUSY) {
              set({ jobMessage: '另一端正在占用保存锁，已暂停推进，请稍后刷新查看。' })
              break
            }
            set({ jobMessage: '已有其它保存任务进行中，稍后自动继续…' })
            const delay = Math.min(ADVANCE_BACKOFF_MAX_MS, ADVANCE_BACKOFF_BASE_MS * 2 ** (transient - 1))
            await sleep(delay)
            await get().refreshPlaylistJob(job.jobId)
            continue
          }
          await get().refreshPlaylistJob(job.jobId)
          set({ jobMessage: `推进中断：${adv.error.message}` })
          break
        }

        transient = 0
        const { run, job: updatedJob } = adv.value
        set({ job: updatedJob })
        await get().refreshPlaylistJob(job.jobId)

        if (isNasSaveJobTerminal(get().job?.state)) {
          set({ jobMessage: '整单保存流程已结束' })
          break
        }
        if (run.disposition === 'abort' || run.disposition === 'freeze' || run.status === 'paused') {
          set({ jobMessage: '任务已暂停或需核对，已停止自动推进。' })
          break
        }
        if (run.status === 'no_work') {
          noWork += 1
          if (noWork >= MAX_NO_WORK) {
            set({ jobMessage: '暂无可推进曲目，已停止自动推进。' })
            break
          }
          await sleep(ADVANCE_BACKOFF_BASE_MS)
        } else {
          noWork = 0
        }
      }
    } finally {
      set({ advancing: false })
    }
  },

  async refreshPlaylistJob(jobId) {
    const id = jobId ?? get().job?.jobId ?? ''
    if (!PLAYLIST_JOB_ID_RE.test(id)) return false
    const gen = sessionGeneration
    const res = await window.fnmusic.nasSave.getPlaylistJob(id)
    if (gen !== sessionGeneration || !res.ok) return false
    set({ job: res.value.job, positions: res.value.positions })
    return true
  },

  stopAdvanceLoop() {
    set({ advanceStopRequested: true, jobMessage: '已暂停本页推进（NAS 端已保存曲目保留）' })
  },

  async cancelPlaylistJob() {
    const jobId = get().job?.jobId
    if (!jobId) return
    const gen = sessionGeneration
    set({ advanceStopRequested: true, jobMessage: '正在取消任务…' })
    const res = await window.fnmusic.nasSave.cancelPlaylistJob(jobId)
    if (gen !== sessionGeneration) return
    if (!res.ok) {
      set({ jobMessage: `取消失败：${res.error.message}` })
      return
    }
    set({ job: res.value, jobMessage: '已取消整单任务（已写入 NAS 曲库的文件保留）' })
    await get().refreshPlaylistJob(jobId)
  },

  async saveSelectedPlaylistTracks() {
    if (get().batchRunning) return
    const gen = sessionGeneration
    const selected = get().previewTracks.filter((t) => get().selectedTrackIds[t.songId])
    if (selected.length === 0) {
      set({ batchStatus: '请先勾选至少一首曲目' })
      return
    }
    set({
      batchRunning: true,
      batchStopRequested: false,
      batchStatus: `准备保存 ${selected.length} 首曲目到 NAS…`,
    })
    let okCount = 0
    let conflictCount = 0
    let failCount = 0
    try {
      for (let i = 0; i < selected.length; i++) {
        if (gen !== sessionGeneration) return
        if (get().batchStopRequested) {
          set({
            batchStatus: `已手动停止：成功 ${okCount}，已存在 ${conflictCount}，失败 ${failCount}`,
          })
          return
        }
        const track = selected[i]
        const q = get().selectedQualities[track.songId] ?? 'auto'
        set((s) => ({
          batchStatus: `正在保存 ${i + 1}/${selected.length}：${track.title}`,
          batchTrackStates: {
            ...s.batchTrackStates,
            [track.songId]: { state: 'saving', text: '正在保存到 NAS…' },
          },
        }))
        const res = await window.fnmusic.nasSave.saveTrack(track.songId, q)
        if (gen !== sessionGeneration) return
        if (!res.ok) {
          failCount += 1
          set((s) => ({
            batchTrackStates: {
              ...s.batchTrackStates,
              [track.songId]: { state: 'error', text: res.error.message },
            },
          }))
          continue
        }
        const outcome = res.value
        if (outcome.ok) {
          okCount += 1
          const qLabel =
            outcome.qualityActualStatus === 'reported' && outcome.qualityActual
              ? outcome.qualityActual
              : '已保存'
          const brLabel = outcome.br > 0 ? ` · ${Math.round(outcome.br / 1000)}k` : ''
          set((s) => ({
            batchTrackStates: {
              ...s.batchTrackStates,
              [track.songId]: { state: 'saved', text: `${qLabel}${brLabel}` },
            },
          }))
        } else if (outcome.code === 'conflict') {
          conflictCount += 1
          set((s) => ({
            batchTrackStates: {
              ...s.batchTrackStates,
              [track.songId]: { state: 'conflict', text: 'NAS 已存在' },
            },
          }))
        } else {
          failCount += 1
          set((s) => ({
            batchTrackStates: {
              ...s.batchTrackStates,
              [track.songId]: { state: 'error', text: outcome.message || '保存失败' },
            },
          }))
        }
      }
      set({
        batchStatus: `全部处理完成：成功 ${okCount} · 已存在跳过 ${conflictCount} · 失败 ${failCount}`,
        notice: okCount > 0 ? `已将 ${okCount} 首歌曲保存到 NAS` : null,
      })
    } finally {
      set({ batchRunning: false })
    }
  },

  stopBatchSave() {
    set({ batchStopRequested: true })
  },

  async loadAutoSyncState() {
    const gen = sessionGeneration
    const res = await window.fnmusic.nasSave.autoSyncState()
    if (gen !== sessionGeneration) return
    if (res.ok) {
      set((s) => mergeCloudSnapshot(s, res.value))
    }
  },

  async setAutoSyncConfig(opts) {
    const gen = sessionGeneration
    set({ autoSyncBusy: true })
    try {
      const res = await window.fnmusic.nasSave.setAutoSyncConfig(opts)
      if (gen !== sessionGeneration) return
      if (!res.ok) {
        set({ notice: res.error.message })
        return
      }
      set((s) => mergeCloudSnapshot(s, res.value))
    } finally {
      if (gen === sessionGeneration) {
        set({ autoSyncBusy: false })
      }
    }
  },

  async subscribeCurrentAutoSync(baselineOnly) {
    const custom = get().customPlaylistInput.trim()
    if (custom && !parseNetEasePlaylistId(custom)) {
      set({ notice: '无法识别网易云歌单链接或 ID' })
      return
    }
    const id = get().resolvePlaylistId()
    if (!id) {
      set({ notice: '请先选择歌单或输入歌单链接 / ID' })
      return
    }
    const matched = get().playlists.find((p) => p.playlistId === id)
    const opts: NasAutoSyncSubscribeOptions = {
      playlistId: id,
      name: matched?.name,
      baselineOnly,
    }
    const gen = sessionGeneration
    set({ autoSyncBusy: true })
    try {
      const res = await window.fnmusic.nasSave.subscribeAutoSync(opts)
      if (gen !== sessionGeneration) return
      if (!res.ok) {
        set({ notice: res.error.message })
        return
      }
      set((s) => ({
        ...mergeCloudSnapshot(s, res.value),
        notice: baselineOnly
          ? `已将「${matched?.name ?? `歌单 ${id}`}」设为 NAS 云端追新基线（关闭电脑也会继续同步新增）`
          : `已将「${matched?.name ?? `歌单 ${id}`}」加入 NAS 云端自动同步`,
      }))
    } finally {
      if (gen === sessionGeneration) {
        set({ autoSyncBusy: false })
      }
    }
  },

  async unsubscribeAutoSync(playlistId) {
    const gen = sessionGeneration
    set({ autoSyncBusy: true })
    try {
      const res = await window.fnmusic.nasSave.unsubscribeAutoSync(playlistId)
      if (gen !== sessionGeneration) return
      if (!res.ok) {
        set({ notice: res.error.message })
        return
      }
      set((s) => mergeCloudSnapshot(s, res.value))
    } finally {
      if (gen === sessionGeneration) {
        set({ autoSyncBusy: false })
      }
    }
  },

  async runAutoSyncNow(playlistId) {
    const gen = sessionGeneration
    set({ autoSyncBusy: true })
    try {
      const res = await window.fnmusic.nasSave.runAutoSyncNow(playlistId)
      if (gen !== sessionGeneration) return
      if (!res.ok) {
        set({ notice: res.error.message })
        return
      }
      set((s) => mergeCloudSnapshot(s, res.value))
    } finally {
      if (gen === sessionGeneration) {
        set({ autoSyncBusy: false })
      }
    }
  },

  async clearAutoSyncLogs() {
    const gen = sessionGeneration
    const res = await window.fnmusic.nasSave.clearAutoSyncLogs()
    if (gen !== sessionGeneration) return
    if (res.ok) {
      set((s) => mergeCloudSnapshot(s, res.value))
    }
  },

  applyAutoSyncEvent(event) {
    if (event.type === 'state') {
      set((s) => mergeCloudSnapshot(s, event.state))
      return
    }
    if (event.type === 'log') {
      set((s) => {
        if (!s.autoSync) return s
        const nextLogs = [...s.autoSync.logs, event.line]
        return {
          autoSync: {
            ...s.autoSync,
            logs: nextLogs.length > 200 ? nextLogs.slice(nextLogs.length - 200) : nextLogs,
          },
        }
      })
    }
  },

  setBackfillFilter: (filter) => set({ backfillFilter: filter }),
  setBackfillDefaultQuality: (quality) => set({ backfillDefaultQuality: quality }),

  async scanPlaylistBackfill() {
    const custom = get().customPlaylistInput.trim()
    if (custom && !parseNetEasePlaylistId(custom)) {
      set({ backfillError: '无法识别网易云歌单链接或 ID' })
      return
    }
    const id = get().resolvePlaylistId()
    if (!id) {
      set({ backfillError: '请先选择歌单或输入歌单链接 / ID' })
      return
    }
    const gen = sessionGeneration
    set({
      backfillScanning: true,
      backfillError: null,
      backfillProgress: '',
      backfillTrackStates: {},
    })
    try {
      const res = await window.fnmusic.nasSave.scanBackfill(id)
      if (gen !== sessionGeneration) return
      if (!res.ok) {
        set({ backfillError: res.error.message })
        return
      }
      set({
        backfillResult: res.value,
        backfillFilter: res.value.missingCount > 0 ? 'missing' : 'all',
      })
    } finally {
      if (gen === sessionGeneration) {
        set({ backfillScanning: false })
      }
    }
  },

  async runBackfillMissing() {
    const scan = get().backfillResult
    if (!scan || get().backfillRunning) return
    const playlistId = Number(scan.playlistId)
    if (!Number.isSafeInteger(playlistId) || playlistId <= 0) return

    const targets = scan.items.filter(
      (entry) =>
        entry.status === 'missing' &&
        get().backfillTrackStates[entry.item.songId]?.state !== 'saved' &&
        get().backfillTrackStates[entry.item.songId]?.state !== 'conflict',
    )
    if (targets.length === 0) {
      set({ backfillProgress: '当前歌单没有需要补全的缺失曲目' })
      return
    }

    const defaultQ = get().backfillDefaultQuality
    const qualityMap: Record<number, NasSaveQuality> = {}
    for (const entry of targets) {
      const sid = entry.item.songId
      const customQ = get().selectedQualities[sid]
      if (customQ && customQ !== defaultQ && customQ !== 'auto') {
        qualityMap[sid] = customQ
      }
    }
    const matched = get().playlists.find((p) => p.playlistId === playlistId)
    const gen = sessionGeneration

    set({
      backfillScanning: false,
      backfillError: null,
      backfillProgress: `正在将 ${targets.length} 首补全任务提交至 NAS 云端后台…`,
    })

    const res = await window.fnmusic.nasSave.startBackfill({
      playlistId,
      playlistName: matched?.name,
      quality: defaultQ,
      qualityMap: Object.keys(qualityMap).length > 0 ? qualityMap : undefined,
    })
    if (gen !== sessionGeneration) return
    if (!res.ok) {
      set({ backfillError: res.error.message, backfillRunning: false })
      return
    }
    const out = res.value
    set((s) => ({
      ...mergeCloudSnapshot(s, out.state),
      backfillError: !out.started && out.code === 'busy' ? out.message : null,
      notice: out.started ? `NAS 云端后台已开始补全 ${targets.length} 首歌曲（可随时关闭本客户端）` : null,
    }))
  },

  stopBackfillMissing() {
    set({ backfillStopRequested: true, backfillProgress: '正在通知 NAS 云端停止补全…' })
    void window.fnmusic.nasSave.stopBackfill().then((res) => {
      if (res.ok) {
        set((s) => mergeCloudSnapshot(s, res.value))
      }
    })
  },
}))
