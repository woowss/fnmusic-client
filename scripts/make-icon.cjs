/**
 * 生成应用图标：build/icon.ico（多尺寸）+ build/icon.png（256）。
 *
 * 为什么要单独一个脚本、还要借 Electron 的渲染进程来画：
 * 图标必须和界面里的品牌块**一模一样**（Sidebar.tsx 里那个圆角红方块 + 白色音符）。
 * 用图像库另画一遍，等于把「官方 logo」实现两遍——迟早对不上。这里把那条 path
 * 原样交给 Chromium 的 Path2D 去填充，渐变也交给它的 canvas 渐变，
 * 于是图标就是界面那块 logo 的放大版，不靠任何近似。
 *
 * 运行：node_modules/electron/dist/electron.exe scripts/make-icon.cjs
 *
 * ICO 里嵌的是 PNG（Vista 起支持，Win10 渲染没问题）。exe 资源那一步由
 * electron-builder 用 rcedit 把整个 .ico 塞进去，它只要求有 256 那一档。
 */
const { app, BrowserWindow } = require('electron')
const { mkdirSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')

// 16/24/32 是任务栏与资源管理器列表视图，48/64 是中图标，128/256 是大图标与安装器
const SIZES = [16, 24, 32, 48, 64, 128, 256]

/** 与 Sidebar.tsx 的 BrandLogo 逐字相同 */
const NOTE_D = 'M6.2 12.3a2 2 0 1 1-1.3-1.9V4.1l6-1.4v2.1l-4.7 1.1z'
/** 与 styles.css 的 .sidebar-logo 相同：linear-gradient(150deg, #ff5b7f → #e01040)，圆角 9/30 */
const FROM = '#ff5b7f'
const TO = '#e01040'
const RADIUS_RATIO = 9 / 30
/** 音符在方块里占 17/30（.sidebar-logo svg 的 17px / 容器 30px） */
const NOTE_RATIO = 17 / 30
/** 那条 path 的画布（svg viewBox="0 0 16 16"） */
const VIEWBOX = 16

const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;padding:0;background:transparent}</style></head><body><script>
window.renderLogo = function (size, d, from, to, radiusRatio, noteRatio, viewBox) {
  const c = document.createElement('canvas')
  c.width = size
  c.height = size
  const g = c.getContext('2d')

  // 圆角方块 + 150deg 线性渐变。
  // CSS 的角度是「0deg 朝上、顺时针」，所以方向向量是 (sin a, -cos a)。
  const r = size * radiusRatio
  g.beginPath()
  g.roundRect(0, 0, size, size, r)
  const a = 150 * Math.PI / 180
  const dx = Math.sin(a)
  const dy = -Math.cos(a)
  // 渐变线长度 = 盒子在对角方向上的投影（CSS 规范里就是这么定的）
  const len = Math.abs(size * dx) + Math.abs(size * dy)
  const cx = size / 2
  const cy = size / 2
  const grad = g.createLinearGradient(
    cx - (dx * len) / 2, cy - (dy * len) / 2,
    cx + (dx * len) / 2, cy + (dy * len) / 2,
  )
  grad.addColorStop(0, from)
  grad.addColorStop(1, to)
  g.fillStyle = grad
  g.fill()

  // 白色音符：同一条 path，缩放到 noteRatio 并居中
  const scale = (size * noteRatio) / viewBox
  const off = (size - scale * viewBox) / 2
  g.save()
  g.translate(off, off)
  g.scale(scale, scale)
  g.fillStyle = '#ffffff'
  g.fill(new Path2D(d))
  g.restore()

  return c.toDataURL('image/png')
}
</script></body></html>`

/** 组 ICO：目录项里宽高为 0 表示 256 */
function buildIco(entries) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2) // 1 = 图标
  header.writeUInt16LE(entries.length, 4)

  const dir = Buffer.alloc(16 * entries.length)
  let offset = 6 + 16 * entries.length
  entries.forEach((e, i) => {
    const o = i * 16
    const dim = e.size >= 256 ? 0 : e.size
    dir.writeUInt8(dim, o)
    dir.writeUInt8(dim, o + 1)
    dir.writeUInt8(0, o + 2) // 调色板数（真彩不用）
    dir.writeUInt8(0, o + 3)
    dir.writeUInt16LE(1, o + 4) // 平面数
    dir.writeUInt16LE(32, o + 6) // 位深
    dir.writeUInt32LE(e.buf.length, o + 8)
    dir.writeUInt32LE(offset, o + 12)
    offset += e.buf.length
  })

  return Buffer.concat([header, dir, ...entries.map((e) => e.buf)])
}

app.disableHardwareAcceleration()

app.whenReady().then(async () => {
  // 只用来执行 canvas 代码，不需要真的显示窗口
  const win = new BrowserWindow({ show: false, width: 320, height: 320 })
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(PAGE))

  const entries = []
  for (const size of SIZES) {
    const dataUrl = await win.webContents.executeJavaScript(
      `renderLogo(${size}, ${JSON.stringify(NOTE_D)}, ${JSON.stringify(FROM)}, ${JSON.stringify(TO)},` +
      ` ${RADIUS_RATIO}, ${NOTE_RATIO}, ${VIEWBOX})`,
    )
    const b64 = String(dataUrl).split(',')[1]
    if (!b64) throw new Error(`尺寸 ${size} 没拿到 PNG 数据`)
    const buf = Buffer.from(b64, 'base64')
    // PNG 魔数，写进 ico 之前先确认拿到的真是 PNG
    if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error(`尺寸 ${size} 的输出不是 PNG`)
    entries.push({ size, buf })
  }

  const outDir = resolve(__dirname, '..', 'build')
  mkdirSync(outDir, { recursive: true })
  for (const e of entries) writeFileSync(join(outDir, `icon-${e.size}.png`), e.buf)
  writeFileSync(join(outDir, 'icon.ico'), buildIco(entries))
  writeFileSync(join(outDir, 'icon.png'), entries[entries.length - 1].buf)

  console.log(`图标已生成: ${SIZES.map((s) => `${s}(${entries.find((e) => e.size === s).buf.length}B)`).join(' ')}`)
  console.log(`  build/icon.ico  ${buildIco(entries).length} 字节`)
  console.log(`  build/icon.png  256x256`)
  app.quit()
}).catch((err) => {
  console.error('生成图标失败：', err)
  app.exit(1)
})