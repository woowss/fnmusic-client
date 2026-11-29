import { useEffect, useState, type FormEvent } from 'react'
import type {
  NasSavePlaylistJobSummary,
  NasSaveQuality,
  NasSaveSearchItem,
  NasSaveTrackOutcome,
} from '@shared/types'
import { isNasSaveJobTerminal, useNasSaveStore } from '../stores/nasSaveStore'

const QUALITY_LABELS: Record<string, string> = {
  auto: '跟随全局策略',
  sky: '沉浸环绕声',
  jymaster: '超清母带',
  hires: 'Hi-Res',
  lossless: '无损 FLAC',
  exhigh: '极高 320k',
  higher: '较高 192k',
  standard: '标准 128k',
}

const QUALITY_SHORT_LABELS: Record<string, string> = {
  sky: '沉浸环绕声',
  jymaster: '超清母带',
  hires: 'Hi-Res',
  lossless: '无损 FLAC',
  exhigh: '极高 320k',
  higher: '较高 192k',
  standard: '标准 128k',
}

const JOB_STATE_LABELS: Record<string, string> = {
  queued: '待开始',
  running: '进行中',
  completed: '已完成',
  completed_bytes_reported: '已完成',
  completed_with_issues: '已完成（含部分异常）',
  partial: '部分完成',
  reconciliation_required: '需要核对结果',
  paused: '已暂停',
  cancelling: '正在取消',
  cancelled: '已取消',
  failed: '执行失败',
}

const COVER_STATUS_LABELS: Record<string, string> = {
  embedded: '封面已嵌入',
  preserved: '源封面已保留',
  unavailable: '音源未提供封面',
  unsupported: '格式不支持嵌封面',
  error: '封面嵌入失败',
  not_attempted: '未处理封面',
}

const LYRIC_STATUS_LABELS: Record<string, string> = {
  published: 'LRC 歌词已保存',
  unavailable: '无可用歌词',
  error: '歌词保存失败',
  conflict: '同名 LRC 已存在未覆盖',
  not_attempted: '未处理歌词',
  unknown: '歌词状态待核对',
}

