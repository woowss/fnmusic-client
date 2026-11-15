import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { AppState } from '../src/main/app'
import type { LoginInput } from '../src/shared/types'
import { IPC } from '../src/shared/ipc'

// 必须在导入被测模块之前 mock（vitest 会把 vi.mock 提到 import 之上）。
// electron 只被用到 ipcMain.handle / ipcMain.on，把注册下来的回调原样收进
// Map 就能在主进程之外把「通道 ↔ 方法」的映射逐条走一遍。
const mocked = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  /** ipcMain.on 注册的下行监听器（system:nowPlaying 这类只上报不回值的通道） */
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      mocked.handlers.set(channel, fn)
    },
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      mocked.listeners.set(channel, fn)
    },
  },
}))

import { registerIpc } from '../src/main/ipc'
import type { NowPlayingInfo } from '../src/main/ipc'

/** 被测的 handle 通道。 */
const HANDLED_CHANNELS = [
  IPC.authStatus,
  IPC.authLogin,
  IPC.authAutoLogin,
  IPC.authLogout,
  IPC.libraryTracks,
  IPC.libraryAlbums,
  IPC.libraryArtists,
  IPC.libraryPlaylists,
  IPC.libraryPlaylistDetail,
  IPC.libraryPlaylistTracks,
  IPC.libraryFavorites,
  IPC.librarySetFavorite,
  IPC.libraryHistory,
  IPC.librarySearch,
  IPC.librarySearchAlbums,
  IPC.librarySearchArtists,
  IPC.libraryCover,
  IPC.libraryAlbumTracks,
  IPC.libraryArtistTracks,
  IPC.playerStream,
  IPC.playerLyric,
]

const LOGIN_INPUT: LoginInput = {
  origin: 'https://nas.local:5666',
  accessCode: 'ac',
  username: 'u',
  password: 'p',
  rememberPassword: false,
}

/** 假的 AppState：每个方法各记一份调用实参，并返回一个可辨认的哨兵值。 */
function stubApp() {
  const names = [
    'status', 'login', 'autoLogin', 'logout', 'currentOrigin', 'close',
    'listTracks', 'listAlbums', 'listArtists', 'listFavorites', 'setFavorite', 'listHistory', 'searchTracks', 'searchAlbums', 'searchArtists',
    'listPlaylists', 'playlistDetail', 'listPlaylistTracks',
    'coverUrl', 'streamUrl', 'listAlbumTracks', 'listArtistTracks', 'lyric',
  ]
  const calls: Record<string, unknown[][]> = {}
  const results: Record<string, string> = {}
  const app: Record<string, unknown> = {}
  for (const name of names) {
    calls[name] = []
    results[name] = `${name}-result`
    app[name] = (...args: unknown[]) => {
      calls[name].push(args)
      return results[name]
    }
  }
  return { app: app as unknown as AppState, calls, results }
}

/**
 * 用例表：通道 → 该由哪个方法接、参数怎么透传、返回值怎么回。
 * `passesResult` 为 false 的是 authStatus / authLogout —— 按计划契约它们
 * 返回 AuthStatus / void，不包 Result（见报告「顾虑」一节）。
 */
const CASES: Array<{ channel: string; method: string; args: unknown[]; passesResult: boolean }> = [
  { channel: IPC.authStatus, method: 'status', args: [], passesResult: true },
  { channel: IPC.authLogin, method: 'login', args: [LOGIN_INPUT], passesResult: true },
  { channel: IPC.authAutoLogin, method: 'autoLogin', args: [], passesResult: true },
  { channel: IPC.authLogout, method: 'logout', args: [], passesResult: false },
  { channel: IPC.libraryTracks, method: 'listTracks', args: [2, 25], passesResult: true },
  { channel: IPC.libraryAlbums, method: 'listAlbums', args: [3, 15], passesResult: true },
  { channel: IPC.libraryArtists, method: 'listArtists', args: [4, 5], passesResult: true },
  { channel: IPC.libraryPlaylists, method: 'listPlaylists', args: [2, 25], passesResult: true },
  { channel: IPC.libraryPlaylistDetail, method: 'playlistDetail', args: ['playlist_1'], passesResult: true },
  { channel: IPC.libraryPlaylistTracks, method: 'listPlaylistTracks', args: ['playlist_1', 2, 25], passesResult: true },
  { channel: IPC.libraryFavorites, method: 'listFavorites', args: [1, 20], passesResult: true },
  { channel: IPC.librarySetFavorite, method: 'setFavorite', args: ['raw:guid', true], passesResult: true },
  { channel: IPC.libraryHistory, method: 'listHistory', args: [2, 30], passesResult: true },
  { channel: IPC.librarySearch, method: 'searchTracks', args: ['love', 1, 40], passesResult: true },
  { channel: IPC.librarySearchAlbums, method: 'searchAlbums', args: ['love', 2, 40], passesResult: true },
  { channel: IPC.librarySearchArtists, method: 'searchArtists', args: ['love', 3, 40], passesResult: true },
  { channel: IPC.libraryCover, method: 'coverUrl', args: ['track_abc'], passesResult: true },
  { channel: IPC.libraryAlbumTracks, method: 'listAlbumTracks', args: ['album_1', 2, 25], passesResult: true },
  { channel: IPC.libraryArtistTracks, method: 'listArtistTracks', args: ['artist_1', 3, 15], passesResult: true },
  { channel: IPC.playerStream, method: 'streamUrl', args: ['t1'], passesResult: true },
  { channel: IPC.playerLyric, method: 'lyric', args: ['t1'], passesResult: true },
]

/** 渲染进程上报的一份「正在播放」信息（全是假数据） */
const NOW_PLAYING: NowPlayingInfo = {
  title: '测试曲目 0001',
  artist: '歌手丙',
  album: '测试专辑 1',
  playing: true,
}

