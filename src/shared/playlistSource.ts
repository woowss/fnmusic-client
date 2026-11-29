import type { Playlist } from './types'

const NETEASE_ALIASES = new Set([
  'nm',
  'netease',
  'netease music',
  'netease-cloud-music',
  'netease_cloud_music',
  '网易云',
  '网易云音乐',
])

/** 将服务器来源元数据转成简短标签，并为已知的在线歌单 ID 提供兼容兜底。 */
export function playlistSourceLabel(playlist: Pick<Playlist, 'guid' | 'source' | 'provider'>): string | null {
  const explicit = [playlist.provider, playlist.source]
    .find((value) => typeof value === 'string' && value.trim() !== '')
    ?.trim()
  if (explicit) return NETEASE_ALIASES.has(explicit.toLowerCase()) ? '网易云音乐' : explicit

  if (playlist.guid.startsWith('online:playlist:nm:')) return '网易云音乐'
  if (playlist.guid.startsWith('online:')) return '在线歌单'
  return null
}
