import { ipcMain } from 'electron'
import type { AppState } from './app'
import type { LoginInput } from '@shared/types'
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
 * 把应用层能力挂到 IPC 上。
 *
 * 每个 handler 都直接返回 app 层已经包装好的 Result —— 应用层从不抛异常，
 * 因此这里不需要 try/catch，也绝不能把异常跨进程抛给渲染进程。
 * 参数形状无法在运行时保证（调用方在渲染进程），由 app 层的 try 兜住，
 * 畸形入参只会得到一个 ok:false 的 Result。
 */
export function registerIpc(app: AppState, hooks: IpcHooks = {}): void {
  ipcMain.handle(IPC.authStatus, () => app.status())
  ipcMain.handle(IPC.authLogin, (_e, input: LoginInput) => app.login(input))
  ipcMain.handle(IPC.authLogout, () => { app.logout() })

  ipcMain.handle(IPC.libraryTracks, (_e, page: number, size: number) => app.listTracks(page, size))
  ipcMain.handle(IPC.libraryAlbums, (_e, page: number, size: number) => app.listAlbums(page, size))
  ipcMain.handle(IPC.libraryArtists, (_e, page: number, size: number) => app.listArtists(page, size))
  ipcMain.handle(IPC.libraryCover, (_e, coverId: string) => app.coverUrl(coverId))

  ipcMain.handle(IPC.playerStream, (_e, guid: string) => app.streamUrl(guid))

  // 单向下行：渲染进程只上报，不回值（没有 handle 可 await）。
  // 主进程没接 hook 时（比如单测里只传了 app）也必须安然无事。
  ipcMain.on(IPC.systemNowPlaying, (_e, info: NowPlayingInfo) => {
    hooks.onNowPlaying?.(info)
  })
}
