#!/usr/bin/env node
/**
 * Phase 0 — 飞牛音乐 API 契约验证探针 v2
 *
 * v1 的教训：
 *   - 访问码端点 {origin}/access_code_verify 在【根路径】，不在应用前缀下
 *   - API 基址是 {origin}{prefix}/api/v1，不能重复拼接 prefix
 *
 * v2 策略：不猜路径，改为自动发现 —— 拉取音乐 App 自己的前端 JS，
 * 从中提取真实 API 路径线索，再用候选基址逐一验证，谁返回 JSON 就是谁。
 *
 * 用法：  node scripts/probe.mjs
 * 输出：  终端摘要（可复制）+ probe-output/raw.json（已 gitignore，含完整响应头）
 *
 * 安全：  凭据仅存内存，不落盘；token / cookie 输出前一律脱敏。
 */

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0' // 自签证书，仅本进程

import readline from 'node:readline/promises'
import readlineCb from 'node:readline'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const OUT_DIR = path.join(process.cwd(), 'probe-output')

const sha256hex = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')
const b64utf8 = (s) => Buffer.from(s, 'utf8').toString('base64')
const makeDeviceId = () => crypto.randomBytes(16).toString('hex')

const SECRET_KEYS = /token|secret|password|passwd|auth|session|cookie/i

function redact(value, depth = 0) {
  if (depth > 8) return '[深]'
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEYS.test(k) && (typeof v === 'string' || typeof v === 'number')) {
      out[k] = `<${String(v).length}字符已脱敏>`
    } else {
      out[k] = redact(v, depth + 1)
    }
  }
  return out
}

function shape(value, depth = 0, maxDepth = 4) {
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    if (!value.length) return '[]'
    return depth >= maxDepth ? `[${value.length} 项]` : `[${value.length} 项] ${shape(value[0], depth + 1, maxDepth)}`
  }
  if (typeof value !== 'object') {
    if (typeof value === 'string') return `"${value.length > 40 ? value.slice(0, 40) + '…' : value}"`
    return `${typeof value}(${value})`
  }
  if (depth >= maxDepth) return '{…}'
  return `{ ${Object.keys(value).map((k) => `${k}: ${shape(value[k], depth + 1, maxDepth)}`).join(', ')} }`
}

/**
 * 隐藏输入的密码提示。
 * 用 readline 覆写 _writeToOutput 抑制回显，避免裸控制字符处理。
 */
function promptHidden(query) {
  return new Promise((resolve, reject) => {
    const rl = readlineCb.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    })
    if (!process.stdin.isTTY) {
      rl.close()
      reject(new Error('需要 TTY 才能安全输入密码，请在真实终端中运行'))
      return
    }
    const original = rl._writeToOutput.bind(rl)
    let muted = false
    rl._writeToOutput = function (s) {
      if (muted) {
        if (/[\r\n]/.test(s)) rl.output.write('\n')
        return
      }
      original(s)
    }
    rl.question(query, (answer) => {
      rl.close()
      resolve(answer)
    })
    // question() 已同步写出提示语，此后抑制回显
    muted = true
  })
}

