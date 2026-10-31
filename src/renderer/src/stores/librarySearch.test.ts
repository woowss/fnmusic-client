import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Album, Artist, Track } from '@shared/types'
import {
  searchLibrary,
  searchAlbumsPaged,
  searchArtistsPaged,
  searchPaged,
  setSearchKind,
  useSearchAlbumsStore,
  useSearchArtistsStore,
  useSearchQuery,
  useSearchStore,
} from './libraryStore'

const track: Track = {
  guid: 'track-1', title: '曲目', coverId: null, year: null, discNo: null, trackNo: null,
  isrc: null, duration: 1000, isCue: false, createdAt: 1, updatedAt: 1,
  album: null, artists: [], genres: [],
  audioSpec: { bitDepth: 0, sampleRate: 0, channel: 0, bitrate: 0, codec: '', container: '', duration: 1000, format: '', path: '', size: 0 },
  isFavorite: false,
}
const album: Album = {
  guid: 'album-1', name: '专辑', coverId: null, releaseDate: null, barcode: null,
  createdAt: 1, updatedAt: 1, artists: [], trackCount: 4,
}
const artist: Artist = {
  guid: 'artist-1', name: '艺术家', coverId: null, createdAt: 1, updatedAt: 1,
  trackCount: 3, albumCount: 1,
}

const bridge = vi.hoisted(() => ({
  search: vi.fn(),
  searchAlbums: vi.fn(),
  searchArtists: vi.fn(),
}))

afterEach(() => {
  searchPaged.useStore.getState().reset()
  searchAlbumsPaged.useStore.getState().reset()
  searchArtistsPaged.useStore.getState().reset()
  useSearchQuery.setState({ query: '', submission: 0, kind: 'tracks' })
  bridge.search.mockReset()
  bridge.searchAlbums.mockReset()
  bridge.searchArtists.mockReset()
  vi.unstubAllGlobals()
})

describe('歌曲、专辑和艺术家搜索分页', () => {
  it('按选择类别发第一页请求，并可继续取后续页', async () => {
    bridge.searchAlbums.mockResolvedValue({ ok: true, value: { list: [album], total: 2 } })
    bridge.searchArtists.mockResolvedValue({ ok: true, value: { list: [artist], total: 1 } })
    bridge.search.mockResolvedValue({ ok: true, value: { list: [track], total: 1 } })
    vi.stubGlobal('window', { fnmusic: { library: bridge } })

    await searchLibrary('blue', 'albums')
    expect(bridge.searchAlbums).toHaveBeenCalledWith('blue', 1, 100)
    expect(useSearchAlbumsStore.getState().items).toEqual([album])
    await useSearchAlbumsStore.getState().load(2)
    expect(bridge.searchAlbums).toHaveBeenLastCalledWith('blue', 2, 100)

    await setSearchKind('artists')
    expect(bridge.searchArtists).toHaveBeenCalledWith('blue', 1, 100)
    expect(useSearchArtistsStore.getState().items).toEqual([artist])

    await setSearchKind('tracks')
    expect(bridge.search).toHaveBeenCalledWith('blue', 1, 100)
    expect(useSearchStore.getState().items).toEqual([track])
  })

  it('新关键词作废旧类别的在途响应，并重置全部类别分页', async () => {
    let resolveOld!: (value: { ok: true; value: { list: Album[]; total: number } }) => void
    bridge.searchAlbums.mockReturnValue(new Promise((resolve) => { resolveOld = resolve }))
    bridge.search.mockResolvedValue({ ok: true, value: { list: [track], total: 1 } })
    bridge.searchArtists.mockResolvedValue({ ok: true, value: { list: [], total: 0 } })
    vi.stubGlobal('window', { fnmusic: { library: bridge } })

    const oldSearch = searchLibrary('old', 'albums')
    await searchLibrary('new', 'tracks')
    resolveOld({ ok: true, value: { list: [album], total: 1 } })
    await oldSearch

    expect(useSearchQuery.getState()).toMatchObject({ query: 'new', kind: 'tracks' })
    expect(useSearchAlbumsStore.getState().items).toEqual([])
    expect(useSearchStore.getState().items).toEqual([track])
  })
})
