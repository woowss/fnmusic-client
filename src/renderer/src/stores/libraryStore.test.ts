import { describe, it, expect, afterEach } from 'vitest'
import type { Paged, Result, Track } from '@shared/types'
import { PAGE_SIZE, useLibraryStore } from './libraryStore'

/**
 * 曲目表的 store 层测试。
 *
 * 这一层的状态机（页码、在途守卫、登录态代次）是**单例**与**异步**的乘积，
 * 两者叠加出的竞态在渲染进程里极难复现（要精确控制两次 IPC 的返回顺序），
 * 所以在这里用受控的 promise 把顺序摆出来跑。
 *
 * 桥面（window.fnmusic）在 node 环境里不存在，测试自己装一个假的：
 * store 是「调用时才读 window.fnmusic.library.tracks」，所以每个用例装各自的那份即可。
 */

type TracksFn = Window['fnmusic']['library']['tracks']

/** 造一首假曲目：标题带服务器前缀，用来区分「这一行是谁家的数据」 */
function track(server: string, n: number): Track {
  return {
    guid: `${server}-guid-${n}`,
    title: `${server} 曲目 ${String(n).padStart(4, '0')}`,
    coverId: null,
    year: null, discNo: null, trackNo: n, isrc: null,
    duration: 258_000, isCue: false, createdAt: 1, updatedAt: 2,
    album: null, artists: [], genres: [],
    audioSpec: {
      bitDepth: 16, sampleRate: 44100, channel: 2, bitrate: 900000,
      codec: 'flac', container: 'flac', duration: 258000, format: 'FLAC',
      path: '/music/fake.flac', size: 1,
    },
    isFavorite: false,
  }
}

/** 按 mock 的页码→区段映射造一页：page 1 → 0001..0100，page 2 → 0101..0200 */
function page(server: string, pageNo: number, total = 1066, size = PAGE_SIZE): Result<Paged<Track>> {
  const start = (pageNo - 1) * size
  const list: Track[] = []
  for (let n = start + 1; n <= Math.min(start + size, total); n++) list.push(track(server, n))
  return { ok: true, value: { list, total } }
}

function failure(message: string): Result<Paged<Track>> {
  return { ok: false, error: { kind: 'server', code: 100002, status: null, message } }
}

/** 手动控制落地的 promise */
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const realWindow = (globalThis as { window?: unknown }).window

/** 装一个假的桥面。只实现 library.tracks——store 的其余方法这个文件用不到。 */
function installTracks(fn: TracksFn): void {
  ;(globalThis as unknown as { window: unknown }).window = { fnmusic: { library: { tracks: fn } } }
}

afterEach(() => {
  ;(globalThis as unknown as { window: unknown }).window = realWindow
  useLibraryStore.getState().reset()
})

