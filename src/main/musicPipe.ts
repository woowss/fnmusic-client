import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { promises as nodeFs, readFileSync, watch as nodeFsWatch, type FSWatcher } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FnMusicApiError } from './api/envelope'
import { writeFileAtomically } from './atomicWrite'
import type {
  MusicPipeCommand,
  MusicPipeConfigSummary,
  MusicPipeDryRunItem,
  MusicPipeEvent,
  MusicPipeExecuteOptions,
  MusicPipeImportResult,
  MusicPipeInboxInfo,
  MusicPipeRunSummary,
  MusicPipeStateSnapshot,
} from '@shared/types'

export const DEFAULT_PIPE_DIR = 'E:\\ncm\\pipe'

const VALID_COMMANDS = new Set<MusicPipeCommand>(['doctor', 'stats', 'audit', 'index', 'dry-run', 'run'])
const AUDIO_OR_NCM_EXT = new Set(['.ncm', '.flac', '.mp3', '.m4a', '.wav', '.ape', '.ogg'])
const IMPORTABLE_EXT = new Set([
  '.ncm', '.flac', '.mp3', '.m4a', '.wav', '.ape', '.ogg', '.lrc', '.jpg', '.jpeg', '.png',
])
const MAX_LOGS = 400
const DEFAULT_EXCLUDE_DIRS = new Set([
  'resource', 'package', 'redist_packages', 'locales', 'swiftshader',
  'webapp91x64', 'update', 'dumps', 'logs', 'cache', 'temp',
])

interface RawPipeConfig {
  ncmdump?: string
  fnos_cli?: string
  nas_profile?: string
  remote_dir?: string
  inbox_dirs?: string[]
  exclude_dirs?: string[]
  watch_interval?: number
}

export interface MusicPipeServiceDeps {
  pipeDir?: string
  pythonExec?: string
  spawnFn?: typeof spawn
  pickFiles?: () => Promise<string[]>
  onEvent?: (event: MusicPipeEvent) => void
  now?: () => number
  watchStatePath?: string
  debounceMs?: number
  watchFn?: typeof nodeFsWatch
}

export interface MusicPipeService {
  getState(): Promise<MusicPipeStateSnapshot>
  execute(command: MusicPipeCommand, options?: MusicPipeExecuteOptions): Promise<MusicPipeStateSnapshot>
  stop(): Promise<MusicPipeStateSnapshot>
  setWatch(enabled: boolean): Promise<MusicPipeStateSnapshot>
  pickFiles(): Promise<MusicPipeImportResult>
  importPaths(paths: string[]): Promise<MusicPipeImportResult>
  clearLogs(): Promise<MusicPipeStateSnapshot>
  close(): Promise<void>
}

export function buildMusicPipeArgv(
  scriptPath: string,
  command: MusicPipeCommand,
  options?: MusicPipeExecuteOptions,
): string[] {
  if (!VALID_COMMANDS.has(command)) {
    throw new FnMusicApiError('bad-request', `不支持的流水线命令：${String(command)}`)
  }
  const base = ['-u', scriptPath]
  if (command === 'doctor' || command === 'stats' || command === 'audit' || command === 'index') {
    return [...base, command]
  }
  const argv = [...base, 'run']
  if (command === 'dry-run') argv.push('--dry-run')
  if (options?.force) argv.push('--force')
  const rawLimit = options?.limit
  if (typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0) {
    argv.push('--limit', String(Math.min(500, Math.floor(rawLimit))))
  }
  return argv
}

function parseJsonObjectFromLines(lines: string[]): Record<string, number> | null {
  const joined = lines.join('\n')
  const match = joined.match(/\{[\s\S]*\}/)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    }
    return out
  } catch {
    return null
  }
}

