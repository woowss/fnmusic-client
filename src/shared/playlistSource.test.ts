import { describe, expect, it } from 'vitest'
import { playlistSourceLabel } from './playlistSource'

describe('歌单来源标签', () => {
  it('明确 provider 优先，并识别网易云别名', () => {
    expect(playlistSourceLabel({ guid: 'local-1', provider: 'netease', source: 'local' })).toBe('网易云音乐')
    expect(playlistSourceLabel({ guid: 'local-2', provider: '网易云音乐', source: 'local' })).toBe('网易云音乐')
  })

  it('已知网易云在线 GUID 作为元数据缺失时的兼容兜底', () => {
    expect(playlistSourceLabel({ guid: 'online:playlist:nm:17445326282' })).toBe('网易云音乐')
  })

  it('未知 online 来源显示通用在线标签，普通歌单不加标签', () => {
    expect(playlistSourceLabel({ guid: 'online:playlist:other:123' })).toBe('在线歌单')
    expect(playlistSourceLabel({ guid: 'local-playlist-1' })).toBeNull()
  })
})
