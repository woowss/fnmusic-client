import { create } from 'zustand'
import type { Album, Artist, SearchKind, Track } from '@shared/types'
import { createPagedList } from './pagedList'

/**
 * 每页条数。
 * 导出而不是写死在视图里：真实曲库有 1066 首，翻页步长必须与
 * 「加载更多」算下一页页码的口径一致，两处各写一个 100 迟早会错位。
 */
export const PAGE_SIZE = 100

interface LibraryState {
  tracks: Track[]
  tracksTotal: number
  tracksLoading: boolean
  /**
   * 已成功加载到的页码，下一页 = lastPage + 1。语义由 pagedList 工厂保证：
   * 只由成功响应推进，不从 tracks.length 推算（短页会重算并重复追加）。
   */
  lastPage: number
  albums: Album[]
  albumsLoading: boolean
  artists: Artist[]
  artistsLoading: boolean
  /**
   * 每个资源**各有一个**错误槽位，而不是共用一个 `error`。
   * 共用一个槽位时会出三种错，第三种最致命：只要 /track/list 坏掉，
   * 专辑与艺术家两页就**永远进不去**；反过来，任何一次后来的曲目失败
   * 都会把已经渲染好的专辑网格替换成错误页。槽位分开之后，
   * 「谁失败谁置位、谁重试谁清空」是各自两条不相交的路径。
   */
  tracksError: string | null
  albumsError: string | null
  artistsError: string | null
  loadTracks(page?: number): Promise<void>
  loadAlbums(): Promise<void>
  loadArtists(): Promise<void>
  reset(): void
}

/**
 * tracks 迁到分页工厂：页码只由请求层记、代次作废在途响应、在途守卫 +
 * 补发「重新开始」、独立错误槽位——这四条语义全部收进 pagedList.ts，
 * 这里只把工厂的通用字段镜像回 tracks/tracksTotal/… 的历史命名。
 */
const tracksPaged = createPagedList<Track>({
  fetch: (page, size) => window.fnmusic.library.tracks(page, size),
  pageSize: PAGE_SIZE,
})

// ——— 收藏 / 历史 / 搜索：同样建在工厂上，各自一份独立状态 ———
export const favoritesPaged = createPagedList<Track>({
  fetch: (page, size) => window.fnmusic.library.favorites(page, size),
  pageSize: PAGE_SIZE,
})

export const historyPaged = createPagedList<Track>({
  fetch: (page, size) => window.fnmusic.library.history(page, size),
  pageSize: PAGE_SIZE,
})

/**
 * 搜索关键词。search 的 fetch 闭包在【调用时】读取它，所以新搜索天然覆盖旧查询。
 * 放在模块级而不是状态里：它是请求层的事实，不必让视图订阅它。
 */
let searchQuery = ''

/**
 * 当前关键词的**可订阅**副本，外加一个「第几次提交」的计数器。
 *
 * `searchQuery` 那一份是给请求闭包读的（渲染进程不该为了发请求去订阅状态）；
 * 这一份是给界面读的：换关键词 = 换了一个列表，ContentArea 必须据此把滚动位置
 * 归零。少了它，用户在第 2 页的位置上搜一个新词，新结果会顶着一万像素的
 * scrollTop 渲染——屏幕上直接是结果中段，而且哨兵当场在视口里，
 * 会立刻再多取一页。
 *
 * `submission` 是「再搜一次同一个词」的判据：只认查询串的话，第二次搜 `love`
 * 时 query 没变、listKey 也没变，滚动位置就留在了上一次的位置上——同一首词
 * 搜第二次，看到的还是结果中段。计数器让**每一次提交**都算一次重新开始。
 */
const searchQueryState = create<{ query: string; submission: number; kind: SearchKind }>(() => ({
  query: '',
  submission: 0,
  kind: 'tracks',
}))
export const useSearchQuery = searchQueryState

export const searchPaged = createPagedList<Track>({
  fetch: (page, size) => window.fnmusic.library.search(searchQuery, page, size),
  pageSize: PAGE_SIZE,
})

export const searchAlbumsPaged = createPagedList<Album>({
  fetch: (page, size) => window.fnmusic.library.searchAlbums(searchQuery, page, size),
  pageSize: PAGE_SIZE,
})

export const searchArtistsPaged = createPagedList<Artist>({
  fetch: (page, size) => window.fnmusic.library.searchArtists(searchQuery, page, size),
  pageSize: PAGE_SIZE,
})

export const useTracksStore = tracksPaged.useStore
export const useFavoritesStore = favoritesPaged.useStore
export const useHistoryStore = historyPaged.useStore
export const useSearchStore = searchPaged.useStore
export const useSearchAlbumsStore = searchAlbumsPaged.useStore
export const useSearchArtistsStore = searchArtistsPaged.useStore

