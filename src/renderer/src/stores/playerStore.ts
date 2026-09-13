import { create } from 'zustand'
import type { Track } from '@shared/types'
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
}

/**
 * 引擎单例。store 外持有，避免进入 React 渲染依赖。
 * 引擎回调通过 setState 回写，不产生 React 重渲染风暴。
 */
let engine: AudioEngine | null = null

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

  async function playAt(index: number): Promise<void> {
    const { queue } = get()
    const track = queue[index]
    if (!track) return

    set({ currentIndex: index, current: track, position: 0, duration: 0, error: null })

    const r = await window.fnmusic.player.streamUrl(track.guid)
    if (!r.ok) {
      set({ error: r.error.message, playing: false })
      return
    }
    const eng = ensureEngine()
    eng.load(r.value)
    try {
      await eng.play()
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), playing: false })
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
      const { playing } = get()
      const eng = ensureEngine()
      if (playing) eng.pause()
      else void eng.play().catch(() => set({ playing: false }))
    },

    async next() {
      const { currentIndex, queue } = get()
      if (currentIndex + 1 < queue.length) await playAt(currentIndex + 1)
      else set({ playing: false })
    },

    async prev() {
      const { currentIndex } = get()
      if (currentIndex > 0) await playAt(currentIndex - 1)
    },

    seek(ms) {
      ensureEngine().seek(ms)
      set({ position: ms })
    },

    setVolume(v) {
      ensureEngine().setVolume(v)
      set({ volume: v })
    },
  }
})
