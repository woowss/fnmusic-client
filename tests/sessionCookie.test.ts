import { describe, expect, it, vi } from 'vitest'
import { createSessionTokenWriter } from '../src/main/sessionCookie'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('session token cookie serialization', () => {
  it('serializes a pending set, logout removal, and the next same-origin login', async () => {
    const setGate = deferred<void>()
    const events: string[] = []
    let cookie: string | null = null
    const writer = createSessionTokenWriter({
      set: vi.fn(async ({ value }) => {
        events.push(`set:start:${value}`)
        if (value === 'old-token') await setGate.promise
        cookie = value
        events.push(`set:end:${value}`)
      }),
      remove: vi.fn(async () => {
        events.push('remove')
        cookie = null
      }),
    })

    const oldLogin = writer('https://same.test', 'old-token')
    const logout = writer('https://same.test', null)
    const winningLogin = writer('https://same.test', 'new-token')
    await Promise.resolve()
    expect(events).toEqual(['set:start:old-token'])

    setGate.resolve()
    await Promise.all([oldLogin, logout, winningLogin])

    expect(events).toEqual([
      'set:start:old-token',
      'set:end:old-token',
      'remove',
      'set:start:new-token',
      'set:end:new-token',
    ])
    expect(cookie).toBe('new-token')
  })

  it('propagates set failure while allowing a later removal to run', async () => {
    const remove = vi.fn(async () => undefined)
    const writer = createSessionTokenWriter({
      set: vi.fn(async () => { throw new Error('private cookie-store failure') }),
      remove,
    })

    await expect(writer('https://same.test', 'bad-token')).rejects.toThrow('private cookie-store failure')
    await expect(writer('https://same.test', null)).resolves.toBeUndefined()
    expect(remove).toHaveBeenCalledWith('https://same.test', 'music-token')
  })

  it('swallows removal failures as cleanup while keeping the queue usable', async () => {
    const values: string[] = []
    const writer = createSessionTokenWriter({
      set: vi.fn(async ({ value }) => { values.push(value) }),
      remove: vi.fn(async () => { throw new Error('remove failure') }),
    })

    await expect(writer('https://same.test', null)).resolves.toBeUndefined()
    await writer('https://same.test', 'winner-token')
    expect(values).toEqual(['winner-token'])
  })
})
