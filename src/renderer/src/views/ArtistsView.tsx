import { useEffect } from 'react'
import { useLibraryStore } from '../stores/libraryStore'
import { CoverImage } from '../components/CoverImage'

export function ArtistsView() {
  const { artists, loadArtists, error } = useLibraryStore()

  useEffect(() => {
    void loadArtists()
  }, [loadArtists])

  if (error) return <div className="view-error">加载失败：{error}</div>
  if (artists.length === 0) return <div className="view-loading">加载中…</div>

  return (
    <div>
      <header className="view-header">
        <h2>艺术家</h2>
        <span className="view-count">{artists.length} 位</span>
      </header>
      <div className="album-grid">
        {artists.map((a) => (
          <div className="album-card" key={a.guid}>
            <CoverImage coverId={a.coverId} size={160} alt={a.name} />
            <div className="album-name" title={a.name}>{a.name}</div>
            <div className="album-meta">{a.trackCount} 首</div>
          </div>
        ))}
      </div>
    </div>
  )
}