function classifyDryRunStatus(line: string): { action: MusicPipeDryRunItem['action']; note: string } | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('dry:upload')) {
    return { action: 'upload', note: trimmed.replace(/^dry:upload\s*/, '') || '待上传' }
  }
  if (trimmed.startsWith('dry:skip')) {
    return { action: 'skip', note: trimmed.replace(/^dry:skip\s*/, '') || '跳过' }
  }
  if (trimmed.startsWith('upload')) {
    return { action: 'upload', note: trimmed.replace(/^upload\s*/, '') || '已上传' }
  }
  if (trimmed.startsWith('skip')) {
    return { action: 'skip', note: trimmed.replace(/^skip\s*/, '') || '已跳过' }
  }
  if (trimmed.startsWith('failed')) {
    return { action: 'failed', note: trimmed.replace(/^failed\s*/, '') || '失败' }
  }
  return null
}

/**
 * 把 `musicpipe.py` 标准输出解析成结构化摘要，供界面直接渲染卡片和结果表。
 */
export function parseMusicPipeOutput(
  command: MusicPipeCommand,
  lines: string[],
  exitCode: number | null,
  startedAt: number,
  finishedAt: number,
): MusicPipeRunSummary {
  const summary: MusicPipeRunSummary = {
    command,
    exitCode,
    ok: exitCode === 0,
    startedAt,
    finishedAt,
  }

  if (command === 'stats') {
    summary.statsJson = parseJsonObjectFromLines(lines)
    return summary
  }

  if (command === 'doctor') {
    let nasSessionOk = false
    let nasUser: string | undefined
    let remoteEntries: number | undefined
    let remoteAudio: number | undefined
    let remoteLyrics: number | undefined
    let ready = exitCode === 0

    for (const line of lines) {
      const nasMatch = line.match(/NAS 会话\s*:\s*OK\s+user=(\S+)/)
      if (nasMatch) {
        nasSessionOk = true
        nasUser = nasMatch[1]
      }
      const dirMatch = line.match(/远端目录\s*:\s*\S+\s+条目=(\d+)\s+音频=(\d+)\s+歌词=(\d+)/)
      if (dirMatch) {
        remoteEntries = Number(dirMatch[1])
        remoteAudio = Number(dirMatch[2])
        remoteLyrics = Number(dirMatch[3])
      }
      if (line.includes('结论') && line.includes('有问题')) ready = false
    }

    summary.doctorSummary = {
      ready,
      nasSessionOk,
      nasUser,
      remoteEntries,
      remoteAudio,
      remoteLyrics,
    }
    return summary
  }

  if (command === 'audit') {
    let audioCount = 0
    let lyricCount = 0
    let junkCount = 0
    let sizeGb = '0.00'
    let duplicateGroups = 0
    let missingLyrics = 0

    for (const line of lines) {
      const m = line.match(/音频\s+(\d+)\s*\|\s*歌词\s+(\d+)\s*\|\s*其它\s+(\d+)\s*\|\s*合计\s+([\d.]+)\s*GB/)
      if (m) {
        audioCount = Number(m[1])
        lyricCount = Number(m[2])
        junkCount = Number(m[3])
        sizeGb = m[4]
      }
      const dupMatch = line.match(/^重复曲目\s+(\d+)\s*组/)
      if (dupMatch) duplicateGroups = Number(dupMatch[1])
      const missMatch = line.match(/^缺歌词\s+(\d+)/)
      if (missMatch) missingLyrics = Number(missMatch[1])
    }

    summary.auditSummary = {
      audioCount,
      lyricCount,
      junkCount,
      sizeGb,
      duplicateGroups,
      missingLyrics,
    }
    return summary
  }

  if (command === 'dry-run' || command === 'run') {
    const items: MusicPipeDryRunItem[] = []
    let current: MusicPipeDryRunItem | null = null
    let counts: MusicPipeRunSummary['counts'] = null

    for (const line of lines) {
      const head = line.match(/^\[(\d+)\/(\d+)\]\s+(.+)$/)
      if (head) {
        if (current) items.push(current)
        current = {
          index: Number(head[1]),
          total: Number(head[2]),
          fileName: head[3].trim(),
          action: 'unknown',
          note: '',
        }
        continue
      }
      if (current && line.startsWith('    ')) {
        const parsed = classifyDryRunStatus(line)
        if (parsed) {
          current.action = parsed.action
          current.note = parsed.note
        }
        continue
      }
      const finish = line.match(/^完成:\s*上传\s+(\d+)\s*\|\s*跳过\s+(\d+)\s*\|\s*失败\s+(\d+)(?:\s*\|\s*预演\s+(\d+))?/)
      if (finish) {
        counts = {
          upload: Number(finish[1]),
          skip: Number(finish[2]),
          failed: Number(finish[3]),
          dry: finish[4] ? Number(finish[4]) : 0,
        }
      }
    }
    if (current) items.push(current)

    summary.dryRunItems = items
    summary.counts = counts
  }

  return summary
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await nodeFs.access(target)
    return true
  } catch {
    return false
  }
}

