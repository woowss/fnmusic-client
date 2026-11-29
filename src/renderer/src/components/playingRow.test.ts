import { describe, it, expect } from 'vitest'
import type { Track } from '@shared/types'
import { playingRowIndex } from './playingRow'

/**
 * 只用到 guid 与标题两个字段，其余给一份最小实现即可——
 * 这里要证明的是「哪一行算在放」的判定，不是 Track 的形状。
 */
function track(guid: string, title = guid): Track {
  return { guid, title } as Track
}

function list(guids: string[]): Track[] {
  return guids.map((g) => track(g))
}

const ids = (ns: number[]) => ns.map((n) => `g${n}`)

/**
 * 修复前的判据，原样抄在这里当反例。
 *
 * 留着它不是为了怀念，而是为了让「旧写法为什么坏」这件事在测试里活着：
 * 下面每组用例都同时跑一遍新旧判据，红的那一条就是这次修的现场。
 * 将来谁要是觉得 `playingRowIndex` 太绕、想换回一行代码的版本，
 * 这些用例会当场告诉他代价是什么。
 */
function oldCheck(items: Track[], queue: Track[], currentIndex: number): number {
  return queue === items ? currentIndex : -1
}

describe('playingRowIndex', () => {
  const queue = list(ids([1, 2, 3, 4, 5]))

  it('同一个数组、下标直接命中', () => {
    expect(playingRowIndex(queue, queue, 2)).toBe(2)
    expect(oldCheck(queue, queue, 2)).toBe(2)
  })

  it('没在放任何东西时不高亮', () => {
    expect(playingRowIndex(queue, queue, -1)).toBe(-1)
    expect(playingRowIndex([], [], -1)).toBe(-1)
    // 队列为空（登出之后）也不能指到第 0 行
    expect(playingRowIndex(queue, [], 0)).toBe(-1)
  })

  // ---- C1(a) 翻页追加：数组是新的，里面的对象还是那一批 ----
  describe('翻页追加（新数组、同一批对象引用）', () => {
    const appended = [...queue, ...list(ids([6, 7, 8]))]

    it('旧判据在这里失效——正是高亮凭空消失的那一步', () => {
      expect(oldCheck(appended, queue, 2)).toBe(-1)
    })

    it('新判据仍在第 3 行', () => {
      expect(playingRowIndex(appended, queue, 2)).toBe(2)
    })

    it('追加之后再取第二页：第 6 行（下标 5）照样认得出来', () => {
      // 追加之后用户点了追加进来的那一行：队列就是追加后的数组
      expect(playingRowIndex(appended, appended, 5)).toBe(5)
      // 再翻一页（又是新数组）之后，原来那一行仍在原位
      const page3 = [...appended, ...list(ids([9, 10]))]
      expect(playingRowIndex(page3, appended, 5)).toBe(5)
    })
  })

  // ---- C1(b) 分区切换：列表被重新取回，数组与对象都是新的 ----
  describe('重新取回（数组与对象全新，顺序内容不变）', () => {
    // 结构化克隆的等价物：一份内容相同、引用全新的列表
    const refetched = list(ids([1, 2, 3, 4, 5]))

    it('前提：对象确实不是同一批（否则这条用例什么都没测）', () => {
      expect(refetched[2]).not.toBe(queue[2])
    })

    it('旧判据在这里也失效', () => {
      expect(oldCheck(refetched, queue, 2)).toBe(-1)
    })

    it('新判据仍在第 3 行', () => {
      expect(playingRowIndex(refetched, queue, 2)).toBe(2)
    })

    it('重新取回且比队列短（队列停在 200 行，回来的是第 1 页）', () => {
      const longer = [...queue, ...list(ids([6, 7, 8, 9]))]
      const firstPage = list(ids([1, 2, 3, 4, 5])) // 同一个 queue 的当前对象
      expect(playingRowIndex(firstPage, longer, 0)).toBe(0)
      // 队列里的第 4 行（g4）在重新取回的第 1 页里仍然认得出
      expect(playingRowIndex(firstPage, longer, 3)).toBe(3)
    })

    it('那一行已经不在列表里了（放到的是第 3 页的歌）时不高亮', () => {
      const threePages = list(ids(Array.from({ length: 30 }, (_, i) => i + 1)))
      const firstPage = threePages.slice(0, 10).map((t) => track(t.guid))
      expect(playingRowIndex(firstPage, threePages, 25)).toBe(-1)
      expect(playingRowIndex(firstPage, threePages, 5)).toBe(5)
    })
  })

  // ---- 重复 guid：播放历史里同一首歌会出现多次 ----
  describe('重复 guid（播放历史）', () => {
    // 第 1、3、4 行是同一首歌
    const dup = list(['a', 'b', 'a', 'a', 'c'])

    it('对象身份分得清是第几条：三行不会被一起点亮', () => {
      expect(playingRowIndex(dup, dup, 0)).toBe(0)
      expect(playingRowIndex(dup, dup, 2)).toBe(2)
      expect(playingRowIndex(dup, dup, 3)).toBe(3)
    })

    it('重新取回之后按「第几次出现」认得同一条记录', () => {
      // 历史第 1 页重新取回：顺序不变，引用全新
      const refetched = dup.map((t) => track(t.guid))
      expect(refetched[2]).not.toBe(dup[2])
      expect(playingRowIndex(refetched, dup, 2)).toBe(2)
      expect(playingRowIndex(refetched, dup, 3)).toBe(3)
    })

    it('追加之后（同一批对象）仍然分得清', () => {
      const appended = [...dup, track('a'), track('d')]
      expect(playingRowIndex(appended, dup, 2)).toBe(2)
      expect(oldCheck(appended, dup, 2)).toBe(-1)
    })
  })

  // ---- 换了列表 / 换了关键词：不许点亮别处的同一首歌 ----
  describe('不是同一份列表时不高亮', () => {
    it('队列来自另一个列表（开头就不同）', () => {
      const favorites = list(['fav-a', 'fav-b', 'fav-c'])
      expect(playingRowIndex(favorites, queued(), 1)).toBe(-1)
    })

    it('队列来自另一个列表，但里面**碰巧也有**正在放的那首（另一行）', () => {
      // 收藏里同样有 'b'，只是位置与身份都不同：不得点亮
      const favorites = list(['x', 'b', 'y'])
      expect(playingRowIndex(favorites, queued(), 1)).toBe(-1)
    })

    it('换了搜索关键词：同一个 store、新的结果集，开头就不同', () => {
      const jazz = list(['j1', 'j2', 'j3'])
      const rock = list(['r1', 'r2', 'r3'])
      expect(playingRowIndex(jazz, rock, 1)).toBe(-1)
    })

    it('重新提交同一个查询（结果集相同）时仍然认得出来', () => {
      const first = list(['s1', 's2', 's3'])
      const again = list(['s1', 's2', 's3'])
      expect(playingRowIndex(again, first, 2)).toBe(2)
    })

    it('队列为空 / 列表为空时不越界', () => {
      expect(playingRowIndex([], list(['a']), 0)).toBe(-1)
      expect(playingRowIndex(list(['a']), [], 0)).toBe(-1)
    })

    function queued(): Track[] {
      return list(['a', 'b', 'c'])
    }
  })
})
