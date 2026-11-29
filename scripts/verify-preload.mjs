#!/usr/bin/env node
/**
 * 运行时验证 preload 是否真的挂上了 window.fnmusic。
 *
 * 存在的理由：preload 路径写错时 Electron **不一定**报错，
 * 表现是窗口正常打开、但 window.fnmusic 是 undefined，
 * 所有 IPC 调用静默失效——在 UI 上和「功能还没写」长得一模一样。
 * 因此不能靠「没报错」推断，必须直接问渲染进程。
 *
 * 做法：用 --remote-debugging-port 启动真实应用，经 CDP 在渲染上下文里求值。
 * 这是被测应用本尊，不是复制一份窗口配置的仿制品。
 *
 * 用法： node scripts/verify-preload.mjs
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

const PORT = 9222
const ELECTRON = process.platform === 'win32'
  ? 'node_modules/electron/dist/electron.exe'
  : 'node_modules/.bin/electron'

// harness 注入了 ELECTRON_RUN_AS_NODE=1，会让 electron 退化成普通 Node
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(ELECTRON, ['.', `--remote-debugging-port=${PORT}`], {
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
})

let stderr = ''
child.stderr.on('data', (d) => { stderr += String(d) })

function cleanup() {
  try { child.kill() } catch { /* 已退出 */ }
}

async function findPageTarget() {
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`)
      const targets = await res.json()
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) return page
    } catch {
      // 还没起来
    }
  }
  return null
}

/** 在页面的渲染上下文里求值 */
function evaluate(wsUrl, expression, { awaitPromise = false, timeoutMs = 12_000 } = {}) {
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
      clearTimeout(timer)
      ws.close()
      if (msg.result?.exceptionDetails) {
        reject(new Error(msg.result.exceptionDetails.text))
        return
      }
      resolve(msg.result?.result?.value)
    })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')) })
  })
}

try {
  const target = await findPageTarget()
  if (!target) throw new Error('未找到可调试的页面目标')

  // 等到渲染真正完成再求值。
  // 页面目标一出现就求值会读到空 title / 空 body——那不代表构建坏了，
  // 只是 React 还没挂载。这个假阴性会让人去查根本不存在的问题。
  const ready = await evaluate(
    target.webSocketDebuggerUrl,
    `(async () => {
       const deadline = Date.now() + 8000
       while (Date.now() < deadline) {
         if (document.readyState === 'complete' && document.body && document.body.innerText.trim() !== '') {
           return true
         }
         await new Promise((r) => setTimeout(r, 100))
       }
       return false
     })()`,
    { awaitPromise: true }
  )
  if (ready !== true) {
    console.error('\n⚠️ 渲染在 8 秒内未完成，以下结果可能不完整')
  }

  const checks = {
    'typeof window.fnmusic': 'typeof window.fnmusic',
    'window.fnmusic 的键': 'Object.keys(window.fnmusic ?? {})',
    'document.title': 'document.title',
    '页面渲染文本': 'document.body.innerText.trim()',
  }

  const results = {}
  for (const [label, expr] of Object.entries(checks)) {
    results[label] = await evaluate(target.webSocketDebuggerUrl, expr)
  }

  console.log('\n=== preload 运行时验证 ===')
  for (const [k, v] of Object.entries(results)) {
    console.log(`  ${k}: ${JSON.stringify(v)}`)
  }

  const ok = results['typeof window.fnmusic'] === 'object'
  console.log(`\n结论: ${ok ? '✅ preload 已挂载' : '❌ window.fnmusic 未挂载——preload 路径或加载有问题'}`)
  process.exitCode = ok ? 0 : 1
} catch (err) {
  console.error('\n验证失败:', err.message)
  if (stderr.trim()) console.error('electron stderr:\n' + stderr.trim().split('\n').slice(-15).join('\n'))
  process.exitCode = 1
} finally {
  cleanup()
}