describe('libraryStore.loadTracks', () => {
  it('R3：同一 tick 内的第二次加载被在途守卫挡下（不会把同一页追加两遍）', async () => {
    const calls: number[] = []
    installTracks(async (pageNo) => { calls.push(pageNo); return page('A', pageNo) })

    const store = useLibraryStore.getState()
    await store.loadTracks(1)
    // 不 await 第一次，紧接着发第二次：模拟连点两下「加载更多」
    const first = useLibraryStore.getState().loadTracks(2)
    const second = useLibraryStore.getState().loadTracks(2)
    await Promise.all([first, second])

    const s = useLibraryStore.getState()
    expect(calls).toEqual([1, 2])
    expect(s.tracks).toHaveLength(PAGE_SIZE * 2)
    expect(s.lastPage).toBe(2)
    expect(new Set(s.tracks.map((t) => t.title)).size).toBe(PAGE_SIZE * 2)
  })

  it('R9：reset() 之后，上一个服务器的在途响应必须被丢弃', async () => {
    const aPage2 = deferred<Result<Paged<Track>>>()
    let server = 'A'
    const seen: Array<{ page: number; server: string }> = []
    installTracks(async (pageNo) => {
      seen.push({ page: pageNo, server })
      // 服务器 A 的第 2 页响应卡在网络上，由用例决定何时落地
      if (pageNo === 2 && server === 'A') return aPage2.promise
      return page(server, pageNo)
    })

    // --- 服务器 A：第 1 页已渲染，用户点了「加载更多」，第 2 页还在飞 ---
    await useLibraryStore.getState().loadTracks(1)
    expect(useLibraryStore.getState().tracks[0]?.title).toBe('A 曲目 0001')

    const inFlight = useLibraryStore.getState().loadTracks(2)
    expect(useLibraryStore.getState().tracksLoading).toBe(true)

    // --- 用户登出（authStore.logout → libraryStore.reset），再登入服务器 B ---
    server = 'B'
    useLibraryStore.getState().reset()
    await useLibraryStore.getState().loadTracks(1)

    expect(useLibraryStore.getState().tracks).toHaveLength(PAGE_SIZE)
    expect(useLibraryStore.getState().lastPage).toBe(1)

    // --- 此刻 A 的第 2 页才回来：走的是「追加」分支，必须被代次挡下 ---
    aPage2.resolve(page('A', 2))
    await inFlight

    const s = useLibraryStore.getState()
    const titles = s.tracks.map((t) => t.title)
    console.log(`R9 交错后的行数与首末行: ${s.tracks.length} / ${titles[0]} … ${titles[titles.length - 1]}，lastPage=${s.lastPage}`)
    // 污染发生时，分界就在第 100/101 行：B 的第 1 页之后被追加上了 A 的第 2 页。
    console.log(`R9 第 100/101 行: ${titles[99]} | ${titles[100]}`)
    console.log(`R9 mock 实际收到的请求: ${JSON.stringify(seen)}`)

    expect(titles.every((t) => t.startsWith('B '))).toBe(true)
    expect(titles.some((t) => t.startsWith('A '))).toBe(false)
    expect(titles).toHaveLength(PAGE_SIZE)
    expect(new Set(titles).size).toBe(titles.length)
    expect(s.lastPage).toBe(1)
    expect(s.tracksTotal).toBe(1066)
    expect(s.tracksLoading).toBe(false)
    expect(s.error).toBeNull()

    // lastPage 必须仍是 1：下一次翻页要打第 2 页。若被污染成 2，
    // 这里会跳过 B 的第 101–200 首直接去取第 3 页。
    await useLibraryStore.getState().loadTracks(useLibraryStore.getState().lastPage + 1)
    expect(seen[seen.length - 1]).toEqual({ page: 2, server: 'B' })
    expect(useLibraryStore.getState().tracks).toHaveLength(PAGE_SIZE * 2)
    expect(useLibraryStore.getState().tracks.at(-1)?.title).toBe('B 曲目 0200')
  })

  it('R9：被丢弃的响应不得清掉新登录态那次请求的 loading', async () => {
    const aPage2 = deferred<Result<Paged<Track>>>()
    const bPage1 = deferred<Result<Paged<Track>>>()
    let server = 'A'
    installTracks(async (pageNo) => {
      if (server === 'A' && pageNo === 2) return aPage2.promise
      if (server === 'B' && pageNo === 1) return bPage1.promise
      return page(server, pageNo)
    })

    await useLibraryStore.getState().loadTracks(1)
    const inFlightA = useLibraryStore.getState().loadTracks(2)

    server = 'B'
    useLibraryStore.getState().reset()
    const inFlightB = useLibraryStore.getState().loadTracks(1)

    // A 的响应先落地（被丢弃），B 的还在飞：loading 必须保持 true，
    // 否则界面会以为加载结束了。
    aPage2.resolve(page('A', 2))
    await inFlightA
    expect(useLibraryStore.getState().tracksLoading).toBe(true)
    expect(useLibraryStore.getState().tracks).toHaveLength(0)

    bPage1.resolve(page('B', 1))
    await inFlightB
    expect(useLibraryStore.getState().tracksLoading).toBe(false)
    expect(useLibraryStore.getState().tracks[0]?.title).toBe('B 曲目 0001')
  })

  it('R11：invoke 被拒时 loading 必须复位、错误必须可见，且后续加载不被永久挡住', async () => {
    let mode: 'reject' | 'ok' = 'reject'
    installTracks(async (pageNo) => {
      if (mode === 'reject') throw new Error('ipc 通道挂了')
      return page('A', pageNo)
    })

    await useLibraryStore.getState().loadTracks(1)

    const failed = useLibraryStore.getState()
    expect(failed.tracksLoading).toBe(false)
    expect(failed.error).toBe('ipc 通道挂了')
    expect(failed.tracks).toHaveLength(0)

    // 修复前 loading 停在 true：在途守卫会把之后每一次加载都挡回去，
    // 屏幕上既没有错误也没有「加载更多」，用户只能重启。
    mode = 'ok'
    await useLibraryStore.getState().loadTracks(1)
    const recovered = useLibraryStore.getState()
    expect(recovered.error).toBeNull()
    expect(recovered.tracksLoading).toBe(false)
    expect(recovered.tracks).toHaveLength(PAGE_SIZE)
    expect(recovered.lastPage).toBe(1)
  })

  it('R11：非 Error 的拒绝也要变成可见的错误文案', async () => {
    installTracks(async () => { throw '通道没了' })
    await useLibraryStore.getState().loadTracks(1)
    expect(useLibraryStore.getState().tracksLoading).toBe(false)
    expect(useLibraryStore.getState().error).toBe('通道没了')
  })

  it('R9/R11：失败响应本身不改页码，重试仍打同一页', async () => {
    const pages: number[] = []
    let fail = true
    installTracks(async (pageNo) => {
      pages.push(pageNo)
      if (fail && pageNo === 2) return failure('mock 第 2 页瞬断')
      return page('A', pageNo)
    })

    await useLibraryStore.getState().loadTracks(1)
    await useLibraryStore.getState().loadTracks(2)
    expect(useLibraryStore.getState().error).toBe('mock 第 2 页瞬断')
    expect(useLibraryStore.getState().lastPage).toBe(1)
    expect(useLibraryStore.getState().tracksLoading).toBe(false)

    fail = false
    await useLibraryStore.getState().loadTracks(useLibraryStore.getState().lastPage + 1)
    expect(pages).toEqual([1, 2, 2])
    expect(useLibraryStore.getState().lastPage).toBe(2)
    expect(useLibraryStore.getState().tracks).toHaveLength(PAGE_SIZE * 2)
  })
})

