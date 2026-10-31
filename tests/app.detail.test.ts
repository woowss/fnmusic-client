import { describe, it, expect, afterEach } from 'vitest'
import { createApp, type AppState } from '../src/main/app'
import { startMockServer, json, type MockRoute } from './helpers/mockServer'

/**
 * 详情端点（专辑 / 歌手下钻）与歌词端点的**端到端**接线。
 *
 * 这一层是主进程里唯一「猜参数名」的地方，所以这里不测「函数返回了什么」，
 * 而是测「**上游实际收到了什么 query**」。mock 服务端被刻意写成只认一个
 * 正确的参数名，别的名字一律回 code 100002（HTTP 仍是 200）——这正是真实
 * 服务端的行为，也是这类 bug 平时看不见的原因。
 *
 * 两个详情端点故意给**不同**的正确答案（专辑认 albumGUID、歌手只认 guid）：
 * 如果哪天有人把两个探测器合并成一个、或者把结果缓存串了，
 * 「歌手详情跟着专辑一起坏」会立刻在这里变红。
 */

const TOKEN = 'd'.repeat(32)
const USER = 'testuser'
const PASS = 'pw'

const TRACK = {
  guid: 't1', title: '온도', coverId: 'track_abc', year: null, discNo: null, trackNo: 1,
  isrc: null, duration: 258071, isCue: false, createdAt: 1, updatedAt: 1,
  album: null, artists: [], genres: [],
  audioSpec: { bitDepth: 24, sampleRate: 192000, channel: 2, bitrate: 5406202, codec: 'flac',
               container: '', duration: 258071, format: 'flac', path: '/vol1/x.flac', size: 174395026 },
  isFavorite: false,
}

/** 上游收到的每一份 query（用来断言参数名，而不是只看返回值）。 */
type Seen = { album: string[]; artist: string[]; lyric: string[] }

let cleanup: (() => Promise<void>) | null = null
afterEach(async () => {
  if (cleanup) { await cleanup(); cleanup = null }
})

/**
 * 参数名守卫：只认 `good`，其余一律 100002。
 * 同时把收到的 query 记下来，供断言检查「试过哪些名字、最后用了哪个」。
 */
function guard(
  path: string,
  good: string,
  log: string[],
): MockRoute {
  return {
    method: 'GET',
    path,
    handler: (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      log.push(url.search)
      if (!url.searchParams.has(good)) {
        // 真实服务端对参数名错误的回应：业务错误，HTTP 200
        json(res, 200, { code: 100002, msg: 'invalid arguments', data: null })
        return
      }
      json(res, 200, { code: 0, msg: '', data: { list: [TRACK], total: 1 } })
    },
  }
}

function baseRoutes(seen: Seen, lyricData: unknown): MockRoute[] {
  return [
    { method: 'GET', path: '/access_code_verify', handler: (_r, res) => {
      res.writeHead(204, { 'set-cookie': 'os-access-code=ac123; Path=/' })
      res.end()
    } },
    { method: 'GET', path: '/music/api/v1/sys/config', handler: (_r, res) => json(res, 200, {
      code: 0, msg: '',
      data: { nasOAuth: { clientId: 'x' }, serverGUID: 'sg', serverName: 'kotomi', serverVersion: '1.0.1', mediasrvVersion: '0.8.41' },
    }) },
    { method: 'POST', path: '/music/api/v1/user/password-login', handler: (_req, res) => {
      json(res, 200, {
        code: 0, msg: '',
        data: { userToken: TOKEN, user: { guid: 'g', name: USER, role: 'admin', lastAccessedAt: null, createdAt: 1, updatedAt: 1 } },
      })
    } },
    // 专辑详情只认 albumGUID（不是 guid / albumGuid）
    guard('/music/api/v1/track/album-detail/list', 'albumGUID', seen.album),
    // 歌手详情只认 guid —— 与专辑**故意不同**
    guard('/music/api/v1/track/artist-detail/list', 'guid', seen.artist),
    { method: 'GET', path: '/music/api/v1/lyric/list', handler: (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      seen.lyric.push(url.search)
      // 歌词参数名是 trackGUID，用 guid= 会被判成参数错
      if (!url.searchParams.has('trackGUID')) {
        json(res, 200, { code: 100002, msg: 'invalid arguments', data: null })
        return
      }
      json(res, 200, { code: 0, msg: '', data: lyricData })
    } },
  ]
}

