import { describe, it, expect, afterEach } from 'vitest'
import type { Paged, Result } from '@shared/types'
import { createPagedList, resetAllPagedLists } from './pagedList'

/**
 * 分页列表工厂的状态机测试。
 *
 * 工厂把 libraryStore 上一轮评审钉死的四条语义抽了出来，这里逐条验证，
 * 且每条都写成「删掉对应守卫就红」的形态（本项目的变异测试标准）：
 *
 *  1. lastPage 只由请求层记录，不从 items.length 推算 —— 删掉 `lastPage: page`
 *     换成 `Math.floor(items.length / pageSize) + 1` 会让「短页」用例红；
 *  2. reset() 递增代次作废在途响应 —— 删掉 `if (gen !== generation) return`
 *     会让「旧服务器第 2 页落地」用例红；
 *  3. 每个实例一份独立状态 —— 把 error/loading/items 提到模块级共享
 *     会让「一个失败不污染另一个」用例红；
 *  4. 在途守卫 + 补发被丢弃的「重新开始」—— 删守卫会双追加、删补发会停在第 N 页。
 */

interface Row { id: number; server: string }

function rows(server: string, start: number, count: number): Row[] {
  const out: Row[] = []
  for (let n = 0; n < count; n++) out.push({ id: start + n, server })
  return out
}

function okPage(list: Row[], total: number): Result<Paged<Row>> {
  return { ok: true, value: { list, total } }
}

function fail(message: string): Result<Paged<Row>> {
  return { ok: false, error: { kind: 'server', code: 100002, status: null, message } }
}

/** 手动控制落地的 promise */
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** 让已经排上队的微任务（补发请求那种「不 await 的调用」）跑完 */
async function settle(ticks = 30): Promise<void> {
  for (let i = 0; i < ticks; i++) await new Promise((r) => setTimeout(r, 0))
}

afterEach(() => {
  // 每个用例都建了自己的实例、注册进模块级注册表；顺手全清，避免跨用例串味。
  resetAllPagedLists()
})

describe('语义 1：lastPage 只由请求层记录', () => {
  it('短页（少返）之后翻页不打重、不产生重复行', async () => {
    const calls: number[] = []
    const list = createPagedList<Row>({
      pageSize: 10,
      fetch: async (page) => {
        calls.push(page)
        // page 1 满 10 行，page 2 少返 4 行（权限过滤 / 曲目被删），page 3 空
        if (page === 1) return okPage(rows('A', 1, 10), 14)
        if (page === 2) return okPage(rows('A', 11, 4), 14)
        return okPage([], 14)
      },
    })
    const store = list.useStore

    await store.getState().load(1)
    // 满页之后 lastPage 必须是 1，而不是 items.length 推算出的 2。
    expect(store.getState().lastPage).toBe(1)

    await store.getState().load(2)
    // 短页也不得把 lastPage 算回 1：下一页要打第 3 页，而不是重打第 2 页。
    expect(store.getState().lastPage).toBe(2)
    await store.getState().load(store.getState().lastPage + 1)

    expect(calls).toEqual([1, 2, 3])
    expect(store.getState().items).toHaveLength(14)
    // 无重复行：短页重算会把第 2 页追加两遍，这里 id 集合大小就会 < 14。
    expect(new Set(store.getState().items.map((r) => r.id)).size).toBe(14)
  })
})

