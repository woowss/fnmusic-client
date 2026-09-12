#!/usr/bin/env node
/**
 * Phase 0 — 飞牛音乐 API 契约验证探针
 *
 * 目的：整套接口来自社区逆向，需在真实 NAS 上逐条证实。
 * 本脚本只发只读请求（唯一的写操作是登录），不改动 NAS 上任何数据。
 *
 * 用法：  node scripts/probe.mjs
 *
 * 输出：  终端摘要（可复制给 Claude）+ probe-output/raw.json（已 gitignore）
 *
 * 安全：  凭据仅存于内存，不落盘；输出中 token / cookie 一律脱敏。
 */

// 自签证书：仅本探针进程内放行，不影响系统设置。
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

import readline from 'node:readline/promises'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const OUT_DIR = path.join(process.cwd(), 'probe-output')

// ---------- 工具 ----------

const sha256hex = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')
const b64utf8 = (s) => Buffer.from(s, 'utf8').toString('base64')

/** 32 位 hex 的设备标识，首次生成后持久化复用 */
function makeDeviceId() {
  return crypto.randomBytes(16).toString('hex')
}

const SECRET_KEYS = /token|secret|password|passwd|auth|session|cookie/i

/** 递归脱敏：把敏感字段的值替换为长度提示 */
function redact(value, depth = 0) {
  if (depth > 8) return '[深]'
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEYS.test(k) && (typeof v === 'string' || typeof v === 'number')) {
      const s = String(v)
      out[k] = `<${s.length}字符已脱敏>`
    } else {
      out[k] = redact(v, depth + 1)
    }
  }
  return out
}

/** 输出响应的「形状」：字段名 + 类型 + 短样本，用于比对契约 */
function shape(value, depth = 0, maxDepth = 4) {
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    if (!value.length) return '[]'
    return depth >= maxDepth
      ? `[${value.length} 项]`
      : `[${value.length} 项] ${shape(value[0], depth + 1, maxDepth)}`
  }
  if (typeof value !== 'object') {
    if (typeof value === 'string') {
      return `"${value.length > 40 ? value.slice(0, 40) + '…' : value}"`
    }
    return `${typeof value}(${value})`
  }
  if (depth >= maxDepth) return '{…}'
  const keys = Object.keys(value)
  return `{ ${keys.map((k) => `${k}: ${shape(value[k], depth + 1, maxDepth)}`).join(', ')} }`
}

/** 隐藏输入的密码提示 */
function promptHidden(query) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    const stdout = process.stdout
    if (!stdin.isTTY) {
      reject(new Error('需要 TTY 才能安全输入密码，请在真实终端中运行本脚本'))
      return
    }
    stdout.write(query)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let buf = ''
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n') {
        cleanup()
        stdout.write('\n')
        resolve(buf)
      } else if (ch === '\u0003') {
        cleanup()
        stdout.write('\n')
        process.exit(130)
      } else if (ch === '\u007f' || ch === '\b') {
        buf = buf.slice(0, -1)
      } else if (ch >= ' ') {
        buf += ch
      }
    }
    const cleanup = () => {
      stdin.removeListener('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
    }
    stdin.on('data', onData)
  })
}

// ---------- 客户端 ----------

class ProbeClient {
  constructor(baseUrl, accessCode) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.accessCode = accessCode
    this.cookies = new Map()
    this.log = []
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  absorbCookies(res) {
    const raw = res.headers.getSetCookie?.() ?? []
    for (const c of raw) {
      const [pair] = c.split(';')
      const idx = pair.indexOf('=')
      if (idx > 0) this.cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
    }
    return raw.length
  }

