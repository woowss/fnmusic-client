/**
 * IPC 通道名。
 * 主进程与 preload 必须引用同一份常量——两处各自硬编码字符串，
 * 改一处漏一处会造成 IPC 调用静默失败（Promise 永远 pending）。
 */
export const IPC = {
  authStatus: 'auth:status',
  authLogin: 'auth:login',
  /** 用落盘的凭据开机自动登录。不带参数——凭据只在主进程里读。 */
  authAutoLogin: 'auth:auto-login',
  authLogout: 'auth:logout',
  libraryTracks: 'library:tracks',
  libraryAlbums: 'library:albums',
  libraryArtists: 'library:artists',
  libraryPlaylists: 'library:playlists',
  libraryPlaylistDetail: 'library:playlist-detail',
  libraryPlaylistTracks: 'library:playlist-tracks',
  libraryFavorites: 'library:favorites',
  librarySetFavorite: 'library:set-favorite',
  libraryHistory: 'library:history',
  librarySearch: 'library:search',
  librarySearchAlbums: 'library:search-albums',
  librarySearchArtists: 'library:search-artists',
  libraryCover: 'library:cover',
  // 详情 = 某个专辑 / 歌手下的曲目列表（点击网格里的卡片进入）
  libraryAlbumTracks: 'library:album-tracks',
  libraryArtistTracks: 'library:artist-tracks',
  playerStream: 'player:stream',
  playerLyric: 'player:lyric',
  playerCommand: 'player:command',
  systemNowPlaying: 'system:nowPlaying',
} as const
