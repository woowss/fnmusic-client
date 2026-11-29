/**
 * 产出一份可发布的 Windows 包：pnpm dist
 *
 * 为什么不直接在 package.json 里串两条命令：
 *
 *  1. 图标要先现画。build/icon.ico 由 scripts/make-icon.cjs 从界面里那条 path
 *     生成（Chromium 自己渲染），和 Sidebar 的品牌块必然一致；忘了这一步就会
 *     打出一个还带着旧图标的包。
 *  2. 必须先 build 再 package，中间任何一步失败都要立刻停——否则会拿上一次的
 *     out/ 打出一个「代码是旧的、文件是新的」的包，这种包最难查。
 *  3. 打包机不一定连得上 GitHub：electron-builder 默认要去下载一份 Electron 的
 *     zip。本地 node_modules 里已经有一份**解包好的**、版本号必然一致的 Electron，
 *     直接把目录交给它（--config.electronDist）就完全离线了。
 *     这条不是纸上的担心：这台机器上第一次打包能下载，第二次就 ETIMEDOUT 了。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packageJson = require(resolve(root, 'package.json'))
const version = packageJson.version

// The package version is also the release folder name. Validate it before using it
// in a filesystem path so the output can never escape release/.
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`package.json version is not a valid release version: ${String(version)}`)
  process.exit(1)
}
const releaseRoot = resolve(root, 'release')
const releaseOutput = resolve(releaseRoot, version)
if (dirname(releaseOutput) !== releaseRoot) {
  console.error('Resolved release output is outside release/')
  process.exit(1)
}
const releaseOutputArgument = `release/${version}`
if (resolve(root, releaseOutputArgument) !== releaseOutput) {
  console.error('Release output argument does not match the validated package version')
  process.exit(1)
}
if (existsSync(releaseOutput)) {
  const outputInfo = lstatSync(releaseOutput)
  if (!outputInfo.isDirectory() || outputInfo.isSymbolicLink() || readdirSync(releaseOutput).length > 0) {
    console.error(`Refusing to overwrite existing release output: ${releaseOutput}`)
    process.exit(1)
  }
}

/**
 * 找某个包自己的入口脚本，而不是走 node_modules/.bin 的 shim。
 *
 * .cmd 的 shim 在 Windows 上必须过一遍 shell 才能执行，而 spawnSync 的
 * `shell: true` 只是把参数拼成一个字符串（Node 22+ 会为此发 DeprecationWarning）。
 * 直接把包里的 JS 入口交给当前这个 node 跑：不用 shell，也不用操心路径里的空格。
 */
function binOf(pkg, name) {
  const pkgJson = require.resolve(`${pkg}/package.json`)
  const bin = require(pkgJson).bin
  const rel = typeof bin === 'string' ? bin : bin[name]
  return resolve(dirname(pkgJson), rel)
}

function run(cmd, args) {
  console.log(`\n$ ${cmd} ${args.join(' ')}`)
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' })
  if (r.error) {
    console.error(`\n失败：${cmd} 起不来 —— ${r.error.message}`)
    process.exit(1)
  }
  if (r.status !== 0) {
    console.error(`\n失败：${cmd} 退出码 ${r.status}`)
    process.exit(r.status ?? 1)
  }
}

const electronExe = require('electron')
if (!existsSync(electronExe)) {
  console.error(`找不到本地 Electron（${electronExe}）：先跑一次 pnpm install`)
  process.exit(1)
}
const electronDist = dirname(electronExe)

// 1) 图标（和界面里的品牌块同源）
run(electronExe, [resolve(root, 'scripts/make-icon.cjs')])
// 2) 三个进程的产物
run(process.execPath, [binOf('electron-vite', 'electron-vite'), 'build'])
// 3) 打包：nsis 安装包 + 单文件 portable
console.log(`\n使用本机 Electron: ${electronDist}`)
run(process.execPath, [
  binOf('electron-builder', 'electron-builder'),
  '--win',
  '--x64',
  `--config.electronDist=${electronDist}`,
  `--config.directories.output=${releaseOutputArgument}`,
])

console.log(`\n完成，产物在 release/${version}/：`)
console.log('  fnMusic-<版本>-setup.exe      安装包（每用户安装，不弹 UAC；带开始菜单与桌面快捷方式）')
console.log('  fnMusic-<版本>-portable.exe   单文件绿色版，双击即用')
console.log('  win-unpacked/                 未打包的原始目录，便于排查')