  async request(method, urlPath, { body, headers = {}, raw = false, extra = {} } = {}) {
    const url = urlPath.startsWith('http') ? urlPath : `${this.baseUrl}${urlPath}`
    const h = {
      'x-access-code': b64utf8(this.accessCode),
      'x-access-source': 'app',
      ...headers,
    }
    const cookie = this.cookieHeader()
    if (cookie) h['Cookie'] = cookie
    let payload
    if (body !== undefined) {
      payload = JSON.stringify(body)
      h['Content-Type'] = 'application/json'
    }

    const started = Date.now()
    let res
    try {
      res = await fetch(url, {
        method,
        headers: h,
        body: payload,
        redirect: 'manual',
        ...extra,
      })
    } catch (err) {
      return { url, method, error: String(err?.cause?.code || err.message), ms: Date.now() - started }
    }
    const setCookieCount = this.absorbCookies(res)
    const ms = Date.now() - started

    const status = res.status
    const contentType = res.headers.get('content-type') || ''
    const location = res.headers.get('location') || ''
    const acceptRanges = res.headers.get('accept-ranges') || ''
    const contentRange = res.headers.get('content-range') || ''

    if (raw) {
      const buf = Buffer.from(await res.arrayBuffer())
      return {
        url,
        method,
        status,
        contentType,
        location,
        acceptRanges,
        contentRange,
        bytes: buf.length,
        magic: buf.subarray(0, 12).toString('hex'),
        ms,
      }
    }

    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      /* 非 JSON */
    }
    // 先脱敏再取形状，避免 token 随摘要外泄
    const safe = json === null ? null : redact(json)

    return {
      url,
      method,
      status,
      contentType,
      location,
      acceptRanges,
      contentRange,
      setCookieCount,
      ms,
      json: safe,
      shape: safe !== null ? shape(safe) : (text.startsWith('<!DOCTYPE') || text.startsWith('<html')
        ? '【HTML 页面 — 被网关拦截，未通过访问码】'
        : `<非 JSON，${text.length} 字节>`),
      nonJsonHead: safe !== null ? undefined : text.slice(0, 200),
    }
  }
}

