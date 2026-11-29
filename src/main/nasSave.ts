import type {
  NasAutoSyncStateSnapshot,
  NasAutoSyncSubscribeOptions,
  NasAutoSyncSubscription,
  NasBackfillItem,
  NasBackfillNasMatch,
  NasBackfillScanResult,
  NasCloudBackfillStartOptions,
  NasCloudBackfillStartResult,
  NasCloudBackfillState,
  NasSavePlayableStatus,
  NasSavePlaylistAdvanceResult,
  NasSavePlaylistJobDetail,
  NasSavePlaylistJobSummary,
  NasSavePlaylistOption,
  NasSavePlaylistPositionDetail,
  NasSavePlaylistPositionRow,
  NasSavePlaylistRunReport,
  NasSavePlaylistSnapshot,
  NasSavePlaylistTracksResult,
  NasSaveQuality,
  NasSaveSearchItem,
  NasSaveSearchResult,
  NasSaveStatusData,
  NasSaveStatusSnapshot,
  NasSaveTrackOutcome,
} from '@shared/types'
import { FnMusicClient } from './api/client'
import { MANUAL_SAVE_EP } from './api/endpoints'
import { FnMusicApiError } from './api/envelope'

const CSRF_HEADER = { 'x-fnmusic-save': '1' } as const
const RETRYABLE_STATUS = new Set([501, 502, 503])
const RETRY_DELAY_MS = 800
const MAX_RETRIES = 2
const VALID_OVERRIDE_QUALITIES = new Set<NasSaveQuality>([
  'sky',
  'jymaster',
  'hires',
  'lossless',
  'exhigh',
])
const VALID_PLAYABLE = new Set<NasSavePlayableStatus>([
  'ok',
  'vip_required',
  'paid_album',
  'copyright',
  'trial',
  'unavailable',
])
const JOB_ID_RE = /^[0-9a-f]{48}$/
const FINGERPRINT_RE = /^[0-9a-f]{64}$/

type GatewayResponse = { status: number; contentType: string; json: unknown }
type Envelope = { ok?: unknown; code?: unknown; message?: unknown; data?: unknown }

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {}
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function asInt(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : fallback
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function looksUnauthenticated(res: GatewayResponse): boolean {
  if (res.status === 401 || (res.status >= 300 && res.status < 400)) return true
  if (!res.contentType.includes('json') || res.json === null) return true
  return false
}

function parseEnvelope(res: GatewayResponse): Envelope {
  return asRecord(res.json) as Envelope
}

function mapSearchItem(raw: unknown): NasSaveSearchItem | null {
  const r = asRecord(raw)
  const songId = asInt(r.song_id)
  if (songId <= 0) return null
  const playableRaw = asString(r.playable_status).trim().toLowerCase() as NasSavePlayableStatus
  return {
    songId,
    title: asString(r.title, '未知标题'),
    artist: asString(r.artist),
    album: asString(r.album),
    quality: asString(r.quality),
    maxQuality: asString(r.max_quality) || asString(r.quality),
    playableStatus: VALID_PLAYABLE.has(playableRaw) ? playableRaw : '',
    fee: asInt(r.fee),
    hasSq: r.has_sq === true,
    hasHr: r.has_hr === true,
    hasJm: r.has_jm === true,
    hasSky: r.has_sky === true,
    duration: asInt(r.duration),
  }
}

function mapPositionDetail(raw: unknown): NasSavePlaylistPositionDetail | null {
  if (raw === null || typeof raw !== 'object') return null
  const d = asRecord(raw)
  if (asString(d.status) !== 'published') return null
  return {
    status: 'published',
    title: asString(d.title),
    artist: asString(d.artist),
    album: asString(d.album),
    qualityActual: asString(d.quality_actual),
    qualityActualStatus: d.quality_actual_status === 'reported' ? 'reported' : 'unknown',
    format: asString(d.format, 'unknown'),
    coverStatus: asString(d.cover_status, 'unknown'),
    coverEmbedded: typeof d.cover_embedded === 'boolean' ? d.cover_embedded : null,
    lyricStatus: asString(d.lyric_status, 'unknown'),
    publishedSha256: asString(d.published_sha256),
    publishedSize: asInt(d.published_size),
  }
}

function mapJobSummary(raw: unknown): NasSavePlaylistJobSummary {
  const j = asRecord(raw)
  const countsRaw = asRecord(j.counts)
  const counts: Record<string, number> = {}
  for (const [k, v] of Object.entries(countsRaw)) {
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) {
      counts[k] = v
    }
  }
  return {
    jobId: asString(j.job_id),
    state: asString(j.state, 'queued'),
    positionsTotal: asInt(j.positions_total),
    counts,
    manifestSha256: asString(j.manifest_sha256),
  }
}

