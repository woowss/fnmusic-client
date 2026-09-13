import { app, BrowserWindow, shell } from 'electron'
import { join } from 'node:path'
import { createApp } from './app'
import { createElectronCredentialStore } from './credentials.electron'
import { registerIpc } from './ipc'
import { installCertificatePolicy } from './net'
import { IPC } from '@shared/ipc'
import { createTray, type TrayHandle } from './system/tray'
import { registerMediaKeys, type MediaKeyRegistration } from './system/mediaKeys'

let mainWindow: BrowserWindow | null = null
let appState: ReturnType<typeof createApp> | null = null
let tray: TrayHandle | null = null
let mediaKeys: MediaKeyRegistration | null = null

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

app.whenReady().then(async () => {
  // createElectronCredentialStore 内部要 app.getPath('userData')，
  // 在 whenReady 之前调用会直接抛——必须在这之后构造。
  const credentialStore = createElectronCredentialStore()
  const saved = credentialStore.load()

  appState = createApp({ credentialStore })

  // 幂等：重复调用只会更新选项、不会再装监听器。
  // 装一次就够，绝不能塞进登录流程里每次登录都调一遍。
  installCertificatePolicy({
    getAllowedHost: () => {
      // 这个值来自用户可编辑的配置（登录表单里手填的源 / 上次落盘的 origin），
      // 一律当不可信输入：先确认是字符串，再交给 URL 解析器取 hostname 做归一化。
      // 解析不出来就按「未配置」处理（fail closed）——绝不能返回原始串，
      // 那会让 'https://nas.local:11026' 这种形态永远匹配不上。
      const raw: unknown = appState?.currentOrigin() ?? saved?.origin ?? null
      if (typeof raw !== 'string') return null
      try {
        return new URL(raw).hostname
      } catch {
        return null
      }
    },
  })

  mainWindow = createWindow()

  // 托盘与媒体键都只发指令，不碰业务：播放状态一律由渲染进程的 playerStore
  // 决定。主进程若自己去改播放，就会造出「界面说暂停、引擎还在放」这类
  // 两边状态不符的情况——这一路（Task 12）刚清理过。
  const sendCommand = (cmd: 'toggle' | 'next' | 'prev'): void => {
    mainWindow?.webContents.send(IPC.playerCommand, cmd)
  }

  // 传访问器而不是 win 本身：activate（macOS 关窗不退出）会把 mainWindow 换成新窗口，
  // 托盘的单击与「显示主窗口」必须指向当时那个，而不是创建托盘时的那个。
  tray = createTray(() => mainWindow, {
    togglePlay: () => sendCommand('toggle'),
    next: () => sendCommand('next'),
    prev: () => sendCommand('prev'),
  })

  registerIpc(appState, {
    onNowPlaying: (info) => {
      tray?.setNowPlaying(`${info.title} — ${info.artist}`)
    },
  })

  // 不同键盘的媒体键写法不同，注册不到的（被占用 / 平台不支持）不影响启动，
  // 也不影响其他键：结果记在 registered / failed 里，便于排查「按了没反应」。
  mediaKeys = registerMediaKeys({
    playPause: () => sendCommand('toggle'),
    next: () => sendCommand('next'),
    prev: () => sendCommand('prev'),
  })
  // 第三态（本进程此前已占住的，见 MediaKeyRegistration.skipped）只在非空时打出来：
  // 今天只有一个调用方，它必然为空，不必每行日志都带一个空段。
  const skippedLog = mediaKeys.skipped.length
    ? `；本进程此前已占住: ${mediaKeys.skipped.join(', ')}`
    : ''
  console.log(
    `媒体键已注册: ${mediaKeys.registered.join(', ') || '（无）'}` +
    `；未注册: ${mediaKeys.failed.join(', ') || '（无）'}${skippedLog}`
  )

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
  })
}).catch((err: unknown) => {
  // 没有这个 catch，启动期的任何异常都会变成一条无人观察的 rejection：
  // 窗口永远不出现，用户看不到任何提示，只能看到进程活着。
  console.error('主进程启动失败：', err instanceof Error ? err.message : err)
  app.quit()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  // 全局快捷键必须显式注销：进程退出后 OS 里的注册未必自动释放，
  // 残留会让其他程序的媒体键失灵，直到本机重启。
  mediaKeys?.unregister()
  tray?.destroy()
  void appState?.close()
})
