export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ApiError }

export type ApiErrorKind =
  | 'network'      // 连不上、超时、DNS
  | 'access-code'  // 访问码错误（401/403/429）
  | 'unauthorized' // token 失效（401 且 code 99999）
  | 'bad-request'  // code 100002
  | 'server'       // 其他非 0 code 或 5xx
  | 'unknown'

export interface ApiError {
  kind: ApiErrorKind
  code: number | null
  status: number | null
  message: string
}

export interface Envelope<T> { code: number; msg: string; data: T }

export interface Paged<T> { list: T[]; total: number; sort?: string }

export interface AudioSpec {
  bitDepth: number; sampleRate: number; channel: number; bitrate: number
  codec: string; container: string; duration: number; format: string
  path: string; size: number
}

export interface AlbumRef {
  guid: string; name: string; coverId: string | null
  releaseDate: string | null; barcode: string | null
  createdAt: number; updatedAt: number
}

export interface ArtistRef {
  guid: string; name: string; coverId: string | null
  createdAt: number; updatedAt: number
}

export interface GenreRef {
  guid: string; name: string; coverId: string | null
  createdAt: number; updatedAt: number
}

export interface Track {
  guid: string; title: string; coverId: string | null
  year: number | null; discNo: number | null; trackNo: number | null
  isrc: string | null
  duration: number            // 毫秒
  isCue: boolean
  createdAt: number; updatedAt: number
  album: AlbumRef | null
  artists: ArtistRef[]
  genres: GenreRef[]
  audioSpec: AudioSpec
  isFavorite: boolean
  accessStatus?: number
}

export interface Album {
  guid: string; name: string; coverId: string | null
  releaseDate: string | null; barcode: string | null
  createdAt: number; updatedAt: number
  artists: ArtistRef[]
  trackCount: number
}

export interface Artist {
  guid: string; name: string; coverId: string | null
  createdAt: number; updatedAt: number
  trackCount: number; albumCount: number
}

/**
 * 可浏览的歌单。官方歌单与扩展注入的在线歌单共用这一形状；`guid` 是不透明 ID，
 * 例如 `online:playlist:nm:<id>`，客户端只负责原样传回服务端。
 */
export interface Playlist {
  guid: string
  name: string
  coverId: string | null
  trackCount: number
  createdAt?: number
  updatedAt?: number
  /** 部分服务器扩展用于标记每日推荐；不依赖它判断歌单来源。 */
  isDaily?: boolean
  /** 可选来源元数据。未知在线 ID 的显示由客户端的通用识别规则兜底。 */
  source?: string
  provider?: string
}

export interface User {
  guid: string; name: string; role: string
  lastAccessedAt: number | null
  createdAt: number; updatedAt: number
}

export interface LoginResult { userToken: string; user: User }

export interface ServerConfig {
  nasOAuth: { clientId: string }
  serverGUID: string; serverName: string
  serverVersion: string; mediasrvVersion: string
}

/** 主进程 ↔ 渲染进程的会话状态 */
export interface AuthStatus {
  loggedIn: boolean
  /** 主进程按服务器源与用户 GUID 派生的非秘密会话标识。 */
  sessionId: string | null
  userName: string | null
  serverName: string | null
  rememberPassword: boolean
  savedUsername: string | null
  /**
   * 上次登录用的服务器地址，用于在表单里预填。
   *
   * 只回地址不回口令：`origin` 本身就是用户手填的、也印在侧边栏上，
   * 而口令与访问码永远留在主进程的加密存储里，一个字节都不跨 IPC。
   */
  savedOrigin: string | null
  /**
   * 是否**凑得齐**一套可用于开机自动登录的凭据。
   *
   * 与 `rememberPassword` 不同：那个只表示「存过口令」，这个要求
   * origin / username / password / accessCode 四样俱全。
   * 由主进程判定而不是让渲染进程拼，是因为「什么算够」属于凭据存储的
   * 知识，散到界面层就会有两套判断。
   */
  canAutoLogin: boolean
  /** 固定的、非敏感提示：本次偏好未能写入，现有磁盘凭据可能仍会生效。 */
  credentialWarning?: string | null
}

/** 登录所需表单，渲染进程 → 主进程 */
export interface LoginInput {
  origin: string       // 例 https://192.168.1.10:5666
  accessCode: string
  username: string
  password: string
  rememberPassword: boolean
}

export type LibraryKind = 'tracks' | 'albums' | 'artists'

export type SearchKind = LibraryKind

/**
 * 一份歌词。服务端可能对同一首曲目存了多份（本地文件、在线匹配……），
 * `preferred` 指向应当优先展示的那一条的 guid。
 *
 * ⚠️ `content` 是**标准行级 LRC**：只有行时间戳 `[mm:ss.xxx]`，没有词级标签。
 * 逐字歌词在这套 API 上拿不到（见 docs/api-contract.md §3.4）。
 */
