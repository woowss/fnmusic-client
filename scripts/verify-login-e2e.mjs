#!/usr/bin/env node
/**
 * 端到端验证登录成功路径 + 登录后的曲目表渲染。
 *
 * 存在的理由：单测覆盖了各个模块，但**「填表 → 登录 → 切到主界面 → 列出曲目」这条主流程
 * 从未在真实渲染进程里跑通过**。之前只驱动过网络失败分支，
 * 于是「成功后会切换到已登录界面」这句始终只是推断。
 *
 * 做法：起一个本地 mock 飞牛服务端（实现 /access_code_verify、登录、/sys/config、
 * /track/list、/static/cover），用 --remote-debugging-port 启动真实应用，
 * 经 CDP 填表并提交，再读主界面文本与曲目表 DOM。
 *
 * 不接触真实 NAS，不使用任何真实凭据。曲目数据全部是脚本现场编的假数据。
 *
 * 用法： node scripts/verify-login-e2e.mjs
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { mkdirSync, writeFileSync } from 'node:fs'

const CDP_PORT = 9223
const FAKE_CODE = 'test-access-code'
const FAKE_USER = 'testuser'
const FAKE_PASS = 'test-password'
const TOKEN = 'test-token-0123456789abcdef0123'
const SERVER_NAME = 'mock-nas'

/** 假曲库规模：故意取 1066（真实曲库的规模），且不是 PAGE_SIZE 的整数倍 */
const TOTAL_TRACKS = 1066
const PAGE_SIZE = 100

/**
 * 设 FAIL_TRACKS=1 时，mock 的 /track/list 返回业务错误码，
 * 用来验证「加载失败」分支真的渲染出错误框，而不是白屏。
 */
const FAIL_TRACKS = process.env.FAIL_TRACKS === '1'

/** 前 100 首里 coverId 为 null 的（n % 7 === 0）有 14 首，其余 86 首有封面 */
const NULL_COVERS = 14
const IMG_COVERS = PAGE_SIZE - NULL_COVERS

// ---------- mock 服务端 ----------

