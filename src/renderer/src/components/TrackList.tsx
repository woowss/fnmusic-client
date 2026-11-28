import { useEffect, useRef, type MouseEvent } from 'react'
import type { StoreApi, UseBoundStore } from 'zustand'
import type { Track } from '@shared/types'
import type { PagedListState } from '../stores/pagedList'
import { CoverImage } from './CoverImage'
import { LoadError } from './LoadError'
import { playingRowIndex } from './playingRow'
import { usePlayerStore } from '../stores/playerStore'
import { useFavoriteStore } from '../stores/favoriteStore'
import { useFavoritesStore } from '../stores/libraryStore'
import { useNavStore } from '../stores/navStore'
import { useNasSaveStore } from '../stores/nasSaveStore'

function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/** 无限滚动的预取余量：观察器的 rootMargin，也是下面主动复查用的同一段距离。 */
const PRELOAD_MARGIN = 200

/**
 * 行封面尺寸。
 *
 * 40px 是**官方**的值（官方行高 48px、封面 40px）。上一版这里是 52px / 行高 72px
 * 的「宽松大封面」，那是按「封面是唯一能一眼认歌的东西」推出来的取舍；
 * 向官方看齐意味着反过来一档：官方那张表靠**列**（收藏 / 时长 / 大小 / 格式）
 * 与两行式的「歌曲」格承载信息，密度本身就是它的样子，封面只是行首的一个色块。
 *
 * 两个值都收在 styles.css 的 `--row-cover` / `--row-h` 里，要回到宽松版
 * 只需要改那两行加上这里的 52。
 */
const COVER_SIZE = 40

/**
 * 文件大小。官方那一列写作「124 MB」/「501 KB」，不是字节数。
 * 拿不到 audioSpec 的老服务端（或字段为空）显示「—」，不显示「0 B」——
 * 后者读起来像「这个文件是空的」。
 */
