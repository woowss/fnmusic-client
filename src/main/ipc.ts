import { ipcMain } from 'electron'
import type { AppState } from './app'
import type {
  LoginInput,
  MusicPipeCommand,
  MusicPipeExecuteOptions,
  NasAutoSyncSubscribeOptions,
  NasCloudBackfillStartOptions,
  NasSaveQuality,
} from '@shared/types'
import { IPC } from '@shared/ipc'

/** 渲染进程上报的「正在播放」信息。字段形状见 preload 的 system.setNowPlaying。 */
export interface NowPlayingInfo {
  title: string
  artist: string
  album: string
  playing: boolean
}

export interface IpcHooks {
  onNowPlaying?(info: NowPlayingInfo): void
}

/**
 * 校验渲染进程上报的「正在播放」形状。
 *
 * 这条通道是单向下行，没有 Result 可兜：渲染进程 send 什么主进程就收到什么。
 * 不校验的话，`onNowPlaying`（index.ts 里就是 `${info.title} — ${info.artist}`）
 * 会对 `null` 取属性 —— 在 EventEmitter 的监听器里抛出去就是主进程未捕获异常，
 * 没有 try/catch，也没有 Result 能吸收。渲染进程的一个 bug 不该有这个量级的后果。
 *
 * 四个字段都是 `NowPlayingInfo` 声明为必填的，缺一个即视为形状不对；
 * 不对就当没收到（这条路没有回值，丢弃等价于 handle 那边的 ok:false）。
 */
function parseNowPlaying(raw: unknown): NowPlayingInfo | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { title, artist, album, playing } = raw as Record<string, unknown>
  if (typeof title !== 'string') return null
  if (typeof artist !== 'string') return null
  if (typeof album !== 'string') return null
  if (typeof playing !== 'boolean') return null
  return { title, artist, album, playing }
}

/**
 * 把应用层能力挂到 IPC 上。
 *
 * 每个 handler 都直接返回 app 层已经包装好的 Result —— 应用层从不抛异常，
 * 因此这里不需要 try/catch，也绝不能把异常跨进程抛给渲染进程。
 * 参数形状无法在运行时保证（调用方在渲染进程），由 app 层的 try 兜住，
 * 畸形入参只会得到一个 ok:false 的 Result。
 *
 * 单向下行的那条（`system:nowPlaying`）没有 Result 可回，所以它自己校验形状
 * （见 parseNowPlaying）：畸形载荷在那里被丢掉，等价于 ok:false。
 */
