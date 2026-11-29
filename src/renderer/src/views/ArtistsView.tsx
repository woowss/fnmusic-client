import { useEffect } from 'react'
import { useLibraryStore } from '../stores/libraryStore'
import { useNavStore } from '../stores/navStore'
import { CoverImage } from '../components/CoverImage'
import { LoadError } from '../components/LoadError'

export function ArtistsView() {
  // 同 AlbumsView：只读艺术家自己那一格 error / loading。
  const { artists, artistsLoading, artistsError, loadArtists } = useLibraryStore()
  const openDetail = useNavStore((s) => s.openDetail)

  useEffect(() => {
    void loadArtists()
  }, [loadArtists])

  const retry = () => void loadArtists()

  // R4：一位都没有时才是整屏错误 + 重试；已有卡片时错误降级为行内提示条。
  if (artistsError && artists.length === 0) {
    return (
      <div>
        <header className="view-header">
          <h2>艺术家</h2>
        </header>
        <LoadError className="view-error" message={artistsError} disabled={artistsLoading} onRetry={retry} />
      </div>
    )
  }

  // R2：「还没加载」与「加载完了但是空的」必须分开。
  if (artists.length === 0) {
    return (
      <div>
        <header className="view-header">
          <h2>艺术家</h2>
        </header>
        {artistsLoading
          ? <div className="view-loading"><span className="spinner" aria-hidden="true" />加载中…</div>
          : <div className="view-empty">暂无艺术家</div>}
      </div>
    )
  }

  return (
    <div>
      <header className="view-header">
        <h2>艺术家</h2>
        <span className="view-count">{artists.length} 位</span>
      </header>
      {artistsError && (
        <LoadError
          className="view-error-banner"
          message={artistsError}
          disabled={artistsLoading}
          onRetry={retry}
        />
      )}
      <div className="album-grid album-grid--artists">
        {artists.map((a) => (
          <button
            type="button"
            className="album-card"
            key={a.guid}
            aria-label={`打开歌手 ${a.name}`}
            onClick={() =>
              openDetail({
                kind: 'artist',
                guid: a.guid,
                name: a.name,
                coverId: a.coverId,
                // 歌手的副标题放专辑数（专辑页那边放艺术家）。
                subtitle: a.albumCount > 0 ? `${a.albumCount} 张专辑` : undefined,
              })
            }
          >
            {/* 与专辑卡同一套（见 AlbumsView 的注释）。 */}
            <div className="album-card-art">
              <CoverImage coverId={a.coverId} size={150} fluid alt={a.name} />
              <span className="album-badge">{a.trackCount}</span>
            </div>
            <div className="album-name" title={a.name}>{a.name}</div>
            <div className="album-meta">{a.trackCount} 首</div>
          </button>
        ))}
      </div>
    </div>
  )
}
