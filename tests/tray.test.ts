import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { TrayHandle } from '../src/main/system/tray'

// 托盘实例无法枚举，且 createTray 只用到 Tray / Menu / app / nativeImage。
// 换成假的之后，「菜单里有什么」「点下去发生了什么」「销毁了几次」都能在普通
// Node 里断言，不必为了看一眼标签起一个 Electron 进程（与 menu.test.ts 同一套做法）。
const spies = vi.hoisted(() => ({
  quit: vi.fn(),
  instances: [] as unknown[],
}))

vi.mock('electron', () => {
  class FakeTray {
    handlers: Record<string, Array<(...a: unknown[]) => void>> = {}
    tooltips: string[] = []
    menus: Array<{ template: Array<Record<string, unknown>> }> = []
    balloons: Array<Record<string, unknown>> = []
    destroyCount = 0
    constructor() {
      spies.instances.push(this)
    }
    setToolTip(text: string) { this.tooltips.push(text) }
    setContextMenu(menu: unknown) { this.menus.push(menu as never) }
    displayBalloon(options: Record<string, unknown>) { this.balloons.push(options) }
    on(event: string, fn: (...a: unknown[]) => void) {
      (this.handlers[event] ??= []).push(fn)
      return this
    }
    emit(event: string, ...args: unknown[]) { for (const fn of this.handlers[event] ?? []) fn(...args) }
    destroy() { this.destroyCount += 1 }
  }
  return {
    Tray: FakeTray,
    Menu: { buildFromTemplate: (template: unknown) => ({ template, items: template }) },
    app: { quit: spies.quit },
    nativeImage: {
      createFromDataURL: () => ({ addRepresentation: () => {}, isEmpty: () => false }),
    },
  }
})

const { createTray } = await import('../src/main/system/tray')

/** 假托盘实例：托盘模块拿不到它（正是「托盘无法枚举」那件事），只能从被构造的记录里取。 */
interface FakeTray {
  tooltips: string[]
  menus: Array<{ template: Array<Record<string, unknown>> }>
  balloons: Array<Record<string, unknown>>
  destroyCount: number
  emit(event: string, ...args: unknown[]): void
}

/** 最后一次装上去的菜单模板 */
const lastMenu = (tray: FakeTray) => tray.menus.at(-1)!.template
const labels = (tray: FakeTray) => lastMenu(tray).map((i) => i.label ?? `(${String(i.type)})`)
const clickItem = (tray: FakeTray, label: string) => {
  const item = lastMenu(tray).find((i) => i.label === label)
  if (!item) throw new Error(`菜单里没有「${label}」`)
  ;(item.click as () => void)()
}

/** 一个记录调用顺序的假窗口 */
function fakeWindow(over: Record<string, unknown> = {}) {
  const calls: string[] = []
  return {
    calls,
    isDestroyed: () => false,
    isMinimized: () => false,
    show: () => calls.push('show'),
    focus: () => calls.push('focus'),
    restore: () => calls.push('restore'),
    hide: () => calls.push('hide'),
    ...over,
  }
}

/** 建一次托盘，把「句柄」和「底层假实例」一起交出来（两者是不同东西，别混） */
function setup(win: unknown = fakeWindow()): {
  handle: TrayHandle
  tray: FakeTray
  win: ReturnType<typeof fakeWindow>
} {
  spies.instances.length = 0
  const handle = createTray(() => win as never, {
    togglePlay: () => {}, next: () => {}, prev: () => {},
  })
  return { handle, tray: spies.instances.at(-1) as unknown as FakeTray, win: win as ReturnType<typeof fakeWindow> }
}

beforeEach(() => {
  spies.quit.mockClear()
})

describe('托盘：菜单与还原', () => {
  it('菜单含曲目行 + 播放/暂停、上一首、下一首 + 显示主窗口 + 退出', () => {
    const { tray } = setup()
    expect(labels(tray)).toEqual([
      'fnMusic', '(separator)', '播放 / 暂停', '上一首', '下一首',
      '(separator)', '显示主窗口', '退出',
    ])
  })

  it('单击托盘图标把窗口叫回来（show + focus）', () => {
    const { tray, win } = setup()
    tray.emit('click')
    expect(win.calls).toEqual(['show', 'focus'])
  })

  it('「显示主窗口」对最小化的窗口先 restore 再 show —— 否则它最小化着回来，像点了没反应', () => {
    const win = fakeWindow({ isMinimized: () => true })
    const { tray } = setup(win)
    clickItem(tray, '显示主窗口')
    expect(win.calls).toEqual(['restore', 'show', 'focus'])
  })

  it('窗口已销毁时点「显示主窗口」不碰原生对象（不抛）', () => {
    const win = fakeWindow({ isDestroyed: () => true })
    const { tray } = setup(win)
    expect(() => clickItem(tray, '显示主窗口')).not.toThrow()
    expect(win.calls).toEqual([])
    // 单击那条路同样要挡住：托盘比窗口活得久（关窗只是收起来）
    expect(() => tray.emit('click')).not.toThrow()
    expect(win.calls).toEqual([])
  })
})

