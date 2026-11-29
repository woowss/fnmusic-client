import { createHash, randomBytes } from 'node:crypto'
import type {
  Album, Artist, AuthStatus, LoginInput, LyricData,
  MusicPipeCommand, MusicPipeEvent, MusicPipeExecuteOptions,
  MusicPipeImportResult, MusicPipeStateSnapshot,
  NasAutoSyncEvent, NasAutoSyncStateSnapshot, NasAutoSyncSubscribeOptions,
  NasBackfillScanResult,
  NasCloudBackfillStartOptions, NasCloudBackfillStartResult,
  NasSavePlaylistAdvanceResult, NasSavePlaylistJobDetail, NasSavePlaylistJobSummary,
  NasSavePlaylistOption, NasSavePlaylistSnapshot, NasSavePlaylistTracksResult,
  NasSaveQuality, NasSaveSearchResult, NasSaveStatusSnapshot, NasSaveTrackOutcome,
  Paged, Playlist, Result, ServerConfig, Track,
} from '@shared/types'
import { FnMusicClient } from './api/client'
import { API_PREFIX, EP } from './api/endpoints'
import { errorToApiError, FnMusicApiError } from './api/envelope'
import { createParamProbe } from './api/paramProbe'
import { startStreamRelay, type RelayHandle } from './relay'
import type { CredentialStore } from './credentials'
import { createNasSaveService } from './nasSave'
import { createMusicPipeService } from './musicPipe'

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
  /** 打开本地音频/.ncm 文件选择框（用于 musicpipe 收件箱导入）。 */
  pickMusicPipeFiles?(): Promise<string[]>
  /** 本地 musicpipe 状态与日志实时推送回调。 */
  onMusicPipeEvent?(event: MusicPipeEvent): void
  /** 本地 musicpipe 自动监听持久化文件路径。 */
  musicPipeWatchStatePath?: string
  /** 网易云自动同步状态与日志实时推送回调。 */
  onNasAutoSyncEvent?(event: NasAutoSyncEvent): void
}

