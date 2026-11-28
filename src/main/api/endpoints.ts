/** API 前缀。基址 = {origin}/music/api/v1 */
export const API_PREFIX = '/music/api/v1'

/**
 * 访问码校验端点。
 * 注意：在【站点根路径】，不在 API_PREFIX 下——放错会拿到 SPA 兜底页。
 */
export const ACCESS_CODE_PATH = '/access_code_verify'

export const EP = {
  // 免鉴权
  sysConfig: '/sys/config',
  initState: '/initialization/state',

  // 账号
  passwordLogin: '/user/password-login',
  logout: '/user/logout',
  me: '/user/me',
  userList: '/user/list',

  // 曲库
  trackList: '/track/list',
  trackMetadata: '/track/metadata',
  albumList: '/album/list',
  albumDetail: '/album/detail',
  albumArtistDetail: '/album/artist-detail/list',
  artistList: '/artist/list',
  artistListAll: '/artist/list-all',
  artistDetail: '/artist/detail',
  trackAlbumDetail: '/track/album-detail/list',
  trackArtistDetail: '/track/artist-detail/list',

  // 歌单 / 收藏 / 历史
  playlistList: '/playlist/list',
  playlistDetail: '/playlist/detail',
  trackPlaylistDetail: '/track/playlist-detail/list',
  favoriteList: '/favorite-track/list',
  favoriteCreate: '/favorite-track/create',
  favoriteDelete: '/favorite-track/delete',
  playHistoryList: '/play-history/list',

  // 搜索（参数名是 q，不是 keyword；用 keyword 会返回 code 100002）
  searchTrack: '/search/track',
  searchAlbum: '/search/album',
  searchArtist: '/search/artist',
  searchSuggest: '/search/suggest',

  // 播放
  stream: '/track/stream',
  transcode: '/track/transcode',
  transcodeHeartbeat: '/track/transcode/heartbeat',
  transcodeQuit: '/track/transcode/quit',
  hlsPreset: (guid: string) => `/track/hls/${guid}/preset.m3u8`,

  // 歌词 / 封面（歌词参数名是 trackGUID，不是 guid；用 guid 会返回 code 100002）
  lyricList: '/lyric/list',
  staticCover: '/static/cover',
} as const

/** fnmusic-ext 代理桥接的网易云 -> NAS 手动保存端点（挂载于 /music/api/v1/_ext，复用飞牛音乐登录态）。 */
export const MANUAL_SAVE_PREFIX = '/music/api/v1/_ext/manual-save'

export const MANUAL_SAVE_EP = {
  status: `${MANUAL_SAVE_PREFIX}/status`,
  search: `${MANUAL_SAVE_PREFIX}/search`,
  track: `${MANUAL_SAVE_PREFIX}/track`,
  playlists: `${MANUAL_SAVE_PREFIX}/playlist/playlists`,
  playlistTracks: `${MANUAL_SAVE_PREFIX}/playlist/tracks`,
  playlistSnapshot: `${MANUAL_SAVE_PREFIX}/playlist/snapshot`,
  playlistJobs: `${MANUAL_SAVE_PREFIX}/playlist/jobs`,
  playlistJob: `${MANUAL_SAVE_PREFIX}/playlist/job`,
  playlistAdvance: `${MANUAL_SAVE_PREFIX}/playlist/advance`,
  playlistCancel: `${MANUAL_SAVE_PREFIX}/playlist/cancel`,
  cloudSyncState: `${MANUAL_SAVE_PREFIX}/cloud/sync/state`,
  cloudSyncConfig: `${MANUAL_SAVE_PREFIX}/cloud/sync/config`,
  cloudSyncSubscribe: `${MANUAL_SAVE_PREFIX}/cloud/sync/subscribe`,
  cloudSyncUnsubscribe: `${MANUAL_SAVE_PREFIX}/cloud/sync/unsubscribe`,
  cloudSyncRun: `${MANUAL_SAVE_PREFIX}/cloud/sync/run`,
  cloudSyncClearLogs: `${MANUAL_SAVE_PREFIX}/cloud/sync/clear-logs`,
  cloudBackfillScan: `${MANUAL_SAVE_PREFIX}/cloud/backfill/scan`,
  cloudBackfillStart: `${MANUAL_SAVE_PREFIX}/cloud/backfill/start`,
  cloudBackfillStop: `${MANUAL_SAVE_PREFIX}/cloud/backfill/stop`,
} as const