function formatSize(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

/**
 * 收藏列的爱心。
 *
 * 收藏写入经主进程 API 执行；请求成功前保留服务器状态，失败时保留原状态并提示。
 * 已收藏是实心 + 主色，未收藏是空心 + 暗色，与官方那一列的视觉一致。
 */
function HeartIcon({ filled }: { filled: boolean }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M8 13.3 3.5 8.8a2.7 2.7 0 0 1 3.8-3.8L8 5.7l.7-.7a2.7 2.7 0 0 1 3.8 3.8z"
        fill={filled ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function FavoriteButton({ track, isFavoritesList }: { track: Track; isFavoritesList: boolean }) {
  const override = useFavoriteStore((state) => state.overrides[track.guid])
  const pending = useFavoriteStore((state) => state.pending[track.guid] === true)
  const error = useFavoriteStore((state) => state.errors[track.guid])
  const isFavorite = override ?? track.isFavorite

  async function toggle(event: MouseEvent<HTMLButtonElement>) {
    event.stopPropagation()
    const changed = await useFavoriteStore.getState().setFavorite(track.guid, !isFavorite)
    if (!changed || !isFavoritesList) return
    const favorites = useFavoritesStore.getState()
    favorites.reset()
    void useFavoritesStore.getState().load(1)
  }

  return (
    <span className="col-fav-wrap">
      <button
        type="button"
        className={`favorite-toggle${isFavorite ? ' col-fav--on' : ''}`}
        aria-label={isFavorite ? `取消收藏 ${track.title}` : `收藏 ${track.title}`}
        aria-pressed={isFavorite}
        title={error ?? (pending ? '正在更新收藏…' : isFavorite ? '取消收藏' : '收藏')}
        disabled={pending}
        onClick={toggle}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <HeartIcon filled={isFavorite} />
      </button>
      {error && <span className="favorite-error" role="alert">{error}</span>}
    </span>
  )
}

function TrackActionIcon({ kind }: { kind: 'play' | 'add' | 'download' | 'check' }) {
  if (kind === 'play') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M8 5.5 18.5 12 8 18.5z" fill="currentColor" />
      </svg>
    )
  }
  if (kind === 'download') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="M7 17.5h10.5a4 4 0 0 0 .7-7.9A5.5 5.5 0 0 0 7.4 8.2 4.5 4.5 0 0 0 7 17.5Zm5-6.5v5.5m0 0-2.3-2.3M12 16.5l2.3-2.3"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

function TrackNasSaveButton({ track }: { track: Track }) {
  const query = `${track.title} ${track.artists.map((a) => a.name).join(' ')}`.trim()
  return (
    <button
      type="button"
      className="track-action"
      onClick={(event) => {
        event.stopPropagation()
        useNavStore.getState().setSection('nas-save')
        void useNasSaveStore.getState().prepareSearch(query)
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      aria-label={`从网易云搜索并保存到 NAS：${track.title}`}
      title="从网易云搜歌并保存到 NAS"
    >
      <TrackActionIcon kind="download" />
    </button>
  )
}

/**
 * 「收藏 / 最近」页头上那块渐变方块里的图标。官方这两页的页头是一张大色块
 * （收藏是橙色渐变 + 爱心，最近是绿色渐变 + 时钟），不是一行纯文字标题。
 */
function HeroIcon({ kind }: { kind: 'likes' | 'recent' }) {
  if (kind === 'likes') {
    return (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path
          d="M24 39 8.8 23.8a8.6 8.6 0 0 1 12.2-12.2L24 14.6l3-3a8.6 8.6 0 0 1 12.2 12.2z"
          fill="currentColor"
        />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <path
        d="M24 12v13l9 5.4M41 24a17 17 0 1 1-5-12M41 7v8h-8"
        fill="none"
        stroke="currentColor"
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * 哨兵此刻是否【已经在视口里】（含与观察器相同的 200px 预取余量）。
 *
 * 几何必须和观察器那一份对齐，否则两条触发路径会在边界上打架：
 * - root 是滚动容器 `.content-area`（`IntersectionObserver` 的 root），
 *   就用它的盒子当可视区；取不到时退回视口（root: null 的等价物）。
 * - rootMargin 是四边各 200px，所以可视区上下都要撑开 200px 再比。
 * - 相交判据与「矩形是否重叠」等价：box.top ≤ 下边界 且 box.bottom ≥ 上边界。
 */
function sentinelInView(el: HTMLElement, root: Element | null): boolean {
  const box = el.getBoundingClientRect()
  const view = root?.getBoundingClientRect() ?? null
  const top = (view ? view.top : 0) - PRELOAD_MARGIN
  const bottom = (view ? view.bottom : window.innerHeight) + PRELOAD_MARGIN
  return box.top <= bottom && box.bottom >= top
}

/**
 * 「加载中」这一行。
 *
 * 抽成一个组件是为了四个列表（全部曲目 / 收藏 / 历史 / 搜索）里长得一模一样：
 * 之前它只是一行灰字，翻页时要靠读字才知道还在转。加了转圈（纯 CSS，无依赖）
 * 与内边距之后，它在屏幕底部是一个看得见的块，而不是一行容易被忽略的小字。
 * 文案不变：`textContent` 仍是「加载中…」，沿用它的断言不需要改。
 */
function LoadingRow() {
  return (
    <div className="view-loading">
      <span className="spinner" aria-hidden="true" />
      加载中…
    </div>
  )
}

/**
 * 详情页的返回键。
 *
 * 抽成组件是因为它要在**两个**分支里出现：正常渲染（有曲目）与失败态。
 * 失败态漏了它的话，点开一张取不回来的专辑就出不去了。
 */
function DetailBackButton({ onBack }: { onBack(): void }) {
  return (
    <button className="detail-back" onClick={onBack} aria-label="返回">
      {/* 左箭头用内联 SVG 而不是 ←：容器里没有字体兜底，
          这个字符在不同字体下大小差得很明显。 */}
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="M15 5 8 12l7 7"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  )
}

export interface TrackListProps {
  /**
   * 这个列表的分页 store。曲库列表、歌单曲目与搜索各有独立实例，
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
  /**
   * 页头的形态。`likes` / `recent` 会渲染官方那种「渐变大色块 + 图标」的页头
   * （收藏是橙色爱心、最近是绿色时钟）；不传就是普通的一行标题 + 计数。
   *
   * 这是纯表现：两个值都只是给根节点加一个类名，标题文字、计数、DOM 里的
   * `.view-header h2` 与 `.view-count` 一个都不变。
   */
  hero?: 'likes' | 'recent'
  /**
   * 详情页头（点开专辑 / 歌手之后）。传了它就渲染成详情形态：
   * 返回键 + 大封面 + 标题 + 副标题 + 「播放全部」，而 `h2` 里仍然是标题、
   * `.view-count` 里仍然是「N 首」——既有的页头约定一个都不破。
   *
   * 做成 TrackList 的一部分而不是在详情视图里另起一个页头：那样页面上会出现
   * **两个** `.view-header`（一个来自这里、一个来自外面），标题与计数各认一个，
   * 断言与读屏都会拿到前一个。
   */
  detail?: {
    coverId: string | null
    subtitle?: string
    /** Optional summary count shown only until the first track page succeeds. */
    initialTrackCount?: number
    sourceLabel?: string | null
    onBack(): void
    /** 自定义详情页的「全部播放」流程；歌单首屏先开始播放，后续页面再追加。 */
    onPlayAll?(): void
    playAllLoading?: boolean
    playAllLoaded?: number
    playAllDisabled?: boolean
    playAllError?: string | null
  }
}

function DetailPlayButton({ detail, items }: {
  detail: NonNullable<TrackListProps['detail']>
  items: Track[]
}) {
  return (
    <button
      className="detail-play"
      onClick={() => detail.onPlayAll
        ? detail.onPlayAll()
        : void usePlayerStore.getState().playQueue(items, 0)}
      disabled={detail.playAllLoading
        ? false
        : detail.playAllDisabled ?? items.length === 0}
    >
      {detail.playAllLoading
        ? `已载入 ${detail.playAllLoaded ?? 0} 首 · 取消`
        : detail.playAllError ? '重试播放全部' : '播放全部'}
    </button>
  )
}

/**
 * 曲目表。全部曲目 / 我的收藏 / 播放历史 / 搜索结果 / 歌单详情共用这一个组件。
 *
 * 抽出来的理由不只是「少写三遍表格」：错误处理的两条分支（一行都没有 → 整屏错误；
 * 已有行 → 行内提示条 + 重试）和「重试打的是失败的那一页（lastPage + 1）」这些语义，
 * 每个视图抄一份迟早会有一份走样。放在一处，四个列表天然一致。
 */
export function TrackList({ useList, title, emptyText, autoLoad = true, hero, detail }: TrackListProps) {
  const { items, total, loading, error, lastPage, load } = useList()

  /**
   * 当前播放的是列表里的哪一行。判定逻辑在 playingRow.ts 里（纯函数，单独测）：
   * 先认对象身份，再在「确实是同一份列表」的前提下按 guid + 第几次出现认行。
   *
   * 这里只说为什么要这么绕：最初用的是**数组引用相等**（`s.queue === items`），
   * 而引用在正常使用中一直被换掉——翻页追加拼的是新数组、分区切换会重挂载
   * 并重新 load(1)（对象全是新的）。两种情况都会让高亮凭空消失，
   * 而歌还在放、那一行还在屏幕上。
   *
   * 订阅的是 queue / currentIndex 与下面的 playing，都是引用或标量，不是 position：
   * 进度每几百毫秒变一次，订阅了会让整张表跟着重渲染。
   */
  const playingIndex = usePlayerStore((s) => playingRowIndex(items, s.queue, s.currentIndex, s.queueOrigins))
  const isPlaying = usePlayerStore((s) => s.playing)

  useEffect(() => {
    if (autoLoad) void load(1)
  }, [autoLoad, load])

  // 重试一律打「失败的那一页」：列表为空时 lastPage === 0，正好重发第 1 页；
  // 已有行时（第 N 页翻页失败）补回第 N 页。不能写死 load(1)：
  // 那会把已加载的 100 行重新覆盖成第 1 页。
  const retry = () => void load(lastPage + 1)

  const sentinelRef = useRef<HTMLDivElement>(null)

  /**
   * 「上一次自动请求时列表长什么样」（页码 + 行数）。
   *
   * 用来挡第四种情况：请求**成功**了、`lastPage` 也推进了，但这一页一行都没返回
   * （`items.length` 没变）而 `total` 仍然大于行数。此时哨兵位置纹丝不动，
   * 每次 `loading` 翻转都会重新武装观察器、再发一次请求——每个往返一次，
   * 可以无限发下去。上面三道闸（在途 / 有错 / 到底）都拦不住它，因为它一路都是
   * 「成功」。
   *
   * 判据刻意用「推进了」而不是「变了」：reset() 会让 lastPage 退回去（换分区、
   * 重新搜索），那是「重新开始」而不是「卡住」，不能误判成停手。
   */
  const lastProgressRef = useRef<{ lastPage: number; count: number } | null>(null)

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
    // 上一页成功但一行没长 → 停手。**不更新** lastProgressRef：停手之后就不再
    // 自动请求，直到用户点「重试」真的取回行数（行数一变，这里的判据自然不成立，
    // 自动翻页随之恢复）。
    const prev = lastProgressRef.current
    if (prev && s.lastPage > prev.lastPage && s.items.length === prev.count) return
    lastProgressRef.current = { lastPage: s.lastPage, count: s.items.length }
    void s.load(s.lastPage + 1)
  }

  const hasMore = items.length < total

  /**
   * 无限滚动：底部的哨兵进入视口就取下一下页。
   *
   * 依赖里带上 `loading` 是刻意的：一次加载落地后重新武装观察器。
   * 观察器只在**相交状态变化**时回调，若加载完哨兵仍在视口里（极短的页、
   * 或首屏很高），不重新武装就再也不会触发，列表会停在那里等用户抖一下滚动条。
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
      { root, rootMargin: `${PRELOAD_MARGIN}px` },
    )
    observer.observe(el)

    // 布防之后**当场复查一次**：哨兵可能【已经】在视口里，而观察器不会再吭声。
    //
    // 「重新武装会立刻投递一次当前状态」这句是不牢靠的：新观察器的初始通知要等到
    // 下一个渲染帧才发出，而那一帧的通知完全可能落在「上一次请求还在途」的窗口里，
    // 被 requestNext 的在途守卫整条吞掉——通知只来一次，哨兵位置又没变（这一页
    // 没把它顶出视口），于是再没有任何回调：界面既没有加载指示也没有错误，列表就是
    // 不再增长。窗口被遮挡、帧被节流时同理，通知干脆不发出。
    // 这里不等通知、不等下一帧，直接用 getBoundingClientRect() 量：在视口里就把
    // 下一页取回来。观察器仍然负责「用户滚动使它进入视口」那一半。
    //
    // 与观察器共用同一把闸，所以不会变成自转：在途 / 错误 / 到底 / 「上一页成功但
    // 一行没长」（lastProgressRef）四道守卫都在 requestNext 里，它自己拦住自己。
    if (sentinelInView(el, root)) requestNext.current()

    return () => observer.disconnect()
  }, [hasMore, loading])

  const hasRows = items.length > 0
  // Detail summaries are useful while page 1 is in flight. Once paging succeeds,
  // the API's total is authoritative (including for an empty result).
  const displayTotal = lastPage === 0 && detail?.initialTrackCount !== undefined
    ? detail.initialTrackCount
    : total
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
        {/* 详情页的失败态也必须带返回键与页头：不渲染它，用户点开一张专辑
            （加载失败）就卡在这一屏上，唯一的出路是去点侧边栏——
            而「回到专辑列表」这件事本来就在他最顺手的位置上。 */}
        <header className={`view-header${detail ? ' view-header--detail' : ''}`}>
          {detail && <DetailBackButton onBack={detail.onBack} />}
          {detail && (
            <div className="detail-art">
              <CoverImage coverId={detail.coverId} size={120} alt={title} />
            </div>
          )}
          <div className="view-header-text">
            <h2>{title}</h2>
            {detail?.subtitle && <span className="view-subtitle">{detail.subtitle}</span>}
            {detail?.sourceLabel && <span className="playlist-source-badge">{detail.sourceLabel}</span>}
          </div>
          {detail && <DetailPlayButton detail={detail} items={items} />}
        </header>
        {detail?.playAllError && (
          <div className="view-error-banner" role="alert">
            完整播放失败：{detail.playAllError}。可以重试播放全部。
          </div>
        )}
        <LoadError className="view-error" message={error} disabled={loading} onRetry={retry} />
        {loading && <LoadingRow />}
      </div>
    )
  }

  return (
    <div className="tracks-view">
      <header className={`view-header${hero ? ' view-header--hero' : ''}${detail ? ' view-header--detail' : ''}`}>
        {detail && <DetailBackButton onBack={detail.onBack} />}
        {detail && (
          <div className="detail-art">
            <CoverImage coverId={detail.coverId} size={120} alt={title} />
          </div>
        )}
        {hero && (
          <div className={`view-hero-art view-hero-art--${hero}`} aria-hidden="true">
            <HeroIcon kind={hero} />
          </div>
        )}
        <div className="view-header-text">
          <h2>{title}</h2>
          {detail?.subtitle && <span className="view-subtitle">{detail.subtitle}</span>}
          {detail?.sourceLabel && <span className="playlist-source-badge">{detail.sourceLabel}</span>}
          <span className="view-count">{displayTotal} 首</span>
        </div>
        {detail && <DetailPlayButton detail={detail} items={items} />}
      </header>

      {detail?.playAllError && (
        <div className="view-error-banner" role="alert">
          完整播放失败：{detail.playAllError}。可以重试播放全部。
        </div>
      )}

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
          <span className="col-title">歌曲</span>
          <span className="col-album">专辑</span>
          <span className="col-fav">收藏</span>
          <span className="col-duration">时长</span>
          <span className="col-size">大小</span>
          <span className="col-format">格式</span>
        </div>

        {/* key 不能只用 t.guid：**播放历史里同一个 guid 可以出现多次**——
            同一首歌播两次就是两条记录。实测的返回形状确认了这一点：
            `play-history/list` 返回的就是曲目形状的对象（`Paged<Track>`，
            `accessStatus` 出现在收藏/历史列表里），**没有**自己的条目 id，
            所以「播过两次」的两行在数据上真的只差位置。
            重复 key 会让 React 复用错 DOM 节点，双击时按索引取队列也会指错行。
            注意：`items.length` 为 1016 时这是常态而非边界情况。
            用「guid#下标」：既保证唯一，又让追加页里的旧行保持原来的 key。 */}
        {items.map((t, i) => (
          <div
            // 「当前播放」只是一个视觉标记，不影响数据与交互：整行仍然是
            // 双击起播的热区（行高从 48px 提到 72px，热区跟着变大）。
            className={`track-row${i === playingIndex ? ' track-row--playing' : ''}`}
            key={`${t.guid}#${i}`}
            onDoubleClick={() => void usePlayerStore.getState().playQueue(items, i)}
          >
            <span className="col-index">
              {/* 播放指示条。内联的三个空 <i>（纯 CSS 动画，不引图标依赖），
                  它们没有文本，所以 `.col-index` 的 textContent 仍是序号本身。 */}
              {i === playingIndex && (
                <span className={`playing-bars${isPlaying ? '' : ' playing-bars--paused'}`} aria-hidden="true">
                  <i /><i /><i />
                </span>
              )}
              {i + 1}
            </span>
            {/* 官方的「歌曲」格是上下两行：曲名在上、艺术家在下。
                艺术家那个 span 仍带 .col-artist —— 它没有变成别的东西，
                只是从独立一列挪进了这一格。 */}
            <span className="col-title">
              <CoverImage coverId={t.coverId} size={COVER_SIZE} alt={t.title} />
              <span className="track-title-meta">
                <span className="track-title-text">{t.title}</span>
                <span className="col-artist">{t.artists.map((a) => a.name).join('、') || '—'}</span>
              </span>
              <span className="track-actions">
                <button
                  type="button"
                  className="track-action"
                  onClick={(event) => {
                    event.stopPropagation()
                    void usePlayerStore.getState().playQueue(items, i)
                  }}
                  onDoubleClick={(event) => event.stopPropagation()}
                  aria-label={`播放 ${t.title}`}
                  title="播放"
                >
                  <TrackActionIcon kind="play" />
                </button>
                <button
                  type="button"
                  className="track-action"
                  onClick={(event) => {
                    event.stopPropagation()
                    usePlayerStore.getState().addToQueue(t, items, i)
                  }}
                  onDoubleClick={(event) => event.stopPropagation()}
                  aria-label={`加入队列 ${t.title}`}
                  title="加入队列"
                >
                  <TrackActionIcon kind="add" />
                </button>
                <TrackNasSaveButton track={t} />
              </span>
            </span>
            <span className="col-album">{t.album?.name ?? '—'}</span>
            <span
              className="col-fav"
            >
              <FavoriteButton track={t} isFavoritesList={useList === useFavoritesStore} />
            </span>
            <span className="col-duration">{formatDuration(t.duration)}</span>
            <span className="col-size">{formatSize(t.audioSpec?.size)}</span>
            {(() => {
              const fmtText = t.audioSpec?.format ?? t.audioSpec?.container?.toUpperCase() ?? '—'
              const isLossless = /^(FLAC|WAV|ALAC|APE|DSD|HI-?RES)$/i.test(fmtText)
              return (
                <span className={`col-format${isLossless ? ' col-format--lossless' : ''}`}>
                  {fmtText}
                </span>
              )
            })()}
          </div>
        ))}
      </div>

      {loading && <LoadingRow />}

      {/* 无限滚动的哨兵。没有可点的控件了——「加载更多」按钮已删除，
          翻页由它进入视口触发。高度为 0，不占视觉位置。 */}
      <div className="list-sentinel" ref={sentinelRef} aria-hidden="true" />
    </div>
  )
}
