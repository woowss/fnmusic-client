import { create } from 'zustand'
import type {
  MusicPipeCommand,
  MusicPipeEvent,
  MusicPipeImportResult,
  MusicPipeStateSnapshot,
} from '@shared/types'

interface MusicPipeState {
  snapshot: MusicPipeStateSnapshot | null
  loading: boolean
  error: string | null
  importing: boolean
  importResult: MusicPipeImportResult | null
  forceNextRun: boolean

  loadState(): Promise<void>
  runCommand(command: MusicPipeCommand): Promise<void>
  stop(): Promise<void>
  setWatch(enabled: boolean): Promise<void>
  pickFiles(): Promise<void>
  importDroppedFiles(files: File[]): Promise<void>
  clearLogs(): Promise<void>
  setForceNextRun(force: boolean): void
  clearError(): void
  applyEvent(event: MusicPipeEvent): void
  reset(): void
}

export const useMusicPipeStore = create<MusicPipeState>((set, get) => ({
  snapshot: null,
  loading: false,
  error: null,
  importing: false,
  importResult: null,
  forceNextRun: false,

  async loadState() {
    set({ loading: true, error: null })
    const res = await window.fnmusic.musicPipe.state()
    if (!res.ok) {
      set({ loading: false, error: res.error.message })
      return
    }
    set({ loading: false, snapshot: res.value })
  },

  async runCommand(command: MusicPipeCommand) {
    set({ error: null })
    const opts = command === 'dry-run' || command === 'run'
      ? { force: get().forceNextRun }
      : undefined
    const res = await window.fnmusic.musicPipe.execute(command, opts)
    if (!res.ok) {
      set({ error: res.error.message })
      return
    }
    set({ snapshot: res.value })
  },

  async stop() {
    set({ error: null })
    const res = await window.fnmusic.musicPipe.stop()
    if (!res.ok) {
      set({ error: res.error.message })
      return
    }
    set({ snapshot: res.value })
  },

  async setWatch(enabled: boolean) {
    set({ error: null })
    const res = await window.fnmusic.musicPipe.setWatch(enabled)
    if (!res.ok) {
      set({ error: res.error.message })
      return
    }
    set({ snapshot: res.value })
  },

  async pickFiles() {
    set({ importing: true, error: null })
    const res = await window.fnmusic.musicPipe.pickFiles()
    if (!res.ok) {
      set({ importing: false, error: res.error.message })
      return
    }
    set({ importing: false, importResult: res.value })
  },

  async importDroppedFiles(files: File[]) {
    const paths = window.fnmusic.musicPipe.getPathsForFiles(files)
    if (paths.length === 0) {
      set({ error: '未读取到拖入文件的本地路径，请改用「选择文件导入」' })
      return
    }
    set({ importing: true, error: null })
    const res = await window.fnmusic.musicPipe.importPaths(paths)
    if (!res.ok) {
      set({ importing: false, error: res.error.message })
      return
    }
    set({ importing: false, importResult: res.value })
  },

  async clearLogs() {
    const res = await window.fnmusic.musicPipe.clearLogs()
    if (!res.ok) {
      set({ error: res.error.message })
      return
    }
    set({ snapshot: res.value })
  },

  setForceNextRun(force: boolean) {
    set({ forceNextRun: force })
  },

  clearError() {
    set({ error: null })
  },

  applyEvent(event: MusicPipeEvent) {
    if (event.type === 'state') {
      set({ snapshot: event.state })
      return
    }
    set((prev) => {
      if (!prev.snapshot) return prev
      const nextLogs = [...prev.snapshot.logs, event.line]
      return {
        snapshot: {
          ...prev.snapshot,
          logs: nextLogs.length > 400 ? nextLogs.slice(nextLogs.length - 400) : nextLogs,
        },
      }
    })
  },

  reset() {
    set({
      snapshot: null,
      loading: false,
      error: null,
      importing: false,
      importResult: null,
      forceNextRun: false,
    })
  },
}))
