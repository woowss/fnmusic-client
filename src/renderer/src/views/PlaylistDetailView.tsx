import { useEffect } from 'react'
import type { Playlist } from '@shared/types'
import { LoadError } from '../components/LoadError'
import { TrackList } from '../components/TrackList'
import { usePlaylistStore, usePlaylistTrackStore } from '../stores/playlistStore'
import { useNavStore } from '../stores/navStore'
import { playlistSourceLabel } from '@shared/playlistSource'

export function PlaylistDetailView({ target }: { target: Playlist }) {
  const activePlaylist = usePlaylistStore((s) => s.activePlaylist)
  const detailLoading = usePlaylistStore((s) => s.playlistDetailLoading)
  const detailError = usePlaylistStore((s) => s.playlistDetailError)
  const playAllLoading = usePlaylistStore((s) => s.playAllLoading)
  const playAllLoaded = usePlaylistStore((s) => s.playAllLoaded)
  const playAllError = usePlaylistStore((s) => s.playAllError)
  const selectPlaylist = usePlaylistStore((s) => s.selectPlaylist)
  const retryPlaylistDetail = usePlaylistStore((s) => s.retryPlaylistDetail)
  const playAll = usePlaylistStore((s) => s.playAll)
  const closePlaylist = useNavStore((s) => s.closePlaylist)

  useEffect(() => {
    void selectPlaylist(target)
    return () => usePlaylistStore.getState().invalidateSelection(target.guid)
  }, [selectPlaylist, target])

  if (!activePlaylist || activePlaylist.guid !== target.guid) {
    return (
      <div>
        <header className="view-header">
          <h2>{target.name}</h2>
        </header>
        <div className="view-loading"><span className="spinner" aria-hidden="true" />正在打开歌单…</div>
      </div>
    )
  }

  return (
    <div className="playlist-detail-view">
      {detailError && (
        <LoadError
          className="view-error-banner"
          message={detailError}
          disabled={detailLoading}
          onRetry={() => void retryPlaylistDetail()}
        />
      )}
      {playAllError && (
        <LoadError
          className="view-error-banner"
          message={`完整歌单加载失败：${playAllError}`}
          disabled={playAllLoading}
          onRetry={() => void playAll()}
        />
      )}
      <TrackList
        useList={usePlaylistTrackStore}
        title={activePlaylist.name}
        emptyText="这个歌单还没有曲目"
        autoLoad={false}
        detail={{
          coverId: activePlaylist.coverId,
          sourceLabel: playlistSourceLabel(activePlaylist),
          initialTrackCount: activePlaylist.trackCount,
          onBack: closePlaylist,
          onPlayAll: () => void playAll(),
          playAllLoading,
          playAllLoaded,
          // The summary count can be stale or missing. Let the full-play request
          // determine whether the server actually has tracks before touching the queue.
          playAllDisabled: false,
        }}
      />
    </div>
  )
}
