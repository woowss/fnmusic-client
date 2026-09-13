import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { AppState } from '../src/main/app'
import type { LoginInput } from '../src/shared/types'
import { IPC } from '../src/shared/ipc'

// 必须在导入被测模块之前 mock（vitest 会把 vi.mock 提到 import 之上）。
// electron 只被用到 ipcMain.handle，把注册下来的 handler 原样收进 Map 就能
// 在主进程之外把「通道 ↔ 方法」的映射逐条走一遍。
const mocked = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      mocked.handlers.set(channel, fn)
    },
  },
}))

import { registerIpc } from '../src/main/ipc'

/** 被测的 8 条通道。IPC 里另有 playerCommand / systemNowPlaying，本任务（Task 12）无 handler。 */
const HANDLED_CHANNELS = [
  IPC.authStatus,
  IPC.authLogin,
  IPC.authLogout,
  IPC.libraryTracks,
  IPC.libraryAlbums,
  IPC.libraryArtists,
  IPC.libraryCover,
  IPC.playerStream,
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
    'status', 'login', 'logout', 'currentOrigin', 'close',
    'listTracks', 'listAlbums', 'listArtists', 'coverUrl', 'streamUrl',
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
  { channel: IPC.authLogout, method: 'logout', args: [], passesResult: false },
  { channel: IPC.libraryTracks, method: 'listTracks', args: [2, 25], passesResult: true },
  { channel: IPC.libraryAlbums, method: 'listAlbums', args: [3, 15], passesResult: true },
  { channel: IPC.libraryArtists, method: 'listArtists', args: [4, 5], passesResult: true },
  { channel: IPC.libraryCover, method: 'coverUrl', args: ['track_abc'], passesResult: true },
  { channel: IPC.playerStream, method: 'streamUrl', args: ['t1'], passesResult: true },
]

describe('registerIpc', () => {
  beforeEach(() => { mocked.handlers.clear() })

  it('注册的通道集合恰好是这 8 条', () => {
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

  it('通道名字面量没被改（主进程与 preload 共用同一份常量，改坏了是静默 pending）', () => {
    expect(IPC).toEqual({
      authStatus: 'auth:status',
      authLogin: 'auth:login',
      authLogout: 'auth:logout',
      libraryTracks: 'library:tracks',
      libraryAlbums: 'library:albums',
      libraryArtists: 'library:artists',
      libraryCover: 'library:cover',
      playerStream: 'player:stream',
      playerCommand: 'player:command',
      systemNowPlaying: 'system:nowPlaying',
    })
  })
})
