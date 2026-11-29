import type { Track } from '@shared/types'

/**
 * 「当前播放的是列表里的哪一行」。
 *
 * 判定这个下标看着像一行代码，但它踩过坑，所以单独抽出来、单独测：
 * 抽成纯函数是为了能在 node 里直接构造数组来验（渲染进程没有 jsdom），
 * 也不必为了这段逻辑去挂一个 React 组件。
 *
 * ## 为什么不能只比数组引用
 *
 * 第一版写的是 `queue === items ? currentIndex : -1`。它只有在一个前提下成立：
 * 「列表数组」从头到尾都是**同一个**数组对象。而这个前提在正常使用中一直不成立：
 * - **翻页追加**：`pagedList` 的追加分支构造 `[...旧 items, ...新页]`，是一个新数组；
 * - **分区切换**：`ContentArea` 每个分区渲染不同的组件，`TrackList` 会卸载；
 *   切回来时 effect 重新 `load(1)`，store 从 IPC 取回一批**全新的对象**
 *   （结构化克隆的必然结果，实测行数从追加后的 200 回到 100 就是这次重取）。
 * 两种情况下歌都还在放、那一行也还在列表里，高亮却没了——用户看到的是
 * 「播放栏在动，表格里没有任何一行被点亮」。
 *
 * ## 判据
 *
 * 1. **对象身份**（`items[i] === 队列里正在放的那个对象`）。翻页追加**展开的是
 *    同一批对象引用**，所以这条判据穿过追加安然无恙；而且它天然分得清
 *    「同一个 guid 的第几条」——播放历史里同一首歌播两遍就是两条记录（用户的
 *    1016 条历史里这是常态），按 guid 比对会把两行同时点亮，对象身份不会。
 * 2. **队列来源快照 + 原始行号**。随机播放会改变队列顺序，因此单靠队列无法
 *    与重取后的列表对齐。每条曲目保留来源列表及行号，切回该列表并重新加载后，
 *    行号仍然准确，也能区分重复 GUID。
 * 3. **guid +「该 guid 在本表里第几次出现」**，且**只在两个数组确实是同一份
 *    列表时**才启用（逐位比 guid，见下）。它是未带来源行号的旧队列的兼容退路。
 *
 * 所有匹配都落空就返回 -1：宁可不高亮，也不要指错行。
 */
export function playingRowIndex(
  items: Track[],
  queue: Track[],
  currentIndex: number,
  queueOrigins?: Array<{ snapshot: Track[]; index: number } | null>,
): number {
  if (currentIndex < 0 || currentIndex >= queue.length) return -1
  const current = queue[currentIndex]
  if (!current) return -1

  // 1. 对象身份：同一个对象就是同一行。`indexOf` 取第一个同一个对象——
  //    同一个对象不可能在一个数组里出现两次（追加展开的是不同页的对象）。
  const sameObject = items.indexOf(current)
  if (sameObject !== -1) return sameObject

  // 随机播放会改变队列顺序，因此不能再拿 queue 本身证明它与曲库是同一份快照。
  // 每条队列记录保留它来自哪个列表及原始行号；列表重取后仍按原始行号精确匹配，
  // 包括同一 GUID 在历史记录或歌单里重复出现的情况。
  const origin = queueOrigins?.[currentIndex]
  if (
    origin &&
    origin.index >= 0 &&
    origin.index < items.length &&
    sameListSnapshot(items, origin.snapshot) &&
    items[origin.index]?.guid === current.guid
  ) {
    return origin.index
  }

  // 2. 退路。**先证明两个数组是同一份列表的两次快照**，再按 guid 认行。
  //
  // 为什么必须先证明：队列是「双击那一刻的列表」的快照，列表却可以被换成
  // 另一个列表——切到收藏、播放历史，或者换个关键词再搜一次（搜索用的是同一个
  // store 实例，连引用都没换）。这时按 guid 认行会点亮**别的列表里**的那首歌：
  // 在 1066 首的曲库里随手点一首，再切到播放历史，那首歌可能出现在好几行里，
  // 点亮哪一行都是编的。
  //
  // 判据取「逐位同 guid」：同一份列表被重新取回时，前 n 行的 guid 一定逐个对得上
  // （列表顺序没变、行数只会变多）；换了列表或换了关键词，开头就会对不上。
  // 长度取短的比：队列可能是更早、更长的快照（翻页追加之后再切分区），
  // 而列表重新取回的是第 1 页。比对遇到第一个不同就返回，代价可以忽略。
  if (!sameListSnapshot(items, queue)) return -1

  const guid = current.guid
  // 正在放的这条，是它那个 guid 在队列里第几次出现（0 起）。
  // 两份快照的顺序一致，所以这个序号在 items 里指的是同一条记录。
  let ordinal = 0
  for (let i = 0; i < currentIndex; i++) {
    if (queue[i]?.guid === guid) ordinal += 1
  }
  let seen = 0
  for (let i = 0; i < items.length; i++) {
    if (items[i]?.guid !== guid) continue
    if (seen === ordinal) return i
    seen += 1
  }
  return -1
}

/**
 * `items` 与 `queue` 是不是**同一份列表**的两次快照：前 min(长度) 行逐位同 guid。
 *
 * 用 guid 而不是对象身份：这正是「对象身份已经不成立」时才会问到的问题。
 * 只在长度相同的公共前缀上比，因为两份快照的行数可以不同（一个停在 200 行、
 * 另一个是刚取回的第 1 页 100 行）。
 */
function sameListSnapshot(items: Track[], queue: Track[]): boolean {
  const n = Math.min(items.length, queue.length)
  for (let i = 0; i < n; i++) {
    if (items[i]?.guid !== queue[i]?.guid) return false
  }
  return true
}