describe('语义 2：reset() 递增代次、作废在途响应', () => {
  it('上一个服务器的第 2 页落地时被代次丢弃', async () => {
    const aPage2 = deferred<Result<Paged<Row>>>()
    let server = 'A'
    const list = createPagedList<Row>({
      pageSize: 10,
      fetch: async (page) => {
        if (page === 2 && server === 'A') return aPage2.promise
        return okPage(rows(server, (page - 1) * 10 + 1, 10), 20)
      },
    })
    const store = list.useStore

    await store.getState().load(1)
    expect(store.getState().items[0]?.server).toBe('A')

    const inFlight = store.getState().load(2)
    server = 'B'
    store.getState().reset()
    await store.getState().load(1)

    // A 的第 2 页现在才回来：走的是「追加」分支，必须被代次挡下。
    aPage2.resolve(okPage(rows('A', 11, 10), 20))
    await inFlight

    const items = store.getState().items
    expect(items).toHaveLength(10)
    expect(items.every((r) => r.server === 'B')).toBe(true)
    expect(store.getState().lastPage).toBe(1)
  })

  it('被【拒绝】的旧响应也不得把上个服务器的错误写进新会话', async () => {
    const aPage2 = deferred<Result<Paged<Row>>>()
    const bPage1 = deferred<Result<Paged<Row>>>()
    let server = 'A'
    const list = createPagedList<Row>({
      pageSize: 10,
      fetch: async (page) => {
        if (server === 'A' && page === 2) return aPage2.promise
        if (server === 'B' && page === 1) return bPage1.promise
        return okPage(rows(server, (page - 1) * 10 + 1, 10), 20)
      },
    })
    const store = list.useStore

    await store.getState().load(1)
    const inFlightA = store.getState().load(2)
    server = 'B'
    store.getState().reset()
    const inFlightB = store.getState().load(1)

    aPage2.reject(new Error('A 的 ipc 通道挂了'))
    await inFlightA

    // catch 路径的代次比对：少了它，上个服务器的错误与 loading 复位会糊到新会话上。
    expect(store.getState().error).toBeNull()
    expect(store.getState().loading).toBe(true)

    bPage1.resolve(okPage(rows('B', 1, 10), 20))
    await inFlightB
    expect(store.getState().error).toBeNull()
    expect(store.getState().loading).toBe(false)
    expect(store.getState().items[0]?.server).toBe('B')
  })
})

describe('语义 3：每个实例一份独立状态', () => {
  it('一个列表失败不污染另一个列表的错误 / 数据 / loading', async () => {
    const a = createPagedList<Row>({
      pageSize: 10,
      fetch: async () => fail('曲目炸了'),
    })
    const b = createPagedList<Row>({
      pageSize: 10,
      fetch: async () => okPage(rows('B', 1, 3), 3),
    })

    await a.useStore.getState().load(1)
    await b.useStore.getState().load(1)

    expect(a.useStore.getState().error).toBe('曲目炸了')
    expect(b.useStore.getState().error).toBeNull()
    expect(b.useStore.getState().items).toHaveLength(3)
    expect(a.useStore.getState().items).toHaveLength(0)
    expect(b.useStore.getState().loading).toBe(false)
  })

  it('重试成功清掉自己的错误（成功落地不残留上一次失败的文案）', async () => {
    let failFirst = true
    const list = createPagedList<Row>({
      pageSize: 10,
      fetch: async () => {
        if (failFirst) return fail('第 1 页瞬断')
        return okPage(rows('A', 1, 10), 10)
      },
    })
    const store = list.useStore

    await store.getState().load(1)
    expect(store.getState().error).toBe('第 1 页瞬断')

    failFirst = false
    await store.getState().load(1)
    // 少了 load 开头清 error 的那一步，这里会残留「第 1 页瞬断」——
    // 成功加载也显示「加载失败」，正是共享槽位的第一种后果。
    expect(store.getState().error).toBeNull()
    expect(store.getState().items).toHaveLength(10)
  })

  it('失败响应本身不改页码，重试仍打同一页', async () => {
    const pages: number[] = []
    let failPage2 = true
    const list = createPagedList<Row>({
      pageSize: 10,
      fetch: async (page) => {
        pages.push(page)
        if (page === 2 && failPage2) return fail('第 2 页瞬断')
        return okPage(rows('A', (page - 1) * 10 + 1, 10), 30)
      },
    })
    const store = list.useStore

    await store.getState().load(1)
    await store.getState().load(2)
    expect(store.getState().error).toBe('第 2 页瞬断')
    expect(store.getState().lastPage).toBe(1)

    failPage2 = false
    await store.getState().load(store.getState().lastPage + 1)
    expect(pages).toEqual([1, 2, 2])
    expect(store.getState().lastPage).toBe(2)
    expect(store.getState().items).toHaveLength(20)
  })
})

