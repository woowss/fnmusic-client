import { Menu, Tray, nativeImage, type BrowserWindow } from 'electron'

export interface TrayHandlers {
  togglePlay(): void
  next(): void
  prev(): void
}

export interface TrayHandle {
  setNowPlaying(text: string): void
  destroy(): void
}

/** 用内联 SVG 生成图标，避免引入二进制资源 */
function makeIcon(): Electron.NativeImage {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">
    <circle cx="8" cy="8" r="7" fill="none" stroke="white" stroke-width="1.4"/>
    <path d="M6.4 5.2v5.6l4.2-2.8z" fill="white"/>
  </svg>`
  return nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
  )
}

export function createTray(win: BrowserWindow, handlers: TrayHandlers): TrayHandle {
  const tray = new Tray(makeIcon())
  let nowPlaying = 'fnMusic'

  function rebuild(): void {
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: nowPlaying, enabled: false },
      { type: 'separator' },
      { label: '播放 / 暂停', click: handlers.togglePlay },
      { label: '上一首', click: handlers.prev },
      { label: '下一首', click: handlers.next },
      { type: 'separator' },
      { label: '显示主窗口', click: () => { win.show(); win.focus() } },
      { label: '退出', click: () => { tray.destroy(); win.destroy() } },
    ]))
  }

  tray.setToolTip('fnMusic')
  rebuild()

  // 单击托盘显示窗口
  tray.on('click', () => { win.show(); win.focus() })

  return {
    setNowPlaying(text: string) {
      nowPlaying = text
      tray.setToolTip(`fnMusic — ${text}`)
      rebuild()
    },
    destroy() {
      tray.destroy()
    },
  }
}
