import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { usePlayerStore } from './playerStore'
import { readVolume, writeVolume } from './playerPersistence'

/**
 * 播放 store 入口处的守卫（R5）。
 *
 * 全局媒体键在整个进程生命周期内都注册着，**登录页上也能按到**：那时候
 * `current` 是 null（`reset()` 之后、或进程起来还没放过任何一首），队列也是空的。
 * 没有守卫时 `toggle()` 会 `ensureEngine()` → 对一个没有 src 的元素调 `play()`
 * → 被拒 → 把 error 写进一个界面上看不见的槽位（登录页根本没有播放栏）。
 *
 * 引擎是模块级单例，构造时要 `new Audio()`：node 环境里没有 Audio，
 * 这里装一个只做计数的最小替身——「有没有建引擎」正是要断言的东西。
 */
const created: unknown[] = []

class FakeAudio {
  preload = ''
  volume = 1
  src: string | null = null
  currentTime = 0
  duration = Number.NaN
  paused = true
  error = null
  constructor() {
    created.push(this)
  }
  addEventListener(): void { /* 这些事件在守卫这一路上都不会用到 */ }
  getAttribute(): string | null { return this.src }
  removeAttribute(): void { this.src = null }
  load(): void { /* 替身：不碰网络 */ }
  pause(): void { /* 替身 */ }
  async play(): Promise<void> {
    throw new Error('没有可播的音源')
  }
}

describe('playerStore.toggle 的入口守卫', () => {
  beforeEach(() => {
    created.length = 0
    vi.stubGlobal('Audio', FakeAudio)
    // 「刚启动」的状态：没有队列、没有当前曲目
    usePlayerStore.getState().reset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('R5：没有当前曲目时 toggle 不建引擎、不写 error（登录页按媒体键走的就是这条）', () => {
    const s = usePlayerStore.getState()
    expect(s.current).toBeNull()
    expect(s.queue).toEqual([])

    expect(() => s.toggle()).not.toThrow()

    // 引擎根本没被建出来：play() 没有被调用，也就没有被拒绝、没有 error
    expect(created).toHaveLength(0)
    expect(usePlayerStore.getState().error).toBeNull()
    expect(usePlayerStore.getState().playing).toBe(false)

    // 判别力自检：同一个 store 的另一个入口（setVolume）确实会建引擎——
    // 否则上面那个 0 可能只是「计数器坏了」，而不是「toggle 提前返回了」。
    // 放在同一个用例里，免得两个用例之间还隐含「谁先建引擎」的次序依赖。
    usePlayerStore.getState().setVolume(0.5)
    expect(created).toHaveLength(1)
    expect(usePlayerStore.getState().volume).toBe(0.5)

    const audio = created[0] as FakeAudio
    expect(audio.volume).toBe(0.5)

    const saved = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => { saved.set(key, value) },
    })
    writeVolume('account-b', 0.7)

    usePlayerStore.getState().setSessionIdentity('account-a')
    usePlayerStore.getState().setVolume(0.2)
    expect(readVolume('account-a')).toBe(0.2)
    expect(audio.volume).toBe(0.2)

    usePlayerStore.getState().setSessionIdentity('account-b')
    expect(usePlayerStore.getState().volume).toBe(0.7)
    expect(audio.volume).toBe(0.7)
    expect(created).toHaveLength(1)

    usePlayerStore.getState().setSessionIdentity(null)
    expect(usePlayerStore.getState().volume).toBe(1)
    expect(audio.volume).toBe(1)
  })
})