/**
 * 发起一次新搜索：记录关键词、作废在途的旧查询结果、回到第 1 页。
 * Task B 的搜索框在回车 / 停止输入后调用它。
 */
export function searchTracks(query: string): Promise<void> {
  return searchLibrary(query, 'tracks')
}

function searchStoreFor(kind: SearchKind) {
  if (kind === 'albums') return searchAlbumsPaged.useStore
  if (kind === 'artists') return searchArtistsPaged.useStore
  return searchPaged.useStore
}

/** 搜索不同实体时共享关键词，但各类别保留自己的分页与错误状态。 */
export function searchLibrary(query: string, kind: SearchKind): Promise<void> {
  searchQuery = query
  // submission 每次提交都自增（含重复提交同一个词）：ContentArea 据此归零滚动位置。
  searchQueryState.setState((s) => ({ query, submission: s.submission + 1, kind }))
  // 新查询是一次「重新开始」：作废三类结果仍在飞的旧响应，再取所选类别第一页。
  useSearchStore.getState().reset()
  useSearchAlbumsStore.getState().reset()
  useSearchArtistsStore.getState().reset()
  return searchStoreFor(kind).getState().load(1)
}

/** 切换类别后取其第一页；再次选择已加载类别时沿用现有结果。 */
export function setSearchKind(kind: SearchKind): Promise<void> {
  const state = useSearchQuery.getState()
  if (state.kind === kind) return Promise.resolve()
  useSearchQuery.setState({ ...state, kind })
  if (state.query.trim() === '') return Promise.resolve()
  const store = searchStoreFor(kind)
  if (store.getState().lastPage > 0 || store.getState().loading) return Promise.resolve()
  return store.getState().load(1)
}

/**
 * 相册 / 艺术家与曲目共用一个**它们自己的**模块级代次（曲目的代次已移进工厂）。
 * 少了代次比对，上一个服务器的响应落地时照样会覆盖新会话的 albums/artists。
 */
let generation = 0

/** 相册 / 艺术家这一半的初始状态（每次 reset 都造新数组，避免共享实例）。 */
function freshAlbumsArtists() {
  return {
    albums: [] as Album[],
    albumsLoading: false,
    artists: [] as Artist[],
    artistsLoading: false,
    albumsError: null as string | null,
    artistsError: null as string | null,
  }
}

export const useLibraryStore = create<LibraryState>((set) => {
  // 把工厂里 tracks 的状态镜像进本 store：TracksView 与 18 个既有测试仍读
  // useLibraryStore 上的 tracks/tracksTotal/tracksLoading/lastPage/tracksError。
  // 工厂 store 一变就同步（zustand 的 setState 是同步的），React 订阅方照常收到更新。
  tracksPaged.useStore.subscribe((s) => {
    useLibraryStore.setState({
      tracks: s.items,
      tracksTotal: s.total,
      tracksLoading: s.loading,
      lastPage: s.lastPage,
      tracksError: s.error,
    })
  })

  const t = tracksPaged.useStore.getState()
  return {
    tracks: t.items,
    tracksTotal: t.total,
    tracksLoading: t.loading,
    lastPage: t.lastPage,
    tracksError: t.error,
    ...freshAlbumsArtists(),

    loadTracks(page?: number) {
      return tracksPaged.useStore.getState().load(page)
    },

    /**
     * 相册与艺术家加载。与 tracks 一样：请求出发时就清掉自己那一格错误、置位自己的
     * loading，落地前比对自己的代次。少了这一步，「重试」会先被自己的旧错误挡住，
     * 空曲库也分不出「还没加载」和「加载完了但是空的」。
     */
    async loadAlbums() {
      const gen = generation
      set({ albumsLoading: true, albumsError: null })
      try {
        const r = await window.fnmusic.library.albums(1, 200)
        if (gen !== generation) return
        if (r.ok) set({ albums: r.value.list, albumsLoading: false })
        else set({ albumsError: r.error.message, albumsLoading: false })
      } catch (err) {
        if (gen !== generation) return
        set({
          albumsError: err instanceof Error ? err.message : String(err),
          albumsLoading: false,
        })
      }
    },

    async loadArtists() {
      const gen = generation
      set({ artistsLoading: true, artistsError: null })
      try {
        const r = await window.fnmusic.library.artists(1, 200)
        if (gen !== generation) return
        if (r.ok) set({ artists: r.value.list, artistsLoading: false })
        else set({ artistsError: r.error.message, artistsLoading: false })
      } catch (err) {
        if (gen !== generation) return
        set({
          artistsError: err instanceof Error ? err.message : String(err),
          artistsLoading: false,
        })
      }
    },

    /**
     * 清空到「刚启动」的状态：tracks 走工厂（代次 + 待补发一并作废），
     * 相册 / 艺术家走本 store（它们的代次也自增）。
     */
    reset() {
      generation += 1
      tracksPaged.resetAll()
      set(freshAlbumsArtists())
    },
  }
})
