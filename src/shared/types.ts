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
  userName: string | null
  serverName: string | null
  rememberPassword: boolean
  savedUsername: string | null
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
