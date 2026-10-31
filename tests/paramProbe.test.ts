import { describe, it, expect } from 'vitest'
import { createParamProbe, isBadRequest } from '../src/main/api/paramProbe'
import { FnMusicApiError } from '../src/main/api/envelope'

/**
 * 端点参数名探测器。
 *
 * 它要挡住的是一类**静默**失败：这套 API 的参数名写错不回错误码以外的任何东西
 * （code 100002，HTTP 仍是 200），界面上就是「这张专辑一首歌都没有」。
 * 所以这个文件的重点全在「什么时候继续试下一个候选、什么时候必须立刻停」。
 */

function badRequest(): FnMusicApiError {
  return new FnMusicApiError('bad-request', 'invalid arguments', 100002, 200)
}

describe('isBadRequest', () => {
  it('认 code 100002 那一类', () => {
    expect(isBadRequest(badRequest())).toBe(true)
  })

  it('不把别的错误当成参数名问题', () => {
    expect(isBadRequest(new FnMusicApiError('unauthorized', '未登录', 99999, 401))).toBe(false)
    expect(isBadRequest(new FnMusicApiError('network', '连不上'))).toBe(false)
    expect(isBadRequest(new Error('随便什么错'))).toBe(false)
    expect(isBadRequest(null)).toBe(false)
  })
})

describe('createParamProbe', () => {
  it('第一个候选就成功时就用它', async () => {
    const probe = createParamProbe(['albumGUID', 'guid'])
    const tried: string[] = []
    const value = await probe.run(async (p) => {
      tried.push(p)
      return `${p}-ok`
    })
    expect(value).toBe('albumGUID-ok')
    expect(tried).toEqual(['albumGUID'])
    expect(probe.resolvedParam()).toBe('albumGUID')
  })

  it('第一个被判参数错时继续试下一个', async () => {
    const probe = createParamProbe(['albumGUID', 'albumGuid', 'guid'])
    const tried: string[] = []
    const value = await probe.run(async (p) => {
      tried.push(p)
      if (p === 'guid') return '第三个才对'
      throw badRequest()
    })
    expect(value).toBe('第三个才对')
    expect(tried).toEqual(['albumGUID', 'albumGuid', 'guid'])
    expect(probe.resolvedParam()).toBe('guid')
  })

  it('定下来之后就用缓存，不再逐个试', async () => {
    const probe = createParamProbe(['albumGUID', 'guid'])
    const tried: string[] = []
    const call = async (p: string): Promise<string> => {
      tried.push(p)
      if (p !== 'guid') throw badRequest()
      return 'ok'
    }
    await probe.run(call)
    tried.length = 0
    await probe.run(call)
    await probe.run(call)
    // 后面两次每次只发一个请求
    expect(tried).toEqual(['guid', 'guid'])
  })

  it('缓存的名字这次不认了（换服务器/升级）时重新探测', async () => {
    const probe = createParamProbe(['albumGUID', 'guid'])
    let good = 'guid'
    const tried: string[] = []
    const call = async (p: string): Promise<string> => {
      tried.push(p)
      if (p !== good) throw badRequest()
      return `ok:${p}`
    }
    await probe.run(call)
    expect(probe.resolvedParam()).toBe('guid')

    // 服务端换成只认 albumGUID 了
    good = 'albumGUID'
    tried.length = 0
    const value = await probe.run(call)
    expect(value).toBe('ok:albumGUID')
    expect(probe.resolvedParam()).toBe('albumGUID')
    // 第一次的 'guid' 是走缓存失败的那次，之后才是逐个候选
    expect(tried).toEqual(['guid', 'albumGUID'])
  })

  it('非参数错立刻抛出，不拿别的候选再打一遍', async () => {
    const probe = createParamProbe(['albumGUID', 'albumGuid', 'guid'])
    const tried: string[] = []
    await expect(
      probe.run(async (p) => {
        tried.push(p)
        throw new FnMusicApiError('network', '连不上')
      }),
    ).rejects.toThrow('连不上')
    // 网络故障跟参数名无关，多试两个名字只会把一次故障放大成三次请求
    expect(tried).toEqual(['albumGUID'])
    expect(probe.resolvedParam()).toBeNull()
  })

  it('所有候选都被判参数错时，抛出最后一个（message 里带 code）', async () => {
    const probe = createParamProbe(['albumGUID', 'guid'])
    await expect(probe.run(async () => { throw badRequest() })).rejects.toMatchObject({
      kind: 'bad-request',
      code: 100002,
    })
    expect(probe.resolvedParam()).toBeNull()
  })

  it('探测失败之后下一次调用会重新试（不会把自己锁死在失败态）', async () => {
    const probe = createParamProbe(['albumGUID'])
    await expect(probe.run(async () => { throw badRequest() })).rejects.toThrow()
    const value = await probe.run(async () => '这次好了')
    expect(value).toBe('这次好了')
    expect(probe.resolvedParam()).toBe('albumGUID')
  })

  it('没有候选时直接报错（这是编程错误，不是运行时故障）', () => {
    expect(() => createParamProbe([])).toThrow()
  })
})