async function countPendingMedia(rootDir: string, exclude: Set<string>, depth = 0): Promise<number> {
  if (depth > 5) return 0
  let total = 0
  try {
    const entries = await nodeFs.readdir(rootDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(rootDir, entry.name)
      if (entry.isDirectory()) {
        if (exclude.has(entry.name.toLowerCase())) continue
        total += await countPendingMedia(full, exclude, depth + 1)
      } else if (entry.isFile()) {
        if (AUDIO_OR_NCM_EXT.has(path.extname(entry.name).toLowerCase())) {
          total += 1
        }
      }
    }
  } catch {
    return total
  }
  return total
}

function choosePrimaryInbox(pipeDir: string, configuredInboxes: string[]): string {
  const dedicated = configuredInboxes.find((dir) => path.basename(dir).toLowerCase() === 'inbox')
  return dedicated ?? path.join(pipeDir, 'inbox')
}

async function uniqueInboxTarget(inboxDir: string, baseName: string): Promise<string> {
  const safeBase = path.basename(baseName).replace(/[<>:"/\\|?*]/g, '_') || 'track.ncm'
  const ext = path.extname(safeBase)
  const stem = safeBase.slice(0, safeBase.length - ext.length) || 'track'
  let candidate = path.join(inboxDir, safeBase)
  let seq = 2
  while (await pathExists(candidate)) {
    candidate = path.join(inboxDir, `${stem} (${seq})${ext}`)
    seq += 1
  }
  return candidate
}

export function createMusicPipeService(deps: MusicPipeServiceDeps = {}): MusicPipeService {
  const pipeDir = deps.pipeDir ?? DEFAULT_PIPE_DIR
  const explicitPython = deps.pythonExec
  const spawnFn = deps.spawnFn ?? spawn
  const now = deps.now ?? (() => Date.now())

  async function resolvePythonSpawn(): Promise<{ cmd: string; prefixArgs: string[] }> {
    if (explicitPython) return { cmd: explicitPython, prefixArgs: [] }
    if (process.platform === 'win32') {
      const pyLauncher = path.join(process.env.SystemRoot || 'C:\\Windows', 'py.exe')
      if (await pathExists(pyLauncher)) {
        return { cmd: pyLauncher, prefixArgs: ['-3'] }
      }
    }
    return { cmd: 'python', prefixArgs: [] }
  }

  const watchStatePath = deps.watchStatePath
  const debounceMs = Math.max(200, deps.debounceMs ?? 4000)
  const watchFn = deps.watchFn ?? nodeFsWatch

  let activeChild: ChildProcessWithoutNullStreams | null = null
  let running = false
  let stopRequested = false
  let activeCommand: MusicPipeCommand | null = null
  let logs: string[] = []
  let lastResult: MusicPipeRunSummary | null = null
  let watchEnabled = false
  let watchNextAt: number | null = null
  let watchTimer: ReturnType<typeof setTimeout> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let dirWatchers: FSWatcher[] = []
  let pendingWatchRun = false
  let closed = false

  function readPersistedWatch(): boolean {
    if (!watchStatePath) return false
    try {
      const parsed = JSON.parse(readFileSync(watchStatePath, 'utf-8')) as { watchEnabled?: unknown }
      return parsed?.watchEnabled === true
    } catch {
      return false
    }
  }

  function persistWatch(enabled: boolean): void {
    if (!watchStatePath) return
    try {
      writeFileAtomically(watchStatePath, Buffer.from(JSON.stringify({ watchEnabled: enabled }), 'utf-8'))
    } catch {
      // Best-effort persistence: runtime watch must still function.
    }
  }

  function emit(event: MusicPipeEvent): void {
    deps.onEvent?.(event)
  }

  function pushLog(line: string): void {
    logs.push(line)
    if (logs.length > MAX_LOGS) {
      logs = logs.slice(logs.length - MAX_LOGS)
    }
    emit({ type: 'log', line })
  }

  async function inspectConfig(): Promise<MusicPipeConfigSummary> {
    const scriptPath = path.join(pipeDir, 'musicpipe.py')
    const configPath = path.join(pipeDir, 'config.json')
    const scriptExists = await pathExists(scriptPath)

    let rawCfg: RawPipeConfig = {}
    let configError: string | undefined
    try {
      const text = await nodeFs.readFile(configPath, 'utf-8')
      rawCfg = JSON.parse(text) as RawPipeConfig
    } catch (err) {
      configError = err instanceof Error ? err.message : String(err)
    }

    const ncmdumpPath = rawCfg.ncmdump ?? 'E:\\ncm\\bin\\ncmdump.exe'
    const fnosCliPath = rawCfg.fnos_cli ?? path.join(os.homedir(), '.dsh', 'skills', 'fnos-cli', 'scripts', 'fnos-cli.cmd')
    const nasProfile = rawCfg.nas_profile ?? 'default'
    const remoteDir = rawCfg.remote_dir ?? '/vol1/1000/music'
    const rawInboxes = Array.isArray(rawCfg.inbox_dirs) && rawCfg.inbox_dirs.length > 0
      ? rawCfg.inbox_dirs.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : ['D:\\CloudMusic\\VipSongsDownload', path.join(pipeDir, 'inbox')]
    const excludeSet = new Set(
      Array.isArray(rawCfg.exclude_dirs)
        ? rawCfg.exclude_dirs.map((d) => String(d).toLowerCase())
        : [...DEFAULT_EXCLUDE_DIRS],
    )
    const watchIntervalSec =
      typeof rawCfg.watch_interval === 'number' && rawCfg.watch_interval >= 15
        ? Math.floor(rawCfg.watch_interval)
        : 60

    const [ncmdumpExists, fnosCliExists, inboxDirs] = await Promise.all([
      pathExists(ncmdumpPath),
      pathExists(fnosCliPath),
      Promise.all(rawInboxes.map(async (dir): Promise<MusicPipeInboxInfo> => {
        const exists = await pathExists(dir)
        const pendingFiles = exists ? await countPendingMedia(dir, excludeSet) : 0
        return { path: dir, exists, pendingFiles }
      })),
    ])

    return {
      available: scriptExists,
      pipeDir,
      scriptPath,
      configPath,
      ncmdumpPath,
      ncmdumpExists,
      fnosCliPath,
      fnosCliExists,
      nasProfile,
      remoteDir,
      inboxDirs,
      primaryInboxDir: choosePrimaryInbox(pipeDir, rawInboxes),
      watchIntervalSec,
      configError: scriptExists ? configError : `未找到 ${scriptPath}`,
    }
  }

  async function snapshot(): Promise<MusicPipeStateSnapshot> {
    const config = await inspectConfig()
    return {
      config,
      running,
      activeCommand,
      watchEnabled,
      watchNextAt,
      logs: [...logs],
      lastResult,
    }
  }

  function stopDirWatchers(): void {
    for (const watcher of dirWatchers) {
      try {
        watcher.close()
      } catch {
        // Ignore already-closed watchers.
      }
    }
    dirWatchers = []
  }

  function clearWatchTimer(): void {
    if (watchTimer) {
      clearTimeout(watchTimer)
      watchTimer = null
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    watchNextAt = null
  }

  function triggerWatchRun(reason: string): void {
    if (!watchEnabled || closed) return
    if (running) {
      pendingWatchRun = true
      return
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer)
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (!watchEnabled || closed) return
      if (running) {
        pendingWatchRun = true
        return
      }
      pushLog(`[实时监测] ${reason}，开始自动同步入库…`)
      void executeInternal('run').catch((err) => {
        pushLog(`[实时监测] 自动入库跳过：${err instanceof Error ? err.message : String(err)}`)
      })
    }, debounceMs)
  }

  function isWatchableMediaChange(filename: string | Buffer | null | undefined, exclude: Set<string>): string | null {
    if (!filename) return '检测到目录变动'
    const text = String(filename)
    const segments = text.split(/[\\/]+/).filter(Boolean)
    if (segments.some((seg) => seg.startsWith('.') || exclude.has(seg.toLowerCase()))) {
      return null
    }
    const base = path.basename(text)
    const ext = path.extname(base).toLowerCase()
    if (!AUDIO_OR_NCM_EXT.has(ext)) return null
    return `检测到歌曲文件更新：${base}`
  }

  function startDirWatchers(config: MusicPipeConfigSummary): void {
    stopDirWatchers()
    if (!watchEnabled || closed) return
    const exclude = new Set(DEFAULT_EXCLUDE_DIRS)
    for (const inbox of config.inboxDirs) {
      if (!inbox.exists) continue
      try {
        const watcher = watchFn(
          inbox.path,
          { recursive: process.platform === 'win32' },
          (_eventType, filename) => {
            const msg = isWatchableMediaChange(filename, exclude)
            if (msg) triggerWatchRun(msg)
          },
        )
        watcher.on('error', () => {
          // Non-fatal: periodic timer still serves as fallback.
        })
        dirWatchers.push(watcher)
      } catch {
        // Fallback to periodic polling if directory watch is unsupported.
      }
    }
  }

  function scheduleWatchTick(intervalSec: number): void {
    if (watchTimer) {
      clearTimeout(watchTimer)
      watchTimer = null
    }
    if (!watchEnabled || closed) {
      watchNextAt = null
      return
    }
    const delayMs = Math.max(15, intervalSec) * 1000
    watchNextAt = now() + delayMs
    watchTimer = setTimeout(() => {
      watchTimer = null
      watchNextAt = null
      if (!watchEnabled || closed) return
      if (running) {
        pendingWatchRun = true
        scheduleWatchTick(intervalSec)
        return
      }
      void executeInternal('run').catch((err) => {
        pushLog(`[自动扫描] 本轮跳过：${err instanceof Error ? err.message : String(err)}`)
      }).finally(() => {
        if (watchEnabled && !closed) {
          scheduleWatchTick(intervalSec)
          void snapshot().then((state) => emit({ type: 'state', state }))
        }
      })
    }, delayMs)
  }

  async function executeInternal(
    command: MusicPipeCommand,
    options?: MusicPipeExecuteOptions,
  ): Promise<MusicPipeStateSnapshot> {
    if (running) {
      throw new FnMusicApiError('bad-request', '当前已有本地入库任务正在运行，请等待完成或先停止')
    }
    const config = await inspectConfig()
    if (!config.available) {
      throw new FnMusicApiError('bad-request', config.configError ?? '本地入库脚本不存在')
    }

    const argv = buildMusicPipeArgv(config.scriptPath, command, options)
    const py = await resolvePythonSpawn()
    const spawnArgv = [...py.prefixArgs, ...argv]
    const startedAt = now()
    running = true
    stopRequested = false
    activeCommand = command

    const cmdLabel = command === 'dry-run'
      ? 'run --dry-run'
      : `${command}${options?.force ? ' --force' : ''}`
    pushLog(`$ python ${path.basename(config.scriptPath)} ${cmdLabel}`)
    emit({ type: 'state', state: await snapshot() })

    const runLines: string[] = []
    let stdoutBuf = ''
    let stderrBuf = ''
    let manuallyStopped = false

    const flushBuffer = (buf: string, prefix = ''): string => {
      const parts = buf.split(/\r?\n/)
      const remainder = parts.pop() ?? ''
      for (const raw of parts) {
        const line = prefix ? `${prefix}${raw}` : raw
        runLines.push(line)
        pushLog(line)
      }
      return remainder
    }

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams
      try {
        child = spawnFn(py.cmd, spawnArgv, {
          cwd: config.pipeDir,
          shell: false,
          windowsHide: true,
          env: {
            ...process.env,
            PYTHONIOENCODING: 'utf-8',
            PYTHONUTF8: '1',
          },
        })
      } catch (err) {
        reject(new FnMusicApiError('unknown', `启动 Python 失败：${err instanceof Error ? err.message : String(err)}`))
        return
      }

      activeChild = child

      child.stdout.on('data', (chunk: Buffer | string) => {
        stdoutBuf = flushBuffer(stdoutBuf + chunk.toString('utf-8'))
      })
      child.stderr.on('data', (chunk: Buffer | string) => {
        stderrBuf = flushBuffer(stderrBuf + chunk.toString('utf-8'), '[stderr] ')
      })
      child.once('error', (err) => {
        if (activeChild === child) activeChild = null
        reject(new FnMusicApiError('unknown', `无法启动 ${py.cmd}：${err.message}`))
      })
      child.once('close', (code) => {
        if (stdoutBuf.length > 0) {
          runLines.push(stdoutBuf)
          pushLog(stdoutBuf)
          stdoutBuf = ''
        }
        if (stderrBuf.length > 0) {
          const line = `[stderr] ${stderrBuf}`
          runLines.push(line)
          pushLog(line)
          stderrBuf = ''
        }
        if (activeChild === child) activeChild = null
        manuallyStopped = stopRequested || code === null
        resolve(code)
      })
    }).finally(() => {
      running = false
      activeCommand = null
    })

    if (manuallyStopped) {
      pushLog('[已中止] 任务被手动停止')
      pendingWatchRun = false
    }

    lastResult = parseMusicPipeOutput(command, runLines, exitCode, startedAt, now())
    const nextState = await snapshot()
    emit({ type: 'state', state: nextState })

    if (pendingWatchRun && !manuallyStopped && watchEnabled && !closed) {
      pendingWatchRun = false
      triggerWatchRun('处理期间收到新文件变动')
    }

    return nextState
  }

  function terminateChild(child: ChildProcessWithoutNullStreams | null): void {
    if (!child || child.killed) return
    if (process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0 && !deps.spawnFn) {
      try {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        })
        killer.on('error', () => {
          try { child.kill() } catch { /* ignore */ }
        })
        return
      } catch {
        // Fallback to direct kill below.
      }
    }
    try {
      child.kill()
    } catch {
      // Ignore already-exited child errors.
    }
  }

  async function applyWatch(enabled: boolean, persistChange: boolean): Promise<MusicPipeStateSnapshot> {
    const config = await inspectConfig()
    watchEnabled = Boolean(enabled)
    if (persistChange) {
      persistWatch(watchEnabled)
    }
    if (watchEnabled) {
      startDirWatchers(config)
      const watchedCount = dirWatchers.length
      pushLog(
        `[自动监听] 已开启：实时监控 ${watchedCount} 个目录变化，且每 ${config.watchIntervalSec}s 定时兜底扫描`
      )
      scheduleWatchTick(config.watchIntervalSec)
    } else {
      pendingWatchRun = false
      stopDirWatchers()
      clearWatchTimer()
      pushLog('[自动监听] 已暂停')
    }
    const nextState = await snapshot()
    emit({ type: 'state', state: nextState })
    return nextState
  }

  if (readPersistedWatch()) {
    watchEnabled = true
    void inspectConfig().then((config) => {
      if (!watchEnabled || closed) return
      startDirWatchers(config)
      pushLog(`[自动监听] 已恢复上次开启状态（实时监测 + 每 ${config.watchIntervalSec}s 扫描）`)
      scheduleWatchTick(config.watchIntervalSec)
      void snapshot().then((state) => emit({ type: 'state', state }))
    }).catch(() => {
      // Non-fatal on startup inspect error.
    })
  }

  return {
    getState(): Promise<MusicPipeStateSnapshot> {
      return snapshot()
    },

    execute(command: MusicPipeCommand, options?: MusicPipeExecuteOptions): Promise<MusicPipeStateSnapshot> {
      return executeInternal(command, options)
    },

    async stop(): Promise<MusicPipeStateSnapshot> {
      pendingWatchRun = false
      if (activeChild) stopRequested = true
      terminateChild(activeChild)
      const nextState = await snapshot()
      emit({ type: 'state', state: nextState })
      return nextState
    },

    async setWatch(enabled: boolean): Promise<MusicPipeStateSnapshot> {
      return applyWatch(enabled, true)
    },

    async pickFiles(): Promise<MusicPipeImportResult> {
      if (!deps.pickFiles) {
        throw new FnMusicApiError('unknown', '当前环境不支持打开本地文件选择器')
      }
      const picked = await deps.pickFiles()
      return this.importPaths(picked)
    },

    async importPaths(rawPaths: string[]): Promise<MusicPipeImportResult> {
      if (!Array.isArray(rawPaths)) {
        throw new FnMusicApiError('bad-request', '文件列表格式无效')
      }
      const config = await inspectConfig()
      const inboxDir = config.primaryInboxDir
      if (rawPaths.length === 0) {
        return { inboxDir, imported: [], skipped: [] }
      }
      await nodeFs.mkdir(inboxDir, { recursive: true })

      const imported: MusicPipeImportResult['imported'] = []
      const skipped: MusicPipeImportResult['skipped'] = []

      for (const raw of rawPaths) {
        if (typeof raw !== 'string' || !raw.trim()) continue
        const resolved = path.resolve(raw.trim())
        const base = path.basename(resolved)
        const ext = path.extname(base).toLowerCase()
        if (!IMPORTABLE_EXT.has(ext)) {
          skipped.push({ name: base, reason: `不支持的文件类型（${ext || '无扩展名'}）` })
          continue
        }
        try {
          const st = await nodeFs.stat(resolved)
          if (!st.isFile()) {
            skipped.push({ name: base, reason: '仅支持导入单个文件' })
            continue
          }
          if (path.dirname(resolved).toLowerCase() === path.resolve(inboxDir).toLowerCase()) {
            skipped.push({ name: base, reason: '文件已在 inbox 目录中' })
            continue
          }
          const target = await uniqueInboxTarget(inboxDir, base)
          await nodeFs.copyFile(resolved, target)
          imported.push({ sourceName: base, targetPath: target, bytes: st.size })
          pushLog(`[导入收件箱] ${base} -> ${path.basename(target)}`)
        } catch (err) {
          skipped.push({
            name: base,
            reason: err instanceof Error ? err.message : String(err),
          })
        }
      }

      if (imported.length > 0 && watchEnabled && !closed) {
        triggerWatchRun(`新导入 ${imported.length} 个文件`)
      }

      const nextState = await snapshot()
      emit({ type: 'state', state: nextState })
      return { inboxDir, imported, skipped }
    },

    async clearLogs(): Promise<MusicPipeStateSnapshot> {
      logs = []
      const nextState = await snapshot()
      emit({ type: 'state', state: nextState })
      return nextState
    },

    async close(): Promise<void> {
      closed = true
      watchEnabled = false
      pendingWatchRun = false
      if (activeChild) stopRequested = true
      stopDirWatchers()
      clearWatchTimer()
      terminateChild(activeChild)
      activeChild = null
    },
  }
}
