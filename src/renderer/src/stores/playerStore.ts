import { create } from 'zustand'
import type { Result, Track } from '@shared/types'
import { AudioEngine } from '../audio/engine'
import { readQueue, readVolume, writeQueue, writeVolume } from './playerPersistence'

interface PlayerState {
  queue: Track[]
  queueIds: string[]
  queueOrigins: Array<QueueOrigin | null>
  queueRevision: number
  sessionId: string | null
  shuffleBaseIds: string[] | null
  currentIndex: number
  current: Track | null
  playing: boolean
  shuffle: boolean
  repeatMode: RepeatMode
  queueOpen: boolean
  position: number
  duration: number
  volume: number
  error: string | null
  restoredNeedsPlay: boolean
  playQueue(tracks: Track[], index: number): Promise<void>
  playQueueIndex(index: number): Promise<void>
  addToQueue(track: Track, snapshot?: Track[], sourceIndex?: number): void
  appendQueueBatch(expectedRevision: number, tracks: Track[], snapshot: Track[], firstIndex: number): boolean
  removeFromQueue(entryId: string): void
  clearUpcoming(): void
  toggleShuffle(): void
  cycleRepeat(): void
  setQueueOpen(open: boolean): void
  toggle(): void
  next(manual?: boolean): Promise<void>
  prev(): Promise<void>
  seek(ms: number): void
  setVolume(v: number): void
  setSessionIdentity(sessionId: string | null): void
  reset(): void
}

export type RepeatMode = 'off' | 'all' | 'one'

export interface QueueOrigin {
  snapshot: Track[]
  index: number
}

let queueEntrySequence = 0

function newQueueId(): string {
  queueEntrySequence += 1
  return `queue-${queueEntrySequence}`
}

