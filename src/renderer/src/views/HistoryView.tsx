import { useHistoryStore } from '../stores/libraryStore'
import { TrackList } from '../components/TrackList'

/** 播放历史（GET /play-history/list）。同样是一张曲目表，独立的错误槽与页码。 */
export function HistoryView() {
  return (
    <TrackList
      useList={useHistoryStore}
      title="播放历史"
      emptyText="还没有播放记录"
      // 官方「最近」页头是绿色渐变大色块 + 时钟。
      hero="recent"
    />
  )
}
