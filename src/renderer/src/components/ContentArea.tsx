import { useEffect, useRef } from 'react'
import { useNavStore, type NavSection } from '../stores/navStore'
import { useSearchQuery } from '../stores/libraryStore'
import { TracksView } from '../views/TracksView'
import { AlbumsView } from '../views/AlbumsView'
import { ArtistsView } from '../views/ArtistsView'
import { FavoritesView } from '../views/FavoritesView'
import { HistoryView } from '../views/HistoryView'
import { DetailView } from '../views/DetailView'
import { PlaylistsView } from '../views/PlaylistsView'
import { PlaylistDetailView } from '../views/PlaylistDetailView'
import { SearchView } from '../views/SearchView'

function sectionView(section: NavSection) {
  switch (section) {
    case 'albums':
      return <AlbumsView />
    case 'artists':
      return <ArtistsView />
    case 'favorites':
      return <FavoritesView />
    case 'history':
      return <HistoryView />
    case 'playlists':
      return <PlaylistsView />
    // 搜索结果是 TrackList 的第四个用户，但它不是一个「栏目」：
    // 没有侧边栏入口，唯一的入口是搜索框。查询由搜索框发起，
    // 所以这里 autoLoad=false —— 否则每次切回来都会重发一遍同一个查询。
    case 'search':
      return <SearchView />
    case 'tracks':
    default:
      return <TracksView />
  }
}

/**
 * 内容区。
 *
 * 滚动容器（`.content-area`）就在这里，而不是在 `App` 里包一层：
 * 它**从不重挂载**（换分区只换里面的视图），所以 `scrollTop` 会跨分区带过去——
 * 在专辑页滚到底再点「全部曲目」，曲目表会从半截开始显示。
 * 归零必须发生在「分区变了」这一刻，只有拿着这个 DOM 节点的这里做得到。
 *
 * 它同时也是 TrackList 里 IntersectionObserver 的 root：
 * 「快到底了」的判断必须以真正的滚动容器为基准。
 */
export function ContentArea() {
  const section = useNavStore((s) => s.section)
  const detail = useNavStore((s) => s.detail)
  const playlistTarget = useNavStore((s) => s.playlistTarget)
  const query = useSearchQuery((s) => s.query)
  const submission = useSearchQuery((s) => s.submission)
  const searchKind = useSearchQuery((s) => s.kind)
  const areaRef = useRef<HTMLElement>(null)

  // 「当前显示的是哪一个列表」。搜索不是换分区就够的：在结果页上再搜一次时
  // section 一直就是 'search'，只有关键词变了——那也是换了一个列表，
  // 必须回到顶部。否则新结果会顶着上一次的 scrollTop 渲染（屏幕上是中段），
  // 而且底部哨兵当场就在视口里，列表会立刻自行多取一页。
  //
  // submission 这一项管的是「再搜一次同一个词」：关键词没变、列表却重新取过了，
  // 那也是一次重新开始，同样得回到顶部。
  //
  // 详情压在分区之上：点开另一张专辑是换了一个列表（虽然 section 没变），
  // 所以从专辑 A 的曲目表中间点进专辑 B，也得从顶部开始看。
  const listKey = playlistTarget
    ? `playlist:${playlistTarget.guid}`
    : detail
      ? `detail:${detail.kind}:${detail.guid}`
      : section === 'search'
        ? `search:${query}:${submission}:${searchKind}`
        : section

  useEffect(() => {
    if (areaRef.current) areaRef.current.scrollTop = 0
  }, [listKey])

  return (
    <main className="content-area" ref={areaRef}>
      {/* key 带上实体身份：换专辑时强制重挂 DetailView，
          它挂载时才会 reset + 取第 1 页（见 DetailView 的说明）。 */}
      {playlistTarget
        ? <PlaylistDetailView key={playlistTarget.guid} target={playlistTarget} />
        : detail
          ? <DetailView key={`${detail.kind}:${detail.guid}`} target={detail} />
          : sectionView(section)}
    </main>
  )
}
