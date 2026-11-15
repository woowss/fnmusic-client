import { contextBridge, ipcRenderer } from 'electron'
import type {
  Album, Artist, AuthStatus, LoginInput, LyricData, Paged, Playlist, Result, Track,
} from '@shared/types'
import { IPC } from '@shared/ipc'

// 桥面只暴露「能力」，不暴露 ipcRenderer 本身：
// 直接把 ipcRenderer 交给渲染进程等于把任意通道的调用权交出去，
// contextIsolation 也就白开了。
// 这里传的都是结构化克隆得动的普通值；凭据只以 LoginInput 的形式【单向】
// 流进主进程，返回值一律是 Result —— 里面不可能带上 token（见 app.currentStatus）。
const bridge = {
  auth: {
    status: (): Promise<AuthStatus> => ipcRenderer.invoke(IPC.authStatus),
    login: (input: LoginInput): Promise<Result<AuthStatus>> => ipcRenderer.invoke(IPC.authLogin, input),
    /** 开机自动登录。不给参数：口令与访问码不出主进程。 */
    autoLogin: (): Promise<Result<AuthStatus>> => ipcRenderer.invoke(IPC.authAutoLogin),
    logout: (): Promise<void> => ipcRenderer.invoke(IPC.authLogout),
  },
  library: {
    tracks: (page: number, size: number): Promise<Result<Paged<Track>>> =>
      ipcRenderer.invoke(IPC.libraryTracks, page, size),
    albums: (page: number, size: number): Promise<Result<Paged<Album>>> =>
      ipcRenderer.invoke(IPC.libraryAlbums, page, size),
    artists: (page: number, size: number): Promise<Result<Paged<Artist>>> =>
      ipcRenderer.invoke(IPC.libraryArtists, page, size),
    playlists: (page: number, size: number): Promise<Result<Paged<Playlist>>> =>
      ipcRenderer.invoke(IPC.libraryPlaylists, page, size),
    playlistDetail: (guid: string): Promise<Result<Playlist>> =>
      ipcRenderer.invoke(IPC.libraryPlaylistDetail, guid),
    playlistTracks: (guid: string, page: number, size: number): Promise<Result<Paged<Track>>> =>
      ipcRenderer.invoke(IPC.libraryPlaylistTracks, guid, page, size),
    favorites: (page: number, size: number): Promise<Result<Paged<Track>>> =>
      ipcRenderer.invoke(IPC.libraryFavorites, page, size),
    setFavorite: (guid: string, favorite: boolean): Promise<Result<void>> =>
      ipcRenderer.invoke(IPC.librarySetFavorite, guid, favorite),
    history: (page: number, size: number): Promise<Result<Paged<Track>>> =>
      ipcRenderer.invoke(IPC.libraryHistory, page, size),
    search: (query: string, page: number, size: number): Promise<Result<Paged<Track>>> =>
      ipcRenderer.invoke(IPC.librarySearch, query, page, size),
    searchAlbums: (query: string, page: number, size: number): Promise<Result<Paged<Album>>> =>
      ipcRenderer.invoke(IPC.librarySearchAlbums, query, page, size),
    searchArtists: (query: string, page: number, size: number): Promise<Result<Paged<Artist>>> =>
      ipcRenderer.invoke(IPC.librarySearchArtists, query, page, size),
    coverUrl: (coverId: string): Promise<Result<string>> => ipcRenderer.invoke(IPC.libraryCover, coverId),
    albumTracks: (guid: string, page: number, size: number): Promise<Result<Paged<Track>>> =>
      ipcRenderer.invoke(IPC.libraryAlbumTracks, guid, page, size),
    artistTracks: (guid: string, page: number, size: number): Promise<Result<Paged<Track>>> =>
      ipcRenderer.invoke(IPC.libraryArtistTracks, guid, page, size),
  },
  player: {
    streamUrl: (guid: string): Promise<Result<string>> => ipcRenderer.invoke(IPC.playerStream, guid),
    lyric: (guid: string): Promise<Result<LyricData>> => ipcRenderer.invoke(IPC.playerLyric, guid),
    // 主进程 → 渲染进程的下行指令（托盘菜单、全局媒体键）。
    // 返回取消订阅函数而不是 void：React 的 effect 在开发模式下会跑两遍
    // （StrictMode），不退订就会挂上两个监听器，按一次媒体键 toggle 两次
    // ——听感上就是「按了没反应」。
    onCommand: (cb: (cmd: 'toggle' | 'next' | 'prev') => void): (() => void) => {
      const listener = (_e: unknown, cmd: 'toggle' | 'next' | 'prev'): void => cb(cmd)
      ipcRenderer.on(IPC.playerCommand, listener)
      return () => { ipcRenderer.off(IPC.playerCommand, listener) }
    },
  },
  system: {
    setNowPlaying: (info: { title: string; artist: string; album: string; playing: boolean }): void => {
      ipcRenderer.send(IPC.systemNowPlaying, info)
    },
  },
}

contextBridge.exposeInMainWorld('fnmusic', bridge)

export type FnMusicBridge = typeof bridge