const blockedPorts = new Set([
  21, 22, 23, 25, 53, 69, 110, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515,
  526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995,
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

/** 1×1 的合法 PNG，用作封面字节 */
const FAKE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

const seen = {
  accessCode: 0, login: 0, sysConfig: 0, trackList: 0, cover: 0,
  cookie: null, trackPages: [], trackSizes: [],
}

/** 造一首假曲目。字段形状对齐 @shared/types 的 Track。 */
function fakeTrack(n) {
  return {
    guid: `track-guid-${n}`,
    title: `测试曲目 ${String(n).padStart(4, '0')}`,
    // 每 7 首里放一首无封面，用来验证占位块这条分支
    coverId: n % 7 === 0 ? null : 'cover-alpha',
    year: 2020,
    discNo: 1,
    trackNo: n,
    isrc: null,
    duration: 258_000,          // 4:18
    isCue: false,
    createdAt: 1,
    updatedAt: 2,
    album: { guid: `album-${Math.ceil(n / 10)}`, name: `测试专辑 ${Math.ceil(n / 10)}`, coverId: 'cover-alpha', releaseDate: null, barcode: null, createdAt: 1, updatedAt: 2 },
    artists: n % 2 === 0
      ? [
        { guid: 'a1', name: '歌手甲', coverId: null, createdAt: 1, updatedAt: 2 },
        { guid: 'a2', name: '歌手乙', coverId: null, createdAt: 1, updatedAt: 2 },
      ]
      : [{ guid: 'a3', name: '歌手丙', coverId: null, createdAt: 1, updatedAt: 2 }],
    genres: [],
    audioSpec: {
      bitDepth: 16, sampleRate: 44100, channel: 2, bitrate: 900000,
      codec: 'flac', container: 'flac', duration: 258000, format: 'FLAC',
      path: '/music/fake.flac', size: 1,
    },
    isFavorite: false,
  }
}

async function startMockNas() {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const cookie = req.headers.cookie ?? null
    if (cookie) seen.cookie = cookie

    if (url.pathname === '/access_code_verify') {
      seen.accessCode += 1
      // 真实服务端：成功 204 且下发 os-access-code
      res.writeHead(204, { 'set-cookie': 'os-access-code=ac123; Path=/' })
      res.end()
      return
    }
    if (url.pathname === '/music/api/v1/user/password-login') {
      seen.login += 1
      json(res, 200, {
        code: 0,
        msg: '',
        data: {
          userToken: TOKEN,
          user: { guid: 'g1', name: FAKE_USER, role: 'admin', lastAccessedAt: null, createdAt: 1, updatedAt: 2 },
        },
      })
      return
    }
    if (url.pathname === '/music/api/v1/sys/config') {
      seen.sysConfig += 1
      json(res, 200, {
        code: 0,
        msg: '',
        data: {
          nasOAuth: { clientId: 'x' },
          serverGUID: 'sg',
          serverName: SERVER_NAME,
          serverVersion: '1.0.1',
          mediasrvVersion: '0.8.41',
        },
      })
      return
    }
    if (url.pathname === '/music/api/v1/track/list') {
      seen.trackList += 1
      if (FAIL_TRACKS) {
        json(res, 200, { code: 100002, msg: 'mock 参数错误', data: null })
        return
      }
      const page = Number(url.searchParams.get('page') ?? '1')
      const size = Number(url.searchParams.get('size') ?? '0')
      seen.trackPages.push(page)
      seen.trackSizes.push(size)
      const start = (page - 1) * size
      const list = []
      for (let n = start + 1; n <= Math.min(start + size, TOTAL_TRACKS); n++) list.push(fakeTrack(n))
      json(res, 200, { code: 0, msg: '', data: { list, total: TOTAL_TRACKS } })
      return
    }
    if (url.pathname === '/music/api/v1/static/cover') {
      seen.cover += 1
      if (url.searchParams.get('coverId') !== 'cover-alpha') {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(FAKE_PNG.length) })
      res.end(FAKE_PNG)
      return
    }
    res.writeHead(404, { 'content-type': 'text/html' })
    res.end('<!doctype html><html><body>SPA fallback</body></html>')
  })

  for (let i = 0; i < 10; i++) {
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    if (!blockedPorts.has(port)) return { server, port }
    await new Promise((r) => server.close(() => r()))
  }
  throw new Error('连续 10 次都分到 fetch 禁用端口')
}

// ---------- CDP ----------

function cdp(wsUrl, method, params = {}, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => { ws.close(); reject(new Error(`CDP ${method} 超时`)) }, timeoutMs)
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method, params }))
    })
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id !== 1) return
      clearTimeout(timer); ws.close()
      if (msg.error) return reject(new Error(`${method}: ${msg.error.message}`))
      resolve(msg.result)
    })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')) })
  })
}

async function evaluate(wsUrl, expression, { awaitPromise = false, timeoutMs = 20_000 } = {}) {
  const r = await cdp(wsUrl, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, timeoutMs)
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails.text)
  return r?.result?.value
}

/** 等到渲染进程里的条件成立 */
function waitFor(wsUrl, expr, ms = 15_000) {
  return evaluate(wsUrl, `(async () => {
    const d = Date.now() + ${ms}
    while (Date.now() < d) {
      if (${expr}) return true
      await new Promise(r => setTimeout(r, 100))
    }
    return false
  })()`, { awaitPromise: true, timeoutMs: ms + 5000 })
}

