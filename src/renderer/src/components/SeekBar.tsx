import { useEffect, useRef, useState } from 'react'

interface Props {
  position: number
  duration: number
  onSeek(ms: number): void
}

/** 进度条。拖动时本地预览，松手才真正 seek，避免频繁触发 Range 请求。 */
export function SeekBar({ position, duration, onSeek }: Props) {
  const railRef = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState(false)
  const [preview, setPreview] = useState(0)

  const shown = dragging ? preview : position
  const pct = duration > 0 ? Math.min(100, (shown / duration) * 100) : 0

  /** 把鼠标横坐标换算成毫秒；轨道不可用或时长未知时返回 null */
  function msFromClientX(clientX: number): number | null {
    const rail = railRef.current
    if (!rail || duration <= 0) return null
    const rect = rail.getBoundingClientRect()
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    return ratio * duration
  }

  useEffect(() => {
    if (!dragging) return
    function onMove(e: globalThis.PointerEvent) {
      const ms = msFromClientX(e.clientX)
      if (ms !== null) setPreview(ms)
    }
    function onUp(e: globalThis.PointerEvent) {
      const ms = msFromClientX(e.clientX)
      if (ms !== null) onSeek(ms)
      setDragging(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [dragging, duration, onSeek])

  return (
    <div
      className="seekbar"
      ref={railRef}
      onPointerDown={(e) => {
        const ms = msFromClientX(e.clientX)
        if (ms === null) return
        setPreview(ms)
        setDragging(true)
      }}
    >
      <div className="seekbar-fill" style={{ width: `${pct}%` }} />
      <div className="seekbar-thumb" style={{ left: `${pct}%` }} />
    </div>
  )
}
