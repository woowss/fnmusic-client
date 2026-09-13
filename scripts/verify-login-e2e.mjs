#!/usr/bin/env node
/**
 * 端到端验证登录成功路径。
 *
 * 存在的理由：单测覆盖了各个模块，但**「填表 → 登录 → 切到主界面」这条主流程
 * 从未在真实渲染进程里跑通过**。之前只驱动过网络失败分支，
 * 于是「成功后会切换到已登录界面」这句始终只是推断。
 *
 * 做法：起一个本地 mock 飞牛服务端（实现 /access_code_verify、登录、/sys/config），
 * 用 --remote-debugging-port 启动真实应用，经 CDP 填表并提交，再读主界面文本。
 *
 * 不接触真实 NAS，不使用任何真实凭据。
 *
 * 用法： node scripts/verify-login-e2e.mjs
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { createHash } from 'node:crypto'

const CDP_PORT = 9223
const FAKE_CODE = 'test-access-code'
const FAKE_USER = 'testuser'
const FAKE_PASS = 'test-password'
const TOKEN = 'test-token-0123456789abcdef0123'
const SERVER_NAME = 'mock-nas'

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

const seen = { accessCode: 0, login: 0, sysConfig: 0, cookie: null }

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

function evaluate(wsUrl, expression, { awaitPromise = false, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => { ws.close(); reject(new Error('CDP 求值超时')) }, timeoutMs)
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise },
      }))
    })
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id !== 1) return
      clearTimeout(timer); ws.close()
      if (msg.result?.exceptionDetails) return reject(new Error(msg.result.exceptionDetails.text))
      resolve(msg.result?.result?.value)
    })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')) })
  })
}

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

let ok = false
try {
  const page = await findPage()
  if (!page) throw new Error('未找到页面目标')
  const ws = page.webSocketDebuggerUrl

  // 等 React 挂载
  await evaluate(ws, `(async () => {
    const d = Date.now() + 8000
    while (Date.now() < d) {
      if (document.querySelector('.login-card')) return true
      await new Promise(r => setTimeout(r, 100))
    }
    return false
  })()`, { awaitPromise: true })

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

  // 等主界面出现（登录表单消失）
  const transitioned = await evaluate(ws, `(async () => {
    const d = Date.now() + 12000
    while (Date.now() < d) {
      if (!document.querySelector('.login-card')) return true
      await new Promise(r => setTimeout(r, 100))
    }
    return false
  })()`, { awaitPromise: true })

  const after = await evaluate(ws, `document.body.innerText.trim()`)
  console.log(`\n登录后界面:\n${after.split('\n').map((l) => '  ' + l).join('\n')}`)

  const hasError = await evaluate(ws, `document.querySelector('.login-error')?.textContent ?? null`)
  console.log(`\n错误框: ${JSON.stringify(hasError)}`)
  console.log(`mock NAS 收到的请求: access_code_verify=${seen.accessCode} login=${seen.login} sys_config=${seen.sysConfig}`)
  console.log(`登录请求携带的 cookie: ${seen.cookie ?? '（无）'}`)

  ok = transitioned === true
    && after.includes(FAKE_USER)
    && after.includes(SERVER_NAME)
    && hasError === null
    && seen.login >= 1

  console.log(`\n结论: ${ok ? '✅ 登录成功后确实切换到了主界面' : '❌ 未观察到预期的切换'}`)
  process.exitCode = ok ? 0 : 1
} catch (err) {
  console.error('\n验证失败:', err.message)
  process.exitCode = 1
} finally {
  try { app.kill() } catch { /* 已退出 */ }
  await new Promise((r) => server.close(r))
}
