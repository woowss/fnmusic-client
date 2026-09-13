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
  const ipcRenderer = {
    invoke: (channel: string, ...args: unknown[]) => {
      invokes.push({ channel, args })
      return Promise.resolve({ ok: true, value: 'stub' })
    },
    send: (channel: string, ...args: unknown[]) => {
      sends.push({ channel, args })
    },
  }
  return { exposed, invokes, sends, ipcRenderer }
})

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
    // 只数叶子（非对象值）：4 组共 9 个方法。
    // 数量写死是为了挡住「把某个内部对象/模块整块挂上来」这类改动。
    const leaves = valuesDeep(bridge).filter((v) => typeof v !== 'object' || v === null)
    expect(leaves).toHaveLength(9)
    for (const leaf of leaves) expect(typeof leaf).toBe('function')
  })

  const CASES: Array<{ label: string; call: () => unknown; channel: string; args: unknown[] }> = [
    { label: 'auth.status', call: () => bridge.auth.status(), channel: IPC.authStatus, args: [] },
    { label: 'auth.login', call: () => bridge.auth.login(LOGIN_INPUT), channel: IPC.authLogin, args: [LOGIN_INPUT] },
    { label: 'auth.logout', call: () => bridge.auth.logout(), channel: IPC.authLogout, args: [] },
    { label: 'library.tracks', call: () => bridge.library.tracks(2, 25), channel: IPC.libraryTracks, args: [2, 25] },
    { label: 'library.albums', call: () => bridge.library.albums(3, 15), channel: IPC.libraryAlbums, args: [3, 15] },
    { label: 'library.artists', call: () => bridge.library.artists(4, 5), channel: IPC.libraryArtists, args: [4, 5] },
    { label: 'library.coverUrl', call: () => bridge.library.coverUrl('track_abc'), channel: IPC.libraryCover, args: ['track_abc'] },
    { label: 'player.streamUrl', call: () => bridge.player.streamUrl('t1'), channel: IPC.playerStream, args: ['t1'] },
  ]

  // 安全声明 2：8 条通道 → 方法的映射。换错通道名（或换错方法）会立刻红。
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
})