export interface AppState {
  status(): AuthStatus
  /** 当前已登录（或正在登录中）服务器的源；两者皆无时为 null。证书白名单据此动态放行。 */
  currentOrigin(): string | null
  login(input: LoginInput): Promise<Result<AuthStatus>>
  /**
   * 用落盘的凭据开机自动登录。不接受任何参数——凭据只能来自加密存储，
   * 这样渲染进程既没法塞别人的口令进来，也没法把它当成绕过访问码校验的入口。
   */
  autoLogin(): Promise<Result<AuthStatus>>
  logout(): void
  listTracks(page: number, size: number): Promise<Result<Paged<Track>>>
  listAlbums(page: number, size: number): Promise<Result<Paged<Album>>>
  listArtists(page: number, size: number): Promise<Result<Paged<Artist>>>
  listPlaylists(page: number, size: number): Promise<Result<Paged<Playlist>>>
  playlistDetail(guid: string): Promise<Result<Playlist>>
  listPlaylistTracks(guid: string, page: number, size: number): Promise<Result<Paged<Track>>>
  listFavorites(page: number, size: number): Promise<Result<Paged<Track>>>
  setFavorite(guid: string, favorite: boolean): Promise<Result<void>>
  listHistory(page: number, size: number): Promise<Result<Paged<Track>>>
  /** 某个专辑下的曲目（点击专辑卡片进入详情） */
  listAlbumTracks(guid: string, page: number, size: number): Promise<Result<Paged<Track>>>
  /** 某个歌手名下的曲目（点击歌手卡片进入详情） */
  listArtistTracks(guid: string, page: number, size: number): Promise<Result<Paged<Track>>>
  /** 某个曲目的歌词。参数名是 trackGUID，见下方实现。 */
  lyric(guid: string): Promise<Result<LyricData>>
  searchTracks(query: string, page: number, size: number): Promise<Result<Paged<Track>>>
  searchAlbums(query: string, page: number, size: number): Promise<Result<Paged<Album>>>
  searchArtists(query: string, page: number, size: number): Promise<Result<Paged<Artist>>>
  coverUrl(coverId: string): Promise<Result<string>>
  streamUrl(guid: string): Promise<Result<string>>
  nasSaveStatus(): Promise<Result<NasSaveStatusSnapshot>>
  nasSaveAuthorize(): Promise<Result<NasSaveStatusSnapshot>>
  nasSaveSearch(keyword: string): Promise<Result<NasSaveSearchResult>>
  nasSaveTrack(songId: number, quality?: NasSaveQuality): Promise<Result<NasSaveTrackOutcome>>
  nasSavePlaylists(): Promise<Result<NasSavePlaylistOption[]>>
  nasSavePlaylistTracks(playlistId: number): Promise<Result<NasSavePlaylistTracksResult>>
  nasSavePlaylistSnapshot(playlistId: number): Promise<Result<NasSavePlaylistSnapshot>>
  nasSavePlaylistCreateJob(playlistId: number, sourceFingerprint: string): Promise<Result<NasSavePlaylistJobDetail>>
  nasSavePlaylistGetJob(jobId: string): Promise<Result<NasSavePlaylistJobDetail>>
  nasSavePlaylistAdvance(jobId: string): Promise<Result<NasSavePlaylistAdvanceResult>>
  nasSavePlaylistCancel(jobId: string): Promise<Result<NasSavePlaylistJobSummary>>
  nasAutoSyncState(): Promise<Result<NasAutoSyncStateSnapshot>>
  nasAutoSyncSetConfig(opts: { enabled?: boolean; intervalMin?: number }): Promise<Result<NasAutoSyncStateSnapshot>>
  nasAutoSyncSubscribe(opts: NasAutoSyncSubscribeOptions): Promise<Result<NasAutoSyncStateSnapshot>>
  nasAutoSyncUnsubscribe(playlistId: number): Promise<Result<NasAutoSyncStateSnapshot>>
  nasAutoSyncRunNow(playlistId?: number): Promise<Result<NasAutoSyncStateSnapshot>>
  nasAutoSyncClearLogs(): Promise<Result<NasAutoSyncStateSnapshot>>
  nasSaveBackfillScan(playlistId: number): Promise<Result<NasBackfillScanResult>>
  nasSaveBackfillStart(opts: NasCloudBackfillStartOptions): Promise<Result<NasCloudBackfillStartResult>>
  nasSaveBackfillStop(): Promise<Result<NasAutoSyncStateSnapshot>>
  musicPipeState(): Promise<Result<MusicPipeStateSnapshot>>
  musicPipeExecute(command: MusicPipeCommand, options?: MusicPipeExecuteOptions): Promise<Result<MusicPipeStateSnapshot>>
  musicPipeStop(): Promise<Result<MusicPipeStateSnapshot>>
  musicPipeSetWatch(enabled: boolean): Promise<Result<MusicPipeStateSnapshot>>
  musicPipePickFiles(): Promise<Result<MusicPipeImportResult>>
  musicPipeImportPaths(paths: string[]): Promise<Result<MusicPipeImportResult>>
  musicPipeClearLogs(): Promise<Result<MusicPipeStateSnapshot>>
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
  const musicPipe = createMusicPipeService({
    pickFiles: deps.pickMusicPipeFiles,
    onEvent: deps.onMusicPipeEvent,
    watchStatePath: deps.musicPipeWatchStatePath,
  })
  let client: FnMusicClient | null = null
  let relay: RelayHandle | null = null
  let serverName: string | null = null
  let userName: string | null = null
  let sessionId: string | null = null
  // 正在登录中的源（client 尚未提交）。证书白名单据此在第一次网络调用之前
  // 就放行用户刚填的那个主机：全新安装首次登录自签 NAS 时 client 还是 null，
  // 只看 client 会让 verifyAccessCode 被白名单自身拦下。
  let pendingOrigin: string | null = null

