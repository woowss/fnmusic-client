import { create } from 'zustand'
import type { Result, Track } from '@shared/types'
import { AudioEngine } from '../audio/engine'

interface PlayerState {
  queue: Track[]
  currentIndex: number
  current: Track | null
  playing: boolean
  position: number
  duration: number
  volume: number
  error: string | null
  playQueue(tracks: Track[], index: number): Promise<void>
  toggle(): void
  next(): Promise<void>
  prev(): Promise<void>
  seek(ms: number): void
  setVolume(v: number): void
  reset(): void
}

/**
 * 引擎单例。store 外持有，避免进入 React 渲染依赖。
 * 引擎回调通过 setState 回写，不产生 React 重渲染风暴。
 */
let engine: AudioEngine | null = null

/**
 * 请求代次。照 `libraryStore` 的先例：每次 `playAt` 发起请求前自增，
 * 响应落地前比对，不符即丢弃。
 *
 * 为什么需要：`playAt` 在首个 await 之前就同步写了 `currentIndex`，所以
 * 两次 `next()` 不会从同一个索引各自前进——但「索引」和「元素里放着什么」
 * 不是一回事。`ended` 处理器与用户点 ⏭ 若落在同一个 turn 窗口里，
 * 两次 `playAt` 会各发一次 `streamUrl`，谁先回来不确定；先落地的那次会把
 * 后一次要放的第 i+2 首顶掉（第 i+1 首的流占着元素，界面却在放第 i+2 首），
 * 或者在同一个元素上叠两次 play()。有代次之后，只有最后一次发起的请求
 * 能落到状态与引擎上。
 */
let generation = 0

