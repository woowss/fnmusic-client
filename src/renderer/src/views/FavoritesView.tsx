import { useFavoritesStore } from '../stores/libraryStore'
import { TrackList } from '../components/TrackList'

/** 我的收藏（GET /favorite-track/list）。与全部曲目同一张表，独立的分页状态。 */
export function FavoritesView() {
  return (
    <TrackList
      useList={useFavoritesStore}
      title="我的收藏"
      emptyText="还没有收藏的曲目"
      // 官方「收藏」页头是橙色渐变大色块 + 爱心。
      hero="likes"
    />
  )
}
