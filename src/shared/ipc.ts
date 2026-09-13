/**
 * IPC 通道名。
 * 主进程与 preload 必须引用同一份常量——两处各自硬编码字符串，
 * 改一处漏一处会造成 IPC 调用静默失败（Promise 永远 pending）。
 */
export const IPC = {
  authStatus: 'auth:status',
  authLogin: 'auth:login',
  authLogout: 'auth:logout',
  libraryTracks: 'library:tracks',
  libraryAlbums: 'library:albums',
  libraryArtists: 'library:artists',
  libraryFavorites: 'library:favorites',
  libraryHistory: 'library:history',
  librarySearch: 'library:search',
  libraryCover: 'library:cover',
  playerStream: 'player:stream',
  playerCommand: 'player:command',
  systemNowPlaying: 'system:nowPlaying',
} as const
