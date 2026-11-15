import type { Album, Artist, SearchKind } from '@shared/types'
import { CoverImage } from '../components/CoverImage'
import { LoadError } from '../components/LoadError'
import { TrackList } from '../components/TrackList'
import { setSearchKind, useSearchAlbumsStore, useSearchArtistsStore, useSearchQuery, useSearchStore } from '../stores/libraryStore'
import { useNavStore } from '../stores/navStore'

const TABS: Array<{ kind: SearchKind; label: string }> = [
  { kind: 'tracks', label: '歌曲' },
  { kind: 'albums', label: '专辑' },
  { kind: 'artists', label: '艺术家' },
]

function SearchTabs({ kind }: { kind: SearchKind }) {
  return (
    <nav className="search-tabs" aria-label="搜索类别" role="tablist">
      {TABS.map((tab) => (
        <button
          key={tab.kind}
          type="button"
          className={`search-tab${kind === tab.kind ? ' search-tab--active' : ''}`}
          role="tab"
          aria-selected={kind === tab.kind}
          onClick={() => { void setSearchKind(tab.kind) }}
        >
          {tab.label}
        </button>
      ))}
    </nav>
  )
}

function SearchHeader({ title, total, noun }: { title: string; total: number; noun: string }) {
  return (
    <header className="view-header">
      <div className="view-header-text">
        <h2>{title}</h2>
        <span className="view-count">{total} {noun}</span>
      </div>
    </header>
  )
}

function SearchAlbumResults() {
  const { items, total, loading, error, lastPage, load } = useSearchAlbumsStore()
  const openDetail = useNavStore((state) => state.openDetail)
  const retry = () => void load(lastPage + 1)

  if (error && items.length === 0) {
    return <><SearchHeader title="专辑搜索" total={total} noun="张" /><LoadError className="view-error" message={error} disabled={loading} onRetry={retry} /></>
  }

  return (
    <>
      <SearchHeader title="专辑搜索" total={total} noun="张" />
      {error && <LoadError className="view-error-banner" message={error} disabled={loading} onRetry={retry} />}
      {lastPage > 0 && items.length === 0 && <div className="view-empty">没有找到匹配的专辑</div>}
      <div className="album-grid">
        {items.map((album: Album) => (
          <button
            key={album.guid}
            type="button"
            className="album-card"
            aria-label={`打开专辑 ${album.name}`}
            onClick={() => openDetail({
              kind: 'album', guid: album.guid, name: album.name, coverId: album.coverId,
              subtitle: album.artists.map((artist) => artist.name).join('、'),
            })}
          >
            <div className="album-card-art">
              <CoverImage coverId={album.coverId} size={150} fluid alt={album.name} />
              <span className="album-badge">{album.trackCount}</span>
            </div>
            <div className="album-name" title={album.name}>{album.name}</div>
            <div className="album-meta">{album.trackCount} 首</div>
          </button>
        ))}
      </div>
      {loading && <div className="view-loading"><span className="spinner" aria-hidden="true" />正在搜索…</div>}
      {!error && !loading && items.length < total && (
        <button type="button" className="search-load-more" onClick={() => void load(lastPage + 1)}>加载更多专辑</button>
      )}
      {error && items.length > 0 && <button type="button" className="search-load-more" disabled={loading} onClick={retry}>重试加载</button>}
    </>
  )
}

function SearchArtistResults() {
  const { items, total, loading, error, lastPage, load } = useSearchArtistsStore()
  const openDetail = useNavStore((state) => state.openDetail)
  const retry = () => void load(lastPage + 1)

  if (error && items.length === 0) {
    return <><SearchHeader title="艺术家搜索" total={total} noun="位" /><LoadError className="view-error" message={error} disabled={loading} onRetry={retry} /></>
  }

  return (
    <>
      <SearchHeader title="艺术家搜索" total={total} noun="位" />
      {error && <LoadError className="view-error-banner" message={error} disabled={loading} onRetry={retry} />}
      {lastPage > 0 && items.length === 0 && <div className="view-empty">没有找到匹配的艺术家</div>}
      <div className="album-grid album-grid--artists">
        {items.map((artist: Artist) => (
          <button
            key={artist.guid}
            type="button"
            className="album-card"
            aria-label={`打开艺术家 ${artist.name}`}
            onClick={() => openDetail({
              kind: 'artist', guid: artist.guid, name: artist.name, coverId: artist.coverId,
              subtitle: artist.albumCount > 0 ? `${artist.albumCount} 张专辑` : undefined,
            })}
          >
            <div className="album-card-art">
              <CoverImage coverId={artist.coverId} size={150} fluid alt={artist.name} />
              <span className="album-badge">{artist.trackCount}</span>
            </div>
            <div className="album-name" title={artist.name}>{artist.name}</div>
            <div className="album-meta">{artist.trackCount} 首 · {artist.albumCount} 张专辑</div>
          </button>
        ))}
      </div>
      {loading && <div className="view-loading"><span className="spinner" aria-hidden="true" />正在搜索…</div>}
      {!error && !loading && items.length < total && (
        <button type="button" className="search-load-more" onClick={() => void load(lastPage + 1)}>加载更多艺术家</button>
      )}
      {error && items.length > 0 && <button type="button" className="search-load-more" disabled={loading} onClick={retry}>重试加载</button>}
    </>
  )
}

export function SearchView() {
  const kind = useSearchQuery((state) => state.kind)
  const query = useSearchQuery((state) => state.query)
  const trackState = useSearchStore((state) => state)
  const albumState = useSearchAlbumsStore((state) => state)
  const artistState = useSearchArtistsStore((state) => state)
  const total = kind === 'tracks' ? trackState.total : kind === 'albums' ? albumState.total : artistState.total

  return (
    <div className="search-results-view">
      <div className="search-results-summary">
        <span>“{query}” 的搜索结果</span>
        <span>{total} 项</span>
      </div>
      <SearchTabs kind={kind} />
      {kind === 'tracks'
        ? <TrackList useList={useSearchStore} title="歌曲搜索" emptyText="没有找到匹配的歌曲" autoLoad={false} />
        : kind === 'albums' ? <SearchAlbumResults /> : <SearchArtistResults />}
    </div>
  )
}
