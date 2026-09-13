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
 *
 * 默认跑完整流程（含一直点到最后一页）。另有几条探针模式，各跑各的、自行收尾：
 *   FAIL_TRACKS=1                       第 1 页一直失败 → 整屏错误框 + 重试（R8）
 *   FAIL_TRACKS_ONCE=1                  第 1 页只失败第一次 → 重试后恢复（R8）
 *   FAIL_PAGE=2                         第 2 页第一次失败（重试即成功）→ R1
 *   SHORT_PAGE=2 SHORT_SIZE=40          第 2 页少返 40 行 → R2
 *   MISSING_COVER=1                     部分封面 coverId 在上游 404 → R4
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
 * 设 FAIL_TRACKS=1 时，mock 的 /track/list 一直返回业务错误码，
 * 用来验证「加载失败」分支真的渲染出错误框（而不是白屏），
 * 并且**带「重试」入口**——开机时 NAS 不可达正是最常见的失败。
 *
 * 设 FAIL_TRACKS_ONCE=1 时只失败第一次：用来验证点「重试」之后真的能恢复，
 * 而不只是「重试按钮存在」。
 */
const FAIL_TRACKS = process.env.FAIL_TRACKS === '1'
const FAIL_TRACKS_ONCE = process.env.FAIL_TRACKS_ONCE === '1'

/**
 * 设 FAIL_PAGE=2 时，第 2 页的【第一次】请求返回业务错误码，重试即成功。
 * 用来验证 R1：翻页失败不得抹掉已加载的行，且页面上必须有能重试的入口。
 */
const FAIL_PAGE = Number(process.env.FAIL_PAGE ?? '0')

/**
 * 设 SHORT_PAGE=2 SHORT_SIZE=40 时，第 2 页只返回 40 行。
 * 用来验证 R2：页码必须来自 store 记的 lastPage，不能从已加载行数推算。
 */
const SHORT_PAGE = Number(process.env.SHORT_PAGE ?? '0')
const SHORT_SIZE = Number(process.env.SHORT_SIZE ?? '40')

/**
 * 设 MISSING_COVER=1 时，一部分 coverId 换成 mock 会 404 的值。
 * 用来验证 R4：地址解析成功但图取不回来时，要退回占位块而不是破图。
 */
const MISSING_COVER = process.env.MISSING_COVER === '1'
const MISSING_COVER_ID = 'cover-missing'

/** 一首曲目的封面形态：none = 没有 coverId；missing = 有 coverId 但上游 404；ok = 正常 */
function coverKind(n) {
  if (n % 7 === 0) return 'none'
  if (MISSING_COVER && n % 11 === 0) return 'missing'
  return 'ok'
}

/**
 * 前 100 首的封面形态分布：
 * - noCoverId：coverId 为 null（n % 7 === 0），本来就走占位块分支，共 14 首
 * - missing：有 coverId 但上游 404（只有 MISSING_COVER=1 才有），R4 要它们也落到占位块
 * - 其余渲染成 <img class="cover">
 */
const coverKinds = Array.from({ length: PAGE_SIZE }, (_, i) => coverKind(i + 1))
const NO_COVER_ID = coverKinds.filter((k) => k === 'none').length
const MISSING_COVERS = coverKinds.filter((k) => k === 'missing').length
const NULL_COVERS = NO_COVER_ID + MISSING_COVERS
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
  cookie: null,
  /** 每次 /track/list 实际收到的 page / size，以及成功时返回的行数 */
  trackPages: [], trackSizes: [], trackReturned: [],
  /** 上游按 coverId 回 404 的次数：证明 R4 的地址确实「解析成功但取不回来」 */
  cover404: 0,
  /** FAIL_PAGE 只拒绝第一次，重试必须能拿到那一页 */
  trackFailed: [],
}

