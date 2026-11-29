import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { usePlayerStore } from '../stores/playerStore'
import { CoverImage } from './CoverImage'
import { restoreQueueFocus } from './queueFocusCoordinator'

/** 本地播放队列。列表项身份独立于曲目 GUID，允许同一首歌在队列中出现多次。 */
export function QueuePanel() {
  const open = usePlayerStore((s) => s.queueOpen)
  const [phase, setPhase] = useState<'closed' | 'open' | 'closing'>(() => (open ? 'open' : 'closed'))
  const panelRef = useRef<HTMLElement>(null)
  const wasOpen = useRef(false)
  const queue = usePlayerStore((s) => s.queue)
  const queueIds = usePlayerStore((s) => s.queueIds)
  const currentIndex = usePlayerStore((s) => s.currentIndex)
  const setQueueOpen = usePlayerStore((s) => s.setQueueOpen)
  const playQueueIndex = usePlayerStore((s) => s.playQueueIndex)
  const removeFromQueue = usePlayerStore((s) => s.removeFromQueue)
  const clearUpcoming = usePlayerStore((s) => s.clearUpcoming)

  useEffect(() => {
    if (open) {
      setPhase('open')
      return
    }
    setPhase((prev) => (prev === 'open' ? 'closing' : prev))
  }, [open])

  useEffect(() => {
    if (phase !== 'closing') return
    const timer = window.setTimeout(() => setPhase('closed'), 220)
    return () => window.clearTimeout(timer)
  }, [phase])

  useEffect(() => {
    if (!open) {
      if (wasOpen.current) restoreQueueFocus()
      wasOpen.current = false
      return
    }

    const panel = panelRef.current
    if (!panel) return

    const focusFirst = (): void => {
      const target = panel.querySelector<HTMLElement>('[data-queue-autofocus]')
        ?? panel.querySelector<HTMLElement>('button:not(:disabled)')
      target?.focus()
    }
    focusFirst()

    const keepFocusInside = (event: FocusEvent): void => {
      if (event.target instanceof Node && !panel.contains(event.target)) focusFirst()
    }
    document.addEventListener('focusin', keepFocusInside)
    wasOpen.current = true

    return () => {
      document.removeEventListener('focusin', keepFocusInside)
    }
  }, [open])

  if (phase === 'closed') return null

  const upcomingCount = currentIndex < 0 ? queue.length : Math.max(0, queue.length - currentIndex - 1)

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    if (!panel) return

    const focusable = Array.from(panel.querySelectorAll<HTMLElement>(
      'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
    ))
    if (focusable.length === 0) {
      event.preventDefault()
      panel.focus()
      return
    }

    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const active = document.activeElement
    if (event.shiftKey && (active === first || !panel.contains(active))) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <div className="queue-overlay" data-state={phase}>
      <section
        ref={panelRef}
        className="queue-panel"
        data-state={phase}
        role="dialog"
        aria-label="播放队列"
        aria-modal={phase === 'open'}
        aria-hidden={phase !== 'open'}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onAnimationEnd={(e) => {
          if (e.target === e.currentTarget && phase === 'closing') setPhase('closed')
        }}
      >
        <header className="queue-panel-header">
          <div>
            <h2>播放队列</h2>
            <span>{queue.length} 首</span>
          </div>
          <button
            type="button"
            className="queue-clear"
            onClick={clearUpcoming}
            disabled={upcomingCount === 0}
          >
            清空待播
          </button>
          <button
            type="button"
            className="queue-close"
            onClick={() => setQueueOpen(false)}
            aria-label="关闭播放队列"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </button>
        </header>

        {queue.length === 0 ? (
          <div className="queue-empty">队列为空，可从曲库添加歌曲</div>
        ) : (
          <div className="queue-list">
            {queue.map((track, index) => {
              const isCurrent = index === currentIndex
              const isUpcoming = currentIndex < 0 || index > currentIndex
              const artist = track.artists.map((item) => item.name).join('、') || '—'
              return (
                <div className={`queue-item${isCurrent ? ' queue-item--current' : ''}`} key={queueIds[index]}>
                  <button
                    type="button"
                    className="queue-item-play"
                    data-queue-autofocus={index === (currentIndex < 0 ? 0 : currentIndex) ? '' : undefined}
                    onClick={() => void playQueueIndex(index)}
                    aria-current={isCurrent ? 'true' : undefined}
                    aria-label={`播放 ${track.title}`}
                    title={track.title}
                  >
                    <CoverImage coverId={track.coverId} size={36} alt="" />
                    <span className="queue-item-meta">
                      <span className="queue-item-title">{track.title}</span>
                      <span className="queue-item-artist">{artist}</span>
                    </span>
                    <span className="queue-item-status">
                      {isCurrent ? '正在播放' : index < currentIndex ? '已播放' : '待播放'}
                    </span>
                  </button>
                  {isUpcoming && (
                    <button
                      type="button"
                      className="queue-item-remove"
                      onClick={() => removeFromQueue(queueIds[index])}
                      aria-label={`从队列移除 ${track.title}`}
                      title="移除"
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M5 12h14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                      </svg>
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
