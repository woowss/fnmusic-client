import { create } from 'zustand'
import type { StoreApi, UseBoundStore } from 'zustand'
import type { Paged, Result } from '@shared/types'

/**
 * 一列分页数据的完整状态。
 *
 * 字段名刻意用中性的 items/total/loading/error/lastPage：工厂是泛型的，
 * 调用方（libraryStore）负责把它们映射回自己的历史字段名（tracks/tracksTotal/…）。
 */
export interface PagedListState<T> {
  items: T[]
  total: number
  loading: boolean
  error: string | null
  /**
   * 已成功加载到的页码，下一页 = lastPage + 1。
   *
   * 不能从 `Math.floor(items.length / pageSize) + 1` 推算：那只在「每页都恰好
   * 返回 pageSize 行」时成立。某页少返（权限过滤、曲目被删、accessStatus 过滤）
   * 时算术会重算出同一个页码，把这一页再追加一遍——重复行、重复 key={guid}、
   * 重复序号，渲染结果还与 total 对不上。页码是「请求过什么」的事实，
   * 只能由发起请求的这一层记下来。
   */
  lastPage: number
  load(page?: number): Promise<void>
  reset(): void
}

export interface PagedListOptions<T> {
  fetch: (page: number, size: number) => Promise<Result<Paged<T>>>
  pageSize: number
}

/**
 * 全部已建列表的 reset 注册表。
 *
 * 登出 / 换服务器时一次作废所有分页列表：曲目、收藏、历史、搜索各有各的实例，
 * 逐个手工 reset 会随着列表数量增长变成第 N 份重复。`resetAllPagedLists()` 遍历
 * 这张表，一次全部作废。
 */
const registry = new Set<() => void>()

/** 作废所有已注册的分页列表（authStore.logout() 调用）。 */
export function resetAllPagedLists(): void {
  for (const reset of registry) reset()
}

/**
 * 分页列表工厂。
 *
 * 把四条上一轮评审钉死的语义收进一个泛型工厂，避免每加一个列表就复制一份：
 * 1. lastPage 只由成功响应推进（不从 items.length 推算）；
 * 2. reset() 递增代次、作废在途响应（陈旧响应不得跨服务器污染）；
 * 3. 每个实例各有一份独立的状态（错误 / loading / items 互不串味）；
 * 4. 在途守卫 + 被丢弃的「重新开始」补发。
 */
export function createPagedList<T>(opts: PagedListOptions<T>): {
  useStore: UseBoundStore<StoreApi<PagedListState<T>>>
  resetAll(): void
} {
  // 登录态代次。reset() 递增；请求落地前比对自己出发时的代次，不符即丢弃。
  //
  // 为什么在途守卫（loading）挡不住：reset() 恰好会把 loading 清成 false，
  // 于是「上一个服务器的请求还在飞」这件事在状态里完全看不到了。
  // 场景：对服务器 A 的第 2 页请求还在飞，用户登出（reset）再登入 B；
  // B 的第 1 页先到，随后 A 的第 2 页响应走「追加」分支——第 101–200 行是 A 的歌。
  let generation = 0

  // 被在途守卫丢弃的「重新开始」（第 1 页）请求，见 load() 的开头。
  // 放闭包而不是状态里：它是「请求层」的事实（还有一件事没做），不该让任何
  // 视图订阅它。reset() 会清掉它——换会话之后补发旧会话的「重新开始」没意义。
  let pendingRestart = false

  const useStore = create<PagedListState<T>>((set, get) => ({
    items: [],
    total: 0,
    loading: false,
    error: null,
    lastPage: 0,

    async load(page = 1) {
      // 在途守卫：同一个 tick 内连点两次「加载更多」时，两次调用都会通过
      // 「还有下一页」的判断，各自把第 N 页追加一遍。loading 在 await 之前就置位，
      // 因此第二次调用必被拦下。
      //
      // 但被丢弃的不全是重复点击：视图重挂载时发的是 load(1)（「重新开始」），
      // 它被丢弃就意味着**用户切回来后仍停在原来的第 N 页**。不产生重复行，
      // 但回到第 1 页是这次切换的语义，所以记下来，等在飞的那次落地后再补发一次——
      // 只记一个布尔量：「重新开始」是覆盖语义，补发两次与一次等价。
      if (get().loading) {
        if (page === 1) pendingRestart = true
        return
      }
      // 我这次就是最新的请求：之前记下的「重新开始」由我（或即将由我）完成。
      pendingRestart = false
      const gen = generation
      set({ loading: true, error: null })
      try {
        const r = await opts.fetch(page, opts.pageSize)
        // 先比代次再动状态。丢弃分支**不能**碰 loading：那是新登录态那次请求的
        // loading，被这里清掉就再也回不来了。
        if (gen !== generation) return
        if (r.ok) {
          // 第 1 页是「重新开始」，其余页是「往后追加」。
          const merged = page === 1 ? r.value.list : [...get().items, ...r.value.list]
          set({ items: merged, total: r.value.total, lastPage: page, loading: false })
        } else {
          set({ error: r.error.message, loading: false })
        }
      } catch (err) {
        if (gen !== generation) return
        // invoke 被拒（主进程 handler 抛了、通道没了）时若不复位 loading，
        // 它会永远停在 true：后续每次加载都被挡，屏幕上还不显示任何错误。
        set({ error: err instanceof Error ? err.message : String(err), loading: false })
      } finally {
        // 代次不符时说明这是上一个会话的响应，补发的意义已经没有了
        // （reset() 也会把 pendingRestart 清掉，这里是第二道保险）。
        if (gen === generation && pendingRestart) {
          pendingRestart = false
          // 此刻 loading 已在上面两条分支里复位，这次一定不会被守卫挡下。
          void get().load(1)
        }
      }
    },

    /**
     * 清空到「刚建出来」的状态，并递增代次：已经飞出去、还没落地的请求全部作废。
     * 待补发的「重新开始」一并作废：它是上一个会话留下的意图。
     */
    reset() {
      generation += 1
      pendingRestart = false
      set({ items: [], total: 0, loading: false, error: null, lastPage: 0 })
    },
  }))

  /** 只重置【这一个】列表（供 libraryStore.reset() 内部使用）。 */
  const resetAll = (): void => {
    useStore.getState().reset()
  }
  registry.add(resetAll)

  return { useStore, resetAll }
}