class Client {
  constructor(origin, accessCode) {
    this.origin = origin.replace(/\/+$/, '')
    this.accessCode = accessCode
    this.cookies = new Map()
    this.authHeader = {} // 鉴权头，登录后由探测流程设置
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  async req(method, urlPath, { body, headers = {}, raw = false } = {}) {
    const url = urlPath.startsWith('http') ? urlPath : `${this.origin}${urlPath}`
    const h = {
      'x-access-code': b64utf8(this.accessCode),
      'x-access-source': 'app',
      ...this.authHeader,
      ...headers,
    }
    const cookie = this.cookieHeader()
    if (cookie) h['Cookie'] = cookie

    let payload
    if (body !== undefined) {
      payload = JSON.stringify(body)
      h['Content-Type'] = 'application/json'
    }

    const t0 = Date.now()
    let res
    try {
      res = await fetch(url, { method, headers: h, body: payload, redirect: 'manual' })
    } catch (err) {
      return { url, method, error: String(err?.cause?.code || err.message), ms: Date.now() - t0 }
    }

    const setCookie = res.headers.getSetCookie?.() ?? []
    for (const c of setCookie) {
      const [pair] = c.split(';')
      const i = pair.indexOf('=')
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim())
    }
    const allHeaders = {}
    res.headers.forEach((v, k) => (allHeaders[k] = v))

    const base = {
      url,
      method,
      status: res.status,
      contentType: allHeaders['content-type'] || '',
      ms: Date.now() - t0,
      safeCodeChallenge: allHeaders['x-trim-safe-code-challenge'] || null,
      location: allHeaders['location'] || null,
      acceptRanges: allHeaders['accept-ranges'] || null,
      contentRange: allHeaders['content-range'] || null,
      setCookieCount: setCookie.length,
      headers: allHeaders,
    }

    if (raw) {
      const buf = Buffer.from(await res.arrayBuffer())
      return { ...base, bytes: buf.length, magic: buf.subarray(0, 12).toString('hex') }
    }

    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      /* 非 JSON */
    }
    const safe = json === null ? null : redact(json)

    return {
      ...base,
      bytes: Buffer.byteLength(text),
      json: safe,
      rawJson: json, // 未脱敏，供内部取 token 用；dump 时会剥离，不进任何输出
      shape: safe !== null ? shape(safe) : null,
      isHtml: /^\s*(<!doctype html|<html)/i.test(text),
      text, // 供资源提取与线索搜索使用；dump 时会剥离
      textHead: safe !== null ? undefined : text.slice(0, 160),
    }
  }
}

// ---------- 自动发现 ----------