export interface LyricItem {
  guid: string
  source: number
  content: string
  createdAt: number
  updatedAt: number
  isLRC: boolean
  /** 毫秒偏移。客户端**必须自行应用**：服务端不会替你加。 */
  offset: number
}

export interface LyricData {
  list: LyricItem[]
  preferred: string | null
}

/** 详情页的目标实体。专辑与歌手共用一套「详情 = 该实体的曲目列表」。 */
export type DetailKind = 'album' | 'artist'

export interface DetailTarget {
  kind: DetailKind
  guid: string
  name: string
  coverId: string | null
  /** 副标题用：专辑放艺术家、歌手放「N 张专辑」。拿不到就空着。 */
  subtitle?: string
}

/** 网易云 -> NAS 保存音质覆盖档位。`auto` 表示跟随服务端全局策略。 */
export type NasSaveQuality = 'auto' | 'sky' | 'jymaster' | 'hires' | 'lossless' | 'exhigh'

export type NasSavePlayableStatus =
  | ''
  | 'ok'
  | 'vip_required'
  | 'paid_album'
  | 'copyright'
  | 'trial'
  | 'unavailable'

export interface NasSaveStatusData {
  enabled: boolean
  targetDir: string
  stagingDir: string
  qualityOrder: string[]
  maxBytes: number
}

export type NasSaveAuthState =
  | 'unknown'
  | 'authorized'
  | 'auth-required'
  | 'forbidden'
  | 'disabled'
  | 'error'

export interface NasSaveStatusSnapshot {
  authState: NasSaveAuthState
  message: string
  status: NasSaveStatusData | null
}

export interface NasSaveSearchItem {
  songId: number
  title: string
  artist: string
  album: string
  quality: string
  maxQuality: string
  playableStatus: NasSavePlayableStatus
  fee: number
  hasSq: boolean
  hasHr: boolean
  hasJm: boolean
  hasSky: boolean
  duration: number
}

export interface NasSaveSearchResult {
  items: NasSaveSearchItem[]
  keyword: string
  limit: number
}

export interface NasSaveTrackOutcome {
  ok: boolean
  code: string
  message: string
  status: '' | 'published' | 'conflict'
  songId: number
  title: string
  artist: string
  album: string
  qualityRequested: string
  qualityActual: string
  qualityActualStatus: 'reported' | 'unknown'
  qualityFallback: boolean
  format: string
  basename: string
  targetDir: string
  size: number
  br: number
  sr: number
  coverStatus: string
  coverError: string
  lyricStatus: string
  artistStatus: string
  lyricistStatus: string
  composerStatus: string
  lyricist: string
  composer: string
}

export interface NasSavePlaylistOption {
  playlistId: number
  name: string
  trackCount: number
}

export interface NasSavePlaylistSnapshot {
  playlistId: number
  trackCount: number
  positionCount: number
  duplicatePositionCount: number
  enumerationComplete: boolean
  sourceFingerprint: string
}

export interface NasSavePlaylistTracksResult {
  tracks: NasSaveSearchItem[]
  total: number
  truncated: boolean
}

export interface NasSavePlaylistJobSummary {
  jobId: string
  state: string
  positionsTotal: number
  counts: Record<string, number>
  manifestSha256: string
}

export interface NasSavePlaylistPositionDetail {
  status: string
  title: string
  artist: string
  album: string
  qualityActual: string
  qualityActualStatus: 'reported' | 'unknown'
  format: string
  coverStatus: string
  coverEmbedded: boolean | null
  lyricStatus: string
  publishedSha256: string
  publishedSize: number
}

export interface NasSavePlaylistPositionRow {
  position: number
  sourceId: string | null
  state: string
  reason: string | null
  reasonMessage: string
  cleanupPending: boolean
  detail: NasSavePlaylistPositionDetail | null
}

export interface NasSavePlaylistJobDetail {
  job: NasSavePlaylistJobSummary
  positions: NasSavePlaylistPositionRow[]
}

export interface NasSavePlaylistRunReport {
  status: string
  disposition: 'continue' | 'abort' | 'freeze'
  position: number | null
  outcome: string | null
  reason: string | null
  detail: NasSavePlaylistPositionDetail | null
}

export interface NasSavePlaylistAdvanceResult {
  run: NasSavePlaylistRunReport
  job: NasSavePlaylistJobSummary
}

/** 本地 NCM → NAS 流水线（E:\ncm\pipe\musicpipe.py）白名单子命令 */
export type MusicPipeCommand = 'doctor' | 'stats' | 'audit' | 'index' | 'dry-run' | 'run'