export const usePlayerStore = create<PlayerState>((set, get) => {
  function ensureEngine(): AudioEngine {
    if (engine) return engine
    engine = new AudioEngine({
      onTime: (ms) => set({ position: ms }),
      onDuration: (ms) => set({ duration: ms }),
      onEnded: () => { void get().next() },
      onError: (message) => set({ error: message, playing: false }),
      onPlayingChange: (playing) => set({ playing }),
    })
    engine.setVolume(get().volume)
    return engine
  }

  /**
   * 统一的失败落地：**先把引擎停干净，再让界面进入错误态**。
   *
   * 顺序不能反：`stop()` 会同步触发 `pause` 事件（→ onPlayingChange(false)），
   * 之后写进去的 position / duration 才不会被事件回调盖回去。
   *
   * 为什么非停不可：`playAt` 在 await 之前就写了 `current`，此刻界面上已经是
   * 「新曲目」，而元素里放着的还是上一首——不停就是「界面说这首失败了，
   * 耳朵里却是上一首」。清了 src 之后 duration 归 NaN，不显式置 0，
   * 时间会显示成「1:23 / 0:00」。
   */
  function fail(message: string): void {
    engine?.stop()
    set({ error: message, playing: false, position: 0, duration: 0 })
  }

  async function playAt(index: number): Promise<void> {
    const { queue } = get()
    const track = queue[index]
    if (!track) return

    const gen = ++generation
    set({ currentIndex: index, current: track, position: 0, duration: 0, error: null })

    let r: Result<string>
    try {
      r = await window.fnmusic.player.streamUrl(track.guid)
    } catch (err) {
      // invoke 被拒（主进程 handler 抛了、通道没了）与 !r.ok 是同一件事：
      // 地址没拿到。不接住的话这里会变成一次未处理的拒绝，而且元素里
      // 上一首还在响、界面上连个错误都没有——正是 R1 那类「宣称的状态
      // 与元素的实际状态不符」。
      if (gen !== generation) return
      fail(err instanceof Error ? err.message : String(err))
      return
    }
    if (gen !== generation) return
    if (!r.ok) {
      fail(r.error.message)
      return
    }

    const eng = ensureEngine()
    eng.load(r.value)
    try {
      await eng.play()
    } catch (err) {
      if (gen !== generation) return
      // 只在错误槽位还空着时才写：引擎的 error 事件通常先落地，文案带
      // code、比浏览器那句英文 DOMException 更贴切（见 engine.ts）。
      if (get().error === null) {
        set({ error: err instanceof Error ? err.message : String(err), playing: false })
      }
    }
  }

  return {
    queue: [],
    currentIndex: -1,
    current: null,
    playing: false,
    position: 0,
    duration: 0,
    volume: 1,
    error: null,

    async playQueue(tracks, index) {
      set({ queue: tracks })
      await playAt(index)
    },

    toggle() {
      const { current, playing, error, currentIndex } = get()
      // 没有当前曲目就直接返回：登出之后（reset）、以及进程起来还没放过任何一首时
      // 都是这个状态。全局媒体键在整个进程生命周期里都注册着，**登录页上也能按到**——
      // 往下走会对一个没有 src 的元素调 play()，被拒之后把 error 写进一个
      // 界面上看不见的槽位（播放栏在登录页根本没渲染）。这一族的入口就这一个。
      if (!current) return
      if (error !== null) {
        // 错误态里引擎没有可播的音源（失败落地时已经清了）：对着空元素调
        // play() 只会再被拒一次，按钮看上去就是死的。这里改成**重试当前
        // 曲目**——重新取地址、load、play 走一条完整的路，成功即起播并
        // 清掉错误，失败则重新落到错误态。
        void playAt(currentIndex)
        return
      }
      const eng = ensureEngine()
      if (playing) eng.pause()
      else void eng.play().catch((err) => {
        if (get().error === null) {
          set({ error: err instanceof Error ? err.message : String(err), playing: false })
        }
      })
    },

    async next() {
      const { currentIndex, queue } = get()
      if (currentIndex + 1 < queue.length) {
        await playAt(currentIndex + 1)
        return
      }
      // 队尾没有下一首可放。必须**真的**把元素停下来再改 `playing`：
      // 只置状态的话音轨还在响、按钮已经翻成 ▶，而且对「正在播放」的元素
      // 调 play() 不触发 play 事件，这一首从此既停不下来、按钮也回不到 ⏸。
      // 只暂停、不清源：这一首还留着，按 ▶ 要能接着放。
      engine?.pause()
      set({ playing: false })
    },

    async prev() {
      const { currentIndex, queue } = get()
      if (currentIndex < 0 || queue.length === 0) return
      // 队首按 ⏮ 按惯例**重播当前曲目**，而不是静默什么都不做（R8）。
      await playAt(currentIndex > 0 ? currentIndex - 1 : 0)
    },

    seek(ms) {
      ensureEngine().seek(ms)
      set({ position: ms })
    },

    setVolume(v) {
      ensureEngine().setVolume(v)
      set({ volume: v })
    },

    /**
     * 清空到「刚启动」的状态，接在 `authStore.logout()` 的清理链上（R3）。
     *
     * 这是本任务自己新建的模块级单例：不重置的话，`current` 会活过登出，
     * 重新登录后上一会话的曲目连同陈旧的错误信息一起重新出现在播放栏里。
     *
     * 引擎一并停掉并清源：登出后播放栏已经卸载，界面上再没有能停它的按钮。
     * 代次也要递增——登出前发出去的 `streamUrl` 落地时不许再往新会话里放歌。
     *
     * `volume` 刻意不重置：它是用户偏好，不是会话状态，而且引擎元素跨会话
     * 存活、音量本来就还在——把 state 拨回 1 只会造出「界面说 1、元素是 0.35」
     * 这一轮正在清理的那类不一致。
     */
    reset() {
      generation += 1
      engine?.stop()
      set({
        queue: [],
        currentIndex: -1,
        current: null,
        playing: false,
        position: 0,
        duration: 0,
        error: null,
      })
    },
  }
})
