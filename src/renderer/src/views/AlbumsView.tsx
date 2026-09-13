import { useEffect } from 'react'
import { useLibraryStore } from '../stores/libraryStore'
import { CoverImage } from '../components/CoverImage'
import { LoadError } from '../components/LoadError'

export function AlbumsView() {
  // 只读专辑自己那一格 error / loading：曲目或艺术家失败不该影响这一页，
  // 一次失败的曲目请求更不该把已经渲染好的网格替换成错误屏。
  const { albums, albumsLoading, albumsError, loadAlbums } = useLibraryStore()

  useEffect(() => {
    void loadAlbums()
  }, [loadAlbums])

  const retry = () => void loadAlbums()

  // 与 TracksView 的 R17 先例一致：**一张都没有**时才是整屏错误 + 重试
  // （冷启动 NAS 不可达就是这个形状）；已经有卡片时错误降级为行内提示条，
  // 网格留在屏幕上——下面那个分支。
  if (albumsError && albums.length === 0) {
    return (
      <div>
        <header className="view-header">
          <h2>专辑</h2>
        </header>
        <LoadError className="view-error" message={albumsError} disabled={albumsLoading} onRetry={retry} />
      </div>
    )
  }

  // 一张都没有有两种：还在加载（albumsLoading）与加载完了但库是空的。
  // 少了 loading 标志，没有专辑的服务器会永远显示「加载中…」。
  if (albums.length === 0) {
    return (
      <div>
        <header className="view-header">
          <h2>专辑</h2>
        </header>
        {albumsLoading
          ? <div className="view-loading"><span className="spinner" aria-hidden="true" />加载中…</div>
          : <div className="view-empty">暂无专辑</div>}
      </div>
    )
  }

  return (
    <div>
      <header className="view-header">
        <h2>专辑</h2>
        <span className="view-count">{albums.length} 张</span>
      </header>
      {albumsError && (
        <LoadError
          className="view-error-banner"
          message={albumsError}
          disabled={albumsLoading}
          onRetry={retry}
        />
      )}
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
