import { describe, expect, it, vi } from 'vitest'
import { FnMusicClient } from '../src/main/api/client'
import { createNasSaveService } from '../src/main/nasSave'

function makeClient(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>
): FnMusicClient {
  return new FnMusicClient({
    origin: 'https://nas.local:11026',
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) =>
      handler(String(input), init)) as typeof fetch,
  })
}

describe('createNasSaveService', () => {
  it('status() maps login HTML/redirect responses to auth-required', async () => {
    const client = makeClient(
      () =>
        new Response('<!DOCTYPE html><title>飞牛 fnOS</title>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
    )
    const service = createNasSaveService(client, { retryDelayMs: 0 })
    const snap = await service.status()
    expect(snap.authState).toBe('auth-required')
    expect(snap.status).toBeNull()
  })

  it('status() maps 401 and 403/404 responses cleanly without desktop popup', async () => {
    const client401 = makeClient(
      () =>
        new Response(JSON.stringify({ ok: false, code: 'unauthorized', message: '请先登录飞牛音乐账号' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
    )
    const snap401 = await createNasSaveService(client401, { retryDelayMs: 0 }).status()
    expect(snap401.authState).toBe('auth-required')
    expect(snap401.message).toContain('请先登录飞牛音乐账号')

    const client403 = makeClient(
      () =>
        new Response(JSON.stringify({ ok: false, code: 'forbidden', message: '仅管理员可执行手动保存' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
    )
    const snap403 = await createNasSaveService(client403, { retryDelayMs: 0 }).status()
    expect(snap403.authState).toBe('forbidden')

    const client404 = makeClient(
      () => new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } })
    )
    const snap404 = await createNasSaveService(client404, { retryDelayMs: 0 }).status()
    expect(snap404.authState).toBe('error')
    expect(snap404.message).toContain('404')
  })

  it('status() retries transient 503 and returns authorized status', async () => {
    let calls = 0
    const headersList: Record<string, string>[] = []
    const client = makeClient((url, init) => {
      expect(url).toBe('https://nas.local:11026/music/api/v1/_ext/manual-save/status')
      headersList.push((init?.headers as Record<string, string>) ?? {})
      calls += 1
      if (calls === 1) {
        return new Response(JSON.stringify({ ok: false, code: 'service_unavailable' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({
          ok: true,
          code: 'ok',
          message: '',
          data: {
            enabled: true,
            target_dir: '/vol1/Music/NetEase',
            staging_dir: '/vol1/Music/.staging',
            quality_order: ['jymaster', 'hires', 'lossless', 'exhigh'],
            max_bytes: 1073741824,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })
    const service = createNasSaveService(client, { retryDelayMs: 0 })
    const snap = await service.status()
    expect(calls).toBe(2)
    expect(headersList[0]['x-fnmusic-save']).toBe('1')
    expect(snap.authState).toBe('authorized')
    expect(snap.status?.targetDir).toBe('/vol1/Music/NetEase')
    expect(snap.status?.qualityOrder).toEqual(['jymaster', 'hires', 'lossless', 'exhigh'])
  })

  it('search() maps search items and validates keyword length', async () => {
    const client = makeClient(() =>
      new Response(
        JSON.stringify({
          ok: true,
          code: 'ok',
          message: '',
          data: {
            keyword: '晴天',
            limit: 10,
            items: [
              {
                song_id: 186016,
                title: '晴天',
                artist: '周杰伦',
                album: '叶惠美',
                quality: 'lossless',
                max_quality: 'jymaster',
                playable_status: 'vip_required',
                fee: 1,
                has_sq: true,
                has_hr: false,
                has_jm: true,
                has_sky: false,
                duration: 269000,
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )
    const service = createNasSaveService(client, { retryDelayMs: 0 })
    await expect(service.search('   ')).rejects.toThrow('1-120')

    const res = await service.search('晴天')
    expect(res.items).toHaveLength(1)
    expect(res.items[0]).toMatchObject({
      songId: 186016,
      title: '晴天',
      artist: '周杰伦',
      maxQuality: 'jymaster',
      playableStatus: 'vip_required',
      hasJm: true,
    })
  })

  it('saveTrack() sends optional quality override and maps published / conflict outcomes', async () => {
    const bodies: unknown[] = []
    let mode: 'ok' | 'conflict' = 'ok'
    const client = makeClient((url, init) => {
      expect(url).toBe('https://nas.local:11026/music/api/v1/_ext/manual-save/track')
      bodies.push(init?.body ? JSON.parse(String(init.body)) : null)
      if (mode === 'conflict') {
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'conflict',
            message: '目标目录已存在同名文件',
            data: { status: 'conflict', song_id: 186016, basename: '周杰伦 - 晴天.flac' },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          code: 'ok',
          message: '',
          data: {
            status: 'published',
            song_id: 186016,
            title: '晴天',
            artist: '周杰伦',
            quality_actual: 'lossless',
            quality_actual_status: 'reported',
            format: 'flac',
            basename: '周杰伦 - 晴天.flac',
            target_dir: '/vol1/Music/NetEase',
            size: 32000000,
            br: 960000,
            sr: 44100,
            cover_status: 'embedded',
            lyric_status: 'published',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })
    const service = createNasSaveService(client, { retryDelayMs: 0 })
    const saved = await service.saveTrack(186016, 'lossless')
    expect(bodies[0]).toEqual({ song_id: 186016, quality: 'lossless' })
    expect(saved.ok).toBe(true)
    expect(saved.format).toBe('flac')
    expect(saved.coverStatus).toBe('embedded')

    mode = 'conflict'
    const conflict = await service.saveTrack(186016, 'auto')
    expect(bodies[1]).toEqual({ song_id: 186016 })
    expect(conflict.ok).toBe(false)
    expect(conflict.code).toBe('conflict')
  })

  it('handles playlist snapshot, job creation, and busy 409 on advance', async () => {
    const fp = 'a'.repeat(64)
    const jobId = 'b'.repeat(48)
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/playlist/snapshot')) {
        return new Response(
          JSON.stringify({
            ok: true,
            code: 'ok',
            data: {
              playlist_id: 42,
              track_count: 10,
              position_count: 10,
              duplicate_position_count: 1,
              enumeration_complete: true,
              source_fingerprint: fp,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.endsWith('/playlist/jobs')) {
        return new Response(
          JSON.stringify({
            ok: true,
            code: 'ok',
            data: {
              job: { job_id: jobId, state: 'queued', positions_total: 10, counts: { queued: 10 } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ ok: false, code: 'busy', message: 'busy' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      })
    })
    const service = createNasSaveService(makeClient(fetchMock), { retryDelayMs: 0 })
    const snap = await service.snapshotPlaylist(42)
    expect(snap.sourceFingerprint).toBe(fp)
    const detail = await service.createPlaylistJob(42, fp)
    expect(detail.job.jobId).toBe(jobId)
    await expect(service.advancePlaylistJob(jobId)).rejects.toMatchObject({ status: 409 })
  })

  it('maps cloud sync state, backfill scan, and cloud backfill start payloads', async () => {
    const seenBodies: Record<string, unknown> = {}
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/cloud/sync/state')) {
        return new Response(
          JSON.stringify({
            ok: true,
            code: 'ok',
            data: {
              enabled: true,
              interval_min: 30,
              running: false,
              active_playlist_id: null,
              next_run_at: 1700000000000,
              last_run_at: null,
              subscriptions: [
                {
                  playlist_id: 888,
                  name: '云端收藏',
                  last_fingerprint: 'a'.repeat(64),
                  last_track_count: 100,
                  synced_count: 3,
                  last_checked_at: 1700000000000,
                  last_synced_at: null,
                  last_status: 'synced',
                  last_message: '已自动入库 3 首',
                },
              ],
              backfill: {
                running: true,
                stop_requested: false,
                playlist_id: 888,
                playlist_name: '云端收藏',
                quality: 'auto',
                total: 5,
                done: 2,
                published: 2,
                conflict: 0,
                failed: 0,
                current_song_id: 333,
                current_song_title: 'ReoNa - Amore',
                progress_text: 'NAS 正在补全 3/5',
                started_at: 1700000000000,
                finished_at: null,
                items_status: {
                  '111': { state: 'saved', text: 'jymaster · FLAC · 192kHz · 5758k' },
                },
              },
              logs: ['[10:00:00] ok'],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.includes('/cloud/backfill/scan')) {
        return new Response(
          JSON.stringify({
            ok: true,
            code: 'ok',
            data: {
              playlist_id: '888',
              total: 1,
              truncated: false,
              nas_library_total: 1100,
              present_count: 1,
              missing_count: 0,
              unavailable_count: 0,
              items: [
                {
                  item: { song_id: 111, title: 'Amore', artist: 'ReoNa' },
                  status: 'present',
                  reason: 'NAS 曲库已存在',
                  nas_match: {
                    guid: 'g1',
                    title: 'Amore',
                    artists: 'ReoNa',
                    album: 'Amore',
                    format: 'flac',
                    bit_depth: 24,
                    sample_rate: 192000,
                    bitrate: 5758000,
                    path: '/vol1/1000/music/ReoNa - Amore.flac',
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.endsWith('/cloud/backfill/start')) {
        seenBodies.start = init?.body ? JSON.parse(String(init.body)) : null
        return new Response(
          JSON.stringify({
            ok: true,
            code: 'ok',
            data: {
              started: true,
              code: 'ok',
              message: '',
              state: { enabled: true, interval_min: 15, running: false, subscriptions: [], logs: [] },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ ok: false, code: 'not_found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    })

    const service = createNasSaveService(makeClient(fetchMock), { retryDelayMs: 0 })
    const st = await service.cloudSyncState()
    expect(st.cloudManaged).toBe(true)
    expect(st.enabled).toBe(true)
    expect(st.subscriptions[0]?.playlistId).toBe(888)
    expect(st.backfill?.running).toBe(true)
    expect(st.backfill?.itemsStatus[111]?.state).toBe('saved')

    const scan = await service.cloudBackfillScan(888)
    expect(scan.nasLibraryTotal).toBe(1100)
    expect(scan.presentCount).toBe(1)
    expect(scan.items[0]?.nasMatch?.sampleRate).toBe(192000)

    const started = await service.cloudBackfillStart({
      playlistId: 888,
      playlistName: '云端收藏',
      quality: 'auto',
      qualityMap: { 222: 'hires' },
    })
    expect(started.started).toBe(true)
    expect(seenBodies.start).toEqual({
      playlist_id: 888,
      playlist_name: '云端收藏',
      quality: 'auto',
      quality_map: { '222': 'hires' },
    })
  })
})
