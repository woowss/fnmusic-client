import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

/**
 * 媒体键注册的用例。
 *
 * 用 vi.mock('electron') 把 globalShortcut 收进一张表：媒体键注册是**主进程
 * 独占**的能力（要一个真窗口、真 OS），在 vitest 里起不了。但被测的这段逻辑
 * 本身（候选加速器怎么排、失败怎么隔离、注销注销了谁）是纯的，
 * 用一个「谁的 register 返回什么」由用例说了算的假 globalShortcut
 * 就能逐条钉住——Task 7 / Task 8 已经确立过这个做法。
 *
 * 真实注册结果（哪些媒体键在这台机器上真的拿得到）只能在运行时验证，
 * 见 scripts/verify-login-e2e.mjs 的 SYSTEM 模式。
 */
const mocked = vi.hoisted(() => {
  const registerCalls: Array<{ acc: string; fn: () => void }> = []
  const unregisterCalls: string[] = []
  /** 加速器 → 这台「机器」能不能拿到它。表里没有的一律拿得到。 */
  const unavailable = new Set<string>()
  const state = {
    /** 已经注册着的加速器（真 OS 也是这个语义：同一个键不能注册两次） */
    held: new Set<string>(),
    registerCalls,
    unregisterCalls,
    unavailable,
    /** 设成 true 时 register 直接抛（某些平台对不认识的写法就是抛） */
    throws: false,
  }
  return state
})

vi.mock('electron', () => ({
  globalShortcut: {
    register: (acc: string, fn: () => void): boolean => {
      mocked.registerCalls.push({ acc, fn })
      if (mocked.throws) throw new Error('不支持的加速器')
      if (mocked.unavailable.has(acc)) return false
      if (mocked.held.has(acc)) return false
      mocked.held.add(acc)
      return true
    },
    unregister: (acc: string): void => {
      mocked.unregisterCalls.push(acc)
      mocked.held.delete(acc)
    },
  },
}))

import { registerMediaKeys, type MediaKeyHandlers, type MediaKeyRegistration } from '../src/main/system/mediaKeys'

/** 每次调用各记一个计数，用来证明加速器接的是哪个动作 */
function makeHandlers() {
  const calls = { playPause: 0, next: 0, prev: 0 }
  return {
    calls,
    handlers: {
      playPause: () => { calls.playPause += 1 },
      next: () => { calls.next += 1 },
      prev: () => { calls.prev += 1 },
    },
  }
}

/**
 * 本文件里注册过的句柄。模块记着「哪些加速器是我占住的」（owned），
 * 这份状态跟真实的 OS 注册一样是**进程级**的、不会随用例结束自动清空——
 * 所以每个用例结束后必须把它解掉，否则下一个用例会发现全被占着、
 * register 一次都不被调用，看起来像「注册坏了」。
 */
let live: MediaKeyRegistration[] = []

/** 注册并把句柄登记进 live，交给 afterEach 收尾 */
function register(handlers: MediaKeyHandlers): MediaKeyRegistration {
  const reg = registerMediaKeys(handlers)
  live.push(reg)
  return reg
}

/** 按注册顺序取出「每个加速器接的回调」 */
function callbackOf(acc: string): (() => void) {
  const call = [...mocked.registerCalls].reverse().find((c) => c.acc === acc)
  if (!call) throw new Error(`没有注册过 ${acc}`)
  return call.fn
}

