import { useEffect } from 'react'
import { useLibraryStore, PAGE_SIZE } from '../stores/libraryStore'
import { CoverImage } from '../components/CoverImage'

function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function TracksView() {
  const { tracks, tracksTotal, tracksLoading, error, loadTracks } = useLibraryStore()

  useEffect(() => {
    void loadTracks(1)
  }, [loadTracks])

  if (error) return <div className="view-error">加载失败：{error}</div>

  return (
    <div className="tracks-view">
      <header className="view-header">
        <h2>全部曲目</h2>
        <span className="view-count">{tracksTotal} 首</span>
      </header>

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
        <button className="load-more" onClick={() => void loadTracks(Math.floor(tracks.length / PAGE_SIZE) + 1)}>
          加载更多
        </button>
      )}
    </div>
  )
}
