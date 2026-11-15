import { describe, it, expect, vi } from 'vitest'
import { IPC } from '../src/shared/ipc'
import type { LoginInput } from '../src/shared/types'
import type { FnMusicBridge } from '../src/preload/index'

// contextBridge 与 ipcRenderer 都收进 mock：import 一次 preload 模块，
// 就能拿到「交给渲染进程的到底是什么」以及「每个调用打到了哪条通道」。
// 这里不需要（也不能）跑 Electron —— preload 只用这两个 API。
const mocked = vi.hoisted(() => {
  const exposed = new Map<string, unknown>()
  const invokes: Array<{ channel: string; args: unknown[] }> = []
  const sends: Array<{ channel: string; args: unknown[] }> = []
  /** 挂在某条通道上的监听器（ipcRenderer.on 的实参，原样存下来） */
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const ipcRenderer = {
    invoke: (channel: string, ...args: unknown[]) => {
      invokes.push({ channel, args })
      return Promise.resolve({ ok: true, value: 'stub' })
    },
    send: (channel: string, ...args: unknown[]) => {
      sends.push({ channel, args })
    },
    on: (channel: string, fn: (...args: unknown[]) => void) => {
      const set = listeners.get(channel) ?? new Set()
      set.add(fn)
      listeners.set(channel, set)
    },
    off: (channel: string, fn: (...args: unknown[]) => void) => {
      listeners.get(channel)?.delete(fn)
    },
  }
  return { exposed, invokes, sends, listeners, ipcRenderer }
})

/** 模拟主进程往某条通道推一条消息 */
function emit(channel: string, ...args: unknown[]): void {
  for (const fn of mocked.listeners.get(channel) ?? []) fn({}, ...args)
}

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, api: unknown) => { mocked.exposed.set(key, api) },
  },
  ipcRenderer: mocked.ipcRenderer,
}))

// preload 模块顶层就调用 exposeInMainWorld：import 即执行
import '../src/preload/index'

const bridge = mocked.exposed.get('fnmusic') as FnMusicBridge

const LOGIN_INPUT: LoginInput = {
  origin: 'https://nas.local:5666',
  accessCode: 'ac',
  username: 'u',
  password: 'p',
  rememberPassword: false,
}

/** 递归取出对象图里的所有值（深度有限，桥面本来就只有三层） */
function valuesDeep(root: object, depth = 0): unknown[] {
  if (depth > 3) return []
  const out: unknown[] = []
  for (const v of Object.values(root)) {
    out.push(v)
    if (v !== null && typeof v === 'object') out.push(...valuesDeep(v, depth + 1))
  }
  return out
}