describe('registerMediaKeys', () => {
  beforeEach(() => {
    mocked.registerCalls.length = 0
    mocked.unregisterCalls.length = 0
    mocked.held.clear()
    mocked.unavailable.clear()
    mocked.throws = false
    live = []
  })

  afterEach(() => {
    for (const reg of live) reg.unregister()
    live = []
  })

  it('把 4 个候选加速器全部注册上，并报告注册结果', () => {
    const { handlers } = makeHandlers()
    const reg = register(handlers)

    expect(mocked.registerCalls.map((c) => c.acc)).toEqual([
      'MediaPlayPause', 'MediaPlay', 'MediaNextTrack', 'MediaPreviousTrack',
    ])
    expect(reg.registered).toEqual([
      'MediaPlayPause', 'MediaPlay', 'MediaNextTrack', 'MediaPreviousTrack',
    ])
    expect(reg.failed).toEqual([])
  })

  // 这一条是「不同键盘写法不同」的正面证据：MediaPlayPause 与 MediaPlay
  // 必须接同一个动作（两台机器上生效的是其中一个），next / prev 各接各的。
  it('每个加速器接的是它该接的动作', () => {
    const { handlers, calls } = makeHandlers()
    register(handlers)

    callbackOf('MediaPlayPause')()
    callbackOf('MediaPlay')()
    expect(calls.playPause).toBe(2)
    callbackOf('MediaNextTrack')()
    expect(calls.next).toBe(1)
    callbackOf('MediaPreviousTrack')()
    expect(calls.prev).toBe(1)
    expect(calls).toEqual({ playPause: 2, next: 1, prev: 1 })
  })

  it('拿不到的加速器只影响自己：其他照常注册，且被列进 failed', () => {
    mocked.unavailable.add('MediaPlayPause')
    const { handlers, calls } = makeHandlers()
    const reg = register(handlers)

    expect(reg.registered).toEqual(['MediaPlay', 'MediaNextTrack', 'MediaPreviousTrack'])
    expect(reg.failed).toEqual(['MediaPlayPause'])
    // 拿不到的那个没有回调可接，但它失败不影响同组的候选：MediaPlay 照常驱动动作
    callbackOf('MediaPlay')()
    callbackOf('MediaNextTrack')()
    expect(calls).toEqual({ playPause: 1, next: 1, prev: 0 })
  })

  it('某个加速器注册时抛异常也不影响其他（平台不认识这个写法）', () => {
    mocked.throws = true
    const { handlers } = makeHandlers()
    const reg = register(handlers)

    expect(reg.registered).toEqual([])
    expect(reg.failed).toEqual([
      'MediaPlayPause', 'MediaPlay', 'MediaNextTrack', 'MediaPreviousTrack',
    ])
    expect(mocked.held.size).toBe(0)
  })

  it('注销时只注销本次真正拿到的那几个（没拿到的不用碰）', () => {
    mocked.unavailable.add('MediaNextTrack')
    const { handlers } = makeHandlers()
    const reg = register(handlers)

    reg.unregister()

    expect(mocked.unregisterCalls).toEqual(['MediaPlayPause', 'MediaPlay', 'MediaPreviousTrack'])
    expect(mocked.held.size).toBe(0)
  })

  it('注销之后再调一次是空操作（幂等，不会去注销别人的注册）', () => {
    const { handlers } = makeHandlers()
    const reg = register(handlers)

    reg.unregister()
    reg.unregister()

    expect(mocked.unregisterCalls).toEqual([
      'MediaPlayPause', 'MediaPlay', 'MediaNextTrack', 'MediaPreviousTrack',
    ])
  })

  // 第二次 registerMediaKeys 若去重注册，会把第一次的回调顶掉，而第一次的
  // 注销函数又会把（现在是别人的）注册销掉——两边的清理互相拆台。
  it('第二次调用不会重复注册：已占住的直接跳过，也不把它们算成失败', () => {
    const first = makeHandlers()
    const second = makeHandlers()

    const reg1 = register(first.handlers)
    const callsAfterFirst = mocked.registerCalls.length
    const reg2 = register(second.handlers)

    expect(mocked.registerCalls.length).toBe(callsAfterFirst)
    expect(reg2.registered).toEqual([])
    expect(reg2.failed).toEqual([])
    // R6：第三种状态必须自己有一份名单。因「已占住」而跳过的既不成功也不失败，
    // 只读 registered + failed 会以为这次调用把四个候选都试过了。
    expect(reg2.skipped).toEqual([
      'MediaPlayPause', 'MediaPlay', 'MediaNextTrack', 'MediaPreviousTrack',
    ])
    expect(reg1.skipped).toEqual([])

    // 第一次的回调没被顶掉：按键仍然只驱动第一份 handlers
    callbackOf('MediaNextTrack')()
    expect(first.calls.next).toBe(1)
    expect(second.calls.next).toBe(0)

    // 第二次的注销是空操作，第一次照常解得干净
    reg2.unregister()
    expect(mocked.held.size).toBe(4)
    reg1.unregister()
    expect(mocked.held.size).toBe(0)
  })

  it('第一次注销之后可以重新注册（登出登入不至于把媒体键永久丢掉）', () => {
    const first = makeHandlers()
    const reg1 = register(first.handlers)
    reg1.unregister()

    const second = makeHandlers()
    const reg2 = register(second.handlers)

    expect(reg2.registered).toEqual([
      'MediaPlayPause', 'MediaPlay', 'MediaNextTrack', 'MediaPreviousTrack',
    ])
    callbackOf('MediaNextTrack')()
    expect(second.calls.next).toBe(1)
  })
})