function extractAssets(html, baseUrl) {
  const urls = new Set()
  for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) urls.add(m[1])
  for (const m of html.matchAll(/<link[^>]+href=["']([^"']+)["']/gi)) urls.add(m[1])
  return [...urls]
    .map((u) => {
      try {
        return new URL(u, baseUrl).href
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

function extractApiHints(js) {
  const hints = new Set()
  const patterns = [
    /["'`](\/[A-Za-z0-9_\-/]*api\/v\d+[A-Za-z0-9_\-/]*)["'`]/g,
    /["'`](\/music\/[A-Za-z0-9_\-/]{0,60})["'`]/g,
    /baseURL\s*[:=]\s*["'`]([^"'`]{1,80})["'`]/g,
  ]
  for (const re of patterns) {
    for (const m of js.matchAll(re)) hints.add(m[1])
  }
  return [...hints].slice(0, 60)
}

// ---------- 主流程 ----------

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  console.log('\n=== 飞牛音乐 API 契约验证探针 v2 ===\n')

  const origin = (await rl.question('站点源 [https://192.168.0.106:11026]: ')).trim()
    || 'https://192.168.0.106:11026'
  const prefix = (await rl.question('音乐应用前缀 [/music]: ')).trim() || '/music'
  const accessCode = (await rl.question('访问码（安全码）: ')).trim()
  const username = (await rl.question('飞牛音乐 用户名: ')).trim()
  rl.close()
  const password = await promptHidden('飞牛音乐 密码（输入时不显示）: ')

  if (!accessCode || !username || !password) {
    console.error('\n访问码 / 用户名 / 密码 均为必填。')
    process.exit(1)
  }

  const originClean = origin.replace(/\/+$/, '')
  const prefixClean = '/' + prefix.replace(/^\/+|\/+$/g, '')
  const client = new Client(originClean, accessCode)
  const results = {
    origin: originClean,
    prefix: prefixClean,
    startedAt: new Date().toISOString(),
    steps: {},
  }

  const step = async (name, fn) => {
    process.stdout.write(`  → ${name} ... `)
    const r = await fn()
    results.steps[name] = r
    if (r.error) console.log(`网络错误 ${r.error}`)
    else {
      const chal = r.safeCodeChallenge ? ` [安全码挑战:${r.safeCodeChallenge}]` : ''
      console.log(`HTTP ${r.status} ${String(r.contentType).split(';')[0]}${chal}`)
    }
    return r
  }

  // --- 1. 访问码（根路径） ---
  console.log('\n--- 1. 访问码校验（根路径）---')
  const verify = await step('1.access_code_verify', () => client.req('GET', '/access_code_verify', { raw: true }))
  results.accessCodePassed = !verify.error && verify.status >= 200 && verify.status < 300
  console.log(`  结论：${results.accessCodePassed ? '✅ 通过' : '❌ 未通过（HTTP ' + verify.status + '）'}`)
  console.log(`  通过后 cookie：${[...client.cookies.keys()].join(', ') || '（无）'}`)

  if (!results.accessCodePassed) {
    console.log('\n访问码未通过，后续无意义。401/403/429 = 访问码错误。')
    dump(results)
    printSummary(results)
    return
  }

  // --- 2. 自动发现 API 基址 ---
  console.log('\n--- 2. 自动发现 API 基址 ---')
  const appUrl = `${originClean}${prefixClean}/`
  const appPage = await step('2.app_index', () => client.req('GET', `${prefixClean}/`))
  results.appIndexIsHtml = !!appPage.isHtml
  results.appIndexBytes = appPage.bytes

  const assets = appPage.isHtml && appPage.text ? extractAssets(appPage.text, appUrl) : []
  results.discoveredAssets = assets.slice(0, 20)

  const hints = new Set()
  for (const a of assets.slice(0, 12)) {
    if (!/\.js(\?|$)/i.test(a)) continue
    const js = await step(`2.js ${a.split('/').pop().slice(0, 26)}`, () => client.req('GET', a))
    if (!js.text || js.isHtml) continue
    for (const hint of extractApiHints(js.text)) hints.add(hint)
  }
  results.discoveredApiHints = [...hints]
  if (hints.size) console.log(`  前端线索：${[...hints].slice(0, 12).join(' | ')}`)

  // --- 3. 候选基址定位 ---
  console.log('\n--- 3. 定位 API 基址 ---')
  const candidates = [
    `${prefixClean}/api/v1`,
    '/api/v1',
    `${prefixClean}/music/api/v1`,
  ].filter((v, i, a) => a.indexOf(v) === i)

  results.apiBaseCandidates = {}
  let apiBase = null
  // 注意：/health 在飞牛音乐上【不存在】，会落到 SPA 兜底页，不能做探测锚点。
  // 改用确定存在的 /track/list —— 未登录时会返回 {"code":99999,"msg":"INVALID TOKEN"}，
  // 只要能拿到含 code 的 JSON，就证明该基址命中了真实后端。
  for (const c of candidates) {
    const r = await step(`3.${c}`, () => client.req('GET', `${c}/track/list?page=1&size=1`))
    results.apiBaseCandidates[c] = {
      status: r.status,
      contentType: r.contentType,
      isHtml: !!r.isHtml,
      shape: r.shape,
      textHead: r.textHead,
    }
    if (!apiBase && r.json && typeof r.json === 'object' && 'code' in r.json) apiBase = c
  }
  if (!apiBase) {
    for (const c of candidates) {
      const info = results.apiBaseCandidates[c]
      if (info && !info.isHtml && /json/i.test(info.contentType || '')) {
        apiBase = c
        break
      }
    }
  }
  results.apiBase = apiBase
  console.log(`  结论：${apiBase ? '✅ ' + apiBase : '❌ 未定位到'}`)

  if (!apiBase) {
    dump(results)
    printSummary(results)
    return
  }

  // --- 4. 登录 ---
  console.log('\n--- 4. 登录 ---')
  const deviceId = makeDeviceId()
  results.deviceIdUsed = deviceId
  const login = await step('4.password-login', () =>
    client.req('POST', `${apiBase}/user/password-login`, {
      body: { username, password: sha256hex(password), deviceId },
    }))
  results.loginShape = login.shape
  results.loginOK = !!(login.rawJson && login.rawJson.code === 0)

  // token 在 JSON body 里（data.userToken），不是 Set-Cookie —— 必须手动取出并应用
  const tokenData = login.rawJson?.data || {}
  const token = tokenData.userToken || tokenData.token || tokenData.accessToken
  results.tokenFieldName = tokenData.userToken
    ? 'userToken'
    : tokenData.token
      ? 'token'
      : tokenData.accessToken
        ? 'accessToken'
        : null
  results.tokenLength = token ? String(token).length : 0

  if (!results.loginOK || !token) {
    console.log(`  ⚠️ 登录未成功或未取到 token，跳过后续鉴权探测`)
    dump(results)
    printSummary(results)
    return
  }
  console.log(`  token 字段 = data.${results.tokenFieldName}（${results.tokenLength} 字符）`)

  // --- 4b. 应用 token，自动探测哪种鉴权方式有效 ---
  console.log('\n--- 4b. 鉴权方式探测 ---')
  // 注意：只清 token 相关 cookie，绝不能 clear() ——
  // os-access-code 是访问码放行凭据，清掉会导致后续请求被网关拦截。
  const dropTokenCookies = () => {
    client.cookies.delete('music-token')
    client.cookies.delete('token')
    client.authHeader = {}
  }
  const strategies = [
    { name: 'Cookie music-token', apply: () => { dropTokenCookies(); client.cookies.set('music-token', token) } },
    { name: 'Cookie token', apply: () => { dropTokenCookies(); client.cookies.set('token', token) } },
    { name: 'Bearer', apply: () => { dropTokenCookies(); client.authHeader = { Authorization: `Bearer ${token}` } } },
    { name: 'X-API-Key', apply: () => { dropTokenCookies(); client.authHeader = { 'X-API-Key': token } } },
  ]
  let chosenAuth = null
  for (const s of strategies) {
    s.apply()
    const r = await step(`4b.${s.name}`, () => client.req('GET', `${apiBase}/user/me`))
    if (r.rawJson && r.rawJson.code === 0) {
      chosenAuth = s.name
      break
    }
  }
  results.chosenAuth = chosenAuth
  results.userMeShape = results.steps[`4b.${chosenAuth}`]?.shape
  console.log(`  鉴权结论：${chosenAuth ? '✅ ' + chosenAuth : '❌ 四种方式全部失败'}`)

  if (!chosenAuth) {
    dump(results)
    printSummary(results)
    return
  }

  // --- 5. 端点探测 ---
  console.log('\n--- 5. 端点探测 ---')
  // 端点取自官方前端的路由表（82 条映射的权威子集），非逆向猜测。
  // 注意 /health 不存在，不要加回来。
  const probes = [
    ['sys.config', 'GET', '/sys/config'],
    ['settings.server', 'GET', '/settings/server'],
    ['settings.user', 'GET', '/settings/user'],
    ['initialization.state', 'GET', '/initialization/state'],
    ['user.me', 'GET', '/user/me'],
    ['user.list', 'GET', '/user/list'],
    ['track.list', 'GET', '/track/list?page=1&size=3'],
    ['album.list', 'GET', '/album/list?page=1&size=3'],
    ['artist.list', 'GET', '/artist/list?page=1&size=3'],
    ['artist.listAll', 'GET', '/artist/list-all'],
    ['genre.list', 'GET', '/genre/list'],
    ['playlist.list', 'GET', '/playlist/list?page=1&size=3'],
    ['favorite.list', 'GET', '/favorite-track/list?page=1&size=3'],
    ['playhistory.list', 'GET', '/play-history/list?page=1&size=3'],
    ['search.track', 'GET', '/search/track?keyword=love&page=1&size=3'],
    ['search.suggest', 'GET', '/search/suggest?keyword=love'],
    ['sharedlib.list', 'GET', '/shared-library/list'],
    ['task.list', 'GET', '/task/list'],
  ]
  for (const [name, method, p] of probes) {
    await step(`5.${name}`, () => client.req(method, `${apiBase}${p}`))
  }

  // --- 6. 依赖真实 guid 的端点 ---
  const first = results.steps['5.track.list']?.json?.data?.list?.[0]
  const guid = first?.guid || first?.trackGUID
  results.firstTrackKeys = first ? Object.keys(first) : null
  results.sampleGUID = guid ? `${guid.slice(0, 6)}…(${guid.length})` : null

  if (guid) {
    console.log('\n--- 6. 依赖 guid 的端点 ---')
    await step('6.track.metadata', () => client.req('GET', `${apiBase}/track/metadata?guid=${guid}`))
    await step('6.track.detail', () => client.req('GET', `${apiBase}/track/detail?guid=${guid}`))
    // 歌词参数名有两种说法，都试一遍，以实际返回为准
    await step('6.lyric.list.trackGUID', () => client.req('GET', `${apiBase}/lyric/list?trackGUID=${guid}`))
    await step('6.lyric.list.guid', () => client.req('GET', `${apiBase}/lyric/list?guid=${guid}`))

    const coverId = first?.coverId || first?.album?.coverId
    if (coverId) {
      results.sampleCoverId = String(coverId).replace(/[0-9a-f]{8,}/i, '…')
      await step('6.static.cover', () =>
        client.req('GET', `${apiBase}/static/cover?coverId=${encodeURIComponent(coverId)}`, { raw: true }))
    }

    console.log('\n--- 7. 音频流 / Range 支持 ---')
    await step('7.stream.range', () =>
      client.req('GET', `${apiBase}/track/stream?guid=${guid}`, {
        raw: true,
        headers: { Range: 'bytes=0-1023' },
      }))

    await step('7.transcode', () =>
      client.req('POST', `${apiBase}/track/transcode`, {
        body: { guid, output: { codec: 'mp3', channel: 2, bitrate: 320 } },
      }))
  }

  results.finishedAt = new Date().toISOString()
  dump(results)
  printSummary(results)
}

/** 落盘时剥离体积大且无诊断价值的正文字段 */
function dump(results) {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const STRIP = new Set(['text', 'rawJson'])
  const slim = JSON.parse(JSON.stringify(results, (k, v) => (STRIP.has(k) ? undefined : v)))
  const file = path.join(OUT_DIR, 'raw.json')
  fs.writeFileSync(file, JSON.stringify(slim, null, 2), 'utf8')
  console.log(`\n完整结果：${file}`)
}

function printSummary(results) {
  console.log('\n\n================ 摘要（整段复制给 Claude）================\n')
  console.log(`origin=${results.origin}  prefix=${results.prefix}`)
  console.log(`访问码通过=${results.accessCodePassed}  API基址=${results.apiBase}  登录成功=${results.loginOK}`)
  console.log(`token字段=data.${results.tokenFieldName}(${results.tokenLength}字符)  有效鉴权方式=${results.chosenAuth}`)
  if (results.discoveredApiHints?.length) console.log(`前端路径线索: ${results.discoveredApiHints.join(' | ')}`)
  if (results.firstTrackKeys) console.log(`曲目字段: ${results.firstTrackKeys.join(', ')}`)
  if (results.sampleGUID) console.log(`样本GUID: ${results.sampleGUID}`)
  console.log('')
  for (const [name, r] of Object.entries(results.steps)) {
    console.log(`### ${name}`)
    console.log(`  ${r.method} ${r.url}`)
    console.log(`  HTTP ${r.status} ${r.contentType} ${r.ms}ms${r.error ? ' ERR=' + r.error : ''}`)
    if (r.safeCodeChallenge) console.log(`  X-Trim-Safe-Code-Challenge: ${r.safeCodeChallenge}`)
    if (r.location) console.log(`  Location: ${r.location}`)
    if (r.acceptRanges) console.log(`  Accept-Ranges: ${r.acceptRanges}`)
    if (r.contentRange) console.log(`  Content-Range: ${r.contentRange}`)
    if (r.setCookieCount) console.log(`  Set-Cookie: ${r.setCookieCount} 条`)
    if (r.bytes !== undefined) console.log(`  字节数: ${r.bytes}${r.magic ? ' magic=' + r.magic : ''}`)
    if (r.shape) console.log(`  形状: ${r.shape}`)
    if (r.textHead) console.log(`  非JSON开头: ${r.textHead}`)
    console.log('')
  }
  console.log('================ 摘要结束 ================\n')
}

main().catch((e) => {
  console.error('\n探针异常：', e)
  process.exit(1)
})
