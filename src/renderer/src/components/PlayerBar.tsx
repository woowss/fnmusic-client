import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react'
import { usePlayerStore } from '../stores/playerStore'
import { useNowPlayingStore } from '../stores/nowPlayingStore'
import { SeekBar } from './SeekBar'
import { CoverImage } from './CoverImage'
import { toggleQueueFrom } from './queueFocusCoordinator'

function fmt(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00'
  const total = Math.floor(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/**
 * 播控图标。
 *
 * 上一版用的是 ⏮ ▶ ⏸ ⏭ 🔊 这几个字符，它们在 Windows 上会被字体当成 **emoji**
 * 渲染成彩色的方块（蓝色 ⏮、彩色 🔊），在一枚黑白玻璃胶囊上非常突兀——截图里
 * 一眼就能看见。改成内联 SVG 之后既没有字形依赖，也不必再赌某个字体怎么挑码位。
 *
 * 图标全走 currentColor，颜色仍然跟着 `.player-controls button` 的文字色走；
 * 无障碍名还是那三个 aria-label，一个都没改（断言读的就是它们）。
 */
export type PlayerIconName = 'prev' | 'play' | 'pause' | 'next' | 'volume' | 'shuffle' | 'repeat' | 'queue'

export function PlayerIcon({ name }: { name: PlayerIconName }) {
  if (name === 'prev') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6.4 6h2.4v12H6.4z" fill="currentColor" />
        <path d="M19 6v12l-8.6-6z" fill="currentColor" />
      </svg>
    )
  }
  if (name === 'next') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M15.2 6h2.4v12h-2.4z" fill="currentColor" />
        <path d="M5 6l8.6 6L5 18z" fill="currentColor" />
      </svg>
    )
  }
  if (name === 'play') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M8 5.4 18.6 12 8 18.6z" fill="currentColor" />
      </svg>
    )
  }
  if (name === 'pause') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M8.2 5h2.8v14H8.2zM13 5h2.8v14H13z" fill="currentColor" />
      </svg>
    )
  }
  if (name === 'volume') return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 9.4h3.3L12 5.4v13.2L7.3 14.6H4z" fill="currentColor" />
      <path d="M15.4 8.8a4.6 4.6 0 0 1 0 6.4" fill="none" stroke="currentColor"
        strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
  if (name === 'shuffle') return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M16 3h5v5M4 20 20.5 4M21 16v5h-5M4 4l5 5M15 15l6 6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
  if (name === 'repeat') return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
  if (name === 'queue') return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 6h16M4 12h16M4 18h10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7 4h13M7 10h13M7 16h8M4 4h.01M4 10h.01M4 16h.01" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

/**
 * 播放栏。
 *
 * 官方不是通栏的实底条，而是**浮在内容上方的一枚玻璃胶囊**：播控在左端、
 * 曲目信息居中、右侧是音量等图标，进度线压在胶囊的顶边上。
 *
 * 这里照做，但两处刻意与官方不同：
 *  1. 时间（当前 / 总长）留在胶囊右侧。官方只在全屏播放页显示时间，
 *     可这是一张 48px 行高的紧凑界面，没有时间就只能靠进度线的位置猜。
 *     两个 `.player-time` 的顺序（先当前、后总长）是断言依赖的，不要调换。
 *  2. 出错时的提示贴在胶囊**上方**（绝对定位），不进入胶囊的布局：
 *     否则「有没有出错」会把播放栏的高度换一下，整页跟着跳。
 */