/** 造一首假曲目。字段形状对齐 @shared/types 的 Track。 */
function fakeTrack(n) {
  return {
    guid: `track-guid-${n}`,
    title: `测试曲目 ${String(n).padStart(4, '0')}`,
    // 每 7 首里放一首无封面，用来验证占位块这条分支；
    // MISSING_COVER 模式下再让每 11 首里有一首的封面在上游 404（R4）
    coverId: coverKind(n) === 'none' ? null : (coverKind(n) === 'missing' ? MISSING_COVER_ID : 'cover-alpha'),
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
      const page = Number(url.searchParams.get('page') ?? '1')
      const size = Number(url.searchParams.get('size') ?? '0')
      // 先记录再决定成败：失败的那一页也是「客户端请求过的页码」，
      // 漏记会让「重试打的是哪一页」无从判断。
      seen.trackPages.push(page)
      seen.trackSizes.push(size)
      // FAIL_TRACKS：永远失败（开机时 NAS 不可达就是这个形状）。
      // FAIL_TRACKS_ONCE：只失败第一次，用来验证「重试真的能救回来」，
      // 而不只是「重试按钮存在」。
      if (FAIL_TRACKS || (FAIL_TRACKS_ONCE && seen.trackList === 1)) {
        json(res, 200, { code: 100002, msg: 'mock 参数错误', data: null })
        return
      }
      // 第 FAIL_PAGE 页只拒绝第一次：重试若打到同一页就会成功，
      // 打到别处则数量对不上——这正是 R1 的「重试」要证明的东西。
      if (FAIL_PAGE && page === FAIL_PAGE && !seen.trackFailed.includes(page)) {
        seen.trackFailed.push(page)
        json(res, 200, { code: 100002, msg: 'mock 第 2 页瞬断', data: null })
        return
      }
      // SHORT_PAGE 页宁可少返：权限过滤 / 曲目被删就是这个形状
      const returned = SHORT_PAGE && page === SHORT_PAGE ? Math.min(size, SHORT_SIZE) : size
      const start = (page - 1) * size
      const list = []
      for (let n = start + 1; n <= Math.min(start + returned, TOTAL_TRACKS); n++) list.push(fakeTrack(n))
      seen.trackReturned.push(list.length)
      json(res, 200, { code: 0, msg: '', data: { list, total: TOTAL_TRACKS } })
      return
    }
    if (url.pathname === '/music/api/v1/static/cover') {
      seen.cover += 1
      if (url.searchParams.get('coverId') !== 'cover-alpha') {
        seen.cover404 += 1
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
/** mock 服务端自己的 origin。封面断言必须拿它做反例：mock 也在 127.0.0.1 上。 */
const mockOrigin = `http://127.0.0.1:${port}`
console.log(`mock NAS: ${mockOrigin}`)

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

/** 探针模式（FAIL_TRACKS / FAIL_PAGE / SHORT_PAGE / MISSING_COVER）跑完自行收尾 */
async function finishMode(verdict) {
  const modeOk = failures.length === 0
  console.log(`\n结论: ${modeOk ? `✅ ${verdict}` : `❌ 有 ${failures.length} 条断言未通过: ${failures.join('; ')}`}`)
  console.log(`\nmock NAS 收到的请求: ${JSON.stringify({ track_list: seen.trackList, static_cover: seen.cover, cover_404: seen.cover404 })}`)
  console.log(`track/list 的 page 参数: ${JSON.stringify(seen.trackPages)}`)
  try { app.kill() } catch { /* 已退出 */ }
  await new Promise((r) => server.close(r))
  process.exit(modeOk ? 0 : 1)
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
    set(inputs[0], ${JSON.stringify(mockOrigin)})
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

  // 失败分支：曲目接口返回业务错误码时，界面必须给出可见的错误框而不是白屏，
  // **且必须带「重试」**——开机时 NAS 不可达（第 1 页就失败）是最常见的失败，
  // 而 error 只会在新的 loadTracks 调用里被清掉：没有按钮用户只能重启应用。
  // 这条路只有 FAIL_TRACKS / FAIL_TRACKS_ONCE 才走，跑完自行收尾（finally 不会执行）。
  if (FAIL_TRACKS || FAIL_TRACKS_ONCE) {
    const errShown = await waitFor(ws, `document.querySelector('.view-error')`, 12_000)
    const body = await evaluate(ws, `document.body.innerText.trim()`)
    console.log(`\n失败分支界面:\n${body.split('\n').map((l) => '  ' + l).join('\n')}`)

    // R8：把「第 1 页失败」这一刻的 DOM 整个抓下来
    const dom = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const err = document.querySelector('.view-error')
      const retry = document.querySelector('.retry')
      return {
        errorBox: text(err),
        errorRole: err ? err.getAttribute('role') : null,
        retryPresent: !!retry,
        retryText: text(retry),
        retryDisabled: retry ? retry.disabled : null,
        heading: text(document.querySelector('.view-header h2')),
        count: text(document.querySelector('.view-count')),
        rowCount: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        loadMorePresent: !!document.querySelector('.load-more'),
        loading: text(document.querySelector('.view-loading')),
        storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
      }
    })()`)
    console.log(`\nR8 捕获的 DOM（第 1 页失败后）:\n${JSON.stringify(dom, null, 2)}`)
    console.log(`此时 mock 收到的 /track/list 页码: ${JSON.stringify(seen.trackPages)}`)

    console.log('\nR8 断言（失败即渲染）:')
    assert('渲染出错误框而非白屏', errShown === true)
    assert('错误文案形如「加载失败：…」', typeof dom.errorBox === 'string' && dom.errorBox.startsWith('加载失败：'), dom.errorBox)
    assert('错误框是 role=alert 的可访问节点', dom.errorRole === 'alert', dom.errorRole)
    assert('标题仍在（不是白屏）', dom.heading === '全部曲目', dom.heading)
    // R17：这个分支不渲染计数。第 1 页就失败时 tracksTotal 还是 0，
    // 渲染出来就是「全部曲目 0 首」紧挨着下面那句「加载失败」——
    // 读起来像「你的曲库是空的」，而不是「这次请求没成功」。
    assert('R17：整屏错误分支不渲染总数（没有「0 首」）', dom.count === null, dom.count)
    assert('R8：整屏错误分支里有「重试」控件', dom.retryPresent === true && dom.retryText === '重试', dom.retryText)
    assert('R8：重试可点（loading 已复位，没有卡死）', dom.retryDisabled === false, dom.retryDisabled)
    assert('loading 态已复位', dom.loading === null)
    assert('没有渲染出曲目行', dom.rowCount === 0, dom.rowCount)
    assert('没有渲染「加载更多」', dom.loadMorePresent === false)
    assert('渲染进程 localStorage / sessionStorage 为空', dom.storageKeys === 0, dom.storageKeys)

    mkdirSync('probe-output', { recursive: true })
    const shot = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/library-error.png', Buffer.from(shot.data, 'base64'))
    console.log('\n截图: probe-output/library-error.png')

    // ---- R8 的关键一击：点「重试」必须真的重发第 1 页（空列表时 lastPage === 0）----
    const beforeRetry = seen.trackPages.length
    await evaluate(ws, `document.querySelector('.retry').click(); true`)
    let reattempted = false
    for (let i = 0; i < 100 && !reattempted; i++) {
      await sleep(100)
      reattempted = seen.trackPages.length > beforeRetry
    }
    const afterRetry = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const retry = document.querySelector('.retry')
      return {
        errorBox: text(document.querySelector('.view-error')),
        banner: text(document.querySelector('.view-error-banner')),
        rowCount: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        firstTitle: text(document.querySelector('.track-row:not(.track-row--head) .track-title-text')),
        count: text(document.querySelector('.view-count')),
        retryPresent: !!retry,
        retryDisabled: retry ? retry.disabled : null,
        loadMorePresent: !!document.querySelector('.load-more'),
        loading: text(document.querySelector('.view-loading')),
      }
    })()`)
    console.log(`\nR8 点「重试」后:\n${JSON.stringify(afterRetry, null, 2)}`)
    console.log(`mock 收到的 /track/list 页码: ${JSON.stringify(seen.trackPages)}`)

    console.log('\nR8 断言（重试行为）:')
    assert('R8：点「重试」确实又发了一次请求（按钮不是摆设）', reattempted === true, seen.trackPages)
    assert('R8：重试打的是第 1 页（空列表 lastPage=0，没有跳页也没有重复追加）',
      JSON.stringify(seen.trackPages) === '[1,1]', seen.trackPages)

    if (FAIL_TRACKS) {
      // 等「这一轮重试确实跑完了」：错误框回来了，且按钮重新可点
      // （按钮 disabled 说明 loading 还没复位——那正是 R11 要防的死锁）。
      const cycleDone = await waitFor(ws, `(() => {
        const r = document.querySelector('.retry')
        return !!r && r.disabled === false && document.querySelector('.view-error') !== null
      })()`, 8000)
      assert('一直失败时错误框仍在、且重试可再次点击（重试没有把错误吞掉、也没有卡在 loading）',
        cycleDone === true)
      assert('重试失败后仍没有曲目行', afterRetry.rowCount === 0, afterRetry.rowCount)
      // R17：失败一直没解除时也不能渲染「全部曲目 0 首」——那读起来像「曲库是空的」
      assert('R17：仍失败时页头不渲染总数（没有「0 首」）', afterRetry.count === null, afterRetry.count)

      await finishMode('第 1 页失败时渲染错误框且可重试（重试重发第 1 页，不跳页）')
    }

    // FAIL_TRACKS_ONCE：只失败第一次，重试必须真的把界面救回来
    const recovered = await waitFor(
      ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    console.log('\nR8 断言（重试后恢复）:')
    assert(`R8：重试后真的恢复了 ${PAGE_SIZE} 行`, recovered === true, afterRetry.rowCount)
    const recovered2 = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      return {
        errorBox: text(document.querySelector('.view-error')),
        firstTitle: text(rows[0]?.querySelector('.track-title-text')),
        lastTitle: text(rows[rows.length - 1]?.querySelector('.track-title-text')),
        count: text(document.querySelector('.view-count')),
        loadMorePresent: !!document.querySelector('.load-more'),
        banner: text(document.querySelector('.view-error-banner')),
      }
    })()`)
    console.log(`恢复后的快照: ${JSON.stringify(recovered2)}`)
    assert('恢复后错误框消失', recovered2.errorBox === null && recovered2.banner === null, `${recovered2.errorBox} | ${recovered2.banner}`)
    assert('恢复后首行是第 1 首（就是第 1 页的数据）', recovered2.firstTitle === '测试曲目 0001', recovered2.firstTitle)
    assert(`恢复后末行是第 ${PAGE_SIZE} 首`, recovered2.lastTitle === `测试曲目 ${String(PAGE_SIZE).padStart(4, '0')}`, recovered2.lastTitle)
    assert('恢复后总数正确', recovered2.count === `${TOTAL_TRACKS} 首`, recovered2.count)
    assert('恢复后「加载更多」回来了（原先被 early return 一并吞掉）', recovered2.loadMorePresent === true)

    const shotBack = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/library-retry-recovered.png', Buffer.from(shotBack.data, 'base64'))
    console.log('\n截图: probe-output/library-retry-recovered.png')

    await finishMode('第 1 页失败时渲染错误框、可重试，且重试后恢复为第 1 页')
  }

  // ---- R1：第 2 页失败（第 1 页已成功）不能抹掉已加载的 100 行，且必须能重试 ----
  if (FAIL_PAGE) {
    const firstPage = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`第 1 页正常渲染 ${PAGE_SIZE} 行`, firstPage === true)

    await evaluate(ws, `document.querySelector('.load-more').click(); true`)
    const bannerShown = await waitFor(ws, `document.querySelector('.view-error-banner') !== null`, 12_000)
    assert(`第 ${FAIL_PAGE} 页失败后渲染出行内提示条`, bannerShown === true)

    const r1 = await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      const text = (el) => el ? el.textContent.trim() : null
      const banner = document.querySelector('.view-error-banner')
      const retry = document.querySelector('.retry')
      const more = document.querySelector('.load-more')
      return {
        rowCount: rows.length,
        firstTitle: text(rows[0]?.querySelector('.track-title-text')),
        lastTitle: text(rows[rows.length - 1]?.querySelector('.track-title-text')),
        heading: text(document.querySelector('.view-header h2')),
        count: text(document.querySelector('.view-count')),
        bannerPresent: !!banner,
        bannerRole: banner ? banner.getAttribute('role') : null,
        bannerText: text(banner),
        fullScreenError: text(document.querySelector('.view-error')),
        retryPresent: !!retry,
        retryText: text(retry),
        retryDisabled: retry ? retry.disabled : null,
        loadMorePresent: !!more,
      }
    })()`)
    console.log(`\nR1 捕获的 DOM 状态（第 ${FAIL_PAGE} 页失败后）:\n${JSON.stringify(r1, null, 2)}`)

    console.log('\nR1 断言:')
    assert(`已加载的 ${PAGE_SIZE} 行仍在屏幕上（没有被错误框替换）`, r1.rowCount === PAGE_SIZE, r1.rowCount)
    assert('首行仍是第 1 首（列表未被破坏）', r1.firstTitle === '测试曲目 0001', r1.firstTitle)
    assert(`末行仍是第 ${PAGE_SIZE} 首`, r1.lastTitle === `测试曲目 ${String(PAGE_SIZE).padStart(4, '0')}`, r1.lastTitle)
    assert('表头与总数仍在', r1.heading === '全部曲目' && r1.count === `${TOTAL_TRACKS} 首`, `${r1.heading} / ${r1.count}`)
    assert('错误渲染为行内提示条（不是整屏 view-error）', r1.fullScreenError === null && r1.bannerText?.startsWith('加载失败：') === true, `${r1.fullScreenError} | ${r1.bannerText}`)
    assert('提示条是 role=alert 的可访问节点', r1.bannerRole === 'alert', r1.bannerRole)
    assert('提示条里有「重试」控件', r1.retryPresent === true && r1.retryText === '重试', r1.retryText)
    assert('重试可点（loading 已复位）', r1.retryDisabled === false, r1.retryDisabled)

    mkdirSync('probe-output', { recursive: true })
    const shotErr = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/library-page2-error.png', Buffer.from(shotErr.data, 'base64'))
    console.log('\n截图: probe-output/library-page2-error.png')

    // mock 只拒绝第一次，所以重试必须成功——且必须打在失败的那一页上
    await evaluate(ws, `document.querySelector('.retry').click(); true`)
    const retried = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE * 2}`, 15_000)
    const afterRetry = await evaluate(ws, SNAPSHOT)
    console.log(`\nR1 重试后的快照（节选）:\n${JSON.stringify({
      rowCount: afterRetry.rowCount,
      first: afterRetry.first?.title,
      lastTitle: afterRetry.lastTitle,
      count: afterRetry.count,
      errorBox: afterRetry.errorBox,
    }, null, 2)}`)

    console.log('\nR1 重试断言:')
    assert(`重试后补上第 ${FAIL_PAGE} 页，共 ${PAGE_SIZE * 2} 行`, retried === true && afterRetry.rowCount === PAGE_SIZE * 2, afterRetry.rowCount)
    assert(`请求页码序列为 ${JSON.stringify([1, FAIL_PAGE, FAIL_PAGE])}（重试打的是失败的那一页，不是第 1 页也不是下一页）`,
      JSON.stringify(seen.trackPages) === JSON.stringify([1, FAIL_PAGE, FAIL_PAGE]), seen.trackPages)
    assert('第 1 首仍在原位', afterRetry.first?.title === '测试曲目 0001', afterRetry.first?.title)
    assert(`末行是第 ${PAGE_SIZE * 2} 首（没有重复追加）`, afterRetry.lastTitle === `测试曲目 ${String(PAGE_SIZE * 2).padStart(4, '0')}`, afterRetry.lastTitle)
    assert('重试成功后提示条消失', (await evaluate(ws, `document.querySelector('.view-error-banner') === null`)) === true)

    await finishMode('第 2 页失败时保留已加载的列表、显示行内提示条、且能重试成功')
  }

  // ---- R2：某页少返时，下一页必须是 lastPage+1，不能从行数推算 ----
  if (SHORT_PAGE) {
    const firstPage = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`第 1 页正常渲染 ${PAGE_SIZE} 行`, firstPage === true)

    await evaluate(ws, `document.querySelector('.load-more').click(); true`)
    const shortLoaded = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE + SHORT_SIZE}`, 15_000)
    assert(`第 ${SHORT_PAGE} 页只返回 ${SHORT_SIZE} 行，共 ${PAGE_SIZE + SHORT_SIZE} 行`, shortLoaded === true)

    // 关键一击：此时行数是 140，旧的 Math.floor(140/100)+1 会再拉一次第 2 页
    await evaluate(ws, `document.querySelector('.load-more').click(); true`)
    const thirdLoaded = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE + SHORT_SIZE + PAGE_SIZE}`, 15_000)
    assert(`再翻一次后共 ${PAGE_SIZE + SHORT_SIZE + PAGE_SIZE} 行`, thirdLoaded === true)

    const r2 = await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      const titles = rows.map(r => r.querySelector('.track-title-text').textContent.trim())
      const dup = (xs) => [...new Set(xs.filter((x, i) => xs.indexOf(x) !== i))]
      /* 第 141 行往后应当是第 3 页取回的 0201..0300（mock 的 page→区段映射，
         短页留下的 141..200 空洞是 mock 刻意造的）：重复追加第 2 页的话，
         这一段就会是 0101..0140。 */
      const tail = titles.slice(${PAGE_SIZE + SHORT_SIZE})
      return {
        rowCount: rows.length,
        firstTitle: titles[0],
        lastTitle: titles[titles.length - 1],
        count: document.querySelector('.view-count')?.textContent.trim() ?? null,
        duplicateTitles: dup(titles),
        uniqueTitles: new Set(titles).size,
        tailFromPage3: tail.length === ${PAGE_SIZE} && tail[0] === '测试曲目 0201' && tail[tail.length - 1] === '测试曲目 0300',
        tailSample: [tail[0], tail[tail.length - 1]],
      }
    })()`)
    console.log(`\nR2 观察到的 page 序列: ${JSON.stringify(seen.trackPages)}（另：每次返回 ${JSON.stringify(seen.trackReturned)} 行）`)
    console.log(`R2 DOM 快照:\n${JSON.stringify(r2, null, 2)}`)

    console.log('\nR2 断言:')
    assert('第 3 次请求的页码是 3（不是重复的第 2 页）', seen.trackPages[2] === 3, seen.trackPages)
    assert('完整页码序列为 [1,2,3]', JSON.stringify(seen.trackPages) === '[1,2,3]', seen.trackPages)
    assert('没有重复请求第 2 页（mock 只收到一次 page=2）', seen.trackPages.filter((p) => p === SHORT_PAGE).length === 1, seen.trackPages)
    assert('没有任何标题出现两次（guid 一一对应，没有重复行）', r2.duplicateTitles.length === 0, r2.duplicateTitles)
    assert('第 141 行起的 100 行来自第 3 页（0201..0300），不是第 2 页的第二次副本',
      r2.tailFromPage3 === true, r2.tailSample)
    // 第 3 页拿到的是第 201..300 首：末行是 0300 才说明第 3 次请求真的去取了【第 3 页】，
    // 而不是把第 2 页（0101..0140）又追加了一遍。
    assert('末行是第 3 页的最后一首（测试曲目 0300），证明确实取的第 3 页',
      r2.lastTitle === `测试曲目 ${String(PAGE_SIZE * 3).padStart(4, '0')}`, r2.lastTitle)
    assert(`行数 = 100 + 40 + 100 = ${PAGE_SIZE + SHORT_SIZE + PAGE_SIZE}（追加，条目数与请求一致）`,
      r2.rowCount === PAGE_SIZE + SHORT_SIZE + PAGE_SIZE, r2.rowCount)
    assert('总数显示不变', r2.count === `${TOTAL_TRACKS} 首`, r2.count)

    mkdirSync('probe-output', { recursive: true })
    const shotShort = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/library-short-page.png', Buffer.from(shotShort.data, 'base64'))
    console.log('\n截图: probe-output/library-short-page.png')

    await finishMode('某页少返时页码仍严格递增，没有重复追加')
  }

  // ---- R4：封面地址解析成功但上游 404，必须退回占位块而不是破图 ----
  if (MISSING_COVER) {
    const coversSettled = await waitFor(
      ws,
      `document.querySelectorAll('img.cover').length === ${IMG_COVERS}
       && document.querySelectorAll('.cover-placeholder').length === ${NULL_COVERS}
       && [...document.querySelectorAll('img.cover')].every(i => i.complete && i.naturalWidth > 0)`,
      15_000
    )
    assert(`封面稳定：${IMG_COVERS} 张缩略图全部加载成功、${NULL_COVERS} 行占位块`, coversSettled === true)

    const r4 = await evaluate(ws, `(() => {
      const imgs = [...document.querySelectorAll('img.cover')]
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      /* 第 11 首（n=11）的 coverId 是 mock 会 404 的值 */
      const row11 = rows[10]
      return {
        rowCount: rows.length,
        coverImgs: imgs.length,
        coverPlaceholders: document.querySelectorAll('.cover-placeholder').length,
        /* 破图 = complete 且 naturalWidth 为 0 —— R4 修好前这里非 0 */
        brokenImgs: imgs.filter(i => i.complete && i.naturalWidth === 0).length,
        imgsWithSrc: imgs.filter(i => i.getAttribute('src')).length,
        pendingImgs: imgs.filter(i => !i.getAttribute('src')).length,
        row11HasImg: !!row11.querySelector('img.cover'),
        row11HasPlaceholder: !!row11.querySelector('.cover-placeholder'),
        row11Title: row11.querySelector('.track-title-text').textContent.trim(),
        row11PlaceholderLabel: row11.querySelector('.cover-placeholder')?.getAttribute('aria-label') ?? null,
      }
    })()`)
    console.log(`\nR4 捕获的 DOM 状态:\n${JSON.stringify(r4, null, 2)}`)
    console.log(`mock 按 coverId 回 404 的次数: ${seen.cover404}`)

    console.log('\nR4 断言:')
    assert('mock 确实对坏 coverId 回了 404（地址是「解析成功但取不回来」）', seen.cover404 > 0, seen.cover404)
    assert('没有破图（complete 且 naturalWidth=0 的 <img> 为 0）', r4.brokenImgs === 0, r4.brokenImgs)
    assert('没有 src 为空 / 未捕获错误的 <img>', r4.pendingImgs === 0, r4.pendingImgs)
    assert('404 的那一行渲染为 .cover-placeholder 而不是 <img>', r4.row11HasPlaceholder === true && r4.row11HasImg === false, `placeholder=${r4.row11HasPlaceholder} img=${r4.row11HasImg}`)
    assert('占位块带 alt（aria-label 为曲名）', r4.row11PlaceholderLabel === r4.row11Title, r4.row11PlaceholderLabel)
    assert(`占位块 ${NULL_COVERS} = 无 coverId 的 ${NO_COVER_ID} + 404 回退的 ${MISSING_COVERS}；缩略图 ${IMG_COVERS}`,
      r4.coverPlaceholders === NULL_COVERS && r4.coverImgs === IMG_COVERS, `${r4.coverPlaceholders}/${r4.coverImgs}`)

    mkdirSync('probe-output', { recursive: true })
    const shotCover = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/library-cover-404.png', Buffer.from(shotCover.data, 'base64'))
    console.log('\n截图: probe-output/library-cover-404.png')

    await finishMode('封面取不回来时回退为占位块，没有破图')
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
  // R6：mock 服务端也在 127.0.0.1 上，只比 startsWith('http://127.0.0.1:') 区分不出
  // 「走了本地 relay」和「直连了 mock」。必须比到端口为止。
  // 用 URL.origin 精确比对而不是字符串前缀：relay 端口 12345 会误撞 mock 端口 1234 的前缀。
  const coverSrc = typeof p1.coverSrcSample === 'string' ? new URL(p1.coverSrcSample) : null
  assert('封面地址是 127.0.0.1 上的本地代理，且确实不是 mock 服务端（走了 relay 而非直连）',
    coverSrc !== null
      && coverSrc.hostname === '127.0.0.1'
      && coverSrc.origin !== mockOrigin
      && coverSrc.pathname.startsWith('/cover/')
      && coverSrc.searchParams.get('t') !== null,
    p1.coverSrcSample)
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

  // ---- R6：一直点到「加载更多」消失，把最后一页（1066 = 10×100 + 66）走完 ----
  // mock 故意用 1066 而不是 PAGE_SIZE 的整数倍，最后一页的边界以前从未被跑到。
  const totalPages = Math.ceil(TOTAL_TRACKS / PAGE_SIZE)
  console.log(`\n一直点到最后一页（共 ${totalPages} 页，末页应为 ${TOTAL_TRACKS % PAGE_SIZE} 行）:`)
  for (let p = 3; p <= totalPages; p++) {
    const before = await evaluate(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length`)
    await evaluate(ws, `document.querySelector('.load-more').click(); true`)
    const grew = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length > ${before}`, 20_000)
    console.log(`  第 ${p} 页: ${before} → ${await evaluate(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length`)} 行`)
    assert(`第 ${p} 页加载后行数增加`, grew === true)
    if (!grew) break
  }

  const atEnd = await waitFor(ws, `document.querySelector('.load-more') === null`, 20_000)
  assert('点到底后「加载更多」按钮消失', atEnd === true)

  const last = await evaluate(ws, `(() => {
    const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
    const titles = rows.map(r => r.querySelector('.track-title-text').textContent.trim())
    const indexes = rows.map(r => r.querySelector('.col-index').textContent.trim())
    return {
      rowCount: rows.length,
      firstTitle: titles[0],
      lastTitle: titles[titles.length - 1],
      lastIndex: indexes[indexes.length - 1],
      uniqueTitles: new Set(titles).size,
      uniqueIndexes: new Set(indexes).size,
      /* 序号由位置推出，天然连续；真正要钉的是「第 N 行就是第 N 首」，
         重复追加 / 漏页都会让它在某个位置错开。 */
      titleMatchesIndex: titles.every((t, i) => t === '测试曲目 ' + String(i + 1).padStart(4, '0')),
      count: document.querySelector('.view-count')?.textContent.trim() ?? null,
      loadMorePresent: document.querySelector('.load-more') !== null,
      coverImgs: document.querySelectorAll('img.cover').length,
      coverPlaceholders: document.querySelectorAll('.cover-placeholder').length,
      errorBox: document.querySelector('.view-error')?.textContent.trim() ?? null,
      banner: document.querySelector('.view-error-banner')?.textContent.trim() ?? null,
    }
  })()`)
  console.log(`\n最后一页快照:\n${JSON.stringify(last, null, 2)}`)
  console.log(`每页实际返回行数: ${JSON.stringify(seen.trackReturned)}`)

  console.log('\n最后一页断言:')
  assert(`行数等于总数 ${TOTAL_TRACKS}`, last.rowCount === TOTAL_TRACKS, last.rowCount)
  assert('页码序列为 1..' + totalPages, JSON.stringify(seen.trackPages) === JSON.stringify(Array.from({ length: totalPages }, (_, i) => i + 1)), seen.trackPages)
  assert('每次请求 size 都是 PAGE_SIZE', seen.trackSizes.every((s) => s === PAGE_SIZE) && seen.trackSizes.length === totalPages, seen.trackSizes)
  assert(`最后一页只返回 ${TOTAL_TRACKS % PAGE_SIZE} 行`, seen.trackReturned[seen.trackReturned.length - 1] === TOTAL_TRACKS % PAGE_SIZE, seen.trackReturned.slice(-3))
  assert('倒数第二页仍是满页（对照，证明末页是边界而不是提前截断）', seen.trackReturned[seen.trackReturned.length - 2] === PAGE_SIZE, seen.trackReturned.slice(-3))
  assert('「加载更多」按钮已隐藏', last.loadMorePresent === false)
  assert(`末行是第 ${TOTAL_TRACKS} 首`, last.lastTitle === `测试曲目 ${TOTAL_TRACKS}`, last.lastTitle)
  assert(`末行序号为 ${TOTAL_TRACKS}`, last.lastIndex === String(TOTAL_TRACKS), last.lastIndex)
  assert('没有重复标题（每首只出现一次）', last.uniqueTitles === last.rowCount, `${last.uniqueTitles}/${last.rowCount}`)
  assert('序号连续 1..N 且与数据一一对应（第 N 行就是第 N 首）', last.uniqueIndexes === last.rowCount && last.titleMatchesIndex === true, `${last.uniqueIndexes}/${last.rowCount} match=${last.titleMatchesIndex}`)
  assert('每行恰好一个封面元素（缩略图或占位块）', last.coverImgs + last.coverPlaceholders === last.rowCount, `${last.coverImgs}+${last.coverPlaceholders}`)
  assert('全程无错误框 / 无提示条', last.errorBox === null && last.banner === null, `${last.errorBox} | ${last.banner}`)

  const shot4 = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
  writeFileSync('probe-output/library-last-page.png', Buffer.from(shot4.data, 'base64'))
  console.log('\n截图: probe-output/library-last-page.png')

  console.log(`\nmock NAS 收到的请求: ${JSON.stringify({
    access_code_verify: seen.accessCode, login: seen.login, sys_config: seen.sysConfig,
    track_list: seen.trackList, static_cover: seen.cover,
  })}`)
  console.log(`track/list 的 page 参数: ${JSON.stringify(seen.trackPages)}`)
  console.log(`登录请求携带的 cookie: ${seen.cookie ?? '（无）'}`)

  assert('登录成功（无错误框）', hasError === null, hasError)
  assert(`track/list 被真实调用 ${totalPages} 次（每页一次）`, seen.trackList === totalPages, seen.trackList)
  assert('封面走的是 static/cover 路径', seen.cover > 0, seen.cover)

  ok = failures.length === 0
  console.log(`\n结论: ${ok ? '✅ 登录后曲目表按页渲染、翻页为追加、最后一页（1066 = 10×100 + 66）边界正确' : `❌ 有 ${failures.length} 条断言未通过: ${failures.join('; ')}`}`)
  process.exitCode = ok ? 0 : 1
} catch (err) {
  console.error('\n验证失败:', err.message)
  process.exitCode = 1
} finally {
  try { app.kill() } catch { /* 已退出 */ }
  await new Promise((r) => server.close(r))
}
