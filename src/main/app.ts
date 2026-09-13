import { randomBytes } from 'node:crypto'
import type {
  Album, Artist, AuthStatus, LoginInput, Paged, Result, ServerConfig, Track,
} from '@shared/types'
import { FnMusicClient } from './api/client'
import { API_PREFIX, EP } from './api/endpoints'
import { errorToApiError, FnMusicApiError } from './api/envelope'
import { startStreamRelay, type RelayHandle } from './relay'
import type { CredentialStore } from './credentials'

export interface AppDeps {
  credentialStore: CredentialStore | null
}

export interface AppState {
  status(): AuthStatus
  /** 当前已登录服务器的源；未登录为 null。证书白名单据此动态放行。 */
  currentOrigin(): string | null
  login(input: LoginInput): Promise<Result<AuthStatus>>
  logout(): void
  listTracks(page: number, size: number): Promise<Result<Paged<Track>>>
  listAlbums(page: number, size: number): Promise<Result<Paged<Album>>>
  listArtists(page: number, size: number): Promise<Result<Paged<Artist>>>
  coverUrl(coverId: string): Promise<Result<string>>
  streamUrl(guid: string): Promise<Result<string>>
  close(): Promise<void>
}

async function ok<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await fn() }
  } catch (err) {
    return { ok: false, error: errorToApiError(err) }
  }
}

/**
 * 应用级单例：持有客户端、本地代理与登录态。
 *
 * 刻意不依赖 Electron（凭据存储由外部注入），因此可以在普通 Node 下测试。
 * 凭据只在这里的内存里流转，任何返回给渲染进程的结构都由 currentStatus() 统一构造，
 * 不得夹带 token / 口令 / 访问码。
 */
export function createApp(deps: AppDeps): AppState {
  let client: FnMusicClient | null = null
  let relay: RelayHandle | null = null
  let serverName: string | null = null
  let userName: string | null = null
  let savedUsername: string | null = null
  let rememberPassword = false

  function requireClient(): FnMusicClient {
    if (!client || !client.hasToken) {
      // 必须抛 FnMusicApiError，errorToApiError 才会映射出 kind='unauthorized'；
      // 抛普通 Error 会被归为 'unknown'，测试会失败。
      throw new FnMusicApiError('unauthorized', '未登录', 99999, 401)
    }
    return client
  }

  function currentStatus(): AuthStatus {
    return {
      loggedIn: client !== null && client.hasToken,
      userName,
      serverName,
      rememberPassword,
      savedUsername,
    }
  }

  const state: AppState = {
    status: currentStatus,

    currentOrigin(): string | null {
      return client?.baseOrigin ?? null
    },

    async login(input: LoginInput): Promise<Result<AuthStatus>> {
      try {
        // 换服务器 / 重新登录：先关掉旧代理，它的上游闭包还拎着上一台服务器的
        // cookie，留着就会把旧凭据继续注入到一个已经不属于当前会话的端口上。
        if (relay) { await relay.close(); relay = null }

        const next = new FnMusicClient({ origin: input.origin })
        await next.verifyAccessCode(input.accessCode)
        const loginResult = await next.login(input.username, input.password)

        // 启动探测：/sys/config 免鉴权，用于确认服务器可达并拿版本
        const cfg = await next.getPublic<ServerConfig>(EP.sysConfig)

        // 启动本地资源代理，注入带凭据的上游取数函数。
        // 代理先起、状态后提交：startStreamRelay 若抛（端口/权限等），
        // 不能留下「status 说已登录、playback 却永远拿不到地址」的半登录态。
        const nextRelay = await startStreamRelay({
          token: randomBytes(16).toString('hex'),

          upstream: async (guid, headers) => {
            const origin = client!.baseOrigin
            const url = `${origin}${API_PREFIX}${EP.stream}?guid=${encodeURIComponent(guid)}`
            const first = await fetch(url, {
              headers: { ...headers, Cookie: client!.cookieHeader() },
              redirect: 'manual',
            })
            // 网盘来源的曲目会 302 跳 CDN。
            // 同源跳转保留凭据；跨源必须剥离，否则 music-token 会泄露给第三方 CDN。
            if (first.status >= 300 && first.status < 400) {
              const loc = first.headers.get('location')
              if (!loc) return first
              const target = new URL(loc, url)
              const sameOrigin = target.origin === new URL(origin).origin
              return fetch(target.toString(), {
                headers: sameOrigin ? { ...headers, Cookie: client!.cookieHeader() } : { ...headers },
                redirect: 'follow',
              })
            }
            return first
          },

          upstreamCover: async (coverId) => {
            const origin = client!.baseOrigin
            return fetch(
              `${origin}${API_PREFIX}${EP.staticCover}?coverId=${encodeURIComponent(coverId)}`,
              { headers: { Cookie: client!.cookieHeader() } }
            )
          },
        })

        client = next
        relay = nextRelay
        userName = loginResult.user.name
        serverName = cfg.serverName
        rememberPassword = input.rememberPassword
        savedUsername = input.username

        // 落盘只发生在【整条链路都成功之后】。失败路径写凭据会把错误口令
        // 永久留在磁盘上，下次启动还会拿它自动重试。
        if (deps.credentialStore) {
          if (input.rememberPassword) {
            deps.credentialStore.save({
              origin: input.origin,
              username: input.username,
              password: input.password,
              accessCode: input.accessCode,
            })
          } else {
            deps.credentialStore.save({
              origin: input.origin,
              username: input.username,
              accessCode: input.accessCode,
            })
          }
        }

        return { ok: true, value: currentStatus() }
      } catch (err) {
        return { ok: false, error: errorToApiError(err) }
      }
    },

    logout(): void {
      client = null
      userName = null
      serverName = null
      if (relay) { void relay.close(); relay = null }
    },

    listTracks(page, size) {
      return ok(async () => requireClient().get<Paged<Track>>(EP.trackList, { page, size }))
    },

    listAlbums(page, size) {
      return ok(async () => requireClient().get<Paged<Album>>(EP.albumList, { page, size }))
    },

    listArtists(page, size) {
      return ok(async () => requireClient().get<Paged<Artist>>(EP.artistList, { page, size }))
    },

    async coverUrl(coverId: string): Promise<Result<string>> {
      return ok(async () => {
        requireClient()
        if (!relay) throw new Error('资源代理未启动')
        // 封面同样必须走本地代理：渲染进程的 <img> 带不了 Cookie，
        // 也过不了自签证书校验，直连 NAS 会拿不到图。
        return relay.coverUrl(coverId)
      })
    },

    async streamUrl(guid: string): Promise<Result<string>> {
      return ok(async () => {
        requireClient()
        if (!relay) throw new Error('流代理未启动')
        return relay.url(guid)
      })
    },

    async close(): Promise<void> {
      if (relay) await relay.close()
      relay = null
    },
  }

  return state
}