export function registerIpc(app: AppState, hooks: IpcHooks = {}): void {
  ipcMain.handle(IPC.authStatus, () => app.status())
  ipcMain.handle(IPC.authLogin, (_e, input: LoginInput) => app.login(input))
  ipcMain.handle(IPC.authAutoLogin, () => app.autoLogin())
  ipcMain.handle(IPC.authLogout, () => { app.logout() })

  ipcMain.handle(IPC.libraryTracks, (_e, page: number, size: number) => app.listTracks(page, size))
  ipcMain.handle(IPC.libraryAlbums, (_e, page: number, size: number) => app.listAlbums(page, size))
  ipcMain.handle(IPC.libraryArtists, (_e, page: number, size: number) => app.listArtists(page, size))
  ipcMain.handle(IPC.libraryPlaylists, (_e, page: number, size: number) => app.listPlaylists(page, size))
  ipcMain.handle(IPC.libraryPlaylistDetail, (_e, guid: string) => app.playlistDetail(guid))
  ipcMain.handle(IPC.libraryPlaylistTracks, (_e, guid: string, page: number, size: number) =>
    app.listPlaylistTracks(guid, page, size))
  ipcMain.handle(IPC.libraryFavorites, (_e, page: number, size: number) => app.listFavorites(page, size))
  ipcMain.handle(IPC.librarySetFavorite, (_e, guid: string, favorite: boolean) => app.setFavorite(guid, favorite))
  ipcMain.handle(IPC.libraryHistory, (_e, page: number, size: number) => app.listHistory(page, size))
  ipcMain.handle(IPC.librarySearch, (_e, query: string, page: number, size: number) => app.searchTracks(query, page, size))
  ipcMain.handle(IPC.librarySearchAlbums, (_e, query: string, page: number, size: number) => app.searchAlbums(query, page, size))
  ipcMain.handle(IPC.librarySearchArtists, (_e, query: string, page: number, size: number) => app.searchArtists(query, page, size))
  ipcMain.handle(IPC.libraryCover, (_e, coverId: string) => app.coverUrl(coverId))
  // 详情：网格里的专辑 / 歌手卡片被点开之后，取该实体下的曲目
  ipcMain.handle(IPC.libraryAlbumTracks, (_e, guid: string, page: number, size: number) => app.listAlbumTracks(guid, page, size))
  ipcMain.handle(IPC.libraryArtistTracks, (_e, guid: string, page: number, size: number) => app.listArtistTracks(guid, page, size))

  ipcMain.handle(IPC.playerStream, (_e, guid: string) => app.streamUrl(guid))
  ipcMain.handle(IPC.playerLyric, (_e, guid: string) => app.lyric(guid))

  ipcMain.handle(IPC.nasSaveStatus, () => app.nasSaveStatus())
  ipcMain.handle(IPC.nasSaveAuthorize, () => app.nasSaveAuthorize())
  ipcMain.handle(IPC.nasSaveSearch, (_e, keyword: string) => app.nasSaveSearch(keyword))
  ipcMain.handle(IPC.nasSaveTrack, (_e, songId: number, quality?: NasSaveQuality) =>
    app.nasSaveTrack(songId, quality))
  ipcMain.handle(IPC.nasSavePlaylists, () => app.nasSavePlaylists())
  ipcMain.handle(IPC.nasSavePlaylistTracks, (_e, playlistId: number) =>
    app.nasSavePlaylistTracks(playlistId))
  ipcMain.handle(IPC.nasSavePlaylistSnapshot, (_e, playlistId: number) =>
    app.nasSavePlaylistSnapshot(playlistId))
  ipcMain.handle(IPC.nasSavePlaylistCreateJob, (_e, playlistId: number, sourceFingerprint: string) =>
    app.nasSavePlaylistCreateJob(playlistId, sourceFingerprint))
  ipcMain.handle(IPC.nasSavePlaylistGetJob, (_e, jobId: string) => app.nasSavePlaylistGetJob(jobId))
  ipcMain.handle(IPC.nasSavePlaylistAdvance, (_e, jobId: string) => app.nasSavePlaylistAdvance(jobId))
  ipcMain.handle(IPC.nasSavePlaylistCancel, (_e, jobId: string) => app.nasSavePlaylistCancel(jobId))
  ipcMain.handle(IPC.nasAutoSyncState, () => app.nasAutoSyncState())
  ipcMain.handle(IPC.nasAutoSyncSetConfig, (_e, opts: { enabled?: boolean; intervalMin?: number }) =>
    app.nasAutoSyncSetConfig(opts))
  ipcMain.handle(IPC.nasAutoSyncSubscribe, (_e, opts: NasAutoSyncSubscribeOptions) =>
    app.nasAutoSyncSubscribe(opts))
  ipcMain.handle(IPC.nasAutoSyncUnsubscribe, (_e, playlistId: number) =>
    app.nasAutoSyncUnsubscribe(playlistId))
  ipcMain.handle(IPC.nasAutoSyncRunNow, (_e, playlistId?: number) => app.nasAutoSyncRunNow(playlistId))
  ipcMain.handle(IPC.nasAutoSyncClearLogs, () => app.nasAutoSyncClearLogs())
  ipcMain.handle(IPC.nasSaveBackfillScan, (_e, playlistId: number) => app.nasSaveBackfillScan(playlistId))
  ipcMain.handle(IPC.nasSaveBackfillStart, (_e, opts: NasCloudBackfillStartOptions) =>
    app.nasSaveBackfillStart(opts))
  ipcMain.handle(IPC.nasSaveBackfillStop, () => app.nasSaveBackfillStop())

  ipcMain.handle(IPC.musicPipeState, () => app.musicPipeState())
  ipcMain.handle(IPC.musicPipeExecute, (_e, command: MusicPipeCommand, options?: MusicPipeExecuteOptions) =>
    app.musicPipeExecute(command, options))
  ipcMain.handle(IPC.musicPipeStop, () => app.musicPipeStop())
  ipcMain.handle(IPC.musicPipeSetWatch, (_e, enabled: boolean) => app.musicPipeSetWatch(enabled))
  ipcMain.handle(IPC.musicPipePickFiles, () => app.musicPipePickFiles())
  ipcMain.handle(IPC.musicPipeImportPaths, (_e, paths: string[]) => app.musicPipeImportPaths(paths))
  ipcMain.handle(IPC.musicPipeClearLogs, () => app.musicPipeClearLogs())

  // 单向下行：渲染进程只上报，不回值（没有 handle 可 await）。
  // 主进程没接 hook 时（比如单测里只传了 app）也必须安然无事。
  // 载荷先在进程边界上过一遍形状校验：畸形的那条在这里就断掉，
  // 不会以「对 null 取属性」的形式落在 EventEmitter 的监听器里。
  ipcMain.on(IPC.systemNowPlaying, (_e, info: unknown) => {
    const parsed = parseNowPlaying(info)
    if (!parsed) return
    hooks.onNowPlaying?.(parsed)
  })
}
