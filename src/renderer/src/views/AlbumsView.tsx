import { useEffect } from 'react'
import { useLibraryStore } from '../stores/libraryStore'
import { useNavStore } from '../stores/navStore'
import { CoverImage } from '../components/CoverImage'
import { LoadError } from '../components/LoadError'

export function AlbumsView() {
  // 只读专辑自己那一格 error / loading：曲目或艺术家失败不该影响这一页，
  // 一次失败的曲目请求更不该把已经渲染好的网格替换成错误屏。
  const { albums, albumsLoading, albumsError, loadAlbums } = useLibraryStore()
  /** 点卡片进详情。分区（侧边栏高亮）刻意不动，见 navStore.detail 的说明。 */
  const openDetail = useNavStore((s) => s.openDetail)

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
          /* 卡片是 <button> 而不是加了 onClick 的 <div>：键盘 Tab 能到、
             回车/空格能开，读屏会念成「按钮」。里面没有任何交互元素，
             所以不存在嵌套按钮的问题。 */
          <button
            type="button"
            className="album-card"
            key={a.guid}
            aria-label={`打开专辑 ${a.name}`}
            onClick={() =>
              openDetail({
                kind: 'album',
                guid: a.guid,
                name: a.name,
                coverId: a.coverId,
                // 副标题用艺术家（官方专辑页就是「艺术家 · 年份」那一行）。
                subtitle: a.artists.map((x) => x.name).join('、'),
              })
            }
          >
            {/* 封面与计数小标包一层：小标要压在封面右下角（官方那样），
                绝对定位需要一个 position:relative 的祖先。 */}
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
