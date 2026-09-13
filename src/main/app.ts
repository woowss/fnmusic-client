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
  /**
   * 注入的 fetch。生产由 index.ts 传 net.fetch（Chromium 网络栈 + 证书白名单，
   * 见 net.ts 里 setCertificateVerifyProc 的说明）；测试不传则回落全局 fetch。
   * 本文件刻意 Electron-free，绝不在这一层 import electron。
   */
  fetchImpl?: typeof fetch
  /**
   * 会话 token 变更回调：登录成功拿到 userToken 时回调 (origin, token)，
   * 登出 / 登录失败时回调 (origin, null)。生产由 index.ts 实现——net.fetch 走
   * Chromium 栈，禁止手动 `Cookie` 头，而 music-token 是从登录响应的 JSON body 里
   * 取的（不是 Set-Cookie），Chromium 不会自动存，必须显式写进会话的 cookie 存储。
   * 返回 Promise 供 login() await（C6）：token 必须在状态提交、渲染进程开始拉取
   * 之前就位，否则一个强制鉴权的 NAS 会对第一次 listTracks 回 401。
   * 测试不传。凭据仍只留在主进程内存。
   */
  onSessionToken?(origin: string, token: string | null): void | Promise<void>
}

export interface AppState {
  status(): AuthStatus
  /** 当前已登录（或正在登录中）服务器的源；两者皆无时为 null。证书白名单据此动态放行。 */
  currentOrigin(): string | null
  login(input: LoginInput): Promise<Result<AuthStatus>>
  logout(): void
  listTracks(page: number, size: number): Promise<Result<Paged<Track>>>
  listAlbums(page: number, size: number): Promise<Result<Paged<Album>>>
  listArtists(page: number, size: number): Promise<Result<Paged<Artist>>>
  listFavorites(page: number, size: number): Promise<Result<Paged<Track>>>
  listHistory(page: number, size: number): Promise<Result<Paged<Track>>>
  searchTracks(query: string, page: number, size: number): Promise<Result<Paged<Track>>>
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
  // 本应用所有真实流量都走这个 fetch：生产是 net.fetch，测试是全局 fetch。
  // 两个上游闭包与 FnMusicClient 都从这里拿，绝不各自 import electron。
  const fetchImpl = deps.fetchImpl ?? fetch
  let client: FnMusicClient | null = null
  let relay: RelayHandle | null = null
  let serverName: string | null = null
  let userName: string | null = null
  // 正在登录中的源（client 尚未提交）。证书白名单据此在第一次网络调用之前
  // 就放行用户刚填的那个主机：全新安装首次登录自签 NAS 时 client 还是 null，
  // 只看 client 会让 verifyAccessCode 被白名单自身拦下。
  let pendingOrigin: string | null = null

  // 读回上次落盘的凭据，只为让 Task 9 的登录表单能预填。
  // 跨出主进程的**只有用户名**与「有没有存过口令」这一个布尔位：
  // 口令与访问码留在存储里，绝不进入 AuthStatus、绝不跨 IPC 边界。
  const saved = deps.credentialStore?.load() ?? null
  let savedUsername: string | null = saved?.username ?? null
  let rememberPassword = saved?.password !== undefined

