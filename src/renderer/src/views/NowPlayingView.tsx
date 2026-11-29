import { useEffect, useRef, useState } from 'react'
import { usePlayerStore } from '../stores/playerStore'
import { useNowPlayingStore } from '../stores/nowPlayingStore'
import { useLyricStore } from '../stores/lyricStore'
import { useNavStore } from '../stores/navStore'
import { useNasSaveStore } from '../stores/nasSaveStore'
import { activeLineIndex } from '../lyrics/lrc'
import { CoverImage } from '../components/CoverImage'
import { toggleQueueFrom } from '../components/queueFocusCoordinator'
import { PlayerIcon } from '../components/PlayerBar'
import { SeekBar } from '../components/SeekBar'

function fmt(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00'
  const total = Math.floor(ms / 1000)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/**
 * 全屏播放页（歌词页）。
 *
 * 官方的歌词是在全屏播放页里的：左边大封面 + 曲目信息，右边随播放进度滚动的
 * 歌词列表，当前行高亮。这里照这个形状做。
 *
 * ⚠️ 歌词是**行级**的：`lyric/list` 只给 `[mm:ss.xxx]` 行时间戳，没有词级标签，
 * 所以只能做到「整行高亮 + 整行切换」，做不出逐字染色。这是数据源的限制，
 * 见 docs/api-contract.md §3.4。
 *
 * 三件事刻意与播放栏保持一致：图标同一套（PlayerIcon）、时间格式同一个（fmt）、
 * 播控走同一组 store action——全屏页不是第二套播放器，只是同一台播放器的另一个视角。
 */
export function NowPlayingView() {
  const open = useNowPlayingStore((s) => s.open)
  const hide = useNowPlayingStore((s) => s.hide)
  const current = usePlayerStore((s) => s.current)
  const playing = usePlayerStore((s) => s.playing)
  const position = usePlayerStore((s) => s.position)
  const duration = usePlayerStore((s) => s.duration)
  const seek = usePlayerStore((s) => s.seek)
  const queueOpen = usePlayerStore((s) => s.queueOpen)

  const guid = current?.guid ?? null
  const lines = useLyricStore((s) => s.lines)
  const loading = useLyricStore((s) => s.loading)
  const error = useLyricStore((s) => s.error)
  const empty = useLyricStore((s) => s.empty)
  const loadLyric = useLyricStore((s) => s.load)

  const lyricsRef = useRef<HTMLDivElement>(null)
  const shouldOpen = Boolean(open && current)
  const [phase, setPhase] = useState<'closed' | 'open' | 'closing'>(() =>
    shouldOpen ? 'open' : 'closed',
  )

  useEffect(() => {
    if (!current) {
      setPhase('closed')
      return
    }
    if (open) {
      setPhase('open')
      return
    }
    setPhase((prev) => (prev === 'open' ? 'closing' : prev))
  }, [open, current])

  useEffect(() => {
    if (phase !== 'closing') return
    const timer = window.setTimeout(() => setPhase('closed'), 260)
    return () => window.clearTimeout(timer)
  }, [phase])

  // 打开时（以及全屏页里切歌时）取歌词。依赖用 guid 而不是 current 对象：
  // current 每次 playAt 都会换新对象，用它会让同一首歌反复重取。
  useEffect(() => {
    if (open && guid) void loadLyric(guid)
  }, [open, guid, loadLyric])

  const active = activeLineIndex(lines, position)

  /**
   * 把当前行滚到歌词区的中间。
   *
   * 手算 scrollTop 而不用 `scrollIntoView`：后者会连同**所有**可滚祖先一起滚，
   * 这个浮层还是 `.content-area` 的兄弟，真滚起来会把底下的曲目表也带偏。
   * `offsetTop` 是相对定位祖先的，歌词行没有定位祖先之外的干扰，
   * 所以这里用 `row.offsetTop - 容器高的一半 + 行高的一半`。
   */
  useEffect(() => {
    const box = lyricsRef.current
    if (!box || active < 0) return
    const row = box.children[active] as HTMLElement | undefined
    if (!row) return
    const targetTop = Math.max(0, row.offsetTop - box.clientHeight / 2 + row.offsetHeight / 2)
    const reduce = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (typeof box.scrollTo === 'function') {
      box.scrollTo({ top: targetTop, behavior: reduce ? 'auto' : 'smooth' })
    } else {
      box.scrollTop = targetTop
    }
  }, [active])

  // 没有在放的曲目就没有播放页可开。放在所有 hook 之后，
  // 保证 hook 调用顺序不受这个分支影响。
  if (phase === 'closed' || !current) return null

  const artist = current.artists.map((a) => a.name).join('、') || '—'
  const album = current.album?.name ?? null

  return (
    <div
      className="now-playing"
      data-state={phase}
      data-playing={playing ? 'true' : 'false'}
      role="dialog"
      aria-modal={!queueOpen && phase === 'open'}
      aria-hidden={phase !== 'open'}
      aria-label="播放页"
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget && phase === 'closing') setPhase('closed')
      }}
    >
      {/* 背景：封面放大 + 模糊，压暗。取不到封面就只剩这层暗底，
          所以底色本身必须是不透明可读的。 */}
      <div className="now-playing-bg" aria-hidden="true">
        <CoverImage coverId={current.coverId} size={400} fluid alt="" />
      </div>

      <header className="now-playing-top">
        <button className="now-playing-close" onClick={hide} aria-label="收起播放页">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="m6 9 6 6 6-6"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <span className="now-playing-label">正在播放</span>
      </header>

      <div className="now-playing-body">
        <section className="now-playing-art">
          <div className="now-playing-cover">
            <CoverImage coverId={current.coverId} size={320} fluid alt={current.title} />
          </div>
          <h1 className="now-playing-title" title={current.title}>{current.title}</h1>
          <div className="now-playing-artist">{artist}</div>
          {album && <div className="now-playing-album">{album}</div>}
        </section>

        {/* 歌词区。四种状态各自有明确的样子：加载中 / 拿不到 / 这首没有歌词 / 有歌词。 */}
        <section className="now-playing-lyrics" ref={lyricsRef}>
          {loading && <div className="lyric-hint">歌词加载中…</div>}
          {!loading && error && <div className="lyric-hint lyric-hint--error">{error}</div>}
          {!loading && !error && empty && (
            <div className="lyric-hint">这首曲目没有歌词</div>
          )}
          {!loading && !error && lines.map((line, i) => (
            <button
              type="button"
              key={`${line.time}#${i}`}
              className={`lyric-line${i === active ? ' lyric-line--active' : ''}`}
              // 点一句歌词跳过去。这不算「改交互语义」——它是歌词页本身的功能，
              // 而且用的是既有的 seek。
              onClick={() => usePlayerStore.getState().seek(line.time)}
            >
              {line.text}
            </button>
          ))}
        </section>
      </div>

      <footer className="now-playing-bottom">
        <div className="now-playing-progress">
          <span className="now-playing-time">{fmt(position)}</span>
          {/* 与播放栏底部那条是**同一枚滑块**（同一个组件、同一份拖动/键盘实现），
              只是换了个外观变体：这里它在正常流里，两侧排着时间。
              早先这里画的是一条纯展示的 div（aria-hidden），所以它看得见、拖不动。 */}
          <SeekBar variant="page" position={position} duration={duration} onSeek={seek} />
          <span className="now-playing-time">{fmt(duration)}</span>
        </div>
        <div className="now-playing-controls">
          <button onClick={() => void usePlayerStore.getState().prev()} aria-label="上一首">
            <PlayerIcon name="prev" />
          </button>
          <button
            className="now-playing-play"
            onClick={() => usePlayerStore.getState().toggle()}
            aria-label={playing ? '暂停' : '播放'}
          >
            <PlayerIcon name={playing ? 'pause' : 'play'} />
          </button>
          <button onClick={() => void usePlayerStore.getState().next()} aria-label="下一首">
            <PlayerIcon name="next" />
          </button>
          <button
            className="now-playing-queue"
            onClick={(event) => toggleQueueFrom(event.currentTarget)}
            aria-label={queueOpen ? '关闭播放队列' : '打开播放队列'}
            aria-expanded={queueOpen}
            title="播放队列"
          >
            <PlayerIcon name="queue" />
          </button>
          <button
            type="button"
            className="now-playing-download"
            onClick={() => {
              const query = `${current.title} ${current.artists.map((a) => a.name).join(' ')}`.trim()
              hide()
              useNavStore.getState().setSection('nas-save')
              void useNasSaveStore.getState().prepareSearch(query)
            }}
            aria-label="从网易云搜歌并保存到 NAS"
            title="从网易云搜歌并保存到 NAS"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M7 17.5h10.5a4 4 0 0 0 .7-7.9A5.5 5.5 0 0 0 7.4 8.2 4.5 4.5 0 0 0 7 17.5Zm5-6.5v5.5m0 0-2.3-2.3M12 16.5l2.3-2.3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.85"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      </footer>
    </div>
  )
}
