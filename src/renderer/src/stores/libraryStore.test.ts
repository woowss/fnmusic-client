import { describe, it, expect, afterEach } from 'vitest'
import type { Album, Artist, Paged, Result, Track } from '@shared/types'
import {
  PAGE_SIZE,
  searchPaged,
  searchTracks,
  useLibraryStore,
  useSearchQuery,
  useSearchStore,
} from './libraryStore'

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

type Library = Window['fnmusic']['library']

/**
 * 装一个假的桥面。没显式覆盖的通道一律抛错——静默返回 undefined 会让
 * 「测试其实没 mock 到那个通道」变成一条难以定位的失败。
 */
function installLibrary(over: Partial<Library>): void {
  const missing = (name: string) => (): never => { throw new Error(`测试没有 mock library.${name}`) }
  ;(globalThis as unknown as { window: unknown }).window = {
    fnmusic: {
      library: {
        tracks: missing('tracks'),
        albums: missing('albums'),
        artists: missing('artists'),
        coverUrl: missing('coverUrl'),
        ...over,
      },
    },
  }
}

/** 只关心 tracks 的用例的简写。 */
function installTracks(fn: TracksFn): void {
  installLibrary({ tracks: fn })
}

function album(server: string, n: number): Album {
  return {
    guid: `${server}-album-${n}`,
    name: `${server} 专辑 ${String(n).padStart(4, '0')}`,
    coverId: null, releaseDate: null, barcode: null,
    createdAt: 1, updatedAt: 2, artists: [], trackCount: n,
  }
}

function artist(server: string, n: number): Artist {
  return {
    guid: `${server}-artist-${n}`,
    name: `${server} 艺术家 ${String(n).padStart(4, '0')}`,
    coverId: null, createdAt: 1, updatedAt: 2, trackCount: n, albumCount: n,
  }
}

/**
 * 相册 / 艺术家的 `Result<Paged<T>>`。
 * 取的是「已加载数据」而不是精确的 Paged 类型：这两个加载器今天只读 `list`。
 */
function paged<T>(list: T[]): Result<Paged<T>> {
  return { ok: true, value: { list, total: list.length } }
}

afterEach(() => {
  ;(globalThis as unknown as { window: unknown }).window = realWindow
  useLibraryStore.getState().reset()
  // 搜索列表**不挂在** useLibraryStore 上（它有自己的实例，只有 logout 那条路
  // 会经 resetAllPagedLists 一起清），所以这里单独清，免得上一条用例的结果
  // 漏进下一条。
  searchPaged.resetAll()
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
    expect(s.tracksError).toBeNull()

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

  it('R14：reset() 之后被【拒绝】的旧请求不得写进新会话的 error 与 loading', async () => {
    const aPage2 = deferred<Result<Paged<Track>>>()
    const bPage1 = deferred<Result<Paged<Track>>>()
    let server = 'A'
    installTracks(async (pageNo) => {
      if (server === 'A' && pageNo === 2) return aPage2.promise
      if (server === 'B' && pageNo === 1) return bPage1.promise
      return page(server, pageNo)
    })

    // --- 服务器 A：第 1 页已渲染，第 2 页在飞 ---
    await useLibraryStore.getState().loadTracks(1)
    const inFlightA = useLibraryStore.getState().loadTracks(2)

    // --- 登出（reset）→ 登入 B，B 的第 1 页也在飞 ---
    server = 'B'
    useLibraryStore.getState().reset()
    const inFlightB = useLibraryStore.getState().loadTracks(1)

    // --- A 的第 2 页**被拒绝**（invoke 通道没了），不是返回业务错误 ---
    aPage2.reject(new Error('A 服务器的 ipc 通道挂了'))
    await inFlightA

    // 少了 catch 路径的代次比对，这里会把上个服务器的错误糊到新会话上：
    // error 变成「A 服务器的 ipc 通道挂了」，同时 tracksLoading 被清成 false。
    // 后者更隐蔽：它是新会话那次请求的 loading，清掉等于把在途守卫解除、
    // 把「加载更多」重新放出来，用户会在 B 还没加载完时看到 A 的错误。
    expect(useLibraryStore.getState().tracksError).toBeNull()
    expect(useLibraryStore.getState().tracksLoading).toBe(true)

    bPage1.resolve(page('B', 1))
    await inFlightB
    const s = useLibraryStore.getState()
    expect(s.tracksError).toBeNull()
    expect(s.tracksLoading).toBe(false)
    expect(s.tracks[0]?.title).toBe('B 曲目 0001')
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
    expect(failed.tracksError).toBe('ipc 通道挂了')
    expect(failed.tracks).toHaveLength(0)

    // 修复前 loading 停在 true：在途守卫会把之后每一次加载都挡回去，
    // 屏幕上既没有错误也没有「加载更多」，用户只能重启。
    mode = 'ok'
    await useLibraryStore.getState().loadTracks(1)
    const recovered = useLibraryStore.getState()
    expect(recovered.tracksError).toBeNull()
    expect(recovered.tracksLoading).toBe(false)
    expect(recovered.tracks).toHaveLength(PAGE_SIZE)
    expect(recovered.lastPage).toBe(1)
  })

  it('R11：非 Error 的拒绝也要变成可见的错误文案', async () => {
    installTracks(async () => { throw '通道没了' })
    await useLibraryStore.getState().loadTracks(1)
    expect(useLibraryStore.getState().tracksLoading).toBe(false)
    expect(useLibraryStore.getState().tracksError).toBe('通道没了')
  })

  it('R1/R2：失败响应本身不改页码，重试仍打同一页', async () => {
    const pages: number[] = []
    let fail = true
    installTracks(async (pageNo) => {
      pages.push(pageNo)
      if (fail && pageNo === 2) return failure('mock 第 2 页瞬断')
      return page('A', pageNo)
    })

    await useLibraryStore.getState().loadTracks(1)
    await useLibraryStore.getState().loadTracks(2)
    expect(useLibraryStore.getState().tracksError).toBe('mock 第 2 页瞬断')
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

    // albums / artists 同样各是各的实例（`not.toBe` 只对【跨 reset】有意义的那两条
    // 在断言里；同一个状态对象上的两个数组本来就互不相等，那种断言永远不会红）。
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
    expect(s.tracksError).toBeNull()
    expect(s.tracksLoading).toBe(false)
  })
})