describe('语义 4：在途守卫 + 补发被丢弃的「重新开始」', () => {
  it('同一 tick 内的第二次加载被挡下，不会把同一页追加两遍', async () => {
    const calls: number[] = []
    const list = createPagedList<Row>({
      pageSize: 10,
      fetch: async (page) => {
        calls.push(page)
        return okPage(rows('A', (page - 1) * 10 + 1, 10), 30)
      },
    })
    const store = list.useStore

    await store.getState().load(1)
    const first = store.getState().load(2)
    const second = store.getState().load(2)
    await Promise.all([first, second])

    expect(calls).toEqual([1, 2])
    expect(store.getState().items).toHaveLength(20)
    expect(store.getState().lastPage).toBe(2)
    expect(new Set(store.getState().items.map((r) => r.id)).size).toBe(20)
  })

  it('被在途守卫丢掉的 load(1) 在在飞的那次落地后补发，列表回到第 1 页', async () => {
    const page2 = deferred<Result<Paged<Row>>>()
    const seen: number[] = []
    const list = createPagedList<Row>({
      pageSize: 10,
      fetch: async (page) => {
        seen.push(page)
        return page === 2 ? page2.promise : okPage(rows('A', (page - 1) * 10 + 1, 10), 20)
      },
    })
    const store = list.useStore

    await store.getState().load(1)
    const inFlight = store.getState().load(2)
    // 用户切走再切回来：重挂载发 load(1)，被守卫丢掉
    await store.getState().load(1)

    expect(seen).toEqual([1, 2])
    expect(store.getState().loading).toBe(true)

    page2.resolve(okPage(rows('A', 11, 10), 20))
    await inFlight
    await settle()

    expect(seen).toEqual([1, 2, 1])
    expect(store.getState().lastPage).toBe(1)
    expect(store.getState().items).toHaveLength(10)
    expect(store.getState().items[0]?.id).toBe(1)
  })

  it('reset() 作废待补发的「重新开始」，旧响应落地也不补发', async () => {
    const page2 = deferred<Result<Paged<Row>>>()
    const seen: number[] = []
    const list = createPagedList<Row>({
      pageSize: 10,
      fetch: async (page) => {
        seen.push(page)
        return page === 2 ? page2.promise : okPage(rows('A', (page - 1) * 10 + 1, 10), 20)
      },
    })
    const store = list.useStore

    await store.getState().load(1)
    const inFlight = store.getState().load(2)
    await store.getState().load(1) // 记下待补发

    store.getState().reset() // 登出
    page2.resolve(okPage(rows('A', 11, 10), 20))
    await inFlight
    await settle()

    expect(seen).toEqual([1, 2])

    await store.getState().load(1)
    expect(seen).toEqual([1, 2, 1])
    expect(store.getState().lastPage).toBe(1)
  })
})

describe('注册表：resetAllPagedLists 一次作废全部', () => {
  it('把所有已建列表一起重置', async () => {
    const a = createPagedList<Row>({
      pageSize: 10,
      fetch: async () => okPage(rows('A', 1, 5), 5),
    })
    const b = createPagedList<Row>({
      pageSize: 10,
      fetch: async () => okPage(rows('B', 1, 5), 5),
    })

    await a.useStore.getState().load(1)
    await b.useStore.getState().load(1)
    expect(a.useStore.getState().items).toHaveLength(5)
    expect(b.useStore.getState().items).toHaveLength(5)

    resetAllPagedLists()

    expect(a.useStore.getState().items).toEqual([])
    expect(a.useStore.getState().lastPage).toBe(0)
    expect(b.useStore.getState().items).toEqual([])
    expect(b.useStore.getState().lastPage).toBe(0)
  })
})
