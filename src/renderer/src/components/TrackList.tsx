import { useEffect, useRef } from 'react'
import type { StoreApi, UseBoundStore } from 'zustand'
import type { Track } from '@shared/types'
import type { PagedListState } from '../stores/pagedList'
import { CoverImage } from './CoverImage'
import { LoadError } from './LoadError'
import { usePlayerStore } from '../stores/playerStore'

function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export interface TrackListProps {
  /**
   * 这个列表的分页 store。四个列表（全部曲目 / 收藏 / 历史 / 搜索）各有各的实例，
   * 状态形状由 createPagedList 保证一致——这正是同一个组件能服务四者的原因。
   */
  useList: UseBoundStore<StoreApi<PagedListState<Track>>>
  title: string
  /** 加载成功但一条都没有时的文案（区别于「加载中」与「加载失败」） */
  emptyText: string
  /**
   * 挂载时是否自动取第 1 页。
   * 搜索传 false：查询由搜索框显式发起（searchTracks 已经 reset + load(1)），
   * 这里再自动取一次会被在途守卫记成「被丢弃的重新开始」并补发，白白多发一轮请求。
   */
  autoLoad?: boolean
}

/**
 * 曲目表。全部曲目 / 我的收藏 / 播放历史 / 搜索结果 四个视图共用这一个组件。
 *
 * 抽出来的理由不只是「少写三遍表格」：错误处理的两条分支（一行都没有 → 整屏错误；
 * 已有行 → 行内提示条 + 重试）和「重试打的是失败的那一页（lastPage + 1）」这些语义，
 * 每个视图抄一份迟早会有一份走样。放在一处，四个列表天然一致。
 */
export function TrackList({ useList, title, emptyText, autoLoad = true }: TrackListProps) {
  const { items, total, loading, error, lastPage, load } = useList()

  useEffect(() => {
    if (autoLoad) void load(1)
  }, [autoLoad, load])

  // 重试一律打「失败的那一页」：列表为空时 lastPage === 0，正好重发第 1 页；
  // 已有行时（第 N 页翻页失败）补回第 N 页。不能写死 load(1)：
  // 那会把已加载的 100 行重新覆盖成第 1 页。
  const retry = () => void load(lastPage + 1)

  const sentinelRef = useRef<HTMLDivElement>(null)

  /**
   * 观察器回调。
   *
   * 必须放在 ref 里、且从 store 现取现判：回调若直接闭包渲染期的值，
   * effect 的依赖里就带上了一个每次渲染都新建的函数，观察器会不停
   * disconnect/observe——而每次 observe 都会立刻投递一次初始回调，
   * 于是「每个渲染尝试加载下一页」。这里 effect 只依赖两个布尔量的变化，
   * 回调本身跨渲染恒等。
   */
  const requestNext = useRef<() => void>(() => {})
  requestNext.current = () => {
    const s = useList.getState()
    // 在途守卫：观察器不能在加载中再触发一次。store 的 load() 自己也拦得住，
    // 但那次调用会被记成「被丢弃的重新开始」（page !== 1 时其实不会，只是白跑一趟），
    // 与其依赖那层语义，不如在源头就不发。
    if (s.loading) return
    // 出错时不自动重试：用户已经滚到底、哨兵停在视口里，观察器每次重新
    // 武装都会再打一次失败的请求，把一次失败放大成对一个坏服务端的死循环。
    // 恢复入口只有提示条上那个「重试」。
    if (s.error !== null) return
    if (s.items.length >= s.total) return
    void s.load(s.lastPage + 1)
  }

  const hasMore = items.length < total

  /**
   * 无限滚动：底部的哨兵进入视口就取下一下页。
   *
   * 依赖里带上 `loading` 是刻意的：一次加载落地后重新武装观察器。
   * 观察器只在**相交状态变化**时回调，若加载完哨兵仍在视口里（极短的页、
   * 或首屏很高），不重新武装就再也不会触发，列表会停在那里等用户抖一下滚动条。
   * 重新武装会立刻投递一次当前状态，于是自动继续往下取，直到填满视口或没有下一页。
   */
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || !hasMore) return
    // root 用真正的滚动容器（.content-area），rootMargin 才是以它为基准的
    // 「提前 200px 预取」；取不到就退回视口（root: null），行为仍然正确。
    const root = el.closest('.content-area')
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) requestNext.current()
      },
      { root, rootMargin: '200px' },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasMore, loading])

  const hasRows = items.length > 0
  // 「还没开始」与「加载完了但是空的」必须分开：首帧（effect 还没跑）
  // lastPage 是 0，此时不能把空列表当成「库里没有」。
  const settled = lastPage > 0 && !loading

  // 只有「一行都还没有」时才整屏报错。
  // 已经加载出行时，一次翻页失败（第 2 页瞬断）不能把屏幕上的 100 行换成一行红字：
  // 错误降级为表格上方的行内提示条。
  //
  // 这个分支**不渲染计数**：第 1 页就失败时 total 还是 0，
  // 于是页头会显示「全部曲目 0 首」，紧挨着下面那句「加载失败」——
  // 读起来像「你的曲库是空的」，而不是「这次请求没成功」。
  // 0 是「还没加载到」，不是「库里没有」。
  if (error && !hasRows) {
    return (
      <div className="tracks-view">
        <header className="view-header">
          <h2>{title}</h2>
        </header>
        <LoadError className="view-error" message={error} disabled={loading} onRetry={retry} />
        {loading && <div className="view-loading">加载中…</div>}
      </div>
    )
  }

  return (
    <div className="tracks-view">
      <header className="view-header">
        <h2>{title}</h2>
        <span className="view-count">{total} 首</span>
      </header>

      {error && (
        <LoadError
          className="view-error-banner"
          message={error}
          disabled={loading}
          onRetry={retry}
        />
      )}

      {settled && !hasRows && <div className="view-empty">{emptyText}</div>}

      <div className="track-table">
        <div className="track-row track-row--head">
          <span className="col-index">#</span>
          <span className="col-title">标题</span>
          <span className="col-artist">艺术家</span>
          <span className="col-album">专辑</span>
          <span className="col-duration">时长</span>
        </div>

        {items.map((t, i) => (
          <div
            className="track-row"
            key={t.guid}
            onDoubleClick={() => void usePlayerStore.getState().playQueue(items, i)}
          >
            <span className="col-index">{i + 1}</span>
            <span className="col-title">
              <CoverImage coverId={t.coverId} size={36} alt={t.title} />
              <span className="track-title-text">{t.title}</span>
            </span>
            <span className="col-artist">{t.artists.map((a) => a.name).join('、') || '—'}</span>
            <span className="col-album">{t.album?.name ?? '—'}</span>
            <span className="col-duration">{formatDuration(t.duration)}</span>
          </div>
        ))}
      </div>

      {loading && <div className="view-loading">加载中…</div>}

      {/* 无限滚动的哨兵。没有可点的控件了——「加载更多」按钮已删除，
          翻页由它进入视口触发。高度为 0，不占视觉位置。 */}
      <div className="list-sentinel" ref={sentinelRef} aria-hidden="true" />
    </div>
  )
}