/**
 * 相册 / 艺术家加载器。
 *
 * 今天全仓没有调用点（侧边栏是 Task 11 才有的），但代次与 try/catch 必须和
 * tracks 一起补上：这两个加载器同样跑在「登出 → reset() → 登入下一个服务器」的路上，
 * 少了代次比对，上一个服务器的响应落地时会照样覆盖新会话。
 */
describe('libraryStore.loadAlbums / loadArtists', () => {
  it('R15：reset() 之后，上一个服务器的相册/艺术家响应必须被丢弃', async () => {
    const aAlbums = deferred<Result<Paged<Album>>>()
    const aArtists = deferred<Result<Paged<Artist>>>()
    let server = 'A'
    installLibrary({
      albums: () => (server === 'A' ? aAlbums.promise : Promise.resolve(paged([album('B', 1)]))),
      artists: () => (server === 'A' ? aArtists.promise : Promise.resolve(paged([artist('B', 1)]))),
    })

    // --- 服务器 A：两个请求都还在飞 ---
    const inFlightAlbums = useLibraryStore.getState().loadAlbums()
    const inFlightArtists = useLibraryStore.getState().loadArtists()

    // --- 登出（reset）→ 登入 B ---
    server = 'B'
    useLibraryStore.getState().reset()

    aAlbums.resolve(paged([album('A', 1)]))
    aArtists.resolve(paged([artist('A', 1)]))
    await Promise.all([inFlightAlbums, inFlightArtists])

    const s = useLibraryStore.getState()
    expect(s.albums).toEqual([])
    expect(s.artists).toEqual([])
  })

  it('R15：reset() 之后到达的失败响应不得把上个服务器的错误写进新会话', async () => {
    const aAlbums = deferred<Result<Paged<Album>>>()
    installLibrary({ albums: () => aAlbums.promise })

    const inFlight = useLibraryStore.getState().loadAlbums()
    useLibraryStore.getState().reset()
    aAlbums.resolve({ ok: false, error: { kind: 'server', code: 100002, status: null, message: 'A 服务器炸了' } })
    await inFlight

    expect(useLibraryStore.getState().albumsError).toBeNull()
  })

  it('R15：invoke 被拒时留下可见的错误，而不是一声不响地空着', async () => {
    installLibrary({
      albums: () => Promise.reject(new Error('相册通道挂了')),
      artists: () => { throw '艺术家通道没了' },
    })

    await useLibraryStore.getState().loadAlbums()
    expect(useLibraryStore.getState().albumsError).toBe('相册通道挂了')

    useLibraryStore.getState().reset()
    await useLibraryStore.getState().loadArtists()
    expect(useLibraryStore.getState().artistsError).toBe('艺术家通道没了')
  })
})

/** 让已经排上队的微任务（补发请求那种「不 await 的调用」）跑完 */
async function settle(ticks = 30): Promise<void> {
  for (let i = 0; i < ticks; i++) await new Promise((r) => setTimeout(r, 0))
}

