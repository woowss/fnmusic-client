import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildMusicPipeArgv,
  createMusicPipeService,
  parseMusicPipeOutput,
} from '../src/main/musicPipe'
import type { MusicPipeEvent } from '../src/shared/types'

function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter
    stderr: EventEmitter
    killed: boolean
    kill: () => boolean
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.killed = false
  child.kill = () => {
    child.killed = true
    child.emit('close', null)
    return true
  }
  return child
}

describe('musicPipe', () => {
  it('buildMusicPipeArgv 严格白名单构造参数并拒绝未知命令', () => {
    expect(buildMusicPipeArgv('E:\\ncm\\pipe\\musicpipe.py', 'doctor')).toEqual([
      '-u', 'E:\\ncm\\pipe\\musicpipe.py', 'doctor',
    ])
    expect(buildMusicPipeArgv('E:\\ncm\\pipe\\musicpipe.py', 'dry-run', { force: true, limit: 5 })).toEqual([
      '-u', 'E:\\ncm\\pipe\\musicpipe.py', 'run', '--dry-run', '--force', '--limit', '5',
    ])
    expect(() => buildMusicPipeArgv('E:\\ncm\\pipe\\musicpipe.py', 'watch' as never)).toThrow()
  })

  it('parseMusicPipeOutput 能解析 doctor / audit / dry-run / stats 输出', () => {
    const doc = parseMusicPipeOutput(
      'doctor',
      [
        '== 体检 ==',
        'NAS 会话     : OK  user=kurumi admin=True',
        '远端目录     : /vol1/1000/music  条目=2174  音频=1098  歌词=1076',
        '结论         : 全部就绪',
      ],
      0, 100, 200,
    )
    expect(doc.doctorSummary).toEqual({
      ready: true,
      nasSessionOk: true,
      nasUser: 'kurumi',
      remoteEntries: 2174,
      remoteAudio: 1098,
      remoteLyrics: 1076,
    })

    const audit = parseMusicPipeOutput(
      'audit',
      [
        '== 远端库审计 /vol1/1000/music ==',
        '音频 1098 | 歌词 1076 | 其它 0 | 合计 129.60 GB',
        '重复曲目 0 组:',
        '缺歌词 22:',
      ],
      0, 100, 200,
    )
    expect(audit.auditSummary).toEqual({
      audioCount: 1098,
      lyricCount: 1076,
      junkCount: 0,
      sizeGb: '129.60',
      duplicateGroups: 0,
      missingLyrics: 22,
    })

    const dry = parseMusicPipeOutput(
      'dry-run',
      [
        '[1/2] 春を待つ.ncm',
        '    dry:upload 将上传（库里没有）',
        '[2/2] Maybe.ncm',
        '    dry:skip 已存在',
        '完成: 上传 0 | 跳过 1 | 失败 0 | 预演 1',
      ],
      0, 100, 200,
    )
    expect(dry.counts).toEqual({ upload: 0, skip: 1, failed: 0, dry: 1 })
    expect(dry.dryRunItems).toHaveLength(2)
    expect(dry.dryRunItems?.[0]).toMatchObject({
      index: 1,
      total: 2,
      fileName: '春を待つ.ncm',
      action: 'upload',
    })

    const stats = parseMusicPipeOutput('stats', ['{', '  "uploaded": 18,', '  "skipped": 2', '}'], 0, 100, 200)
    expect(stats.statsJson).toEqual({ uploaded: 18, skipped: 2 })
  })

  it('单任务互斥锁、流式日志推送与安全导入 inbox 文件', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'fnmusic-pipe-test-'))
    try {
      const pipeDir = path.join(tmp, 'pipe')
      const srcDir = path.join(tmp, 'src')
      mkdirSync(pipeDir, { recursive: true })
      mkdirSync(srcDir, { recursive: true })
      const script = path.join(pipeDir, 'musicpipe.py')
      const ncmdump = path.join(tmp, 'ncmdump.exe')
      const fnosCli = path.join(tmp, 'fnos-cli.cmd')
      const inboxDir = path.join(pipeDir, 'inbox')
      writeFileSync(script, '# stub', 'utf-8')
      writeFileSync(ncmdump, 'stub', 'utf-8')
      writeFileSync(fnosCli, 'stub', 'utf-8')
      writeFileSync(
        path.join(pipeDir, 'config.json'),
        JSON.stringify({
          ncmdump,
          fnos_cli: fnosCli,
          inbox_dirs: [inboxDir],
          remote_dir: '/vol1/1000/music',
        }),
        'utf-8',
      )

      const goodNcm = path.join(srcDir, 'demo.ncm')
      const badExe = path.join(srcDir, 'bad.exe')
      writeFileSync(goodNcm, 'ncm-bytes', 'utf-8')
      writeFileSync(badExe, 'mz', 'utf-8')

      const fakeChild = createFakeChild()
      const events: MusicPipeEvent[] = []
      const spawnFn = vi.fn(() => fakeChild as never)
      const service = createMusicPipeService({
        pipeDir,
        spawnFn: spawnFn as never,
        onEvent: (e) => events.push(e),
      })

      const importRes = await service.importPaths([goodNcm, badExe])
      expect(importRes.imported).toHaveLength(1)
      expect(importRes.skipped).toHaveLength(1)
      expect(readFileSync(importRes.imported[0].targetPath, 'utf-8')).toBe('ncm-bytes')

      const firstRun = service.execute('doctor')
      await vi.waitFor(() => {
        expect(spawnFn).toHaveBeenCalledTimes(1)
      })
      await expect(service.execute('audit')).rejects.toThrow(/正在运行/)

      fakeChild.stdout.emit('data', Buffer.from('== 体检 ==\n结论         : 全部就绪\n', 'utf-8'))
      fakeChild.emit('close', 0)

      const done = await firstRun
      expect(done.running).toBe(false)
      expect(done.lastResult?.doctorSummary?.ready).toBe(true)
      expect(events.some((e) => e.type === 'log' && e.line.includes('全部就绪'))).toBe(true)

      await service.close()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('开启监听后检测到新增媒体文件自动防抖触发 run，且持久化并在重启时恢复', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'fnmusic-pipe-watch-'))
    try {
      const pipeDir = path.join(tmp, 'pipe')
      const inboxDir = path.join(pipeDir, 'inbox')
      const watchStatePath = path.join(tmp, 'music-pipe-settings.json')
      mkdirSync(inboxDir, { recursive: true })
      const script = path.join(pipeDir, 'musicpipe.py')
      const ncmdump = path.join(tmp, 'ncmdump.exe')
      const fnosCli = path.join(tmp, 'fnos-cli.cmd')
      writeFileSync(script, '# stub', 'utf-8')
      writeFileSync(ncmdump, 'stub', 'utf-8')
      writeFileSync(fnosCli, 'stub', 'utf-8')
      writeFileSync(
        path.join(pipeDir, 'config.json'),
        JSON.stringify({
          ncmdump,
          fnos_cli: fnosCli,
          inbox_dirs: [inboxDir],
          remote_dir: '/vol1/1000/music',
          watch_interval: 60,
        }),
        'utf-8',
      )

      let watchCallback: ((eventType: string, filename: string | null) => void) | undefined
      const watcherMock = { on: vi.fn(), close: vi.fn() }
      const watchFn = vi.fn((_dir, _opts, cb) => {
        watchCallback = cb
        return watcherMock
      })
      const spawnFn = vi.fn(() => {
        const c = createFakeChild()
        queueMicrotask(() => {
          c.stdout.emit('data', Buffer.from('完成: 上传 1 | 跳过 0 | 失败 0\n', 'utf-8'))
          c.emit('close', 0)
        })
        return c as never
      })

      const svc1 = createMusicPipeService({
        pipeDir,
        watchStatePath,
        debounceMs: 220,
        watchFn: watchFn as never,
        spawnFn: spawnFn as never,
      })

      const enabledState = await svc1.setWatch(true)
      expect(enabledState.watchEnabled).toBe(true)
      expect(watchFn).toHaveBeenCalledTimes(1)
      expect(JSON.parse(readFileSync(watchStatePath, 'utf-8'))).toEqual({ watchEnabled: true })

      // 忽略临时文件，仅对音频/.ncm 触发防抖入库
      const triggerWatch = (ev: string, name: string | null) => {
        watchCallback?.(ev, name)
      }
      triggerWatch('rename', 'downloading.tmp')
      await new Promise((r) => setTimeout(r, 280))
      expect(spawnFn).toHaveBeenCalledTimes(0)

      triggerWatch('rename', 'new-song.ncm')
      await vi.waitFor(() => {
        expect(spawnFn).toHaveBeenCalledTimes(1)
      })

      await svc1.close()
      expect(watcherMock.close).toHaveBeenCalledTimes(1)

      // 重建服务实例验证持久化的 watchEnabled 自动恢复
      const watchFn2 = vi.fn(() => ({ on: vi.fn(), close: vi.fn() }))
      const svc2 = createMusicPipeService({
        pipeDir,
        watchStatePath,
        debounceMs: 220,
        watchFn: watchFn2 as never,
        spawnFn: spawnFn as never,
      })
      await vi.waitFor(() => {
        expect(watchFn2).toHaveBeenCalledTimes(1)
      })
      const state2 = await svc2.getState()
      expect(state2.watchEnabled).toBe(true)
      await svc2.close()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('stop() 在子进程返回非 null 退出码时仍标记为手动停止，且空 importPaths 不创建目录', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'fnmusic-pipe-stop-'))
    try {
      const pipeDir = path.join(tmp, 'pipe')
      const inboxDir = path.join(pipeDir, 'inbox')
      mkdirSync(pipeDir, { recursive: true })
      const script = path.join(pipeDir, 'musicpipe.py')
      writeFileSync(script, '# stub', 'utf-8')
      writeFileSync(
        path.join(pipeDir, 'config.json'),
        JSON.stringify({ inbox_dirs: [inboxDir] }),
        'utf-8',
      )

      const fakeChild = createFakeChild()
      fakeChild.kill = () => {
        fakeChild.killed = true
        fakeChild.emit('close', 1)
        return true
      }

      const events: MusicPipeEvent[] = []
      const spawnFn = vi.fn(() => fakeChild as never)
      const svc = createMusicPipeService({
        pipeDir,
        spawnFn: spawnFn as never,
        onEvent: (e) => events.push(e),
      })

      const emptyImport = await svc.importPaths([])
      expect(emptyImport).toEqual({ inboxDir, imported: [], skipped: [] })

      const running = svc.execute('run')
      await vi.waitFor(() => {
        expect(spawnFn).toHaveBeenCalledTimes(1)
      })
      await svc.stop()
      const done = await running
      expect(done.running).toBe(false)
      expect(events.some((e) => e.type === 'log' && e.line.includes('任务被手动停止'))).toBe(true)
      await svc.close()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
