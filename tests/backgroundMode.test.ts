import { describe, it, expect } from 'vitest'
import { shouldQuitOnAllWindowsClosed, windowDisposition } from '../src/main/system/backgroundMode'

/**
 * 后台播放（收进托盘）的两个判定。
 *
 * 这两条一起决定「关掉窗口音乐还放不放」，而且各自都能单独把功能弄坏：
 *   - 关窗放行 → 窗口被销毁，音频的宿主没了；
 *   - 窗口数归零仍退出 → 收进托盘当场失效。
 * 症状一模一样（关窗即停），所以两条都要钉住。
 */
describe('后台播放：关窗时窗口的去向', () => {
  it('正常运行时关窗 = 收进托盘，不是关闭', () => {
    expect(windowDisposition(false)).toBe('hide-to-tray')
  })

  it('退出流程中关窗必须放行 —— 否则窗口永远关不掉，只能被强杀（before-quit 的清理全跳过）', () => {
    expect(windowDisposition(true)).toBe('close')
  })
})

describe('后台播放：窗口数归零时是否退出', () => {
  it('不在退出流程中就不退：托盘还活着，用户还能从那儿回到界面', () => {
    expect(shouldQuitOnAllWindowsClosed(false)).toBe(false)
  })

  it('退出流程中才退（托盘「退出」/ 文件▸退出 / ⌘Q 都会先经过 before-quit）', () => {
    expect(shouldQuitOnAllWindowsClosed(true)).toBe(true)
  })

  it('两条判定方向相反，不能写成同一个常量', () => {
    // 关窗要「藏」，窗口归零要「不退」——它们不是同一个布尔量。
    // 把任意一条改成反过来，下面这个断言就会红。
    expect(windowDisposition(false)).toBe('hide-to-tray')
    expect(shouldQuitOnAllWindowsClosed(false)).toBe(false)
    expect(windowDisposition(true)).toBe('close')
    expect(shouldQuitOnAllWindowsClosed(true)).toBe(true)
  })
})