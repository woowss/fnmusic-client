import { afterEach, describe, expect, it, vi } from 'vitest'
import { useFavoriteStore } from './favoriteStore'

afterEach(() => {
  useFavoriteStore.getState().resetSession()
  vi.unstubAllGlobals()
})

function installFavoriteBridge(setFavorite: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('window', {
    fnmusic: { library: { setFavorite } },
  })
}

describe('收藏写入状态', () => {
  it('仅在服务端成功后更新覆盖状态，并原样传递在线曲目 GUID', async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    installFavoriteBridge(request)

    await expect(useFavoriteStore.getState().setFavorite('online:track:nm:00123', true)).resolves.toBe(true)
    expect(request).toHaveBeenCalledWith('online:track:nm:00123', true)
    expect(useFavoriteStore.getState().overrides['online:track:nm:00123']).toBe(true)
    expect(useFavoriteStore.getState().pending).toEqual({})
  })

  it('服务端拒绝时不假更新，并清除 pending 以允许用户恢复', async () => {
    const request = vi.fn().mockResolvedValue({
      ok: false,
      error: { kind: 'server', code: 100002, status: 200, message: '在线曲目不支持收藏' },
    })
    installFavoriteBridge(request)

    await expect(useFavoriteStore.getState().setFavorite('online:track:nm:1', true)).resolves.toBe(false)
    expect(useFavoriteStore.getState().overrides['online:track:nm:1']).toBeUndefined()
    expect(useFavoriteStore.getState().pending).toEqual({})
    expect(useFavoriteStore.getState().errors['online:track:nm:1']).toContain('在线曲目不支持收藏')
  })

  it.each([
    { status: 401, kind: 'unauthorized' as const },
    { status: 500, kind: 'server' as const },
  ])('HTTP $status + code 0 失败不会点亮收藏爱心', async ({ status, kind }) => {
    const guid = `track-http-${status}`
    const request = vi.fn().mockResolvedValue({
      ok: false,
      error: { kind, code: 0, status, message: '请求失败' },
    })
    installFavoriteBridge(request)

    await expect(useFavoriteStore.getState().setFavorite(guid, true)).resolves.toBe(false)

    const state = useFavoriteStore.getState()
    // TrackList 使用 overrides[guid] ?? track.isFavorite 决定爱心；失败时覆盖值不变。
    const visibleHeartState = state.overrides[guid] ?? false
    expect(visibleHeartState).toBe(false)
    expect(state.pending[guid]).toBeUndefined()
    expect(state.errors[guid]).toContain('收藏失败')
  })

  it('网络请求结果不确定时明确告知用户确认状态，且不盲目重试', async () => {
    const request = vi.fn().mockResolvedValue({
      ok: false,
      error: { kind: 'network', code: null, status: null, message: '连接中断' },
    })
    installFavoriteBridge(request)

    await useFavoriteStore.getState().setFavorite('track-1', true)
    expect(request).toHaveBeenCalledTimes(1)
    expect(useFavoriteStore.getState().overrides['track-1']).toBeUndefined()
    expect(useFavoriteStore.getState().errors['track-1']).toContain('结果未确认')
    expect(useFavoriteStore.getState().errors['track-1']).toContain('刷新收藏列表后再试')
  })

  it('旧会话在途写入不能污染新会话状态', async () => {
    let resolveRequest!: (value: { ok: true; value: undefined }) => void
    const request = vi.fn(() => new Promise<{ ok: true; value: undefined }>((resolve) => { resolveRequest = resolve }))
    installFavoriteBridge(request)

    const mutation = useFavoriteStore.getState().setFavorite('track-1', true)
    useFavoriteStore.getState().resetSession()
    resolveRequest({ ok: true, value: undefined })

    await expect(mutation).resolves.toBe(false)
    expect(useFavoriteStore.getState().overrides).toEqual({})
    expect(useFavoriteStore.getState().pending).toEqual({})
  })
})
