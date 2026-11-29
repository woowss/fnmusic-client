/**
 * 「窗口没了之后应用还活着吗」——后台播放的两个判定。
 *
 * 为什么单独抽成纯函数：这个功能的全部难点都不在音频，而在这两处判定。
 *
 *   1. 关窗若放行，Chromium 会销毁窗口 → 音频那一侧的宿主没了 → 音乐断掉；
 *   2. 窗口数归零若仍然无条件 `app.quit()`，「收进托盘」当场失效。
 *
 * 两处只要有一处写反，症状都是同一个「关掉窗口音乐就停」——正是这个功能要修的
 * 东西。而它们都发生在 Electron 的事件回调里，不抽出来就只能起真实进程验
 * （慢，而且只能验到当时走到的那一条路）。
 */

/** 用户关窗（×）时，窗口该做什么 */
export type WindowDisposition = 'close' | 'hide-to-tray'

/**
 * 用户点 × / 按 ⌘W 时，窗口该不该真的消失。
 *
 * 只管**关窗**：最小化不进托盘，那是任务栏自己的事，不经过这个判定。
 *
 * `quitting` 为真表示应用正在退出（托盘菜单「退出」、应用菜单「文件 ▸ 退出」、
 * 系统关机等），那时必须放行——否则窗口永远关不掉，进程只能被强杀，
 * `before-quit` 里的清理（注销媒体键、销毁托盘、关代理）也会被跳过。
 */
export function windowDisposition(quitting: boolean): WindowDisposition {
  return quitting ? 'close' : 'hide-to-tray'
}

/**
 * 窗口数归零时该不该退出应用。
 *
 * 只有真正的退出流程才退。托盘还活着的时候窗口数归零，说明窗口是被**销毁**的
 * （而不是被 × 收进托盘），此时托盘是用户唯一的入口；按窗口数退出等于把用户
 * 锁在一个没有界面的进程外面，或者更糟——让「关窗继续放」在最需要它的那一刻失效。
 *
 * macOS「关窗不退应用」的惯例也落在这里：那时退回 'stay'，退出只能来自 ⌘Q
 * 这类显式动作（即 `quitting`）。
 */
export function shouldQuitOnAllWindowsClosed(quitting: boolean): boolean {
  return quitting
}