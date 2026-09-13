import { useTracksStore } from '../stores/libraryStore'
import { TrackList } from '../components/TrackList'

/**
 * 全部曲目。表格、无限滚动、错误处理全在 TrackList 里，
 * 这里只负责「用哪个 store、叫什么名字、空列表说什么」。
 */
export function TracksView() {
  return (
    <TrackList
      useList={useTracksStore}
      title="全部曲目"
      emptyText="曲库还是空的"
    />
  )
}