  // 登录代次。login 开头自增（同步），提交状态前核对。
  // 没有它，并发登录里先发起的那次也会去 startStreamRelay，建出来的监听端口
  // 没有任何人拿得到地址（令牌从未下发），却会按【当前】会话的凭据向上游注入
  // cookie —— 一个永远关不掉的孤儿代理。logout 也自增，好让在途的 login
  // 不能把刚被拆掉的会话重新提交回来。
  let loginGeneration = 0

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
      // pendingOrigin 优先：登录中（含换服务器重登）时白名单应指向【正在连接】的主机，
      // 而不是旧的 client。提交后 pendingOrigin 置空，才回落到 client.baseOrigin。
      return pendingOrigin ?? client?.baseOrigin ?? null
    },

    async login(input: LoginInput): Promise<Result<AuthStatus>> {
      // 代次在进入 try 之前自增，且是同步的：并发登录里只有最后发起的那次
      // 能通过下面的代次核对。放在 try 内会让「被取代」也走 catch 的状态清理。
      const generation = ++loginGeneration
      try {
        // 换服务器 / 重新登录：先关掉旧代理，它的上游闭包还拎着上一台服务器的
        // cookie，留着就会把旧凭据继续注入到一个已经不属于当前会话的端口上。
        if (relay) { await relay.close(); relay = null }

        const next = new FnMusicClient({ origin: input.origin, fetchImpl: deps.fetchImpl })
        // 在第一次网络调用之前就把「正在连接的主机」记进白名单：证书策略据此放行
        // 自签证书，否则全新安装首次登录会在 client 尚未提交时被白名单自身拦下。
        pendingOrigin = next.baseOrigin
        await next.verifyAccessCode(input.accessCode)
        const loginResult = await next.login(input.username, input.password)

        // 启动探测：/sys/config 免鉴权，用于确认服务器可达并拿版本
        const cfg = await next.getPublic<ServerConfig>(EP.sysConfig)

        // 启动本地资源代理，注入带凭据的上游取数函数。
        // 代理先起、状态后提交：startStreamRelay 若抛（端口/权限等），
        // 不能留下「status 说已登录、playback 却永远拿不到地址」的半登录态。
        const nextRelay = await startStreamRelay({
          token: randomBytes(16).toString('hex'),

          // C4：闭包显式捕获本此登录的 `next`（const），而非可变的 `client`。
          // 捕获 client 会让「某个 relay 跨 client 重赋值存活」时静默注入错误会话的
          // 凭据——那是泄漏向量而不只是 bug。这里每次登录建出的 relay 只认自己的凭据。
          upstream: async (guid, headers, signal) => {
            const origin = next.baseOrigin
            const url = `${origin}${API_PREFIX}${EP.stream}?guid=${encodeURIComponent(guid)}`
            // C5：net.fetch 下 redirect:'manual' 会直接 reject（"Redirect was cancelled"），
            // 拿不到 3xx 响应——旧的手动同源/跨源剥离分支因此不可达，302 一律变 502。
            // 改 redirect:'follow' 由 Chromium 栈自己跟跳（网盘曲目 302 → CDN）。
            // 凭据安全不再靠这里剥 Cookie 头，而靠 Chromium 按 host 隔离的 cookie
            // 作用域：music-token / os-access-code 都是 host-only cookie，跨源跳转
            // 天然不带（见 index.ts onSessionToken 与 net.ts 的注释）。这里不再手动拼
            // Cookie 头（C7：net.fetch 会静默丢弃它，留着只会误导读者）。
            return fetchImpl(url, { headers, redirect: 'follow', signal })
          },

          upstreamCover: async (coverId, signal) => {
            const origin = next.baseOrigin
            const url = `${origin}${API_PREFIX}${EP.staticCover}?coverId=${encodeURIComponent(coverId)}`
            // 与 stream 上游对称（C5/C7）：封面也会 302 跳图床，net.fetch 下必须
            // redirect:'follow'，跨源跳转的凭据剥离由 Chromium 的 cookie 作用域保证。
            return fetchImpl(url, { redirect: 'follow', signal })
          },
        })

        // 上面几处 await 期间可能又发起了一次 login（渲染进程连点登录），
        // 或者用户已经 logout。本次都已被取代：既不能提交状态，也不能把刚
        // 建好的代理留在那儿。丢给 catch 处理，那里同样只清理仍是最新的那次。
        if (generation !== loginGeneration) {
          await nextRelay.close()
          throw new FnMusicApiError('unknown', '本次登录已被更新的登录请求取代')
        }

        client = next
        pendingOrigin = null
        relay = nextRelay
        userName = loginResult.user.name
        serverName = cfg.serverName
        rememberPassword = input.rememberPassword
        savedUsername = input.username

        // 会话 token 必须在状态提交、渲染进程开始拉取之前就位：
        // net.fetch 禁止手动 Cookie 头，music-token 必须由 Electron 边界
        // 写进 Chromium 会话的 cookie 存储，后续请求才会自动带上它。
        // C6：必须 await——不 await 就没有顺序保证，一个强制鉴权的 NAS 会对
        // 第一次 listTracks 回 401。
        await deps.onSessionToken?.(input.origin, loginResult.userToken)

        // 落盘只发生在【整条链路都成功之后】。失败路径写凭据会把错误口令
        // 永久留在磁盘上，下次启动还会拿它自动重试。
        //
        // 但 save 跑在状态提交与代理启动【之后】：它抛出（safeStorage 不可用、
        // writeFileSync 的 EACCES / ENOSPC）只意味着「下次要重新登录」，
        // 本次会话照常可用。不包起来的话 catch 会把一次**已经成功**的登录
        // 报成 ok:false，而 status().loggedIn 已是 true —— 自相矛盾。
        //
        // C3：不再持久化 accessCode。Phase 1 没有任何代码消费它——启动时
        // index.ts 只读 saved.origin、createApp 只读 saved.username 与
        // saved.password。存一个用不到的访问码违反最小暴露，故删除。
        // StoredCredentials.accessCode 字段保留仅为向后兼容旧 credentials.bin。
        if (deps.credentialStore) {
          try {
            deps.credentialStore.save(
              input.rememberPassword
                ? { origin: input.origin, username: input.username, password: input.password }
                : { origin: input.origin, username: input.username },
            )
          } catch {
            // 只吞「记账失败」这一种：不打印（消息里可能带路径），不改登录结果。
          }
        }

        return { ok: true, value: currentStatus() }
      } catch (err) {
        // 失败路径不留半状态：旧代理已在开头关掉，此时若 client 还留着，
        // status() 会说「已登录」，而 streamUrl() / coverUrl() 永远返回
        // 「代理未启动」—— 用户看到的是「登录着但什么都放不出来」。
        //
        // 只在本次仍是最新的登录时才清：被取代的那次不能把胜出者的状态抹掉。
        if (generation === loginGeneration) {
          client = null
          pendingOrigin = null
          userName = null
          serverName = null
          if (relay) { void relay.close(); relay = null }
          // C8：失败路径同样要移除会话 token，让「会话结束即移除凭据」成为真不变量，
          // 而不是只在成功路径 / 显式 logout 成立。否则重登失败后旧的 music-token
          // 会留在 Chromium 会话 cookie 存储里（client 已空、relay 已关，成了悬空凭据）。
          void deps.onSessionToken?.(input.origin, null)
        }
        return { ok: false, error: errorToApiError(err) }
      }
    },

    logout(): void {
      // 递增代次：登出后，仍在途的那次 login 不许再把会话提交回来。
      loginGeneration++
      const origin = client?.baseOrigin ?? null
      if (origin) deps.onSessionToken?.(origin, null)
      client = null
      pendingOrigin = null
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

    listFavorites(page, size) {
      return ok(async () => requireClient().get<Paged<Track>>(EP.favoriteList, { page, size }))
    },

    listHistory(page, size) {
      return ok(async () => requireClient().get<Paged<Track>>(EP.playHistoryList, { page, size }))
    },

    searchTracks(query, page, size) {
      // 参数名是 `q`，不是 `keyword`：写错返回 code 100002 invalid arguments（HTTP 仍是 200）。
      return ok(async () => requireClient().get<Paged<Track>>(EP.searchTrack, { q: query, page, size }))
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