function shuffleTail<T>(items: T[], start: number): T[] {
  const result = [...items]
  for (let i = result.length - 1; i > start; i--) {
    const j = start + Math.floor(Math.random() * (i - start + 1))
    ;[result[i], result[j]] = [result[j], result[i]]
  }
  return result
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
    if (engine) {
      engine.setVolume(get().volume)
      return engine
    }
    engine = new AudioEngine({
      onTime: (ms) => set({ position: ms }),
      onDuration: (ms) => set({ duration: ms }),
      onEnded: () => { void get().next(false) },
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
    set({ currentIndex: index, current: track, position: 0, duration: 0, error: null, restoredNeedsPlay: false })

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
    queueIds: [],
    queueOrigins: [],
    queueRevision: 0,
    sessionId: null,
    shuffleBaseIds: null,
    currentIndex: -1,
    current: null,
    playing: false,
    shuffle: false,
    repeatMode: 'off',
    queueOpen: false,
    position: 0,
    duration: 0,
    volume: readVolume(null),
    error: null,
    restoredNeedsPlay: false,

    async playQueue(tracks, index) {
      if (!tracks[index]) return
      let queue = tracks
      let queueIds = tracks.map(() => newQueueId())
      let queueOrigins: Array<QueueOrigin | null> = tracks.map((_, i) => ({ snapshot: tracks, index: i }))
      const originalQueueIds = [...queueIds]
      let currentIndex = index
      let shuffleBaseIds: string[] | null = null
      if (get().shuffle && tracks.length > 1) {
        const selectedTrack = tracks[index]
        const selectedId = queueIds[index]
        const rest = tracks.flatMap((track, i) => i === index ? [] : [{ track, id: queueIds[i], origin: queueOrigins[i] }])
        const shuffled = shuffleTail(rest, 0)
        queue = [selectedTrack, ...shuffled.map((entry) => entry.track)]
        queueIds = [selectedId, ...shuffled.map((entry) => entry.id)]
        queueOrigins = [queueOrigins[index], ...shuffled.map((entry) => entry.origin)]
        currentIndex = 0
        shuffleBaseIds = originalQueueIds
      }
      set({
        queue, queueIds, queueOrigins, shuffleBaseIds, queueOpen: false,
        queueRevision: get().queueRevision + 1,
        restoredNeedsPlay: false,
      })
      await playAt(currentIndex)
    },

    async playQueueIndex(index) {
      if (get().queue[index]) {
        set({ queueOpen: false })
        await playAt(index)
      }
    },

    addToQueue(track, snapshot, sourceIndex) {
      const { queue, queueIds, queueOrigins, shuffleBaseIds, currentIndex, shuffle } = get()
      const id = newQueueId()
      const origin = snapshot && sourceIndex !== undefined ? { snapshot, index: sourceIndex } : null
      let nextQueue = [...queue, track]
      let nextIds = [...queueIds, id]
      let nextOrigins = [...queueOrigins, origin]
      let nextBaseIds = shuffleBaseIds ? [...shuffleBaseIds, id] : null

      if (shuffle) {
        const baseIds = shuffleBaseIds ? [...shuffleBaseIds, id] : [...queueIds, id]
        const prefixEnd = Math.max(0, currentIndex + 1)
        const prefix = nextQueue.slice(0, prefixEnd).map((item, i) => ({ track: item, id: nextIds[i], origin: nextOrigins[i] }))
        const tail = nextQueue.slice(prefixEnd).map((item, i) => ({ track: item, id: nextIds[prefixEnd + i], origin: nextOrigins[prefixEnd + i] }))
        const shuffled = shuffleTail(tail, 0)
        const entries = [...prefix, ...shuffled]
        nextQueue = entries.map((entry) => entry.track)
        nextIds = entries.map((entry) => entry.id)
        nextOrigins = entries.map((entry) => entry.origin)
        nextBaseIds = baseIds
      }

      set({
        queue: nextQueue,
        queueIds: nextIds,
        queueOrigins: nextOrigins,
        shuffleBaseIds: nextBaseIds,
        queueRevision: get().queueRevision + 1,
      })
    },

    appendQueueBatch(expectedRevision, tracks, snapshot, firstIndex) {
      const { queue, queueIds, queueOrigins, shuffleBaseIds, currentIndex, shuffle, queueRevision } = get()
      if (queueRevision !== expectedRevision || tracks.length === 0) return false

      const additions = tracks.map((track, offset) => ({
        track,
        id: newQueueId(),
        origin: { snapshot, index: firstIndex + offset } as QueueOrigin,
      }))
      let nextQueue = [...queue, ...additions.map((item) => item.track)]
      let nextIds = [...queueIds, ...additions.map((item) => item.id)]
      let nextOrigins = [...queueOrigins, ...additions.map((item) => item.origin)]
      let nextBaseIds = shuffleBaseIds ? [...shuffleBaseIds, ...additions.map((item) => item.id)] : null

      if (shuffle) {
        const baseIds = shuffleBaseIds
          ? [...shuffleBaseIds, ...additions.map((item) => item.id)]
          : [...queueIds, ...additions.map((item) => item.id)]
        const prefixEnd = Math.max(0, currentIndex + 1)
        const prefix = nextQueue.slice(0, prefixEnd).map((item, i) => ({ track: item, id: nextIds[i], origin: nextOrigins[i] }))
        const tail = nextQueue.slice(prefixEnd).map((item, i) => ({ track: item, id: nextIds[prefixEnd + i], origin: nextOrigins[prefixEnd + i] }))
        const shuffled = shuffleTail(tail, 0)
        const entries = [...prefix, ...shuffled]
        nextQueue = entries.map((entry) => entry.track)
        nextIds = entries.map((entry) => entry.id)
        nextOrigins = entries.map((entry) => entry.origin)
        nextBaseIds = baseIds
      }

      set({ queue: nextQueue, queueIds: nextIds, queueOrigins: nextOrigins, shuffleBaseIds: nextBaseIds })
      return true
    },

    removeFromQueue(entryId) {
      const { queue, queueIds, queueOrigins, shuffleBaseIds, currentIndex } = get()
      const index = queueIds.indexOf(entryId)
      if (index < 0 || (currentIndex >= 0 && index <= currentIndex)) return
      set({
        queue: queue.filter((_, i) => i !== index),
        queueIds: queueIds.filter((_, i) => i !== index),
        queueOrigins: queueOrigins.filter((_, i) => i !== index),
        shuffleBaseIds: shuffleBaseIds?.filter((id) => id !== entryId) ?? null,
        queueRevision: get().queueRevision + 1,
      })
    },

    clearUpcoming() {
      const { queue, queueIds, queueOrigins, currentIndex, shuffle } = get()
      if (currentIndex < 0) {
        set({
          queue: [], queueIds: [], queueOrigins: [], shuffleBaseIds: null,
          queueRevision: get().queueRevision + 1,
        })
        return
      }
      const end = currentIndex + 1
      set({
        queue: queue.slice(0, end),
        queueIds: queueIds.slice(0, end),
        queueOrigins: queueOrigins.slice(0, end),
        shuffleBaseIds: shuffle ? queueIds.slice(0, end) : null,
        queueRevision: get().queueRevision + 1,
      })
    },

    toggleShuffle() {
      const { queue, queueIds, queueOrigins, currentIndex, shuffle, shuffleBaseIds } = get()
      if (!shuffle) {
        const baseIds = [...queueIds]
        const prefixEnd = Math.max(0, currentIndex + 1)
        const prefix = queue.slice(0, prefixEnd).map((track, i) => ({ track, id: queueIds[i], origin: queueOrigins[i] }))
        const tail = queue.slice(prefixEnd).map((track, i) => ({ track, id: queueIds[prefixEnd + i], origin: queueOrigins[prefixEnd + i] }))
        const shuffled = shuffleTail(tail, 0)
        const nextQueue = [...prefix, ...shuffled].map((entry) => entry.track)
        const nextIds = [...prefix, ...shuffled].map((entry) => entry.id)
        const nextOrigins = [...prefix, ...shuffled].map((entry) => entry.origin)
        set({
          queue: nextQueue, queueIds: nextIds, queueOrigins: nextOrigins,
          shuffleBaseIds: baseIds, shuffle: true,
          queueRevision: get().queueRevision + 1,
        })
        return
      }

      if (!shuffleBaseIds) {
        set({ shuffle: false })
        return
      }
      const prefixEnd = Math.max(0, currentIndex + 1)
      const prefixIds = queueIds.slice(0, prefixEnd)
      const prefixSet = new Set(prefixIds)
      const queueById = new Map(queueIds.map((id, i) => [id, { track: queue[i], origin: queueOrigins[i] }]))
      const upcomingIds = shuffleBaseIds.filter((id) => !prefixSet.has(id) && queueById.has(id))
      const nextIds = [...prefixIds, ...upcomingIds]
      const nextItems = nextIds.map((id) => queueById.get(id)!).filter(Boolean)
      const nextQueue = nextItems.map((item) => item.track)
      const nextOrigins = nextItems.map((item) => item.origin)
      const currentId = currentIndex >= 0 ? queueIds[currentIndex] : null
      set({
        queue: nextQueue,
        queueIds: nextIds,
        queueOrigins: nextOrigins,
        currentIndex: currentId ? nextIds.indexOf(currentId) : -1,
        shuffleBaseIds: null,
        shuffle: false,
        queueRevision: get().queueRevision + 1,
      })
    },

    cycleRepeat() {
      const repeatMode = get().repeatMode
      set({ repeatMode: repeatMode === 'off' ? 'all' : repeatMode === 'all' ? 'one' : 'off' })
    },

    setQueueOpen(open) {
      set({ queueOpen: open })
    },

    toggle() {
      const { current, playing, error, currentIndex, queue, restoredNeedsPlay } = get()
      // 没有当前曲目时不能对空元素调 play()：登出之后（reset）队列为空，
      // 全局媒体键仍然可以在登录页按到，此时直接返回即可。若用户尚未播放、
      // 但已经从曲库添加了队列，则从第一首开始。
      if (!current) {
        if (queue.length > 0) void playAt(0)
        return
      }
      if (restoredNeedsPlay) {
        void playAt(currentIndex)
        return
      }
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

    async next(manual = true) {
      const { currentIndex, queue, repeatMode } = get()
      if (queue.length === 0) return
      if (!manual && repeatMode === 'one' && currentIndex >= 0) {
        await playAt(currentIndex)
        return
      }
      if (currentIndex + 1 < queue.length) {
        await playAt(currentIndex + 1)
        return
      }
      if (repeatMode === 'all') {
        await playAt(0)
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
      const volume = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 1))
      ensureEngine().setVolume(volume)
      set({ volume })
    },

    setSessionIdentity(sessionId) {
      if (get().sessionId === sessionId) return
      generation += 1
      engine?.stop()
      const queueRevision = get().queueRevision + 1
      if (!sessionId) {
        set({
          sessionId: null,
          queue: [], queueIds: [], queueOrigins: [], shuffleBaseIds: null,
          queueRevision,
          currentIndex: -1, current: null, playing: false, shuffle: false,
          repeatMode: 'off', volume: 1, queueOpen: false, position: 0, duration: 0,
          error: null, restoredNeedsPlay: false,
        })
        engine?.setVolume(1)
        return
      }

      const saved = readQueue(sessionId)
      const volume = readVolume(sessionId)
      const queue = saved?.tracks ?? []
      const queueIds = queue.map(() => newQueueId())
      const queueOrigins: Array<QueueOrigin | null> = queue.map(() => null)
      const currentIndex = saved?.currentIndex ?? -1
      set({
        sessionId,
        queue, queueIds, queueOrigins, shuffleBaseIds: null, queueRevision,
        currentIndex,
        current: currentIndex >= 0 ? queue[currentIndex] ?? null : null,
        playing: false,
        shuffle: saved?.shuffle ?? false,
        repeatMode: saved?.repeatMode ?? 'off',
        volume,
        queueOpen: false,
        position: 0,
        duration: 0,
        error: null,
        restoredNeedsPlay: currentIndex >= 0,
      })
      engine?.setVolume(volume)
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
     * 音量按会话恢复；退出登录时重置到安全默认值，下一会话再读取自己的偏好。
     * 这一轮正在清理的那类不一致。
     */
    reset() {
      generation += 1
      engine?.stop()
      set({
        queue: [],
        queueIds: [],
        queueOrigins: [],
        shuffleBaseIds: null,
        queueRevision: get().queueRevision + 1,
        currentIndex: -1,
        current: null,
        playing: false,
        shuffle: false,
        repeatMode: 'off',
        queueOpen: false,
        position: 0,
        duration: 0,
        error: null,
        restoredNeedsPlay: false,
      })
    },
  }
})

usePlayerStore.subscribe((state, previous) => {
      if (state.sessionId && (state.sessionId !== previous.sessionId || state.volume !== previous.volume)) {
        writeVolume(state.sessionId, state.volume)
      }
  if (
    state.sessionId
    && (state.sessionId !== previous.sessionId
      || state.queue !== previous.queue
      || state.currentIndex !== previous.currentIndex
      || state.shuffle !== previous.shuffle
      || state.repeatMode !== previous.repeatMode)
  ) {
    writeQueue(state.sessionId, state)
  }
})