function mapPositionRow(raw: unknown, idx: number): NasSavePlaylistPositionRow {
  const r = asRecord(raw)
  const pos = asInt(r.position)
  return {
    position: pos > 0 ? pos : idx + 1,
    sourceId: typeof r.source_id === 'string' ? r.source_id : null,
    state: asString(r.state, 'unknown'),
    reason: typeof r.reason === 'string' ? r.reason : null,
    reasonMessage: asString(r.reason_message),
    cleanupPending: r.cleanup_pending === true,
    detail: mapPositionDetail(r.detail),
  }
}

function mapCloudBackfillState(raw: unknown): NasCloudBackfillState | null {
  if (raw === null || typeof raw !== 'object') return null
  const r = asRecord(raw)
  const rawStatuses = asRecord(r.items_status)
  const itemsStatus: Record<number, { state: 'saving' | 'saved' | 'conflict' | 'error'; text: string }> = {}
  for (const [k, v] of Object.entries(rawStatuses)) {
    const sid = Number(k)
    if (!Number.isSafeInteger(sid) || sid <= 0) continue
    const st = asRecord(v)
    const rawState = asString(st.state)
    const state =
      rawState === 'saving' || rawState === 'saved' || rawState === 'conflict' || rawState === 'error'
        ? rawState
        : 'error'
    itemsStatus[sid] = { state, text: asString(st.text) }
  }
  const pid = typeof r.playlist_id === 'number' && Number.isSafeInteger(r.playlist_id) ? r.playlist_id : null
  const csid =
    typeof r.current_song_id === 'number' && Number.isSafeInteger(r.current_song_id) ? r.current_song_id : null
  const qRaw = asString(r.quality, 'auto') as NasSaveQuality
  return {
    running: r.running === true,
    stopRequested: r.stop_requested === true,
    playlistId: pid,
    playlistName: asString(r.playlist_name),
    quality: VALID_OVERRIDE_QUALITIES.has(qRaw) || qRaw === 'auto' ? qRaw : 'auto',
    total: asInt(r.total),
    done: asInt(r.done),
    published: asInt(r.published),
    conflict: asInt(r.conflict),
    failed: asInt(r.failed),
    currentSongId: csid,
    currentSongTitle: asString(r.current_song_title),
    progressText: asString(r.progress_text),
    startedAt: typeof r.started_at === 'number' ? r.started_at : null,
    finishedAt: typeof r.finished_at === 'number' ? r.finished_at : null,
    itemsStatus,
  }
}

