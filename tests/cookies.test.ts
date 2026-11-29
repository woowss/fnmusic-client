import { describe, it, expect } from 'vitest'
import { CookieJar } from '../src/main/api/cookies'

function resWithSetCookie(...values: string[]): Response {
  const headers = new Headers()
  for (const v of values) headers.append('set-cookie', v)
  return new Response(null, { headers })
}

describe('CookieJar', () => {
  // 下面每个用例只【隔离】一个分支：改动对应分支时至少有一条用例会红。
  // 断言存活状态而不只是被删状态——只断言"没了"的写法，在实现把 jar 整个清空时
  // 依然会绿，等于没有回归保护。

  it('从 set-cookie 收集 cookie', () => {
    const jar = new CookieJar()
    jar.setFromResponse(resWithSetCookie('os-access-code=abc123; Path=/; HttpOnly'))
    expect(jar.get('os-access-code')).toBe('abc123')
  })

  it('setFromResponse 只取首个 name=value，丢弃 Path/HttpOnly 等属性段', () => {
    // 隔离"截断属性"这一分支：若实现按 = 盲切而不先按 ; 截断，
    // value 会变成 'abc123; Path'，header() 里就会混进属性，本用例变红。
    const jar = new CookieJar()
    jar.setFromResponse(resWithSetCookie('os-access-code=abc123; Path=/; HttpOnly'))
    expect(jar.header()).toBe('os-access-code=abc123')
  })

  it('setFromResponse 吸收同一次响应里的多个 set-cookie', () => {
    // 隔离遍历分支：飞牛服务端会同时下发访问码与登录态，
    // 只吸收第一个的话这条会红。
    const jar = new CookieJar()
    jar.setFromResponse(
      resWithSetCookie('os-access-code=ac; Path=/', 'music-token=tk; Path=/; HttpOnly'),
    )
    expect(jar.get('os-access-code')).toBe('ac')
    expect(jar.get('music-token')).toBe('tk')
  })

  it('setFromResponse 忽略缺名字的畸形 cookie，且不影响同批合法 cookie', () => {
    // 隔离 idx > 0 这个守卫：若放宽成 idx >= 0，会塞进一个空名 cookie，
    // header() 变成 '=nobody; os-access-code=ac'，本用例变红。
    const jar = new CookieJar()
    jar.setFromResponse(resWithSetCookie('=nobody; Path=/', 'os-access-code=ac; Path=/'))
    expect(jar.header()).toBe('os-access-code=ac')
  })

  it('header() 拼接多个 cookie', () => {
    const jar = new CookieJar()
    jar.set('music-token', 'tk')
    jar.set('os-access-code', 'ac')
    expect(jar.header()).toBe('music-token=tk; os-access-code=ac')
  })

  it('无 cookie 时 header() 返回空串', () => {
    expect(new CookieJar().header()).toBe('')
  })

  it('clearToken 只删 music-token，保留访问码 cookie', () => {
    const jar = new CookieJar()
    jar.set('music-token', 'tk')
    jar.set('os-access-code', 'ac')
    jar.clearToken()
    expect(jar.get('music-token')).toBeUndefined()
    // 关键：访问码必须【仍在】。清空整个 jar 的实现会让上一行也通过，
    // 只有这一行能把那种实现挡下来。
    expect(jar.get('os-access-code')).toBe('ac')
  })

  it('delete 只删指定名字，其余 cookie 原样保留', () => {
    const jar = new CookieJar()
    jar.set('music-token', 'tk')
    jar.set('os-access-code', 'ac')
    jar.delete('music-token')
    expect(jar.get('music-token')).toBeUndefined()
    expect(jar.get('os-access-code')).toBe('ac')
    expect(jar.header()).toBe('os-access-code=ac')
  })

  it('后设置的 cookie 覆盖同名旧值', () => {
    const jar = new CookieJar()
    jar.set('music-token', 'old')
    jar.set('music-token', 'new')
    expect(jar.get('music-token')).toBe('new')
    expect(jar.header()).toBe('music-token=new')
  })

  it('运行时缺少 getSetCookie() 时抛错，而非静默丢弃全部 cookie', () => {
    // 隔离能力探测分支：若退化成返回空数组，两个必需 cookie 会被静默丢弃，
    // jar 看起来"正常"但什么都没存下，故障要到很久之后的 401 / 99999 才暴露。
    // 本用例要求该分支【立刻可见】。
    const jar = new CookieJar()
    const fake = { headers: {} } as unknown as Response
    // 匹配守卫自己的文案而非 /getSetCookie/：后者会被
    // "headers.getSetCookie is not a function" 这类 TypeError 意外满足，
    // 那样即使删掉显式守卫，本用例依然绿。
    expect(() => jar.setFromResponse(fake)).toThrowError(/无法可靠读取 cookie/)
    // 抛错路径不应有任何副作用：jar 保持为空，而不是被写入半截数据。
    expect(jar.header()).toBe('')
  })
})
