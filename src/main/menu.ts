import { Menu, type MenuItemConstructorOptions } from 'electron'

/**
 * 应用菜单（中文）。
 *
 * 存在的理由：应用从来没有调过 `Menu.setApplicationMenu`，于是 Electron 会装上
 * 它自己的默认菜单——`File / Edit / View / Window / Help`。渲染进程里的文案
 * 早就全是中文，只有菜单栏还是英文，这是「汉化」这件事上唯一看得见的那块缺口。
 *
 * **只改标签，不改行为。** 每一项都用标准 `role`：快捷键（Ctrl+C、Ctrl+R、
 * Ctrl+Shift+I、F11…）与行为（复制、粘贴、重载、全屏）全部由 Electron 按 role
 * 提供。自己写 `click` 处理器而不写 role，菜单看着一样、点了却可能没反应，
 * 而且会悄悄丢掉平台默认的快捷键——那正是「为了汉化把功能弄坏」的典型。
 *
 * 标签必须自己写：Electron 的 role 默认标签是英文，且**不跟随系统语言**
 * （它取自 Electron 内置的字符串表）。所以这里是「中文标签 + 标准 role」。
 */
export function buildAppMenuTemplate(): MenuItemConstructorOptions[] {
  return [
    {
      label: '文件',
      submenu: [
        // role:quit 走的是 app.quit()，因此 index.ts 里的 before-quit 清理链
        // （注销媒体键、销毁托盘、关掉本地代理）在这条路径上照常执行。
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        // 粘贴为纯文本：登录表单的「服务器地址」最容易被粘进尾随空格或换行，
        // 这条是标准的编辑菜单项，留着不额外增加学习成本。
        { label: '粘贴为纯文本', role: 'pasteAndMatchStyle' },
        { label: '删除', role: 'delete' },
        { type: 'separator' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { label: '开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '关闭', role: 'close' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        // role:about 在 Windows 上弹的是 Electron 自带的关于框（应用名 + 版本），
        // 不用自己接一个对话框：少一处可能挡住主进程的同步弹窗。
        { label: '关于 fnMusic', role: 'about' },
      ],
    },
  ]
}

/**
 * 构建并装上应用菜单，返回装上的那一个。
 *
 * 返回菜单对象是为了可测：`Menu.setApplicationMenu` 没有对应的 getter 语义
 * 可依赖，装了以后用 `Menu.getApplicationMenu()` 读回来才是「真的装上了」。
 */
export function installAppMenu(): Menu {
  const menu = Menu.buildFromTemplate(buildAppMenuTemplate())
  Menu.setApplicationMenu(menu)
  return menu
}
