import { Menu, Tray, app, nativeImage } from 'electron'
import type { BrowserWindow } from 'electron'

export interface TrayHandlers {
  togglePlay(): void
  next(): void
  prev(): void
}

export interface TrayHandle {
  setNowPlaying(text: string): void
  /**
   * 窗口刚被收进托盘时提示一次。
   *
   * 为什么需要：窗口「消失」而进程还在，用户第一反应是「它是不是崩了」。
   * 一次气泡把事情说清楚（还在跑、音乐还在放、点图标回来），
   * 也顺带告诉用户去哪儿找它。只提示一次——每次关窗都弹就是骚扰。
   */
  notifyHidden(): void
  destroy(): void
}

/**
 * 托盘图标：内联 PNG，避免引入二进制资源文件。
 *
 * 【必须用 PNG，不能用 SVG】。实测（Electron 33）：
 *   nativeImage.createFromDataURL('data:image/svg+xml;base64,...')
 *   → isEmpty() === true，尺寸 0x0 —— 图标是空白的。
 * nativeImage 只解 PNG / JPEG；SVG 没有解码器。
 * 而空白图标没有任何断言能发现：托盘对象照常构造、方法照常调用，
 * 只是屏幕上什么都看不到。
 *
 * 同时必须有 `data:image/png;base64,` 前缀：裸 base64 同样是空的。
 * 下面两个 base64 是程序生成的 16x16 白色圆环+播放三角，已实测非空。
 */
const ICON_16_PNG = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAnUlEQVR42q1TwQ3EIAxjhIzQEToSI9wIbMAIjJQRboSO4PbhSC4Hn4NIkVAwdmIgAUiDPADkZ12YmbUfbF8wAA3zaMQMCU4Al4AdQGW61C9iXwQmh10BnYALiSlBk8M28SWEXMZJYVjE2SnapJOII9HhUFdgYaufAUl0kQMImtUTRHwpFHuV9bKFYHmEZROXr3HLQ1p+yls+01/f+QYKO12S8bIuFAAAAABJRU5ErkJggg=='

const ICON_32_PNG = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABE0lEQVR42tWXURHDIAyGKwEJSEACUpCAhDmohEiohElASiX8u93Ru94WMmB0YdzxUkj6JSQhLAAWzdmy2QAIAAhAwvtIeS3kvcMAnspWADvqx55lzLcAsfHHHEjsBSCMG9QKkARlW7bKA3B5+vxtE+RSLQAJVtiKmLEfdIgAsXCOviPFfCF+YgnAMAJ7dnFvnruCTsMBrAytH1BsPKN3fQXgrKeBFY9KXjg2BIbSChbdG71jGf3hDEBMqtW4dKvMjIVJUToDJClSK860JkUjVxeOxZbg80KxuQn1n5MrArhOgCPAOBD3VwA/PwL1IFRPQ/VCpF6K1S+jKa5j9YZkipZsiqZ0irZ8iofJFE+zKR6nl84Hk6h4gpeTYAsAAAAASUVORK5CYII='

function makeIcon(): Electron.NativeImage {
  const icon = nativeImage.createFromDataURL(`data:image/png;base64,${ICON_16_PNG}`)
  // 高分屏用 @2x 变体，否则 16x16 被放大后发虚
  icon.addRepresentation({ scaleFactor: 2, dataURL: `data:image/png;base64,${ICON_32_PNG}` })

  // 失败必须【响】而不是静默：空图标只会表现成「托盘里什么都没有」，
  // 而那是本项目里最难归因的一类症状。
  if (icon.isEmpty()) {
    throw new Error('托盘图标为空——检查内联 PNG 是否合法且带 data:image/png;base64, 前缀')
  }
  return icon
}

/**
 * 建托盘。
 *
 * 窗口用 **访问器** 而不是 BrowserWindow 实例：`activate`（macOS 关窗不退出）
 * 会把 `mainWindow` 换成新窗口，闭包捕获的旧窗口到那时已经销毁——
 * 托盘的单击与「显示主窗口」会去 show() 一个死窗口。
 * 本项目只做 Windows，但签名不该留这个坑。
 */
export function createTray(getWindow: () => BrowserWindow | null, handlers: TrayHandlers): TrayHandle {
  const tray = new Tray(makeIcon())
  let nowPlaying = 'fnMusic'
  /** 托盘是否已销毁。退出时 destroy 会被调两次，见下面的 destroy() */
  let destroyed = false

  /**
   * 幂等销毁。
   *
   * 用户点托盘菜单的「退出」时要立刻把图标收掉（不能等窗口拆完），
   * 那一次之后 `window-all-closed → app.quit() → before-quit` 还会再调一次。
   * 原生 Tray 二次 destroy 会抛，而这条路（真实用户走的那条）此前没有任何断言覆盖：
   * 取证的「销毁恰好一次」只跑过 app.quit() 那条。
   */
  function destroy(): void {
    if (destroyed) return
    destroyed = true
    tray.destroy()
  }

  /** 每次现取窗口：可能在 activate 之后已经换了一个 */
  function showWindow(): void {
    const win = getWindow()
    if (!win || win.isDestroyed()) return
    // 先还原再 show：最小化到托盘那条路（minimize → hide）之后，
    // 窗口仍带着「最小化」状态，直接 show() 会以最小化形态回来——
    // 看起来就像点了托盘没反应。
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }

  /** 是否已经提示过「收进托盘了」 */
  let hiddenHintShown = false

  function notifyHidden(): void {
    if (destroyed || hiddenHintShown) return
    hiddenHintShown = true
    try {
      tray.displayBalloon({
        title: 'fnMusic 仍在托盘运行',
        content: nowPlaying === 'fnMusic'
          ? '音乐继续播放，点击托盘图标可回到界面'
          : `${nowPlaying} 继续播放中`,
      })
    } catch {
      // 气泡不是功能的一部分：系统关掉了通知、平台不支持、或没有 AppUserModelID
      // 时它可能失效。托盘图标、工具提示、单击还原都不依赖它，静默即可。
    }
  }

  function rebuild(): void {
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: nowPlaying, enabled: false },
      { type: 'separator' },
      { label: '播放 / 暂停', click: handlers.togglePlay },
      { label: '上一首', click: handlers.prev },
      { label: '下一首', click: handlers.next },
      { type: 'separator' },
      { label: '显示主窗口', click: showWindow },
      {
        label: '退出',
        click: () => {
          // 先收图标（用户点下去就该看到它消失），再退应用。
          //
          // 必须显式 app.quit()：关窗已经被主进程拦成「收进托盘继续放」，
          // 不再有「关掉窗口 → window-all-closed → app.quit()」这条链了。
          // app.quit() 先发 before-quit（置 quitting、注销媒体键、销毁托盘），
          // 所以窗口的 close 处理器会放行、进程干净地退出。
          destroy()
          app.quit()
        },
      },
    ]))
  }

  tray.setToolTip('fnMusic')
  rebuild()

  // 单击托盘显示窗口
  tray.on('click', showWindow)

  return {
    setNowPlaying(text: string) {
      // 退出过程中渲染进程可能还会上报一次。对已销毁的托盘调 setToolTip 会抛
      // 「Object has been destroyed」，而这是从 IPC 监听器里抛出去的——
      // 主进程未捕获异常。销毁之后这个上报已经没有意义，直接当没收到。
      if (destroyed) return
      nowPlaying = text
      tray.setToolTip(`fnMusic — ${text}`)
      rebuild()
    },
    notifyHidden,
    destroy,
  }
}
