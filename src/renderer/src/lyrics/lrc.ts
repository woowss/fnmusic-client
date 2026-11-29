import type { LyricData, LyricItem } from '@shared/types'

/** 一行歌词。`time` 已应用 offset，单位毫秒。 */
export interface LyricLine {
  time: number
  text: string
}

/** 形如 `[01:23.45]` / `[01:23]` / `[01:23:450]` 的时间标签。 */
const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g

/** 形如 `[ar:xxx]` 的元数据标签（注意它和时间标签长得一样，必须先区分开）。 */
const META_TAG = /^\[([a-zA-Z#]+):([^\]]*)\]$/

/**
 * 毫秒部分。LRC 里 `[00:12.5]` 到底是 500ms 还是 5ms，各家写法不一致：
 * 两位数是百分秒（50 = 500ms），三位数是毫秒。按位数补齐，这是最通行的读法。
 */
function fractionToMs(frac: string | undefined): number {
  if (!frac) return 0
  if (frac.length === 1) return Number(frac) * 100
  if (frac.length === 2) return Number(frac) * 10
  return Number(frac.slice(0, 3))
}

/**
 * 解析行级 LRC。
 *
 * ⚠️ 这套 API **只有行级歌词**：`content` 里只有 `[mm:ss.xxx]` 行时间戳，
 * 没有词级标签（没有 `<mm:ss.xxx>` 那种）。所以「逐字滚动」在这里做不出来，
 * 只能做到「整行高亮 + 切行」——这是数据源的限制，不是实现的偷懒。
 * 见 docs/api-contract.md §3.4。
 *
 * 处理规则（每一条都对应真实 LRC 文件里会出现的写法）：
 * - 一行挂多个时间标签 `[00:12][01:20]同一句` → 展开成多行（副歌复用一句歌词的常见写法）；
 * - `[ar:]/[ti:]/[al:]/[by:]` 等元数据行 → 丢掉，不当歌词；
 * - `[offset:500]` → 与调用方传入的 offset 叠加（见下）；
 * - 有时间标签但正文为空的行（间奏占位）→ 丢掉，不显示成空行；
 * - 没有时间标签的正文行 → 丢掉：它对不上播放进度，留着只会让高亮错位；
 * - 最后按时间排序（有些文件不是顺序的）。
 *
 * offset 的方向：按 LRC 的通行约定，正值表示「歌词整体**提前**」，
 * 所以是 `time = 时间戳 - offset`。服务端那个 `offset` 字段与文件里的
 * `[offset:]` 标签含义相同，一起叠加。
 */
export function parseLrc(content: string, offsetMs = 0): LyricLine[] {
  if (!content) return []

  let fileOffset = 0
  const lines: LyricLine[] = []

  for (const rawRow of content.split(/\r?\n/)) {
    const row = rawRow.trim()
    if (!row) continue

    // 先收集本行所有时间标签
    TIME_TAG.lastIndex = 0
    const times: number[] = []
    let lastTagEnd = 0
    let m: RegExpExecArray | null
    while ((m = TIME_TAG.exec(row)) !== null) {
      // 只认「连续出现在行首」的那一串。行中间出现的方括号（歌词正文里的）
      // 不算时间标签，否则一句 `[这是旁白]` 会被当成时间。
      if (m.index !== lastTagEnd) break
      times.push(Number(m[1]) * 60_000 + Number(m[2]) * 1000 + fractionToMs(m[3]))
      lastTagEnd = m.index + m[0].length
    }

    if (times.length === 0) {
      // 没有时间标签。可能是元数据行——只有 [offset:] 会影响渲染，其余丢弃。
      const meta = META_TAG.exec(row)
      if (meta && meta[1].toLowerCase() === 'offset') {
        const v = Number(meta[2].trim())
        if (Number.isFinite(v)) fileOffset = v
      }
      continue
    }

    const text = row.slice(lastTagEnd).trim()
    if (!text) continue
    for (const t of times) lines.push({ time: t, text })
  }

  const total = offsetMs + fileOffset
  const shifted = lines.map((l) => ({ ...l, time: Math.max(0, l.time - total) }))
  // 稳定排序：同一时间戳的多行保持文件里的先后
  shifted.sort((a, b) => a.time - b.time)
  return shifted
}

/**
 * 当前播放到第几行。
 *
 * 返回「最后一个 time ≤ position 的行」的下标；还没到第一行时返回 -1
 * （前奏阶段界面不该高亮第一句）。
 *
 * 二分而不是线性扫：这个函数每次 position 变化都会被调用，而 position
 * 每几百毫秒就变一次。
 */
export function activeLineIndex(lines: LyricLine[], positionMs: number): number {
  let lo = 0
  let hi = lines.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].time <= positionMs) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found
}

/**
 * 从服务端返回的多份歌词里挑一份。
 *
 * `preferred` 指向优先展示的那一条；它可能指向一个不存在 / 内容为空的条目
 * （服务端删过歌词、或只落了元数据），所以还要回退到「第一条有正文的」。
 */
export function pickLyric(data: LyricData | null | undefined): LyricItem | null {
  const list = data?.list ?? []
  if (list.length === 0) return null
  const preferred = data?.preferred ? list.find((l) => l.guid === data.preferred) : undefined
  if (preferred && preferred.content) return preferred
  return list.find((l) => l.content) ?? null
}