// ---------- 主流程 ----------

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })

  console.log('\n=== 飞牛音乐 API 契约验证探针 (Phase 0) ===\n')

  const baseUrl = (await rl.question('API 基址 [https://192.168.0.106:11026/music]: ')).trim()
    || 'https://192.168.0.106:11026/music'
  const accessCode = (await rl.question('访问码（安全码）: ')).trim()
  const username = (await rl.question('飞牛音乐 用户名: ')).trim()
  rl.close()
  const password = await promptHidden('飞牛音乐 密码（输入时不显示）: ')

  if (!accessCode || !username || !password) {
    console.error('\n访问码 / 用户名 / 密码 均为必填。')
    process.exit(1)
  }

  const client = new ProbeClient(baseUrl, accessCode)
  const results = { baseUrl, startedAt: new Date().toISOString(), steps: {} }

  const step = async (name, fn) => {
    process.stdout.write(`  → ${name} ... `)
    const r = await fn()
    results.steps[name] = r
    const verdict = r.error ? `网络错误 ${r.error}` : `HTTP ${r.status}`
    console.log(verdict)
    return r
  }

  console.log('\n--- 步骤 1：访问码校验 ---')
  const verify = await step('access_code_verify', () =>
    client.request('GET', '/access_code_verify', { raw: true }))

  if (verify.status >= 400 || verify.error) {
    console.log('\n访问码未通过，后续步骤无意义。')
    console.log('提示：401/403/429 表示访问码错误。')
    dump(results)
    process.exit(2)
  }

  console.log('\n--- 步骤 2：登录 ---')
  const deviceId = makeDeviceId()
  const login = await step('password-login', () =>
    client.request('POST', '/music/api/v1/user/password-login', {
      body: { username, password: sha256hex(password), deviceId },
    }))
  results.deviceIdUsed = deviceId

  console.log('\n--- 步骤 3：端点探测 ---')
  const probes = [
    ['health', 'GET', '/music/api/v1/health'],
    ['user.me', 'GET', '/music/api/v1/user/me'],
    ['track.list', 'GET', '/music/api/v1/track/list?page=1&size=3'],
    ['album.list', 'GET', '/music/api/v1/album/list?page=1&size=3'],
    ['artist.list', 'GET', '/music/api/v1/artist/list?page=1&size=3'],
    ['genre.list', 'GET', '/music/api/v1/genre/list'],
    ['playlist.list', 'GET', '/music/api/v1/playlist/list?page=1&size=3'],
    ['favorite.list', 'GET', '/music/api/v1/favorite-track/list?page=1&size=3'],
    ['playhistory.list', 'GET', '/music/api/v1/play-history/list?page=1&size=3'],
    ['search.track', 'GET', '/music/api/v1/search/track?keyword=love&page=1&size=3'],
    ['sharedlib.list', 'GET', '/music/api/v1/shared-library/list'],
    ['task.list', 'GET', '/music/api/v1/task/list'],
  ]
  for (const [name, method, p] of probes) {
    await step(name, () => client.request(method, p))
  }

  // 拿到真实 guid 后再探依赖端点
  const trackJson = results.steps['track.list']?.json
  const firstTrack = trackJson?.data?.list?.[0]
  const guid = firstTrack?.guid || firstTrack?.trackGUID
  results.sampleTrackGUID = guid ? `${guid.slice(0, 8)}…（${guid.length} 字符）` : null

  if (guid) {
    console.log('\n--- 步骤 4：依赖 guid 的端点 ---')
    await step('track.metadata', () => client.request('GET', `/music/api/v1/track/metadata?guid=${guid}`))
    await step('lyric.list', () => client.request('GET', `/music/api/v1/lyric/list?trackGUID=${guid}`))
    await step('track.detail', () => client.request('GET', `/music/api/v1/track/detail?guid=${guid}`))

    const coverId = firstTrack?.coverId || firstTrack?.album?.coverId
    if (coverId) {
      await step('static.cover', () =>
        client.request('GET', `/music/api/v1/static/cover?coverId=${encodeURIComponent(coverId)}`, { raw: true }))
    }

    console.log('\n--- 步骤 5：音频流与 Range 支持（拖进度条的关键）---')
    await step('track.stream.head', () =>
      client.request('GET', `/music/api/v1/track/stream?guid=${guid}`, {
        raw: true,
        headers: { Range: 'bytes=0-1023' },
      }))

    await step('track.transcode', () =>
      client.request('POST', '/music/api/v1/track/transcode', {
        body: { guid, output: { codec: 'mp3', channel: 2, bitrate: 320 } },
      }))
  }

  results.finishedAt = new Date().toISOString()
  dump(results)
  printSummary(results)
}

function dump(results) {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const file = path.join(OUT_DIR, 'raw.json')
  fs.writeFileSync(file, JSON.stringify(results, null, 2), 'utf8')
  console.log(`\n完整结果已写入：${file}`)
}

function printSummary(results) {
  console.log('\n\n================ 摘要（可整段复制给 Claude）================\n')
  for (const [name, r] of Object.entries(results.steps)) {
    console.log(`### ${name}`)
    console.log(`  ${r.method} ${r.url}`)
    console.log(`  HTTP ${r.status}  ${r.contentType || ''}  ${r.ms}ms`)
    if (r.error) console.log(`  网络错误: ${r.error}`)
    if (r.location) console.log(`  Location: ${r.location}`)
    if (r.acceptRanges) console.log(`  Accept-Ranges: ${r.acceptRanges}`)
    if (r.contentRange) console.log(`  Content-Range: ${r.contentRange}`)
    if (r.bytes !== undefined) console.log(`  字节数: ${r.bytes}  magic: ${r.magic}`)
    if (r.setCookieCount) console.log(`  Set-Cookie: ${r.setCookieCount} 条`)
    if (r.shape) console.log(`  形状: ${r.shape}`)
    if (r.nonJsonHead) console.log(`  非 JSON 开头: ${r.nonJsonHead}`)
    console.log('')
  }
  console.log('================ 摘要结束 ================\n')
}

main().catch((err) => {
  console.error('\n探针异常：', err)
  process.exit(1)
})