/**
 * 错误槽位按资源分开（R1）与 loading 标志（R2）。
 *
 * 共用一个 `error` 的三种后果，这里钉住最致命的那条：
 * **只要 `/track/list` 坏掉，专辑与艺术家两页就永远进不去**——
 * 两个视图读的是同一个槽位，而只有 `loadTracks` 会清它。
 */
describe('libraryStore 的错误分槽（R1）与 loading（R2）', () => {
  it('R1：三个加载器各写各的槽位，同时失败互不覆盖', async () => {
    installLibrary({
      tracks: async () => failure('曲目炸了'),
      albums: async () => ({ ok: false, error: { kind: 'server', code: 100002, status: null, message: '专辑炸了' } }),
      artists: async () => { throw new Error('艺术家通道挂了') },
    })

    await useLibraryStore.getState().loadTracks(1)
    await useLibraryStore.getState().loadAlbums()
    await useLibraryStore.getState().loadArtists()

    const s = useLibraryStore.getState()
    expect(s.tracksError).toBe('曲目炸了')
    expect(s.albumsError).toBe('专辑炸了')
    expect(s.artistsError).toBe('艺术家通道挂了')
  })

  it('R1：曲目坏掉时专辑照样加载成功（分槽前这一页永远显示曲目的错误）', async () => {
    installLibrary({
      tracks: async () => failure('曲目炸了'),
      albums: async () => paged([album('A', 1), album('A', 2)]),
    })

    await useLibraryStore.getState().loadTracks(1)
    expect(useLibraryStore.getState().tracksError).toBe('曲目炸了')

    // NAS 恢复后用户点「专辑」：请求成功，页面上就不能再有错误。
    await useLibraryStore.getState().loadAlbums()
    const s = useLibraryStore.getState()
    expect(s.albums).toHaveLength(2)
    expect(s.albumsError).toBeNull()
    // 曲目自己那一格不受影响：切回曲目页时那个错误还在（它没被重试过）。
    expect(s.tracksError).toBe('曲目炸了')
  })

  it('R1：专辑重试成功只清自己那一格，曲目的错误原样保留', async () => {
    let albumOk = false
    installLibrary({
      tracks: async () => failure('曲目炸了'),
      albums: async () => (albumOk
        ? paged([album('A', 1)])
        : { ok: false, error: { kind: 'server', code: 100002, status: null, message: '专辑炸了' } }),
    })

    await useLibraryStore.getState().loadTracks(1)
    await useLibraryStore.getState().loadAlbums()
    expect(useLibraryStore.getState().albumsError).toBe('专辑炸了')

    // 视图上的「重试」就是再调一次 loadAlbums
    albumOk = true
    await useLibraryStore.getState().loadAlbums()

    const s = useLibraryStore.getState()
    expect(s.albumsError).toBeNull()
    expect(s.albums).toHaveLength(1)
    // 分槽前这里是 null：专辑的重试顺手把曲目的错误擦掉了，
    // 而曲目页的「重试」又会把专辑的错误擦掉——两边互相清对方的错误。
    expect(s.tracksError).toBe('曲目炸了')
  })

  it('R2：albumsLoading / artistsLoading 出发时置位、落地后复位（成功与失败两条路）', async () => {
    const albums = deferred<Result<Paged<Album>>>()
    installLibrary({
      albums: () => albums.promise,
      artists: async () => { throw new Error('艺术家通道挂了') },
    })

    const inFlight = useLibraryStore.getState().loadAlbums()
    expect(useLibraryStore.getState().albumsLoading).toBe(true)

    albums.resolve({ ok: false, error: { kind: 'server', code: 100002, status: null, message: '专辑炸了' } })
    await inFlight
    // 失败也要复位：停在 true 的话视图会永远显示「加载中…」，
    // 而不是「加载失败 + 重试」。
    expect(useLibraryStore.getState().albumsLoading).toBe(false)

    await useLibraryStore.getState().loadArtists()
    expect(useLibraryStore.getState().artistsLoading).toBe(false)
    expect(useLibraryStore.getState().artistsError).toBe('艺术家通道挂了')

    useLibraryStore.getState().reset()
    expect(useLibraryStore.getState().albumsLoading).toBe(false)
    expect(useLibraryStore.getState().artistsLoading).toBe(false)
  })
})

/**
 * R6：切回「全部曲目」必须回到第 1 页。
 *
 * `TracksView` 重挂载时发的是 `loadTracks(1)`，而它会被在途守卫丢掉
 * （用户刚点过「加载更多」，第 2 页还在飞）——列表就停在第 N 页。
 */
