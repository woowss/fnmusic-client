import { app, BrowserWindow, shell } from 'electron'
import { join } from 'node:path'

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 940,
    minHeight: 600,
    show: false,
    backgroundColor: '#0f0f0f',
    webPreferences: {
      // 必须与 electron.vite.config.ts 的 preload 输出格式配套：
      // sandbox: true 的渲染进程不支持 ESM preload，因此 preload 构建为
      // CommonJS 的 index.cjs。写成 .mjs 或 .js 都会路径/格式不匹配，
      // 表现是窗口能开但 window.fnmusic 是 undefined，所有 IPC 静默失效。
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // 开着沙箱。我们的 preload 只用 contextBridge / ipcRenderer，
      // 不需要 Node 权限，没有理由放宽。
      sandbox: true,
    },
  })

  win.on('ready-to-show', () => win.show())

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