async function makeApp(seen: Seen, lyricData: unknown = {
  list: [{ guid: 'l1', source: 2, content: '[00:01.00]甲', createdAt: 1, updatedAt: 1, isLRC: true, offset: 0 }],
  preferred: 'l1',
}): Promise<{ app: AppState; origin: string }> {
  const srv = await startMockServer(baseRoutes(seen, lyricData))
  const app = createApp({ credentialStore: null })
  cleanup = async () => { await app.close(); await srv.close() }
  const r = await app.login({
    origin: srv.baseUrl, accessCode: 'c', username: USER, password: PASS, rememberPassword: false,
  })
  if (!r.ok) throw new Error(`登录失败：${r.error.message}`)
  return { app, origin: srv.baseUrl }
}

function freshSeen(): Seen {
  return { album: [], artist: [], lyric: [] }
}

describe('专辑 / 歌手详情的参数名探测（端到端）', () => {
  it('专辑详情最终用 albumGUID，并且返回了曲目', async () => {
    const seen = freshSeen()
    const { app } = await makeApp(seen)
    const r = await app.listAlbumTracks('al1', 1, 100)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value.list).toHaveLength(1)
    // 最后一次请求必须是正确的那个名字
    expect(seen.album.at(-1)).toContain('albumGUID=al1')
  })

  it('歌手详情最终用 guid（两个端点的答案可以不同）', async () => {
    const seen = freshSeen()
    const { app } = await makeApp(seen)
    const r = await app.listArtistTracks('ar1', 1, 100)
    expect(r.ok).toBe(true)
    expect(seen.artist.at(-1)).toContain('guid=ar1')
    // 歌手这边第一候选（artistGUID）是错的，应该先被拒一次
    expect(seen.artist.some((q) => q.includes('artistGUID'))).toBe(true)
  })

  it('探测结果被缓存：第二次调用只发一次请求', async () => {
    const seen = freshSeen()
    const { app } = await makeApp(seen)
    await app.listAlbumTracks('al1', 1, 100)
    const afterFirst = seen.album.length
    await app.listAlbumTracks('al2', 1, 100)
    expect(seen.album.length - afterFirst).toBe(1)
    expect(seen.album.at(-1)).toContain('albumGUID=al2')
  })

  it('page / size 与 guid 一起上了行（参数没被丢掉）', async () => {
    const seen = freshSeen()
    const { app } = await makeApp(seen)
    await app.listAlbumTracks('al9', 3, 25)
    const last = seen.album.at(-1) ?? ''
    expect(last).toContain('albumGUID=al9')
    expect(last).toContain('page=3')
    expect(last).toContain('size=25')
  })
})

describe('歌词端点', () => {
  it('用 trackGUID（不是 guid）取歌词，并把 {list, preferred} 原样带回', async () => {
    const seen = freshSeen()
    const { app } = await makeApp(seen)
    const r = await app.lyric('t1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.preferred).toBe('l1')
      expect(r.value.list).toHaveLength(1)
      expect(r.value.list[0].content).toBe('[00:01.00]甲')
    }
    expect(seen.lyric.at(-1)).toContain('trackGUID=t1')
  })

  it('服务端少给字段时不把播放页变成错误页（形状兜底）', async () => {
    const seen = freshSeen()
    const { app } = await makeApp(seen, { /* 既没有 list 也没有 preferred */ })
    const r = await app.lyric('t1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.list).toEqual([])
      expect(r.value.preferred).toBeNull()
    }
  })
})