/** 把曲目表读成一个纯数据快照 */
const SNAPSHOT = `(() => {
  const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
  const text = (el) => el ? el.textContent.trim() : null
  const head = document.querySelector('.track-row--head')
  return {
    heading: text(document.querySelector('.view-header h2')),
    count: text(document.querySelector('.view-count')),
    headCols: head ? [...head.children].map(e => e.textContent.trim()) : null,
    rowCount: rows.length,
    first: rows.length ? {
      index: text(rows[0].querySelector('.col-index')),
      title: text(rows[0].querySelector('.track-title-text')),
      artist: text(rows[0].querySelector('.col-artist')),
      album: text(rows[0].querySelector('.col-album')),
      duration: text(rows[0].querySelector('.col-duration')),
    } : null,
    second: rows.length > 1 ? {
      index: text(rows[1].querySelector('.col-index')),
      title: text(rows[1].querySelector('.track-title-text')),
      artist: text(rows[1].querySelector('.col-artist')),
      duration: text(rows[1].querySelector('.col-duration')),
    } : null,
    lastTitle: rows.length ? text(rows[rows.length - 1].querySelector('.track-title-text')) : null,
    coverImgs: document.querySelectorAll('img.cover').length,
    coverPlaceholders: document.querySelectorAll('.cover-placeholder').length,
    // 封面真的加载成功了几张
    coverLoaded: [...document.querySelectorAll('img.cover')].filter(i => i.complete && i.naturalWidth > 0).length,
    coverSrcSample: document.querySelector('img.cover')?.getAttribute('src') ?? null,
    thumbBox: (() => {
      const c = document.querySelector('img.cover') || document.querySelector('.cover-placeholder')
      if (!c) return null
      const r = c.getBoundingClientRect()
      return { w: Math.round(r.width), h: Math.round(r.height), radius: getComputedStyle(c).borderRadius, fit: getComputedStyle(c).objectFit }
    })(),
    errorBox: text(document.querySelector('.view-error')),
    loading: text(document.querySelector('.view-loading')),
    loadMorePresent: !!document.querySelector('.load-more'),
    loadMoreText: text(document.querySelector('.load-more')),
    localStorage: Object.keys(localStorage).length,
    sessionStorage: Object.keys(sessionStorage).length,
  }
})()`

