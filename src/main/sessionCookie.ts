export interface SessionCookieDetails {
  url: string
  name: 'music-token'
  value: string
  httpOnly: true
  secure: boolean
  path: '/'
}

export interface SessionCookieJar {
  set(details: SessionCookieDetails): Promise<unknown>
  remove(url: string, name: 'music-token'): Promise<unknown>
}

/** Serialize Electron cookie writes/removals while preserving set failures for login(). */
export function createSessionTokenWriter(jar: SessionCookieJar): (origin: string, token: string | null) => Promise<void> {
  let tail: Promise<void> = Promise.resolve()

  return (origin, token) => {
    const operation = tail.then(async () => {
      if (token === null) {
        try {
          await jar.remove(origin, 'music-token')
        } catch {
          // Session teardown is best-effort; callers must never receive an unhandled cleanup rejection.
        }
        return
      }

      await jar.set({
        url: origin,
        name: 'music-token',
        value: token,
        httpOnly: true,
        secure: origin.startsWith('https://'),
        path: '/',
      })
    })

    // The caller sees this operation's set rejection. The queue tail resolves either way so a
    // later logout or winning login still runs after it.
    tail = operation.catch(() => {})
    return operation
  }
}
