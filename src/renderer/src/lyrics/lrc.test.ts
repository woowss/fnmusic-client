import { describe, it, expect } from 'vitest'
import type { LyricData, LyricItem } from '@shared/types'
import { activeLineIndex, parseLrc, pickLyric } from './lrc'

/**
 * 行级 LRC 解析。
 *
 * 这一层值得单测的理由：真实 LRC 文件的写法比格式规范多得多——副歌复用一句
 * 歌词（一行挂多个时间戳）、元数据行、`[offset:]`、间奏空行、甚至整个文件
 * 时间戳不按顺序。每一种写法解析错了，界面上都是「歌词和歌对不上」，
 * 而那是最难从截图上看出来的错误。
 */

describe('parseLrc：时间戳', () => {
  it('两位小数按百分秒读（50 = 500ms），三位按毫秒读', () => {
    const lines = parseLrc('[00:01.50]甲\n[00:02.500]乙\n[00:03.5]丙')
    expect(lines.map((l) => l.time)).toEqual([1500, 2500, 3500])
  })

  it('没有毫秒部分时按整秒', () => {
    expect(parseLrc('[01:02]甲')[0].time).toBe(62_000)
  })

  it('分钟可以超过 99（长音频 / 整轨 CUE）', () => {
    expect(parseLrc('[123:45]甲')[0].time).toBe(123 * 60_000 + 45_000)
  })

  it('一行的多个时间戳展开成多行（副歌复用同一句）', () => {
    const lines = parseLrc('[00:10.00][00:20.00][00:30.00]副歌')
    expect(lines).toHaveLength(3)
    expect(lines.map((l) => l.time)).toEqual([10_000, 20_000, 30_000])
    expect(lines.every((l) => l.text === '副歌')).toBe(true)
  })
})

describe('parseLrc：该丢的行', () => {
  it('元数据行不当歌词', () => {
    const lines = parseLrc('[ar:某歌手]\n[ti:某歌名]\n[al:某专辑]\n[by:某人]\n[00:01.00]正文')
    expect(lines).toEqual([{ time: 1000, text: '正文' }])
  })

  it('有时间戳但正文为空的行（间奏占位）丢掉', () => {
    expect(parseLrc('[00:01.00]\n[00:02.00]甲\n[00:03.00]   ')).toEqual([{ time: 2000, text: '甲' }])
  })

  it('没有时间戳的正文行丢掉：它对不上进度，留着只会让高亮错位', () => {
    expect(parseLrc('这行没有时间戳\n[00:01.00]有时间戳')).toEqual([{ time: 1000, text: '有时间戳' }])
  })

  it('正文中间出现的方括号不算时间标签', () => {
    // 「[这是旁白]」出现在行首之后，不满足「连续出现在开头」的判据
    expect(parseLrc('[00:01.00]甲[这是旁白]')).toEqual([{ time: 1000, text: '甲[这是旁白]' }])
  })

  it('空输入与空白输入返回空数组', () => {
    expect(parseLrc('')).toEqual([])
    expect(parseLrc('\n\n   \n')).toEqual([])
  })
})

describe('parseLrc：offset', () => {
  it('文件里的 [offset:] 正值让歌词提前（时间戳减）', () => {
    expect(parseLrc('[offset:500]\n[00:10.00]甲')[0].time).toBe(9500)
  })

  it('调用方传入的 offset 与文件里的叠加', () => {
    expect(parseLrc('[offset:200]\n[00:10.00]甲', 300)[0].time).toBe(9500)
  })

  it('负 offset 让歌词推后', () => {
    expect(parseLrc('[00:10.00]甲', -500)[0].time).toBe(10_500)
  })

  it('offset 大到把时间推到负数时钳到 0', () => {
    expect(parseLrc('[00:00.10]甲', 5000)[0].time).toBe(0)
  })
})

describe('parseLrc：顺序', () => {
  it('文件里时间戳乱序时输出按时间排好', () => {
    const lines = parseLrc('[00:30.00]丙\n[00:10.00]甲\n[00:20.00]乙')
    expect(lines.map((l) => l.text)).toEqual(['甲', '乙', '丙'])
  })
})

describe('activeLineIndex', () => {
  const lines = parseLrc('[00:10.00]甲\n[00:20.00]乙\n[00:30.00]丙')

  it('还没到第一句时是 -1（前奏阶段不该高亮第一句）', () => {
    expect(activeLineIndex(lines, 0)).toBe(-1)
    expect(activeLineIndex(lines, 9999)).toBe(-1)
  })

  it('正好落在某一句的时间点上算这一句', () => {
    expect(activeLineIndex(lines, 10_000)).toBe(0)
    expect(activeLineIndex(lines, 20_000)).toBe(1)
  })

  it('落在两句之间时是前一句', () => {
    expect(activeLineIndex(lines, 15_000)).toBe(0)
    expect(activeLineIndex(lines, 29_999)).toBe(1)
  })

  it('超过最后一句时停在最后一句', () => {
    expect(activeLineIndex(lines, 999_999)).toBe(2)
  })

  it('空歌词返回 -1', () => {
    expect(activeLineIndex([], 12_345)).toBe(-1)
  })
})

function item(guid: string, content: string): LyricItem {
  return {
    guid, source: 1, content, createdAt: 0, updatedAt: 0, isLRC: true, offset: 0,
  }
}

describe('pickLyric', () => {
  it('preferred 指向哪条就用哪条', () => {
    const data: LyricData = {
      list: [item('a', '[00:01.00]甲'), item('b', '[00:01.00]乙')],
      preferred: 'b',
    }
    expect(pickLyric(data)?.guid).toBe('b')
  })

  it('preferred 指向不存在的条目时回退到第一条有正文的', () => {
    const data: LyricData = {
      list: [item('a', '[00:01.00]甲'), item('b', '[00:01.00]乙')],
      preferred: '不存在',
    }
    expect(pickLyric(data)?.guid).toBe('a')
  })

  it('preferred 那条正文为空时也回退', () => {
    const data: LyricData = { list: [item('a', ''), item('b', '[00:01.00]乙')], preferred: 'a' }
    expect(pickLyric(data)?.guid).toBe('b')
  })

  it('一条都没有、或全是空正文时返回 null', () => {
    expect(pickLyric({ list: [], preferred: null })).toBeNull()
    expect(pickLyric({ list: [item('a', '')], preferred: null })).toBeNull()
    expect(pickLyric(null)).toBeNull()
  })
})