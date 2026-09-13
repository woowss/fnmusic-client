import { usePlayerStore } from '../stores/playerStore'
import { SeekBar } from './SeekBar'
import { CoverImage } from './CoverImage'

function fmt(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00'
  const total = Math.floor(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function PlayerBar() {
  const {
    current, playing, position, duration, volume, error,
    toggle, next, prev, seek, setVolume,
  } = usePlayerStore()

  if (!current) return null

  return (
    <footer className="player-bar">
      <div className="player-track">
        <CoverImage coverId={current.coverId} size={48} alt={current.title} />
        <div className="player-track-text">
          <div className="player-title" title={current.title}>{current.title}</div>
          <div className="player-artist">
            {current.artists.map((a) => a.name).join('、') || '—'}
          </div>
        </div>
      </div>

      <div className="player-center">
        <div className="player-controls">
          <button onClick={() => void prev()} aria-label="上一首">⏮</button>
          <button className="player-play" onClick={toggle} aria-label={playing ? '暂停' : '播放'}>
            {playing ? '⏸' : '▶'}
          </button>
          <button onClick={() => void next()} aria-label="下一首">⏭</button>
        </div>
        <div className="player-progress">
          <span className="player-time">{fmt(position)}</span>
          <SeekBar position={position} duration={duration} onSeek={seek} />
          <span className="player-time">{fmt(duration)}</span>
        </div>
        {error && <div className="player-error">{error}</div>}
      </div>

      <div className="player-right">
        <span className="player-vol-icon">🔊</span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={volume}
          onChange={(e) => setVolume(Number(e.target.value))}
          aria-label="音量"
        />
      </div>
    </footer>
  )
}
