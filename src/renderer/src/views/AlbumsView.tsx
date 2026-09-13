import { useEffect } from 'react'
import { useLibraryStore } from '../stores/libraryStore'
import { CoverImage } from '../components/CoverImage'

export function AlbumsView() {
  const { albums, loadAlbums, error } = useLibraryStore()

  useEffect(() => {
    void loadAlbums()
  }, [loadAlbums])

  if (error) return <div className="view-error">加载失败：{error}</div>
  if (albums.length === 0) return <div className="view-loading">加载中…</div>

  return (
    <div>
      <header className="view-header">
        <h2>专辑</h2>
        <span className="view-count">{albums.length} 张</span>
      </header>
      <div className="album-grid">
        {albums.map((a) => (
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
