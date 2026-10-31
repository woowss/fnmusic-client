import { create } from 'zustand'
import { parseLrc, pickLyric, type LyricLine } from '../lyrics/lrc'

interface LyricState {
  /** 已加载歌词对应的曲目 guid；还没加载过时为 null */
  guid: string | null
  lines: LyricLine[]
  loading: boolean
  /** 拉取失败（网络 / 401 / 5xx）。注意与「这首没有歌词」是两件事。 */
  error: string | null
  /**
   * 「这首确实没有歌词」。
   *
   * 必须与 error 分开：把它混进 error 会让播放页对一个完全正常的情况
   * （纯音乐、没人传过歌词）弹一个红色错误框，还会挂上「重试」按钮——
   * 重试一百次也还是空的。
   */
  empty: boolean
  load(guid: string): Promise<void>
  reset(): void
}

/**
 * 请求代次：与 playerStore / libraryStore 同一套做法。
 * 快速切歌时两首的歌词请求会同时在飞，先回来的那次不许覆盖后一次的结果。
 */
let generation = 0

export const useLyricStore = create<LyricState>((set, get) => ({
  guid: null,
  lines: [],
  loading: false,
  error: null,
  empty: false,

  async load(guid) {
    // 同一首已经在显示 / 正在取，就不重复发。切歌再切回来时会重发一次，
    // 这是有意的：服务端可能刚补上歌词。
    const cur = get()
    if (cur.guid === guid && (cur.loading || cur.lines.length > 0 || cur.empty)) return

    const gen = ++generation
    // guid 先写进去：界面立刻切到「正在取这首的歌词」，
    // 而不是继续显示上一首的歌词。
    set({ guid, lines: [], loading: true, error: null, empty: false })

    let r
    try {
      r = await window.fnmusic.player.lyric(guid)
    } catch (err) {
      if (gen !== generation) return
      set({ loading: false, error: err instanceof Error ? err.message : String(err) })
      return
    }
    if (gen !== generation) return

    if (!r.ok) {
      set({ loading: false, error: r.error.message })
      return
    }

    const item = pickLyric(r.value)
    if (!item) {
      set({ lines: [], loading: false, empty: true })
      return
    }
    const lines = parseLrc(item.content, item.offset ?? 0)
    // 拿到了歌词条目但内容解析不出任何行（纯文本歌词、或是坏文件）：
    // 对用户来说与「没有歌词」等价，走同一个空态。
    set({ lines, loading: false, empty: lines.length === 0 })
  },

  reset() {
    generation += 1
    set({ guid: null, lines: [], loading: false, error: null, empty: false })
  },
}))