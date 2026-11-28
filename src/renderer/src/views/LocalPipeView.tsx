import { useEffect, useRef, useState, type DragEvent } from 'react'
import { useMusicPipeStore } from '../stores/musicPipeStore'

const ACTION_BADGE: Record<string, { text: string; cls: string }> = {
  upload: { text: '上传入库', cls: 'nas-pos-badge--published' },
  skip: { text: '跳过', cls: 'nas-pos-badge--conflict' },
  failed: { text: '失败', cls: 'nas-pos-badge--failed' },
  unknown: { text: '已处理', cls: '' },
}

const COMMAND_LABEL: Record<string, string> = {
  doctor: '环境体检',
  audit: '远端审计',
  stats: '本地账本',
  index: '刷新索引',
  'dry-run': '预览扫描',
  run: '入库上传',
}

const STATS_KEY_LABELS: Record<string, string> = {
  total: '总记录',
  tracks: '曲目',
  audio: '音频文件',
  lyrics: '歌词文件',
  uploaded: '已上传',
  published: '已发布',
  skipped: '已跳过',
  failed: '失败',
  pending: '待处理',
  albums: '专辑',
  artists: '艺术家',
  remote_entries: '远端条目',
  known_keys: '已建档曲目',
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function classifyLogLine(line: string): string {
  if (
    line.startsWith('[stderr]') ||
    /失败\s*[:：]/.test(line) ||
    /失败\s+[1-9]\d*/.test(line) ||
    line.includes('有问题') ||
    line.includes('缺失')
  ) {
    return ' pipe-log-line--err'
  }
  if (
    line.startsWith('  +') ||
    line.includes('校验通过') ||
    line.includes('全部就绪') ||
    /失败\s+0\b/.test(line)
  ) {
    return ' pipe-log-line--ok'
  }
  if (line.startsWith('$ ')) {
    return ' pipe-log-line--cmd'
  }
  return ''
}

export function LocalPipeView() {
  const snapshot = useMusicPipeStore((s) => s.snapshot)
  const loading = useMusicPipeStore((s) => s.loading)
  const error = useMusicPipeStore((s) => s.error)
  const importing = useMusicPipeStore((s) => s.importing)
  const importResult = useMusicPipeStore((s) => s.importResult)
  const forceNextRun = useMusicPipeStore((s) => s.forceNextRun)

  const loadState = useMusicPipeStore((s) => s.loadState)
  const runCommand = useMusicPipeStore((s) => s.runCommand)
  const stop = useMusicPipeStore((s) => s.stop)
  const setWatch = useMusicPipeStore((s) => s.setWatch)
  const pickFiles = useMusicPipeStore((s) => s.pickFiles)
  const importDroppedFiles = useMusicPipeStore((s) => s.importDroppedFiles)
  const clearLogs = useMusicPipeStore((s) => s.clearLogs)
  const setForceNextRun = useMusicPipeStore((s) => s.setForceNextRun)
  const clearError = useMusicPipeStore((s) => s.clearError)

  const [dragActive, setDragActive] = useState(false)
  const [autoScroll, setAutoScroll] = useState(true)
  const logRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!snapshot && !loading) {
      void loadState()
    }
  }, [snapshot, loading, loadState])

  useEffect(() => {
    const el = logRef.current
    if (el && autoScroll) el.scrollTop = el.scrollHeight
  }, [snapshot?.logs.length, autoScroll])

  const cfg = snapshot?.config
  const running = Boolean(snapshot?.running)
  const watchEnabled = Boolean(snapshot?.watchEnabled)
  const last = snapshot?.lastResult ?? null
  const pendingTotal = cfg?.inboxDirs.reduce((sum, item) => sum + item.pendingFiles, 0) ?? 0
  const envReady = Boolean(cfg?.available && cfg.ncmdumpExists && cfg.fnosCliExists)

  const handleDrop = (e: DragEvent<HTMLDivElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    setDragActive(false)
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (files.length > 0) {
      void importDroppedFiles(files)
    }
  }

  return (
    <div className="nas-view pipe-view">
      <header className="view-header view-header--hero nas-hero">
        <div className="view-hero-art view-hero-art--pipe" aria-hidden="true">
          <svg viewBox="0 0 48 48">
            <path
              d="M14 32V16a2 2 0 0 1 2-2h9l7 7v11a2 2 0 0 1-2 2H16a2 2 0 0 1-2-2Zm10-18v7h7M20 26h8m-4-4v8"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>

        <div className="view-header-text">
          <h2>本地 NCM → NAS 入库</h2>
          <span className="view-subtitle">
            复用 E:\ncm\pipe 流水线：ncmdump 解密、封面与歌词清洗内嵌、去重比对后通过 fnos-cli 上传并回读校验
          </span>
          <div className="nas-hero-meta">
            <span
              className={`nas-status-pill${
                running ? '' : envReady ? ' nas-status-pill--ok' : ''
              }`}
            >
              {envReady && !running && <i aria-hidden="true" />}
              {running
                ? `执行中：${COMMAND_LABEL[snapshot?.activeCommand ?? ''] ?? snapshot?.activeCommand}`
                : envReady
                  ? '本地流水线就绪'
                  : '请检查本地依赖'}
            </span>
            {cfg?.remoteDir && (
              <span className="nas-path-pill" title={cfg.remoteDir}>
                目标：{cfg.nasProfile} · {cfg.remoteDir}
              </span>
            )}
          </div>
        </div>

        <div className="detail-header-actions">
          <button
            type="button"
            className="nas-btn-ghost"
            disabled={loading || running}
            onClick={() => void loadState()}
          >
            {loading ? '读取中…' : '刷新配置'}
          </button>
        </div>
      </header>

      {(error || cfg?.configError) && (
        <div className="nas-auth-banner nas-auth-banner--warn" role="alert">
          <div className="nas-auth-copy">
            <strong>执行提示</strong>
            <p>{error || cfg?.configError}</p>
          </div>
          {error && (
            <div className="nas-auth-actions">
              <button type="button" className="nas-btn-ghost" onClick={clearError}>
                知道了
              </button>
            </div>
          )}
        </div>
      )}

      {cfg && (
        <section className="pipe-stats-grid" aria-label="流水线环境状态">
          <div className="pipe-stat-card">
            <span className="pipe-stat-label">转换与上传工具</span>
            <strong className="pipe-stat-value">
              {cfg.ncmdumpExists && cfg.fnosCliExists ? '全部就位' : '存在缺失'}
            </strong>
            <span className="pipe-stat-hint">
              ncmdump: {cfg.ncmdumpExists ? 'OK' : '缺失'} · fnos-cli: {cfg.fnosCliExists ? 'OK' : '缺失'}
            </span>
          </div>

          <div className="pipe-stat-card">
            <span className="pipe-stat-label">收件箱音频文件</span>
            <strong className="pipe-stat-value">{pendingTotal} 个</strong>
            <span
              className="pipe-stat-hint"
              title={cfg.inboxDirs.map((d) => `${d.path}: ${d.pendingFiles}`).join('\n')}
            >
              {cfg.inboxDirs
                .map((d) => `${d.path.split(/[\\/]/).pop() || d.path}(${d.pendingFiles})`)
                .join(' · ')}
            </span>
          </div>

          <div className="pipe-stat-card">
            <span className="pipe-stat-label">远端 NAS 曲库 ({cfg.nasProfile})</span>
            <strong className="pipe-stat-value">
              {last?.auditSummary
                ? `${last.auditSummary.audioCount} 首 · ${last.auditSummary.sizeGb} GB`
                : last?.doctorSummary?.remoteAudio !== undefined
                  ? `${last.doctorSummary.remoteAudio} 首`
                  : '点体检/审计查看'}
            </strong>
            <span className="pipe-stat-hint">
              {last?.auditSummary
                ? `歌词 ${last.auditSummary.lyricCount} · 缺词 ${last.auditSummary.missingLyrics} · 重复 ${last.auditSummary.duplicateGroups}`
                : last?.doctorSummary
                  ? `会话 ${last.doctorSummary.nasSessionOk ? `OK (${last.doctorSummary.nasUser ?? ''})` : '异常'} · 歌词 ${last.doctorSummary.remoteLyrics ?? '--'}`
                  : cfg.remoteDir}
            </span>
          </div>

          <div className="pipe-stat-card">
            <span className="pipe-stat-label">自动监测与定时同步</span>
            <div className="pipe-watch-row">
              <strong className="pipe-stat-value">
                {watchEnabled ? `实时 + ${cfg.watchIntervalSec}s` : '已关闭'}
              </strong>
              <button
                type="button"
                className={watchEnabled ? 'nas-btn-primary pipe-watch-btn' : 'nas-btn-ghost pipe-watch-btn'}
                onClick={() => void setWatch(!watchEnabled)}
              >
                {watchEnabled ? '暂停监听' : '开启自动同步'}
              </button>
            </div>
            <span className="pipe-stat-hint">
              {watchEnabled
                ? '检测到新 .ncm/音频自动入库，开关状态已记住'
                : '开启后支持文件变动实时入库并定期兜底，重启仍保持'}
            </span>
          </div>
        </section>
      )}

      <section
        className={`pipe-dropzone${dragActive ? ' pipe-dropzone--active' : ''}`}
        onDragOver={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setDragActive(true)
        }}
        onDragLeave={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setDragActive(false)
        }}
        onDrop={handleDrop}
      >
        <div className="pipe-dropzone-copy">
          <strong>拖拽 .ncm / .flac / .mp3 / .lrc 文件到这里导入 Inbox</strong>
          <span>文件会复制到 {cfg?.primaryInboxDir ?? 'E:\\ncm\\pipe\\inbox'}，保留源文件不动</span>
        </div>
        <button
          type="button"
          className="nas-btn-ghost"
          disabled={importing}
          onClick={() => void pickFiles()}
        >
          {importing ? '导入中…' : '选择本地文件导入'}
        </button>
      </section>

      {importResult && (importResult.imported.length > 0 || importResult.skipped.length > 0) && (
        <div className="nas-outcome nas-outcome--ok">
          <div className="nas-outcome-top">
            <span className="nas-outcome-title">
              已导入 {importResult.imported.length} 个文件到 {importResult.inboxDir}
            </span>
            {importResult.imported.length > 0 && (
              <span className="nas-outcome-chips">
                {importResult.imported.slice(0, 3).map((x) => `${x.sourceName}(${formatBytes(x.bytes)})`).join(' · ')}
                {importResult.imported.length > 3 ? ` 等 ${importResult.imported.length} 个` : ''}
              </span>
            )}
          </div>
          {importResult.skipped.length > 0 && (
            <div className="nas-outcome-path">
              跳过 {importResult.skipped.length} 个：{importResult.skipped.slice(0, 2).map((s) => `${s.name}(${s.reason})`).join('；')}
            </div>
          )}
        </div>
      )}

      <section className="pipe-actions-bar">
        <div className="pipe-actions-primary">
          <button
            type="button"
            className="nas-btn-ghost"
            disabled={running || !cfg?.available}
            onClick={() => void runCommand('dry-run')}
          >
            预览待传文件
          </button>
          <button
            type="button"
            className="nas-btn-primary"
            disabled={running || !cfg?.available}
            onClick={() => void runCommand('run')}
          >
            开始转换并入库
          </button>
          {running && (
            <button
              type="button"
              className="nas-btn-danger"
              onClick={() => void stop()}
            >
              停止任务
            </button>
          )}
          <label className="pipe-force-toggle">
            <input
              type="checkbox"
              checked={forceNextRun}
              disabled={running}
              onChange={(e) => setForceNextRun(e.target.checked)}
            />
            <span>强制重跑（忽略记账并覆盖同名）</span>
          </label>
        </div>

        <div className="pipe-actions-secondary">
          <button
            type="button"
            className="nas-btn-ghost"
            disabled={running || !cfg?.available}
            onClick={() => void runCommand('doctor')}
          >
            环境体检
          </button>
          <button
            type="button"
            className="nas-btn-ghost"
            disabled={running || !cfg?.available}
            onClick={() => void runCommand('audit')}
          >
            远端审计
          </button>
          <button
            type="button"
            className="nas-btn-ghost"
            disabled={running || !cfg?.available}
            onClick={() => void runCommand('stats')}
          >
            本地账本
          </button>
          <button
            type="button"
            className="nas-btn-ghost"
            disabled={running || !cfg?.available}
            onClick={() => void runCommand('index')}
          >
            刷新远端索引
          </button>
        </div>
      </section>

      {last && (last.counts || (last.dryRunItems && last.dryRunItems.length > 0)) && (
        <section className="nas-job-card">
          <div className="nas-job-head">
            <div>
              <h3>
                最近{COMMAND_LABEL[last.command] ?? last.command}结果 ·{' '}
                {last.ok ? '完成' : `退出码 ${last.exitCode ?? '中断'}`}
              </h3>
              {last.counts && (
                <p className="nas-job-summary">
                  上传 {last.counts.upload} · 跳过 {last.counts.skip} · 预演 {last.counts.dry} · 失败 {last.counts.failed}
                </p>
              )}
            </div>
          </div>

          {last.dryRunItems && last.dryRunItems.length > 0 ? (
            <div className="nas-position-list">
              {last.dryRunItems.map((item) => {
                const badge = ACTION_BADGE[item.action] ?? ACTION_BADGE.unknown
                return (
                  <div key={`${item.index}-${item.fileName}`} className="nas-position-row">
                    <span className="nas-pos-index">{item.index}/{item.total}</span>
                    <span className="nas-pos-title">
                      {item.fileName}
                      {item.note ? ` · ${item.note}` : ''}
                    </span>
                    <span className={`nas-pos-badge ${badge.cls}`}>{badge.text}</span>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="nas-empty">待处理 0 个文件（全部已在库中或收件箱为空）</div>
          )}
        </section>
      )}

      {last?.doctorSummary && (
        <section className="nas-job-card">
          <div className="nas-job-head">
            <div>
              <h3>最近环境体检结果 · {last.doctorSummary.ready ? '全部就绪' : '存在异常'}</h3>
              <p className="nas-job-summary">
                NAS 会话：{last.doctorSummary.nasSessionOk ? `已授权 (${last.doctorSummary.nasUser ?? '在线'})` : '未就绪'}
                {last.doctorSummary.remoteAudio !== undefined && (
                  <> · 远端音频 {last.doctorSummary.remoteAudio} · 歌词 {last.doctorSummary.remoteLyrics ?? 0} · 总条目 {last.doctorSummary.remoteEntries ?? 0}</>
                )}
              </p>
            </div>
          </div>
        </section>
      )}

      {last?.auditSummary && (
        <section className="nas-job-card">
          <div className="nas-job-head">
            <div>
              <h3>远端曲库审计摘要</h3>
              <p className="nas-job-summary">
                音频 {last.auditSummary.audioCount} · 歌词 {last.auditSummary.lyricCount} · 杂项 {last.auditSummary.junkCount} · 合计 {last.auditSummary.sizeGb} GB · 缺歌词 {last.auditSummary.missingLyrics} · 疑似重复 {last.auditSummary.duplicateGroups} 组
              </p>
            </div>
          </div>
        </section>
      )}

      {last?.statsJson && (
        <section className="nas-job-card">
          <div className="nas-job-head">
            <div>
              <h3>本地账本状态统计</h3>
              <p className="nas-job-summary">
                {Object.entries(last.statsJson)
                  .map(([k, v]) => `${STATS_KEY_LABELS[k] ?? k}: ${v}`)
                  .join(' · ')}
              </p>
            </div>
          </div>
        </section>
      )}

      <section className="nas-job-card pipe-log-card">
        <div className="nas-job-head">
          <div>
            <h3>实时流水线日志</h3>
            <p className="nas-job-summary">保留最近 {snapshot?.logs.length ?? 0} 行输出</p>
          </div>
          <div className="pipe-log-tools">
            <label className="pipe-force-toggle">
              <input
                type="checkbox"
                checked={autoScroll}
                onChange={(e) => setAutoScroll(e.target.checked)}
              />
              <span>自动滚底</span>
            </label>
            <button
              type="button"
              className="nas-btn-ghost"
              disabled={!snapshot || snapshot.logs.length === 0}
              onClick={() => void clearLogs()}
            >
              清空日志
            </button>
          </div>
        </div>

        <div className="pipe-log-box" ref={logRef}>
          {snapshot && snapshot.logs.length > 0 ? (
            snapshot.logs.map((line, i) => (
              <div
                key={`${i}-${line.slice(0, 16)}`}
                className={`pipe-log-line${classifyLogLine(line)}`}
              >
                {line || ' '}
              </div>
            ))
          ) : (
            <div className="pipe-log-empty">点击「环境体检」或「预览扫描」查看流水线实时日志</div>
          )}
        </div>
      </section>
    </div>
  )
}