function mapCloudSyncState(raw: unknown): NasAutoSyncStateSnapshot {
  const r = asRecord(raw)
  const rawSubs = Array.isArray(r.subscriptions) ? r.subscriptions : []
  const subscriptions: NasAutoSyncSubscription[] = []
  for (const row of rawSubs) {
    const s = asRecord(row)
    const pid = asInt(s.playlist_id)
    if (pid <= 0) continue
    const ls = asString(s.last_status, 'idle')
    const lastStatus =
      ls === 'up-to-date' || ls === 'synced' || ls === 'error' || ls === 'idle' ? ls : 'idle'
    subscriptions.push({
      playlistId: pid,
      name: asString(s.name, `歌单 ${pid}`),
      lastFingerprint: typeof s.last_fingerprint === 'string' ? s.last_fingerprint : null,
      lastTrackCount: asInt(s.last_track_count),
      syncedCount: asInt(s.synced_count),
      lastCheckedAt: typeof s.last_checked_at === 'number' ? s.last_checked_at : null,
      lastSyncedAt: typeof s.last_synced_at === 'number' ? s.last_synced_at : null,
      lastStatus,
      lastMessage: asString(s.last_message),
    })
  }
  const rawLogs = Array.isArray(r.logs) ? r.logs : []
  return {
    enabled: r.enabled === true,
    intervalMin: Math.max(5, asInt(r.interval_min, 15)),
    running: r.running === true,
    activePlaylistId:
      typeof r.active_playlist_id === 'number' && Number.isSafeInteger(r.active_playlist_id)
        ? r.active_playlist_id
        : null,
    nextRunAt: typeof r.next_run_at === 'number' ? r.next_run_at : null,
    lastRunAt: typeof r.last_run_at === 'number' ? r.last_run_at : null,
    subscriptions,
    logs: rawLogs.filter((x): x is string => typeof x === 'string'),
    backfill: mapCloudBackfillState(r.backfill),
    cloudManaged: true,
  }
}

function mapNasMatch(raw: unknown): NasBackfillNasMatch | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const m = asRecord(raw)
  return {
    guid: asString(m.guid),
    title: asString(m.title),
    artists: asString(m.artists),
    album: asString(m.album),
    format: asString(m.format),
    bitDepth: asInt(m.bit_depth),
    sampleRate: asInt(m.sample_rate),
    bitrate: asInt(m.bitrate),
    path: asString(m.path),
  }
}

function mapBackfillScan(raw: unknown): NasBackfillScanResult {
  const r = asRecord(raw)
  const rawItems = Array.isArray(r.items) ? r.items : []
  const items: NasBackfillItem[] = []
  for (const row of rawItems) {
    const e = asRecord(row)
    const item = mapSearchItem(e.item)
    if (!item) continue
    const st = asString(e.status)
    const status = st === 'present' || st === 'missing' || st === 'unavailable' ? st : 'missing'
    items.push({
      item,
      status,
      reason: asString(e.reason),
      nasMatch: mapNasMatch(e.nas_match),
    })
  }
  return {
    playlistId: asString(r.playlist_id),
    total: asInt(r.total, items.length),
    truncated: r.truncated === true,
    nasLibraryTotal: asInt(r.nas_library_total),
    presentCount: asInt(r.present_count),
    missingCount: asInt(r.missing_count),
    unavailableCount: asInt(r.unavailable_count),
    items,
  }
}

export interface NasSaveService {
  status(): Promise<NasSaveStatusSnapshot>
  search(keyword: string): Promise<NasSaveSearchResult>
  saveTrack(songId: number, quality?: NasSaveQuality): Promise<NasSaveTrackOutcome>
  listPlaylists(): Promise<NasSavePlaylistOption[]>
  listPlaylistTracks(playlistId: number): Promise<NasSavePlaylistTracksResult>
  snapshotPlaylist(playlistId: number): Promise<NasSavePlaylistSnapshot>
  createPlaylistJob(playlistId: number, sourceFingerprint: string): Promise<NasSavePlaylistJobDetail>
  getPlaylistJob(jobId: string): Promise<NasSavePlaylistJobDetail>
  advancePlaylistJob(jobId: string): Promise<NasSavePlaylistAdvanceResult>
  cancelPlaylistJob(jobId: string): Promise<NasSavePlaylistJobSummary>
  cloudSyncState(): Promise<NasAutoSyncStateSnapshot>
  cloudSyncSetConfig(opts: { enabled?: boolean; intervalMin?: number }): Promise<NasAutoSyncStateSnapshot>
  cloudSyncSubscribe(opts: NasAutoSyncSubscribeOptions): Promise<NasAutoSyncStateSnapshot>
  cloudSyncUnsubscribe(playlistId: number): Promise<NasAutoSyncStateSnapshot>
  cloudSyncRunNow(playlistId?: number): Promise<NasAutoSyncStateSnapshot>
  cloudSyncClearLogs(): Promise<NasAutoSyncStateSnapshot>
  cloudBackfillScan(playlistId: number): Promise<NasBackfillScanResult>
  cloudBackfillStart(opts: NasCloudBackfillStartOptions): Promise<NasCloudBackfillStartResult>
  cloudBackfillStop(): Promise<NasAutoSyncStateSnapshot>
}

