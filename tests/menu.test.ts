import { describe, it, expect, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'

// menu.ts 只用到 Menu 的两个静态方法。把它们换掉，「装了什么菜单」就能在
// 普通 Node 里断言——不必为了看一眼标签起一个 Electron 进程。
// 用 vi.hoisted 是因为 vi.mock 的工厂会被提升到文件顶部，
// 直接引用下面的 const 会撞上 TDZ。
const spies = vi.hoisted(() => ({ setApplicationMenu: vi.fn() }))

vi.mock('electron', () => ({
  Menu: {
    buildFromTemplate: (template: unknown) => ({ template }),
    setApplicationMenu: spies.setApplicationMenu,
  },
}))

const { buildAppMenuTemplate, installAppMenu } = await import('../src/main/menu')

/** 未展开的子菜单数组 */
const subs = (t: MenuItemConstructorOptions): MenuItemConstructorOptions[] =>
  (t.submenu ?? []) as MenuItemConstructorOptions[]

const template = buildAppMenuTemplate()
const sub = (label: string): MenuItemConstructorOptions[] =>
  subs(template.find((t) => t.label === label) as MenuItemConstructorOptions)
const item = (menu: string, label: string): MenuItemConstructorOptions | undefined =>
  sub(menu).find((i) => i.label === label)
const allLabels = template.flatMap((t) => [t.label ?? '', ...subs(t).map((i) => i.label ?? '')])

describe('应用菜单', () => {
  it('顶级菜单是 文件 / 编辑 / 视图 / 窗口 / 帮助', () => {
    expect(template.map((t) => t.label)).toEqual(['文件', '编辑', '视图', '窗口', '帮助'])
  })

  it('整棵菜单树里没有英文标签（默认的 File/Edit/View/… 已被彻底替换）', () => {
    expect(allLabels.filter((l) => /^[A-Za-z][A-Za-z ]*$/.test(l))).toEqual([])
  })

  // 下面几条是「只改标签、不改行为」这句话的全部内容。
  // 每个能干的菜单项都必须带标准 role —— 快捷键与行为都由 role 提供。
  // 只写 label 不写 role 的菜单项画得出来、点了没反应，
  // 这是汉化最容易踩的坑，也是这一版唯一真正可能弄坏功能的地方。
  it('文件 ▸ 退出 用 role:quit（走 app.quit()，before-quit 清理链照旧）', () => {
    expect(item('文件', '退出')?.role).toBe('quit')
  })

  it('编辑菜单每一项都带标准 role', () => {
    expect(sub('编辑').filter((i) => i.type !== 'separator').map((i) => i.role))
      .toEqual(['undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'delete', 'selectAll'])
  })

  it('复制 / 粘贴 的标签是中文，role 仍是 copy / paste', () => {
    expect(item('编辑', '复制')?.role).toBe('copy')
    expect(item('编辑', '粘贴')?.role).toBe('paste')
  })

  it('视图菜单保留了重载 / 开发者工具 / 缩放 / 全屏的 role', () => {
    expect(sub('视图').filter((i) => i.type !== 'separator').map((i) => i.role))
      .toEqual(['reload', 'forceReload', 'toggleDevTools', 'resetZoom', 'zoomIn', 'zoomOut', 'togglefullscreen'])
  })

  it('窗口菜单保留了最小化 / 关闭的 role', () => {
    expect(sub('窗口').map((i) => i.role)).toEqual(['minimize', 'close'])
  })

  it('帮助菜单不是空壳，且「关于」用标准 role', () => {
    expect(sub('帮助').length).toBeGreaterThan(0)
    expect(item('帮助', '关于 fnMusic')?.role).toBe('about')
  })

  it('installAppMenu 真的把菜单交给 Menu.setApplicationMenu', () => {
    const menu = installAppMenu()
    expect(spies.setApplicationMenu).toHaveBeenCalledTimes(1)
    expect(spies.setApplicationMenu).toHaveBeenCalledWith(menu)
  })
})