describe('libraryStore.reset', () => {
  it('R10：reset() 每次都给出全新的数组，原地改动不会污染下一次 reset', async () => {
    installTracks(async (pageNo) => page('A', pageNo))
    await useLibraryStore.getState().loadTracks(1)

    const loaded = useLibraryStore.getState().tracks
    useLibraryStore.getState().reset()
    const first = useLibraryStore.getState().tracks

    // 模拟将来有人写 `tracks.push(...)`：必须是新的数组实例，
    // 否则这一推会永久污染启动态，此后每次 reset 都带出这行脏数据。
    expect(first).not.toBe(loaded)
    first.push(track('X', 999))

    useLibraryStore.getState().reset()
    const second = useLibraryStore.getState().tracks
    expect(second).not.toBe(first)
    expect(second).toHaveLength(0)
    expect(second).toEqual([])

    // 三个数组各是各的实例，不互相共享、也不跨 reset 共享
    expect(useLibraryStore.getState().albums).not.toBe(useLibraryStore.getState().artists)
    expect(useLibraryStore.getState().albums).toHaveLength(0)
  })

  it('R5：reset() 把曲目、总数、页码、错误一起清掉', async () => {
    installTracks(async (pageNo) => page('A', pageNo))
    await useLibraryStore.getState().loadTracks(1)
    await useLibraryStore.getState().loadTracks(2)
    useLibraryStore.getState().reset()

    const s = useLibraryStore.getState()
    expect(s.tracks).toEqual([])
    expect(s.tracksTotal).toBe(0)
    expect(s.lastPage).toBe(0)
    expect(s.error).toBeNull()
    expect(s.tracksLoading).toBe(false)
  })
})
