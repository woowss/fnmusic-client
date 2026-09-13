import { useEffect } from 'react'
import { useLibraryStore } from '../stores/libraryStore'
import { CoverImage } from '../components/CoverImage'

function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/**
 * 加载失败提示。
 *
 * 两种形态共用一套：一行都没加载出来时是整屏错误（className="view-error"），
 * 已有行时是表格上方的行内提示条（className="view-error-banner"）。
 *
 * 两种形态都**必须**带「重试」按钮：error 只会在新的 loadTracks 调用里被清掉，
 * 没有按钮用户就只能重启应用。开机时 NAS 不可达（第 1 页就失败）是最常见的失败，
 * 恰恰是最需要重试的那种。
 */
function LoadError({ className, message, disabled, onRetry }: {
  className: string
  message: string
  disabled: boolean
  onRetry: () => void
}) {
  return (
    <div className={className} role="alert">
      <span className="view-error-text">加载失败：{message}</span>
      <button className="retry" onClick={onRetry} disabled={disabled}>
        重试
      </button>
    </div>
  )
}

export function TracksView() {
  const { tracks, tracksTotal, tracksLoading, lastPage, error, loadTracks } = useLibraryStore()

  useEffect(() => {
    void loadTracks(1)
  }, [loadTracks])

  const hasRows = tracks.length > 0

  // 重试一律打「失败的那一页」：列表为空时 lastPage === 0，正好重发第 1 页；
  // 已有行时（第 N 页翻页失败）补回第 N 页。不能写死 loadTracks(1)：
  // 那会把已加载的 100 行重新覆盖成第 1 页。
  const retry = () => void loadTracks(lastPage + 1)

  // 只有「一行都还没有」时才整屏报错。
  // 已经加载出行时，一次翻页失败（第 2 页瞬断）不能把屏幕上的 100 行换成一行红字：
  // 错误降级为表格上方的行内提示条。
  //
  // 这个分支**不渲染计数**：第 1 页就失败时 tracksTotal 还是 0，
  // 于是页头会显示「全部曲目 0 首」，紧挨着下面那句「加载失败」——
  // 读起来像「你的曲库是空的」，而不是「这次请求没成功」。
  // 0 是「还没加载到」，不是「库里没有」。
  if (error && !hasRows) {
    return (
      <div className="tracks-view">
        <header className="view-header">
          <h2>全部曲目</h2>
        </header>
        <LoadError className="view-error" message={error} disabled={tracksLoading} onRetry={retry} />
        {tracksLoading && <div className="view-loading">加载中…</div>}
      </div>
    )
  }

  return (
    <div className="tracks-view">
      <header className="view-header">
        <h2>全部曲目</h2>
        <span className="view-count">{tracksTotal} 首</span>
      </header>

      {error && (
        <LoadError
          className="view-error-banner"
          message={error}
          disabled={tracksLoading}
          onRetry={retry}
        />
      )}

      <div className="track-table">
        <div className="track-row track-row--head">
          <span className="col-index">#</span>
          <span className="col-title">标题</span>
          <span className="col-artist">艺术家</span>
          <span className="col-album">专辑</span>
          <span className="col-duration">时长</span>
        </div>

        {tracks.map((t, i) => (
          <div className="track-row" key={t.guid}>
            <span className="col-index">{i + 1}</span>
            <span className="col-title">
              <CoverImage coverId={t.coverId} size={36} alt={t.title} />
              <span className="track-title-text">{t.title}</span>
            </span>
            <span className="col-artist">{t.artists.map((a) => a.name).join('、') || '—'}</span>
            <span className="col-album">{t.album?.name ?? '—'}</span>
            <span className="col-duration">{formatDuration(t.duration)}</span>
          </div>
        ))}
      </div>

      {tracksLoading && <div className="view-loading">加载中…</div>}

      {!tracksLoading && tracks.length < tracksTotal && (
        <button className="load-more" onClick={retry}>
          加载更多
        </button>
      )}
    </div>
  )
}
