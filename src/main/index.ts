import { app, BrowserWindow, dialog, net, session, shell } from 'electron'
import { join } from 'node:path'
import { createApp } from './app'
import { createElectronCredentialStore } from './credentials.electron'
import { registerIpc } from './ipc'
import { installAppMenu } from './menu'
import { installCertificatePolicy } from './net'
import { IPC } from '@shared/ipc'
import { createTray, type TrayHandle } from './system/tray'
import { registerMediaKeys, type MediaKeyRegistration } from './system/mediaKeys'
import { shouldQuitOnAllWindowsClosed, windowDisposition } from './system/backgroundMode'
import { createSessionTokenWriter } from './sessionCookie'

/**
 * 应用是否正在退出。
 *
 * 关窗默认是「收进托盘继续放」（后台播放），只有这个标志为真时才真的关。
 * 它在 before-quit 里置位——那是**所有**退出路径的必经之处（托盘菜单的退出、
 * 应用菜单的文件▸退出、⌘Q、系统关机），比在某个回调里置位可靠得多。
 */
let quitting = false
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
    // 与新的底色渐变对齐（styles.css 的 --ds-bg-primary）。窗口先于渲染进程
    // 上屏，这个颜色就是那一瞬间看到的底色；留成旧的 #0f0f0f 会在启动时闪一下纯黑。
    backgroundColor: '#14121b',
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
      // 后台播放的前提。窗口隐藏时 Chromium 默认按「后台标签页」那套节流渲染进程：
      // <audio> 本身还在出声，但 timeupdate / 进度 / 歌词高亮会明显变慢甚至停住，
      // 托盘里的「正在播放」也不再更新——用户看到的是「缩到托盘就卡住了」。
      // 音乐播放器没有理由在后台降频，这里关掉。
      backgroundThrottling: false,
    },
  })

  win.on('ready-to-show', () => win.show())

  // 关窗就是「收进托盘」：窗口藏起来，进程、音频与托盘继续跑。
  // 真的退出走 before-quit 那条（托盘菜单的「退出」/ 应用菜单的「文件 ▸ 退出」）。
  win.on('close', (e) => {
    if (windowDisposition(quitting) === 'close') return
    e.preventDefault()
    win.hide()
    tray?.notifyHidden()
  })

  // 最小化【不进托盘】：它就该老实待在任务栏里，那是按最小化时的预期。
  // 只有关窗才是「收进托盘继续放」，两者不是同一个动作。
  //
  // 所以这里**刻意没有** minimize 监听器。要改成「最小化也进托盘」，
  // 加一行 win.on('minimize', () => win.hide()) 即可——tray 的 showWindow 已经会
  // 先 restore() 再 show()，还原路径不用动。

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
  // 中文应用菜单。不装的话 Electron 会显示它自带的 File/Edit/View/Window/Help：
  // 渲染进程的文案早就全是中文，只剩菜单栏还是英文。
  // 标准 role 全部保留，快捷键与行为不变（见 menu.ts 的说明）。
  // 「文件 ▸ 退出」用的也是 role:quit，走 app.quit()，before-quit 清理链照旧。
  installAppMenu()

  // createElectronCredentialStore 内部要 app.getPath('userData')，
  // 在 whenReady 之前调用会直接抛——必须在这之后构造。
  const credentialStore = createElectronCredentialStore()
  const saved = credentialStore.load()

  // 应用所有真实流量走 net.fetch（Chromium 网络栈），证书白名单
  // （setCertificateVerifyProc）才对这些流量生效——全局 fetch 是 undici，不走那条栈。
  // net.fetch 的签名不认 URL（string | Request），而注入类型是 typeof fetch
  // （string | URL | Request）；本应用所有调用点都只传字符串 URL，这里收窄一下。
  const fetchImpl: typeof fetch = (input, init) => net.fetch(input as string, init)

  // net.fetch 走 Chromium 栈，禁止手动 `Cookie` 头，而 music-token 是从登录响应的
  // JSON body 里取的（不是 Set-Cookie），Chromium 不会自动存。这里把它写进默认会话
  // 的 cookie 存储，后续请求（含 relay 上游）才会自动带上。不设 expirationDate →
  // 会话 cookie，只在内存、退出即清、绝不落盘。登出时移除。
  const onSessionToken = createSessionTokenWriter(session.defaultSession.cookies)

  appState = createApp({
    credentialStore,
    fetchImpl,
    onSessionToken,
    musicPipeWatchStatePath: join(app.getPath('userData'), 'music-pipe-settings.json'),
    pickMusicPipeFiles: async () => {
      const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
      const dialogOpts: Electron.OpenDialogOptions = {
        title: '选择待入库的本地 NCM / 音频 / 歌词文件',
        properties: ['openFile', 'multiSelections'],
        filters: [
          {
            name: '音频 / NCM / 歌词',
            extensions: ['ncm', 'flac', 'mp3', 'm4a', 'wav', 'ape', 'ogg', 'lrc', 'jpg', 'jpeg', 'png'],
          },
        ],
      }
      const res = parent
        ? await dialog.showOpenDialog(parent, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts)
      return res.canceled ? [] : res.filePaths
    },
    onMusicPipeEvent: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.musicPipeEvent, event)
      }
    },
    onNasAutoSyncEvent: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.nasAutoSyncEvent, event)
      }
    },
  })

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
  // 不再是「非 macOS 就退」。关窗已经被上面的 close 处理器拦成「收进托盘」，
  // 走到这里意味着窗口是被销毁的，而托盘还在——那时退出等于让后台播放失效。
  if (shouldQuitOnAllWindowsClosed(quitting)) app.quit()
})

app.on('before-quit', () => {
  // 置位必须在清理之前，而且必须在**这里**：窗口的 close 处理器要读到它才肯
  // 真的关。用户从托盘、应用菜单、⌘Q、系统关机任何一条路退出都会先经过这里。
  quitting = true
  // 全局快捷键必须显式注销：进程退出后 OS 里的注册未必自动释放，
  // 残留会让其他程序的媒体键失灵，直到本机重启。
  mediaKeys?.unregister()
  tray?.destroy()
  void appState?.close()
})