  // 读回上次落盘的凭据。
  //
  // 跨出主进程的**只有服务器地址、用户名，以及「凑不凑得齐一套自动登录凭据」
  // 这一个布尔位**：口令与访问码留在存储里，绝不进入 AuthStatus、绝不跨 IPC 边界。
  // 自动登录因此只能由主进程执行——渲染进程从头到尾没见过那两个秘密。
  const saved = deps.credentialStore?.load() ?? null
  let savedUsername: string | null = saved?.username ?? null
  let rememberPassword = saved?.password !== undefined
  let savedOrigin: string | null = saved?.origin ?? null
  // 四样俱全才算「能自动登录」：少了访问码就只能退回表单，
  // 因为 performLogin 的第一道关就是 verifyAccessCode。
  let canAutoLogin = Boolean(saved?.origin && saved.username && saved.password && saved.accessCode)
  let credentialWarning: string | null = null

  // 登录代次。login 开头自增（同步），提交状态前核对。
  // 没有它，并发登录里先发起的那次也会去 startStreamRelay，建出来的监听端口
  // 没有任何人拿得到地址（令牌从未下发），却会按【当前】会话的凭据向上游注入
  // cookie —— 一个永远关不掉的孤儿代理。logout 也自增，好让在途的 login
  // 不能把刚被拆掉的会话重新提交回来。
  let loginGeneration = 0
  const COOKIE_WRITE_ERROR = '无法保存登录会话，请检查连接后重试登录。'

  async function removeSessionToken(origin: string): Promise<void> {
    try {
      await deps.onSessionToken?.(origin, null)
    } catch {
      // Removal is cleanup. Its rejection is observed here while the serialized queue remains usable.
    }
  }

  function requireClient(): FnMusicClient {
    if (!client || !client.hasToken) {
      // 必须抛 FnMusicApiError，errorToApiError 才会映射出 kind='unauthorized'；
      // 抛普通 Error 会被归为 'unknown'，测试会失败。
      throw new FnMusicApiError('unauthorized', '未登录', 99999, 401)
    }
    return client
  }

  function nasSaveService() {
    return createNasSaveService(requireClient())
  }

  // 详情端点的参数名探测器。放在 createApp 内部而不是模块级：换一台 NAS
  // 就是换了一套服务端，探测结果不该跨会话沿用（登出重登会重建这两个）。
  const albumDetailParam = createParamProbe(['albumGUID', 'albumGuid', 'guid'])
  const artistDetailParam = createParamProbe(['artistGUID', 'artistGuid', 'guid'])

  function currentStatus(): AuthStatus {
    return {
      loggedIn: client !== null && client.hasToken,
      sessionId: client !== null && client.hasToken ? sessionId : null,
      userName,
      serverName,
      rememberPassword,
      savedUsername,
      savedOrigin,
      canAutoLogin,
      credentialWarning,
    }
  }

