import { globalShortcut } from 'electron'

export interface MediaKeyHandlers {
  playPause(): void
  next(): void
  prev(): void
}

export interface MediaKeyRegistration {
  /** 本次调用真正拿到的加速器（一个都没有也是合法结果：全被别的程序占着） */
  registered: string[]
  /** 本次调用没能拿到的加速器：被占用，或当前平台不认识这个写法 */
  failed: string[]
  /**
   * 本次调用**刻意没去碰**的加速器：本模块此前已经占住它们了（见 owned）。
   *
   * 第三态必须显式列出来，不能只靠前两份名单读出来「剩下的都在这里」：
   * 前两份说的是「这一次调用对每个候选做了什么」，而这一条说的是
   * 「本可以做、但为了不拆掉第一次的回调而放弃」。今天的调用方只有一个，
   * 这一项必然为空——但类型是导出的，读的人不该以为 registered + failed 就是全部。
   */
  skipped: string[]
  /**
   * 注销本次拿到的加速器，重复调用无害。
   * 刻意返回对象而不是裸函数：注册结果是运行期唯一能证明「哪些媒体键真的生效」的
   * 东西，没有它就只能靠「没报错」推断——那正是本项目一直在避免的证据形态。
   */
  unregister(): void
}

/**
 * 本模块已经占住的加速器。
 *
 * 必须有它：Electron 的 globalShortcut 不区分「谁注册的」。第二次
 * registerMediaKeys 若去重注册同一个加速器，轻则白跑一次原生调用，
 * 重则把第一次的回调顶掉、而第一次返回的注销函数又把这个（现在是别人的）
 * 注册销掉——两边的清理互相拆台。记在这里之后，第二次调用直接跳过已占住的。
 */
const owned = new Set<string>()

/**
 * 注册全局媒体键。
 * 注意：不同键盘的媒体键支持的加速器写法不同，
 * 对同一个动作注册多个候选，失败的不影响其他。
 */
export function registerMediaKeys(handlers: MediaKeyHandlers): MediaKeyRegistration {
  const bindings: [string[], () => void][] = [
    [['MediaPlayPause', 'MediaPlay'], handlers.playPause],
    [['MediaNextTrack'], handlers.next],
    [['MediaPreviousTrack'], handlers.prev],
  ]

  const registered: string[] = []
  const failed: string[] = []
  const skipped: string[] = []
  for (const [accelerators, fn] of bindings) {
    for (const acc of accelerators) {
      if (owned.has(acc)) {
        skipped.push(acc)
        continue
      }
      try {
        if (globalShortcut.register(acc, fn)) {
          owned.add(acc)
          registered.push(acc)
        } else {
          failed.push(acc)
        }
      } catch {
        // 该加速器不被当前平台支持，跳过
        failed.push(acc)
      }
    }
  }

  return {
    registered,
    failed,
    skipped,
    unregister() {
      for (const acc of registered) {
        // 已经注销过（或被别的持有者接管）的不再碰
        if (!owned.delete(acc)) continue
        globalShortcut.unregister(acc)
      }
    },
  }
}
