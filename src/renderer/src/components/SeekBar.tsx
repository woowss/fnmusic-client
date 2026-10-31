import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'

interface Props {
  position: number
  duration: number
  onSeek(ms: number): void
  /**
   * 只影响外观，不影响行为——拖动、指针捕获、键盘步进、aria 全都是同一份实现。
   *
   *  - 'bar'（默认）：压在播放栏胶囊顶边的那条绝对定位细线。
   *  - 'page'：全屏播放页里的一枚正常流内滑块（flex:1，两侧排着时间）。
   *
   * 有这个 prop 而不是让播放页自己再写一条，是因为「能拖」这件事的难点全在
   * 行为侧（pointercapture、pointercancel、拖动预览、松手才 seek、键盘可达），
   * 复制一份必然会在某个分支上分叉。播放页最初就是漏了这一步，只画了一条
   * 纯展示的 div，于是进度条看得见、拖不动。
   */
  variant?: 'bar' | 'page'
}

/** 键盘步进。方向键 5 秒是播放器的通行步长。 */
const STEP_MS = 5_000

/** m:ss。进度条自己也要能给屏幕阅读器报时间，所以这里留一份最小实现。 */
function fmt(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00'
  const total = Math.floor(ms / 1000)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** 进度条。拖动时本地预览，松手才真正 seek，避免频繁触发 Range 请求。 */
export function SeekBar({ position, duration, onSeek, variant = 'bar' }: Props) {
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
    /**
     * 指针被系统收走（触摸被手势接管、手写笔离开范围、设备被拔掉）时
     * 不会有 pointerup。不接住的话 `dragging` 会一直停在 true：轨道从此
     * 卡在过期的预览上，直到用户再点一次才复位（R7）。
     * 取消 ≠ 落点，所以这里**不**调 onSeek。
     */
    function onCancel() {
      setDragging(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
    }
  }, [dragging, duration, onSeek])

  /**
   * 键盘可达（R5）：播放按钮、音量滑块都有 aria-label，进度条不能是
   * 键盘用户完全够不着的裸 div。方向键 ±5 秒、Home / End 到两端，
   * 全部走 onSeek —— 与拖动落点是同一条路径，不是第二套逻辑。
   */
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if (duration <= 0) return
    let target: number | null = null
    if (e.key === 'ArrowRight') target = Math.min(duration, shown + STEP_MS)
    else if (e.key === 'ArrowLeft') target = Math.max(0, shown - STEP_MS)
    else if (e.key === 'Home') target = 0
    else if (e.key === 'End') target = duration
    if (target === null) return
    e.preventDefault()
    onSeek(target)
  }

  return (
    <div
      className={`seekbar${variant === 'page' ? ' seekbar--page' : ''}`}
      ref={railRef}
      role="slider"
      tabIndex={0}
      aria-label="播放进度"
      aria-valuemin={0}
      aria-valuemax={duration > 0 ? Math.round(duration) : 0}
      aria-valuenow={Math.round(shown)}
      aria-valuetext={`${fmt(shown)} / ${fmt(duration)}`}
      onKeyDown={onKeyDown}
      onPointerDown={(e) => {
        const ms = msFromClientX(e.clientX)
        if (ms === null) return
        // 捕获指针：拖动期间指针即使移出窗口，pointerup / pointercancel
        // 也一定会回到轨道上（R7）。合成事件、指针已被释放时它会抛
        // NotFoundError——一次拖动不该把组件打挂，所以吞掉。
        try {
          e.currentTarget.setPointerCapture(e.pointerId)
        } catch {
          /* 指针已不在（见上），后面的 window 监听器照样能收到事件 */
        }
        setPreview(ms)
        setDragging(true)
      }}
    >
      <div className="seekbar-fill" style={{ width: `${pct}%` }} />
      <div className="seekbar-thumb" style={{ left: `${pct}%` }} />
    </div>
  )
}