  /**
   * 登录的完整链路。`login`（用户在表单里手填）与 `autoLogin`（开机时用
   * 落盘的凭据）都走这一条——两条路只差「凭据从哪来」，其余每一步
   * （访问码校验、登录、取 sys/config、起代理、代次核对、落盘）必须完全一致。
   * 复制一份出来的话，日后只会改到其中一条，而分叉的地方恰好是凭据与代理，
   * 那是最不该有两种行为的地方。
   *
   * `persist=false`（自动登录用）表示**只读地**跑完这件事：凭据本来就是从磁盘上
   * 读来的，把同样的四个值再加密写回去没有任何信息量，却让每次开机都多一次
   * 磁盘写——磁盘只读、配额满时还会白走一趟 catch。
   */
  async function performLogin(input: LoginInput, persist = true): Promise<Result<AuthStatus>> {
    // 代次在进入 try 之前自增，且是同步的：并发登录里只有最后发起的那次
    // 能通过下面的代次核对。放在 try 内会让「被取代」也走 catch 的状态清理。
    const generation = ++loginGeneration
    const previousOrigin = client?.baseOrigin ?? pendingOrigin
    const previousRelay = relay
    const previousTokenCleanup = previousOrigin ? removeSessionToken(previousOrigin) : Promise.resolve()
    // Replace starts by retiring the old published session. Candidate state stays local until its
    // cookie write succeeds and this generation is still current.
    client = null
    relay = null
    sessionId = null
    userName = null
    serverName = null
    pendingOrigin = null
    let nextRelay: RelayHandle | null = null
    let candidateOrigin: string | null = null
    let previousRelayCleanup: Promise<void> | null = null
    const ensureLatest = (): void => {
      if (generation !== loginGeneration) {
        throw new FnMusicApiError('unknown', '本次登录已被更新的登录请求取代')
      }
    }

    try {
      // Retire the published listener before constructing a client from untrusted input.
      // The constructor can throw synchronously (for example, origin=null), after `relay`
      // has already been detached from app state; starting close here ensures catch can
      // still await that captured handle even when no candidate client was created.
      if (previousRelay) {
        try {
          previousRelayCleanup = previousRelay.close()
        } catch (closeError) {
          previousRelayCleanup = Promise.reject(closeError)
        }
        // A constructor exception may happen before the first await below. Observe the
        // close promise immediately while retaining its rejection for the normal await.
        void previousRelayCleanup.catch(() => {})
      }
      const next = new FnMusicClient({ origin: input.origin, fetchImpl: deps.fetchImpl })
      candidateOrigin = next.baseOrigin
      pendingOrigin = candidateOrigin

      // Close the previous relay and await its already-queued cookie removal before network work.
      if (previousRelayCleanup) await previousRelayCleanup
      ensureLatest()
      await previousTokenCleanup
      ensureLatest()

      // 在第一次网络调用之前就把「正在连接的主机」记进白名单：证书策略据此放行
      // 自签证书，否则全新安装首次登录会在 client 尚未提交时被白名单自身拦下。
      await next.verifyAccessCode(input.accessCode)
      ensureLatest()
      const loginResult = await next.login(input.username, input.password)
      ensureLatest()

      // 启动探测：/sys/config 免鉴权，用于确认服务器可达并拿版本
      const cfg = await next.getPublic<ServerConfig>(EP.sysConfig)
      ensureLatest()

      // 启动本地资源代理，注入带凭据的上游取数函数。
      // 代理先起、状态后提交：startStreamRelay 若抛（端口/权限等），
      // 不能留下「status 说已登录、playback 却永远拿不到地址」的半登录态。
      nextRelay = await startStreamRelay({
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

      ensureLatest()
      // Cookie 必须先成功落入 Chromium 会话。直到这一步完成，status() 与受保护 API
      // 都仍保持 logged-out；否则 set 失败会留下一个没有可用鉴权凭据的假登录态。
      try {
        await deps.onSessionToken?.(next.baseOrigin, loginResult.userToken)
      } catch {
        throw new FnMusicApiError('unknown', COOKIE_WRITE_ERROR, null, null)
      }
      ensureLatest()

      client = next
      pendingOrigin = null
      relay = nextRelay
      nextRelay = null
      userName = loginResult.user.name
      serverName = cfg.serverName
      // 只把不可逆的本地会话键交给 renderer，用它隔离本地播放队列；源地址与用户 GUID
      // 不需要跨 IPC。稳定性要求来自同一 NAS 同一账号的下一次启动。
      sessionId = createHash('sha256')
        .update(`${next.baseOrigin}\0${loginResult.user.guid}`)
        .digest('hex')

      // 落盘只发生在【整条链路都成功之后】。失败路径写凭据会把错误口令
      // 永久留在磁盘上，下次启动还会拿它自动重试。
      //
      // 但 save 跑在状态提交与代理启动【之后】：它抛出（safeStorage 不可用、
      // writeFileSync 的 EACCES / ENOSPC）只意味着「下次要重新登录」，
      // 本次会话照常可用。不包起来的话 catch 会把一次**已经成功**的登录
      // 报成 ok:false，而 status().loggedIn 已是 true —— 自相矛盾。
      //
      // 不勾「记住登录」时仍然存 origin 与 username：下次打开会有
      // 「服务器地址 + 用户名」预填好，只有两个秘密字段要重打。
      if (persist && deps.credentialStore) {
        try {
          deps.credentialStore.save(
            input.rememberPassword
              ? {
                origin: input.origin,
                username: input.username,
                password: input.password,
                // 访问码要一起存：开机自动登录同样走 verifyAccessCode，
                // 少了它就只能退回到表单。C3 当时删掉它是因为「没有任何代码
                // 消费这个值」——自动登录正是那个消费者，前提不再成立。
                // 它与口令同属最高一级秘密，因此与口令同一个开关控制、
                // 同样只在 safeStorage 可用时以密文落盘（见 credentials.ts）。
                accessCode: input.accessCode,
              }
              : { origin: input.origin, username: input.username },
          )
          // 落盘【成功】之后才更新这套视图状态。save 抛了（safeStorage 不可用、
          // 磁盘满）而这里照改，界面就会承诺一个重启后并不存在的自动登录——
          // 下次打开直接回到空表单，用户会觉得「明明勾了」。
          rememberPassword = input.rememberPassword
          savedUsername = input.username
          savedOrigin = input.origin
          canAutoLogin = input.rememberPassword
          credentialWarning = null
        } catch {
          // 本次在线会话仍有效；持久化状态保持原样，并明确提示旧记录风险。
          // 不打印或返回原始异常，避免暴露路径、系统加密错误等本机细节。
          credentialWarning = canAutoLogin
            ? '登录已成功，但新凭据未能保存；下次启动仍可能使用之前保存的账号自动登录。请退出后重新设置记住登录。'
            : '登录已成功，但登录偏好未能保存；下次启动前请确认登录信息。'
        }
      }

      return { ok: true, value: currentStatus() }
    } catch (err) {
      // A retired relay was detached synchronously above, so its close must finish even
      // if client construction failed or this login was superseded in the meantime.
      if (previousRelayCleanup) {
        try { await previousRelayCleanup } catch { /* best-effort retired relay cleanup */ }
      }
      // 失败路径不留半状态：旧代理已在开头关掉，此时若 client 还留着，
      // status() 会说「已登录」，而 streamUrl() / coverUrl() 永远返回
      // 「代理未启动」—— 用户看到的是「登录着但什么都放不出来」。
      //
      // 只在本次仍是最新的登录时才清：被取代的那次不能把胜出者的状态抹掉。
      if (generation === loginGeneration) {
        client = null
        sessionId = null
        pendingOrigin = null
        userName = null
        serverName = null
        if (relay) {
          const failedRelay = relay
          relay = null
          try { await failedRelay.close() } catch { /* best-effort candidate cleanup */ }
        }
        if (nextRelay) {
          try { await nextRelay.close() } catch { /* best-effort candidate cleanup */ }
          nextRelay = null
        }
        // C8：失败路径同样要移除会话 token，让「会话结束即移除凭据」成为真不变量，
        // 而不是只在成功路径 / 显式 logout 成立。否则重登失败后旧的 music-token
        // 会留在 Chromium 会话 cookie 存储里（client 已空、relay 已关，成了悬空凭据）。
        const cleanupOrigin = candidateOrigin ?? (typeof input?.origin === 'string' ? input.origin : null)
        // Relay close above can yield while another login becomes the winner. Recheck
        // immediately before queueing removal so this stale failure cannot erase its cookie.
        if (generation === loginGeneration && cleanupOrigin) await removeSessionToken(cleanupOrigin)
      } else if (nextRelay) {
        // Superseded attempts close only their own relay and leave the winner's state/cookie alone.
        try { await nextRelay.close() } catch { /* best-effort candidate cleanup */ }
      }
      return { ok: false, error: errorToApiError(err) }
    }
  }

  const state: AppState = {
    status: currentStatus,

    /**
     * 开机自动登录：拿落盘的凭据重跑一次 performLogin。
     *
     * 凭据**只从磁盘来**，不接受参数——渲染进程也就没有任何办法把
     * 别人的口令塞进来，或者把自动登录当成「绕过访问码校验」的入口。
     */
    autoLogin(): Promise<Result<AuthStatus>> {
      const c = deps.credentialStore?.load() ?? null
      if (!c || !c.password || !c.accessCode || !c.origin || !c.username) {
        // 没存全（或不勾记住登录）就没有可自动登录的凭据。
        // 这不是错误，只是「走表单」：给一个明确的 kind，渲染进程据此
        // 回落到表单，而不是弹一句吓人的失败。
        return Promise.resolve({
          ok: false,
          error: { kind: 'unauthorized', code: null, status: null, message: '没有已保存的登录信息' },
        })
      }
      return performLogin({
        origin: c.origin,
        accessCode: c.accessCode,
        username: c.username,
        password: c.password,
        rememberPassword: true,
      }, false)
    },

    login: (input: LoginInput) => performLogin(input),

    currentOrigin(): string | null {
      // pendingOrigin 优先：登录中（含换服务器重登）时白名单应指向【正在连接】的主机，
      // 而不是旧的 client。提交后 pendingOrigin 置空，才回落到 client.baseOrigin。
      return pendingOrigin ?? client?.baseOrigin ?? null
    },

    logout(): void {
      // 递增代次：登出后，仍在途的那次 login 不许再把会话提交回来。
      loginGeneration++
      // 只拆会话，**不清凭据**。这是刻意的：退出登录的人多半只是想换账号
      // 或确认一下自己登着谁，而每次退出都要重新手打四个字段正是这次要修的
      // 问题本身。要真正抹掉已保存的凭据，取消勾选「记住登录」后登录一次
      // 即可（performLogin 会用一个不含秘密的凭据覆盖它）。
      // 本次运行内也不会再自动登录：自动登录只在开机时尝试一次。
      const origin = client?.baseOrigin ?? pendingOrigin
      const oldRelay = relay
      client = null
      relay = null
      sessionId = null
      pendingOrigin = null
      userName = null
      serverName = null
      if (oldRelay) void oldRelay.close().catch(() => {})
      if (origin) void removeSessionToken(origin)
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

    listPlaylists(page, size) {
      return ok(async () => requireClient().get<Paged<Playlist>>(EP.playlistList, { page, size }))
    },

    playlistDetail(guid) {
      // 歌单 GUID 可能是扩展提供的 `online:playlist:nm:<id>`，保持 opaque 原样传递。
      return ok(async () => requireClient().get<Playlist>(EP.playlistDetail, { guid }))
    },

    listPlaylistTracks(guid, page, size) {
      // 该端点的查询键大小写固定为 playlistGUID；不对在线歌单 ID 做格式转换。
      return ok(async () => requireClient().get<Paged<Track>>(EP.trackPlaylistDetail, {
        playlistGUID: guid,
        page,
        size,
      }))
    },

    listFavorites(page, size) {
      return ok(async () => requireClient().get<Paged<Track>>(EP.favoriteList, { page, size }))
    },

    setFavorite(guid, favorite) {
      return ok(async () => {
        if (typeof guid !== 'string' || guid.length === 0) {
          throw new FnMusicApiError('bad-request', '曲目 GUID 不能为空')
        }
        const activeClient = requireClient()
        await activeClient.post<void>(favorite ? EP.favoriteCreate : EP.favoriteDelete, { trackGUID: guid })
        if (client !== activeClient) {
          throw new FnMusicApiError('unauthorized', '登录会话已更改，请刷新后确认收藏状态')
        }
      })
    },

    listHistory(page, size) {
      return ok(async () => requireClient().get<Paged<Track>>(EP.playHistoryList, { page, size }))
    },

    searchTracks(query, page, size) {
      // 参数名是 `q`，不是 `keyword`：写错返回 code 100002 invalid arguments（HTTP 仍是 200）。
      return ok(async () => requireClient().get<Paged<Track>>(EP.searchTrack, { q: query, page, size }))
    },

    searchAlbums(query, page, size) {
      return ok(async () => requireClient().get<Paged<Album>>(EP.searchAlbum, { q: query, page, size }))
    },

    searchArtists(query, page, size) {
      return ok(async () => requireClient().get<Paged<Artist>>(EP.searchArtist, { q: query, page, size }))
    },

    /**
     * 专辑 / 歌手详情 = 「这个实体下的曲目列表」。
     *
     * 参数名走探测器：`/track/album-detail/list` 与 `/track/artist-detail/list`
     * 的查询参数名在这套 API 里没有文档，且**猜错不报错**——回 code 100002、
     * HTTP 200，界面上就是「这张专辑一首歌都没有」。候选按该 API 的命名习惯
     * （`lyric/list` 用 `trackGUID`、封面用 `coverGUID`）排，先猜 `<实体>GUID`。
     * 见 api/paramProbe.ts 的完整理由。
     */
    listAlbumTracks(guid, page, size) {
      return ok(async () =>
        albumDetailParam.run((param) =>
          requireClient().get<Paged<Track>>(EP.trackAlbumDetail, { [param]: guid, page, size }),
        ),
      )
    },

    listArtistTracks(guid, page, size) {
      return ok(async () =>
        artistDetailParam.run((param) =>
          requireClient().get<Paged<Track>>(EP.trackArtistDetail, { [param]: guid, page, size }),
        ),
      )
    },

    /**
     * 歌词。参数名是 **`trackGUID`**，不是 `guid`：用 `guid=` 回 code 100002。
     * 这一条是有文档的（docs/api-contract.md §3.4），所以直接写死不探测。
     */
    lyric(guid) {
      return ok(async () => {
        const data = await requireClient().get<LyricData>(EP.lyricList, { trackGUID: guid })
        // 服务端的形状是 { list, preferred }，但歌词是「有就用、没有就算了」的东西，
        // 不该因为老服务端少给一个字段就把整个播放页变成错误页。
        return {
          list: Array.isArray(data?.list) ? data.list : [],
          preferred: data?.preferred ?? null,
        }
      })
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

    nasSaveStatus(): Promise<Result<NasSaveStatusSnapshot>> {
      return ok(async () => nasSaveService().status())
    },

    nasSaveAuthorize(): Promise<Result<NasSaveStatusSnapshot>> {
      return ok(async () => nasSaveService().status())
    },

    nasSaveSearch(keyword: string): Promise<Result<NasSaveSearchResult>> {
      return ok(async () => nasSaveService().search(keyword))
    },

    nasSaveTrack(songId: number, quality?: NasSaveQuality): Promise<Result<NasSaveTrackOutcome>> {
      return ok(async () => nasSaveService().saveTrack(songId, quality))
    },

    nasSavePlaylists(): Promise<Result<NasSavePlaylistOption[]>> {
      return ok(async () => nasSaveService().listPlaylists())
    },

    nasSavePlaylistTracks(playlistId: number): Promise<Result<NasSavePlaylistTracksResult>> {
      return ok(async () => nasSaveService().listPlaylistTracks(playlistId))
    },

    nasSavePlaylistSnapshot(playlistId: number): Promise<Result<NasSavePlaylistSnapshot>> {
      return ok(async () => nasSaveService().snapshotPlaylist(playlistId))
    },

    nasSavePlaylistCreateJob(playlistId: number, sourceFingerprint: string): Promise<Result<NasSavePlaylistJobDetail>> {
      return ok(async () => nasSaveService().createPlaylistJob(playlistId, sourceFingerprint))
    },

    nasSavePlaylistGetJob(jobId: string): Promise<Result<NasSavePlaylistJobDetail>> {
      return ok(async () => nasSaveService().getPlaylistJob(jobId))
    },

    nasSavePlaylistAdvance(jobId: string): Promise<Result<NasSavePlaylistAdvanceResult>> {
      return ok(async () => nasSaveService().advancePlaylistJob(jobId))
    },

    nasSavePlaylistCancel(jobId: string): Promise<Result<NasSavePlaylistJobSummary>> {
      return ok(async () => nasSaveService().cancelPlaylistJob(jobId))
    },

    nasAutoSyncState(): Promise<Result<NasAutoSyncStateSnapshot>> {
      return ok(async () => {
        const snap = await nasSaveService().cloudSyncState()
        deps.onNasAutoSyncEvent?.({ type: 'state', state: snap })
        return snap
      })
    },

    nasAutoSyncSetConfig(opts: { enabled?: boolean; intervalMin?: number }): Promise<Result<NasAutoSyncStateSnapshot>> {
      return ok(async () => {
        const snap = await nasSaveService().cloudSyncSetConfig(opts)
        deps.onNasAutoSyncEvent?.({ type: 'state', state: snap })
        return snap
      })
    },

    nasAutoSyncSubscribe(opts: NasAutoSyncSubscribeOptions): Promise<Result<NasAutoSyncStateSnapshot>> {
      return ok(async () => {
        const snap = await nasSaveService().cloudSyncSubscribe(opts)
        deps.onNasAutoSyncEvent?.({ type: 'state', state: snap })
        return snap
      })
    },

    nasAutoSyncUnsubscribe(playlistId: number): Promise<Result<NasAutoSyncStateSnapshot>> {
      return ok(async () => {
        const snap = await nasSaveService().cloudSyncUnsubscribe(playlistId)
        deps.onNasAutoSyncEvent?.({ type: 'state', state: snap })
        return snap
      })
    },

    nasAutoSyncRunNow(playlistId?: number): Promise<Result<NasAutoSyncStateSnapshot>> {
      return ok(async () => {
        const snap = await nasSaveService().cloudSyncRunNow(playlistId)
        deps.onNasAutoSyncEvent?.({ type: 'state', state: snap })
        return snap
      })
    },

    nasAutoSyncClearLogs(): Promise<Result<NasAutoSyncStateSnapshot>> {
      return ok(async () => {
        const snap = await nasSaveService().cloudSyncClearLogs()
        deps.onNasAutoSyncEvent?.({ type: 'state', state: snap })
        return snap
      })
    },

    nasSaveBackfillScan(playlistId: number): Promise<Result<NasBackfillScanResult>> {
      return ok(async () => nasSaveService().cloudBackfillScan(playlistId))
    },

    nasSaveBackfillStart(opts: NasCloudBackfillStartOptions): Promise<Result<NasCloudBackfillStartResult>> {
      return ok(async () => {
        const out = await nasSaveService().cloudBackfillStart(opts)
        deps.onNasAutoSyncEvent?.({ type: 'state', state: out.state })
        return out
      })
    },

    nasSaveBackfillStop(): Promise<Result<NasAutoSyncStateSnapshot>> {
      return ok(async () => {
        const snap = await nasSaveService().cloudBackfillStop()
        deps.onNasAutoSyncEvent?.({ type: 'state', state: snap })
        return snap
      })
    },

    musicPipeState(): Promise<Result<MusicPipeStateSnapshot>> {
      return ok(async () => musicPipe.getState())
    },

    musicPipeExecute(command: MusicPipeCommand, options?: MusicPipeExecuteOptions): Promise<Result<MusicPipeStateSnapshot>> {
      return ok(async () => musicPipe.execute(command, options))
    },

    musicPipeStop(): Promise<Result<MusicPipeStateSnapshot>> {
      return ok(async () => musicPipe.stop())
    },

    musicPipeSetWatch(enabled: boolean): Promise<Result<MusicPipeStateSnapshot>> {
      return ok(async () => musicPipe.setWatch(enabled))
    },

    musicPipePickFiles(): Promise<Result<MusicPipeImportResult>> {
      return ok(async () => musicPipe.pickFiles())
    },

    musicPipeImportPaths(paths: string[]): Promise<Result<MusicPipeImportResult>> {
      return ok(async () => musicPipe.importPaths(paths))
    },

    musicPipeClearLogs(): Promise<Result<MusicPipeStateSnapshot>> {
      return ok(async () => musicPipe.clearLogs())
    },

    async close(): Promise<void> {
      await musicPipe.close()
      if (relay) await relay.close()
      relay = null
    },
  }

  return state
}