export function PlayerBar() {
  const {
    current, queue, playing, position, duration, volume, error,
    shuffle, repeatMode, queueOpen,
    toggle, next, prev, seek, setVolume, toggleShuffle, cycleRepeat, playQueueIndex,
  } = usePlayerStore()
  const showNowPlaying = useNowPlayingStore((s) => s.show)

  if (!current && queue.length === 0) return null

  const displayTrack = current ?? queue[0]
  const repeatLabel = repeatMode === 'off'
    ? '循环模式：关闭，切换到列表循环'
    : repeatMode === 'all'
      ? '循环模式：列表循环，切换到单曲循环'
      : '循环模式：单曲循环，关闭循环'
  const repeatTitle = repeatMode === 'one' ? '单曲循环' : repeatMode === 'all' ? '列表循环' : '循环关闭'

  const handlePointerMove = (event: ReactPointerEvent<HTMLElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const xPct = Math.max(0, Math.min(100, ((event.clientX - rect.left) / rect.width) * 100))
    const yPct = Math.max(0, Math.min(100, ((event.clientY - rect.top) / rect.height) * 100))
    event.currentTarget.style.setProperty('--glass-x', `${xPct.toFixed(1)}%`)
    event.currentTarget.style.setProperty('--glass-y', `${yPct.toFixed(1)}%`)
  }

  return (
    <footer className="player-bar" onPointerMove={handlePointerMove}>
      <div className="player-bar-sheen" aria-hidden="true" />
      <div className="player-track">
        {/* 曲目信息是打开全屏播放页（歌词页）的开关——官方就是点这里。
            做成 <button> 而不是 div+onClick：Tab 能到、回车能开、
            读屏会念成「按钮」。曲名/艺术家两个 class 原样保留。 */}
        {displayTrack && (
          <button
            type="button"
            className="player-track-open"
            onClick={() => current ? showNowPlaying() : void playQueueIndex(0)}
            aria-label={current ? '打开播放页（歌词）' : '播放队列第一首曲目'}
            title={current ? '打开播放页（歌词）' : '点击开始播放'}
          >
            <CoverImage coverId={displayTrack.coverId} size={46} alt={displayTrack.title} />
            <div className="player-track-text" key={displayTrack.guid}>
              <div className="player-title" title={displayTrack.title}>{displayTrack.title}</div>
              <div className="player-artist">
                {current ? displayTrack.artists.map((a) => a.name).join('、') || '—' : '待播放'}
              </div>
            </div>
          </button>
        )}
      </div>

      <div className="player-center">
        <div className="player-controls">
          <button
            type="button"
            className={`player-mode${shuffle ? ' player-mode--active' : ''}`}
            onClick={toggleShuffle}
            aria-label={shuffle ? '关闭随机播放' : '开启随机播放'}
            aria-pressed={shuffle}
            title={shuffle ? '关闭随机播放' : '随机播放'}
          >
            <PlayerIcon name="shuffle" />
          </button>
          <button type="button" onClick={() => void prev()} aria-label="上一首" disabled={!current}><PlayerIcon name="prev" /></button>
          <button type="button" className="player-play" onClick={toggle} aria-label={playing ? '暂停' : '播放'}>
            <PlayerIcon name={playing ? 'pause' : 'play'} />
          </button>
          <button type="button" onClick={() => void next()} aria-label="下一首"><PlayerIcon name="next" /></button>
          <button
            type="button"
            className={`player-mode${repeatMode !== 'off' ? ' player-mode--active' : ''}`}
            onClick={cycleRepeat}
            aria-label={repeatLabel}
            aria-pressed={repeatMode !== 'off'}
            title={repeatTitle}
          >
            <PlayerIcon name="repeat" />
            {repeatMode === 'one' && <span className="repeat-one-badge">1</span>}
          </button>
        </div>

        <div className={`player-progress${current ? '' : ' player-progress--idle'}`}>
          <span className="player-time">{current ? fmt(position) : '0:00'}</span>
          <SeekBar variant="page" position={current ? position : 0} duration={current ? duration : 0} onSeek={seek} />
          <span className="player-time">{current ? fmt(duration) : '0:00'}</span>
        </div>
      </div>

      <div className="player-right">
        <span className="player-vol-icon" aria-hidden="true"><PlayerIcon name="volume" /></span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={volume}
          style={{ '--vol-pct': `${Math.round(volume * 100)}%` } as CSSProperties}
          onChange={(e) => setVolume(Number(e.target.value))}
          aria-label="音量"
        />
        <button
          type="button"
          className={`player-mode player-queue-toggle${queueOpen ? ' player-mode--active' : ''}`}
          onClick={(event) => toggleQueueFrom(event.currentTarget)}
          aria-label={queueOpen ? '关闭播放队列' : '打开播放队列'}
          aria-expanded={queueOpen}
          title="播放队列"
        >
          <PlayerIcon name="queue" />
        </button>
      </div>

      {error && <div className="player-error">{error}</div>}
    </footer>
  )
}
