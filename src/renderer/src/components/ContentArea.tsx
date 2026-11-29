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
import { NasSaveView } from '../views/NasSaveView'
import { LocalPipeView } from '../views/LocalPipeView'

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
    case 'nas-save':
      return <NasSaveView />
    case 'local-pipe':
      return <LocalPipeView />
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
const SECTION_ORDER: Record<NavSection, number> = {
  tracks: 0,
  albums: 1,
  artists: 2,
  favorites: 3,
  history: 4,
  'nas-save': 5,
  'local-pipe': 6,
  playlists: 7,
  search: 8,
}

type ViewTransitionKind = 'initial' | 'tab-down' | 'tab-up' | 'push' | 'pop'

function computeTransition(
  prev: { section: NavSection; hasSub: boolean; subKey: string } | null,
  next: { section: NavSection; hasSub: boolean; subKey: string },
): ViewTransitionKind {
  if (!prev) return 'initial'
  if (!prev.hasSub && next.hasSub) return 'push'
  if (prev.hasSub && !next.hasSub) return 'pop'
  if (prev.hasSub && next.hasSub && prev.subKey !== next.subKey) return 'push'
  const prevIdx = SECTION_ORDER[prev.section] ?? 0
  const nextIdx = SECTION_ORDER[next.section] ?? 0
  return nextIdx >= prevIdx ? 'tab-down' : 'tab-up'
}

export function ContentArea() {
  const section = useNavStore((s) => s.section)
  const detail = useNavStore((s) => s.detail)
  const playlistTarget = useNavStore((s) => s.playlistTarget)
  const query = useSearchQuery((s) => s.query)
  const submission = useSearchQuery((s) => s.submission)
  const searchKind = useSearchQuery((s) => s.kind)
  const areaRef = useRef<HTMLElement>(null)

  const listKey = playlistTarget
    ? `playlist:${playlistTarget.guid}`
    : detail
      ? `detail:${detail.kind}:${detail.guid}`
      : section === 'search'
        ? `search:${query}:${submission}:${searchKind}`
        : section

  const stageKey = playlistTarget
    ? `playlist:${playlistTarget.guid}`
    : detail
      ? `detail:${detail.kind}:${detail.guid}`
      : section

  const hasSub = Boolean(playlistTarget || detail)
  const navSnap = { section, hasSub, subKey: stageKey }
  const prevNavRef = useRef<{ section: NavSection; hasSub: boolean; subKey: string } | null>(null)
  const transitionKind = computeTransition(prevNavRef.current, navSnap)
  useEffect(() => {
    prevNavRef.current = { section, hasSub, subKey: stageKey }
  }, [section, hasSub, stageKey])

  useEffect(() => {
    const el = areaRef.current
    if (!el) return
    el.scrollTop = 0
    if (el.parentElement) el.parentElement.dataset.scrolled = 'false'
  }, [listKey])

  return (
    <main
      className="content-area"
      ref={areaRef}
      onScroll={(event) => {
        const el = event.currentTarget
        if (el.parentElement) {
          el.parentElement.dataset.scrolled = el.scrollTop > 8 ? 'true' : 'false'
        }
      }}
    >
      {/* key 带上实体身份：换专辑时强制重挂 DetailView，
          它挂载时才会 reset + 取第 1 页（见 DetailView 的说明）。 */}
      <div className="view-stage" key={stageKey} data-transition={transitionKind}>
        {playlistTarget
          ? <PlaylistDetailView key={playlistTarget.guid} target={playlistTarget} />
          : detail
            ? <DetailView key={`${detail.kind}:${detail.guid}`} target={detail} />
            : sectionView(section)}
      </div>
    </main>
  )
}
