import { useEffect } from 'react'
import { CoverImage } from '../components/CoverImage'
import { LoadError } from '../components/LoadError'
import { useNavStore } from '../stores/navStore'
import { usePlaylistStore } from '../stores/playlistStore'
import { playlistSourceLabel } from '@shared/playlistSource'

export function PlaylistsView() {
  const playlists = usePlaylistStore((s) => s.playlists)
  const total = usePlaylistStore((s) => s.playlistTotal)
  const loading = usePlaylistStore((s) => s.playlistsLoading)
  const error = usePlaylistStore((s) => s.playlistsError)
  const lastPage = usePlaylistStore((s) => s.playlistsLastPage)
  const loadPlaylists = usePlaylistStore((s) => s.loadPlaylists)
  const openPlaylist = useNavStore((s) => s.openPlaylist)

  useEffect(() => {
    if (lastPage === 0 && !loading && error === null) void loadPlaylists()
  }, [error, lastPage, loadPlaylists, loading])

  const retry = () => void loadPlaylists()

  if (error && playlists.length === 0) {
    return (
      <div>
        <header className="view-header">
          <h2>歌单</h2>
        </header>
        <LoadError className="view-error" message={error} disabled={loading} onRetry={retry} />
      </div>
    )
  }

  if (playlists.length === 0) {
    return (
      <div>
        <header className="view-header">
          <h2>歌单</h2>
        </header>
        {loading
          ? <div className="view-loading"><span className="spinner" aria-hidden="true" />加载中…</div>
          : lastPage > 0
            ? <div className="view-empty">暂无歌单</div>
            : null}
      </div>
    )
  }

  return (
    <div>
      <header className="view-header">
        <h2>歌单</h2>
        <span className="view-count">{playlists.length || total} 个</span>
      </header>
      {error && (
        <LoadError
          className="view-error-banner"
          message={error}
          disabled={loading}
          onRetry={retry}
        />
      )}
      <div className="playlist-grid">
        {playlists.map((playlist) => (
          <button
            type="button"
            className="playlist-card"
            key={playlist.guid}
            aria-label={`打开歌单 ${playlist.name}`}
            onClick={() => openPlaylist(playlist)}
          >
            <div className="playlist-card-art">
              <CoverImage coverId={playlist.coverId} size={160} fluid alt={playlist.name} />
              <span className="album-badge">{playlist.trackCount}</span>
            </div>
            <span className="playlist-card-name" title={playlist.name}>{playlist.name}</span>
            <span className="playlist-card-meta">
              {playlist.trackCount} 首
              {playlistSourceLabel(playlist) && <span className="playlist-source-badge">{playlistSourceLabel(playlist)}</span>}
            </span>
          </button>
        ))}
      </div>
      {loading && <div className="view-loading"><span className="spinner" aria-hidden="true" />正在加载更多歌单…</div>}
    </div>
  )
}