describe('registerIpc', () => {
  beforeEach(() => {
    mocked.handlers.clear()
    mocked.listeners.clear()
  })

  it('注册的通道集合恰好是 HANDLED_CHANNELS 里这些', () => {
    registerIpc(stubApp().app)
    expect([...mocked.handlers.keys()].sort()).toEqual([...HANDLED_CHANNELS].sort())
  })

  // 这条是映射正确性的主网：把任意两条通道的 handler 对调、接到别的方法上，
  // 对应的那一行立刻红。表里同时把「参数原样透传」与「返回值原样回传」钉住。
  it.each(CASES)('$channel → app.$method', ({ channel, method, args, passesResult }) => {
    const { app, calls, results } = stubApp()
    registerIpc(app)

    const handler = mocked.handlers.get(channel)
    expect(handler).toBeDefined()
    const out = handler?.({}, ...args)

    expect(calls[method]).toEqual([args])
    expect(out).toBe(passesResult ? results[method] : undefined)
  })

  it('每个 handler 都只在被调用时才碰 AppState（注册本身不触发任何业务调用）', () => {
    const { app, calls } = stubApp()
    registerIpc(app)
    for (const name of Object.keys(calls)) expect(calls[name]).toHaveLength(0)
  })

  // ---- system:nowPlaying（单向下行） ----
  // 这条通道没有 handle，只有 on：渲染进程 send 出来之后没人接的话，
  // preload 里的 setNowPlaying 就是一个静默空操作——托盘提示永远不更新，
  // 而任何一侧都不会报错。
  it('system:nowPlaying 是 on（只上报不回值），且只订阅这一条', () => {
    registerIpc(stubApp().app)
    expect([...mocked.listeners.keys()]).toEqual([IPC.systemNowPlaying])
    // 不能顺手把它注册成 handle：那会让 preload 的 send 落进一个没人 await 的 Promise
    expect(mocked.handlers.has(IPC.systemNowPlaying)).toBe(false)
  })

  it('收到 nowPlaying 时把 info 原样交给 hooks.onNowPlaying', () => {
    const received: NowPlayingInfo[] = []
    registerIpc(stubApp().app, { onNowPlaying: (info) => received.push(info) })

    mocked.listeners.get(IPC.systemNowPlaying)?.({}, NOW_PLAYING)

    expect(received).toEqual([NOW_PLAYING])
  })

  it('没接 hook 时收到 nowPlaying 也不抛（可选回调，主进程可以只关心播放）', () => {
    const { app } = stubApp()
    registerIpc(app)
    expect(() => mocked.listeners.get(IPC.systemNowPlaying)?.({}, NOW_PLAYING)).not.toThrow()
  })

  // R2：这条路没有 Result 可兜，形状校验必须在监听器**入口**做。
  // 这里的 hook 故意写成 index.ts 里那个真的（取 info.title / info.artist）：
  // 少了校验，null 会在 EventEmitter 的监听器里抛出 → 主进程未捕获异常。
  it('R2：畸形的 nowPlaying 载荷在这里就断掉——hook 不被调用，监听器也不抛', () => {
    const rendered: string[] = []
    registerIpc(stubApp().app, { onNowPlaying: (info) => { rendered.push(`${info.title} — ${info.artist}`) } })
    const listener = mocked.listeners.get(IPC.systemNowPlaying)

    const malformed: unknown[] = [
      null,
      undefined,
      '不是对象',
      42,
      [],
      {},
      { title: '只有标题' },
      { title: 'a', artist: 'b', album: 'c' },                       // 少 playing
      { title: 'a', artist: 'b', album: 'c', playing: 'true' },      // playing 不是布尔
      { title: 1, artist: 'b', album: 'c', playing: false },         // title 不是字符串
    ]
    for (const raw of malformed) {
      expect(() => listener?.({}, raw), `载荷 ${JSON.stringify(raw)}`).not.toThrow()
    }
    expect(rendered).toEqual([])

    // 判别力：同一个监听器收到形状正确的载荷必须照常走到 hook（校验不是一味丢弃）
    listener?.({}, NOW_PLAYING)
    expect(rendered).toEqual(['测试曲目 0001 — 歌手丙'])
  })

  it('注册本身不推送任何 nowPlaying（不接 hook 时也不会凭空造一条）', () => {
    const received: NowPlayingInfo[] = []
    registerIpc(stubApp().app, { onNowPlaying: (info) => received.push(info) })
    expect(received).toHaveLength(0)
  })

  it('通道名字面量没被改（主进程与 preload 共用同一份常量，改坏了是静默 pending）', () => {
    expect(IPC).toEqual({
      authStatus: 'auth:status',
      authLogin: 'auth:login',
      authAutoLogin: 'auth:auto-login',
      authLogout: 'auth:logout',
      libraryTracks: 'library:tracks',
      libraryAlbums: 'library:albums',
      libraryArtists: 'library:artists',
      libraryFavorites: 'library:favorites',
      librarySetFavorite: 'library:set-favorite',
      libraryHistory: 'library:history',
      libraryPlaylistDetail: 'library:playlist-detail',
      libraryPlaylistTracks: 'library:playlist-tracks',
      libraryPlaylists: 'library:playlists',
      librarySearch: 'library:search',
      librarySearchAlbums: 'library:search-albums',
      librarySearchArtists: 'library:search-artists',
      libraryCover: 'library:cover',
      libraryAlbumTracks: 'library:album-tracks',
      libraryArtistTracks: 'library:artist-tracks',
      playerStream: 'player:stream',
      playerLyric: 'player:lyric',
      playerCommand: 'player:command',
      systemNowPlaying: 'system:nowPlaying',
    })
  })
})