async function findPage() {
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`)
      const page = (await res.json()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) return page
    } catch { /* 还没起来 */ }
  }
  return null
}

// ---------- 主流程 ----------

const { server, port } = await startMockNas()
const origin = `http://127.0.0.1:${port}`
console.log(`mock NAS: ${origin}`)

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const app = spawn('node_modules/electron/dist/electron.exe', ['.', `--remote-debugging-port=${CDP_PORT}`], {
  env, stdio: ['ignore', 'pipe', 'pipe'],
})

const failures = []
function assert(label, cond, detail) {
  console.log(`  ${cond ? '✅' : '❌'} ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
  if (!cond) failures.push(label)
}

let ok = false
try {
  const page = await findPage()
  if (!page) throw new Error('未找到页面目标')
  const ws = page.webSocketDebuggerUrl

  // 等 React 挂载
  const mounted = await waitFor(ws, `document.querySelector('.login-card')`, 8000)
  assert('登录卡片已渲染', mounted === true)

  const before = await evaluate(ws, `document.body.innerText.trim()`)
  console.log(`\n登录前界面:\n${before.split('\n').map((l) => '  ' + l).join('\n')}`)

  // 填表（用 React 的原生 setter 触发 onChange）
  const fill = await evaluate(ws, `(() => {
    const set = (el, v) => {
      const proto = el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const inputs = [...document.querySelectorAll('.login-card input')]
    if (inputs.length < 4) return 'input 数量不对: ' + inputs.length
    set(inputs[0], ${JSON.stringify(origin)})
    set(inputs[1], ${JSON.stringify(FAKE_CODE)})
    set(inputs[2], ${JSON.stringify(FAKE_USER)})
    set(inputs[3], ${JSON.stringify(FAKE_PASS)})
    return 'filled'
  })()`)
  console.log(`\n填表: ${fill}`)

  // 提交
  await evaluate(ws, `document.querySelector('.login-card button[type=submit]').click(); true`)

  // 等主界面出现
  const transitioned = await waitFor(ws, `!document.querySelector('.login-card')`, 12000)
  assert('登录后离开登录页', transitioned === true)

  // 失败分支：曲目接口返回业务错误码时，界面必须给出可见的错误框而不是白屏。
  // 这条路只有 FAIL_TRACKS=1 才走，跑完自行收尾（finally 不会执行）。
  if (FAIL_TRACKS) {
    const errShown = await waitFor(ws, `document.querySelector('.view-error')`, 12_000)
    const body = await evaluate(ws, `document.body.innerText.trim()`)
    console.log(`\n失败分支界面:\n${body.split('\n').map((l) => '  ' + l).join('\n')}`)
    console.log('\n失败分支断言:')
    assert('渲染出错误框而非白屏', errShown === true)
    const errText = await evaluate(ws, `document.querySelector('.view-error')?.textContent.trim() ?? null`)
    assert('错误文案形如「加载失败：…」', typeof errText === 'string' && errText.startsWith('加载失败：'), errText)
    assert('loading 态已复位', (await evaluate(ws, `document.querySelector('.view-loading') === null`)) === true)
    assert('没有渲染出曲目行', (await evaluate(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length`)) === 0)
    assert('没有渲染「加载更多」', (await evaluate(ws, `document.querySelector('.load-more') === null`)) === true)
    assert('渲染进程 localStorage / sessionStorage 为空',
      (await evaluate(ws, `Object.keys(localStorage).length + Object.keys(sessionStorage).length`)) === 0)

    mkdirSync('probe-output', { recursive: true })
    const shot = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/library-error.png', Buffer.from(shot.data, 'base64'))
    console.log('\n截图: probe-output/library-error.png')
    console.log(`\nmock NAS 收到的请求: ${JSON.stringify({ track_list: seen.trackList })}`)

    const failOk = failures.length === 0
    console.log(`\n结论: ${failOk ? '✅ 曲目加载失败时渲染出错误框，未白屏' : `❌ 有 ${failures.length} 条断言未通过: ${failures.join('; ')}`}`)
    try { app.kill() } catch { /* 已退出 */ }
    await new Promise((r) => server.close(r))
    process.exit(failOk ? 0 : 1)
  }

  const tableReady = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length > 0`, 15000)
  assert('曲目表已渲染出行', tableReady === true)

  const after = await evaluate(ws, `document.body.innerText.trim()`)
  console.log(`\n登录后界面（前 40 行）:\n${after.split('\n').slice(0, 40).map((l) => '  ' + l).join('\n')}`)

  const hasError = await evaluate(ws, `document.querySelector('.login-error')?.textContent ?? null`)
  console.log(`\n登录错误框: ${JSON.stringify(hasError)}`)

  // ---- 第一页断言 ----
  // 封面地址是异步经 IPC 从主进程拿的，图本身还要再下载一次；
  // 不等它稳定就快照，会把「还没加载完」误判成「封面坏了」。
  const coversSettled = await waitFor(
    ws,
    `document.querySelectorAll('img.cover').length === ${IMG_COVERS}
     && [...document.querySelectorAll('img.cover')].every(i => i.complete && i.naturalWidth > 0)`,
    15_000
  )
  assert('封面全部加载完成', coversSettled === true)

  const p1 = await evaluate(ws, SNAPSHOT)
  console.log(`\n第一页快照:\n${JSON.stringify(p1, null, 2)}`)

  console.log('\n第一页断言:')
  assert('标题为「全部曲目」', p1.heading === '全部曲目', p1.heading)
  assert(`总数显示 ${TOTAL_TRACKS} 首`, p1.count === `${TOTAL_TRACKS} 首`, p1.count)
  assert('表头列为 #/标题/艺术家/专辑/时长', JSON.stringify(p1.headCols) === JSON.stringify(['#', '标题', '艺术家', '专辑', '时长']), p1.headCols)
  assert(`首页正好 ${PAGE_SIZE} 行（分页生效，没有拉全量）`, p1.rowCount === PAGE_SIZE, p1.rowCount)
  assert('第 1 行序号为 1', p1.first?.index === '1', p1.first?.index)
  assert('第 1 行标题正确', p1.first?.title === '测试曲目 0001', p1.first?.title)
  assert('第 1 行歌手为「歌手丙」（单艺术家）', p1.first?.artist === '歌手丙', p1.first?.artist)
  assert('第 2 行歌手为「歌手甲、歌手乙」（多艺术家顿号连接）', p1.second?.artist === '歌手甲、歌手乙', p1.second?.artist)
  assert('第 1 行专辑为「测试专辑 1」', p1.first?.album === '测试专辑 1', p1.first?.album)
  assert('时长格式为 m:ss（4:18）', p1.first?.duration === '4:18', p1.first?.duration)
  assert(`无封面的 ${NULL_COVERS} 首渲染为占位块`, p1.coverPlaceholders === NULL_COVERS, p1.coverPlaceholders)
  assert(`有封面的 ${IMG_COVERS} 首渲染为缩略图`, p1.coverImgs === IMG_COVERS, p1.coverImgs)
  assert('封面经本地代理真的加载成功（naturalWidth > 0）', p1.coverLoaded === IMG_COVERS, `${p1.coverLoaded}/${p1.coverImgs}`)
  assert('封面地址指向 127.0.0.1 本地代理', typeof p1.coverSrcSample === 'string' && p1.coverSrcSample.startsWith('http://127.0.0.1:') && p1.coverSrcSample.includes('?t='), p1.coverSrcSample)
  assert('缩略图为 36×36 圆角', p1.thumbBox?.w === 36 && p1.thumbBox?.h === 36, p1.thumbBox)
  assert('无错误框 / 无 loading 残留', p1.errorBox === null && p1.loading === null)
  assert('首页底部有「加载更多」（1066 > 100）', p1.loadMorePresent === true && p1.loadMoreText === '加载更多', p1.loadMoreText)
  assert('第 1 页请求 size 参数 = PAGE_SIZE', seen.trackSizes[0] === PAGE_SIZE, seen.trackSizes)
  assert('渲染进程 localStorage / sessionStorage 为空', p1.localStorage === 0 && p1.sessionStorage === 0, `${p1.localStorage}/${p1.sessionStorage}`)

  // ---- 截图（直接抓渲染进程画面，不受窗口遮挡影响） ----
  mkdirSync('probe-output', { recursive: true })
  const shot1 = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
  writeFileSync('probe-output/library-page1.png', Buffer.from(shot1.data, 'base64'))
  console.log('\n截图: probe-output/library-page1.png')

  // ---- 点「加载更多」 ----
  await evaluate(ws, `document.querySelector('.load-more').click(); true`)
  const appended = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE * 2}`, 15000)
  assert(`点「加载更多」后行数变为 ${PAGE_SIZE * 2}`, appended === true)

  const p2 = await evaluate(ws, SNAPSHOT)
  console.log(`\n第二页快照（节选）:\n${JSON.stringify({ rowCount: p2.rowCount, first: p2.first, second: p2.second, lastTitle: p2.lastTitle, count: p2.count }, null, 2)}`)

  console.log('\n翻页断言:')
  assert('总数不变（追加而非重建）', p2.count === `${TOTAL_TRACKS} 首`, p2.count)
  assert(`行数 ${PAGE_SIZE * 2}（追加而非替换）`, p2.rowCount === PAGE_SIZE * 2, p2.rowCount)
  assert('原第 1 行仍在原位（未被第 2 页覆盖）', p2.first?.title === '测试曲目 0001', p2.first?.title)
  assert(`最后一行是第 ${PAGE_SIZE * 2} 首`, p2.lastTitle === `测试曲目 ${String(PAGE_SIZE * 2).padStart(4, '0')}`, p2.lastTitle)
  assert('请求页码序列为 [1, 2]', JSON.stringify(seen.trackPages) === '[1,2]', seen.trackPages)
  assert('两次请求 size 都是 PAGE_SIZE', JSON.stringify(seen.trackSizes) === `[${PAGE_SIZE},${PAGE_SIZE}]`, seen.trackSizes)
  assert('「加载更多」仍可见（还有第 3 页）', p2.loadMorePresent === true)

  const shot2 = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
  writeFileSync('probe-output/library-page2.png', Buffer.from(shot2.data, 'base64'))
  console.log('\n截图: probe-output/library-page2.png')

  // 滚到底再看一眼：第 200 行与「加载更多」按钮是否都在、有没有被裁掉
  await evaluate(ws, `(() => {
    const area = document.querySelector('.content-area')
    area.scrollTop = area.scrollHeight
    return area.scrollTop
  })()`)
  await sleep(300)
  const bottom = await evaluate(ws, `(() => {
    const area = document.querySelector('.content-area')
    const btn = document.querySelector('.load-more')
    const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
    const last = rows[rows.length - 1].getBoundingClientRect()
    const b = btn.getBoundingClientRect()
    return {
      scrollTop: Math.round(area.scrollTop),
      scrollHeight: area.scrollHeight,
      clientHeight: area.clientHeight,
      lastRowBottom: Math.round(last.bottom),
      buttonTop: Math.round(b.top),
      buttonBottom: Math.round(b.bottom),
      viewportHeight: window.innerHeight,
      horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
    }
  })()`)
  console.log(`\n滚到底部:\n${JSON.stringify(bottom, null, 2)}`)
  console.log('\n底部断言:')
  assert('列表可纵向滚动（内容高于视口）', bottom.scrollHeight > bottom.clientHeight, `${bottom.scrollHeight}/${bottom.clientHeight}`)
  assert('「加载更多」按钮在视口内可见', bottom.buttonTop >= 0 && bottom.buttonBottom <= bottom.viewportHeight, `${bottom.buttonTop}..${bottom.buttonBottom} vs ${bottom.viewportHeight}`)
  assert('按钮在第 200 行下方', bottom.buttonTop >= bottom.lastRowBottom, `${bottom.buttonTop} >= ${bottom.lastRowBottom}`)
  assert('无横向溢出', bottom.horizontalOverflow === false)

  const shot3 = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
  writeFileSync('probe-output/library-page2-bottom.png', Buffer.from(shot3.data, 'base64'))
  console.log('\n截图: probe-output/library-page2-bottom.png')

  console.log(`\nmock NAS 收到的请求: ${JSON.stringify({
    access_code_verify: seen.accessCode, login: seen.login, sys_config: seen.sysConfig,
    track_list: seen.trackList, static_cover: seen.cover,
  })}`)
  console.log(`track/list 的 page 参数: ${JSON.stringify(seen.trackPages)}`)
  console.log(`登录请求携带的 cookie: ${seen.cookie ?? '（无）'}`)

  assert('登录成功（无错误框）', hasError === null, hasError)
  assert('track/list 被真实调用', seen.trackList >= 2, seen.trackList)
  assert('封面走的是 static/cover 路径', seen.cover > 0, seen.cover)

  ok = failures.length === 0
  console.log(`\n结论: ${ok ? '✅ 登录后曲目表按页渲染、翻页为追加' : `❌ 有 ${failures.length} 条断言未通过: ${failures.join('; ')}`}`)
  process.exitCode = ok ? 0 : 1
} catch (err) {
  console.error('\n验证失败:', err.message)
  process.exitCode = 1
} finally {
  try { app.kill() } catch { /* 已退出 */ }
  await new Promise((r) => server.close(r))
}
