import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useMusicPipeStore } from './musicPipeStore'
import type { MusicPipeStateSnapshot } from '@shared/types'

function sampleSnapshot(over: Partial<MusicPipeStateSnapshot> = {}): MusicPipeStateSnapshot {
  return {
    config: {
      available: true,
      pipeDir: 'E:\\ncm\\pipe',
      scriptPath: 'E:\\ncm\\pipe\\musicpipe.py',
      configPath: 'E:\\ncm\\pipe\\config.json',
      ncmdumpPath: 'E:\\ncm\\bin\\ncmdump.exe',
      ncmdumpExists: true,
      fnosCliPath: 'C:\\tools\\fnos-cli.cmd',
      fnosCliExists: true,
      nasProfile: 'my-nas',
      remoteDir: '/vol1/1000/music',
      inboxDirs: [{ path: 'E:\\ncm\\pipe\\inbox', exists: true, pendingFiles: 2 }],
      primaryInboxDir: 'E:\\ncm\\pipe\\inbox',
      watchIntervalSec: 60,
    },
    running: false,
    activeCommand: null,
    watchEnabled: false,
    watchNextAt: null,
    logs: [],
    lastResult: null,
    ...over,
  }
}

describe('useMusicPipeStore', () => {
  beforeEach(() => {
    useMusicPipeStore.getState().reset()
    ;(globalThis as unknown as { window: unknown }).window = {
      fnmusic: {
        musicPipe: {
          state: vi.fn(async () => ({ ok: true as const, value: sampleSnapshot() })),
          execute: vi.fn(async () => ({
            ok: true as const,
            value: sampleSnapshot({ logs: ['done'] }),
          })),
          stop: vi.fn(),
          setWatch: vi.fn(),
          pickFiles: vi.fn(),
          importPaths: vi.fn(),
          clearLogs: vi.fn(),
          getPathsForFiles: vi.fn(() => []),
          onEvent: vi.fn(() => () => undefined),
        },
      },
    }
  })

  it('loadState 读取配置与环境摘要并响应 log / state 推送', async () => {
    await useMusicPipeStore.getState().loadState()
    expect(useMusicPipeStore.getState().snapshot?.config.inboxDirs[0].pendingFiles).toBe(2)

    useMusicPipeStore.getState().applyEvent({ type: 'log', line: '[1/2] demo.ncm' })
    expect(useMusicPipeStore.getState().snapshot?.logs).toEqual(['[1/2] demo.ncm'])

    useMusicPipeStore.getState().applyEvent({
      type: 'state',
      state: sampleSnapshot({ running: true, activeCommand: 'dry-run' }),
    })
    expect(useMusicPipeStore.getState().snapshot?.running).toBe(true)
  })

  it('runCommand 透传 force 开关并写入结果', async () => {
    useMusicPipeStore.getState().setForceNextRun(true)
    await useMusicPipeStore.getState().runCommand('dry-run')

    const spy = (globalThis as unknown as { window: { fnmusic: { musicPipe: { execute: ReturnType<typeof vi.fn> } } } })
      .window.fnmusic.musicPipe.execute
    expect(spy).toHaveBeenCalledWith('dry-run', { force: true })
    expect(useMusicPipeStore.getState().snapshot?.logs).toEqual(['done'])
  })

  it('clearError 清除错误横幅提示', () => {
    useMusicPipeStore.setState({ error: '执行失败' })
    expect(useMusicPipeStore.getState().error).toBe('执行失败')
    useMusicPipeStore.getState().clearError()
    expect(useMusicPipeStore.getState().error).toBeNull()
  })
})