describe('libraryStore 的待补发「重新开始」（R6）', () => {
  it('R6：被在途守卫丢掉的 loadTracks(1) 会在在飞的那次落地后补发，列表回到第 1 页', async () => {
    const page2 = deferred<Result<Paged<Track>>>()
    const seen: number[] = []
    installTracks(async (pageNo) => {
      seen.push(pageNo)
      return pageNo === 2 ? page2.promise : page('A', pageNo)
    })

    await useLibraryStore.getState().loadTracks(1)
    const inFlight = useLibraryStore.getState().loadTracks(2) // 「加载更多」，在飞
    // 用户立刻切到「专辑」再切回来：重挂载 → loadTracks(1)
    await useLibraryStore.getState().loadTracks(1)

    // 守卫仍然拦得住：没有为此多发一个请求（R3 的不变量不能破）
    expect(seen).toEqual([1, 2])
    expect(useLibraryStore.getState().tracksLoading).toBe(true)

    page2.resolve(page('A', 2))
    await inFlight
    // 补发的那次现在才发出去（此刻 loading 已复位，不会再被守卫挡下）
    await settle()

    expect(seen).toEqual([1, 2, 1])
    const s = useLibraryStore.getState()
    expect(s.lastPage).toBe(1)
    expect(s.tracks).toHaveLength(PAGE_SIZE)
    expect(s.tracks[0]?.title).toBe('A 曲目 0001')
    expect(s.tracks.at(-1)?.title).toBe('A 曲目 0100')
    expect(s.tracksLoading).toBe(false)
  })

  it('R6：reset() 作废待补发的「重新开始」，旧响应落地也不补发', async () => {
    const page2 = deferred<Result<Paged<Track>>>()
    const seen: number[] = []
    installTracks(async (pageNo) => {
      seen.push(pageNo)
      return pageNo === 2 ? page2.promise : page('A', pageNo)
    })

    await useLibraryStore.getState().loadTracks(1)
    const inFlight = useLibraryStore.getState().loadTracks(2)
    await useLibraryStore.getState().loadTracks(1) // 记下待补发

    useLibraryStore.getState().reset() // 登出
    page2.resolve(page('A', 2))
    await inFlight
    await settle()

    // 补发的是上一个会话的意图，必须被 reset() 一并作废
    expect(seen).toEqual([1, 2])

    await useLibraryStore.getState().loadTracks(1)
    expect(seen).toEqual([1, 2, 1])
    expect(useLibraryStore.getState().lastPage).toBe(1)
  })
})

/**
 * 搜索的提交语义（B6）。
 *
 * 「换关键词 → 回到顶部」上一轮已经修过了，靠的是 ContentArea 的 listKey
 * （`search:${query}`）。但它只在**查询串变化**时改变，于是「滚到下面 → 再搜
 * 同一个词」仍会命中同一个缺陷：新结果顶着上一次的 scrollTop 渲染。
 * 修法是让「每一次提交」都算一次重新开始——所以这里钉住的是那个计数器。
 *
 * 为什么这条不在 e2e 里验：列表被 reset() 清空时浏览器会把 scrollTop 钳回 0，
 * 两个版本（有/无计数器）的**最终** scrollTop 因此都是 0，断言没有判别力。
 * 有判别力的只有「listKey 换没换」这件事本身，它发生在这里。
 */
describe('libraryStore.searchTracks（B6：重复提交同一个词也算一次重新开始）', () => {
  it('B6：每一次提交都让 submission 自增（重复提交同一个词也换 listKey）', async () => {
    installLibrary({ search: async (_q, pageNo) => page('S', pageNo) })

    const before = useSearchQuery.getState().submission
    await searchTracks('love')
    const first = useSearchQuery.getState()
    expect(first.query).toBe('love')
    expect(first.submission).toBe(before + 1)

    // 同一个词再搜一次：查询串没变，submission 必须还要变——不变的话
    // ContentArea 的 listKey 就不变，滚动位置会留在上一次的地方。
    await searchTracks('love')
    const again = useSearchQuery.getState()
    expect(again.query).toBe('love')
    expect(again.submission).toBe(first.submission + 1)
  })

  it('B6：重复提交是真的重新取第 1 页（不是把旧结果留在原地）', async () => {
    const seen: number[] = []
    installLibrary({
      search: async (_q, pageNo) => {
        seen.push(pageNo)
        return page('S', pageNo)
      },
    })

    await searchTracks('love')
    expect(seen).toEqual([1])

    await searchTracks('love')
    // 又打了一次第 1 页：覆盖语义（reset + load(1)），不是追加
    expect(seen).toEqual([1, 1])
    const s = useSearchStore.getState()
    expect(s.items).toHaveLength(PAGE_SIZE)
    expect(s.lastPage).toBe(1)
    expect(s.items[0]?.title).toBe('S 曲目 0001')
  })
})