describe('托盘：「退出」必须是唯一的退出入口', () => {
  it('点「退出」调 app.quit()（不再依赖「窗口数归零」那条链）', () => {
    const { tray, win } = setup()
    clickItem(tray, '退出')
    // 关窗已经被主进程拦成「收进托盘」，窗口还会好好地在着——
    // 退出必须由托盘显式发起，不能等 window-all-closed。
    expect(win.calls).not.toContain('hide')
    expect(spies.quit).toHaveBeenCalledTimes(1)
  })

  it('先收图标再退应用：点下去就该看到图标消失', () => {
    const { tray } = setup()
    // 在 app.quit() 被调用的**那一刻**读一次销毁计数，顺序就钉住了。
    let destroyCountAtQuit = -1
    spies.quit.mockImplementationOnce(() => { destroyCountAtQuit = tray.destroyCount })
    clickItem(tray, '退出')
    expect(destroyCountAtQuit).toBe(1)
    expect(tray.destroyCount).toBe(1)
  })

  it('destroy 幂等：退出路径与 before-quit 会各调一次，原生二次 destroy 会抛', () => {
    const { handle, tray } = setup()
    handle.destroy()
    handle.destroy()
    expect(tray.destroyCount).toBe(1)
  })
})

describe('托盘：收进托盘时的提示', () => {
  it('只提示一次（每次关窗都弹就是骚扰）', () => {
    const { handle, tray } = setup()
    handle.notifyHidden()
    handle.notifyHidden()
    handle.notifyHidden()
    expect(tray.balloons).toHaveLength(1)
    expect(String(tray.balloons[0].title)).toContain('托盘')
  })

  it('气泡之前先有曲目信息时，提示里带上正在播的那首', () => {
    const { handle, tray } = setup()
    handle.setNowPlaying('测试曲目 0001 — 歌手丙')
    handle.notifyHidden()
    expect(String(tray.balloons[0].content)).toContain('测试曲目 0001')
  })

  it('没有曲目信息时给的是通用文案（不报一个空曲名）', () => {
    const { handle, tray } = setup()
    handle.notifyHidden()
    expect(String(tray.balloons[0].content)).toContain('点击托盘图标')
  })

  it('系统不让弹气泡（displayBalloon 抛）时不上抛：托盘图标与还原都不依赖它', () => {
    const { handle, tray } = setup()
    ;(tray as unknown as { displayBalloon: () => void }).displayBalloon = () => {
      throw new Error('no AppUserModelID')
    }
    expect(() => handle.notifyHidden()).not.toThrow()
  })

  it('托盘已销毁后不再提示', () => {
    const { handle, tray } = setup()
    handle.destroy()
    handle.notifyHidden()
    expect(tray.balloons).toHaveLength(0)
  })
})

describe('托盘：正在播放的显示', () => {
  it('setNowPlaying 同时更新工具提示与菜单首行', () => {
    const { handle, tray } = setup()
    const tipBefore = tray.tooltips.length
    handle.setNowPlaying('曲目 A — 某人')
    expect(tray.tooltips.at(-1)).toBe('fnMusic — 曲目 A — 某人')
    expect(tray.tooltips.length).toBe(tipBefore + 1)
    expect(labels(tray)[0]).toBe('曲目 A — 某人')
  })

  it('已销毁的托盘收到上报时当没收到（退出途中渲染进程还会再报一次）', () => {
    const { handle, tray } = setup()
    handle.destroy()
    const tipCount = tray.tooltips.length
    const menuCount = tray.menus.length
    expect(() => handle.setNowPlaying('晚到的上报')).not.toThrow()
    expect(tray.tooltips.length).toBe(tipCount)
    expect(tray.menus.length).toBe(menuCount)
  })
})