export interface MusicPipeExecuteOptions {
  force?: boolean
  limit?: number
}

export interface MusicPipeInboxInfo {
  path: string
  exists: boolean
  pendingFiles: number
}

export interface MusicPipeConfigSummary {
  available: boolean
  pipeDir: string
  scriptPath: string
  configPath: string
  ncmdumpPath: string
  ncmdumpExists: boolean
  fnosCliPath: string
  fnosCliExists: boolean
  nasProfile: string
  remoteDir: string
  inboxDirs: MusicPipeInboxInfo[]
  primaryInboxDir: string
  watchIntervalSec: number
  configError?: string
}

export interface MusicPipeDryRunItem {
  index: number
  total: number
  fileName: string
  action: 'upload' | 'skip' | 'failed' | 'unknown'
  note: string
}

export interface MusicPipeRunSummary {
  command: MusicPipeCommand
  exitCode: number | null
  ok: boolean
  startedAt: number
  finishedAt: number
  statsJson?: Record<string, number> | null
  counts?: { upload: number; skip: number; failed: number; dry: number } | null
  auditSummary?: {
    audioCount: number
    lyricCount: number
    junkCount: number
    sizeGb: string
    duplicateGroups: number
    missingLyrics: number
  } | null
  doctorSummary?: {
    ready: boolean
    nasSessionOk: boolean
    nasUser?: string
    remoteEntries?: number
    remoteAudio?: number
    remoteLyrics?: number
  } | null
  dryRunItems?: MusicPipeDryRunItem[]
}

export interface MusicPipeImportResult {
  inboxDir: string
  imported: Array<{ sourceName: string; targetPath: string; bytes: number }>
  skipped: Array<{ name: string; reason: string }>
}

export interface MusicPipeStateSnapshot {
  config: MusicPipeConfigSummary
  running: boolean
  activeCommand: MusicPipeCommand | null
  watchEnabled: boolean
  watchNextAt: number | null
  logs: string[]
  lastResult: MusicPipeRunSummary | null
}

export type MusicPipeEvent =
  | { type: 'log'; line: string }
  | { type: 'state'; state: MusicPipeStateSnapshot }

export interface NasAutoSyncSubscription {
  playlistId: number
  name: string
  lastFingerprint: string | null
  lastTrackCount: number
  syncedCount: number
  lastCheckedAt: number | null
  lastSyncedAt: number | null
  lastStatus: 'idle' | 'up-to-date' | 'synced' | 'error'
  lastMessage: string
}

export interface NasCloudBackfillState {
  running: boolean
  stopRequested: boolean
  playlistId: number | null
  playlistName: string
  quality: NasSaveQuality
  total: number
  done: number
  published: number
  conflict: number
  failed: number
  currentSongId: number | null
  currentSongTitle: string
  progressText: string
  startedAt: number | null
  finishedAt: number | null
  itemsStatus: Record<number, { state: 'saving' | 'saved' | 'conflict' | 'error'; text: string }>
}

export interface NasCloudBackfillStartOptions {
  playlistId: number
  playlistName?: string
  quality?: NasSaveQuality
  qualityMap?: Record<number, NasSaveQuality>
  songIds?: number[]
}

export interface NasCloudBackfillStartResult {
  started: boolean
  code: string
  message: string
  state: NasAutoSyncStateSnapshot
}

export interface NasAutoSyncStateSnapshot {
  enabled: boolean
  intervalMin: number
  running: boolean
  activePlaylistId: number | null
  nextRunAt: number | null
  lastRunAt: number | null
  subscriptions: NasAutoSyncSubscription[]
  logs: string[]
  backfill?: NasCloudBackfillState | null
  cloudManaged?: boolean
}

export interface NasAutoSyncSubscribeOptions {
  playlistId: number
  name?: string
  baselineOnly?: boolean
}

export type NasAutoSyncEvent =
  | { type: 'log'; line: string }
  | { type: 'state'; state: NasAutoSyncStateSnapshot }

export type NasBackfillMatchStatus = 'missing' | 'present' | 'unavailable'

export interface NasBackfillNasMatch {
  guid: string
  title: string
  artists: string
  album: string
  format: string
  bitDepth: number
  sampleRate: number
  bitrate: number
  path: string
}

export interface NasBackfillItem {
  item: NasSaveSearchItem
  status: NasBackfillMatchStatus
  reason: string
  nasMatch?: NasBackfillNasMatch
}

export interface NasBackfillScanResult {
  playlistId: string
  total: number
  truncated: boolean
  nasLibraryTotal: number
  presentCount: number
  missingCount: number
  unavailableCount: number
  items: NasBackfillItem[]
}
