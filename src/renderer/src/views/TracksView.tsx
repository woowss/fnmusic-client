import { useEffect } from 'react'
import { useLibraryStore } from '../stores/libraryStore'
import { CoverImage } from '../components/CoverImage'
import { LoadError } from '../components/LoadError'
import { usePlayerStore } from '../stores/playerStore'

function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function TracksView() {
  const { tracks, tracksTotal, tracksLoading, lastPage, tracksError, loadTracks } = useLibraryStore()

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
  //
  // 读的是 `tracksError` 而不是三资源共用的那个槽位：专辑/艺术家失败
  // 不该在这个表上弹提示条——它的「重试」打的是 loadTracks，
  // 只会清掉别人的错误却重试不了别人（R3）。
  if (tracksError && !hasRows) {
    return (
      <div className="tracks-view">
        <header className="view-header">
          <h2>全部曲目</h2>
        </header>
        <LoadError className="view-error" message={tracksError} disabled={tracksLoading} onRetry={retry} />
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

      {tracksError && (
        <LoadError
          className="view-error-banner"
          message={tracksError}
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
          <div
            className="track-row"
            key={t.guid}
            onDoubleClick={() => void usePlayerStore.getState().playQueue(tracks, i)}
          >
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
