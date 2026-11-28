import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseNetEasePlaylistId, useNasSaveStore } from './nasSaveStore'

describe('parseNetEasePlaylistId', () => {
  it('parses numeric IDs and full NetEase playlist URLs', () => {
    expect(parseNetEasePlaylistId('123456789')).toBe(123456789)
    expect(parseNetEasePlaylistId('https://music.163.com/#/playlist?id=987654321')).toBe(987654321)
    expect(parseNetEasePlaylistId('https://music.163.com/playlist/555666/')).toBe(555666)
    expect(parseNetEasePlaylistId('not-a-playlist')).toBeNull()
    expect(parseNetEasePlaylistId('0')).toBeNull()
  })
})

describe('nasSaveStore', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  beforeEach(() => {
    useNasSaveStore.getState().reset()
    vi.stubGlobal('window', {
      fnmusic: {
        nasSave: {
        status: vi.fn().mockResolvedValue({
          ok: true,
          value: {
            authState: 'authorized',
            message: 'ok',
            status: {
              enabled: true,
              targetDir: '/vol1/Music/NetEase',
              stagingDir: '/vol1/Music/.staging',
              qualityOrder: ['jymaster', 'hires', 'lossless'],
              maxBytes: 1000,
            },
          },
        }),
        authorize: vi.fn().mockResolvedValue({
          ok: true,
          value: { authState: 'authorized', message: 'ok', status: { enabled: true, targetDir: '/vol1/Music', stagingDir: '', qualityOrder: [], maxBytes: 0 } },
        }),
        search: vi.fn().mockResolvedValue({
          ok: true,
          value: {
            keyword: '晴天',
            limit: 1,
            items: [
              {
                songId: 186016,
                title: '晴天',
                artist: '周杰伦',
                album: '叶惠美',
                quality: 'lossless',
                maxQuality: 'jymaster',
                playableStatus: 'ok',
                fee: 0,
                hasSq: true,
                hasHr: false,
                hasJm: true,
                hasSky: false,
                duration: 269000,
              },
            ],
          },
        }),
        saveTrack: vi.fn().mockResolvedValue({
          ok: true,
          value: {
            ok: true,
            code: 'ok',
            message: '',
            status: 'published',
            songId: 186016,
            title: '晴天',
            artist: '周杰伦',
            album: '叶惠美',
            qualityRequested: 'jymaster',
            qualityActual: 'jymaster',
            qualityActualStatus: 'reported',
            qualityFallback: false,
            format: 'flac',
            basename: '周杰伦 - 晴天.flac',
            targetDir: '/vol1/Music/NetEase',
            size: 12345678,
            br: 1920000,
            sr: 96000,
            coverStatus: 'embedded',
            coverError: '',
            lyricStatus: 'published',
            artistStatus: 'tagged',
            lyricistStatus: 'unavailable',
            composerStatus: 'unavailable',
            lyricist: '',
            composer: '',
          },
        }),
        listPlaylists: vi.fn().mockResolvedValue({
          ok: true,
          value: [{ playlistId: 77, name: '我喜欢的音乐', trackCount: 1 }],
        }),
        listPlaylistTracks: vi.fn().mockResolvedValue({
          ok: true,
          value: {
            total: 1,
            truncated: false,
            tracks: [
              {
                songId: 186016,
                title: '晴天',
                artist: '周杰伦',
                album: '叶惠美',
                quality: 'lossless',
                maxQuality: 'lossless',
                playableStatus: 'ok',
                fee: 0,
                hasSq: true,
                hasHr: false,
                hasJm: false,
                hasSky: false,
                duration: 269000,
              },
            ],
          },
        }),
        snapshotPlaylist: vi.fn(),
        createPlaylistJob: vi.fn(),
        getPlaylistJob: vi.fn(),
        advancePlaylistJob: vi.fn(),
        cancelPlaylistJob: vi.fn(),
      },
      },
    })
  })

  it('loads status, searches NetEase tracks, and saves a track to NAS', async () => {
    await useNasSaveStore.getState().prepareSearch('晴天 周杰伦')
    expect(useNasSaveStore.getState().status?.authState).toBe('authorized')
    expect(useNasSaveStore.getState().items).toHaveLength(1)

    await useNasSaveStore.getState().saveTrack(186016, 'jymaster')
    expect(window.fnmusic.nasSave.saveTrack).toHaveBeenCalledWith(186016, 'jymaster')
    expect(useNasSaveStore.getState().trackOutcomes[186016]?.status).toBe('published')
    expect(useNasSaveStore.getState().notice).toContain('晴天')
  })

  it('loads playlists, previews tracks, and batch saves selected tracks', async () => {
    await useNasSaveStore.getState().loadPlaylists()
    expect(useNasSaveStore.getState().selectedPlaylistId).toBe(77)

    await useNasSaveStore.getState().loadPlaylistTracks()
    expect(useNasSaveStore.getState().previewTracks).toHaveLength(1)
    expect(useNasSaveStore.getState().selectedTrackIds[186016]).toBe(true)

    await useNasSaveStore.getState().saveSelectedPlaylistTracks()
    expect(useNasSaveStore.getState().batchTrackStates[186016]?.state).toBe('saved')
    expect(useNasSaveStore.getState().batchStatus).toContain('成功 1')
  })

  it('aborts in-flight batch save cleanly when reset is called', async () => {
    let resolveSave!: (value: unknown) => void
    const saveGate = new Promise((resolve) => {
      resolveSave = resolve
    })
    ;(window.fnmusic.nasSave.saveTrack as ReturnType<typeof vi.fn>).mockReturnValueOnce(saveGate)

    await useNasSaveStore.getState().loadPlaylists()
    await useNasSaveStore.getState().loadPlaylistTracks()

    const running = useNasSaveStore.getState().saveSelectedPlaylistTracks()
    expect(useNasSaveStore.getState().batchRunning).toBe(true)

    useNasSaveStore.getState().reset()
    expect(useNasSaveStore.getState().batchRunning).toBe(false)
    expect(useNasSaveStore.getState().batchTrackStates).toEqual({})

    resolveSave({
      ok: true,
      value: {
        ok: true,
        code: 'ok',
        message: '',
        status: 'published',
        songId: 186016,
        title: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        qualityRequested: 'jymaster',
        qualityActual: 'jymaster',
        qualityActualStatus: 'reported',
        qualityFallback: false,
        format: 'flac',
        basename: '周杰伦 - 晴天.flac',
        targetDir: '/vol1/Music/NetEase',
        size: 12345678,
        br: 1920000,
        sr: 96000,
        coverStatus: 'embedded',
        coverError: '',
        lyricStatus: 'published',
        artistStatus: 'tagged',
        lyricistStatus: 'unavailable',
        composerStatus: 'unavailable',
        lyricist: '',
        composer: '',
      },
    })
    await running

    expect(useNasSaveStore.getState().batchTrackStates).toEqual({})
    expect(useNasSaveStore.getState().batchStatus).toBe('')
  })
})