const POSITION_STATE_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '保存中',
  published: '已保存',
  published_cleanup_pending: '已保存（清理中）',
  conflict: '已存在跳过',
  failed: '失败',
  rejected: '未通过校验',
  cancelled: '已取消',
  commit_unknown: '结果未知',
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '--:--'
  const totalSec = Math.floor(ms / 1000)
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatClockTime(ts: number | null): string {
  if (!ts || !Number.isFinite(ts)) return '—'
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

const AUTO_SYNC_STATUS_LABELS: Record<string, { text: string; cls: string }> = {
  idle: { text: '待检查', cls: '' },
  'up-to-date': { text: '已是最新', cls: 'nas-pos-badge--conflict' },
  synced: { text: '已同步新增', cls: 'nas-pos-badge--published' },
  error: { text: '检查异常', cls: 'nas-pos-badge--failed' },
}

function playableBadge(item: NasSaveSearchItem): { text: string; tone: 'warn' | 'err' | 'dim' } | null {
  if (item.playableStatus === 'vip_required') return { text: '需黑胶 VIP', tone: 'warn' }
  if (item.playableStatus === 'paid_album') return { text: '需数字专辑', tone: 'warn' }
  if (item.playableStatus === 'copyright') return { text: '暂无版权', tone: 'err' }
  if (item.playableStatus === 'trial') return { text: '仅试听', tone: 'warn' }
  if (item.playableStatus === 'unavailable') return { text: '不可用', tone: 'err' }
  if (item.fee === 1 && item.playableStatus !== 'ok') return { text: 'VIP 曲目', tone: 'dim' }
  return null
}

function qualityOptionsFor(item: NasSaveSearchItem): { value: NasSaveQuality; label: string }[] {
  const maxQ = (item.maxQuality || item.quality || '').trim().toLowerCase()
  const opts: { value: NasSaveQuality; label: string }[] = [
    { value: 'auto', label: '跟随全局' },
  ]
  if (item.hasSky || maxQ === 'sky') opts.push({ value: 'sky', label: '沉浸环绕声' })
  opts.push(
    { value: 'jymaster', label: '超清母带' },
    { value: 'hires', label: 'Hi-Res' },
    { value: 'lossless', label: '无损 FLAC' },
    { value: 'exhigh', label: '极高 320k' },
  )
  return opts
}

function OutcomeBanner({ outcome }: { outcome: NasSaveTrackOutcome }) {
  if (outcome.code === 'conflict') {
    return (
      <div className="nas-outcome nas-outcome--conflict">
        <span className="nas-outcome-title">NAS 曲库已存在同名文件，已安全跳过未覆盖</span>
        {outcome.basename && <span className="nas-outcome-meta">{outcome.basename}</span>}
      </div>
    )
  }
  if (!outcome.ok) {
    return (
      <div className="nas-outcome nas-outcome--error">
        <span>保存失败：{outcome.message || '未知错误'}</span>
      </div>
    )
  }
  const bits: string[] = []
  if (outcome.qualityActualStatus === 'reported' && outcome.qualityActual) {
    bits.push(QUALITY_SHORT_LABELS[outcome.qualityActual] || outcome.qualityActual)
  }
  if (outcome.format) bits.push(outcome.format.toUpperCase())
  if (outcome.br > 0) bits.push(`${Math.round(outcome.br / 1000)} kbps`)
  if (outcome.sr > 0) bits.push(`${Number((outcome.sr / 1000).toFixed(1))} kHz`)
  const sizeText = formatBytes(outcome.size)
  if (sizeText) bits.push(sizeText)
  if (outcome.coverStatus) bits.push(COVER_STATUS_LABELS[outcome.coverStatus] ?? outcome.coverStatus)
  if (outcome.lyricStatus) bits.push(LYRIC_STATUS_LABELS[outcome.lyricStatus] ?? outcome.lyricStatus)

  return (
    <div className="nas-outcome nas-outcome--ok">
      <div className="nas-outcome-top">
        <span className="nas-outcome-title">已发布到 NAS 曲库</span>
        <span className="nas-outcome-chips">{bits.join(' · ')}</span>
      </div>
      {(outcome.basename || outcome.targetDir) && (
        <div className="nas-outcome-path" title={outcome.targetDir}>
          {outcome.targetDir ? `${outcome.targetDir} / ` : ''}
          {outcome.basename}
        </div>
      )}
    </div>
  )
}

function jobStats(job: NasSavePlaylistJobSummary) {
  const counts = job.counts || {}
  const c = (k: string) => (typeof counts[k] === 'number' && counts[k] > 0 ? counts[k] : 0)
  const published = c('published') + c('published_cleanup_pending')
  const conflict = c('conflict')
  const failed = c('failed') + c('rejected')
  const queued = c('queued')
  const running = c('running')
  const cancelled = c('cancelled')
  const total = job.positionsTotal > 0 ? job.positionsTotal : published + conflict + failed + queued + running + cancelled
  const done = Math.max(0, total - queued - running)
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
  return { total, done, published, conflict, failed, queued, running, cancelled, pct }
}

export function NasSaveView() {
  const status = useNasSaveStore((s) => s.status)
  const statusLoading = useNasSaveStore((s) => s.statusLoading)
  const authorizing = useNasSaveStore((s) => s.authorizing)
  const tab = useNasSaveStore((s) => s.tab)
  const keyword = useNasSaveStore((s) => s.keyword)
  const searching = useNasSaveStore((s) => s.searching)
  const searchError = useNasSaveStore((s) => s.searchError)
  const searchSubmitted = useNasSaveStore((s) => s.searchSubmitted)
  const items = useNasSaveStore((s) => s.items)
  const selectedQualities = useNasSaveStore((s) => s.selectedQualities)
  const savingSongIds = useNasSaveStore((s) => s.savingSongIds)
  const trackOutcomes = useNasSaveStore((s) => s.trackOutcomes)
  const trackErrors = useNasSaveStore((s) => s.trackErrors)

  const playlists = useNasSaveStore((s) => s.playlists)
  const playlistsLoading = useNasSaveStore((s) => s.playlistsLoading)
  const playlistsError = useNasSaveStore((s) => s.playlistsError)
  const selectedPlaylistId = useNasSaveStore((s) => s.selectedPlaylistId)
  const customPlaylistInput = useNasSaveStore((s) => s.customPlaylistInput)

  const previewTracks = useNasSaveStore((s) => s.previewTracks)
  const previewTotal = useNasSaveStore((s) => s.previewTotal)
  const previewTruncated = useNasSaveStore((s) => s.previewTruncated)
  const previewLoading = useNasSaveStore((s) => s.previewLoading)
  const previewError = useNasSaveStore((s) => s.previewError)
  const selectedTrackIds = useNasSaveStore((s) => s.selectedTrackIds)
  const batchRunning = useNasSaveStore((s) => s.batchRunning)
  const batchStatus = useNasSaveStore((s) => s.batchStatus)
  const batchTrackStates = useNasSaveStore((s) => s.batchTrackStates)

  const snapshot = useNasSaveStore((s) => s.snapshot)
  const snapshotLoading = useNasSaveStore((s) => s.snapshotLoading)
  const snapshotMessage = useNasSaveStore((s) => s.snapshotMessage)
  const job = useNasSaveStore((s) => s.job)
  const positions = useNasSaveStore((s) => s.positions)
  const jobMessage = useNasSaveStore((s) => s.jobMessage)
  const advancing = useNasSaveStore((s) => s.advancing)
  const autoSync = useNasSaveStore((s) => s.autoSync)
  const autoSyncBusy = useNasSaveStore((s) => s.autoSyncBusy)
  const backfillScanning = useNasSaveStore((s) => s.backfillScanning)
  const backfillError = useNasSaveStore((s) => s.backfillError)
  const backfillResult = useNasSaveStore((s) => s.backfillResult)
  const backfillFilter = useNasSaveStore((s) => s.backfillFilter)
  const backfillDefaultQuality = useNasSaveStore((s) => s.backfillDefaultQuality)
  const backfillRunning = useNasSaveStore((s) => s.backfillRunning)
  const backfillProgress = useNasSaveStore((s) => s.backfillProgress)
  const backfillTrackStates = useNasSaveStore((s) => s.backfillTrackStates)

  const setTab = useNasSaveStore((s) => s.setTab)
  const setKeyword = useNasSaveStore((s) => s.setKeyword)
  const setTrackQuality = useNasSaveStore((s) => s.setTrackQuality)
  const setSelectedPlaylistId = useNasSaveStore((s) => s.setSelectedPlaylistId)
  const setCustomPlaylistInput = useNasSaveStore((s) => s.setCustomPlaylistInput)
  const toggleTrackSelection = useNasSaveStore((s) => s.toggleTrackSelection)
  const selectAllPreviewTracks = useNasSaveStore((s) => s.selectAllPreviewTracks)
  const loadStatus = useNasSaveStore((s) => s.loadStatus)
  const search = useNasSaveStore((s) => s.search)
  const saveTrack = useNasSaveStore((s) => s.saveTrack)
  const loadPlaylists = useNasSaveStore((s) => s.loadPlaylists)
  const loadPlaylistTracks = useNasSaveStore((s) => s.loadPlaylistTracks)
  const readPlaylistSnapshot = useNasSaveStore((s) => s.readPlaylistSnapshot)
  const startPlaylistJob = useNasSaveStore((s) => s.startPlaylistJob)
  const stopAdvanceLoop = useNasSaveStore((s) => s.stopAdvanceLoop)
  const cancelPlaylistJob = useNasSaveStore((s) => s.cancelPlaylistJob)
  const saveSelectedPlaylistTracks = useNasSaveStore((s) => s.saveSelectedPlaylistTracks)
  const stopBatchSave = useNasSaveStore((s) => s.stopBatchSave)
  const loadAutoSyncState = useNasSaveStore((s) => s.loadAutoSyncState)
  const setAutoSyncConfig = useNasSaveStore((s) => s.setAutoSyncConfig)
  const subscribeCurrentAutoSync = useNasSaveStore((s) => s.subscribeCurrentAutoSync)
  const unsubscribeAutoSync = useNasSaveStore((s) => s.unsubscribeAutoSync)
  const runAutoSyncNow = useNasSaveStore((s) => s.runAutoSyncNow)
  const clearAutoSyncLogs = useNasSaveStore((s) => s.clearAutoSyncLogs)
  const setBackfillFilter = useNasSaveStore((s) => s.setBackfillFilter)
  const setBackfillDefaultQuality = useNasSaveStore((s) => s.setBackfillDefaultQuality)
  const scanPlaylistBackfill = useNasSaveStore((s) => s.scanPlaylistBackfill)
  const runBackfillMissing = useNasSaveStore((s) => s.runBackfillMissing)
  const stopBackfillMissing = useNasSaveStore((s) => s.stopBackfillMissing)

  useEffect(() => {
    void loadStatus({ loadPlaylists: true })
    void loadAutoSyncState()
  }, [loadStatus, loadAutoSyncState])

  const cloudBusy = Boolean(autoSync?.running || backfillRunning)
  useEffect(() => {
    if (!status || status.authState !== 'authorized' || !cloudBusy) return
    const timer = window.setInterval(() => {
      void loadAutoSyncState()
    }, 2500)
    return () => window.clearInterval(timer)
  }, [status, cloudBusy, loadAutoSyncState])

  const authorized = status?.authState === 'authorized' && status.status?.enabled === true
  const needsAuth = status?.authState === 'auth-required' || status?.authState === 'forbidden'
  const selectedCount = previewTracks.reduce((acc, t) => acc + (selectedTrackIds[t.songId] ? 1 : 0), 0)
  const [showAllPositions, setShowAllPositions] = useState(false)

  const handleSearchSubmit = (e: FormEvent): void => {
    e.preventDefault()
    void search()
  }

  return (
    <div className="nas-view">
      <header className="view-header view-header--hero nas-hero">
        <div className="view-hero-art view-hero-art--nas" aria-hidden="true">
          <svg viewBox="0 0 48 48">
            <path
              d="M15 33h19a8 8 0 0 0 1.4-15.9A11 11 0 0 0 14 14.5 9 9 0 0 0 15 33Zm9-11v12m0 0-4.5-4.5M24 34l4.5-4.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
        <div className="view-header-text">
          <h2>网易云下载到 NAS</h2>
          <span className="view-subtitle">
            搜网易云歌曲或解析歌单，由 NAS 插件直接下载高音质音频并自动写入标签、内嵌封面与同名 LRC 歌词
          </span>
          {authorized && status?.status && (
            <div className="nas-hero-meta">
              <span className="nas-status-pill nas-status-pill--ok">
                <i aria-hidden="true" />
                引擎已连接
              </span>
              {status.status.targetDir && (
                <span className="nas-path-pill" title={status.status.targetDir}>
                  目标目录：{status.status.targetDir}
                </span>
              )}
              {status.status.qualityOrder.length > 0 && (
                <span className="nas-ladder-pill">
                  音质阶梯：
                  {status.status.qualityOrder
                    .map((q) => QUALITY_SHORT_LABELS[q] || q)
                    .join(' → ')}
                </span>
              )}
            </div>
          )}
        </div>
        <button
          type="button"
          className="nas-btn-ghost"
          onClick={() => void loadStatus({ loadPlaylists: true })}
          disabled={statusLoading || authorizing}
        >
          {statusLoading ? '检测中…' : '刷新状态'}
        </button>
      </header>

      {needsAuth && (
        <section className="nas-auth-banner" role="region" aria-label="飞牛管理员权限状态">
          <div className="nas-auth-copy">
            <strong>
              {status?.authState === 'forbidden' ? '当前账号无权保存到 NAS' : '需要有效飞牛管理员登录态'}
            </strong>
            <p>
              {status?.authState === 'forbidden'
                ? `${status?.message || '当前账号不是飞牛管理员，无法将网易云歌曲写入 NAS 曲库。'}`
                : `已直接复用当前飞牛音乐管理员会话（无需再登录飞牛桌面）；若会话题示失效（${status?.message || '请重试'}），可点击右侧重试或重新登录客户端。`}
            </p>
          </div>
          <div className="nas-auth-actions">
            <button
              type="button"
              className="nas-btn-primary"
              onClick={() => void loadStatus({ loadPlaylists: true })}
              disabled={statusLoading || authorizing}
            >
              {statusLoading ? '检测中…' : '重新检测状态'}
            </button>
          </div>
        </section>
      )}

      {status && !needsAuth && !authorized && (
        <section className="nas-auth-banner nas-auth-banner--warn" role="alert">
          <div className="nas-auth-copy">
            <strong>{status.authState === 'disabled' ? '插件手动保存功能未开启' : '暂时无法连接保存引擎'}</strong>
            <p>{status.message}</p>
          </div>
          <div className="nas-auth-actions">
            <button
              type="button"
              className="nas-btn-ghost"
              onClick={() => void loadStatus({ loadPlaylists: true })}
              disabled={statusLoading || authorizing}
            >
              {statusLoading ? '检测中…' : '刷新状态'}
            </button>
          </div>
        </section>
      )}

      <div className="nas-tabs" role="tablist" aria-label="网易云保存到 NAS 模式">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'search'}
          className={`nas-tab${tab === 'search' ? ' nas-tab--active' : ''}`}
          onClick={() => setTab('search')}
        >
          搜歌保存到 NAS
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'playlist'}
          className={`nas-tab${tab === 'playlist' ? ' nas-tab--active' : ''}`}
          onClick={() => {
            setTab('playlist')
            if (authorized && playlists.length === 0 && !playlistsLoading) {
              void loadPlaylists()
            }
          }}
        >
          歌单批量入库
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'backfill'}
          className={`nas-tab${tab === 'backfill' ? ' nas-tab--active' : ''}`}
          onClick={() => {
            setTab('backfill')
            if (authorized && playlists.length === 0 && !playlistsLoading) {
              void loadPlaylists()
            }
          }}
        >
          歌单补全
        </button>
      </div>

      {tab === 'search' && (
        <section className="nas-panel nas-tab-stage" key="search" aria-label="搜歌保存到 NAS">
          <form className="nas-search-bar" onSubmit={handleSearchSubmit}>
            <input
              type="search"
              className="nas-input nas-search-input"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="输入网易云歌名、歌手或歌曲 ID，回车搜索…"
              aria-label="网易云搜索关键词"
              disabled={!authorized}
            />
            <button
              type="submit"
              className="nas-btn-primary"
              disabled={!authorized || searching || !keyword.trim()}
            >
              {searching ? '搜索中…' : '搜索曲目'}
            </button>
          </form>

          {searchError && (
            <div className="view-error-banner" role="alert">
              {searchError}
            </div>
          )}

          {!searching && searchSubmitted && !searchError && items.length === 0 && (
            <div className="nas-empty">没有找到匹配的网易云曲目，试试更换关键词或歌曲 ID。</div>
          )}

          {!searchSubmitted && items.length === 0 && (
            <div className="nas-empty">
              输入想要下载的歌名或歌手，插件会检索网易云最高可用音质并直接保存至 NAS 曲库（不覆盖已有同名文件）。
            </div>
          )}

          {items.length > 0 && (
            <div className="nas-result-list">
              {items.map((item) => {
                const saving = savingSongIds[item.songId] === true
                const outcome = trackOutcomes[item.songId]
                const err = trackErrors[item.songId]
                const pBadge = playableBadge(item)
                const rawMax = (item.maxQuality || item.quality || '').trim().toLowerCase()
                const qBadge = QUALITY_SHORT_LABELS[rawMax] || QUALITY_LABELS[rawMax] || rawMax
                const selectedQ = selectedQualities[item.songId] ?? 'auto'
                const opts = qualityOptionsFor(item)
                const isSaved = outcome?.ok === true

                return (
                  <div className="nas-track-card" key={item.songId}>
                    <div className="nas-track-row">
                      <div className="nas-track-main">
                        <div className="nas-track-title-line">
                          <span className="nas-track-title">{item.title}</span>
                          {qBadge && (
                            <span
                              className={`nas-q-badge${
                                /^(sky|jymaster|hires|lossless)$/.test(rawMax)
                                  ? ' nas-q-badge--hires'
                                  : ''
                              }`}
                            >
                              {qBadge}
                            </span>
                          )}
                          {pBadge && (
                            <span className={`nas-p-badge nas-p-badge--${pBadge.tone}`}>
                              {pBadge.text}
                            </span>
                          )}
                        </div>
                        <div className="nas-track-sub">
                          <span>{item.artist || '未知歌手'}</span>
                          {item.album && (
                            <>
                              <span className="nas-dot">·</span>
                              <span>{item.album}</span>
                            </>
                          )}
                          <span className="nas-dot">·</span>
                          <span>{formatDuration(item.duration)}</span>
                        </div>
                      </div>

                      <div className="nas-track-controls">
                        <select
                          className="nas-select"
                          value={selectedQ}
                          disabled={saving || !authorized}
                          aria-label={`选择 ${item.title} 的保存音质`}
                          onChange={(e) => setTrackQuality(item.songId, e.target.value as NasSaveQuality)}
                        >
                          {opts.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className={`nas-btn-save${isSaved ? ' nas-btn-save--done' : ''}`}
                          disabled={saving || !authorized}
                          onClick={() => void saveTrack(item.songId, selectedQ)}
                        >
                          {saving ? '保存中…' : isSaved ? '再次保存' : '保存到 NAS'}
                        </button>
                      </div>
                    </div>

                    {outcome && <OutcomeBanner outcome={outcome} />}
                    {!outcome && err && (
                      <div className="nas-outcome nas-outcome--error">
                        <span>{err}</span>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      )}

      {tab === 'playlist' && (
        <section className="nas-panel nas-tab-stage" key="playlist" aria-label="歌单批量保存到 NAS">
          <div className="nas-playlist-picker">
            <div className="nas-picker-row">
              <label className="nas-field">
                <span>我的网易云歌单</span>
                <div className="nas-field-inline">
                  <select
                    className="nas-select nas-select--wide"
                    value={selectedPlaylistId ?? ''}
                    disabled={!authorized || playlistsLoading || advancing || batchRunning}
                    onChange={(e) => {
                      const val = Number(e.target.value)
                      setSelectedPlaylistId(Number.isInteger(val) && val > 0 ? val : null)
                    }}
                  >
                    {playlists.length === 0 ? (
                      <option value="">
                        {playlistsLoading ? '加载歌单列表中…' : '暂无可用歌单或未授权'}
                      </option>
                    ) : (
                      playlists.map((p) => (
                        <option key={p.playlistId} value={p.playlistId}>
                          {p.name}（{p.trackCount} 首）
                        </option>
                      ))
                    )}
                  </select>
                  <button
                    type="button"
                    className="nas-btn-ghost"
                    onClick={() => void loadPlaylists()}
                    disabled={!authorized || playlistsLoading || advancing || batchRunning}
                  >
                    {playlistsLoading ? '刷新中…' : '刷新歌单'}
                  </button>
                </div>
              </label>

              <label className="nas-field">
                <span>或粘贴歌单链接 / ID</span>
                <input
                  type="text"
                  className="nas-input"
                  value={customPlaylistInput}
                  disabled={!authorized || advancing || batchRunning}
                  onChange={(e) => setCustomPlaylistInput(e.target.value)}
                  placeholder="如 https://music.163.com/playlist?id=123456 或直接填数字 ID"
                />
              </label>
            </div>

            {playlistsError && (
              <div className="view-error-banner" role="alert">
                {playlistsError}
              </div>
            )}

            <div className="nas-picker-actions">
              <button
                type="button"
                className="nas-btn-ghost"
                onClick={() => void loadPlaylistTracks()}
                disabled={!authorized || previewLoading || advancing || batchRunning}
              >
                {previewLoading ? '展开中…' : '展开曲目勾选'}
              </button>
              <button
                type="button"
                className="nas-btn-ghost"
                onClick={() => void readPlaylistSnapshot()}
                disabled={!authorized || snapshotLoading || advancing || batchRunning}
              >
                {snapshotLoading ? '校验中…' : '读取整单快照'}
              </button>
              <button
                type="button"
                className="nas-btn-primary"
                onClick={() => void startPlaylistJob()}
                disabled={!authorized || !snapshot || !snapshot.enumerationComplete || advancing || batchRunning}
              >
                {advancing ? '整单保存进行中…' : '开始整单保存到 NAS'}
              </button>
              <button
                type="button"
                className="nas-btn-ghost"
                onClick={() => void subscribeCurrentAutoSync(true)}
                disabled={!authorized || autoSyncBusy}
                title="把当前歌单里的已有歌曲记为基线，之后检测到新加入的歌曲时自动保存到 NAS"
              >
                订阅追新（仅同步新增）
              </button>
              <button
                type="button"
                className="nas-btn-ghost"
                onClick={() => void subscribeCurrentAutoSync(false)}
                disabled={!authorized || autoSyncBusy}
                title="订阅该歌单并检查所有尚未保存到 NAS 的曲目"
              >
                订阅并全量检查
              </button>
            </div>

            {snapshotMessage && <div className="nas-hint-line">{snapshotMessage}</div>}
          </div>

          <section className="nas-autosync-card" aria-label="歌单定时自动追新同步">
            <div className="nas-autosync-head">
              <div className="nas-autosync-title">
                <h3>NAS 云端 24h 自动同步</h3>
                <span
                  className={`nas-status-pill${autoSync?.enabled ? ' nas-status-pill--ok' : ''}`}
                >
                  {autoSync?.enabled && <i aria-hidden="true" />}
                  {autoSync?.running
                    ? 'NAS 正在检测/同步…'
                    : autoSync?.enabled
                      ? `NAS 云端守护中 · 每 ${autoSync.intervalMin} 分钟检查更新`
                      : '未开启（关掉电脑也可在 NAS 自动运行）'}
                </span>
              </div>

              <div className="nas-autosync-controls">
                <select
                  className="nas-select"
                  value={autoSync?.intervalMin ?? 15}
                  disabled={autoSyncBusy}
                  aria-label="自动检查更新间隔"
                  onChange={(e) => void setAutoSyncConfig({ intervalMin: Number(e.target.value) })}
                >
                  <option value={5}>每 5 分钟</option>
                  <option value={15}>每 15 分钟</option>
                  <option value={30}>每 30 分钟</option>
                  <option value={60}>每 1 小时</option>
                  <option value={180}>每 3 小时</option>
                </select>
                <button
                  type="button"
                  className={autoSync?.enabled ? 'nas-btn-ghost' : 'nas-btn-primary'}
                  disabled={autoSyncBusy}
                  onClick={() => void setAutoSyncConfig({ enabled: !autoSync?.enabled })}
                >
                  {autoSync?.enabled ? '暂停自动同步' : '开启自动同步'}
                </button>
                <button
                  type="button"
                  className="nas-btn-ghost"
                  disabled={!authorized || autoSyncBusy || Boolean(autoSync?.running) || !(autoSync?.subscriptions.length)}
                  onClick={() => void runAutoSyncNow()}
                >
                  {autoSync?.running ? '检测中…' : '立即检查更新'}
                </button>
              </div>
            </div>

            <div className="nas-autosync-meta">
              <span>
                下次检查：{autoSync?.nextRunAt ? formatClockTime(autoSync.nextRunAt) : '—'}
              </span>
              <span>
                上次完成：{autoSync?.lastRunAt ? formatClockTime(autoSync.lastRunAt) : '—'}
              </span>
              <span>已订阅歌单：{autoSync?.subscriptions.length ?? 0} 个</span>
            </div>

            {autoSync && autoSync.subscriptions.length > 0 ? (
              <div className="nas-autosync-sub-list">
                {autoSync.subscriptions.map((sub) => {
                  const badge = AUTO_SYNC_STATUS_LABELS[sub.lastStatus] ?? AUTO_SYNC_STATUS_LABELS.idle
                  const isActive = autoSync.running && autoSync.activePlaylistId === sub.playlistId
                  return (
                    <div className="nas-autosync-row" key={sub.playlistId}>
                      <div className="nas-autosync-sub-info">
                        <div className="nas-track-title-line">
                          <span className="nas-track-title">{sub.name}</span>
                          <span className={`nas-pos-badge ${badge.cls}`}>
                            {isActive ? '同步中…' : badge.text}
                          </span>
                        </div>
                        <div className="nas-track-sub">
                          <span>ID {sub.playlistId}</span>
                          <span className="nas-dot">·</span>
                          <span>已记录 {sub.syncedCount} 首</span>
                          {sub.lastMessage && (
                            <>
                              <span className="nas-dot">·</span>
                              <span>{sub.lastMessage}</span>
                            </>
                          )}
                        </div>
                      </div>
                      <div className="nas-autosync-row-actions">
                        <button
                          type="button"
                          className="nas-btn-ghost nas-btn-xs"
                          disabled={!authorized || autoSyncBusy || autoSync.running}
                          onClick={() => void runAutoSyncNow(sub.playlistId)}
                        >
                          检查更新
                        </button>
                        <button
                          type="button"
                          className="nas-btn-ghost nas-btn-xs"
                          disabled={autoSyncBusy}
                          onClick={() => void unsubscribeAutoSync(sub.playlistId)}
                        >
                          移除
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="nas-hint-line">
                在上方选择歌单或填入链接后，点击「订阅追新（仅同步新增）」，之后歌单有新歌就会定时自动保存到 NAS。
              </div>
            )}

            {autoSync && autoSync.logs.length > 0 && (
              <div className="nas-autosync-logs-wrap">
                <div className="nas-autosync-logs-head">
                  <span>最近自动同步日志（{autoSync.logs.length} 条）</span>
                  <button
                    type="button"
                    className="nas-btn-ghost nas-btn-xs"
                    onClick={() => void clearAutoSyncLogs()}
                  >
                    清空日志
                  </button>
                </div>
                <div className="nas-autosync-logs">
                  {autoSync.logs.slice(-12).map((line, i) => (
                    <div key={i} className="nas-autosync-log-line">
                      {line}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          {previewError && (
            <div className="view-error-banner" role="alert">
              {previewError}
            </div>
          )}

          {job && (
            <div className="nas-job-card">
              {(() => {
                const stats = jobStats(job)
                const terminal = isNasSaveJobTerminal(job.state)
                const canCancel =
                  job.state === 'queued' ||
                  job.state === 'running' ||
                  job.state === 'reconciliation_required' ||
                  job.state === 'paused'
                return (
                  <>
                    <div className="nas-job-head">
                      <div>
                        <h3>
                          整单持久化任务 ·{' '}
                          <span className="nas-job-state-pill">
                            {JOB_STATE_LABELS[job.state] ?? job.state}
                          </span>
                        </h3>
                        <p className="nas-job-summary">
                          已处理 {stats.done}/{stats.total}：已保存 {stats.published} · 已存在跳过{' '}
                          {stats.conflict} · 失败 {stats.failed} · 待执行 {stats.queued}
                        </p>
                      </div>
                      <div className="nas-job-actions">
                        {advancing && (
                          <button type="button" className="nas-btn-ghost" onClick={stopAdvanceLoop}>
                            暂停推进
                          </button>
                        )}
                        {canCancel && (
                          <button
                            type="button"
                            className="nas-btn-danger"
                            onClick={() => void cancelPlaylistJob()}
                          >
                            取消任务
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="nas-progress-track">
                      <div
                        className={`nas-progress-fill${terminal ? ' nas-progress-fill--done' : ''}`}
                        style={{ width: `${stats.pct}%` }}
                      />
                    </div>
                    {jobMessage && <div className="nas-hint-line">{jobMessage}</div>}

                    {positions.length > 0 && (
                      <>
                        <div className="nas-position-list">
                          {(showAllPositions ? positions : positions.slice(0, 100)).map((row) => (
                            <div className="nas-position-row" key={row.position}>
                              <span className="nas-pos-index">#{row.position}</span>
                              <span className="nas-pos-title">
                                {row.detail?.title || (row.sourceId ? `曲目 ${row.sourceId}` : '位置')}
                                {row.detail?.artist ? ` — ${row.detail.artist}` : ''}
                              </span>
                              <span className={`nas-pos-badge nas-pos-badge--${row.state}`}>
                                {POSITION_STATE_LABELS[row.state] ?? row.state}
                              </span>
                            </div>
                          ))}
                        </div>
                        {positions.length > 100 && (
                          <div className="nas-hint-line nas-positions-more">
                            <span>
                              当前显示 {showAllPositions ? positions.length : 100} / {positions.length} 条记录
                            </span>
                            <button
                              type="button"
                              className="nas-btn-ghost nas-btn-xs"
                              onClick={() => setShowAllPositions((v) => !v)}
                            >
                              {showAllPositions ? '仅看前 100 条' : `展开全部 ${positions.length} 条`}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </>
                )
              })()}
            </div>
          )}

          {previewTracks.length > 0 && (
            <div className="nas-preview-card">
              <div className="nas-preview-head">
                <div className="nas-preview-info">
                  <strong>已展开 {previewTracks.length} 首</strong>
                  {previewTotal > previewTracks.length || previewTruncated
                    ? `（原歌单共 ${previewTotal} 首，单批最多展开 1000 首）`
                    : ''}
                  <span className="nas-selected-count">已选 {selectedCount} 首</span>
                </div>
                <div className="nas-preview-actions">
                  <button
                    type="button"
                    className="nas-btn-ghost"
                    disabled={batchRunning}
                    onClick={() => selectAllPreviewTracks('toggle-all')}
                  >
                    全选 / 反选
                  </button>
                  <button
                    type="button"
                    className="nas-btn-ghost"
                    disabled={batchRunning}
                    onClick={() => selectAllPreviewTracks('playable')}
                  >
                    仅选可下载曲目
                  </button>
                  {batchRunning ? (
                    <button type="button" className="nas-btn-danger" onClick={stopBatchSave}>
                      停止批量保存
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="nas-btn-primary"
                      disabled={selectedCount === 0}
                      onClick={() => void saveSelectedPlaylistTracks()}
                    >
                      批量保存选中曲目 ({selectedCount})
                    </button>
                  )}
                </div>
              </div>

              {batchStatus && <div className="nas-hint-line">{batchStatus}</div>}

              <div className="nas-preview-list">
                {previewTracks.map((track, idx) => {
                  const checked = selectedTrackIds[track.songId] === true
                  const stateInfo = batchTrackStates[track.songId]
                  const pBadge = playableBadge(track)
                  const selectedQ = selectedQualities[track.songId] ?? 'auto'
                  const opts = qualityOptionsFor(track)
                  return (
                    <div className="nas-preview-row" key={`${track.songId}-${idx}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={batchRunning}
                        onChange={() => toggleTrackSelection(track.songId)}
                        aria-label={`勾选 ${track.title}`}
                      />
                      <span className="nas-pos-index">#{idx + 1}</span>
                      <div className="nas-preview-meta">
                        <div className="nas-track-title-line">
                          <span className="nas-track-title">{track.title}</span>
                          {pBadge && (
                            <span className={`nas-p-badge nas-p-badge--${pBadge.tone}`}>
                              {pBadge.text}
                            </span>
                          )}
                        </div>
                        <div className="nas-track-sub">
                          <span>{track.artist || '未知歌手'}</span>
                          {track.album && (
                            <>
                              <span className="nas-dot">·</span>
                              <span>{track.album}</span>
                            </>
                          )}
                        </div>
                      </div>
                      <select
                        className="nas-select"
                        value={selectedQ}
                        disabled={batchRunning}
                        aria-label={`${track.title} 音质`}
                        onChange={(e) => setTrackQuality(track.songId, e.target.value as NasSaveQuality)}
                      >
                        {opts.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                      <span
                        className={`nas-batch-state${
                          stateInfo ? ` nas-batch-state--${stateInfo.state}` : ''
                        }`}
                      >
                        {stateInfo?.text || ''}
                      </span>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </section>
      )}

      {tab === 'backfill' && (
        <section className="nas-panel nas-tab-stage" key="backfill" aria-label="歌单补全到 NAS">
          <div className="nas-playlist-picker">
            <div className="nas-picker-row">
              <label className="nas-field">
                <span>选择要补全的网易云歌单</span>
                <div className="nas-field-inline">
                  <select
                    className="nas-select nas-select--wide"
                    value={selectedPlaylistId ?? ''}
                    disabled={!authorized || playlistsLoading || backfillScanning || backfillRunning}
                    onChange={(e) => {
                      const val = Number(e.target.value)
                      setSelectedPlaylistId(Number.isInteger(val) && val > 0 ? val : null)
                    }}
                  >
                    {playlists.length === 0 ? (
                      <option value="">
                        {playlistsLoading ? '加载歌单列表中…' : '暂无可用歌单或未授权'}
                      </option>
                    ) : (
                      playlists.map((p) => (
                        <option key={p.playlistId} value={p.playlistId}>
                          {p.name}（{p.trackCount} 首）
                        </option>
                      ))
                    )}
                  </select>
                  <button
                    type="button"
                    className="nas-btn-ghost"
                    onClick={() => void loadPlaylists()}
                    disabled={!authorized || playlistsLoading || backfillScanning || backfillRunning}
                  >
                    {playlistsLoading ? '刷新中…' : '刷新歌单'}
                  </button>
                </div>
              </label>

              <label className="nas-field">
                <span>或粘贴歌单链接 / ID</span>
                <input
                  type="text"
                  className="nas-input"
                  value={customPlaylistInput}
                  disabled={!authorized || backfillScanning || backfillRunning}
                  onChange={(e) => setCustomPlaylistInput(e.target.value)}
                  placeholder="如 https://music.163.com/playlist?id=123456 或直接填数字 ID"
                />
              </label>
            </div>

            <div className="nas-picker-actions nas-backfill-toolbar">
              <label className="nas-backfill-quality">
                <span>默认抓取音质</span>
                <select
                  className="nas-select"
                  value={backfillDefaultQuality}
                  disabled={backfillRunning}
                  aria-label="补全默认音质"
                  onChange={(e) => setBackfillDefaultQuality(e.target.value as NasSaveQuality)}
                >
                  <option value="auto">跟随全局最高可用（超清母带 → Hi-Res → 无损）</option>
                  <option value="jymaster">超清母带优先 (192kHz/24bit)</option>
                  <option value="hires">Hi-Res 优先</option>
                  <option value="lossless">无损 FLAC 优先</option>
                  <option value="exhigh">极高 320k</option>
                </select>
              </label>

              <button
                type="button"
                className="nas-btn-primary"
                onClick={() => void scanPlaylistBackfill()}
                disabled={!authorized || backfillScanning || backfillRunning}
              >
                {backfillScanning ? '正在比对 NAS 曲库…' : '扫描对比 NAS 曲库'}
              </button>
            </div>

            {backfillError && (
              <div className="view-error-banner" role="alert">
                {backfillError}
              </div>
            )}
          </div>

          {autoSync?.backfill && (autoSync.backfill.running || autoSync.backfill.total > 0) && (
            <div className="nas-job-card" aria-label="NAS 云端后台补全任务">
              <div className="nas-job-head">
                <div>
                  <h3>
                    NAS 云端后台补全 · {autoSync.backfill.playlistName || `歌单 ${autoSync.backfill.playlistId ?? ''}`}{' '}
                    <span className="nas-job-state-pill">
                      {autoSync.backfill.running ? '云端执行中（可关闭电脑）' : '已结束'}
                    </span>
                  </h3>
                  <p className="nas-job-summary">
                    已处理 {autoSync.backfill.done}/{autoSync.backfill.total}：新入库 {autoSync.backfill.published} · 已存在跳过{' '}
                    {autoSync.backfill.conflict} · 失败 {autoSync.backfill.failed}
                  </p>
                </div>
                {autoSync.backfill.running && (
                  <div className="nas-job-actions">
                    <button type="button" className="nas-btn-danger" onClick={stopBackfillMissing}>
                      停止云端补全
                    </button>
                  </div>
                )}
              </div>
              <div className="nas-progress-track">
                <div
                  className={`nas-progress-fill${!autoSync.backfill.running ? ' nas-progress-fill--done' : ''}`}
                  style={{
                    width: `${
                      autoSync.backfill.total > 0
                        ? Math.min(100, Math.round((autoSync.backfill.done / autoSync.backfill.total) * 100))
                        : 0
                    }%`,
                  }}
                />
              </div>
              {autoSync.backfill.progressText && (
                <div className="nas-hint-line">{autoSync.backfill.progressText}</div>
              )}
            </div>
          )}

          {!backfillResult && !backfillScanning && (
            <div className="nas-empty">
              选择一个网易云歌单并点击「扫描对比 NAS 曲库」，系统会直接由 NAS 扫描本地官方曲库并比对歌单缺失；点一键补全后由 NAS 云端 24 小时后台接管，关闭电脑也会继续抓完。
            </div>
          )}

          {backfillResult && (
            <div className="nas-preview-card">
              <div className="nas-backfill-summary">
                <div className="nas-backfill-stats">
                  <span className="nas-backfill-stat">
                    歌单共 <strong>{backfillResult.total}</strong> 首
                    {backfillResult.truncated ? '（前 1000 首）' : ''}
                  </span>
                  <span className="nas-backfill-stat nas-backfill-stat--ok">
                    NAS 已有 <strong>{backfillResult.presentCount}</strong> 首
                  </span>
                  <span className="nas-backfill-stat nas-backfill-stat--missing">
                    待补全 <strong>{backfillResult.missingCount}</strong> 首
                  </span>
                  <span className="nas-backfill-stat nas-backfill-stat--dim">
                    不可用 <strong>{backfillResult.unavailableCount}</strong> 首
                  </span>
                  <span className="nas-backfill-stat nas-backfill-stat--dim">
                    已扫描 NAS 曲库 {backfillResult.nasLibraryTotal} 首
                  </span>
                </div>

                <div className="nas-backfill-run">
                  {backfillRunning ? (
                    <button
                      type="button"
                      className="nas-btn-danger"
                      onClick={stopBackfillMissing}
                    >
                      停止补全
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="nas-btn-primary"
                      disabled={!authorized || backfillResult.missingCount === 0}
                      onClick={() => void runBackfillMissing()}
                    >
                      一键补全缺失曲目 ({backfillResult.missingCount})
                    </button>
                  )}
                </div>
              </div>

              <div className="nas-backfill-filters" role="tablist" aria-label="补全结果筛选">
                {(
                  [
                    { key: 'missing', label: `待补全 (${backfillResult.missingCount})` },
                    { key: 'present', label: `NAS 已有 (${backfillResult.presentCount})` },
                    { key: 'unavailable', label: `不可用 (${backfillResult.unavailableCount})` },
                    { key: 'all', label: `全部 (${backfillResult.total})` },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.key}
                    type="button"
                    role="tab"
                    aria-selected={backfillFilter === f.key}
                    className={`nas-filter-pill${backfillFilter === f.key ? ' nas-filter-pill--active' : ''}`}
                    onClick={() => setBackfillFilter(f.key)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              {backfillProgress && <div className="nas-hint-line">{backfillProgress}</div>}

              {(() => {
                const filtered = backfillResult.items
                  .map((entry, idx) => ({ entry, index: idx + 1 }))
                  .filter(({ entry }) => backfillFilter === 'all' || entry.status === backfillFilter)

                if (filtered.length === 0) {
                  return (
                    <div className="nas-empty">
                      {backfillFilter === 'missing'
                        ? '太好了！该歌单中的所有可下载歌曲 NAS 均已收录。'
                        : '该分类下暂无曲目。'}
                    </div>
                  )
                }

                return (
                  <div className="nas-preview-list">
                    {filtered.map(({ entry, index }) => {
                      const track = entry.item
                      const stateInfo = backfillTrackStates[track.songId]
                      const selectedQ = selectedQualities[track.songId] ?? backfillDefaultQuality
                      const opts = qualityOptionsFor(track)
                      const rawMax = (track.maxQuality || track.quality || '').trim().toLowerCase()
                      const qBadge = QUALITY_SHORT_LABELS[rawMax] || QUALITY_LABELS[rawMax] || rawMax
                      const m = entry.nasMatch
                      const nasSpecText = m
                        ? [
                            m.format ? m.format.toUpperCase() : '',
                            m.bitDepth > 0 && m.sampleRate > 0
                              ? `${m.bitDepth}bit/${Number((m.sampleRate / 1000).toFixed(1))}kHz`
                              : m.sampleRate > 0
                                ? `${Number((m.sampleRate / 1000).toFixed(1))}kHz`
                                : '',
                            m.bitrate > 0 ? `${Math.round(m.bitrate / 1000)}k` : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')
                        : ''

                      return (
                        <div className="nas-preview-row nas-backfill-row" key={`${track.songId}-${index}`}>
                          <span className="nas-pos-index">#{index}</span>
                          <div className="nas-preview-meta">
                            <div className="nas-track-title-line">
                              <span className="nas-track-title">{track.title}</span>
                              {qBadge && (
                                <span
                                  className={`nas-q-badge${
                                    /^(sky|jymaster|hires|lossless)$/.test(rawMax)
                                      ? ' nas-q-badge--hires'
                                      : ''
                                  }`}
                                >
                                  {qBadge}
                                </span>
                              )}
                              <span className={`nas-bf-badge nas-bf-badge--${entry.status}`}>
                                {entry.status === 'present'
                                  ? 'NAS 已有'
                                  : entry.status === 'missing'
                                    ? '待补全'
                                    : '不可用'}
                              </span>
                            </div>
                            <div className="nas-track-sub">
                              <span>{track.artist || '未知歌手'}</span>
                              {track.album && (
                                <>
                                  <span className="nas-dot">·</span>
                                  <span>{track.album}</span>
                                </>
                              )}
                              {entry.status === 'present' && nasSpecText && (
                                <>
                                  <span className="nas-dot">·</span>
                                  <span className="nas-bf-spec">NAS：{nasSpecText}</span>
                                </>
                              )}
                              {entry.status === 'unavailable' && entry.reason && (
                                <>
                                  <span className="nas-dot">·</span>
                                  <span>{entry.reason}</span>
                                </>
                              )}
                            </div>
                          </div>

                          {entry.status === 'missing' && (
                            <select
                              className="nas-select"
                              value={selectedQ}
                              disabled={backfillRunning}
                              aria-label={`${track.title} 补全音质`}
                              onChange={(e) =>
                                setTrackQuality(track.songId, e.target.value as NasSaveQuality)
                              }
                            >
                              {opts.map((o) => (
                                <option key={o.value} value={o.value}>
                                  {o.label}
                                </option>
                              ))}
                            </select>
                          )}

                          <span
                            className={`nas-batch-state${
                              stateInfo ? ` nas-batch-state--${stateInfo.state}` : ''
                            }`}
                          >
                            {stateInfo?.text || (entry.status === 'present' ? entry.reason : '')}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )
              })()}
            </div>
          )}
        </section>
      )}
    </div>
  )
}