describe('preload 桥面', () => {
  it('只往 window 上挂 fnmusic，且只有 auth / library / player / system 四个分组', () => {
    expect([...mocked.exposed.keys()]).toEqual(['fnmusic'])
    expect(Object.keys(bridge).sort()).toEqual(['auth', 'library', 'player', 'system'])
  })

  // 安全声明 1：桥面只给「能力」，不给 ipcRenderer 本身。
  // 直接把它交出去等于把任意通道的调用权交给渲染进程，contextIsolation 白开。
  it('不把 ipcRenderer 交给渲染进程', () => {
    expect(bridge).not.toBe(mocked.ipcRenderer)
    // 光查顶层 key 不够：把它挂成某个子对象的值同样是泄漏
    expect(valuesDeep(bridge)).not.toContain(mocked.ipcRenderer)
    expect(valuesDeep(bridge)).not.toContain(mocked.ipcRenderer.invoke)
    expect(valuesDeep(bridge)).not.toContain(mocked.ipcRenderer.send)
  })

  it('桥面上每一个叶子都是我们包装出来的函数', () => {
    // 只数叶子（非对象值）：4 组共 23 个方法。
    // 数量写死是为了挡住「把某个内部对象/模块整块挂上来」这类改动。
    const leaves = valuesDeep(bridge).filter((v) => typeof v !== 'object' || v === null)
    expect(leaves).toHaveLength(23)
    for (const leaf of leaves) expect(typeof leaf).toBe('function')
  })

  const CASES: Array<{ label: string; call: () => unknown; channel: string; args: unknown[] }> = [
    { label: 'auth.status', call: () => bridge.auth.status(), channel: IPC.authStatus, args: [] },
    { label: 'auth.login', call: () => bridge.auth.login(LOGIN_INPUT), channel: IPC.authLogin, args: [LOGIN_INPUT] },
    { label: 'auth.autoLogin', call: () => bridge.auth.autoLogin(), channel: IPC.authAutoLogin, args: [] },
    { label: 'auth.logout', call: () => bridge.auth.logout(), channel: IPC.authLogout, args: [] },
    { label: 'library.tracks', call: () => bridge.library.tracks(2, 25), channel: IPC.libraryTracks, args: [2, 25] },
    { label: 'library.albums', call: () => bridge.library.albums(3, 15), channel: IPC.libraryAlbums, args: [3, 15] },
    { label: 'library.artists', call: () => bridge.library.artists(4, 5), channel: IPC.libraryArtists, args: [4, 5] },
    { label: 'library.favorites', call: () => bridge.library.favorites(1, 20), channel: IPC.libraryFavorites, args: [1, 20] },
    { label: 'library.setFavorite', call: () => bridge.library.setFavorite('raw:guid', true), channel: IPC.librarySetFavorite, args: ['raw:guid', true] },
    { label: 'library.history', call: () => bridge.library.history(2, 30), channel: IPC.libraryHistory, args: [2, 30] },
    { label: 'library.search', call: () => bridge.library.search('love', 1, 40), channel: IPC.librarySearch, args: ['love', 1, 40] },
    { label: 'library.searchAlbums', call: () => bridge.library.searchAlbums('love', 2, 40), channel: IPC.librarySearchAlbums, args: ['love', 2, 40] },
    { label: 'library.searchArtists', call: () => bridge.library.searchArtists('love', 3, 40), channel: IPC.librarySearchArtists, args: ['love', 3, 40] },
    { label: 'library.coverUrl', call: () => bridge.library.coverUrl('track_abc'), channel: IPC.libraryCover, args: ['track_abc'] },
    { label: 'library.albumTracks', call: () => bridge.library.albumTracks('album_1', 2, 25), channel: IPC.libraryAlbumTracks, args: ['album_1', 2, 25] },
    { label: 'library.artistTracks', call: () => bridge.library.artistTracks('artist_1', 3, 15), channel: IPC.libraryArtistTracks, args: ['artist_1', 3, 15] },
    { label: 'player.streamUrl', call: () => bridge.player.streamUrl('t1'), channel: IPC.playerStream, args: ['t1'] },
    { label: 'player.lyric', call: () => bridge.player.lyric('t1'), channel: IPC.playerLyric, args: ['t1'] },
  ]

  // 安全声明 2：通道 → 方法的映射。换错通道名（或换错方法）会立刻红。
  it.each(CASES)('$label 打到的通道与参数原样透传', ({ call, channel, args }) => {
    mocked.invokes.length = 0
    call()
    expect(mocked.invokes).toEqual([{ channel, args }])
  })

  it('setNowPlaying 走 send（fire-and-forget），不走 invoke', () => {
    mocked.invokes.length = 0
    mocked.sends.length = 0
    const info = { title: 't', artist: 'a', album: 'al', playing: true }

    bridge.system.setNowPlaying(info)

    expect(mocked.sends).toEqual([{ channel: IPC.systemNowPlaying, args: [info] }])
    expect(mocked.invokes).toHaveLength(0)
  })

  // ---- player.onCommand（主进程 → 渲染进程的下行指令） ----
  describe('player.onCommand', () => {
    it('只订阅 player:command 这一条通道，且回调能收到主进程推来的指令', () => {
      mocked.listeners.clear()
      const got: string[] = []

      bridge.player.onCommand((cmd) => got.push(cmd))

      expect([...mocked.listeners.keys()]).toEqual([IPC.playerCommand])
      emit(IPC.playerCommand, 'toggle')
      emit(IPC.playerCommand, 'next')
      emit(IPC.playerCommand, 'prev')
      expect(got).toEqual(['toggle', 'next', 'prev'])
    })

    it('返回的取消订阅函数真的摘掉了监听器（否则同一指令会被处理两次）', () => {
      mocked.listeners.clear()
      const got: string[] = []

      const off = bridge.player.onCommand((cmd) => got.push(cmd))
      emit(IPC.playerCommand, 'toggle')
      off()
      emit(IPC.playerCommand, 'toggle')

      expect(got).toEqual(['toggle'])
      expect(mocked.listeners.get(IPC.playerCommand)?.size ?? 0).toBe(0)
    })

    // React 的 effect 在开发模式下跑两遍：不退订就是两个监听器，
    // 按一次「下一首」= 连跳两首、按一次「播放/暂停」= 播放再暂停（听感上是没反应）。
    it('退订之后再订阅能重新收到（StrictMode 的挂载 → 卸载 → 再挂载）', () => {
      mocked.listeners.clear()
      const got: string[] = []

      const off1 = bridge.player.onCommand((cmd) => got.push(`1:${cmd}`))
      off1()
      bridge.player.onCommand((cmd) => got.push(`2:${cmd}`))
      emit(IPC.playerCommand, 'next')

      expect(got).toEqual(['2:next'])
    })
  })
})