export function createNasSaveService(
  client: FnMusicClient,
  opts: { retryDelayMs?: number } = {}
): NasSaveService {
  const retryDelayMs = opts.retryDelayMs ?? RETRY_DELAY_MS

  async function requestWithRetry(
    method: 'GET' | 'POST',
    path: string,
    init: { params?: Record<string, string | number>; body?: unknown; retry?: boolean } = {}
  ): Promise<GatewayResponse> {
    let res = await client.appGatewayRequest(method, path, {
      params: init.params,
      body: init.body,
      headers: CSRF_HEADER,
    })
    if (!init.retry) return res
    for (let attempt = 0; attempt < MAX_RETRIES && RETRYABLE_STATUS.has(res.status); attempt++) {
      await sleep(retryDelayMs)
      res = await client.appGatewayRequest(method, path, {
        params: init.params,
        body: init.body,
        headers: CSRF_HEADER,
      })
    }
    return res
  }

  function ensureJsonEnvelope(res: GatewayResponse): Envelope {
    if (res.status === 404) {
      throw new FnMusicApiError(
        'server',
        'NAS 上的 fnmusic-ext 扩展尚未支持免登保存接口，请先升级扩展',
        null,
        404
      )
    }
    if (looksUnauthenticated(res)) {
      throw new FnMusicApiError(
        'server',
        '飞牛音乐登录会话已失效，请重新登录客户端后再保存到 NAS',
        null,
        res.status
      )
    }
    const env = parseEnvelope(res)
    if (res.status === 403 && asString(env.code) === 'forbidden') {
      throw new FnMusicApiError(
        'server',
        asString(env.message, '仅管理员账号可执行保存到 NAS'),
        null,
        403
      )
    }
    return env
  }

  function ensureOkEnvelope(res: GatewayResponse, fallbackMsg: string): Envelope {
    const env = ensureJsonEnvelope(res)
    if (res.status < 200 || res.status >= 300 || env.ok !== true) {
      throw new FnMusicApiError('server', asString(env.message, fallbackMsg), null, res.status)
    }
    return env
  }

  return {
    async status(): Promise<NasSaveStatusSnapshot> {
      const res = await requestWithRetry('GET', MANUAL_SAVE_EP.status, { retry: true })
      if (res.status === 404) {
        return {
          authState: 'error',
          message: 'NAS 上的 fnmusic-ext 扩展尚未升级免二次登录保存接口（HTTP 404）',
          status: null,
        }
      }
      if (looksUnauthenticated(res)) {
        const env = parseEnvelope(res)
        return {
          authState: 'auth-required',
          message: asString(env.message, '飞牛音乐登录会话已失效，请重新登录客户端'),
          status: null,
        }
      }
      const env = parseEnvelope(res)
      const code = asString(env.code)
      const data = asRecord(env.data)
      if (res.status === 403 && code === 'forbidden') {
        return {
          authState: 'forbidden',
          message: asString(env.message, '仅飞牛管理员账号可执行手动保存'),
          status: null,
        }
      }
      if (res.status === 403 || code === 'disabled' || (res.status >= 200 && res.status < 300 && env.ok === true && data.enabled !== true)) {
        return {
          authState: 'disabled',
          message: asString(env.message, '手动保存未启用，请在 fnmusic-ext 管理页开启或检查 .env 配置'),
          status: null,
        }
      }
      if (res.status >= 200 && res.status < 300 && env.ok === true) {
        const statusData: NasSaveStatusData = {
          enabled: data.enabled === true,
          targetDir: asString(data.target_dir),
          stagingDir: asString(data.staging_dir),
          qualityOrder: Array.isArray(data.quality_order)
            ? data.quality_order.filter((q): q is string => typeof q === 'string')
            : [],
          maxBytes: asInt(data.max_bytes),
        }
        return { authState: 'authorized', message: '手动保存已启用', status: statusData }
      }
      return {
        authState: 'error',
        message: asString(env.message, `无法读取手动保存状态（HTTP ${res.status}）`),
        status: null,
      }
    },

    async search(keyword: string): Promise<NasSaveSearchResult> {
      const clean = keyword.trim()
      if (!clean || clean.length > 120) {
        throw new FnMusicApiError('server', '搜索关键词必须是 1-120 个字符')
      }
      const res = await requestWithRetry('GET', MANUAL_SAVE_EP.search, {
        params: { keyword: clean },
        retry: true,
      })
      const env = ensureOkEnvelope(res, '搜索网易云曲目失败')
      const data = asRecord(env.data)
      const itemsRaw = Array.isArray(data.items) ? data.items : []
      return {
        items: itemsRaw.map(mapSearchItem).filter((item): item is NasSaveSearchItem => item !== null),
        keyword: asString(data.keyword, clean),
        limit: asInt(data.limit, itemsRaw.length),
      }
    },

    async saveTrack(songId: number, quality?: NasSaveQuality): Promise<NasSaveTrackOutcome> {
      if (!Number.isSafeInteger(songId) || songId <= 0) {
        throw new FnMusicApiError('server', 'song_id 必须是正整数')
      }
      const body: Record<string, unknown> = { song_id: songId }
      if (quality && quality !== 'auto') {
        if (!VALID_OVERRIDE_QUALITIES.has(quality)) {
          throw new FnMusicApiError('server', `无效的音质参数: ${quality}`)
        }
        body.quality = quality
      }
      const res = await requestWithRetry('POST', MANUAL_SAVE_EP.track, { body, retry: true })
      const env = ensureJsonEnvelope(res)
      const code = asString(env.code, res.status >= 200 && res.status < 300 ? 'ok' : 'internal')
      const ok = env.ok === true && code === 'ok'
      const d = asRecord(env.data)
      const statusRaw = asString(d.status)
      return {
        ok,
        code,
        message: asString(env.message),
        status: statusRaw === 'published' || statusRaw === 'conflict' ? statusRaw : '',
        songId: asInt(d.song_id, songId),
        title: asString(d.title),
        artist: asString(d.artist),
        album: asString(d.album),
        qualityRequested: asString(d.quality_requested),
        qualityActual: asString(d.quality_actual),
        qualityActualStatus: d.quality_actual_status === 'reported' ? 'reported' : 'unknown',
        qualityFallback: d.quality_fallback === true,
        format: asString(d.format),
        basename: asString(d.basename),
        targetDir: asString(d.target_dir),
        size: asInt(d.size),
        br: asInt(d.br),
        sr: asInt(d.sr),
        coverStatus: asString(d.cover_status, 'unavailable'),
        coverError: asString(d.cover_error),
        lyricStatus: asString(d.lyric_status, 'unavailable'),
        artistStatus: asString(d.artist_status, 'unavailable'),
        lyricistStatus: asString(d.lyricist_status, 'unavailable'),
        composerStatus: asString(d.composer_status, 'unavailable'),
        lyricist: asString(d.lyricist),
        composer: asString(d.composer),
      }
    },

    async listPlaylists(): Promise<NasSavePlaylistOption[]> {
      const res = await requestWithRetry('GET', MANUAL_SAVE_EP.playlists)
      const env = ensureOkEnvelope(res, '读取网易云歌单列表失败')
      const data = asRecord(env.data)
      const list = Array.isArray(data.playlists) ? data.playlists : []
      return list
        .map((row) => {
          const r = asRecord(row)
          const playlistId = asInt(r.playlist_id)
          if (playlistId <= 0) return null
          return {
            playlistId,
            name: asString(r.name, '未命名歌单'),
            trackCount: asInt(r.track_count),
          }
        })
        .filter((item): item is NasSavePlaylistOption => item !== null)
    },

    async listPlaylistTracks(playlistId: number): Promise<NasSavePlaylistTracksResult> {
      if (!Number.isSafeInteger(playlistId) || playlistId <= 0) {
        throw new FnMusicApiError('server', '歌单 ID 必须是正整数')
      }
      const res = await requestWithRetry('GET', MANUAL_SAVE_EP.playlistTracks, {
        params: { playlist_id: playlistId },
      })
      const env = ensureOkEnvelope(res, '展开歌单曲目失败')
      const data = asRecord(env.data)
      const rawTracks = Array.isArray(data.tracks) ? data.tracks : []
      const tracks = rawTracks
        .map(mapSearchItem)
        .filter((item): item is NasSaveSearchItem => item !== null)
      return {
        tracks,
        total: asInt(data.total, tracks.length),
        truncated: data.truncated === true,
      }
    },

    async snapshotPlaylist(playlistId: number): Promise<NasSavePlaylistSnapshot> {
      if (!Number.isSafeInteger(playlistId) || playlistId <= 0) {
        throw new FnMusicApiError('server', '歌单 ID 必须是正整数')
      }
      const res = await requestWithRetry('GET', MANUAL_SAVE_EP.playlistSnapshot, {
        params: { playlist_id: playlistId },
      })
      const env = ensureOkEnvelope(res, '读取歌单快照失败')
      const d = asRecord(env.data)
      const fp = asString(d.source_fingerprint)
      if (d.enumeration_complete !== true || !FINGERPRINT_RE.test(fp)) {
        throw new FnMusicApiError('server', '歌单成员清单不完整，暂不支持创建整单任务', null, res.status)
      }
      return {
        playlistId: asInt(d.playlist_id, playlistId),
        trackCount: asInt(d.track_count),
        positionCount: asInt(d.position_count),
        duplicatePositionCount: asInt(d.duplicate_position_count),
        enumerationComplete: true,
        sourceFingerprint: fp,
      }
    },

    async createPlaylistJob(playlistId: number, sourceFingerprint: string): Promise<NasSavePlaylistJobDetail> {
      if (!Number.isSafeInteger(playlistId) || playlistId <= 0) {
        throw new FnMusicApiError('server', '歌单 ID 必须是正整数')
      }
      if (!FINGERPRINT_RE.test(sourceFingerprint)) {
        throw new FnMusicApiError('server', '快照指纹无效，请重新读取歌单快照')
      }
      const res = await requestWithRetry('POST', MANUAL_SAVE_EP.playlistJobs, {
        body: { playlist_id: playlistId, source_fingerprint: sourceFingerprint },
      })
      const env = ensureOkEnvelope(res, '创建整单保存任务失败')
      const data = asRecord(env.data)
      const job = mapJobSummary(data.job)
      if (!JOB_ID_RE.test(job.jobId)) {
        throw new FnMusicApiError('server', '创建任务返回无效 jobId')
      }
      return { job, positions: [] }
    },

    async getPlaylistJob(jobId: string): Promise<NasSavePlaylistJobDetail> {
      if (!JOB_ID_RE.test(jobId)) {
        throw new FnMusicApiError('server', '任务 ID 无效')
      }
      const res = await requestWithRetry('GET', MANUAL_SAVE_EP.playlistJob, {
        params: { job_id: jobId },
      })
      const env = ensureOkEnvelope(res, '读取歌单保存任务失败')
      const data = asRecord(env.data)
      const positionsRaw = Array.isArray(data.positions) ? data.positions : []
      return {
        job: mapJobSummary(data.job),
        positions: positionsRaw.map((row, idx) => mapPositionRow(row, idx)),
      }
    },

    async advancePlaylistJob(jobId: string): Promise<NasSavePlaylistAdvanceResult> {
      if (!JOB_ID_RE.test(jobId)) {
        throw new FnMusicApiError('server', '任务 ID 无效')
      }
      const res = await requestWithRetry('POST', MANUAL_SAVE_EP.playlistAdvance, {
        body: { job_id: jobId },
      })
      if (res.status === 409) {
        const env = parseEnvelope(res)
        if (asString(env.code) === 'busy') {
          throw new FnMusicApiError('server', asString(env.message, '已有保存任务进行中'), null, 409)
        }
      }
      const env = ensureOkEnvelope(res, '推进歌单保存任务失败')
      const data = asRecord(env.data)
      const r = asRecord(data.run)
      const disp = asString(r.disposition)
      const run: NasSavePlaylistRunReport = {
        status: asString(r.status),
        disposition: disp === 'continue' || disp === 'abort' ? disp : 'freeze',
        position: typeof r.position === 'number' && Number.isSafeInteger(r.position) ? r.position : null,
        outcome: typeof r.outcome === 'string' ? r.outcome : null,
        reason: typeof r.reason === 'string' ? r.reason : null,
        detail: mapPositionDetail(r.detail),
      }
      return { run, job: mapJobSummary(data.job) }
    },

    async cancelPlaylistJob(jobId: string): Promise<NasSavePlaylistJobSummary> {
      if (!JOB_ID_RE.test(jobId)) {
        throw new FnMusicApiError('server', '任务 ID 无效')
      }
      const res = await requestWithRetry('POST', MANUAL_SAVE_EP.playlistCancel, {
        body: { job_id: jobId },
      })
      const env = ensureOkEnvelope(res, '取消歌单保存任务失败')
      const data = asRecord(env.data)
      return mapJobSummary(data.job)
    },

    async cloudSyncState(): Promise<NasAutoSyncStateSnapshot> {
      const res = await requestWithRetry('GET', MANUAL_SAVE_EP.cloudSyncState)
      const env = ensureOkEnvelope(res, '获取 NAS 云端同步状态失败')
      return mapCloudSyncState(env.data)
    },

    async cloudSyncSetConfig(opts): Promise<NasAutoSyncStateSnapshot> {
      const body: Record<string, unknown> = {}
      if (typeof opts.enabled === 'boolean') body.enabled = opts.enabled
      if (typeof opts.intervalMin === 'number') body.interval_min = Math.round(opts.intervalMin)
      const res = await requestWithRetry('POST', MANUAL_SAVE_EP.cloudSyncConfig, { body })
      const env = ensureOkEnvelope(res, '更新 NAS 云端同步配置失败')
      return mapCloudSyncState(env.data)
    },

    async cloudSyncSubscribe(opts): Promise<NasAutoSyncStateSnapshot> {
      if (!Number.isSafeInteger(opts.playlistId) || opts.playlistId <= 0) {
        throw new FnMusicApiError('server', '歌单 ID 必须是正整数')
      }
      const body: Record<string, unknown> = {
        playlist_id: opts.playlistId,
        baseline_only: opts.baselineOnly !== false,
      }
      if (opts.name) body.name = opts.name
      const res = await requestWithRetry('POST', MANUAL_SAVE_EP.cloudSyncSubscribe, { body })
      const env = ensureOkEnvelope(res, '订阅 NAS 云端自动同步失败')
      return mapCloudSyncState(env.data)
    },

    async cloudSyncUnsubscribe(playlistId: number): Promise<NasAutoSyncStateSnapshot> {
      if (!Number.isSafeInteger(playlistId) || playlistId <= 0) {
        throw new FnMusicApiError('server', '歌单 ID 必须是正整数')
      }
      const res = await requestWithRetry('POST', MANUAL_SAVE_EP.cloudSyncUnsubscribe, {
        body: { playlist_id: playlistId },
      })
      const env = ensureOkEnvelope(res, '取消云端订阅失败')
      return mapCloudSyncState(env.data)
    },

    async cloudSyncRunNow(playlistId?: number): Promise<NasAutoSyncStateSnapshot> {
      const body: Record<string, unknown> = {}
      if (playlistId !== undefined) body.playlist_id = playlistId
      const res = await requestWithRetry('POST', MANUAL_SAVE_EP.cloudSyncRun, { body })
      const env = ensureOkEnvelope(res, '触发 NAS 云端同步失败')
      return mapCloudSyncState(env.data)
    },

    async cloudSyncClearLogs(): Promise<NasAutoSyncStateSnapshot> {
      const res = await requestWithRetry('POST', MANUAL_SAVE_EP.cloudSyncClearLogs, { body: {} })
      const env = ensureOkEnvelope(res, '清空云端日志失败')
      return mapCloudSyncState(env.data)
    },

    async cloudBackfillScan(playlistId: number): Promise<NasBackfillScanResult> {
      if (!Number.isSafeInteger(playlistId) || playlistId <= 0) {
        throw new FnMusicApiError('server', '歌单 ID 必须是正整数')
      }
      const res = await requestWithRetry('GET', MANUAL_SAVE_EP.cloudBackfillScan, {
        params: { playlist_id: playlistId },
      })
      const env = ensureOkEnvelope(res, 'NAS 云端扫描歌单补全失败')
      return mapBackfillScan(env.data)
    },

    async cloudBackfillStart(opts): Promise<NasCloudBackfillStartResult> {
      if (!Number.isSafeInteger(opts.playlistId) || opts.playlistId <= 0) {
        throw new FnMusicApiError('server', '歌单 ID 必须是正整数')
      }
      const body: Record<string, unknown> = {
        playlist_id: opts.playlistId,
        quality: opts.quality || 'auto',
      }
      if (opts.playlistName) body.playlist_name = opts.playlistName
      if (opts.qualityMap && Object.keys(opts.qualityMap).length > 0) body.quality_map = opts.qualityMap
      if (opts.songIds && opts.songIds.length > 0) body.song_ids = opts.songIds
      const res = await requestWithRetry('POST', MANUAL_SAVE_EP.cloudBackfillStart, { body })
      const env = parseEnvelope(res)
      if (
        (res.status === 200 || res.status === 409) &&
        env.ok === false &&
        env.code === 'busy' &&
        env.data !== null &&
        typeof env.data === 'object' &&
        !Array.isArray(env.data)
      ) {
        return {
          started: false,
          code: 'busy',
          message: asString(env.message, 'NAS 后台已有补全任务正在执行'),
          state: mapCloudSyncState(env.data),
        }
      }
      const okEnv = ensureOkEnvelope(res, '启动 NAS 云端补全失败')
      const d = asRecord(okEnv.data)
      return {
        started: d.started === true,
        code: asString(d.code, 'ok'),
        message: asString(d.message),
        state: mapCloudSyncState(d.state),
      }
    },

    async cloudBackfillStop(): Promise<NasAutoSyncStateSnapshot> {
      const res = await requestWithRetry('POST', MANUAL_SAVE_EP.cloudBackfillStop, { body: {} })
      const env = ensureOkEnvelope(res, '停止 NAS 云端补全失败')
      return mapCloudSyncState(env.data)
    },
  }
}
