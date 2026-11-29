#!/usr/bin/env node
/**
 * 端到端验证登录成功路径 + 登录后的曲目表渲染。
 *
 * 存在的理由：单测覆盖了各个模块，但**「填表 → 登录 → 切到主界面 → 列出曲目」这条主流程
 * 从未在真实渲染进程里跑通过**。之前只驱动过网络失败分支，
 * 于是「成功后会切换到已登录界面」这句始终只是推断。
 *
 * 做法：起一个本地 mock 飞牛服务端（实现 /access_code_verify、登录、/sys/config、
 * /track/list、/static/cover），用 --remote-debugging-port 启动真实应用，
 * 经 CDP 填表并提交，再读主界面文本与曲目表 DOM。
 *
 * 不接触真实 NAS，不使用任何真实凭据。曲目数据全部是脚本现场编的假数据。
 *
 * 用法： node scripts/verify-login-e2e.mjs
 *
 * 默认跑完整流程（含一直点到最后一页）。另有几条探针模式，各跑各的、自行收尾：
 *   FAIL_TRACKS=1                       第 1 页一直失败 → 整屏错误框 + 重试（R8）
 *   FAIL_TRACKS_ONCE=1                  第 1 页只失败第一次 → 重试后恢复（R8）
 *   FAIL_PAGE=2                         第 2 页第一次失败（重试即成功）→ R1
 *   SHORT_PAGE=2 SHORT_SIZE=40          第 2 页少返 40 行 → R2
 *   MISSING_COVER=1                     部分封面 coverId 在上游 404 → R4
 *   SHELL_NAV=1                         侧边栏 / 内容区路由 / 专辑·艺术家视图 / 登出（Task 11）
 *                                       + 三资源错误分槽（R1/R2/R3/R4）、aria-current（R5）、
 *                                         滚动归零（R7）——错误分槽的现场靠脚本内部的
 *                                         failTrackList / failAlbumList / slowFailNextTrackList
 *                                         三个开关来造，见第 6 步之后的注释。
 *   PLAYER=1                            播放引擎 / 进度条 / 底部播放栏（Task 12）
 *   QUEUE_OVERLAY=1                     以真实 CDP 鼠标输入验证播放队列遮罩拦截背景双击、
 *                                       收藏与导航点击、间隔点击，并验证队列内操作及关闭焦点。
 *   SYSTEM=1                            全局媒体键 / 系统托盘 / playerCommand 往返（Task 13）
 *   TASK_B=1                            Task B：收藏 / 历史 / 搜索三个新分区、
 *                                       侧边栏图标与搜索框、无限滚动取代「加载更多」。
 *                                       无限滚动**没有按钮可点**，所以三个旧模式里
 *                                       「点 .load-more」的地方一律改成把内容区滚到底。
 *   TASK_C=1                            Task C：汉化（应用菜单中文 + 原始网络错误码 → 中文）
 *                                       与「宽松大封面」视觉。视觉必须**量尺寸**才说得清，
 *                                       所以这个模式把行高 / 封面 / 内边距全部量出来。
 *                                       应用菜单长在主进程里，渲染进程的 CDP 看不到，
 *                                       因此额外开 `--inspect` 读 Menu.getApplicationMenu()。
 *   AUTO_LOGIN=1                        「记住登录」：勾上之后凭据以密文落盘；关掉应用
 *                                       再用同一个 profile 打开，不再出现登录表单、自己
 *                                       进了主界面，且重启后那次登录用的访问码与口令哈希
 *                                       与表单里逐字相同。这个模式会**重启被测应用**，
 *                                       而且必须优雅退出（见 respawnApp 的注释）。
 *   TRAY=1                              后台播放（收进托盘）：关窗（×）只把窗口藏起来，不销毁、
 *                                       不退出，隐藏期间音频继续播、播放位置继续走；最小化则相反，
 *                                       老实待在任务栏（不被藏、也不弹托盘提示）。托盘单击与菜单
 *                                       「显示主窗口」都能还原，且回来时不是最小化态。
 *                                       开 --inspect：窗口藏没藏只有主进程知道。
 *   DETAIL=1                            详情与歌词：专辑 / 歌手卡片点得动（下钻到各自的
 *                                       曲目列表）、播放栏能开全屏播放页、歌词按 LRC
 *                                       正确解析/高亮/可点跳转。顺带在真实应用里验一次
 *                                       详情端点的**参数名探测**（mock 把歌手的正确参数名
 *                                       设成客户端候选表的最后一个，必须连拒两次才试中）。
 *
 * PLAYER 模式的要害是**拖动进度条必须另发一次 Range 请求**——那正是 Task 6 本地代理
 * 存在的理由。mock 的 /music/api/v1/track/stream 会按 §4.1 的契约回 206 + Accept-Ranges
 * + Content-Range，并把每一次收到的 Range 头原样记下来，跑完打印成请求序列。
 *
 * PLAYER 模式同时覆盖评审修复要求里的现场（R1 / R2 / R3 / R5 / R6 / R7 / R8 / R9）：
 *   - R1：让 streamUrl 失败。**mock 做不到这件事**——streamUrl 只在主进程里拼一个
 *         本地代理地址，全程不碰上游；渲染进程那一侧也替不掉（contextBridge 暴露
 *         的对象是冻的）。所以这里直接调 IPC 的 auth.logout()：主进程会话被拆掉，
 *         而渲染进程的 authStore 毫不知情，界面照旧停在主界面上、播放栏还在。
 *         此刻双击任何一行，streamUrl 必然失败 —— 正是要修的那条分支。
 *   - R2：连点 ⏭ 到队尾（第 100 行）再按一次，检查元素**真的**暂停了。
 *   - R3：点侧边栏「退出登录」走 authStore.logout()，再重新登录，检查播放器是否干净。
 *   - R5 / R7：进度条的键盘可达性与「拖动被取消」。
 *   - R8：队首按 ⏮ 必须重播当前曲目。
 *   - R9：seek 窗口内不许出现 bytes=0-（旧写法会把它忽略掉），并附判别力自检。
 *
 * SYSTEM 模式（Task 13）与上面几条都不同：托盘与全局媒体键长在**主进程和操作系统**里，
 * 渲染进程的 CDP 一眼都看不到。所以这里额外给主进程开 `--inspect`，并用 CDP 的
 * 兄弟协议（V8 inspector）在主进程里求值：
 *
 *   1. 托盘实例没法枚举，也就没法「读它的状态」。改从**真对象**上取证：
 *      在主进程里给 Tray.prototype.setToolTip / setContextMenu / destroy 打一层
 *      记录用的补丁——托盘模块之后每次 setNowPlaying 都会经过它们。于是
 *      「systemNowPlaying 有没有真的走到托盘」变成 tools 上可读的事实，
 *      而不必相信某个模块自报的字段。
 *   2. 托盘菜单项无法用鼠标点（菜单属于 OS），但 MenuItem.click() 是它自己的
 *      处理函数：程序化调用走的是**同一条** click 回调。这不是「模拟点击」，
 *      它就是那个回调本身；真正的鼠标点击做不到，报告里如实说明。
 *   3. 媒体键同理：globalShortcut 收不到合成按键，但注册结果
 *      （globalShortcut.isRegistered）是真的 OS 注册状态。另外**故意**先起一个
 *      进程把「播放/暂停」占住，验证「有加速器拿不到时应用照常启动」。
 *   4. playerCommand 的往返是真的端到端：主进程 webContents.send → preload
 *      监听器 → playerStore → <audio> 元素，全程用渲染进程的 CDP 断言。
 *
 * SYSTEM 模式同时覆盖评审修复要求里的现场（R1 / R2 / R3 / R5）：
 *   - R1：托盘图标是不是空白，**没有任何断言能发现**（托盘照常构造、方法照常被调）。
 *         这里从运行时产物 out/main/index.js 里取出图标用的 base64，用主进程里
 *         同一个 nativeImage 解一遍，并拿旧的 SVG 写法做判别力自检（必须是 0×0）。
 *   - R2：从渲染进程真的发三条畸形的 system:nowPlaying（含 null），
 *         再看主进程的未捕获异常记录——记录器自己先被一条人造异常验证过。
 *   - R3：退出走**用户真正走的那条路**（托盘菜单的「退出」），
 *         而不是 app.quit()：前者会销毁两次托盘（菜单一次、before-quit 一次）。
 *   - R5：双击任何一行之前先发一条 toggle：那时候没有当前曲目，
 *         引擎不该被建出来（登录页上按媒体键就是这个状态）。
 */

import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { setTimeout as sleep } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const CDP_PORT = 9223
/** SYSTEM 模式：主进程的 V8 inspector 端口（托盘 / 媒体键都在主进程里） */
const INSPECT_PORT = 9224
const ELECTRON = process.platform === 'win32'
  ? 'node_modules/electron/dist/electron.exe'
  : 'node_modules/.bin/electron'
const FAKE_CODE = 'test-access-code'
const FAKE_USER = 'testuser'
const FAKE_PASS = 'test-password'
/** 口令以 sha256 形态上线（客户端负责哈希）。AUTO_LOGIN 拿它对照重启前后两次登录。 */
const PASS_SHA = createHash('sha256').update(FAKE_PASS).digest('hex')
const TOKEN = 'test-token-0123456789abcdef0123'
const SERVER_NAME = 'mock-nas'

/** 假曲库规模：故意取 1066（真实曲库的规模），且不是 PAGE_SIZE 的整数倍 */
const TOTAL_TRACKS = 1066
const PAGE_SIZE = 100

/**
 * 设 FAIL_TRACKS=1 时，mock 的 /track/list 一直返回业务错误码，
 * 用来验证「加载失败」分支真的渲染出错误框（而不是白屏），
 * 并且**带「重试」入口**——开机时 NAS 不可达正是最常见的失败。
 *
 * 设 FAIL_TRACKS_ONCE=1 时只失败第一次：用来验证点「重试」之后真的能恢复，
 * 而不只是「重试按钮存在」。
 */
const FAIL_TRACKS = process.env.FAIL_TRACKS === '1'
const FAIL_TRACKS_ONCE = process.env.FAIL_TRACKS_ONCE === '1'

/**
 * 设 FAIL_PAGE=2 时，第 2 页的【第一次】请求返回业务错误码，重试即成功。
 * 用来验证 R1：翻页失败不得抹掉已加载的行，且页面上必须有能重试的入口。
 */
const FAIL_PAGE = Number(process.env.FAIL_PAGE ?? '0')

/**
 * 设 SHORT_PAGE=2 SHORT_SIZE=40 时，第 2 页只返回 40 行。
 * 用来验证 R2：页码必须来自 store 记的 lastPage，不能从已加载行数推算。
 */
const SHORT_PAGE = Number(process.env.SHORT_PAGE ?? '0')
const SHORT_SIZE = Number(process.env.SHORT_SIZE ?? '40')

/**
 * 设 MISSING_COVER=1 时，一部分 coverId 换成 mock 会 404 的值。
 * 用来验证 R4：地址解析成功但图取不回来时，要退回占位块而不是破图。
 */
const MISSING_COVER = process.env.MISSING_COVER === '1'
const MISSING_COVER_ID = 'cover-missing'

/**
 * 设 SHELL_NAV=1 时跑 Task 11 的侧边栏 / 内容区路由验证。
 */
const SHELL_NAV = process.env.SHELL_NAV === '1'

/**
 * 设 PLAYER=1 时跑 Task 12 的播放验证。
 */
const PLAYER = process.env.PLAYER === '1'

/**
 * 设 SYSTEM=1 时跑 Task 13 的全局媒体键 / 系统托盘验证。
 * 除渲染进程的 CDP 外，还会连主进程的 V8 inspector（--inspect），
 * 以及先起一个「占着媒体键」的辅助进程。
 */
const SYSTEM = process.env.SYSTEM === '1'

/**
 * 设 SELF_SIGNED=1 时，mock NAS 改用 HTTPS + 自签证书（CN=127.0.0.1），
 * 并把登录表单里的源换成 https。这是终审 Critical（自签证书）的回归网：
 * 现有四个模式全跑明文 127.0.0.1，结构上发现不了「证书钩子对真实流量无效」。
 * 该模式还会额外开主进程 inspector，用 net.fetch 直连一个【白名单之外】的主机，
 * 断言它仍被拒——证明没有因为放行 127.0.0.1 而全局放宽。
 */
const SELF_SIGNED = process.env.SELF_SIGNED === '1'

/**
 * 设 REDIRECT=1 时跑 C5 的回归网：mock NAS 的 /track/stream 回 302，跳到第二台
 * mock（模拟第三方 CDN）。用真 net.fetch 证明 redirect:'follow' 能跟跳（不是 502），
 * 且第二台主机收不到 music-token（Chromium 按 host 隔离的 cookie 作用域）。
 *
 * 第二台 mock 必须用【不同的 host】（127.0.0.2 而非 127.0.0.1），不能只换端口：
 * Chromium 的 cookie 按 host 隔离、不看端口，两个 127.0.0.1 不同端口之间仍会共享
 * cookie——那样测不到「跨源剥离」这个安全属性，还会误报「前提错误」。
 */
const REDIRECT = process.env.REDIRECT === '1'

/**
 * TRAY=1：后台播放——关窗 / 最小化都收进托盘，音乐不能断。
 *
 * 这个功能唯一真正要证明的事是「窗口不在了，声音还在走」。所以每条断言都围着
 * 同一个观察点：隐藏之后 <audio> 的 currentTime 有没有继续涨，以及用户能不能
 * 再把它叫回来。窗口藏没藏只能问主进程（渲染进程看不见自己），所以这个模式
 * 开 --inspect。
 */
const TRAY = process.env.TRAY === '1'

/**
 * 设 TASK_B=1 时跑 Phase 2 前置 Task B：收藏 / 历史 / 搜索三个新分区、
 * 侧边栏图标与搜索框、以及「滚到底自动加载」（原来那个「加载更多」按钮已删除）。
 */
const TASK_B = process.env.TASK_B === '1'

/**
 * 设 TASK_C=1 时跑 Phase 2 前置 Task C：汉化 + 宽松大封面。
 *
 * 汉化两块：应用菜单（`Menu.setApplicationMenu` 装的中文菜单）与原始网络错误码
 * （`net::ERR_*`）的中文映射。前者**长在主进程里**，渲染进程的 CDP 一眼都看不到，
 * 所以这个模式额外开主进程 inspector，读 `Menu.getApplicationMenu()` 的真对象。
 * 后者走真 `net.fetch` 打一个没人监听的端口拿真字符串，不打桩。
 *
 * 视觉这块是「宽松大封面」，全是尺寸数字：行高、封面、内边距、侧边栏图标。
 * 截图能看，但「大了多少」只有量出来才算证明，所以下面把每一项都量一遍。
 * 同时把吸顶提示条与无限滚动再验一遍——这一版动的是同一个 CSS 文件与同一个组件。
 */
const TASK_C = process.env.TASK_C === '1'

/**
 * DETAIL=1：专辑 / 歌手下钻 + 全屏播放页（歌词）。
 *
 * 这两件事在改动之前**根本不存在**：专辑与歌手卡片是纯展示的 <div>（没有 onClick），
 * 而歌词端点虽然早就登记在 endpoints.ts 里，却没有任何代码调过它。所以这一块
 * 验的不是「没坏」，而是「新长出来的那条路真的通」。
 *
 * 顺带在真实应用里验一次**参数名探测**：mock 把歌手详情的正确参数名设成
 * 客户端的最后一个候选，必须连着被拒两次才试中（见 mock 里的说明）。
 */
const DETAIL = process.env.DETAIL === '1'
/** P2 回归：详情完整分页播放、取消/失败重试、账号切换清理与警告可见。 */
const DETAIL_PLAY_ALL = process.env.DETAIL_PLAY_ALL === '1'
const RESPONSIVE = process.env.RESPONSIVE === '1'
const QUEUE_OVERLAY = process.env.QUEUE_OVERLAY === '1'

/**
 * AUTO_LOGIN=1：「记住登录」——关掉应用再打开，不该再看到登录表单。
 *
 * 这条断言的核心是**重启**：自动登录只在开机时发生一次，不重启就没有机会发生。
 * 所以这个模式会杀掉应用、用同一个 profile 再拉起来，而且第二阶段**完全不碰表单**
 * ——如果那时它自己进了主界面，那只可能是拿磁盘上的凭据登进去的。
 * 磁盘上那份凭据还必须是密文：直接读 credentials.bin，明文口令/访问码不许出现。
 */
const AUTO_LOGIN = process.env.AUTO_LOGIN === '1'

/**
 * Task B 的假数据规模。刻意都不是 PAGE_SIZE 的整数倍：
 * 末页不满是最容易被写坏的边界（少返时会暴露「页码从行数推算」这类错误）。
 * 收藏 250 → 100/100/50；历史 130 → 100/30；搜索命中 120 → 100/20。
 * 三者与曲库（1066）都不同，所以「路由切错」在行数上就能看出来。
 */
const TOTAL_FAVORITES = 250
const TOTAL_HISTORY = 130
const TOTAL_SEARCH_HITS = 120

/** 白名单之外的主机：与 127.0.0.1 都是回环地址，但 hostname 不同，证书白名单必须拒它 */
const OUTSIDE_HOST = '127.0.0.2'

const PROBE_DIR = join(process.cwd(), 'probe-output')
/** 主进程探针把自己观察到的东西落在这里（进程退出后由脚本读回来） */
const SYSTEM_PROBE_FILE = join(PROBE_DIR, 'system-probe.json')
/** 辅助进程：先它一步把「播放/暂停」媒体键占住，并把自己的结果写在这里 */
const HOLDER_SCRIPT = join(PROBE_DIR, 'media-key-holder.cjs')
const HOLDER_RESULT = join(PROBE_DIR, 'media-key-holder.json')

const MEDIA_KEY_ACCELERATORS = ['MediaPlayPause', 'MediaPlay', 'MediaNextTrack', 'MediaPreviousTrack']

/**
 * 托盘菜单里固定不变的那几项（顺序即菜单顺序），分隔线也算一项。
 * 菜单第一项是当前曲目，由 systemNowPlaying 上报后填进托盘，所以单独断言。
 */
const TRAY_MENU_TAIL = ['播放 / 暂停', '上一首', '下一首', 'separator', '显示主窗口', '退出']

// ---------- 假音频（Task 12） ----------
//
// 三首特制的曲目，按 guid 区分形态：
//   track-guid-1 → 长（30 分钟静音 PCM）：拖动进度条时缓冲里不可能有目标偏移，
//                  才会逼出一次新的 Range 请求
//   track-guid-2 → 短（1.2 秒）：播完就 ended，用来验证自动下一首
//   track-guid-4 → 垃圾字节：解不出来，用来验证错误会浮到界面上
// 其余曲目一律按「长」处理。
//
// 字节全部是 PCM 静音（0），所以验证过程不会真的吵到人；
// 而且整个「文件」是按 Range 现场生成的，不占内存。
const LONG_SECONDS = 1800
const SHORT_SECONDS = 1.2
const WAV_RATE = 44100
const WAV_CHANNELS = 2
const WAV_BITS = 16
const WAV_DATA_BYTES_PER_SEC = WAV_RATE * WAV_CHANNELS * (WAV_BITS / 8)

/** Task 11 的假曲库：专辑 12 张（每 4 张有一张没封面）、艺术家 5 位 */
const TOTAL_ALBUMS = 12
const TOTAL_ARTISTS = 5
const NO_COVER_ALBUMS = Math.floor(TOTAL_ALBUMS / 4)     // n % 4 === 0 → coverId 为 null
const IMG_ALBUMS = TOTAL_ALBUMS - NO_COVER_ALBUMS

/**
 * SHELL_NAV 专用的开关：由主流程在「点退出登录之前」打开，
 * 让【下一个会话】的 /track/list 全部失败。
 *
 * 用来把「登出确实走了 authStore.logout() → libraryStore.reset()」变成 DOM 上
 * 看得见的事实：reset 过 → 上一个会话的 100 行已清空，第 1 页失败只能渲染整屏
 * 错误框（R17 分支，不渲染计数）；没 reset → 那 100 行还在屏幕上，
 * 走的是「已有行」的行内提示条分支。
 */
let failTrackList = false

/**
 * SHELL_NAV 专用：让 /album/list 返回业务错误（R4 的整屏错误 + 重试）。
 */
let failAlbumList = false

/**
 * SHELL_NAV 专用：让 /album/list 返回空列表。
 * 用来区分「还没加载」（加载中…）与「加载完了但是空的」（暂无专辑，R2）。
 */
let emptyAlbums = false

/**
 * SHELL_NAV 专用：让下一个 /track/list 请求先挂住 N 毫秒，再返回业务错误。
 *
 * 这是 R1(b) 的要害：曲目的失败必须**等用户已经切到专辑页、网格渲染出来之后**
 * 才落地。共用一个 error 槽位时，这次落地会把已经渲染好的 12 张卡片
 * 替换成错误屏——而 /album/list 明明正常。
 */
let slowFailNextTrackList = 0

/**
 * TASK_B 用：让收藏 / 历史的第 N 页【只失败第一次】。
 *
 * 证明的是与 FAIL_PAGE 同一件事，但换了一条数据通路：翻页失败不得抹掉
 * 已经在屏幕上的 100 行，错误只能降级成表格上方的行内提示条，且「重试」
 * 必须原封不动地重打那一页。
 */
let failFavPage = 0
let failHistoryPage = 0

/**
 * TASK_C 用：让【下一个】打到 `delayListPath` 的列表请求延迟 `delayListMs`
 * 毫秒再**成功**返回。
 *
 * 存在的理由：「加载中…」这一态平时只存在几毫秒，100ms 轮询的 waitFor 根本
 * 抓不到它，于是「加载态更好看了」这句话没有任何证据。人为拉长一个请求，
 * 就能把那一帧钉住、截图、量样式。默认关闭，只影响显式打开它的那次调用。
 */
let delayListPath = null
let delayListMs = 0

/** 一首曲目的封面形态：none = 没有 coverId；missing = 有 coverId 但上游 404；ok = 正常 */
function coverKind(n) {
  if (n % 7 === 0) return 'none'
  if (MISSING_COVER && n % 11 === 0) return 'missing'
  return 'ok'
}

/**
 * 前 100 首的封面形态分布：
 * - noCoverId：coverId 为 null（n % 7 === 0），本来就走占位块分支，共 14 首
 * - missing：有 coverId 但上游 404（只有 MISSING_COVER=1 才有），R4 要它们也落到占位块
 * - 其余渲染成 <img class="cover">
 */
const coverKinds = Array.from({ length: PAGE_SIZE }, (_, i) => coverKind(i + 1))
const NO_COVER_ID = coverKinds.filter((k) => k === 'none').length
const MISSING_COVERS = coverKinds.filter((k) => k === 'missing').length
const NULL_COVERS = NO_COVER_ID + MISSING_COVERS
const IMG_COVERS = PAGE_SIZE - NULL_COVERS

// ---------- mock 服务端 ----------

const blockedPorts = new Set([
  21, 22, 23, 25, 53, 69, 110, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515,
  526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995,
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

/**
 * 造一个 44 字节的 WAV 头（PCM）。
 * 时长由 data 段长度推出，Chromium 靠它拿到 duration——进度条没有时长就不可拖。
 */
function wavHeader(dataBytes) {
  const h = Buffer.alloc(44)
  const blockAlign = WAV_CHANNELS * (WAV_BITS / 8)
  h.write('RIFF', 0, 'ascii')
  h.writeUInt32LE(36 + dataBytes, 4)
  h.write('WAVE', 8, 'ascii')
  h.write('fmt ', 12, 'ascii')
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)                                   // PCM
  h.writeUInt16LE(WAV_CHANNELS, 22)
  h.writeUInt32LE(WAV_RATE, 24)
  h.writeUInt32LE(WAV_RATE * blockAlign, 28)
  h.writeUInt16LE(blockAlign, 32)
  h.writeUInt16LE(WAV_BITS, 34)
  h.write('data', 36, 'ascii')
  h.writeUInt32LE(dataBytes, 40)
  return h
}

/** 取虚拟 WAV 的 [offset, offset+len) 字节：44 字节头之后全是 0（静音） */
function wavSlice(header, offset, len) {
  const buf = Buffer.alloc(len)
  const from = Math.max(offset, 0)
  const to = offset + len
  if (from < header.length) {
    const n = Math.min(to, header.length) - from
    header.copy(buf, from - offset, from, from + n)
  }
  return buf
}

/** 按 guid 决定这一首要放什么 */
function streamKind(guid) {
  if (guid === 'track-guid-2') return 'short'
  if (guid === 'track-guid-4') return 'garbage'
  return 'long'
}

/** 1×1 的合法 PNG，用作封面字节 */
const FAKE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

const seen = {
  accessCode: 0, login: 0, sysConfig: 0, trackList: 0, cover: 0,
  cookie: null,
  /**
   * AUTO_LOGIN：每次 /access_code_verify 实际收到的访问码（已从 x-access-code
   * 解开），以及每次登录请求的原始 body。
   * 重启后必须看到「同一个访问码 + 同一个口令哈希」，否则「它自己登进去了」
   * 就只是「它自己登进去了」，证明不了用的是存下来的那份凭据。
   */
  accessCodes: [], loginBodies: [],
  /** 每次 /track/list 实际收到的 page / size，以及成功时返回的行数 */
  trackPages: [], trackSizes: [], trackReturned: [],
  /** 上游按 coverId 回 404 的次数：证明 R4 的地址确实「解析成功但取不回来」 */
  cover404: 0,
  /** FAIL_PAGE 只拒绝第一次，重试必须能拿到那一页 */
  trackFailed: [],
  /** Task 11：专辑 / 艺术家端点各被调了几次、带的什么分页参数 */
  albumList: 0, artistList: 0,
  albumPages: [], albumSizes: [], artistPages: [], artistSizes: [],
  /**
   * DETAIL：详情（点开专辑 / 歌手）与歌词。
   *
   * `*Params` 记的是每个端点**实际收到过哪些参数名**：专辑 / 歌手详情的查询
   * 参数名在这套 API 里没有文档，主进程是逐个候选试出来的（paramProbe.ts）。
   * 只看返回值分不出「一次就中」和「试错两次才对」，所以把整条序列留证。
   */
  albumDetail: 0, albumDetailParams: [], albumDetailPages: [], albumDetailFailed: [],
  artistDetail: 0, artistDetailParams: [], artistDetailPages: [], artistDetailSlowCompleted: false,
  lyricList: 0, lyricParams: [],
  /**
   * Task B：收藏 / 历史 / 搜索。
   *
   * searchQ / searchKeyword 是「参数名陷阱」的取证：真实服务端只认 `q`，
   * 写成 keyword 会返回 code 100002（HTTP 仍是 200），界面上表现为搜索页
   * 静默地什么都没有——极难从 UI 反推。这里把两个名字【都】记下来对照。
   */
  favoriteList: 0, favoritePages: [], favoriteFailed: [], favoriteWrites: [],
  historyList: 0, historyPages: [], historyFailed: [],
  searchList: 0, searchQ: [], searchKeyword: [], searchPages: [], searchBadRequest: 0,
  /** R1(b)：慢失败的那次曲目请求「发出去了」几次、「失败响应落地了」几次 */
  trackSlowRequested: 0, trackSlowFailed: 0,
  /** Task C：为了把「加载中」钉住而被人为拉长的请求次数 */
  delayedList: 0,
  /**
   * Task 12：每次 /track/stream 收到的 guid 与 Range 头（原样），
   * 以及实际回出去的区间与状态码。拖进度条是否真的另发了 Range 请求，
   * 全靠这两条序列对照着看。
   */
  streamRequests: [],
  streamServed: [],
  /** C5/REDIRECT：第二台 mock（CDN）收到的请求与 Cookie（证明跨 host 不携带凭据） */
  cdnRequests: 0,
  cdnCookie: null,
}

/** 造一首假曲目。字段形状对齐 @shared/types 的 Track。 */
function fakeTrack(n) {
  return {
    guid: `track-guid-${n}`,
    title: `测试曲目 ${String(n).padStart(4, '0')}`,
    // 每 7 首里放一首无封面，用来验证占位块这条分支；
    // MISSING_COVER 模式下再让每 11 首里有一首的封面在上游 404（R4）
    coverId: coverKind(n) === 'none' ? null : (coverKind(n) === 'missing' ? MISSING_COVER_ID : 'cover-alpha'),
    year: 2020,
    discNo: 1,
    trackNo: n,
    isrc: null,
    duration: 258_000,          // 4:18
    isCue: false,
    createdAt: 1,
    updatedAt: 2,
    album: { guid: `album-${Math.ceil(n / 10)}`, name: `测试专辑 ${Math.ceil(n / 10)}`, coverId: 'cover-alpha', releaseDate: null, barcode: null, createdAt: 1, updatedAt: 2 },
    artists: n % 2 === 0
      ? [
        { guid: 'a1', name: '歌手甲', coverId: null, createdAt: 1, updatedAt: 2 },
        { guid: 'a2', name: '歌手乙', coverId: null, createdAt: 1, updatedAt: 2 },
      ]
      : [{ guid: 'a3', name: '歌手丙', coverId: null, createdAt: 1, updatedAt: 2 }],
    genres: [],
    audioSpec: {
      bitDepth: 16, sampleRate: 44100, channel: 2, bitrate: 900000,
      codec: 'flac', container: 'flac', duration: 258000, format: 'FLAC',
      path: '/music/fake.flac',
      // 真实一点的文件大小：界面上这一列写作「124 MB」，给 1 字节会渲染成「1 B」，
      // 截图里那一列完全看不出是什么。断言要钉的是**格式化结果**，
      // 所以这个值得是一个能体现「MB 档」的数。
      size: 124 * 1024 * 1024,
    },
    // 每 3 首里有 1 首是已收藏（n=1 就是）。收藏列是**状态显示**——客户端没有
    // 写收藏的接口——所以两种形态都得在界面上出现：否则「已收藏」那一支
    // 既不会被截图看到，也不会被断言钉住。
    isFavorite: n % 3 === 1,
  }
}

/**
 * Task B：把一首曲目改造成「另一个列表里的曲目」。
 *
 * guid 与标题都换成该列表专属的前缀。标题前缀是**路由断言的主要抓手**：
 * 收藏 / 历史 / 搜索三个分区若被 ContentArea 的 default 分支吃掉，
 * 渲染出来的就会是「测试曲目 0001」而不是各自的数据，一眼可见。
 */
function relabel(track, prefix, guidPrefix) {
  return { ...track, guid: `${guidPrefix}-${track.guid}`, title: `${prefix} ${String(track.trackNo).padStart(4, '0')}` }
}

const favTrack = (n) => relabel(fakeTrack(n), '收藏曲目', 'fav')
const historyTrack = (n) => relabel(fakeTrack(n), '历史曲目', 'his')
/** 搜索结果的标题带上查询词：既证明结果来自这次查询，也证明 q 真的传到了上游。 */
const searchTrack = (n, q) => relabel(fakeTrack(n), `搜索[${q}]`, 'sea')

/** 普通 DETAIL 模式保持小型歌词夹具；P2 模式模拟三页详情。 */
const ALBUM_DETAIL_TRACKS = DETAIL_PLAY_ALL ? 205 : 3
const ARTIST_DETAIL_TRACKS = DETAIL_PLAY_ALL ? 205 : 5
let failNextAlbumDetailPage = DETAIL_PLAY_ALL
let slowNextAlbumDetailPage = false
let slowNextArtistDetailPage = false

/**
 * 详情列表里的曲目：标题与 guid 都带上**被点那个实体**的 guid 尾号。
 * 于是「点的是第 3 张专辑」和「列出来的是哪张专辑的歌」在断言里能对上——
 * 忘了传 guid、或者把 guid 传成常量，都会在标题上现形。
 */
function detailTrack(label, guid, k) {
  const tail = String(guid).replace(/^.*?(\d+)$/, '$1')
  return { ...fakeTrack(k), guid: `${label}-${guid}-${k}`, title: `${label}${tail} 曲目 ${k}` }
}

/**
 * 歌词夹具。把 LRC 的几种真实写法**全塞进同一条**：解析器在真实运行中
 * 只有这一份样本，漏掉哪一种写法都不会有第二次机会被发现。
 *
 *   [ar:]/[ti:]/[offset:]   → 元数据行，不能当歌词
 *                             （当成了，界面上就会多出「测试歌手」这样一行）
 *   [00:10.00][00:20.00]    → 一行挂两个时间戳，要展开成两行（副歌复用）
 *   [00:15.00]              → 有时间戳但正文为空（间奏占位），要丢掉
 *   没有时间戳的一行         → 对不上进度，要丢掉
 *
 * 7 行输入 → 5 行歌词，见 LYRIC_LINES。
 */
const LRC_FIXTURE = [
  '[ar:测试歌手]',
  '[ti:测试曲目]',
  '[offset:0]',
  '[00:00.00]第一句',
  '[00:05.50]第二句',
  '[00:10.00][00:20.00]副歌（复用）',
  '[00:15.00]',
  '这一行没有时间戳',
  '[00:30.00]最后一句',
].join('\n')

/** 上面那份 LRC 解析后应有的歌词（顺序即界面顺序）。 */
const LYRIC_LINES = ['第一句', '第二句', '副歌（复用）', '副歌（复用）', '最后一句']

/** 造一张假专辑。字段形状对齐 @shared/types 的 Album。 */
function fakeAlbum(n) {
  return {
    guid: `album-guid-${n}`,
    name: `测试专辑 ${String(n).padStart(2, '0')}`,
    // 每 4 张放一张没有封面的，用来验证占位块这条分支也走到
    coverId: n % 4 === 0 ? null : 'cover-alpha',
    releaseDate: null,
    barcode: null,
    createdAt: 1,
    updatedAt: 2,
    artists: [{ guid: 'artist-guid-1', name: '测试艺术家 1', coverId: null, createdAt: 1, updatedAt: 2 }],
    trackCount: n * 3,
  }
}

/** 造一位假艺术家。字段形状对齐 @shared/types 的 Artist。 */
function fakeArtist(n) {
  return {
    guid: `artist-guid-${n}`,
    name: `测试艺术家 ${n}`,
    coverId: 'cover-alpha',
    createdAt: 1,
    updatedAt: 2,
    trackCount: n * 10,
    albumCount: n,
  }
}

/**
 * 现场生成（或复用）一张自签证书，CN=127.0.0.1。
 *
 * 用 spawnSync 直接传 argv（不经 MSYS shell），所以子命令里的 /CN= 用单斜杠即可；
 * 在 Git Bash 里直接敲 openssl 才需要 //CN= 防 MSYS 把 /CN 改写成 Windows 路径。
 * 证书只用于本机回环的 mock，不接触真实 NAS，也绝不 commit（probe-output/ 已 gitignore）。
 */
function selfSignedTls() {
  mkdirSync(PROBE_DIR, { recursive: true })
  const keyPath = join(PROBE_DIR, 'selfsigned-key.pem')
  const certPath = join(PROBE_DIR, 'selfsigned-cert.pem')
  if (!existsSync(keyPath) || !existsSync(certPath)) {
    const r = spawnSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', keyPath, '-out', certPath,
      '-days', '2', '-nodes', '-subj', '/CN=127.0.0.1',
    ])
    if (r.status !== 0) {
      throw new Error('openssl 生成自签证书失败: ' + String(r.stderr ?? r.error ?? ''))
    }
  }
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) }
}

async function startMockNas(cdnOrigin = null) {
  const handler = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const cookie = req.headers.cookie ?? null
    if (cookie) seen.cookie = cookie

    if (url.pathname === '/access_code_verify') {
      seen.accessCode += 1
      // 访问码走请求头 x-access-code（base64 的 UTF-8），不是 query。
      // 把它解出来留证：AUTO_LOGIN 要证明**重启之后**用的就是表单里那一个，
      // 而不是「反正登录成功了」——mock 对任何访问码都回 204，光看成功分不出来。
      const raw = req.headers['x-access-code']
      if (typeof raw === 'string') {
        try { seen.accessCodes.push(Buffer.from(raw, 'base64').toString('utf8')) } catch { seen.accessCodes.push('(解码失败)') }
      } else {
        seen.accessCodes.push(null)
      }
      // 真实服务端：成功 204 且下发 os-access-code
      res.writeHead(204, { 'set-cookie': 'os-access-code=ac123; Path=/' })
      res.end()
      return
    }
    if (url.pathname === '/music/api/v1/user/password-login') {
      seen.login += 1
      // 这个路由要先把请求体听完才能回（其余路由不看 body，所以是同步回的）。
      // body 里是 username + sha256(password)：AUTO_LOGIN 靠它证明「重启之后
      // 用的就是表单里存下来的那个口令」，而不是 mock 恰好对谁都放行。
      let raw = ''
      req.on('data', (c) => { raw += String(c) })
      req.on('end', () => {
        seen.loginBodies.push(raw)
        let accountName = FAKE_USER
        if (DETAIL_PLAY_ALL) {
          try { accountName = JSON.parse(raw).username || FAKE_USER } catch { /* use the stable default */ }
        }
        json(res, 200, {
          code: 0,
          msg: '',
          data: {
            userToken: TOKEN,
            user: {
              guid: DETAIL_PLAY_ALL ? accountName : 'g1',
              name: accountName,
              role: 'admin', lastAccessedAt: null, createdAt: 1, updatedAt: 2,
            },
          },
        })
      })
      return
    }
    if (url.pathname === '/music/api/v1/sys/config') {
      seen.sysConfig += 1
      json(res, 200, {
        code: 0,
        msg: '',
        data: {
          nasOAuth: { clientId: 'x' },
          serverGUID: 'sg',
          serverName: SERVER_NAME,
          serverVersion: '1.0.1',
          mediasrvVersion: '0.8.41',
        },
      })
      return
    }
    if (url.pathname === '/music/api/v1/track/list') {
      seen.trackList += 1
      const page = Number(url.searchParams.get('page') ?? '1')
      const size = Number(url.searchParams.get('size') ?? '0')
      // 先记录再决定成败：失败的那一页也是「客户端请求过的页码」，
      // 漏记会让「重试打的是哪一页」无从判断。
      seen.trackPages.push(page)
      seen.trackSizes.push(size)
      // R1(b)：这一次请求先挂住，稍后再失败——让「失败落地」发生在
      // 用户已经切到专辑页、网格渲染出来之后。
      // 只对下一个请求生效，用完即清。
      if (slowFailNextTrackList > 0) {
        const wait = slowFailNextTrackList
        slowFailNextTrackList = 0
        seen.trackSlowRequested += 1
        setTimeout(() => {
          seen.trackSlowFailed += 1
          json(res, 200, { code: 100002, msg: 'mock 曲目延迟失败', data: null })
        }, wait)
        return
      }
      // FAIL_TRACKS：永远失败（开机时 NAS 不可达就是这个形状）。
      // FAIL_TRACKS_ONCE：只失败第一次，用来验证「重试真的能救回来」，
      // 而不只是「重试按钮存在」。
      if (FAIL_TRACKS || (FAIL_TRACKS_ONCE && seen.trackList === 1) || failTrackList) {
        json(res, 200, { code: 100002, msg: 'mock 参数错误', data: null })
        return
      }
      // 第 FAIL_PAGE 页只拒绝第一次：重试若打到同一页就会成功，
      // 打到别处则数量对不上——这正是 R1 的「重试」要证明的东西。
      if (FAIL_PAGE && page === FAIL_PAGE && !seen.trackFailed.includes(page)) {
        seen.trackFailed.push(page)
        json(res, 200, { code: 100002, msg: 'mock 第 2 页瞬断', data: null })
        return
      }
      // SHORT_PAGE 页宁可少返：权限过滤 / 曲目被删就是这个形状
      const returned = SHORT_PAGE && page === SHORT_PAGE ? Math.min(size, SHORT_SIZE) : size
      const start = (page - 1) * size
      const list = []
      for (let n = start + 1; n <= Math.min(start + returned, TOTAL_TRACKS); n++) list.push(fakeTrack(n))
      seen.trackReturned.push(list.length)
      json(res, 200, { code: 0, msg: '', data: { list, total: TOTAL_TRACKS } })
      return
    }
    if (url.pathname === '/music/api/v1/album/list') {
      seen.albumList += 1
      const page = Number(url.searchParams.get('page') ?? '1')
      const size = Number(url.searchParams.get('size') ?? '0')
      seen.albumPages.push(page)
      seen.albumSizes.push(size)
      // R4：专辑失败（视图必须给整屏错误 + 重试）
      if (failAlbumList) {
        json(res, 200, { code: 100002, msg: 'mock 相册炸了', data: null })
        return
      }
      // R2：加载成功但库是空的（视图必须显示「暂无专辑」而不是「加载中…」）
      if (emptyAlbums) {
        json(res, 200, { code: 0, msg: '', data: { list: [], total: 0 } })
        return
      }
      const start = (page - 1) * size
      const list = []
      for (let n = start + 1; n <= Math.min(start + size, TOTAL_ALBUMS); n++) list.push(fakeAlbum(n))
      json(res, 200, { code: 0, msg: '', data: { list, total: TOTAL_ALBUMS } })
      return
    }
    if (url.pathname === '/music/api/v1/artist/list') {
      seen.artistList += 1
      const page = Number(url.searchParams.get('page') ?? '1')
      const size = Number(url.searchParams.get('size') ?? '0')
      seen.artistPages.push(page)
      seen.artistSizes.push(size)
      const start = (page - 1) * size
      const list = []
      for (let n = start + 1; n <= Math.min(start + size, TOTAL_ARTISTS); n++) list.push(fakeArtist(n))
      json(res, 200, { code: 0, msg: '', data: { list, total: TOTAL_ARTISTS } })
      return
    }
    // ---- DETAIL：详情（点开专辑 / 歌手之后下钻到的曲目列表）----
    //
    // 两个端点的**正确参数名故意不一样**。真实服务端上 album/artist 详情的查询
    // 参数名没有文档（docs/api-contract.md 只记了 lyric 的 trackGUID 与 search 的 q），
    // 主进程是逐个候选试出来的（src/main/api/paramProbe.ts）：
    //   · 专辑只认 albumGUID —— 客户端候选表的**第一个**，走「一次就中」的快路径；
    //   · 歌手只认 guid      —— 客户端候选表的**最后一个**，必须连着被拒两次才试中。
    // 参数名写错时回 code 100002 且 HTTP 200，与真实服务端一致：界面上既没有
    // 错误也没有提示，只是「这张专辑一首歌都没有」——这类静默失败正是它难查的原因。
    if (url.pathname === '/music/api/v1/track/album-detail/list') {
      seen.albumDetail += 1
      seen.albumDetailParams.push([...url.searchParams.keys()].join(','))
      const guid = url.searchParams.get('albumGUID')
      if (guid === null) {
        json(res, 200, { code: 100002, msg: 'invalid arguments', data: null })
        return
      }
      const page = Number(url.searchParams.get('page') ?? '1')
      const size = Number(url.searchParams.get('size') ?? '0')
      seen.albumDetailPages.push(page)
      if (DETAIL_PLAY_ALL && page === 2 && failNextAlbumDetailPage) {
        failNextAlbumDetailPage = false
        seen.albumDetailFailed.push(page)
        // 100002 means "parameter name rejected" to the real endpoint probe, so a
        // transient 100002 would deliberately trigger another candidate and could heal
        // itself. Use an HTTP server failure to exercise the playlist retry UI instead.
        const fail = () => json(res, 503, { code: 500, msg: 'mock 专辑第 2 页瞬断', data: null })
        if (slowNextAlbumDetailPage) {
          slowNextAlbumDetailPage = false
          setTimeout(fail, 700)
        } else fail()
        return
      }
      const start = (page - 1) * size
      const list = []
      for (let k = start + 1; k <= Math.min(start + size, ALBUM_DETAIL_TRACKS); k++) list.push(detailTrack('专辑', guid, k))
      json(res, 200, { code: 0, msg: '', data: { list, total: ALBUM_DETAIL_TRACKS } })
      return
    }
    if (url.pathname === '/music/api/v1/track/artist-detail/list') {
      seen.artistDetail += 1
      seen.artistDetailParams.push([...url.searchParams.keys()].join(','))
      const guid = url.searchParams.get('guid')
      if (guid === null) {
        json(res, 200, { code: 100002, msg: 'invalid arguments', data: null })
        return
      }
      const page = Number(url.searchParams.get('page') ?? '1')
      const size = Number(url.searchParams.get('size') ?? '0')
      seen.artistDetailPages.push(page)
      const start = (page - 1) * size
      const list = []
      for (let k = start + 1; k <= Math.min(start + size, ARTIST_DETAIL_TRACKS); k++) list.push(detailTrack('歌手', guid, k))
      const respond = () => json(res, 200, { code: 0, msg: '', data: { list, total: ARTIST_DETAIL_TRACKS } })
      if (DETAIL_PLAY_ALL && page === 2 && slowNextArtistDetailPage) {
        slowNextArtistDetailPage = false
        setTimeout(() => {
          seen.artistDetailSlowCompleted = true
          respond()
        }, 1500)
      } else respond()
      return
    }
    // 歌词：参数名是 trackGUID（不是 guid），与 docs/api-contract.md §3.4 一致
    if (url.pathname === '/music/api/v1/lyric/list') {
      seen.lyricList += 1
      seen.lyricParams.push([...url.searchParams.keys()].join(','))
      if (url.searchParams.get('trackGUID') === null) {
        json(res, 200, { code: 100002, msg: 'invalid arguments', data: null })
        return
      }
      json(res, 200, {
        code: 0,
        msg: '',
        data: {
          list: [{
            guid: 'lyric-1', source: 2, content: LRC_FIXTURE,
            createdAt: 1, updatedAt: 2, isLRC: true, offset: 0,
          }],
          preferred: 'lyric-1',
        },
      })
      return
    }
    // ---- Task B：收藏 / 播放历史 / 搜索 ----
    if (url.pathname === '/music/api/v1/favorite-track/list') {
      seen.favoriteList += 1
      const page = Number(url.searchParams.get('page') ?? '1')
      const size = Number(url.searchParams.get('size') ?? '0')
      // 先记页码再判成败：失败的那一页也是「客户端请求过的页码」。
      seen.favoritePages.push(page)
      if (failFavPage && page === failFavPage && !seen.favoriteFailed.includes(page)) {
        seen.favoriteFailed.push(page)
        json(res, 200, { code: 100002, msg: 'mock 收藏第 2 页瞬断', data: null })
        return
      }
      const start = (page - 1) * size
      const list = []
      for (let n = start + 1; n <= Math.min(start + size, TOTAL_FAVORITES); n++) list.push(favTrack(n))
      json(res, 200, { code: 0, msg: '', data: { list, total: TOTAL_FAVORITES } })
      return
    }
    if (url.pathname === '/music/api/v1/favorite-track/create'
      || url.pathname === '/music/api/v1/favorite-track/delete') {
      seen.favoriteWrites.push({ method: req.method, path: url.pathname })
      json(res, 200, { code: 0, msg: '', data: null })
      return
    }
    if (url.pathname === '/music/api/v1/play-history/list') {
      seen.historyList += 1
      const page = Number(url.searchParams.get('page') ?? '1')
      const size = Number(url.searchParams.get('size') ?? '0')
      seen.historyPages.push(page)
      const send = () => {
        const start = (page - 1) * size
        const list = []
        for (let n = start + 1; n <= Math.min(start + size, TOTAL_HISTORY); n++) list.push(historyTrack(n))
        json(res, 200, { code: 0, msg: '', data: { list, total: TOTAL_HISTORY } })
      }
      // TASK_C：把「加载中」钉住（一次性的，用完即清）。
      // 放在失败判定【之前】：这条通路要的是慢成功，不是慢失败。
      if (url.pathname === delayListPath && delayListMs > 0) {
        const ms = delayListMs
        delayListPath = null
        delayListMs = 0
        seen.delayedList += 1
        setTimeout(send, ms)
        return
      }
      if (failHistoryPage && page === failHistoryPage && !seen.historyFailed.includes(page)) {
        seen.historyFailed.push(page)
        json(res, 200, { code: 100002, msg: 'mock 历史第 2 页瞬断', data: null })
        return
      }
      send()
      return
    }
    if (url.pathname === '/music/api/v1/search/track') {
      seen.searchList += 1
      const q = url.searchParams.get('q')
      // 两个名字都记下来。真实服务端只认 q，写错返回 code 100002（HTTP 200），
      // 界面上表现为「搜了但是什么都没有」——所以这里必须把「谁是对的」变成事实。
      seen.searchQ.push(q)
      seen.searchKeyword.push(url.searchParams.get('keyword'))
      if (!q) {
        seen.searchBadRequest += 1
        json(res, 200, { code: 100002, msg: 'invalid arguments', data: null })
        return
      }
      const page = Number(url.searchParams.get('page') ?? '1')
      const size = Number(url.searchParams.get('size') ?? '0')
      seen.searchPages.push(page)
      const start = (page - 1) * size
      const list = []
      for (let n = start + 1; n <= Math.min(start + size, TOTAL_SEARCH_HITS); n++) list.push(searchTrack(n, q))
      json(res, 200, { code: 0, msg: '', data: { list, total: TOTAL_SEARCH_HITS } })
      return
    }
    // ---- Task 12：音频流（§4.1：支持 Range，206 + Accept-Ranges + Content-Range） ----
    if (url.pathname === '/music/api/v1/track/stream') {
      const guid = url.searchParams.get('guid') ?? ''
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : null
      // 原样记下来：跑完要打印这条序列，证明拖动确实另发了一次带新起点的 Range。
      // cookie 也一起记：Range 请求必须是【带凭据的】，否则证明不了走的是代理。
      seen.streamRequests.push({
        guid, range: rangeHeader,
        cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : null,
      })

      if (REDIRECT && cdnOrigin) {
        // C5：网盘来源的曲目 302 跳 CDN。第二台 mock 在【不同的 host】上，
        // 用来验证 Chromium 的 host 级 cookie 作用域不会把 music-token 带过去。
        res.writeHead(302, { location: `${cdnOrigin}/cdn/audio.flac` })
        res.end()
        return
      }

      if (streamKind(guid) === 'garbage') {
        // 解不出来的字节：<audio> 只会给一个 error 事件，不会静默无声。
        const body = Buffer.alloc(2048)
        for (let i = 0; i < body.length; i++) body[i] = (i * 37) & 0xff
        res.writeHead(200, {
          'content-type': 'audio/wav', 'content-length': String(body.length), 'accept-ranges': 'bytes',
        })
        res.end(body)
        return
      }

      const seconds = streamKind(guid) === 'short' ? SHORT_SECONDS : LONG_SECONDS
      const dataBytes = Math.round(seconds * WAV_DATA_BYTES_PER_SEC)
      const header = wavHeader(dataBytes)
      const total = header.length + dataBytes

      let status = 200
      let start = 0
      let end = total - 1
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
        if (!m) {
          res.writeHead(416, { 'content-range': `bytes */${total}` })
          res.end()
          return
        }
        const s = m[1] === '' ? null : Number(m[1])
        const e = m[2] === '' ? null : Number(m[2])
        if (s === null) { start = Math.max(0, total - (e ?? 0)); end = total - 1 }
        else { start = s; end = e === null ? total - 1 : Math.min(e, total - 1) }
        if (start >= total || start > end) {
          res.writeHead(416, { 'content-range': `bytes */${total}` })
          res.end()
          return
        }
        status = 206
      }

      const outHeaders = {
        'content-type': 'audio/wav',
        'content-length': String(end - start + 1),
        'accept-ranges': 'bytes',
      }
      if (status === 206) outHeaders['content-range'] = `bytes ${start}-${end}/${total}`
      seen.streamServed.push({ guid, status, start, end, total, range: rangeHeader })
      res.writeHead(status, outHeaders)
      if (req.method === 'HEAD') { res.end(); return }

      // 静音 PCM 现场生成：整个「文件」不落内存，想多大就多大。
      // 必须等 drain——不背压的话 300MB 会一瞬间灌进 Node 的写缓冲。
      let closed = false
      res.on('close', () => { closed = true })
      let pos = start
      const step = () => {
        while (pos <= end && !closed) {
          const n = Math.min(64 * 1024, end - pos + 1)
          const ok = res.write(wavSlice(header, pos, n))
          pos += n
          if (!ok) { res.once('drain', step); return }
        }
        if (!closed) res.end()
      }
      step()
      return
    }
    if (url.pathname === '/music/api/v1/static/cover') {
      seen.cover += 1
      if (url.searchParams.get('coverId') !== 'cover-alpha') {
        seen.cover404 += 1
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(FAKE_PNG.length) })
      res.end(FAKE_PNG)
      return
    }
    res.writeHead(404, { 'content-type': 'text/html' })
    res.end('<!doctype html><html><body>SPA fallback</body></html>')
  }

  // SELF_SIGNED 时走 HTTPS + 自签证书，并绑 0.0.0.0：
  // 登录用 127.0.0.1（白名单内），「白名单外拒绝」用 127.0.0.2 连到同一个服务端。
  const server = SELF_SIGNED
    ? createHttpsServer(selfSignedTls(), handler)
    : createServer(handler)

  for (let i = 0; i < 10; i++) {
    await new Promise((r) => server.listen(0, SELF_SIGNED ? '0.0.0.0' : '127.0.0.1', r))
    const port = server.address().port
    if (!blockedPorts.has(port)) return { server, port }
    await new Promise((r) => server.close(() => r()))
  }
  throw new Error('连续 10 次都分到 fetch 禁用端口')
}

/**
 * REDIRECT 模式里的第二台 mock（第三方 CDN）。绑 0.0.0.0，用 127.0.0.2 访问——
 * 与主 mock 的 127.0.0.1 是【不同的 host】，Chromium 的 host 级 cookie 作用域
 * 不会把 music-token 带过去，这才测得出「跨源剥离」这个安全属性。
 */
async function startMockCdn() {
  const server = createServer((req, res) => {
    seen.cdnRequests += 1
    seen.cdnCookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : null
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname === '/cdn/audio.flac') {
      const body = Buffer.from('CDN-AUDIO')
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(body.length) })
      res.end(body)
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => server.listen(0, '0.0.0.0', r))
    const port = server.address().port
    if (!blockedPorts.has(port)) return { server, port }
    await new Promise((r) => server.close(() => r()))
  }
  throw new Error('CDN 连续 10 次都分到 fetch 禁用端口')
}

// ---------- CDP ----------

function cdp(wsUrl, method, params = {}, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => { ws.close(); reject(new Error(`CDP ${method} 超时`)) }, timeoutMs)
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method, params }))
    })
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id !== 1) return
      clearTimeout(timer); ws.close()
      if (msg.error) return reject(new Error(`${method}: ${msg.error.message}`))
      resolve(msg.result)
    })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')) })
  })
}

async function evaluate(wsUrl, expression, { awaitPromise = false, timeoutMs = 20_000 } = {}) {
  const r = await cdp(wsUrl, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, timeoutMs)
  if (r?.exceptionDetails) {
    // 渲染进程里抛出的异常，CDP 只把 `text` 给成 "Uncaught"，真正的信息
    // （异常描述与调用栈）在 exception / stackTrace 里。不带上它们，
    // 一次失败就只剩「验证失败: Uncaught」这种没法查的消息。
    const d = r.exceptionDetails
    const frames = (d.stackTrace?.callFrames ?? [])
      .slice(0, 5)
      .map((f) => `\n      at ${f.functionName || '(匿名)'} ${f.url.replace(/^file:\/\/.*\/out\//, 'out/')}:${f.lineNumber + 1}:${f.columnNumber + 1}`)
      .join('')
    throw new Error(`${d.exception?.description ?? d.text}${frames}`)
  }
  return r?.result?.value
}

/**
 * 把渲染进程的 window.Audio 包一层，把造出来的元素收进 window.__audioEls。
 *
 * 为什么需要：引擎的 <audio> 是 `new Audio()` 造出来的，**不在 DOM 里**，
 * 所以 `document.querySelector('audio')` 永远返回 null。音量、currentTime、
 * 「元素到底停了没」这些都没有别的观察点。
 *
 * 必须在**播放开始之前**装——patch 之后才 new 出来的元素才会被收进去。
 * DETAIL 模式第一次写播放页拖动断言时就栽在这里：它在起播之后才去读元素，
 * 读到的是 null，于是「引擎真的跳了吗」这条断言没有依据可判。
 *
 * 顺带记下 HTMLMediaElement.prototype.load 的调用（引擎每次换源必经此处）：
 * mock 那一侧看不到重复请求时（同一地址、响应可缓存），这是唯一能证明
 * 「又走了一遍 取地址 → load → play」的地方（R1 里错误态的 ▶ 重试靠它）。
 *
 * 幂等：重复调用不会叠第二层包装。
 */
async function patchAudioEls(wsUrl) {
  return evaluate(wsUrl, `(() => {
    if (window.__audioEls) return true
    window.__audioEls = []
    window.__loadCalls = []
    const Orig = window.Audio
    function Wrapped(...args) {
      const el = new Orig(...args)
      window.__audioEls.push(el)
      return el
    }
    Wrapped.prototype = Orig.prototype
    window.Audio = Wrapped
    const origLoad = HTMLMediaElement.prototype.load
    HTMLMediaElement.prototype.load = function (...args) {
      window.__loadCalls.push(this.getAttribute('src'))
      return origLoad.apply(this, args)
    }
    return true
  })()`)
}

/** 等到渲染进程里的条件成立 */
function waitFor(wsUrl, expr, ms = 15_000) {
  return evaluate(wsUrl, `(async () => {
    const d = Date.now() + ${ms}
    while (Date.now() < d) {
      if (${expr}) return true
      await new Promise(r => setTimeout(r, 100))
    }
    return false
  })()`, { awaitPromise: true, timeoutMs: ms + 5000 })
}

/**
 * 等在 mock 那一侧观察到某件事（比如「慢失败的响应已经发出去」）。
 * 断言必须等它成立：R1(b) 的全部意义就是「失败落地之后网格还在」，
 * 落地前断言等于什么都没证明。
 */
async function waitForMock(pred, ms = 10_000) {
  const d = Date.now() + ms
  while (Date.now() < d) {
    if (pred()) return true
    await sleep(50)
  }
  return false
}

/** 侧边栏三项的当前态：视觉的 active 类与无障碍的 aria-current 必须同步 */
const SIDEBAR_ITEMS = `[...document.querySelectorAll('.sidebar-item')].map(e => ({
  label: e.textContent.trim(),
  active: e.classList.contains('sidebar-item--active'),
  ariaCurrent: e.getAttribute('aria-current'),
}))`

/**
 * 专辑 / 艺术家页（同一个卡片网格结构）的纯数据快照。
 * `firstCardMarker` 用来证明网格是**同一个 DOM 节点**（React 没有把它换掉），
 * 比「卡片数还是 12」更硬。
 */
const CARD_VIEW_SNAPSHOT = `(() => {
  const text = (el) => el ? el.textContent.trim() : null
  const err = document.querySelector('.view-error')
  const retry = document.querySelector('.retry')
  const first = document.querySelector('.album-card')
  return {
    heading: text(document.querySelector('.view-header h2')),
    count: text(document.querySelector('.view-count')),
    cardCount: document.querySelectorAll('.album-card').length,
    firstCardName: text(document.querySelector('.album-card .album-name')),
    errorBox: text(err),
    /* 只有文案、不含「重试」按钮：errorBox 是 textContent，会把按钮文字一起带上 */
    errorText: text(document.querySelector('.view-error .view-error-text')),
    errorRole: err ? err.getAttribute('role') : null,
    banner: text(document.querySelector('.view-error-banner')),
    retryPresent: !!retry,
    retryText: text(retry),
    retryDisabled: retry ? retry.disabled : null,
    loading: text(document.querySelector('.view-loading')),
    empty: text(document.querySelector('.view-empty')),
    trackRows: document.querySelectorAll('.track-row:not(.track-row--head)').length,
    firstCardMarker: first ? (first.dataset.probe ?? null) : null,
    scrolled: (() => { const a = document.querySelector('.content-area'); return a ? Math.round(a.scrollTop) : null })(),
    sidebarItems: ${SIDEBAR_ITEMS},
    storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
  }
})()`

/** 曲目表的错误态快照：用来证明「专辑的错误没有跑到曲目表上」（R3） */
const TRACKS_ERROR_SNAPSHOT = `(() => {
  const text = (el) => el ? el.textContent.trim() : null
  return {
    heading: text(document.querySelector('.view-header h2')),
    errorBox: text(document.querySelector('.view-error')),
    errorText: text(document.querySelector('.view-error .view-error-text')),
    banner: text(document.querySelector('.view-error-banner')),
    retryPresent: !!document.querySelector('.retry'),
    rowCount: document.querySelectorAll('.track-row:not(.track-row--head)').length,
    sidebarItems: ${SIDEBAR_ITEMS},
    storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
  }
})()`

/** 把曲目表读成一个纯数据快照 */
const SNAPSHOT = `(() => {
  const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
  const text = (el) => el ? el.textContent.trim() : null
  const head = document.querySelector('.track-row--head')
  return {
    heading: text(document.querySelector('.view-header h2')),
    count: text(document.querySelector('.view-count')),
    headCols: head ? [...head.children].map(e => e.textContent.trim()) : null,
    rowCount: rows.length,
    first: rows.length ? {
      index: text(rows[0].querySelector('.col-index')),
      title: text(rows[0].querySelector('.track-title-text')),
      artist: text(rows[0].querySelector('.col-artist')),
      album: text(rows[0].querySelector('.col-album')),
      duration: text(rows[0].querySelector('.col-duration')),
      // 官方那张表还有三列：大小 / 格式 / 收藏（收藏是只读的状态显示）
      size: text(rows[0].querySelector('.col-size')),
      format: text(rows[0].querySelector('.col-format')),
      favOn: rows[0].querySelector('.col-fav')?.classList.contains('col-fav--on') ?? null,
    } : null,
    second: rows.length > 1 ? {
      index: text(rows[1].querySelector('.col-index')),
      title: text(rows[1].querySelector('.track-title-text')),
      artist: text(rows[1].querySelector('.col-artist')),
      duration: text(rows[1].querySelector('.col-duration')),
      favOn: rows[1].querySelector('.col-fav')?.classList.contains('col-fav--on') ?? null,
    } : null,
    lastTitle: rows.length ? text(rows[rows.length - 1].querySelector('.track-title-text')) : null,
    coverImgs: document.querySelectorAll('img.cover').length,
    coverPlaceholders: document.querySelectorAll('.cover-placeholder').length,
    // 封面真的加载成功了几张
    coverLoaded: [...document.querySelectorAll('img.cover')].filter(i => i.complete && i.naturalWidth > 0).length,
    coverSrcSample: document.querySelector('img.cover')?.getAttribute('src') ?? null,
    thumbBox: (() => {
      const c = document.querySelector('img.cover') || document.querySelector('.cover-placeholder')
      if (!c) return null
      const r = c.getBoundingClientRect()
      return { w: Math.round(r.width), h: Math.round(r.height), radius: getComputedStyle(c).borderRadius, fit: getComputedStyle(c).objectFit }
    })(),
    errorBox: text(document.querySelector('.view-error')),
    loading: text(document.querySelector('.view-loading')),
    loadMorePresent: !!document.querySelector('.load-more'),
    loadMoreText: text(document.querySelector('.load-more')),
    // Task B：翻页控件已从按钮换成哨兵
    sentinelPresent: !!document.querySelector('.list-sentinel'),
    localStorage: Object.keys(localStorage).length,
    sessionStorage: Object.keys(sessionStorage).length,
  }
})()`

/** 点侧边栏的某一项（按可见文案找）。 */
function clickNav(ws, label) {
  return evaluate(ws, `[...document.querySelectorAll('.sidebar-item')].find(e => e.textContent.trim() === ${JSON.stringify(label)}).click(); true`)
}

/**
 * 把内容区滚到底 —— Task B 之后这就是唯一的分页入口。
 *
 * 翻页由底部的 .list-sentinel 进入视口（提前 200px）触发，
 * **没有任何可点的控件**。所以旧的 `document.querySelector('.load-more').click()`
 * 一律换成这一句；只改这一句就能证明「按钮没了，翻页照样发生」。
 */
function scrollToBottom(ws) {
  return evaluate(ws, `(() => {
    const a = document.querySelector('.content-area')
    a.scrollTop = a.scrollHeight
    return Math.round(a.scrollTop)
  })()`)
}

/** 侧边栏搜索框里填词（用 React 的原生 setter 触发 onChange），并聚焦。 */
function fillSearch(ws, query) {
  return evaluate(ws, `(() => {
    const el = document.querySelector('.search-input')
    if (!el) return '搜索框不存在'
    const proto = HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(query)})
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.focus()
    return el.value
  })()`)
}

/**
 * 往搜索框里敲**一个**字符（累加到 value 上），模拟逐键输入。
 *
 * 和 fillSearch 一样用 React 的原生 setter 触发 onChange，区别是它每次只推进一个
 * 字符、由调用方在两次之间控制间隔——B3 要证明的正是「逐键不查、停手才查」，
 * 所以时间间隔必须由测试这边掌握，不能一次把整串塞进去。
 */
function typeChar(ws, value) {
  return evaluate(ws, `(() => {
    const el = document.querySelector('.search-input')
    if (!el) return '搜索框不存在'
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.focus()
    return el.value
  })()`)
}

/**
 * 在聚焦的输入框上按一次**真的**回车。
 *
 * 不能用 `el.dispatchEvent(new KeyboardEvent('keydown', ...))`：
 * 合成事件跑不了浏览器的默认动作，而「回车提交表单」正是默认动作，
 * 于是那样的测试只会证明「我们监听器挂上了」，证明不了用户按得动。
 * 走 CDP 的 Input.dispatchKeyEvent 是可信事件，会真的走进浏览器输入管线。
 */
async function pressEnter(ws) {
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
  await cdp(ws, 'Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', unmodifiedText: '\r', ...key })
  await cdp(ws, 'Input.dispatchKeyEvent', { type: 'keyUp', ...key })
}

/**
 * 曲目表的纯数据快照（Task B 的四个列表共用）。
 *
 * `sentinelPresent` + `loadMoreControls` 是这一版的重点：翻页控件从
 * 「一个可以点的按钮」变成了「一个进入视口就触发的高度为 0 的哨兵」，
 * 断言必须同时钉住「哨兵在」和「DOM 里再没有任何叫加载更多的按钮」。
 */
const TRACK_LIST_SNAPSHOT = `(() => {
  const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
  const titles = rows.map(r => r.querySelector('.track-title-text').textContent.trim())
  const text = (el) => el ? el.textContent.trim() : null
  return {
    heading: text(document.querySelector('.view-header h2')),
    count: text(document.querySelector('.view-count')),
    rowCount: rows.length,
    firstTitle: titles[0] ?? null,
    lastTitle: titles[titles.length - 1] ?? null,
    uniqueTitles: new Set(titles).size,
    empty: text(document.querySelector('.view-empty')),
    banner: text(document.querySelector('.view-error-banner')),
    // B2：翻页失败时用户停在底部，提示条必须吸顶、且此刻就在视口里。
    bannerPosition: (() => {
      const b = document.querySelector('.view-error-banner')
      return b ? getComputedStyle(b).position : null
    })(),
    bannerInViewport: (() => {
      const b = document.querySelector('.view-error-banner')
      if (!b) return null
      const r = b.getBoundingClientRect()
      return r.top >= 0 && r.bottom <= window.innerHeight
    })(),
    fullScreenError: text(document.querySelector('.view-error')),
    retryPresent: !!document.querySelector('.retry'),
    retryText: text(document.querySelector('.retry')),
    retryDisabled: document.querySelector('.retry') ? document.querySelector('.retry').disabled : null,
    loading: text(document.querySelector('.view-loading')),
    sentinelPresent: !!document.querySelector('.list-sentinel'),
    loadMoreControls: [...document.querySelectorAll('button')].filter(b => b.textContent.includes('加载更多')).length
      + document.querySelectorAll('.load-more').length,
    scrollTop: Math.round(document.querySelector('.content-area').scrollTop),
    scrollHeight: document.querySelector('.content-area').scrollHeight,
    clientHeight: document.querySelector('.content-area').clientHeight,
  }
})()`

/**
 * 填登录表单并提交（用 React 的原生 setter 触发 onChange）。
 *
 * `origin` 可换：Task C 要用一个**真的连不上**的源（没人监听的端口 / 不支持的协议）
 * 把原始网络错误码逼出来，那是登录页上唯一造得出这种失败的入口。
 */
async function fillAndSubmitLogin(ws, origin = mockOrigin) {
  const fill = await evaluate(ws, `(() => {
    const set = (el, v) => {
      const proto = el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const inputs = [...document.querySelectorAll('.login-card input')]
    if (inputs.length < 4) return 'input 数量不对: ' + inputs.length
    set(inputs[0], ${JSON.stringify(origin)})
    set(inputs[1], ${JSON.stringify(FAKE_CODE)})
    set(inputs[2], ${JSON.stringify(FAKE_USER)})
    set(inputs[3], ${JSON.stringify(FAKE_PASS)})
    return 'filled'
  })()`)
  await evaluate(ws, `document.querySelector('.login-card button[type=submit]').click(); true`)
  return fill
}

async function findPage() {
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`)
      // Electron announces its initial about:blank target before loadFile completes.
      // Attaching during that navigation destroys the Runtime.evaluate context.
      const page = (await res.json()).find((t) => t.type === 'page'
        && t.webSocketDebuggerUrl && typeof t.url === 'string' && t.url.startsWith('file://'))
      if (page) {
        // The file URL can become visible before Chromium finishes its first navigation.
        // Wait for a stable document before handing its debugger target to the flow.
        try {
          if (await evaluate(page.webSocketDebuggerUrl, 'document.readyState === "complete"', { timeoutMs: 3000 })) return page
        } catch { /* 仍在首次导航中，下一轮重新读取目标 */ }
      }
    } catch { /* 还没起来 */ }
  }
  return null
}

/**
 * 把被测应用杀掉再用**同一个 profile** 拉起来，返回新页面的 ws 地址。
 *
 * 只有 AUTO_LOGIN 用得上：那条断言的全部意义就是「关掉再打开」。
 * 两处细节不能省：
 *   ① 等 CDP 端口彻底安静。上一个进程的调试目标会残留一小会儿，直接 findPage
 *      会拿到**已经死掉**那个页面，后面每次 evaluate 都只会超时。
 *   ② 重新挂 stdout 收集（媒体键那类自报信息只从 stdout 出来）。
 */
async function respawnApp(mws) {
  const dying = app
  app = null
  if (dying && dying.exitCode === null) {
    // 必须**优雅退出**，而且必须走 app.quit()——也就是托盘菜单「退出」/
    // 应用菜单「文件 ▸ 退出」最终走的那一句。
    //
    // 不能用 kill()。硬杀会让 Chromium 来不及把 profile 里的 `Local State` 落盘，
    // 而 safeStorage（Windows 走 DPAPI 包装的 OSCrypt 密钥）的密钥就存在那个文件里 ——
    // 于是刚写下的 credentials.bin 从此再也解不开。这不是猜的，是独立探针复现过的：
    //   优雅退出 → decryptString 正常；同一个 profile 硬杀 → 同一个 146 字节的文件
    //   decryptString 直接报 "Error while decrypting the ciphertext"。
    // 也不能用 window.close()：那已经是「收进托盘继续放」（后台播放），窗口藏起来、
    // 进程照旧活着——正是这个功能要的行为，于是它不再是退出路径。
    await evalMain(mws, `require('electron').app.quit(); true`).catch(() => { /* 已经在退 */ })
    const exited = await Promise.race([
      new Promise((r) => dying.once('exit', () => r(true))),
      sleep(10_000).then(() => false),
    ])
    // 兜底：万一它没退（例如某个 before-quit 处理器拦下了），至少别把端口占着
    if (!exited) { try { dying.kill() } catch { /* 已经没了 */ } }
  }
  for (let i = 0; i < 40; i++) {
    await sleep(250)
    try { await fetch(`http://127.0.0.1:${CDP_PORT}/json`) } catch { break }
  }
  app = spawn(ELECTRON, appArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  app.stdout.on('data', (d) => { appStdout += String(d) })
  const page = await findPage()
  if (!page) throw new Error('重启后没找到页面目标')
  return page.webSocketDebuggerUrl
}

// ---------- 主进程 inspector（SYSTEM 模式） ----------

/** 主进程的调试目标。它跟渲染进程的页面目标在**不同的端口**上。 */
async function findMainTarget() {
  for (let i = 0; i < 60; i++) {
    await sleep(200)
    try {
      const list = await (await fetch(`http://127.0.0.1:${INSPECT_PORT}/json`)).json()
      if (list.length) return list[0]
    } catch { /* 还没起来 */ }
  }
  return null
}

/**
 * 在主进程里求值。
 *
 * `includeCommandLineAPI` 不能省：主进程的 V8 上下文里 `require` 是靠它注入的，
 * 少了这个参数就只有 `ReferenceError: require is not defined`——
 * 而报错信息完全不会提示你「参数忘了」，很容易以为是「主进程没法求值」。
 */
async function evalMain(mws, expression, timeoutMs = 20_000) {
  const r = await cdp(mws, 'Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, includeCommandLineAPI: true,
  }, timeoutMs)
  if (r?.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
  }
  return r?.result?.value
}

/** 等主进程里的条件成立（主进程侧的 waitFor） */
async function waitForMain(mws, expression, ms = 10_000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      if (await evalMain(mws, expression)) return true
    } catch { /* 连接抖动 / 进程正在退出 */ }
    await sleep(150)
  }
  return false
}

/**
 * 装进主进程的探针。
 *
 * 托盘实例无法枚举，「读模块自报的状态」又等于让被测者自己作证。这里改从
 * **真对象**上取证：托盘模块之后的每一次 setToolTip / setContextMenu / destroy
 * 都会经过这几个原型方法，记下来就是不可抵赖的事实。globalShortcut.unregister
 * 同理（退出时到底注销了什么）。will-quit 时把记录落盘——此刻进程还没死，
 * 而 before-quit 已经跑完了。
 */
const PROBE_INSTALL = `(() => {
  const { Tray, globalShortcut, app } = require('electron')
  const fs = require('fs')
  const p = globalThis.__fnmusicProbe = {
    tooltips: [], menus: [], trayDestroyed: 0, unregistered: [], quit: null,
    /* 收进托盘时的气泡。它只影响「用户还能不能找到这个应用」，关掉也不影响播放，
       所以是记录而不是断言系统真的弹了。 */
    balloons: [],
    /* R2：主进程的未捕获异常。渲染进程的畸形载荷若能把它顶出来，
       会在 EventEmitter 的监听器里抛——没有 try/catch 也没有 Result 兜底。 */
    errors: [],
  }
  process.on('uncaughtException', (err) => {
    p.errors.push(String((err && err.message) || err))
  })
  const origTip = Tray.prototype.setToolTip
  Tray.prototype.setToolTip = function (text) {
    p.tooltips.push(text)
    /* 托盘实例在 Electron 里无法枚举（没有 Tray.getAllTrays 这类 API），
       但每个原型方法里的 this 就是它。留一个引用出来，验证「单击托盘图标」
       这条真实入口时才有东西可点——否则只能点菜单项，单击那条路没人走。 */
    globalThis.__fnmusicTray = this
    return origTip.call(this, text)
  }
  const origMenu = Tray.prototype.setContextMenu
  Tray.prototype.setContextMenu = function (menu) {
    p.menus.push(menu.items.map((i) => i.label || i.type))
    globalThis.__fnmusicTrayMenu = menu
    return origMenu.call(this, menu)
  }
  const origDestroy = Tray.prototype.destroy
  Tray.prototype.destroy = function () {
    p.trayDestroyed += 1
    return origDestroy.call(this)
  }
  if (typeof Tray.prototype.displayBalloon === 'function') {
    const origBalloon = Tray.prototype.displayBalloon
    Tray.prototype.displayBalloon = function (options) {
      p.balloons.push(options)
      return origBalloon.call(this, options)
    }
  }
  const origUnregister = globalShortcut.unregister
  globalShortcut.unregister = function (acc) {
    p.unregistered.push(acc)
    return origUnregister.call(globalShortcut, acc)
  }
  app.on('will-quit', () => {
    p.quit = { isRegistered: {} }
    for (const acc of ${JSON.stringify(MEDIA_KEY_ACCELERATORS)}) {
      // 平台不认识的写法（本机实测 'MediaPlay' 就是）在这里会抛，按「没注册上」记
      try { p.quit.isRegistered[acc] = globalShortcut.isRegistered(acc) } catch { p.quit.isRegistered[acc] = false }
    }
    fs.writeFileSync(${JSON.stringify(SYSTEM_PROBE_FILE)}, JSON.stringify(p, null, 2))
  })
  return 'installed'
})()`

/** 等被测应用进程退出 */
async function waitForExit(ms = 15_000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (app.exitCode !== null) return true
    await sleep(200)
  }
  return false
}

/** 读回主进程在 will-quit 时落盘的探针记录 */
function readProbeDump() {
  try {
    return JSON.parse(readFileSync(SYSTEM_PROBE_FILE, 'utf8'))
  } catch (err) {
    return { 读不到探针记录: err.message }
  }
}

// ---------- 主流程 ----------

// REDIRECT 模式：先起第二台 mock（CDN，不同 host），主 mock 的流路由 302 到它。
const cdn = REDIRECT ? await startMockCdn() : null
const cdnOrigin = cdn ? `http://127.0.0.2:${cdn.port}` : null
if (cdnOrigin) console.log(`mock CDN: ${cdnOrigin}（不同 host，验证跨源剥离）`)

const { server, port } = await startMockNas(cdnOrigin)
/** mock 服务端自己的 origin。封面断言必须拿它做反例：mock 也在 127.0.0.1 上。 */
const mockOrigin = `${SELF_SIGNED ? 'https' : 'http'}://127.0.0.1:${port}`
console.log(`mock NAS: ${mockOrigin}`)

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

/**
 * 先起一个只做一件事的辅助进程：把「播放/暂停」媒体键占住。
 * 于是被测应用启动时**必定**有加速器拿不到——「某些媒体键不可用不影响启动」
 * 这句话才有现场。它必须在被测应用之前起来，所以在这里 await 等它到位。
 */
let keyHolder = null
async function startMediaKeyHolder() {
  mkdirSync(PROBE_DIR, { recursive: true })
  try { rmSync(HOLDER_RESULT) } catch { /* 本来就没有 */ }
  writeFileSync(HOLDER_SCRIPT, `// 由 scripts/verify-login-e2e.mjs 现场生成：占住媒体键的辅助进程
const { app, globalShortcut } = require('electron')
const fs = require('fs')
app.whenReady().then(() => {
  const got = {}
  for (const acc of ['MediaPlayPause', 'MediaPlay']) {
    try { got[acc] = globalShortcut.register(acc, () => {}) } catch { got[acc] = false }
  }
  fs.writeFileSync(${JSON.stringify(HOLDER_RESULT)}, JSON.stringify(got))
})
`)
  keyHolder = spawn(ELECTRON, [HOLDER_SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  for (let i = 0; i < 80; i++) {
    await sleep(250)
    if (existsSync(HOLDER_RESULT)) {
      try { return JSON.parse(readFileSync(HOLDER_RESULT, 'utf8')) } catch { /* 还没写完 */ }
    }
  }
  return null
}

function killKeyHolder() {
  try { keyHolder?.kill() } catch { /* 已经退了 */ }
  keyHolder = null
}

const holderResult = SYSTEM ? await startMediaKeyHolder() : null
if (SYSTEM) console.log(`媒体键占用进程: ${JSON.stringify(holderResult)}（${HOLDER_SCRIPT}）`)

const appArgs = ['.', `--remote-debugging-port=${CDP_PORT}`]
// 托盘与媒体键在主进程里，渲染进程的 CDP 照不到——SYSTEM 模式额外开主进程 inspector
// TRAY 要问主进程「窗口藏了没」；AUTO_LOGIN 要一条真正的退出路径
// （关窗已经变成「收进托盘」，不再是退出）。
if (SYSTEM || SELF_SIGNED || TASK_C || TRAY || AUTO_LOGIN) appArgs.push(`--inspect=${INSPECT_PORT}`)
// **必须**给被测应用一个隔离的 profile。
//
// 不给 --user-data-dir 时，app.getPath('userData') 就是真实的 %APPDATA%/fnmusic，
// 于是每跑一次 e2e 都会：① 把用户已保存的 origin/username 覆盖成 mock 的
// （登录成功即持久化，见 src/main/app.ts）；② 被登出流程清掉。
// 这条真的踩过：13 个模式跑完之后，真实 profile 里的服务器地址与访问码没了。
// 探针输出目录本来就整个是 gitignore 的，放这里正好一起清。
const requestedUserData = process.env.FNMUSIC_E2E_USER_DATA
const E2E_USER_DATA = requestedUserData ? resolve(requestedUserData) : join(PROBE_DIR, 'e2e-user-data')
// 每次运行都从**空 profile** 开始。
//
// 「记住登录」之后 credentials.bin 会跨运行留在这个目录里，于是下一次运行
// 连表单都不用填就进了主界面 —— 而各个模式的第一句断言恰恰是「登录卡片已渲染」。
// 那条耦合不是被测代码的问题，是夹具不干净：一次运行的状态不该影响下一次。
// （AUTO_LOGIN 模式要的「重启后还记得」发生在**同一次运行内部**，不受影响。）
if (requestedUserData) {
  const probeRoot = resolve(PROBE_DIR)
  const profileName = basename(E2E_USER_DATA)
  if (dirname(E2E_USER_DATA).toLowerCase() !== probeRoot.toLowerCase()
    || !profileName.startsWith('e2e-ephemeral-')
    || existsSync(E2E_USER_DATA)) {
    throw new Error('FNMUSIC_E2E_USER_DATA must name a new e2e-ephemeral-* profile directly under probe-output')
  }
} else {
  rmSync(E2E_USER_DATA, { recursive: true, force: true })
}
if (DETAIL_PLAY_ALL) {
  if (!requestedUserData) {
    throw new Error('DETAIL_PLAY_ALL requires a new FNMUSIC_E2E_USER_DATA path under probe-output')
  }
  // 让真实 Electron 凭据存储的临时文件 rename 命中一个目录：旧记录读取失败按空记录处理，
  // 新记录保存失败后必须把固定 warning 展示在已登录与登出后的表单中。只在已通过
  // e2e-ephemeral 路径校验的 profile 内创建，不触碰用户 profile。
  mkdirSync(E2E_USER_DATA, { recursive: true })
  mkdirSync(join(E2E_USER_DATA, 'credentials.bin'))
}
appArgs.push(`--user-data-dir=${E2E_USER_DATA}`)
let app = spawn(ELECTRON, appArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] })

/** 主进程的 stdout：应用会在这里报告媒体键的注册结果 */
let appStdout = ''
app.stdout.on('data', (d) => { appStdout += String(d) })

const failures = []
function assert(label, cond, detail) {
  console.log(`  ${cond ? '✅' : '❌'} ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
  if (!cond) failures.push(label)
}

/** 探针模式（FAIL_TRACKS / FAIL_PAGE / SHORT_PAGE / MISSING_COVER）跑完自行收尾 */
async function finishMode(verdict) {
  const modeOk = failures.length === 0
  console.log(`\n结论: ${modeOk ? `✅ ${verdict}` : `❌ 有 ${failures.length} 条断言未通过: ${failures.join('; ')}`}`)
  console.log(`\nmock NAS 收到的请求: ${JSON.stringify({
    track_list: seen.trackList, static_cover: seen.cover, cover_404: seen.cover404,
    album_list: seen.albumList, artist_list: seen.artistList,
  })}`)
  console.log(`track/list 的 page 参数: ${JSON.stringify(seen.trackPages)}`)
  if (seen.favoriteList) console.log(`favorite-track/list 的 page 参数: ${JSON.stringify(seen.favoritePages)}（被拒过的页: ${JSON.stringify(seen.favoriteFailed)}）`)
  if (seen.historyList) console.log(`play-history/list 的 page 参数: ${JSON.stringify(seen.historyPages)}（被拒过的页: ${JSON.stringify(seen.historyFailed)}）`)
  if (seen.searchList) {
    console.log(`search/track 的 page 参数: ${JSON.stringify(seen.searchPages)}`)
    console.log(`search/track 的 q 参数: ${JSON.stringify(seen.searchQ)}；keyword 参数: ${JSON.stringify(seen.searchKeyword)}（应全为 null）`)
  }
  if (seen.albumList) console.log(`album/list 的 page 参数: ${JSON.stringify(seen.albumPages)} size: ${JSON.stringify(seen.albumSizes)}`)
  if (seen.artistList) console.log(`artist/list 的 page 参数: ${JSON.stringify(seen.artistPages)} size: ${JSON.stringify(seen.artistSizes)}`)
  if (seen.albumDetail || seen.artistDetail || seen.lyricList) {
    console.log(`详情端点收到的参数名序列（专辑）: ${JSON.stringify(seen.albumDetailParams)}`)
    console.log(`详情端点收到的参数名序列（歌手）: ${JSON.stringify(seen.artistDetailParams)}`)
    console.log(`lyric/list 调用 ${seen.lyricList} 次，收到的参数名: ${JSON.stringify(seen.lyricParams)}`)
  }
  if (seen.streamRequests.length) {
    console.log('\nmock 收到的 /track/stream 请求序列（guid + 原样的 Range 头）:')
    seen.streamRequests.forEach((r, i) => {
      console.log(`  #${i + 1} guid=${r.guid} range=${r.range ?? '（无）'}`)
      console.log(`      cookie=${r.cookie ?? '（无）'}`)
    })
    console.log('mock 实际回出去的区间:')
    seen.streamServed.forEach((s, i) => {
      console.log(`  #${i + 1} ${s.status} ${s.guid} bytes ${s.start}-${s.end}/${s.total}`)
    })
  }
  try { app?.kill() } catch { /* 已退出 */ }
  killKeyHolder()
  await new Promise((r) => server.close(r))
  if (cdn) await new Promise((r) => cdn.server.close(r))
  process.exit(modeOk ? 0 : 1)
}

let ok = false
try {
  const page = await findPage()
  if (!page) throw new Error('未找到页面目标')
  console.log(`Electron 页面目标: ${page.url}`)
  const ws = page.webSocketDebuggerUrl

  // 等 React 挂载
  const mounted = await waitFor(ws, `document.querySelector('.login-card')`, 8000)
  assert('登录卡片已渲染', mounted === true)

  const before = await evaluate(ws, `document.body.innerText.trim()`)
  console.log(`\n登录前界面:\n${before.split('\n').map((l) => '  ' + l).join('\n')}`)

  // ---- Task C：原始网络错误码 → 中文（必须在登录成功【之前】跑） ----
  //
  // 登录页是唯一能造出网络失败又不拆会话的地方：把源填成一个没人监听的端口
  // （或一个不支持的协议），提交，读 `.login-error`。
  // 这里**不打桩**：走的是真 net.fetch，拿到的就是用户会拿到的那个字符串。
  if (TASK_C) {
    const CASES = [
      {
        origin: 'http://127.0.0.1:49997',
        code: 'net::ERR_CONNECTION_REFUSED',
        zh: '连不上服务器，请检查地址与网络',
        why: '端口没人监听 —— 开机时 NAS 没开就是这个形状',
      },
      {
        origin: 'ftp://127.0.0.1:49997',
        code: 'net::ERR_UNKNOWN_URL_SCHEME',
        zh: '服务器地址格式不对，需要以 http:// 或 https:// 开头',
        why: '源不是 http(s) —— 用户手填地址时最常犯的错',
      },
    ]

    for (const [i, c] of CASES.entries()) {
      await fillAndSubmitLogin(ws, c.origin)
      const shown = await waitFor(ws, `document.querySelector('.login-error') !== null`, 12_000)
      const errText = await evaluate(ws, `document.querySelector('.login-error')?.textContent.trim() ?? null`)
      const stillOnLogin = await evaluate(ws, `document.querySelector('.login-card') !== null`)
      console.log(`\n[C] 错误映射现场 #${i + 1}（${c.why}）:`)
      console.log(`  源        = ${c.origin}`)
      console.log(`  错误框文案 = ${JSON.stringify(errText)}`)

      assert(`C：${c.code} 的错误框以中文句子呈现`, shown === true && typeof errText === 'string' && errText.startsWith(c.zh),
        errText)
      assert(`C：${c.code} 的原始码原样附在后面（可归因，不是把码扔掉换成一句中文）`,
        typeof errText === 'string' && errText.includes(c.code), errText)
      assert('C：失败后仍停在登录页（没有半登录态）', stillOnLogin === true)

      if (i === 0) {
        mkdirSync('probe-output', { recursive: true })
        const shotErr = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
        writeFileSync('probe-output/taskC-login-error.png', Buffer.from(shotErr.data, 'base64'))
        console.log('截图: probe-output/taskC-login-error.png（登录表单里的中文错误提示）')
      }
    }
  }

  // 填表并提交
  const fill = await fillAndSubmitLogin(ws)
  console.log(`\n填表: ${fill}`)

  // 等主界面出现
  const transitioned = await waitFor(ws, `!document.querySelector('.login-card')`, 12000)
  assert('登录后离开登录页', transitioned === true)

  if (QUEUE_OVERLAY) {
    await cdp(ws, 'Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 1200, deviceScaleFactor: 1, mobile: false,
    })
    const firstPage = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`队列遮罩检查前置：首屏曲目加载 ${PAGE_SIZE} 行`, firstPage === true)

    const clickAt = async (x, y, clickCount = 1) => {
      await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount })
      await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount })
    }
    const doubleClickAt = async (x, y) => {
      await clickAt(x, y, 1)
      await sleep(90)
      await clickAt(x, y, 2)
    }
    const rectOf = async (expression) => evaluate(ws, `(() => {
      const el = ${expression}
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    const hit = async ({ x, y }) => evaluate(ws,
      '(() => { const el = document.elementFromPoint(' + x + ', ' + y + '); return {' +
      ' overlay: !!el?.closest(".queue-overlay"),' +
      ' panel: !!el?.closest(".queue-panel"),' +
      ' className: typeof el?.className === "string" ? el.className : el?.tagName ?? null' +
      ' } })()')

    const first = await evaluate(ws, `(() => {
      const row = document.querySelectorAll('.track-row:not(.track-row--head)')[0]
      const r = row?.getBoundingClientRect()
      return row && r ? {
        title: row.querySelector('.track-title-text')?.textContent.trim(),
        x: r.left + 60,
        y: r.top + r.height / 2,
      } : null
    })()`)
    assert('曲库首行可见并能读取标题和鼠标坐标', first !== null, first)
    if (!first) await finishMode('播放队列遮罩鼠标命中测试')

    await doubleClickAt(first.x, first.y)
    const started = await waitFor(ws, `document.querySelector('.player-title')?.textContent.trim() === ${JSON.stringify(first.title)}`, 10_000)
    assert('通过真实鼠标双击首行开始播放', started === true, first.title)

    const queueToggle = await rectOf('document.querySelector(".player-queue-toggle")')
    assert('播放栏队列按钮可见', queueToggle !== null, queueToggle)
    if (!queueToggle) await finishMode('播放队列遮罩鼠标命中测试')
    await clickAt(queueToggle.x, queueToggle.y)
    const queueOpened = await waitFor(ws, `document.querySelector('.queue-overlay') !== null && document.querySelector('.queue-panel') !== null`, 5_000)
    assert('队列按钮打开模态遮罩和面板', queueOpened === true)

    const before = await evaluate(ws, `(() => ({
      title: document.querySelector('.player-title')?.textContent.trim() ?? null,
      activeNav: document.querySelector('.sidebar-item--active')?.textContent.trim() ?? null,
      rowCount: document.querySelectorAll('.track-row:not(.track-row--head)').length,
    }))()`)
    const backgroundRow = await evaluate(ws, `(() => {
      const row = document.querySelectorAll('.track-row:not(.track-row--head)')[2]
      const r = row?.getBoundingClientRect()
      return row && r ? { title: row.querySelector('.track-title-text')?.textContent.trim(), x: r.left + 60, y: r.top + r.height / 2 } : null
    })()`)
    assert('遮罩外有可见的另一首背景曲目', backgroundRow !== null && backgroundRow.title !== before.title, backgroundRow)
    if (!backgroundRow) await finishMode('播放队列遮罩鼠标命中测试')

    const rowHit = await hit(backgroundRow)
    assert('浏览器 hit-test 显示背景双击坐标命中遮罩', rowHit.overlay === true && rowHit.panel === false, rowHit)
    await doubleClickAt(backgroundRow.x, backgroundRow.y)
    await sleep(150)
    const afterDbl = await evaluate(ws, `(() => ({
      open: !!document.querySelector('.queue-overlay'),
      title: document.querySelector('.player-title')?.textContent.trim() ?? null,
      activeNav: document.querySelector('.sidebar-item--active')?.textContent.trim() ?? null,
    }))()`)
    assert('遮罩模态期间双击背景曲目不关闭队列、不改变正在播放曲目',
      afterDbl.open && afterDbl.title === before.title, afterDbl)
    assert('遮罩模态期间双击背景曲目不切换导航', afterDbl.activeNav === before.activeNav, afterDbl.activeNav)

    const favorite = await evaluate(ws, `(() => {
      const row = document.querySelectorAll('.track-row:not(.track-row--head)')[0]
      const el = row?.querySelector('.favorite-toggle')
      const r = el?.getBoundingClientRect()
      return el && r ? { pressed: el.getAttribute('aria-pressed'), x: r.left + r.width / 2, y: r.top + r.height / 2 } : null
    })()`)
    assert('背景收藏按钮坐标可见', favorite !== null, favorite)
    if (!favorite) await finishMode('播放队列遮罩鼠标命中测试')
    const favoriteHit = await hit(favorite)
    assert('浏览器 hit-test 显示背景收藏按钮命中遮罩', favoriteHit.overlay === true && favoriteHit.panel === false, favoriteHit)
    const favoriteWritesBefore = seen.favoriteWrites.length
    await clickAt(favorite.x, favorite.y)
    await sleep(200)
    const favoriteAfter = await evaluate(ws, `document.querySelectorAll('.track-row:not(.track-row--head)')[0]?.querySelector('.favorite-toggle')?.getAttribute('aria-pressed') ?? null`)
    assert('遮罩模态期间点击背景收藏不会变更状态或发收藏请求',
      favoriteAfter === favorite.pressed && seen.favoriteWrites.length === favoriteWritesBefore,
      { before: favorite.pressed, after: favoriteAfter, writes: seen.favoriteWrites.length - favoriteWritesBefore })

    const albumNav = await rectOf('Array.from(document.querySelectorAll(".sidebar-item")).find((el) => el.textContent.trim() === "专辑")')
    assert('侧栏专辑导航按钮可见', albumNav !== null, albumNav)
    if (!albumNav) await finishMode('播放队列遮罩鼠标命中测试')
    const navHit = await hit(albumNav)
    assert('浏览器 hit-test 显示背景导航坐标命中遮罩', navHit.overlay === true && navHit.panel === false, navHit)
    await clickAt(albumNav.x, albumNav.y)
    await sleep(150)
    const navAfter = await evaluate(ws, `({
      open: !!document.querySelector('.queue-overlay'),
      active: document.querySelector('.sidebar-item--active')?.textContent.trim() ?? null,
    })`)
    assert('遮罩模态期间点击背景导航不会关闭队列或切换分区',
      navAfter.open && navAfter.active === before.activeNav, navAfter)

    // 两次点击刻意相隔超过常见双击窗口，验证遮罩全程拦截指针事件。
    await clickAt(backgroundRow.x, backgroundRow.y)
    await sleep(700)
    await clickAt(backgroundRow.x, backgroundRow.y)
    await sleep(150)
    const afterSpacedClicks = await evaluate(ws, `({
      open: !!document.querySelector('.queue-overlay'),
      title: document.querySelector('.player-title')?.textContent.trim() ?? null,
      active: document.querySelector('.sidebar-item--active')?.textContent.trim() ?? null,
    })`)
    assert('间隔点击背景曲目仍被遮罩拦截',
      afterSpacedClicks.open && afterSpacedClicks.title === before.title && afterSpacedClicks.active === before.activeNav,
      afterSpacedClicks)

    const queueItem = await rectOf('document.querySelectorAll(".queue-item-play")[1]')
    const secondQueueTitle = await evaluate(ws, `document.querySelectorAll('.queue-item-title')[1]?.textContent.trim() ?? null`)
    assert('队列有可播放的下一首', queueItem !== null && secondQueueTitle !== null, secondQueueTitle)
    if (!queueItem) await finishMode('播放队列遮罩鼠标命中测试')
    await clickAt(queueItem.x, queueItem.y)
    const secondPlaying = await waitFor(ws, `document.querySelector('.player-title')?.textContent.trim() === ${JSON.stringify(secondQueueTitle)}`, 10_000)
    const queueClosedAfterPlay = await waitFor(ws, `document.querySelector('.queue-overlay') === null`, 5_000)
    assert('点击面板内歌曲切换为当前曲目，并按现有行为关闭队列',
      secondPlaying && queueClosedAfterPlay, { title: secondQueueTitle, queueClosedAfterPlay })

    const reopenForEditing = await rectOf('document.querySelector(".player-queue-toggle")')
    if (!reopenForEditing) await finishMode('播放队列遮罩鼠标命中测试')
    await clickAt(reopenForEditing.x, reopenForEditing.y)
    const reopened = await waitFor(ws, `document.querySelector('.queue-overlay') !== null`, 5_000)
    assert('重新打开队列后保留刚才的播放队列', reopened === true)

    const beforeRemove = await evaluate(ws, `document.querySelectorAll('.queue-item').length`)
    const removeNext = await rectOf('document.querySelector(".queue-item-remove")')
    assert('下一首之后有待播曲目和移除按钮', removeNext !== null && beforeRemove > 2, { count: beforeRemove, removeNext })
    if (!removeNext) await finishMode('播放队列遮罩鼠标命中测试')
    await clickAt(removeNext.x, removeNext.y)
    const afterRemove = await waitFor(ws, `document.querySelectorAll('.queue-item').length === ${beforeRemove - 1}`, 5_000)
    assert('面板内移除待播曲目成功且不关闭队列',
      afterRemove && await evaluate(ws, `!!document.querySelector('.queue-overlay')`), beforeRemove)

    const clearUpcoming = await rectOf('document.querySelector(".queue-clear")')
    assert('清空待播按钮可见', clearUpcoming !== null, clearUpcoming)
    if (!clearUpcoming) await finishMode('播放队列遮罩鼠标命中测试')
    await clickAt(clearUpcoming.x, clearUpcoming.y)
    const cleared = await waitFor(ws, `document.querySelectorAll('.queue-item').length === 2 && document.querySelector('.queue-clear')?.disabled === true`, 5_000)
    assert('面板内清空待播曲目成功且队列仍打开',
      cleared && await evaluate(ws, `!!document.querySelector('.queue-overlay')`),
      await evaluate(ws, `({ count: document.querySelectorAll('.queue-item').length, disabled: document.querySelector('.queue-clear')?.disabled ?? null })`))

    const closeButton = await rectOf('document.querySelector(".queue-close")')
    assert('队列关闭按钮可见', closeButton !== null, closeButton)
    if (!closeButton) await finishMode('播放队列遮罩鼠标命中测试')
    await clickAt(closeButton.x, closeButton.y)
    const closedByButton = await waitFor(ws, `document.querySelector('.queue-overlay') === null`, 5_000)
    const focusAfterButton = await evaluate(ws, `document.activeElement?.classList.contains('player-queue-toggle') ?? false`)
    assert('点击关闭后遮罩立即卸载并恢复焦点到队列按钮',
      closedByButton && focusAfterButton, { closedByButton, focusAfterButton })

    const queueToggleAgain = await rectOf('document.querySelector(".player-queue-toggle")')
    if (!queueToggleAgain) await finishMode('播放队列遮罩鼠标命中测试')
    await clickAt(queueToggleAgain.x, queueToggleAgain.y)
    await waitFor(ws, `document.querySelector('.queue-overlay') !== null`, 5_000)
    await cdp(ws, 'Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
    })
    await cdp(ws, 'Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
    })
    const closedByEscape = await waitFor(ws, `document.querySelector('.queue-overlay') === null`, 5_000)
    const focusAfterEscape = await evaluate(ws, `document.activeElement?.classList.contains('player-queue-toggle') ?? false`)
    assert('Escape 关闭队列、移除遮罩并恢复焦点', closedByEscape && focusAfterEscape, { closedByEscape, focusAfterEscape })

    await finishMode('播放队列模态遮罩真实鼠标 hit-test、队列操作及关闭焦点检查')
  }

  if (RESPONSIVE) {
    const firstPage = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`响应式检查前置：首屏曲目加载 ${PAGE_SIZE} 行`, firstPage === true)
    await evaluate(ws, `(() => {
      document.querySelector('.track-row:not(.track-row--head)')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return true
    })()`)
    const playerReady = await waitFor(ws, `document.querySelector('.player-bar') !== null`, 5_000)
    assert('双击曲目后播放栏出现', playerReady === true)
    await evaluate(ws, `document.querySelector('.player-queue-toggle')?.click(); true`)
    const queueReady = await waitFor(ws, `document.querySelector('.queue-panel') !== null`, 5_000)
    assert('播放队列能打开', queueReady === true)

    const viewports = [
      [3840, 2160], [3072, 1728], [2560, 1440], [1920, 1080],
      [1707, 960], [1280, 720], [940, 529], [1707, 680],
    ]
    console.log('\nCSS viewport 响应式检查（deviceScaleFactor=1 模拟；不代表真实 Windows DPI）：')
    for (const [width, height] of viewports) {
      await cdp(ws, 'Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: false,
      })
      await sleep(100)
      const sample = await evaluate(ws, `(() => {
        const box = (el) => {
          if (!el) return null
          const r = el.getBoundingClientRect()
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
        }
        const names = ['col-index', 'col-title', 'col-album', 'col-fav', 'col-duration', 'col-size', 'col-format']
        const head = document.querySelector('.track-row--head')
        const row = document.querySelector('.track-row:not(.track-row--head)')
        const alignment = names.map((name) => {
          const h = head?.querySelector('.' + name)
          const d = row?.querySelector('.' + name)
          if (!h || !d) return { name, missing: true }
          const hidden = getComputedStyle(h).display === 'none' && getComputedStyle(d).display === 'none'
          const hr = h.getBoundingClientRect()
          const dr = d.getBoundingClientRect()
          return { name, hidden, leftDelta: Math.abs(hr.left - dr.left), widthDelta: Math.abs(hr.width - dr.width) }
        })
        const bar = document.querySelector('.player-bar')
        const queue = document.querySelector('.queue-panel')
        const area = document.querySelector('.content-area')
        return {
          viewport: { width: innerWidth, height: innerHeight },
          documentWidth: document.documentElement.scrollWidth,
          alignment,
          player: box(bar),
          queue: box(queue),
          content: box(area),
          trackRows: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        }
      })()`)
      const aligned = sample.alignment.every((item) => item.missing === true
        || item.hidden === true
        || (item.leftDelta <= 1 && item.widthDelta <= 1))
      const playerInside = sample.player !== null
        && sample.player.left >= -1 && sample.player.right <= width + 1
        && sample.player.top >= -1 && sample.player.bottom <= height + 1
      const queueInside = sample.queue !== null
        && sample.queue.left >= -1 && sample.queue.right <= width + 1
        && sample.queue.top >= -1 && sample.queue.bottom <= height + 1
        && sample.queue.bottom <= sample.player.top
      console.log(`  ${width}×${height}: ${JSON.stringify(sample)}`)
      assert(`${width}×${height} CSS viewport 实际生效`, sample.viewport.width === width && sample.viewport.height === height, sample.viewport)
      assert(`${width}×${height} 文档无横向溢出`, sample.documentWidth <= width, sample.documentWidth)
      assert(`${width}×${height} 表头与数据列对齐`, aligned, sample.alignment)
      assert(`${width}×${height} 播放栏在视口内`, playerInside, sample.player)
      assert(`${width}×${height} 队列在视口内且位于播放栏上方`, queueInside, { queue: sample.queue, player: sample.player })

      if ((width === 3840 && height === 2160) || (width === 1280 && height === 720)) {
        const screenshotDir = process.env.FNMUSIC_RESPONSIVE_SCREENSHOT_DIR || 'probe-output'
        mkdirSync(screenshotDir, { recursive: true })
        const screenshot = await cdp(ws, 'Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
        writeFileSync(join(screenshotDir, `responsive-${width}x${height}.png`), Buffer.from(screenshot.data, 'base64'))
      }
    }

    await evaluate(ws, `document.querySelector('.player-queue-toggle')?.click(); true`)
    const currentRows = await evaluate(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length`)
    const totalRows = TOTAL_TRACKS
    console.log(`\n滚动到曲库末行并检查播放器遮挡：初始行数 ${currentRows}，总数 ${totalRows}`)
    for (let guard = 0; guard < Math.ceil(totalRows / PAGE_SIZE) + 2; guard++) {
      const before = await evaluate(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length`)
      if (before >= totalRows) break
      await evaluate(ws, `(() => { const area = document.querySelector('.content-area'); area.scrollTop = area.scrollHeight; return area.scrollTop })()`)
      await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length > ${before}`, 5_000)
    }
    await evaluate(ws, `(() => { const area = document.querySelector('.content-area'); area.scrollTop = area.scrollHeight; return area.scrollTop })()`)
    await sleep(100)
    const bottom = await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      const last = rows[rows.length - 1]
      const area = document.querySelector('.content-area')
      const player = document.querySelector('.player-bar')
      const lastRect = last?.getBoundingClientRect()
      const areaRect = area?.getBoundingClientRect()
      const playerRect = player?.getBoundingClientRect()
      return {
        count: rows.length,
        scrollTop: area?.scrollTop ?? 0,
        scrollHeight: area?.scrollHeight ?? 0,
        clientHeight: area?.clientHeight ?? 0,
        lastBottom: lastRect?.bottom ?? null,
        areaBottom: areaRect?.bottom ?? null,
        playerTop: playerRect?.top ?? null,
      }
    })()`)
    console.log(`末行现场: ${JSON.stringify(bottom)}`)
    assert(`滚动加载到曲库末行（${totalRows} 首）`, bottom.count === totalRows, bottom.count)
    assert('内容区底部可以到达', bottom.scrollTop > 0 && bottom.scrollHeight > bottom.clientHeight, bottom)
    assert('末行滚到底后仍完整露在播放器上方', typeof bottom.lastBottom === 'number'
      && typeof bottom.playerTop === 'number' && bottom.lastBottom <= bottom.playerTop - 4, bottom)
    await finishMode('响应式 CSS viewport 检查：3840 至 940 无文档横向溢出，列对齐，播放栏/队列可见，末行不被播放器遮挡')
  }

  // ---- 自签 HTTPS（终审 Critical 的回归网）----
  if (SELF_SIGNED) {
    // 1. 登录成功后，登录后的真实 API 流量（/track/list 走 net.fetch）也必须通得过证书白名单。
    const rows = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`自签 HTTPS 下登录后曲目表渲染 ${PAGE_SIZE} 行（真实 API 流量走通）`, rows === true)

    // 2. 主进程 inspector：用同一个 net 栈直连两个主机，证明白名单是「只放行那一个」，
    //    而不是全局放宽。白名单外的主机（127.0.0.2）与白名单内（127.0.0.1）都是回环，
    //    区别只在 hostname —— 正好打中 isAllowedHost 的精确相等判定。
    const mainTarget = await findMainTarget()
    assert('主进程 inspector 可达（--inspect）', mainTarget !== null, mainTarget?.url)
    const mws = mainTarget?.webSocketDebuggerUrl

    const insideExpr = `require('electron').net.fetch('${mockOrigin}/access_code_verify').then((r) => 'RESOLVED:' + r.status).catch((e) => 'REJECTED:' + (e && e.message ? e.message : String(e)))`
    const outsideExpr = `require('electron').net.fetch('https://${OUTSIDE_HOST}:${port}/access_code_verify').then((r) => 'RESOLVED:' + r.status).catch((e) => 'REJECTED:' + (e && e.message ? e.message : String(e)))`

    const inside = await evalMain(mws, insideExpr)
    const outside = await evalMain(mws, outsideExpr)
    console.log(`\n自签 HTTPS 直连结果:\n  白名单内 (${mockOrigin}): ${inside}\n  白名单外 (https://${OUTSIDE_HOST}:${port}): ${outside}`)

    assert('白名单内的自签主机可连（net.fetch 拿到响应）', typeof inside === 'string' && inside.startsWith('RESOLVED:'), inside)
    assert('白名单外的自签主机被拒（没有全局放宽）', typeof outside === 'string' && outside.startsWith('REJECTED:'), outside)

    // 3. Range/206：上游换成 net.fetch（Chromium 栈）后，relay 仍要原样透传 Range / 206。
    //    从渲染进程拿到 stream 地址，再由本脚本用普通 HTTP 直连本地 relay，
    //    走的是「relay → net.fetch → 自签 HTTPS mock」整条真实链路。
    const streamResult = await evaluate(ws, `window.fnmusic.player.streamUrl('track-guid-1')`, { awaitPromise: true })
    const relayUrl = streamResult?.ok ? streamResult.value : null
    assert('拿到了 stream 地址（relay 已起）', typeof relayUrl === 'string', relayUrl)

    const rangeRes = await fetch(relayUrl, { headers: { Range: 'bytes=0-1023' } })
    const rangeStatus = rangeRes.status
    const rangeHeaders = {
      'content-range': rangeRes.headers.get('content-range'),
      'accept-ranges': rangeRes.headers.get('accept-ranges'),
      'content-length': rangeRes.headers.get('content-length'),
      'content-type': rangeRes.headers.get('content-type'),
    }
    const rangeBody = await rangeRes.arrayBuffer()
    console.log(`\nrelay Range/206（net.fetch 上游，经本地代理）:\n  status=${rangeStatus}\n  headers=${JSON.stringify(rangeHeaders)}\n  body.length=${rangeBody.byteLength}`)

    assert('relay 透传 Range → 206', rangeStatus === 206, rangeStatus)
    assert('relay 透传 Content-Range（bytes 0-1023/…）', typeof rangeHeaders['content-range'] === 'string' && rangeHeaders['content-range'].startsWith('bytes 0-1023/'), rangeHeaders['content-range'])
    assert('relay 透传 Accept-Ranges: bytes', rangeHeaders['accept-ranges'] === 'bytes', rangeHeaders['accept-ranges'])
    assert('relay 只返回请求的 1024 字节（没有整段重下）', rangeBody.byteLength === 1024, rangeBody.byteLength)

    await finishMode('自签 HTTPS：白名单内主机登录成功且 API 走通、白名单外主机仍被拒、relay 仍透传 Range/206')
  }

  // ---- C5：跨源（跨 host）302 重定向，redirect:'follow' 的回归网 ----
  if (REDIRECT) {
    // 从渲染进程拿到 stream 地址，本脚本用普通 HTTP 直连本地 relay，
    // 走「relay → net.fetch → 302 → 第二台 mock」整条真实链路。
    // redirect:'manual' 时 net.fetch 会抛 "Redirect was cancelled" → relay 回 502。
    const streamResult = await evaluate(ws, `window.fnmusic.player.streamUrl('track-guid-1')`, { awaitPromise: true })
    const relayUrl = streamResult?.ok ? streamResult.value : null
    assert('拿到了 stream 地址（relay 已起）', typeof relayUrl === 'string', relayUrl)

    const audio = await fetch(relayUrl)
    const audioBody = await audio.text()
    console.log(`\n跨源 302 直连 relay 的结果: status=${audio.status} body=${JSON.stringify(audioBody)}`)
    console.log(`mock 收到的 /track/stream 请求: ${JSON.stringify(seen.streamRequests)}`)
    console.log(`第二台 mock 收到的请求数: ${seen.cdnRequests}，Cookie 头: ${JSON.stringify(seen.cdnCookie)}`)

    assert('音频照常播放（不是 502）——redirect:follow 跟到了第二台 mock', audio.status === 200, audio.status)
    assert('第二台 mock 收到了请求（302 被真实跟跳）', seen.cdnRequests === 1, seen.cdnRequests)
    // 安全属性：music-token 是 host-only cookie，跨 host（127.0.0.1 → 127.0.0.2）不会带过去
    assert('第二台 mock 没收到 music-token（host 级 cookie 作用域，凭据没泄露给第三方）',
      typeof seen.cdnCookie !== 'string' || !seen.cdnCookie.includes('music-token'), seen.cdnCookie)

    await finishMode('跨源 302：redirect:follow 跟跳、音频照常播放、第二台主机收不到 music-token')
  }

  // ---- Task 11：侧边栏、内容区路由、专辑/艺术家视图、登出 ----
  if (SHELL_NAV) {
    const firstPage = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`登录后默认落在「全部曲目」，渲染 ${PAGE_SIZE} 行`, firstPage === true)

    // ---- 1. 侧边栏骨架 ----
    const shell = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const bar = document.querySelector('.sidebar')
      const items = [...document.querySelectorAll('.sidebar-item')]
      const box = (el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } }
      return {
        brand: text(document.querySelector('.sidebar-brand')),
        items: items.map(e => e.textContent.trim()),
        activeItems: items.filter(e => e.classList.contains('sidebar-item--active')).map(e => e.textContent.trim()),
        server: text(document.querySelector('.sidebar-server')),
        serverTitle: document.querySelector('.sidebar-server')?.getAttribute('title') ?? null,
        logoutText: text(document.querySelector('.sidebar-logout')),
        barBox: bar ? box(bar) : null,
        contentBox: document.querySelector('.content-area') ? box(document.querySelector('.content-area')) : null,
        barBg: bar ? getComputedStyle(bar).backgroundColor : null,
        barBorderRight: bar ? getComputedStyle(bar).borderRightWidth : null,
        bodyDisplay: getComputedStyle(document.querySelector('.app-body')).display,
        contentOverflowY: document.querySelector('.content-area') ? getComputedStyle(document.querySelector('.content-area')).overflowY : null,
        sidebarItems: ${SIDEBAR_ITEMS},
        viewportWidth: window.innerWidth,
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
        storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
      }
    })()`)
    console.log(`\n[T11] 侧边栏快照:\n${JSON.stringify(shell, null, 2)}`)

    console.log('\n[T11] 断言（侧边栏）:')
    assert('侧边栏品牌为 fnMusic', shell.brand === 'fnMusic', shell.brand)
    // Task B 新增了「我的收藏 / 播放历史」两栏，并且每一项都带一个内联 SVG 图标。
    // 图标必须**不进** textContent：下面所有按文案找侧边栏项的点击都依赖这一点。
    assert('侧边栏条目为「全部曲目 / 专辑 / 艺术家 / 我的收藏 / 播放历史」',
      JSON.stringify(shell.items) === JSON.stringify(['全部曲目', '专辑', '艺术家', '我的收藏', '播放历史']), shell.items)
    assert('默认激活项是「全部曲目」且只有一个', JSON.stringify(shell.activeItems) === JSON.stringify(['全部曲目']), shell.activeItems)
    // R5：`sidebar-item--active` 只是视觉的，屏幕阅读器读不出来——
    // 当前项必须同时带 aria-current="page"，未选中项不带这个属性。
    console.log(`\n[R5] 侧边栏三项的 active 类与 aria-current:\n${JSON.stringify(shell.sidebarItems, null, 2)}`)
    assert('R5：当前项带 aria-current="page"（且只有它带）',
      JSON.stringify(shell.sidebarItems.filter((i) => i.ariaCurrent === 'page').map((i) => i.label)) === JSON.stringify(['全部曲目']),
      shell.sidebarItems)
    assert('R5：未选中项不写 aria-current（不是 "false"）',
      shell.sidebarItems.filter((i) => i.ariaCurrent === null).length === 4,
      shell.sidebarItems.map((i) => i.ariaCurrent))
    assert('R5：aria-current 与视觉的 active 类同步',
      shell.sidebarItems.every((i) => i.active === (i.ariaCurrent === 'page')),
      shell.sidebarItems)
    // 官方导航栏 240px（Semi navigation 的默认宽度）。上一版是 200px。
    assert('侧边栏宽 240px（官方 Semi navigation 宽度）', shell.barBox?.w === 240, shell.barBox)
    assert('侧边栏底部显示「testuser @ mock-nas」', shell.server === `${FAKE_USER} @ ${SERVER_NAME}`, shell.server)
    assert('服务器文案的 title 为服务器名（截断时仍可读）', shell.serverTitle === SERVER_NAME, shell.serverTitle)
    assert('存在「退出登录」控件', shell.logoutText === '退出登录', shell.logoutText)
    assert('app-body 是横向 flex 布局', shell.bodyDisplay === 'flex', shell.bodyDisplay)
    assert('内容区纵向可滚动', shell.contentOverflowY === 'auto', shell.contentOverflowY)
    assert('渲染进程 localStorage / sessionStorage 为空', shell.storageKeys === 0, shell.storageKeys)

    // ---- 2. 点「专辑」 ----
    // R7：先把内容区滚下去。`.content-area` 从不重挂载，scrollTop 会跨分区带过去，
    // 所以切分区时必须归零。这里滚到一个非零值，切到专辑页后断言它回到 0。
    const scrolledBefore = await evaluate(ws, `(() => {
      const a = document.querySelector('.content-area')
      a.scrollTop = 400
      return Math.round(a.scrollTop)
    })()`)
    console.log(`\n[R7] 切分区前把 .content-area 滚到 ${scrolledBefore}px`)
    assert('R7 前置：曲目表确实可以滚动（scrollTop 真的到了 400）', scrolledBefore === 400, scrolledBefore)

    const albumCovers = IMG_ALBUMS
    await evaluate(ws, `[...document.querySelectorAll('.sidebar-item')].find(e => e.textContent.trim() === '专辑').click(); true`)
    const albumsSettled = await waitFor(
      ws,
      `document.querySelectorAll('.album-card').length === ${TOTAL_ALBUMS}
       && document.querySelectorAll('img.cover').length === ${albumCovers}
       && [...document.querySelectorAll('img.cover')].every(i => i.complete && i.naturalWidth > 0)`,
      15_000
    )
    const albums = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const cards = [...document.querySelectorAll('.album-card')]
      const items = [...document.querySelectorAll('.sidebar-item')]
      const area = document.querySelector('.content-area')
      return {
        heading: text(document.querySelector('.view-header h2')),
        count: text(document.querySelector('.view-count')),
        activeItems: items.filter(e => e.classList.contains('sidebar-item--active')).map(e => e.textContent.trim()),
        cardCount: cards.length,
        firstCard: cards.length ? {
          name: text(cards[0].querySelector('.album-name')),
          marker: cards[0].dataset.probe ?? null,
          nameTitle: cards[0].querySelector('.album-name')?.getAttribute('title') ?? null,
          meta: text(cards[0].querySelector('.album-meta')),
          imgSrc: cards[0].querySelector('img.cover')?.getAttribute('src') ?? null,
          imgBox: (() => { const r = cards[0].querySelector('img.cover').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })(),
          // 封面是 fluid 的（按列宽铺满卡片），所以「多大」这件事得连着
          // 卡片宽度一起看：断言要求封面宽度 == 卡片宽度，即真的填满了。
          cardBox: (() => { const r = cards[0].getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })(),
          artBox: (() => { const r = cards[0].querySelector('.album-card-art').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })(),
        } : null,
        lastCardName: cards.length ? text(cards[cards.length - 1].querySelector('.album-name')) : null,
        coverImgs: document.querySelectorAll('img.cover').length,
        coverPlaceholders: document.querySelectorAll('.cover-placeholder').length,
        brokenImgs: [...document.querySelectorAll('img.cover')].filter(i => i.complete && i.naturalWidth === 0).length,
        gridColumns: getComputedStyle(document.querySelector('.album-grid')).gridTemplateColumns,
        trackRows: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        loadMorePresent: !!document.querySelector('.load-more'),
        // 分页控件已经是哨兵了。「切走后曲目表已卸载」这条断言里写着「没有哨兵」，
        // 就得真的去看哨兵——只看 .load-more 的写法在控件换成哨兵之后恒真。
        sentinelPresent: !!document.querySelector('.list-sentinel'),
        errorBox: text(document.querySelector('.view-error')),
        loading: text(document.querySelector('.view-loading')),
        empty: text(document.querySelector('.view-empty')),
        scrolled: Math.round(area.scrollTop),
        sidebarItems: ${SIDEBAR_ITEMS},
        storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
      }
    })()`)
    console.log(`\n[T11] 专辑页快照:\n${JSON.stringify(albums, null, 2)}`)
    console.log(`mock 收到的 album/list: ${seen.albumList} 次，page=${JSON.stringify(seen.albumPages)} size=${JSON.stringify(seen.albumSizes)}`)

    console.log('\n[T11] 断言（专辑页）:')
    assert('内容区切到专辑页（标题「专辑」）', albums.heading === '专辑', albums.heading)
    assert(`计数显示 ${TOTAL_ALBUMS} 张`, albums.count === `${TOTAL_ALBUMS} 张`, albums.count)
    assert('激活项切到「专辑」', JSON.stringify(albums.activeItems) === JSON.stringify(['专辑']), albums.activeItems)
    assert(`专辑网格渲染 ${TOTAL_ALBUMS} 张卡片`, albumsSettled === true && albums.cardCount === TOTAL_ALBUMS, albums.cardCount)
    assert('卡片名与首尾顺序正确', albums.firstCard?.name === '测试专辑 01' && albums.lastCardName === '测试专辑 12', `${albums.firstCard?.name} .. ${albums.lastCardName}`)
    assert('名字带 title（长名截断后仍可读）', albums.firstCard?.nameTitle === '测试专辑 01', albums.firstCard?.nameTitle)
    assert('曲目数来自 trackCount（首张 3 首）', albums.firstCard?.meta === '3 首', albums.firstCard?.meta)
    assert(`有封面的 ${albumCovers} 张渲染为缩略图且真的加载成功`, albums.coverImgs === albumCovers && albums.brokenImgs === 0, `${albums.coverImgs} broken=${albums.brokenImgs}`)
    assert(`无封面的 ${NO_COVER_ALBUMS} 张渲染为占位块`, albums.coverPlaceholders === NO_COVER_ALBUMS, albums.coverPlaceholders)
    // 封面是 **fluid** 的：卡片宽度由栅格决定（auto-fill + minmax(150px, 1fr)），
    // 封面按 1:1 铺满卡片。所以「尺寸」这条要连着卡片宽度一起断：
    // 封面必须与卡片同宽（真的填满），必须是正方形，且不小于 150px 的下限。
    // 上一版钉的是死值 160/150——那个数在 fluid 布局里没有再出现的理由。
    assert('封面铺满卡片且是正方形（≥150px 下限）',
      albums.firstCard?.imgBox?.w === albums.firstCard?.cardBox?.w
      && albums.firstCard?.imgBox?.w === albums.firstCard?.imgBox?.h
      && (albums.firstCard?.imgBox?.w ?? 0) >= 150,
      `img=${JSON.stringify(albums.firstCard?.imgBox)} card=${JSON.stringify(albums.firstCard?.cardBox)}`)
    assert('封面地址走本地代理（127.0.0.1，不是 mock 服务端）',
      (() => { const s = albums.firstCard?.imgSrc; if (!s) return false; const u = new URL(s); return u.hostname === '127.0.0.1' && u.origin !== mockOrigin })() === true,
      albums.firstCard?.imgSrc)
    assert('网格是多列布局（不是单列堆叠）', (albums.gridColumns ?? '').trim().split(/\s+/).length > 1, albums.gridColumns)
    // 分页控件是哨兵（B1）：标签既然写了「没有哨兵」，就必须真的查哨兵。
    // 原来的写法只查 .load-more，控件换成哨兵之后那一半恒真、等于没测。
    assert('切走后曲目表已卸载（没有残留行 / 没有哨兵）',
      albums.trackRows === 0 && albums.loadMorePresent === false && albums.sentinelPresent === false,
      `${albums.trackRows} 行 / load-more=${albums.loadMorePresent} / 哨兵=${albums.sentinelPresent}`)
    assert('专辑页无错误', albums.errorBox === null, albums.errorBox)
    // R7：换分区必须把滚动位置归零，否则从曲目表第 800px 处切过来会从半截开始显示
    assert('R7：切到专辑页后 .content-area 的 scrollTop 归零', albums.scrolled === 0, albums.scrolled)
    // R5：aria-current 跟着走
    assert('R5：aria-current 跟着切到「专辑」',
      JSON.stringify(albums.sidebarItems.filter((i) => i.ariaCurrent === 'page').map((i) => i.label)) === JSON.stringify(['专辑']),
      albums.sidebarItems)
    assert('album/list 只被调用 1 次，page=1 size=200', seen.albumList === 1 && seen.albumPages[0] === 1 && seen.albumSizes[0] === 200, `${seen.albumList} ${seen.albumPages} ${seen.albumSizes}`)
    assert('切到专辑页不影响 track/list（没有被重新拉取）', seen.trackList === 1, seen.trackList)
    assert('渲染进程 localStorage / sessionStorage 为空', albums.storageKeys === 0, albums.storageKeys)

    mkdirSync('probe-output', { recursive: true })
    const shotAlbums = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/shell-albums.png', Buffer.from(shotAlbums.data, 'base64'))
    console.log('\n截图: probe-output/shell-albums.png')

    // ---- 3. 点「艺术家」 ----
    // R7：再滚一次试试——专辑页只有 12 张卡片，可能压根不可滚动（那样断言就是空的），
    // 所以这里只打印实际值，不断言；真正的 R7 断言在上面专辑页那一条。
    const scrollOnAlbums = await evaluate(ws, `(() => {
      const a = document.querySelector('.content-area')
      a.scrollTop = 400
      return Math.round(a.scrollTop)
    })()`)
    console.log(`[R7] 专辑页可滚动到的 scrollTop: ${scrollOnAlbums}px（0 = 内容没超过视口，这一跳没有可搬运的状态）`)

    await evaluate(ws, `[...document.querySelectorAll('.sidebar-item')].find(e => e.textContent.trim() === '艺术家').click(); true`)
    const artistsSettled = await waitFor(
      ws,
      `document.querySelectorAll('.album-card').length === ${TOTAL_ARTISTS}
       && [...document.querySelectorAll('img.cover')].length === ${TOTAL_ARTISTS}
       && [...document.querySelectorAll('img.cover')].every(i => i.complete && i.naturalWidth > 0)`,
      15_000
    )
    const artists = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const cards = [...document.querySelectorAll('.album-card')]
      const items = [...document.querySelectorAll('.sidebar-item')]
      const area = document.querySelector('.content-area')
      return {
        heading: text(document.querySelector('.view-header h2')),
        count: text(document.querySelector('.view-count')),
        activeItems: items.filter(e => e.classList.contains('sidebar-item--active')).map(e => e.textContent.trim()),
        cardCount: cards.length,
        names: cards.map(c => text(c.querySelector('.album-name'))),
        metas: cards.map(c => text(c.querySelector('.album-meta'))),
        coverImgs: document.querySelectorAll('img.cover').length,
        coverPlaceholders: document.querySelectorAll('.cover-placeholder').length,
        gridColumns: getComputedStyle(document.querySelector('.album-grid')).gridTemplateColumns,
        trackRows: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        errorBox: text(document.querySelector('.view-error')),
        scrolled: Math.round(area.scrollTop),
        sidebarItems: ${SIDEBAR_ITEMS},
        storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
      }
    })()`)
    console.log(`\n[T11] 艺术家页快照:\n${JSON.stringify(artists, null, 2)}`)
    console.log(`mock 收到的 artist/list: ${seen.artistList} 次，page=${JSON.stringify(seen.artistPages)} size=${JSON.stringify(seen.artistSizes)}`)

    console.log('\n[T11] 断言（艺术家页）:')
    assert('内容区切到艺术家页（标题「艺术家」）', artists.heading === '艺术家', artists.heading)
    assert(`计数显示 ${TOTAL_ARTISTS} 位`, artists.count === `${TOTAL_ARTISTS} 位`, artists.count)
    assert('激活项切到「艺术家」', JSON.stringify(artists.activeItems) === JSON.stringify(['艺术家']), artists.activeItems)
    assert(`艺术家网格渲染 ${TOTAL_ARTISTS} 张卡片且顺序正确`,
      artistsSettled === true && JSON.stringify(artists.names) === JSON.stringify(Array.from({ length: TOTAL_ARTISTS }, (_, i) => `测试艺术家 ${i + 1}`)),
      artists.names)
    assert('曲目数来自 artist.trackCount（首位 10 首）', artists.metas[0] === '10 首', artists.metas[0])
    assert(`封面 ${TOTAL_ARTISTS} 张全部渲染为缩略图、无占位块`, artists.coverImgs === TOTAL_ARTISTS && artists.coverPlaceholders === 0, `${artists.coverImgs}/${artists.coverPlaceholders}`)
    assert('艺术家页也是多列网格', (artists.gridColumns ?? '').trim().split(/\s+/).length > 1, artists.gridColumns)
    assert('专辑卡片已被替换（没有残留专辑名）', !artists.names.includes('测试专辑 01'), artists.names)
    assert('艺术家页无曲目行残留', artists.trackRows === 0, artists.trackRows)
    assert('艺术家页无错误', artists.errorBox === null, artists.errorBox)
    assert('R5：aria-current 跟着切到「艺术家」',
      JSON.stringify(artists.sidebarItems.filter((i) => i.ariaCurrent === 'page').map((i) => i.label)) === JSON.stringify(['艺术家']),
      artists.sidebarItems)
    assert('R7：换分区后 scrollTop 仍是 0（没有把上一页的位置带过来）', artists.scrolled === 0, artists.scrolled)
    assert('artist/list 只被调用 1 次，page=1 size=200', seen.artistList === 1 && seen.artistPages[0] === 1 && seen.artistSizes[0] === 200, `${seen.artistList} ${seen.artistPages} ${seen.artistSizes}`)
    assert('切到艺术家页不影响 track/list', seen.trackList === 1, seen.trackList)
    assert('渲染进程 localStorage / sessionStorage 为空', artists.storageKeys === 0, artists.storageKeys)

    const shotArtists = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/shell-artists.png', Buffer.from(shotArtists.data, 'base64'))
    console.log('\n截图: probe-output/shell-artists.png')

    // ---- 4. 点回「全部曲目」：必须回到曲目表且不重复行 ----
    await evaluate(ws, `[...document.querySelectorAll('.sidebar-item')].find(e => e.textContent.trim() === '全部曲目').click(); true`)
    const backToTracks = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    const tracks = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      const titles = rows.map(r => r.querySelector('.track-title-text').textContent.trim())
      return {
        heading: text(document.querySelector('.view-header h2')),
        count: text(document.querySelector('.view-count')),
        activeItems: [...document.querySelectorAll('.sidebar-item')].filter(e => e.classList.contains('sidebar-item--active')).map(e => e.textContent.trim()),
        rowCount: rows.length,
        firstTitle: titles[0],
        lastTitle: titles[titles.length - 1],
        uniqueTitles: new Set(titles).size,
        duplicateTitles: [...new Set(titles.filter((x, i) => titles.indexOf(x) !== i))],
        titleMatchesIndex: titles.every((t, i) => t === '测试曲目 ' + String(i + 1).padStart(4, '0')),
        albumCards: document.querySelectorAll('.album-card').length,
        coverImgs: document.querySelectorAll('img.cover').length,
        errorBox: text(document.querySelector('.view-error')),
        banner: text(document.querySelector('.view-error-banner')),
        loadMorePresent: !!document.querySelector('.load-more'),
        sentinelPresent: !!document.querySelector('.list-sentinel'),
        sidebarItems: ${SIDEBAR_ITEMS},
        storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
      }
    })()`)
    console.log(`\n[T11] 切回全部曲目快照:\n${JSON.stringify(tracks, null, 2)}`)
    console.log(`mock 收到的 /track/list 页码: ${JSON.stringify(seen.trackPages)}`)

    console.log('\n[T11] 断言（切回全部曲目）:')
    assert('内容区切回曲目表（标题「全部曲目」）', tracks.heading === '全部曲目', tracks.heading)
    assert('激活项回到「全部曲目」', JSON.stringify(tracks.activeItems) === JSON.stringify(['全部曲目']), tracks.activeItems)
    assert(`重新渲染 ${PAGE_SIZE} 行（第 1 页）`, backToTracks === true && tracks.rowCount === PAGE_SIZE, tracks.rowCount)
    assert('没有任何标题出现两次（没有重复行）', tracks.duplicateTitles.length === 0 && tracks.uniqueTitles === tracks.rowCount, tracks.duplicateTitles)
    assert('第 N 行仍是第 N 首（顺序未乱、未重复追加）', tracks.titleMatchesIndex === true)
    assert('首行是第 1 首、末行是第 100 首', tracks.firstTitle === '测试曲目 0001' && tracks.lastTitle === `测试曲目 ${String(PAGE_SIZE).padStart(4, '0')}`, `${tracks.firstTitle} .. ${tracks.lastTitle}`)
    assert('专辑卡片已卸载', tracks.albumCards === 0, tracks.albumCards)
    assert('总数显示不变', tracks.count === `${TOTAL_TRACKS} 首`, tracks.count)
    assert('返回曲目表无错误', tracks.errorBox === null && tracks.banner === null, `${tracks.errorBox} | ${tracks.banner}`)
    assert('哨兵回来了（1066 > 100，还有下一页）', tracks.sentinelPresent === true)
    assert('R5：aria-current 跟着切回「全部曲目」',
      JSON.stringify(tracks.sidebarItems.filter((i) => i.ariaCurrent === 'page').map((i) => i.label)) === JSON.stringify(['全部曲目']),
      tracks.sidebarItems)
    assert('渲染进程 localStorage / sessionStorage 为空', tracks.storageKeys === 0, tracks.storageKeys)

    const shotBack = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/shell-back-to-tracks.png', Buffer.from(shotBack.data, 'base64'))
    console.log('\n截图: probe-output/shell-back-to-tracks.png')

    // ---- 5. 退出登录 ----
    // 关键一击：把「登出按钮确实走了 authStore.logout()」变成 DOM 上看得见的事实。
    //   - 只调 window.fnmusic.auth.logout()（绕过 authStore）时，主进程会话清了，
    //     但渲染进程的 status 还是 loggedIn —— App 会一直停在主界面，
    //     登录页永远不出现。所以「点完回到登录页」本身就排除了直连的写法。
    //   - 再把【下一个会话】的 /track/list 全部打成失败：reset() 跑过 →
    //     上个会话的 100 行已被清空，第 1 页失败只能渲染整屏错误框；
    //     没 reset → 那 100 行还在，走的是「已有行」的行内提示条分支。
    const logoutPresent = await evaluate(ws, `(() => {
      const b = document.querySelector('.sidebar-logout')
      return { present: !!b, text: b ? b.textContent.trim() : null }
    })()`)
    assert('侧边栏里有「退出登录」控件', logoutPresent.present === true && logoutPresent.text === '退出登录', logoutPresent.text)

    failTrackList = true
    await evaluate(ws, `document.querySelector('.sidebar-logout').click(); true`)
    const backToLogin = await waitFor(ws, `document.querySelector('.login-card') !== null`, 12_000)
    assert('点「退出登录」后回到登录页（证明走的是 authStore.logout，而非直连 IPC）', backToLogin === true)

    const loggedOut = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      return {
        loginCard: !!document.querySelector('.login-card'),
        sidebar: !!document.querySelector('.sidebar'),
        contentArea: !!document.querySelector('.content-area'),
        trackRows: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        errorBox: text(document.querySelector('.login-error')),
        storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
      }
    })()`)
    console.log(`\n[T11] 登出后快照:\n${JSON.stringify(loggedOut, null, 2)}`)
    assert('登出后主界面（侧边栏 / 内容区）已卸载', loggedOut.sidebar === false && loggedOut.contentArea === false)
    assert('登出后曲目行不再存在于 DOM', loggedOut.trackRows === 0, loggedOut.trackRows)
    assert('登出没有报错', loggedOut.errorBox === null, loggedOut.errorBox)
    assert('渲染进程 localStorage / sessionStorage 为空', loggedOut.storageKeys === 0, loggedOut.storageKeys)

    const shotLogin = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/shell-logged-out.png', Buffer.from(shotLogin.data, 'base64'))
    console.log('\n截图: probe-output/shell-logged-out.png')

    // ---- 6. 重新登录：上一个会话的曲目必须已被 reset() 清空 ----
    const tracksBefore = seen.trackList
    await fillAndSubmitLogin(ws)
    const relogged = await waitFor(ws, `document.querySelector('.sidebar') !== null`, 12_000)
    assert('可以再次登录（回到主界面）', relogged === true)

    // 这一轮的 /track/list 全部失败（failTrackList 仍开着）。
    // 界面的形状就是 reset() 有没有跑过的判据：
    //   跑过 → tracks 为空 → 整屏 .view-error，且【不渲染计数】（R17）
    //   没跑 → 上一个会话的 100 行仍在 → .view-error-banner + 100 行
    const staleCheck = await waitFor(ws, `document.querySelector('.view-error') !== null`, 15_000)
    const afterRelogin = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const err = document.querySelector('.view-error')
      const retry = document.querySelector('.retry')
      return {
        fullScreenError: text(err),
        errorRole: err ? err.getAttribute('role') : null,
        banner: text(document.querySelector('.view-error-banner')),
        retryPresent: !!retry,
        retryText: text(retry),
        retryDisabled: retry ? retry.disabled : null,
        rowCount: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        count: text(document.querySelector('.view-count')),
        countNodePresent: !!document.querySelector('.view-count'),
        albumCards: document.querySelectorAll('.album-card').length,
        sidebar: !!document.querySelector('.sidebar'),
        storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
      }
    })()`)
    console.log(`\n[T11] 重新登录后（/track/list 全部失败）:\n${JSON.stringify(afterRelogin, null, 2)}`)
    console.log(`mock 收到的 /track/list 页码: ${JSON.stringify(seen.trackPages)}（重新登录后又发了 ${seen.trackList - tracksBefore} 次）`)

    console.log('\n[T11] 断言（重新登录后：上一个会话的曲目已被清空）:')
    assert('新会话确实又调了一次 /track/list', seen.trackList > tracksBefore, seen.trackList)
    assert('新会话的曲目请求失败 → 渲染整屏错误框', staleCheck === true && afterRelogin.fullScreenError?.startsWith('加载失败：') === true, afterRelogin.fullScreenError)
    assert('错误框是 role=alert', afterRelogin.errorRole === 'alert', afterRelogin.errorRole)
    // 这两条合起来就是 reset() 的判据：没有 reset 的话，上一个服务器的 100 行会先渲染出来，
    // 走的是「已有行」的分支（行数 > 0、有 .view-error-banner、且渲染计数）。
    assert('R10：上一个会话的曲目行没有留在屏幕上（reset() 把 tracks 清空了）', afterRelogin.rowCount === 0, afterRelogin.rowCount)
    assert('R10：走的是整屏错误分支，不是「已有行」的行内提示条分支（reset() 把 error/lastPage 一起清了）',
      afterRelogin.banner === null && afterRelogin.countNodePresent === false, `${afterRelogin.banner} | count=${afterRelogin.count}`)
    assert('错误态下仍有「重试」且可点', afterRelogin.retryPresent === true && afterRelogin.retryText === '重试' && afterRelogin.retryDisabled === false, `${afterRelogin.retryText}/${afterRelogin.retryDisabled}`)
    assert('上一个会话的专辑数据也没有被带过来', afterRelogin.albumCards === 0, afterRelogin.albumCards)
    assert('渲染进程 localStorage / sessionStorage 为空', afterRelogin.storageKeys === 0, afterRelogin.storageKeys)

    const shotRelogin = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/shell-relogin-reset.png', Buffer.from(shotRelogin.data, 'base64'))
    console.log('\n截图: probe-output/shell-relogin-reset.png')

    // ==========================================================================
    // R1 / R3 / R4：三个资源各有一格错误。
    //
    // 起点是这一轮最有价值的现场：刚重新登录（libraryStore 已被 reset 清空），
    // `failTrackList` 一直开着（/track/list 全失败），而 /album/list 是好的。
    // 分槽之前，这个组合就是「专辑与艺术家两页永远进不去」那个缺陷。
    // ==========================================================================

    // ---- R4：专辑【失败】时必须整屏错误 + 重试（R17 先例），且重试真的能恢复 ----
    failAlbumList = true
    await clickNav(ws, '专辑')
    const albumErrorShown = await waitFor(ws, `document.querySelector('.view-error') !== null`, 12_000)
    const r4Fail = await evaluate(ws, CARD_VIEW_SNAPSHOT)
    console.log(`\n[R4] 捕获的 DOM（专辑页 /album/list 失败、库里一张卡片都没有）:\n${JSON.stringify(r4Fail, null, 2)}`)
    console.log(`mock 收到的 album/list: ${seen.albumList} 次`)

    console.log('\n[R4] 断言（专辑失败 = 整屏错误 + 重试）:')
    assert('R4：专辑加载失败渲染整屏错误', albumErrorShown === true && r4Fail.errorBox?.startsWith('加载失败：') === true, r4Fail.errorBox)
    assert('R4：错误文案是【专辑自己】那一格（不是曲目的错误）', r4Fail.errorText === '加载失败：mock 相册炸了', r4Fail.errorText)
    assert('R4：错误框是 role=alert', r4Fail.errorRole === 'alert', r4Fail.errorRole)
    assert('R4：整屏错误里有「重试」且可点', r4Fail.retryPresent === true && r4Fail.retryText === '重试' && r4Fail.retryDisabled === false, `${r4Fail.retryText}/${r4Fail.retryDisabled}`)
    assert('R4：一张卡片都没有时才整屏报错（没有残留网格）', r4Fail.cardCount === 0, r4Fail.cardCount)
    assert('R4：标题仍是「专辑」（不是白屏）', r4Fail.heading === '专辑', r4Fail.heading)
    assert('R4：失败时没有「暂无专辑」冒充空库（那是加载成功但为空才有的文案）', r4Fail.empty === null, r4Fail.empty)
    assert('R4：失败时没有卡在「加载中…」', r4Fail.loading === null, r4Fail.loading)

    mkdirSync('probe-output', { recursive: true })
    const shotAlbumErr = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/shell-album-error.png', Buffer.from(shotAlbumErr.data, 'base64'))
    console.log('\n截图: probe-output/shell-album-error.png')

    // ---- R3：专辑的失败不许跑到曲目表上 ----
    await clickNav(ws, '全部曲目')
    await waitFor(ws, `document.querySelector('.view-error') !== null || document.querySelector('.view-error-banner') !== null`, 12_000)
    const r3 = await evaluate(ws, TRACKS_ERROR_SNAPSHOT)
    console.log(`\n[R3] 捕获的 DOM（专辑刚失败过，切到曲目表）:\n${JSON.stringify(r3, null, 2)}`)

    console.log('\n[R3] 断言（专辑的错误只在专辑页）:')
    assert('R3：曲目表上的错误是【曲目自己】那一格（不是专辑的）',
      r3.errorText === '加载失败：mock 参数错误' && r3.banner === null, `${r3.errorText} | ${r3.banner}`)
    // 分槽之前：loadAlbums 失败置位的 error 会让曲目表弹出「加载失败：mock 相册炸了」，
    // 而它的「重试」打的是 loadTracks——清了专辑的错误，却没有重试专辑。

    // ---- R1(c)：专辑页的「重试」真的恢复（且不依赖曲目那一格被清） ----
    await clickNav(ws, '专辑')
    await waitFor(ws, `document.querySelector('.view-error') !== null`, 12_000)
    const albumCallsBeforeRetry = seen.albumList
    failAlbumList = false
    await evaluate(ws, `document.querySelector('.retry').click(); true`)
    const albumRecovered = await waitFor(ws, `document.querySelectorAll('.album-card').length === ${TOTAL_ALBUMS}`, 15_000)
    const r1c = await evaluate(ws, CARD_VIEW_SNAPSHOT)
    console.log(`\n[R1(c)] 捕获的 DOM（点专辑页的「重试」之后）:\n${JSON.stringify(r1c, null, 2)}`)
    console.log(`mock 收到的 album/list: ${seen.albumList} 次（点重试前是 ${albumCallsBeforeRetry} 次）`)

    console.log('\n[R1(c)] 断言（专辑页的重试是活的）:')
    assert('R1(c)：点「重试」确实又发了一次 /album/list（按钮不是摆设）',
      seen.albumList > albumCallsBeforeRetry, `${albumCallsBeforeRetry} → ${seen.albumList}`)
    assert(`R1(c)：重试后真的恢复了 ${TOTAL_ALBUMS} 张专辑卡片`, albumRecovered === true && r1c.cardCount === TOTAL_ALBUMS, r1c.cardCount)
    assert('R1(c)：恢复后专辑页无错误、无提示条', r1c.errorBox === null && r1c.banner === null, `${r1c.errorBox} | ${r1c.banner}`)
    assert('R1(c)：恢复后首张卡片是「测试专辑 01」', r1c.firstCardName === '测试专辑 01', r1c.firstCardName)
    assert('R1(c)：曲目那一格没有被顺手清掉（它没被重试过，切回去还得看得见）',
      (await evaluate(ws, `document.querySelector('.view-error') === null && document.querySelector('.album-card') !== null`)) === true)

    // ---- R1(b)：曲目的失败在「用户已经看着专辑网格」时落地，网格必须还在 ----
    // 这是共用一个 error 槽位时最刺眼的一幕：用户正看着 12 张卡片，
    // 一次曲目失败（这里刻意让响应晚 2.5 秒落地）就把网格替换成了一行红字。
    slowFailNextTrackList = 2500
    await clickNav(ws, '全部曲目')   // 重挂载 → loadTracks(1)：「发出去了，但还没落地」
    await sleep(400)                 // 等这个请求真的发出去（它此刻在飞）
    await clickNav(ws, '专辑')       // /album/list 是好的，网格很快渲染出来
    const gridReady = await waitFor(ws, `document.querySelectorAll('.album-card').length === ${TOTAL_ALBUMS}`, 12_000)

    // 网格渲染出来之后、失败落地之前，在首卡上打个标记：
    // 「还是同一个 DOM 节点」比「卡片数还是 12」更硬——重新挂载出来的网格
    // 卡片数也是 12，但拿不到这个标记。标记必须打在这里：
    // 一旦切走视图，网格整个被卸载，标记跟着 DOM 一起没了。
    const marked = await evaluate(ws, `(() => {
      const c = document.querySelector('.album-card')
      if (c) c.dataset.probe = 'r1b-marker'
      return !!c
    })()`)
    assert('R1(b) 前置：网格首卡已打上标记（此刻失败还没落地）', marked === true)

    const r1bBefore = await evaluate(ws, CARD_VIEW_SNAPSHOT)
    const failureLanded = await waitForMock(() => seen.trackSlowFailed > 0, 12_000)
    await sleep(200)   // 让渲染进程把这次失败响应处理完
    const r1bAfter = await evaluate(ws, CARD_VIEW_SNAPSHOT)
    console.log(`\n[R1(b)] 曲目的失败响应落地【前】:\n${JSON.stringify(r1bBefore, null, 2)}`)
    console.log(`\n[R1(b)] 曲目的失败响应落地【后】:\n${JSON.stringify(r1bAfter, null, 2)}`)
    console.log(`mock 侧: 慢失败的曲目请求 ${seen.trackSlowRequested} 次、失败响应已发出 ${seen.trackSlowFailed} 次`)

    console.log('\n[R1(b)] 断言（曲目失败落地，专辑网格必须纹丝不动）:')
    assert('R1(b)：慢失败的曲目请求确实发出去了', seen.trackSlowRequested === 1, seen.trackSlowRequested)
    assert('R1(b)：网格在失败落地【之前】已经渲染完成（否则这个交错什么都没证明）',
      gridReady === true && r1bBefore.cardCount === TOTAL_ALBUMS && r1bBefore.firstCardMarker === 'r1b-marker',
      `${r1bBefore.cardCount} / ${r1bBefore.firstCardMarker}`)
    assert('R1(b)：曲目的失败响应确实已经落地（落地后才做下面的断言）', failureLanded === true, seen.trackSlowFailed)
    assert('R1(b)：失败落地后专辑网格仍是 12 张卡片', r1bAfter.cardCount === TOTAL_ALBUMS, r1bAfter.cardCount)
    assert('R1(b)：专辑页没有出现整屏错误 / 提示条', r1bAfter.errorBox === null && r1bAfter.banner === null, `${r1bAfter.errorBox} | ${r1bAfter.banner}`)
    assert('R1(b)：首卡是同一个 DOM 节点（网格没有被换掉再重建）', r1bAfter.firstCardMarker === 'r1b-marker', r1bAfter.firstCardMarker)
    assert('R1(b)：专辑页此时也没有在 loading（不是「刚好还没渲染」）', r1bAfter.loading === null, r1bAfter.loading)
    assert('R1(b)：卡片数、首卡名都在（网格内容完好）',
      r1bAfter.firstCardName === '测试专辑 01' && r1bAfter.count === `${TOTAL_ALBUMS} 张`, `${r1bAfter.firstCardName} / ${r1bAfter.count}`)

    // ---- R1(a)：/track/list 一直坏着，点「专辑」必须渲染网格（而不是错误） ----
    // 先把「曲目那一格确实坏着」变成看得见的事实，再切过去。
    await clickNav(ws, '全部曲目')
    const tracksStillBroken = await waitFor(ws, `document.querySelector('.view-error') !== null`, 12_000)
    const r1aTracks = await evaluate(ws, TRACKS_ERROR_SNAPSHOT)
    await clickNav(ws, '专辑')
    const r1aGrid = await waitFor(ws, `document.querySelectorAll('.album-card').length === ${TOTAL_ALBUMS}`, 12_000)
    const r1a = await evaluate(ws, CARD_VIEW_SNAPSHOT)
    console.log(`\n[R1(a)] 切到专辑页【之前】的曲目页:\n${JSON.stringify(r1aTracks, null, 2)}`)
    console.log(`\n[R1(a)] 切到专辑页【之后】:\n${JSON.stringify(r1a, null, 2)}`)

    console.log('\n[R1(a)] 断言（/track/list 坏着，专辑页照样能进）:')
    assert('R1(a)：此时曲目页确实处于失败态（前置条件成立）',
      tracksStillBroken === true && r1aTracks.errorText === '加载失败：mock 参数错误', r1aTracks.errorText)
    assert('R1(a)：点「专辑」渲染出的是网格而不是错误屏', r1aGrid === true && r1a.errorBox === null, `${r1aGrid} | ${r1a.errorBox}`)
    assert(`R1(a)：网格内容完整（${TOTAL_ALBUMS} 张、首卡正确）`,
      r1a.cardCount === TOTAL_ALBUMS && r1a.firstCardName === '测试专辑 01', `${r1a.cardCount} / ${r1a.firstCardName}`)
    assert('R1(a)：专辑页不显示曲目的错误（两格错误互不干扰）',
      r1a.errorBox === null && r1a.banner === null, `${r1a.errorBox} | ${r1a.banner}`)

    // ---- R2：加载成功但库是空的 → 暂无专辑（不是永远的「加载中…」） ----
    emptyAlbums = true
    await clickNav(ws, '艺术家')   // 顺带证明：曲目坏着的时候艺术家页也进得去（R1 的第三条后果）
    const artistPageReachable = await waitFor(ws, `document.querySelectorAll('.album-card').length === ${TOTAL_ARTISTS}`, 12_000)
    await clickNav(ws, '专辑')
    const emptyShown = await waitFor(ws, `document.querySelector('.view-empty') !== null`, 12_000)
    const r2 = await evaluate(ws, CARD_VIEW_SNAPSHOT)
    console.log(`\n[R2] 捕获的 DOM（/album/list 成功但返回空列表）:\n${JSON.stringify(r2, null, 2)}`)
    emptyAlbums = false

    console.log('\n[R2] 断言（空库与「还没加载」必须分开）:')
    assert('R1：/track/list 坏着的时候艺术家页照样进得去', artistPageReachable === true)
    assert('R2：加载成功且为空 → 显示「暂无专辑」', emptyShown === true && r2.empty === '暂无专辑', r2.empty)
    assert('R2：不再永远显示「加载中…」', r2.loading === null, r2.loading)
    assert('R2：空库不是错误态', r2.errorBox === null && r2.banner === null, `${r2.errorBox} | ${r2.banner}`)
    assert('R2：空库确实没有卡片', r2.cardCount === 0, r2.cardCount)

    // ---- 7. 回到曲目表，关掉失败开关，点「重试」应能恢复 ----
    await clickNav(ws, '全部曲目')
    await waitFor(ws, `document.querySelector('.view-error') !== null && document.querySelector('.sidebar') !== null`, 12_000)

    failTrackList = false
    await evaluate(ws, `document.querySelector('.retry').click(); true`)
    const recovered = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`关掉失败开关后点「重试」恢复为 ${PAGE_SIZE} 行`, recovered === true)
    const finalSnapshot = await evaluate(ws, SNAPSHOT)
    console.log(`\n[T11] 恢复后的快照（节选）:\n${JSON.stringify({ rowCount: finalSnapshot.rowCount, first: finalSnapshot.first?.title, lastTitle: finalSnapshot.lastTitle, count: finalSnapshot.count, errorBox: finalSnapshot.errorBox }, null, 2)}`)
    assert('恢复后错误框消失', finalSnapshot.errorBox === null, finalSnapshot.errorBox)
    assert('恢复后总数正确', finalSnapshot.count === `${TOTAL_TRACKS} 首`, finalSnapshot.count)
    assert('恢复后渲染进程 localStorage / sessionStorage 仍为空', finalSnapshot.localStorage === 0 && finalSnapshot.sessionStorage === 0, `${finalSnapshot.localStorage}/${finalSnapshot.sessionStorage}`)

    await finishMode('侧边栏可切换内容区（曲目/专辑/艺术家），三资源错误分槽，登出走 authStore.logout()→libraryStore.reset()')
  }

  // ======================================================================
  // Task B：收藏 / 播放历史 / 搜索三个新分区 + 无限滚动
  //
  // 这一节要证明的东西，按「坏了会怎样」排序：
  //
  //  1. **收藏与历史有自己的列表**。它们曾经落进 ContentArea 的 default 分支、
  //     渲染的是曲目表——数据对但标题错，用户看到的是「点收藏出来全部曲目」。
  //     所以三个列表的假数据标题前缀各不相同（收藏曲目/历史曲目/搜索[..]），
  //     误路由在 DOM 上直接可见。
  //  2. **翻页没有按钮了，但翻页照常发生**。滚到底 → 自动取下一页，
  //     并断言 DOM 里再没有任何叫「加载更多」的控件。
  //  3. **失败的页不抹掉已加载的行**（在收藏/历史这条新通路上再验一遍）。
  //  4. **搜索的参数名是 q**。mock 的 /search/track 只认 q，收到 keyword 就回
  //     code 100002（HTTP 仍是 200）——正是线上那个「搜了但什么都没有」的形状。
  // ======================================================================
  if (TASK_B) {
    // ---- 1. 侧边栏：五栏 + 图标 + 搜索框 ----
    const shellB = await evaluate(ws, `(() => {
      const items = [...document.querySelectorAll('.sidebar-item')]
      const box = document.querySelector('.search-box')
      const nav = document.querySelector('.sidebar-nav')
      const top = (el) => el ? Math.round(el.getBoundingClientRect().top) : null
      return {
        labels: items.map(e => e.textContent.trim()),
        iconCount: items.filter(e => e.querySelector('svg.sidebar-item-icon')).length,
        activeItems: items.filter(e => e.classList.contains('sidebar-item--active')).map(e => e.textContent.trim()),
        searchBoxPresent: !!box,
        searchBoxTop: top(box),
        navTop: top(nav),
        // 搜索框现在长在**内容列的顶栏**里（官方那样），不在侧边栏里。
        // 这两项直接问「它的祖先是谁」，不靠坐标推断。
        searchBoxInSidebar: !!box?.closest('.sidebar'),
        searchBoxInTopbar: !!box?.closest('.topbar'),
        sidebarRight: Math.round(document.querySelector('.sidebar').getBoundingClientRect().right),
        searchBoxLeft: box ? Math.round(box.getBoundingClientRect().left) : null,
        searchPlaceholder: document.querySelector('.search-input')?.getAttribute('placeholder') ?? null,
        searchAriaLabel: document.querySelector('.search-input')?.getAttribute('aria-label') ?? null,
        server: document.querySelector('.sidebar-server')?.textContent.trim() ?? null,
        logoutText: document.querySelector('.sidebar-logout')?.textContent.trim() ?? null,
        sidebarWidth: Math.round(document.querySelector('.sidebar').getBoundingClientRect().width),
        storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
      }
    })()`)
    console.log(`\n[B] 侧边栏快照:\n${JSON.stringify(shellB, null, 2)}`)

    console.log('\n[B] 断言（侧边栏五栏 + 搜索框）:')
    assert('侧边栏五栏齐全且顺序正确',
      JSON.stringify(shellB.labels) === JSON.stringify(['全部曲目', '专辑', '艺术家', '我的收藏', '播放历史']), shellB.labels)
    assert('每一栏都带内联 SVG 图标（没有引入图标依赖）', shellB.iconCount === 5, shellB.iconCount)
    assert('图标不进 textContent（按文案定位侧边栏项仍然可行）', !shellB.labels.some(l => l.includes('svg')), shellB.labels)
    // 官方把搜索做成内容列顶部的胶囊，不在侧边栏里；侧边栏顶部只有品牌。
    // 所以这里改问「它在不在顶栏、在不在侧边栏的右边」，而不是「在不在侧边栏顶部」。
    assert('搜索框在内容列顶栏里、不在侧边栏里（官方布局）',
      shellB.searchBoxPresent === true && shellB.searchBoxInTopbar === true && shellB.searchBoxInSidebar === false,
      `${shellB.searchBoxInTopbar}/${shellB.searchBoxInSidebar}`)
    assert('搜索框在侧边栏右侧（两个区域没有重叠）',
      shellB.searchBoxLeft !== null && shellB.searchBoxLeft >= shellB.sidebarRight,
      `${shellB.searchBoxLeft} >= ${shellB.sidebarRight}`)
    assert('搜索框有 placeholder 与 aria-label', shellB.searchPlaceholder === '搜索曲目…' && shellB.searchAriaLabel === '搜索曲目', `${shellB.searchPlaceholder}/${shellB.searchAriaLabel}`)
    assert('底部仍是「用户 @ 服务器」与「退出登录」', shellB.server === `${FAKE_USER} @ ${SERVER_NAME}` && shellB.logoutText === '退出登录', `${shellB.server} / ${shellB.logoutText}`)
    assert('侧边栏宽度是 240px（官方导航宽度，搜索框搬走后没有被撑开）', shellB.sidebarWidth === 240, shellB.sidebarWidth)
    assert('渲染进程 localStorage / sessionStorage 为空', shellB.storageKeys === 0, shellB.storageKeys)

    // ---- 2. 我的收藏：自己的列表 + 滚到底自动翻页 ----
    await clickNav(ws, '我的收藏')
    const favReady = await waitFor(ws,
      `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}
       && document.querySelector('.track-title-text')?.textContent.trim() === '收藏曲目 0001'`, 15_000)
    const fav1 = await evaluate(ws, TRACK_LIST_SNAPSHOT)
    console.log(`\n[B] 我的收藏（第 1 页）:\n${JSON.stringify(fav1, null, 2)}`)
    console.log(`mock 收到的 favorite-track/list: ${seen.favoriteList} 次，page=${JSON.stringify(seen.favoritePages)}`)

    console.log('\n[B] 断言（我的收藏有自己的列表）:')
    assert(`点「我的收藏」渲染出 ${PAGE_SIZE} 行，且首行是收藏自己的数据`, favReady === true && fav1.firstTitle === '收藏曲目 0001', fav1.firstTitle)
    assert('标题是「我的收藏」（没有落进 default 分支渲染成曲目表）', fav1.heading === '我的收藏', fav1.heading)
    assert(`计数用的是收藏自己的总数（${TOTAL_FAVORITES} 首，不是曲库的 ${TOTAL_TRACKS}）`, fav1.count === `${TOTAL_FAVORITES} 首`, fav1.count)
    assert(`末行是「收藏曲目 0100」（整页都是收藏的数据）`, fav1.lastTitle === '收藏曲目 0100', fav1.lastTitle)
    assert('请求打的是 favorite-track/list，page=1', seen.favoriteList === 1 && JSON.stringify(seen.favoritePages) === '[1]', `${seen.favoriteList} ${seen.favoritePages}`)
    assert('切到收藏没有顺带重新拉曲目表', seen.trackList === 1, seen.trackList)
    assert('底部是无限滚动的哨兵，且 DOM 里没有任何「加载更多」控件',
      fav1.sentinelPresent === true && fav1.loadMoreControls === 0, `${fav1.sentinelPresent}/${fav1.loadMoreControls}`)

    mkdirSync('probe-output', { recursive: true })
    const shotFav1 = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/taskB-favorites-page1.png', Buffer.from(shotFav1.data, 'base64'))
    console.log('\n截图: probe-output/taskB-favorites-page1.png')

    // 滚到底 —— 没有任何控件可点，翻页必须自己发生
    await scrollToBottom(ws)
    const favGrew = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE * 2}`, 15_000)
    const fav2 = await evaluate(ws, TRACK_LIST_SNAPSHOT)
    console.log(`\n[B] 滚到底之后的收藏页:\n${JSON.stringify({ rowCount: fav2.rowCount, firstTitle: fav2.firstTitle, lastTitle: fav2.lastTitle, count: fav2.count, sentinelPresent: fav2.sentinelPresent, loadMoreControls: fav2.loadMoreControls }, null, 2)}`)
    console.log(`\n[B] favorite-track/list 的 page 请求序列: ${JSON.stringify(seen.favoritePages)}`)

    console.log('\n[B] 断言（滚到底自动加载）:')
    assert(`滚到底后行数自动变为 ${PAGE_SIZE * 2}`, favGrew === true && fav2.rowCount === PAGE_SIZE * 2, fav2.rowCount)
    assert(`请求页码序列为 ${JSON.stringify([1, 2])}（哨兵进入视口触发，全程没有按钮可点）`,
      JSON.stringify(seen.favoritePages) === '[1,2]', seen.favoritePages)
    assert('第 1 行仍在原位（追加而不是替换）', fav2.firstTitle === '收藏曲目 0001', fav2.firstTitle)
    assert(`第 ${PAGE_SIZE * 2} 行是「收藏曲目 0200」`, fav2.lastTitle === '收藏曲目 0200', fav2.lastTitle)
    assert('没有重复行', fav2.uniqueTitles === fav2.rowCount, `${fav2.uniqueTitles}/${fav2.rowCount}`)
    assert('翻页过程中没有出现「加载更多」按钮', fav2.loadMoreControls === 0, fav2.loadMoreControls)
    assert('无错误 / 无提示条', fav2.fullScreenError === null && fav2.banner === null, `${fav2.fullScreenError} | ${fav2.banner}`)

    const shotFav2 = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/taskB-favorites-page2.png', Buffer.from(shotFav2.data, 'base64'))
    console.log('\n截图: probe-output/taskB-favorites-page2.png')

    // ---- 3. 播放历史：第 2 页失败不得抹掉已加载的 100 行 ----
    failHistoryPage = 2
    await clickNav(ws, '播放历史')
    const hisReady = await waitFor(ws,
      `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}
       && document.querySelector('.track-title-text')?.textContent.trim() === '历史曲目 0001'`, 15_000)
    assert(`点「播放历史」渲染出 ${PAGE_SIZE} 行历史数据`, hisReady === true)

    await scrollToBottom(ws)
    const hisBanner = await waitFor(ws, `document.querySelector('.view-error-banner') !== null`, 12_000)
    const his = await evaluate(ws, TRACK_LIST_SNAPSHOT)
    console.log(`\n[B] 播放历史（第 2 页失败后）:\n${JSON.stringify(his, null, 2)}`)
    console.log(`mock 收到的 play-history/list: ${seen.historyList} 次，page=${JSON.stringify(seen.historyPages)}`)

    console.log('\n[B] 断言（翻页失败保留已加载的行）:')
    assert('标题是「播放历史」', his.heading === '播放历史', his.heading)
    assert(`已加载的 ${PAGE_SIZE} 行仍在屏幕上（没有被错误框替换）`, his.rowCount === PAGE_SIZE, his.rowCount)
    assert('首行仍是「历史曲目 0001」', his.firstTitle === '历史曲目 0001', his.firstTitle)
    assert('末行仍是「历史曲目 0100」', his.lastTitle === '历史曲目 0100', his.lastTitle)
    assert(`计数仍是 ${TOTAL_HISTORY} 首（表头没被错误吃掉）`, his.count === `${TOTAL_HISTORY} 首`, his.count)
    assert('错误降级为行内提示条，而不是整屏 view-error',
      hisBanner === true && his.fullScreenError === null && his.banner?.startsWith('加载失败：') === true,
      `${his.fullScreenError} | ${his.banner}`)
    assert('提示条里有可点的「重试」', his.retryPresent === true && his.retryText === '重试' && his.retryDisabled === false, `${his.retryText}/${his.retryDisabled}`)
    // B2：这条通路（收藏/历史/搜索列表）与 FAIL_PAGE 一样——失败发生在滚到底之后，
    // 提示条吸顶才能让「重试」留在用户眼前。
    assert('B2：停在底部时提示条吸顶、且在视口里（重试够得着）',
      his.bannerPosition === 'sticky' && his.bannerInViewport === true,
      `${his.bannerPosition} / inViewport=${his.bannerInViewport}`)
    // 同 FAIL_PAGE：失败态下哨兵不得自动重试（否则一次瞬断会变成死循环）
    await sleep(1000)
    assert('失败后没有自动重打（序列仍是 [1,2]）', JSON.stringify(seen.historyPages) === '[1,2]', seen.historyPages)

    // 两张截图：一张停在底部（证明 100 行还在、而且提示条吸顶看得见），
    // 一张滚回顶部（提示条回到它在文档流里的原位）。B2 之后这两张应当都能看到提示条——
    // 改动前底部那张是「什么都没有」，那正是被评审抓住的缺陷现场。
    const shotHisErr = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/taskB-history-page2-error-bottom.png', Buffer.from(shotHisErr.data, 'base64'))
    console.log('\n截图: probe-output/taskB-history-page2-error-bottom.png（停在底部：100 行仍在，提示条吸顶在视口里）')

    await evaluate(ws, `(() => { document.querySelector('.content-area').scrollTop = 0; return true })()`)
    await sleep(300)
    const shotHisBanner = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/taskB-history-page2-error.png', Buffer.from(shotHisBanner.data, 'base64'))
    console.log('截图: probe-output/taskB-history-page2-error.png（滚回顶部：行内提示条 + 重试）')

    // mock 只拒绝第一次，重试必须成功——且必须打在失败的那一页上
    failHistoryPage = 0
    await evaluate(ws, `document.querySelector('.retry').click(); true`)
    const hisRetried = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${TOTAL_HISTORY}`, 15_000)
    const hisAfter = await evaluate(ws, TRACK_LIST_SNAPSHOT)
    console.log(`\n[B] 历史重试后: rows=${hisAfter.rowCount} last=${hisAfter.lastTitle}`)

    console.log('\n[B] 断言（重试打的是失败的那一页）:')
    assert(`重试后补上第 2 页，共 ${TOTAL_HISTORY} 行`, hisRetried === true && hisAfter.rowCount === TOTAL_HISTORY, hisAfter.rowCount)
    assert(`请求页码序列为 [1,2,2]（重试打的是失败的第 2 页，不是第 1 页也不是第 3 页）`,
      JSON.stringify(seen.historyPages) === '[1,2,2]', seen.historyPages)
    assert('重试成功后提示条消失', hisAfter.banner === null, hisAfter.banner)
    assert(`末行是「历史曲目 0${TOTAL_HISTORY}」`, hisAfter.lastTitle === `历史曲目 0${TOTAL_HISTORY}`, hisAfter.lastTitle)
    assert('第 1 行仍在原位', hisAfter.firstTitle === '历史曲目 0001', hisAfter.firstTitle)

    // ---- 4. 搜索：回车 → 切到结果分区 + 请求带 q ----
    const typed = await fillSearch(ws, 'love')
    assert('搜索框接受输入（React 受控值已更新）', typed === 'love', typed)
    await pressEnter(ws)

    const searchShown = await waitFor(ws,
      `document.querySelector('.view-header h2')?.textContent.trim() === '搜索结果'`, 12_000)
    const searchSettled = await waitFor(ws,
      `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 12_000)
    const sea = await evaluate(ws, TRACK_LIST_SNAPSHOT)
    console.log(`\n[B] 搜索结果页:\n${JSON.stringify(sea, null, 2)}`)
    console.log(`mock 收到的 search/track: ${seen.searchList} 次`)
    console.log(`  q       = ${JSON.stringify(seen.searchQ)}`)
    console.log(`  keyword = ${JSON.stringify(seen.searchKeyword)}（应当全是 null —— 真实服务端不认这个名字）`)
    console.log(`  page    = ${JSON.stringify(seen.searchPages)}`)

    console.log('\n[B] 断言（回车搜索）:')
    assert('回车后内容区切到搜索结果分区', searchShown === true, sea.heading)
    assert(`搜索结果渲染出 ${PAGE_SIZE} 行`, searchSettled === true && sea.rowCount === PAGE_SIZE, sea.rowCount)
    assert('结果确实是这次查询的（标题里带着查询词）', sea.firstTitle === '搜索[love] 0001', sea.firstTitle)
    assert(`计数是搜索自己的总数（${TOTAL_SEARCH_HITS} 首）`, sea.count === `${TOTAL_SEARCH_HITS} 首`, sea.count)
    assert('搜索请求带的是 q=love', JSON.stringify(seen.searchQ) === '["love"]', seen.searchQ)
    assert('搜索请求【没有】带 keyword（参数名陷阱的回归网）',
      seen.searchKeyword.length === 1 && seen.searchKeyword[0] === null, seen.searchKeyword)
    assert('mock 没有因为参数名不对回过 code 100002', seen.searchBadRequest === 0, seen.searchBadRequest)
    assert('搜索结果页无错误', sea.fullScreenError === null && sea.banner === null, `${sea.fullScreenError} | ${sea.banner}`)
    assert('搜索结果页底部也是哨兵，没有「加载更多」按钮', sea.sentinelPresent === true && sea.loadMoreControls === 0, `${sea.sentinelPresent}/${sea.loadMoreControls}`)
    assert('搜索没有顺带重新拉曲目表 / 收藏 / 历史', seen.trackList === 1 && seen.favoriteList === 2 && seen.historyList === 3, `${seen.trackList}/${seen.favoriteList}/${seen.historyList}`)

    const shotSearch = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/taskB-search.png', Buffer.from(shotSearch.data, 'base64'))
    console.log('\n截图: probe-output/taskB-search.png')

    // 搜索结果也是一个真的分页列表：滚到底同样自动取第 2 页
    await scrollToBottom(ws)
    const seaGrew = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${TOTAL_SEARCH_HITS}`, 15_000)
    assert(`搜索结果滚到底自动取第 2 页（共 ${TOTAL_SEARCH_HITS} 行）`, seaGrew === true)
    assert('搜索的 page 序列为 [1,2]', JSON.stringify(seen.searchPages) === '[1,2]', seen.searchPages)

    // ---- 5. 换一个查询词：旧结果必须被换掉，而不是追加 ----
    await fillSearch(ws, 'night')
    await pressEnter(ws)
    const secondSearch = await waitFor(ws,
      `document.querySelector('.track-title-text')?.textContent.trim() === '搜索[night] 0001'`, 12_000)
    const sea2 = await evaluate(ws, TRACK_LIST_SNAPSHOT)
    console.log(`\n[B] 第二次搜索（night）:\n${JSON.stringify({ heading: sea2.heading, rowCount: sea2.rowCount, firstTitle: sea2.firstTitle, count: sea2.count }, null, 2)}`)
    assert('新查询的结果替换了旧结果（不是把 night 追加到 love 后面）',
      secondSearch === true && sea2.rowCount === PAGE_SIZE, `${sea2.rowCount} / ${sea2.firstTitle}`)
    // 三次请求各自都带着 q：love 的第 1、2 页，然后换成 night 的第 1 页。
    // （中间那次是滚到底自动翻的 love 第 2 页——不是重复查询。）
    assert('每次搜索请求都带 q，且第二轮换成了 night',
      JSON.stringify(seen.searchQ) === JSON.stringify(['love', 'love', 'night']), seen.searchQ)
    assert('第二次查询仍然没有 keyword 参数', seen.searchKeyword.every((k) => k === null), seen.searchKeyword)
    assert('换词后没有残留上一次查询的行', !sea2.lastTitle?.includes('love'), sea2.lastTitle)

    // ---- 6. 全局：DOM 里确实再没有任何「加载更多」控件 ----
    const noLoadMore = await evaluate(ws, `(() => {
      const byClass = document.querySelectorAll('.load-more').length
      const byText = [...document.querySelectorAll('button')].filter(b => b.textContent.includes('加载更多')).length
      return { byClass, byText, buttons: [...document.querySelectorAll('button')].map(b => b.textContent.trim()).filter(t => t) }
    })()`)
    console.log(`\n[B] 全 DOM 里「加载更多」控件: class=${noLoadMore.byClass} 文本=${noLoadMore.byText}`)
    assert('DOM 里没有任何 .load-more 元素', noLoadMore.byClass === 0, noLoadMore.byClass)
    assert('DOM 里没有任何写着「加载更多」的按钮', noLoadMore.byText === 0, noLoadMore.buttons)

    // ---- 7. B3：搜索的两条触发器——「停止输入后」与「回车」，且不重复发 ----
    //
    // 计划写的是「回车**或**停止输入后」，而这一版之前只实现了回车。这里把两条
    // 都变成 mock 上数得清的事实：
    //   (a) 逐键输入期间一个请求都不发，停手约 300ms 之后只发一次（防抖）；
    //   (b) 敲完立刻回车：防抖与回车撞在一起，也只发一次。
    const beforeDebounce = seen.searchList
    const perKeystroke = []
    for (const partial of ['j', 'ja', 'jaz', 'jazz']) {
      await typeChar(ws, partial)
      // 比防抖窗口（300ms）短：这个间隔里用户还在打字
      await sleep(80)
      perKeystroke.push(seen.searchList - beforeDebounce)
    }
    console.log(`\n[B3] 逐键输入 4 次（每次间隔 80ms）后，search/track 累计发出: ${JSON.stringify(perKeystroke)} 次`)
    assert('B3：逐键输入期间一次查询都没发（不是敲一下就查一次）',
      perKeystroke.every((n) => n === 0), perKeystroke)

    const debounceFired = await waitForMock(() => seen.searchList === beforeDebounce + 1, 6000)
    console.log(`[B3] 停止输入之后：search/track 共发出 ${seen.searchList - beforeDebounce} 次，q=${JSON.stringify(seen.searchQ.slice(-1))}`)
    assert('B3：停止输入后自动发出查询（防抖到期触发）', debounceFired === true)
    assert('B3：防抖只发了一次（4 次击键 → 1 个请求）',
      seen.searchList - beforeDebounce === 1, seen.searchList - beforeDebounce)
    assert('B3：自动查询带的是最后一次输入的内容（jazz）',
      seen.searchQ[seen.searchQ.length - 1] === 'jazz', seen.searchQ.slice(-1))

    const jazzShown = await waitFor(ws,
      `document.querySelector('.track-title-text')?.textContent.trim() === '搜索[jazz] 0001'`, 12_000)
    assert('B3：防抖查询的结果真的渲染出来了', jazzShown === true)
    // 防抖窗口再过去一轮，确认没有补发的第二次
    await sleep(700)
    assert('B3：防抖窗口过后没有补发第二次', seen.searchList - beforeDebounce === 1, seen.searchList - beforeDebounce)

    // 敲完立刻回车（不等待）：两条触发器撞在同一个窗口里
    const beforeEnterRace = seen.searchList
    await fillSearch(ws, 'rain')
    await pressEnter(ws)
    const enterFired = await waitForMock(() => seen.searchList > beforeEnterRace, 6000)
    const rainShown = await waitFor(ws,
      `document.querySelector('.track-title-text')?.textContent.trim() === '搜索[rain] 0001'`, 12_000)
    // 等防抖窗口彻底过去：若回车之外防抖又补了一发，这里会数到 2
    await sleep(800)
    console.log(`[B3] 输入 rain 后立刻回车：search/track 共发出 ${seen.searchList - beforeEnterRace} 次，q=${JSON.stringify(seen.searchQ.slice(-1))}`)
    assert('B3：输入后立刻回车只发一次查询（防抖与回车不并发发同一个词）',
      enterFired === true && rainShown === true && seen.searchList - beforeEnterRace === 1,
      seen.searchList - beforeEnterRace)
    assert('B3：这一次的 q 是 rain', seen.searchQ[seen.searchQ.length - 1] === 'rain', seen.searchQ.slice(-1))

    // ---- 8. B6：重复提交同一个查询也要回到顶部 ----
    //
    // 「滚到下面 → 再搜同一个词」：查询串没变，若 listKey 只认查询串就什么都不发生。
    // 这里滚到一个明确的非零位置（300px，远小于触发哨兵的阈值），再按一次回车。
    const parked = await evaluate(ws, `(() => {
      const a = document.querySelector('.content-area')
      a.scrollTop = Math.min(300, Math.max(0, a.scrollHeight - a.clientHeight - 400))
      return Math.round(a.scrollTop)
    })()`)
    console.log(`\n[B6] 重复提交前把内容区停在 scrollTop=${parked}`)
    const repeatCallsBefore = seen.searchList
    await pressEnter(ws)
    const backToTop = await waitFor(ws, `Math.round(document.querySelector('.content-area').scrollTop) === 0`, 8000)
    const afterRepeat = await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      return {
        rowCount: rows.length,
        firstTitle: rows[0]?.querySelector('.track-title-text')?.textContent.trim() ?? null,
        scrollTop: Math.round(document.querySelector('.content-area').scrollTop),
      }
    })()`)
    console.log(`[B6] 重复提交后: ${JSON.stringify(afterRepeat)}；search/track 新增 ${seen.searchList - repeatCallsBefore} 次`)
    assert('B6：重复提交同一个查询确实又发了一次（不是被去重吞掉）',
      seen.searchList === repeatCallsBefore + 1, seen.searchList - repeatCallsBefore)
    assert('B6：重复提交后滚动位置归零（不再顶着上一次的 scrollTop 渲染）',
      parked > 0 && backToTop === true && afterRepeat.scrollTop === 0,
      `parked=${parked} → ${afterRepeat.scrollTop}`)
    assert('B6：重复提交后是重新取的第 1 页（行数与首行都对）',
      afterRepeat.rowCount === PAGE_SIZE && afterRepeat.firstTitle === '搜索[rain] 0001',
      `${afterRepeat.rowCount} / ${afterRepeat.firstTitle}`)

    await finishMode('Task B：收藏/历史/搜索三个分区各有各的列表（标题前缀可区分）、滚到底自动翻页且 DOM 里没有「加载更多」、翻页失败保留已加载行并可重试、搜索走 q 参数且回车/停止输入两条触发器都只发一次')
  }

  // ======================================================================
  // DETAIL_PLAY_ALL：真实 Electron 页面里的三页完整播放、错误重试、取消、
  // 会话切换清理与凭据 warning。所有服务端响应来自本文件的 loopback mock。
  // ======================================================================
  if (DETAIL_PLAY_ALL) {
    const rowsReady = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`前置：mock 曲库首屏渲染 ${PAGE_SIZE} 首`, rowsReady === true)
    const loggedInWarning = await waitFor(ws, `document.querySelector('.credential-warning[role="alert"]') !== null`, 8000)
    const warningText = await evaluate(ws, `document.querySelector('.credential-warning[role="alert"]')?.textContent.trim() ?? null`)
    assert('第一次 mock 登录后，保存失败 warning 在已登录界面可见且不暴露原始系统错误',
      loggedInWarning === true && typeof warningText === 'string' && warningText.includes('登录偏好未能保存'), warningText)

    const readQueue = async () => {
      await evaluate(ws, `(() => {
        if (!document.querySelector('.queue-panel')) document.querySelector('.player-queue-toggle')?.click()
        return true
      })()`)
      const panelReady = await waitFor(ws, `document.querySelector('.queue-panel') !== null`, 5000)
      if (!panelReady) return null
      return evaluate(ws, `(() => {
        const titles = [...document.querySelectorAll('.queue-item-title')].map((el) => el.textContent.trim())
        return {
          count: document.querySelectorAll('.queue-item').length,
          header: document.querySelector('.queue-panel-header span')?.textContent.trim() ?? null,
          titles,
          current: document.querySelector('.queue-item--current .queue-item-title')?.textContent.trim() ?? null,
        }
      })()`)
    }
    const closeQueue = async () => {
      await evaluate(ws, `document.querySelector('.queue-close')?.click(); true`)
      await waitFor(ws, `document.querySelector('.queue-panel') === null`, 5000)
    }

    // ---- 专辑：page 2 失败后从失败页重试，按顺序补足 205 首 ----
    await clickNav(ws, '专辑')
    const albumGrid = await waitFor(ws, `document.querySelectorAll('.album-card').length === ${TOTAL_ALBUMS}`, 12_000)
    assert(`前置：专辑网格渲染 ${TOTAL_ALBUMS} 张`, albumGrid === true)
    await evaluate(ws, `document.querySelectorAll('.album-card')[2].click(); true`)
    const albumPageOne = await waitFor(ws, `
      document.querySelector('.view-header--detail h2')?.textContent.trim() === '测试专辑 03'
      && document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}
      && document.querySelector('.view-count')?.textContent.trim() === '205 首'`, 15_000)
    assert('专辑详情首屏只载入 100 首，且总数显示 205 首', albumPageOne === true)
    const albumBeforePlayAll = await evaluate(ws, `(() => {
      const root = document.querySelector('.content-area')
      const sentinel = document.querySelector('.list-sentinel')
      const box = sentinel?.getBoundingClientRect()
      const view = root?.getBoundingClientRect()
      return {
        detailPlay: document.querySelector('.detail-play')?.textContent.trim() ?? null,
        pageError: document.querySelector('.view-error-banner[role="alert"]')?.textContent.trim() ?? null,
        rows: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        scrollTop: root?.scrollTop ?? null,
        scrollHeight: root?.scrollHeight ?? null,
        rootBox: view ? { top: Math.round(view.top), bottom: Math.round(view.bottom) } : null,
        sentinelBox: box ? { top: Math.round(box.top), bottom: Math.round(box.bottom) } : null,
      }
    })()`)
    console.log(`[P2] Play All 前的详情列表状态: ${JSON.stringify(albumBeforePlayAll)}；mock pages=${JSON.stringify(seen.albumDetailPages)}`)

    await evaluate(ws, `document.querySelector('.detail-play').click(); true`)
    const albumFailureShown = await waitFor(ws, `
      document.querySelector('.detail-play')?.textContent.trim() === '重试播放全部'
      && document.querySelector('.view-error-banner[role="alert"]') !== null`, 12_000)
    const albumFailureObserved = await waitForMock(() => seen.albumDetailFailed.includes(2), 5000)
    if (!albumFailureShown) {
      const afterExpectedFailure = await evaluate(ws, `({
        detailPlay: document.querySelector('.detail-play')?.textContent.trim() ?? null,
        pageError: document.querySelector('.view-error-banner[role="alert"]')?.textContent.trim() ?? null,
        rows: document.querySelectorAll('.track-row:not(.track-row--head)').length,
      })`)
      console.log(`[P2] 失败预期未命中，当前详情状态=${JSON.stringify(afterExpectedFailure)}；mock pages=${JSON.stringify(seen.albumDetailPages)} failed=${JSON.stringify(seen.albumDetailFailed)}`)
    }
    assert('专辑播放全部遇到第 2 页失败时显示错误与重试入口', albumFailureShown === true && albumFailureObserved === true)
    const albumPartialQueue = await readQueue()
    assert('页错误后队列保留已播放首批的 100 首和顺序',
      albumPartialQueue?.count === 100
      && albumPartialQueue.header === '100 首'
      && albumPartialQueue.current === '专辑3 曲目 1'
      && albumPartialQueue.titles[99] === '专辑3 曲目 100',
      albumPartialQueue && `${albumPartialQueue.count} / ${albumPartialQueue.current} … ${albumPartialQueue.titles.at(-1)}`)
    await closeQueue()

    await evaluate(ws, `document.querySelector('.detail-play').click(); true`)
    const albumRetryPages = await waitForMock(() =>
      seen.albumDetailPages.filter((page) => page === 2).length >= 2 && seen.albumDetailPages.includes(3), 12_000)
    const albumRetryFinished = await waitFor(ws, `document.querySelector('.detail-play')?.textContent.trim() === '播放全部'`, 12_000)
    const albumFullQueue = await readQueue()
    const expectedAlbumTitles = Array.from({ length: 205 }, (_, index) => `专辑3 曲目 ${index + 1}`)
    assert('专辑重试只重发失败的第 2 页，然后加载第 3 页',
      albumRetryPages === true && JSON.stringify(seen.albumDetailPages) === JSON.stringify([1, 2, 2, 3]), seen.albumDetailPages)
    assert('专辑播放全部最终按原顺序追加完整 205 首，首曲目继续播放',
      albumRetryFinished === true
      && albumFullQueue?.count === 205
      && albumFullQueue.header === '205 首'
      && albumFullQueue.current === expectedAlbumTitles[0]
      && JSON.stringify(albumFullQueue.titles) === JSON.stringify(expectedAlbumTitles),
      albumFullQueue && `${albumFullQueue.count} / ${albumFullQueue.current} … ${albumFullQueue.titles.at(-1)}`)
    await closeQueue()

    // ---- 歌手：取消期间 page 2 延迟返回，不得覆写队列；重新点击续载 ----
    await evaluate(ws, `document.querySelector('.detail-back').click(); true`)
    const albumBack = await waitFor(ws, `document.querySelector('.album-grid') !== null && document.querySelector('.view-header--detail') === null`, 8000)
    assert('专辑详情返回后回到专辑网格', albumBack === true)
    await clickNav(ws, '艺术家')
    const artistGrid = await waitFor(ws, `document.querySelectorAll('.album-card').length === ${TOTAL_ARTISTS}`, 12_000)
    assert(`前置：艺术家网格渲染 ${TOTAL_ARTISTS} 位`, artistGrid === true)
    await evaluate(ws, `document.querySelectorAll('.album-card')[1].click(); true`)
    const artistPageOne = await waitFor(ws, `
      document.querySelector('.view-header--detail h2')?.textContent.trim() === '测试艺术家 2'
      && document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}
      && document.querySelector('.view-count')?.textContent.trim() === '205 首'`, 15_000)
    assert('艺术家详情首屏只载入 100 首，且总数显示 205 首', artistPageOne === true)

    seen.artistDetailSlowCompleted = false
    slowNextArtistDetailPage = true
    const artistPagesBefore = seen.artistDetailPages.length
    await evaluate(ws, `document.querySelector('.detail-play').click(); true`)
    const artistPageTwoStarted = await waitForMock(() => seen.artistDetailPages.length > artistPagesBefore
      && seen.artistDetailPages.at(-1) === 2, 10_000)
    const artistProgress = await waitFor(ws, `document.querySelector('.detail-play')?.textContent.trim().startsWith('已载入 100 首')`, 8000)
    assert('艺术家播放全部立即起播首批并开始请求第 2 页', artistPageTwoStarted === true && artistProgress === true)

    await evaluate(ws, `document.querySelector('.detail-play').click(); true`)
    const artistCancelled = await waitFor(ws, `document.querySelector('.detail-play')?.textContent.trim() === '播放全部'`, 5000)
    const delayedResponseFinished = await waitForMock(() => seen.artistDetailSlowCompleted, 6000)
    await sleep(100)
    const artistCancelledQueue = await readQueue()
    assert('取消后迟到的第 2 页响应已返回，但队列仍只有原来的 100 首',
      artistCancelled === true && delayedResponseFinished === true
      && artistCancelledQueue?.count === 100
      && artistCancelledQueue.header === '100 首'
      && artistCancelledQueue.current === '歌手2 曲目 1'
      && artistCancelledQueue.titles.at(-1) === '歌手2 曲目 100',
      artistCancelledQueue && `${artistCancelledQueue.count} / ${artistCancelledQueue.current} … ${artistCancelledQueue.titles.at(-1)}`)
    await closeQueue()

    const artistRetryStart = seen.artistDetailPages.length
    await evaluate(ws, `document.querySelector('.detail-play').click(); true`)
    const artistRetryPages = await waitForMock(() =>
      seen.artistDetailPages.length >= artistRetryStart + 2
      && seen.artistDetailPages.at(-2) === 2 && seen.artistDetailPages.at(-1) === 3, 12_000)
    const artistRetryFinished = await waitFor(ws, `document.querySelector('.detail-play')?.textContent.trim() === '播放全部'`, 12_000)
    const artistFullQueue = await readQueue()
    const expectedArtistTitles = Array.from({ length: 205 }, (_, index) => `歌手2 曲目 ${index + 1}`)
    assert('取消后重新播放只从第 2 页继续，并再取第 3 页', artistRetryPages === true, seen.artistDetailPages)
    assert('艺术家播放全部最终按原顺序追加完整 205 首，首曲目继续播放',
      artistRetryFinished === true
      && artistFullQueue?.count === 205
      && artistFullQueue.header === '205 首'
      && artistFullQueue.current === expectedArtistTitles[0]
      && JSON.stringify(artistFullQueue.titles) === JSON.stringify(expectedArtistTitles),
      artistFullQueue && `${artistFullQueue.count} / ${artistFullQueue.current} … ${artistFullQueue.titles.at(-1)}`)
    await closeQueue()

    // ---- 登出/换账号：详情和详情分页不可跨会话残留，warning 留在两处 UI ----
    const detailPageCountBeforeLogout = seen.albumDetailPages.length + seen.artistDetailPages.length
    await evaluate(ws, `document.querySelector('.sidebar-logout').click(); true`)
    const loginAgain = await waitFor(ws, `document.querySelector('.login-card') !== null && document.querySelector('.view-header--detail') === null`, 10_000)
    const logoutWarning = await evaluate(ws, `document.querySelector('.credential-warning[role="alert"]')?.textContent.trim() ?? null`)
    assert('登出后详情导航被清除，固定凭据保存 warning 在登录表单仍可见',
      loginAgain === true && typeof logoutWarning === 'string' && logoutWarning.includes('登录偏好未能保存'), logoutWarning)

    const switchForm = await evaluate(ws, `(() => {
      const inputs = [...document.querySelectorAll('.login-card input')]
      if (inputs.length < 4) return null
      const set = (el, value) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
      set(inputs[0], ${JSON.stringify(mockOrigin)})
      set(inputs[1], ${JSON.stringify(FAKE_CODE)})
      set(inputs[2], 'other-account')
      set(inputs[3], ${JSON.stringify(FAKE_PASS)})
      const remember = document.querySelector('.login-checkbox input')
      if (remember?.checked) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked').set.call(remember, false)
        remember.dispatchEvent(new Event('change', { bubbles: true }))
      }
      return { username: inputs[2].value, remember: remember?.checked ?? null }
    })()`)
    assert('换账号表单填入 other-account 且取消记住登录',
      switchForm?.username === 'other-account' && switchForm.remember === false, switchForm)
    await evaluate(ws, `document.querySelector('.login-card button[type="submit"]').click(); true`)
    const accountBReady = await waitFor(ws, `
      document.querySelector('.app-shell') !== null
      && document.querySelector('.sidebar-server')?.textContent.trim() === 'other-account @ ${SERVER_NAME}'
      && document.querySelectorAll('.album-card').length === ${TOTAL_ARTISTS}`, 15_000)
    const afterSwitch = await evaluate(ws, `({
      user: document.querySelector('.sidebar-server')?.textContent.trim() ?? null,
      detailHeader: document.querySelector('.view-header--detail') !== null,
      artistGrid: document.querySelectorAll('.album-card').length,
      warning: document.querySelector('.credential-warning[role="alert"]')?.textContent.trim() ?? null,
    })`)
    assert('账号切换后显示新身份与艺术家网格，不残留旧详情标题/曲目',
      accountBReady === true
      && afterSwitch.user === `other-account @ ${SERVER_NAME}`
      && afterSwitch.detailHeader === false
      && afterSwitch.artistGrid === TOTAL_ARTISTS,
      JSON.stringify(afterSwitch))
    assert('第二个账号的登录凭据保存 warning 仍在已登录界面可见',
      typeof afterSwitch.warning === 'string' && afterSwitch.warning.includes('登录偏好未能保存'), afterSwitch.warning)
    assert('换账号后没有为旧专辑或歌手详情发起迟到请求',
      seen.albumDetailPages.length + seen.artistDetailPages.length === detailPageCountBeforeLogout,
      `${detailPageCountBeforeLogout} → ${seen.albumDetailPages.length + seen.artistDetailPages.length}`)

    await finishMode('AC10：mock Electron/CDP 验证专辑和艺术家各 205 首分页播放、错误重试、取消后迟到响应作废、换账号清详情及凭据 warning 在登录/登出界面可见')
  }

  // ======================================================================
  // DETAIL：专辑 / 歌手下钻 + 全屏播放页（歌词）
  //
  // 顺序是有讲究的：先起播一首（歌词页要有「正在播放」才打得开），
  // 再走专辑详情 → 返回 → 歌手详情 → 返回，最后开播放页验歌词。
  // ======================================================================
  if (DETAIL) {
    const rowsReady = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert('前置：曲目表渲染完成（下面要靠它起播一首）', rowsReady === true)

    // 必须在起播【之前】装：引擎的 <audio> 是 new Audio() 造的、不在 DOM 里，
    // 只有 patch 之后造出来的才会被收进 __audioEls。本模式要用它来量
    // 「拖动播放页进度条之后媒体时间到底跳没跳」——那是这条断言唯一的硬证据
    // （store 的 seek 会乐观地先写 position，所以光看时间读数证明不了引擎动了）。
    assert('前置：能把渲染进程的 window.Audio 包一层（否则引擎跳没跳看不出来）',
      (await patchAudioEls(ws)) === true)

    // 双击第一行起播。走的是与用户完全相同的入口。
    await evaluate(ws, `(() => {
      document.querySelector('.track-row:not(.track-row--head)')
        .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return true
    })()`)
    const playing = await waitFor(ws, `document.querySelector('.player-bar') !== null && document.querySelector('.player-track-open') !== null`, 15_000)
    assert('前置：双击起播后播放栏出现（且曲目信息是可点的按钮）', playing === true)

    // ---- 1. 专辑卡片：真的能点进详情 ----
    await clickNav(ws, '专辑')
    const albumsUp = await waitFor(ws, `document.querySelectorAll('.album-card').length === ${TOTAL_ALBUMS}`, 15_000)
    assert(`前置：专辑网格渲染 ${TOTAL_ALBUMS} 张`, albumsUp === true)

    // 「能不能点」在 DOM 上看不出来（onClick 不产生属性），所以这里真的点下去，
    // 只看内容区变成了什么。元素形态单独断言，是因为它同时决定键盘可达性。
    const cardShape = await evaluate(ws, `(() => {
      const c = document.querySelector('.album-card')
      return { tag: c.tagName, label: c.getAttribute('aria-label'), gridCards: document.querySelectorAll('.album-card').length }
    })()`)
    console.log(`\n[DETAIL] 专辑卡片的元素形态: ${JSON.stringify(cardShape)}`)
    assert('专辑卡片是 <button>（Tab 可达、读屏认得出是按钮），不是纯 <div>', cardShape.tag === 'BUTTON', cardShape.tag)
    assert('专辑卡片有无障碍名（「打开专辑 …」）', typeof cardShape.label === 'string' && cardShape.label.startsWith('打开专辑'), cardShape.label)

    // 点第 3 张：详情里的曲目标题带着这张专辑的 guid 尾号，下钻错了会立刻现形。
    await evaluate(ws, `document.querySelectorAll('.album-card')[2].click(); true`)
    const detailUp = await waitFor(
      ws,
      `document.querySelector('.view-header--detail') !== null
       && document.querySelectorAll('.track-row:not(.track-row--head)').length === ${ALBUM_DETAIL_TRACKS}`,
      15_000,
    )
    const detail = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      const art = document.querySelector('.detail-art')
      const box = (el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } }
      return {
        title: text(document.querySelector('.view-header--detail h2')),
        detailPresent: document.querySelector('.view-header--detail') !== null,
        count: text(document.querySelector('.view-count')),
        subtitle: text(document.querySelector('.view-subtitle')),
        rowTitles: rows.map(r => r.querySelector('.track-title-text').textContent.trim()),
        rowCovers: rows.map(r => !!r.querySelector('img.cover, .cover-placeholder')).every(Boolean),
        hasBack: document.querySelector('.detail-back') !== null,
        backLabel: document.querySelector('.detail-back')?.getAttribute('aria-label') ?? null,
        playAll: text(document.querySelector('.detail-play')),
        playAllDisabled: document.querySelector('.detail-play')?.disabled ?? null,
        artBox: art ? box(art) : null,
        sidebarActive: [...document.querySelectorAll('.sidebar-item--active')].map(e => e.textContent.trim()),
        gridGone: document.querySelector('.album-grid') === null,
        rowsBox: rows[0] ? box(rows[0]) : null,
        /* 没渲染出详情时的现场：内容区里究竟放着什么 */
        contentText: (document.querySelector('.content-area')?.innerText ?? '').slice(0, 200),
        errorBox: text(document.querySelector('.view-error')) ?? text(document.querySelector('.view-error-banner')),
        empty: text(document.querySelector('.view-empty')),
        loading: text(document.querySelector('.view-loading')),
      }
    })()`)
    console.log(`[DETAIL] 专辑详情: ${JSON.stringify(detail, null, 2)}`)
    assert('详情页头渲染出来（.view-header--detail）', detailUp === true)
    assert('详情标题 = 被点的那张专辑（测试专辑 03）', detail.title === '测试专辑 03', detail.title)
    assert('详情里是这张专辑的曲目（标题带专辑尾号 3）',
      JSON.stringify(detail.rowTitles) === JSON.stringify([1, 2, 3].map((k) => `专辑3 曲目 ${k}`)), detail.rowTitles)
    assert(`详情里的「N 首」= ${ALBUM_DETAIL_TRACKS}`, detail.count === `${ALBUM_DETAIL_TRACKS} 首`, detail.count)
    assert('副标题显示艺术家', detail.subtitle === '测试艺术家 1', detail.subtitle)
    assert('详情行仍然是标准的曲目行（每行都有封面元素）', detail.rowCovers === true)
    assert('有返回键，且带无障碍名', detail.hasBack === true && detail.backLabel === '返回', detail.backLabel)
    assert('有「播放全部」，且有曲目时是可用的', detail.playAll === '播放全部' && detail.playAllDisabled === false, `${detail.playAll} disabled=${detail.playAllDisabled}`)
    assert('详情页头的大封面是 120×120 的正方', detail.artBox?.w === 120 && detail.artBox?.h === 120, JSON.stringify(detail.artBox))
    assert('详情行高仍是 48（用的还是同一张表）', detail.rowsBox?.h === 48, JSON.stringify(detail.rowsBox))
    assert('点进详情后侧边栏高亮仍在「专辑」（不是换了一个分区）',
      JSON.stringify(detail.sidebarActive) === JSON.stringify(['专辑']), detail.sidebarActive)
    assert('详情态下专辑网格不再渲染（详情压在网格之上）', detail.gridGone === true)
    assert('专辑详情只发了一次请求，参数名一次就中（albumGUID）',
      seen.albumDetail === 1 && seen.albumDetailParams[0] === 'albumGUID,page,size',
      `${seen.albumDetail} 次 ${JSON.stringify(seen.albumDetailParams)}`)

    const shotDetail = await cdp(ws, 'Page.captureScreenshot', { format: 'png' }, 60_000)
    writeFileSync('probe-output/detail-album.png', Buffer.from(shotDetail.data, 'base64'))
    console.log('截图: probe-output/detail-album.png')

    // ---- 2. 返回键回到网格 ----
    await evaluate(ws, `document.querySelector('.detail-back').click(); true`)
    const backOk = await waitFor(
      ws,
      `document.querySelectorAll('.album-card').length === ${TOTAL_ALBUMS} && document.querySelector('.view-header--detail') === null`,
      12_000,
    )
    assert('点返回键回到专辑网格（详情页头消失）', backOk === true)

    // ---- 3. 歌手卡片：同样能点进详情 ----
    // 侧边栏上这一栏叫「艺术家」（见 Sidebar 的 GROUPS），别写成「歌手」——
    // find() 找不到会返回 undefined，报出来的是「reading 'click'」，看不出真正的原因。
    await clickNav(ws, '艺术家')
    const artistsUp = await waitFor(ws, `document.querySelectorAll('.album-card').length === ${TOTAL_ARTISTS}`, 15_000)
    assert(`前置：歌手网格渲染 ${TOTAL_ARTISTS} 位`, artistsUp === true)
    await evaluate(ws, `document.querySelectorAll('.album-card')[1].click(); true`)
    const artistUp = await waitFor(
      ws,
      `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${ARTIST_DETAIL_TRACKS}`,
      15_000,
    )
    const artistDetail = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      return {
        title: text(document.querySelector('.view-header--detail h2')),
        subtitle: text(document.querySelector('.view-subtitle')),
        count: text(document.querySelector('.view-count')),
        firstTitle: rows[0]?.querySelector('.track-title-text').textContent.trim() ?? null,
        lastTitle: rows[rows.length - 1]?.querySelector('.track-title-text').textContent.trim() ?? null,
      }
    })()`)
    console.log(`[DETAIL] 歌手详情: ${JSON.stringify(artistDetail)}`)
    assert('歌手详情渲染出来', artistUp === true)
    assert('详情标题 = 被点的那位歌手（测试艺术家 2）', artistDetail.title === '测试艺术家 2', artistDetail.title)
    assert('歌手详情的副标题是专辑数（2 张专辑）', artistDetail.subtitle === '2 张专辑', artistDetail.subtitle)
    assert(`歌手详情列出的是这位歌手的曲目（首尾都对）`,
      artistDetail.firstTitle === '歌手2 曲目 1' && artistDetail.lastTitle === `歌手2 曲目 ${ARTIST_DETAIL_TRACKS}`,
      `${artistDetail.firstTitle} … ${artistDetail.lastTitle}`)
    assert(`歌手详情的「N 首」= ${ARTIST_DETAIL_TRACKS}`, artistDetail.count === `${ARTIST_DETAIL_TRACKS} 首`, artistDetail.count)
    // 这是参数名探测在**真实应用里**的唯一取证：歌手的正确名字是最后一个候选，
    // 所以必须看到 artistGUID、artistGuid 都被拒过，最后才用 guid 拿到数据。
    assert('歌手详情最终用了 guid，且前面两个候选都被真实拒过（探测在跑，不是摆设）',
      seen.artistDetailParams.some((p) => p.startsWith('artistGUID,'))
      && seen.artistDetailParams.some((p) => p.startsWith('artistGuid,'))
      && seen.artistDetailParams[seen.artistDetailParams.length - 1] === 'guid,page,size',
      JSON.stringify(seen.artistDetailParams))

    await evaluate(ws, `document.querySelector('.detail-back').click(); true`)
    await sleep(300)

    // ---- 4. 全屏播放页（歌词）----
    //
    // 入口是播放栏里的曲目信息——与用户点的地方是同一个。
    await evaluate(ws, `document.querySelector('.player-track-open').click(); true`)
    const npUp = await waitFor(
      ws,
      `document.querySelector('.now-playing') !== null
       && document.querySelectorAll('.lyric-line').length === ${LYRIC_LINES.length}`,
      20_000,
    )
    const np = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const lines = [...document.querySelectorAll('.lyric-line')]
      const box = document.querySelector('.now-playing').getBoundingClientRect()
      const play = document.querySelector('.now-playing-play')
      const cover = document.querySelector('.now-playing-cover')
      const cb = cover ? cover.getBoundingClientRect() : null
      return {
        lines: lines.map(l => l.textContent.trim()),
        activeCount: document.querySelectorAll('.lyric-line--active').length,
        active: text(document.querySelector('.lyric-line--active')),
        label: text(document.querySelector('.now-playing-label')),
        title: text(document.querySelector('.now-playing-title')),
        artist: text(document.querySelector('.now-playing-artist')),
        album: text(document.querySelector('.now-playing-album')),
        times: [...document.querySelectorAll('.now-playing-time')].map(e => e.textContent.trim()),
        closeLabel: document.querySelector('.now-playing-close')?.getAttribute('aria-label') ?? null,
        controlLabels: [...document.querySelectorAll('.now-playing-controls button')].map(b => b.getAttribute('aria-label')),
        playBg: play ? getComputedStyle(play).backgroundColor : null,
        coverBox: cb ? { w: Math.round(cb.width), h: Math.round(cb.height) } : null,
        area: { w: Math.round(box.width), h: Math.round(box.height) },
        viewport: { w: window.innerWidth, h: window.innerHeight },
        bgBlur: getComputedStyle(document.querySelector('.now-playing-bg')).filter,
        bodyScrollTop: Math.round(document.querySelector('.content-area').scrollTop),
      }
    })()`)
    console.log(`[DETAIL] 全屏播放页: ${JSON.stringify(np, null, 2)}`)
    assert('播放页渲染出来，且歌词行数 = LRC 里真正有正文的 5 行', npUp === true)
    assert('歌词文案与顺序完全正确（元数据行/空行/无时间戳行都没混进来）',
      JSON.stringify(np.lines) === JSON.stringify(LYRIC_LINES), JSON.stringify(np.lines))
    assert('任何时刻只有一行是「当前行」', np.activeCount === 1, np.activeCount)
    assert('当前行是歌词里的一句（不是空字符串）', LYRIC_LINES.includes(np.active), np.active)
    assert('页头有「正在播放」与收起键', np.label === '正在播放' && np.closeLabel === '收起播放页', `${np.label} / ${np.closeLabel}`)
    assert('播放页显示的是正在播的那首（标题/艺术家/专辑三段都在）',
      np.title === '测试曲目 0001' && np.artist === '歌手丙' && np.album === '测试专辑 1',
      `${np.title} / ${np.artist} / ${np.album}`)
    assert('播放页有当前时间与总时长两个读数', np.times.length === 2 && np.times[0].includes(':'), JSON.stringify(np.times))
    assert('播控三个键都在（上一首/播放暂停/下一首）',
      np.controlLabels[0] === '上一首' && np.controlLabels[2] === '下一首',
      JSON.stringify(np.controlLabels))
    assert('主播放键是白底（与登录按钮同一套主按钮语言）', np.playBg === 'rgb(255, 255, 255)', np.playBg)
    assert('大封面是正方', np.coverBox?.w === np.coverBox?.h, JSON.stringify(np.coverBox))
    assert('播放页铺满整个窗口（不是嵌在内容区里的一个块）',
      np.area.w === np.viewport.w && np.area.h === np.viewport.h, `${JSON.stringify(np.area)} vs ${JSON.stringify(np.viewport)}`)
    assert('背景层确实做了模糊（不只是一块纯色）', typeof np.bgBlur === 'string' && np.bgBlur.includes('blur'), np.bgBlur)
    assert('歌词走的是 trackGUID 参数（不是 guid）',
      seen.lyricList >= 1 && seen.lyricParams.every((p) => p === 'trackGUID'),
      `${seen.lyricList} 次 ${JSON.stringify(seen.lyricParams)}`)

    const shotNp = await cdp(ws, 'Page.captureScreenshot', { format: 'png' }, 60_000)
    writeFileSync('probe-output/now-playing.png', Buffer.from(shotNp.data, 'base64'))
    console.log('截图: probe-output/now-playing.png')

    // 点歌词跳转：这是「歌词页 + 播放进度」真正接起来的证据。
    // 末句在 30s，第二句在 5.5s——两次点击的方向相反，能排除「碰巧就是那一行」。
    await evaluate(ws, `document.querySelectorAll('.lyric-line')[${LYRIC_LINES.length - 1}].click(); true`)
    const jumpedLast = await waitFor(ws, `document.querySelector('.lyric-line--active')?.textContent.trim() === ${JSON.stringify(LYRIC_LINES[LYRIC_LINES.length - 1])}`, 8000)
    assert('点最后一句歌词会跳到那一句（当前行跟着变）', jumpedLast === true,
      await evaluate(ws, `document.querySelector('.lyric-line--active')?.textContent.trim() ?? null`))

    await evaluate(ws, `document.querySelectorAll('.lyric-line')[1].click(); true`)
    const jumpedBack = await waitFor(ws, `document.querySelector('.lyric-line--active')?.textContent.trim() === ${JSON.stringify(LYRIC_LINES[1])}`, 8000)
    assert('再点第二句会跳回去（不是只能往后）', jumpedBack === true,
      await evaluate(ws, `document.querySelector('.lyric-line--active')?.textContent.trim() ?? null`))

// ---- 4b. 播放页**自己**的进度条必须真的能拖 ----
    //
    // 这条是补的，补的是一个真实缺口：播放页最初把进度画成了一条纯展示的
    // div（还带着 aria-hidden），于是它看得见、拖不动。底栏那条能拖，
    // 「进度条能拖」看起来像是已经验过了——但那是**另一个元素**。
    // 所以下面量的是 `.seekbar--page`，并且用真实的指针事件拖它。
    const npRail = await evaluate(ws, `(() => {
      const r = document.querySelector('.seekbar--page')
      if (!r) return null
      const b = r.getBoundingClientRect()
      const f = r.querySelector('.seekbar-fill')
      return {
        left: b.left, width: b.width, y: b.top + b.height / 2,
        fillPct: f ? parseFloat(f.style.width) : null,
        role: r.getAttribute('role'), tabIndex: r.tabIndex, label: r.getAttribute('aria-label'),
        count: document.querySelectorAll('.seekbar').length,
        inFooter: !!r.closest('.now-playing-progress'),
      }
    })()`)
    console.log(`\n[DETAIL] 播放页进度条: ${JSON.stringify(npRail)}`)
    assert('播放页里有一枚可拖的进度滑块，不是纯展示的 div',
      npRail !== null && npRail.role === 'slider' && npRail.inFooter === true, JSON.stringify(npRail))
    assert('播放页进度条键盘可达、有无障碍名',
      npRail?.tabIndex === 0 && npRail?.label === '播放进度', `${npRail?.tabIndex} / ${npRail?.label}`)
    // 两枚滑块 = 底栏一枚 + 播放页一枚。数量写死是为了挡住「播放页自己又实现了一套」
    assert('播放页与底栏各一枚滑块（同一组 class，不是第二套实现）', npRail?.count === 2, npRail?.count)

    const NP_READ = `(() => {
      const a = window.__audioEls && window.__audioEls[0]
      const f = document.querySelector('.seekbar--page .seekbar-fill')
      const times = [...document.querySelectorAll('.now-playing-time')].map(e => e.textContent.trim())
      const toSec = (t) => { const m = /^(\\d+):(\\d{2})$/.exec(t || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null }
      return {
        currentTime: a ? a.currentTime : null,
        duration: a ? a.duration : null,
        fillPct: f ? parseFloat(f.style.width) : null,
        times, leftSec: toSec(times[0]),
      }
    })()`
    const beforeDrag = await evaluate(ws, NP_READ)
    // 拖到 75%：30 分钟的曲子里约 22:30，而拖动前刚点过第二句歌词（5.5s），
    // 两者差着两个数量级，不存在「碰巧看着像跳了」的余地。
    const npFromX = npRail.left + npRail.width * 0.15
    const npToX = npRail.left + npRail.width * 0.75
    console.log(`[DETAIL] 拖动播放页进度条: x=${Math.round(npFromX)} → ${Math.round(npToX)}（轨道 ${Math.round(npRail.left)}..${Math.round(npRail.left + npRail.width)}）`)
    await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: npFromX, y: npRail.y, button: 'left', buttons: 1, clickCount: 1 })
    await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: npFromX + (npToX - npFromX) / 3, y: npRail.y, button: 'left', buttons: 1 })
    await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: npToX, y: npRail.y, button: 'left', buttons: 1 })
    await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: npToX, y: npRail.y, button: 'left', buttons: 0, clickCount: 1 })

    await waitFor(ws, `(() => {
      const a = document.querySelector('audio')
      return !!a && a.duration > 0 && a.currentTime / a.duration > 0.6
    })()`, 12_000)
    await sleep(300)
    const afterDrag = await evaluate(ws, NP_READ)
    console.log(`[DETAIL] 拖动后: ${JSON.stringify(afterDrag)}`)
    // 三条证据分别对应「引擎真的跳了」「轨道画的是新位置」「用户看到的时间也变了」。
    // 只断言其中一条都可能被别的因素蒙对：位置对但轨道没重绘、轨道对但时间没更新……
    assert('拖动播放页进度条真的让引擎跳到了落点（媒体时间 ≈ 75% × 总长）',
      afterDrag.duration > 0
      && Math.abs(afterDrag.currentTime / afterDrag.duration - 0.75) < 0.05
      && afterDrag.currentTime > beforeDrag.currentTime + 600,
      `${beforeDrag.currentTime?.toFixed(1)}s → ${afterDrag.currentTime?.toFixed(1)}s / ${afterDrag.duration?.toFixed(0)}s`)
    assert('拖动后播放页的轨道填充画到了落点（不是只有引擎跳了）',
      Math.abs((afterDrag.fillPct ?? -1) - 75) < 3, `${beforeDrag.fillPct}% → ${afterDrag.fillPct}%`)
    assert('拖动后播放页左侧时间读数跟着变了（用户看得见）',
      afterDrag.leftSec !== null && Math.abs(afterDrag.leftSec - 1350) < 120,
      `${beforeDrag.times?.[0]} → ${afterDrag.times?.[0]}`)

    // ---- 5. Esc 收起，且不影响正在播放 ----
    await evaluate(ws, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true`)
    const closed = await waitFor(ws, `document.querySelector('.now-playing') === null`, 8000)
    assert('按 Esc 收起播放页', closed === true)
    const stillPlaying = await evaluate(ws, `(() => {
      const bar = document.querySelector('.player-bar')
      const t = (el) => el ? el.textContent.trim() : null
      return { bar: bar !== null, title: t(document.querySelector('.player-title')) }
    })()`)
    assert('收起后播放栏还在、曲目没变（收起不等于停止播放）',
      stillPlaying.bar === true && stillPlaying.title === '测试曲目 0001', JSON.stringify(stillPlaying))

    await finishMode('DETAIL：专辑/歌手卡片可点击并下钻到各自详情（标题/计数/副标题/播放全部/返回键都对）、详情端点参数名探测在真实应用里生效、播放栏可打开全屏播放页且歌词按 LRC 正确解析与高亮、点歌词可跳转、播放页**自己**的进度条可拖动（引擎位置/轨道填充/时间读数三者同步）、Esc 可收起')
  }

// ======================================================================
  // AUTO_LOGIN：「记住登录」——关掉再打开，不该再看到登录表单
  //
  // 这条断言的核心是**重启**。自动登录只在开机时发生一次，不重启就没有机会发生；
  // 而第二阶段**完全不碰表单**——如果那时它自己进了主界面，那只可能是拿磁盘上的
  // 凭据登进去的。光有「进去了」还不够：mock 对任何访问码/口令都放行，
  // 所以还要对着请求头与请求体，证明用的是**同一个**访问码与同一个口令哈希。
  // ======================================================================
  if (AUTO_LOGIN) {
    const CRED_FILE = join(E2E_USER_DATA, 'credentials.bin')

    const rowsReady = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert('前置：曲目表渲染完成（证明主流程确实登录成功了）', rowsReady === true)

    // ---- 1. 退出登录：表单应当已经预填好地址与用户名 ----
    await evaluate(ws, `document.querySelector('.sidebar-logout').click(); true`)
    const formBack = await waitFor(ws, `document.querySelector('.login-card') !== null`, 10_000)
    assert('退出登录后回到登录表单', formBack === true)

    // 预填跟着 boot 里那次异步 status 一起来，所以再等一次条件（而不是立刻读）。
    await waitFor(ws, `(() => {
      const i = [...document.querySelectorAll('.login-card input')]
      return i.length >= 4 && i[0].value !== '' && i[2].value === ${JSON.stringify(FAKE_USER)}
    })()`, 8000)
    const prefilled = await evaluate(ws, `(() => {
      const i = [...document.querySelectorAll('.login-card input')]
      return {
        origin: i[0].value, accessCode: i[1].value, username: i[2].value, password: i[3].value,
        remember: i[4].checked,
        rememberLabel: document.querySelector('.login-checkbox')?.textContent.trim() ?? null,
        submit: document.querySelector('.login-card button[type=submit]')?.textContent.trim() ?? null,
      }
    })()`)
    console.log(`\n[AUTO_LOGIN] 退出登录后表单的预填: ${JSON.stringify(prefilled)}`)
    // 这一条就是用户要的「别再让我手打这么多信息」里最烦的那一项
    assert('退出后表单预填了服务器地址', prefilled.origin === mockOrigin, prefilled.origin)
    assert('退出后表单预填了用户名', prefilled.username === FAKE_USER, prefilled.username)
    // 秘密不回渲染进程：这两个框必须是空的（口令由主进程自己用）
    assert('预填不含访问码（秘密不进渲染进程）', prefilled.accessCode === '', JSON.stringify(prefilled.accessCode))
    assert('预填不含口令（秘密不进渲染进程）', prefilled.password === '', JSON.stringify(prefilled.password))
    // 主流程没勾过「记住登录」，所以此刻不该是勾上的
    assert('没勾过记住登录时勾选框未勾选', prefilled.remember === false, prefilled.remember)
    assert('勾选框文案已改成「记住登录」并说清了会自动登录',
      typeof prefilled.rememberLabel === 'string' && prefilled.rememberLabel.startsWith('记住登录') && prefilled.rememberLabel.includes('自动登录'),
      prefilled.rememberLabel)

    // ---- 2. 这次勾上「记住登录」再登一次 ----
    await evaluate(ws, `(() => {
      const i = [...document.querySelectorAll('.login-card input')]
      const set = (el, v) => {
        const p = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(p, 'value').set.call(el, v)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
      set(i[0], ${JSON.stringify(mockOrigin)})
      set(i[1], ${JSON.stringify(FAKE_CODE)})
      set(i[2], ${JSON.stringify(FAKE_USER)})
      set(i[3], ${JSON.stringify(FAKE_PASS)})
      if (!i[4].checked) i[4].click()
      return i[4].checked
    })()`)
    await evaluate(ws, `document.querySelector('.login-card button[type=submit]').click(); true`)
    const backIn = await waitFor(
      ws,
      `document.querySelector('.app-shell') !== null && document.querySelectorAll('.track-row:not(.track-row--head)').length > 0`,
      20_000,
    )
    assert('勾上「记住登录」后登录成功、回到主界面', backIn === true)

    // 落盘的凭据：必须存在、且是密文
    const raw = existsSync(CRED_FILE) ? readFileSync(CRED_FILE) : null
    assert('凭据已落盘（credentials.bin 存在且非空）', raw !== null && raw.length > 0, raw ? `${raw.length} 字节` : '文件不存在')
    const asText = raw ? raw.toString('latin1') : ''
    assert('凭据是密文：明文口令不在文件里', !asText.includes(FAKE_PASS))
    assert('凭据是密文：明文访问码不在文件里', !asText.includes(FAKE_CODE))
    // 连字段名都不该出现：safeStorage 出来的是不透明密文，能看到 'password'
    // 就说明某处退化成了明文 JSON。
    assert('凭据是密文：连字段名 password / accessCode 都看不到',
      !asText.includes('password') && !asText.includes('accessCode'))
    console.log(`[AUTO_LOGIN] credentials.bin: ${raw ? raw.length : 0} 字节，明文检查通过`)

    // 第一次登录用掉的凭据（下面要拿它跟重启后的那次对照）
    const firstCode = seen.accessCodes.at(-1)
    const firstLogin = JSON.parse(seen.loginBodies.at(-1) ?? '{}')
    console.log(`[AUTO_LOGIN] 表单登录: accessCode=${firstCode} username=${firstLogin.username} sha256=${String(firstLogin.password).slice(0, 16)}…`)

    // ---- 3. 关掉再打开：同一个 profile，全程不碰表单 ----
    const beforeRestart = {
      accessCode: seen.accessCode, login: seen.login,
      codes: seen.accessCodes.length, bodies: seen.loginBodies.length,
    }
    // 退出路径改成主进程的 app.quit() 之后，要先拿到主进程的调试目标。
    // 它在**另一个端口**上；只退这一次，所以重启后不必再找。
    const quitTarget = (await findMainTarget())?.webSocketDebuggerUrl ?? null
    assert('前置：主进程 inspector 可用（关窗已经不等于退出，得走真正的退出路径）', quitTarget !== null)
    const ws2 = await respawnApp(quitTarget)

    let sawLoginCard = false
    let sawBoot = false
    let landed = false
    let rows = 0
    for (let i = 0; i < 400; i++) {
      let st
      try {
        st = await evaluate(ws2, `(() => ({
          login: document.querySelector('.login-card') !== null,
          boot: document.querySelector('.boot-screen') !== null,
          shell: document.querySelector('.app-shell') !== null,
          rows: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        }))()`)
      } catch {
        // 页面还没接手（导航/上下文重建）：继续采样就好，这里不是失败
        await sleep(50)
        continue
      }
      if (st.login) sawLoginCard = true
      if (st.boot) sawBoot = true
      rows = Math.max(rows, st.rows)
      if (st.shell && st.rows > 0) { landed = true; break }
      await sleep(50)
    }

    // 诊断：重启后主进程眼里的登录状态。canAutoLogin 为 false 就说明
    // 「渲染进程压根没去试」——那是状态判定问题，不是自动登录本身失败。
    const bootStatus = await evaluate(ws2, `window.fnmusic.auth.status().then((s) => JSON.stringify(s))`, { awaitPromise: true })
    console.log(`[AUTO_LOGIN] 重启后 auth.status(): ${bootStatus}`)

    const after = await evaluate(ws2, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      return {
        shell: document.querySelector('.app-shell') !== null,
        loginCard: document.querySelector('.login-card') !== null,
        boot: document.querySelector('.boot-screen') !== null,
        server: text(document.querySelector('.sidebar-server')),
        rows: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        firstTitle: text(document.querySelector('.track-row:not(.track-row--head) .track-title-text')),
        count: text(document.querySelector('.view-count')),
      }
    })()`)
    console.log(`\n[AUTO_LOGIN] 重启后: ${JSON.stringify(after)}`)
    console.log(`[AUTO_LOGIN] 采样: 见到登录表单=${sawLoginCard} 见到开机页=${sawBoot} 登录请求 ${beforeRestart.login} → ${seen.login}，访问码校验 ${beforeRestart.accessCode} → ${seen.accessCode}`)

    assert('重启后**从未**出现登录表单（没有一闪而过的空表单）', sawLoginCard === false)
    assert('重启后自己进了主界面并列出曲目', landed === true && after.rows > 0, `${JSON.stringify(after)}`)
    assert('重启后这一屏就是正常的主界面（曲目表 + 侧边栏服务器名都在）',
      after.shell === true && after.loginCard === false && after.count === `${TOTAL_TRACKS} 首` && after.server === `${FAKE_USER} @ ${SERVER_NAME}`,
      `${after.count} / ${after.server}`)
    // 开机页是「有凭据 → 自动登录」这条路的必经之地。它很短，采样未必抓得到，
    // 所以只报告不判死；判死的是上面那条「从未出现登录表单」。
    console.log(`[AUTO_LOGIN] 开机页是否被采样到: ${sawBoot}（仅报告：本地 mock 很快，可能整段都在两次采样之间）`)

    // 决定性证据：重启后确实又登了一次，且用的是**同一套**凭据
    assert('重启后确实又发起了登录（不是复用了内存里的会话）',
      seen.login === beforeRestart.login + 1 && seen.accessCode === beforeRestart.accessCode + 1,
      `login ${beforeRestart.login}→${seen.login} / access ${beforeRestart.accessCode}→${seen.accessCode}`)
    // 用「重启之后新增的那一条」，而不是 .at(-1)：一旦自动登录静默地不再发请求，
    // .at(-1) 会拿到**上一次**运行留下的那条，这两条断言就会自己变绿 ——
    // 那是最坏的一种测试：它替失败作证。
    assert('重启后新增且只新增一次访问码校验', seen.accessCodes.length === beforeRestart.codes + 1,
      `${beforeRestart.codes} → ${seen.accessCodes.length}`)
    assert('重启后新增且只新增一次登录请求', seen.loginBodies.length === beforeRestart.bodies + 1,
      `${beforeRestart.bodies} → ${seen.loginBodies.length}`)
    assert('重启后用的是存下来的访问码（与表单里那个逐字相同）',
      seen.accessCodes[beforeRestart.codes] === firstCode && firstCode === FAKE_CODE,
      `${JSON.stringify(seen.accessCodes[beforeRestart.codes])} vs ${JSON.stringify(firstCode)}`)
    const secondLogin = JSON.parse(seen.loginBodies[beforeRestart.bodies] ?? '{}')
    assert('重启后用的是存下来的用户名',
      secondLogin.username === firstLogin.username && secondLogin.username === FAKE_USER, secondLogin.username)
    assert('重启后用的是存下来的口令（sha256 逐字相同）',
      secondLogin.password === firstLogin.password && secondLogin.password === PASS_SHA,
      `${String(secondLogin.password).slice(0, 16)}… vs ${String(firstLogin.password).slice(0, 16)}…`)

    const shotAuto = await cdp(ws2, 'Page.captureScreenshot', { format: 'png' }, 60_000)
    writeFileSync('probe-output/auto-login-after-restart.png', Buffer.from(shotAuto.data, 'base64'))
    console.log('截图: probe-output/auto-login-after-restart.png')

    await finishMode('AUTO_LOGIN：勾「记住登录」后凭据以密文落盘；关掉应用再用同一 profile 打开，不再出现登录表单、自己进了主界面，且重启后的登录用的是与表单逐字相同的访问码与口令哈希；退出登录时表单预填地址与用户名、但不回传任何秘密')
  }

  // ======================================================================
  // Task C：汉化（应用菜单 + 原始网络错误码）与「宽松大封面」
  //
  // 这一版动的全是表现层，而表现层恰恰最容易悄悄弄坏别的东西：行被撑高之后，
  // 哨兵的几何、吸顶提示条的位置、行点击热区全都会跟着动。所以下面除了量尺寸，
  // 还把吸顶提示条与无限滚动在这套新样式下**重跑一遍**。
  // ======================================================================
  if (TASK_C) {
    mkdirSync('probe-output', { recursive: true })
    const rowsReady = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`Task C 前置：曲目表渲染 ${PAGE_SIZE} 行`, rowsReady === true)

    // ---- 1. 应用菜单：从主进程读 Menu.getApplicationMenu() 的真对象 ----
    //
    // 不能靠「主进程里调过 setApplicationMenu」这句话本身：那只是自报。
    // 读回来的必须是一棵真实的菜单树。
    const mainTarget = await findMainTarget()
    assert('主进程 inspector 可达（--inspect），能读应用菜单', mainTarget !== null, mainTarget?.url)
    const mws = mainTarget?.webSocketDebuggerUrl

    const MENU_DUMP = `(() => {
      const { Menu } = require('electron')
      const m = Menu.getApplicationMenu()
      if (!m) return { present: false }
      const dump = (items) => items.map((i) => ({
        label: i.label,
        role: i.role ?? null,
        type: i.type,
        accelerator: i.accelerator ?? null,
        // role 项由 Electron 自己挂上 click。它不是 undefined 才说明
        // 「这一项点下去真的有事发生」——只画了标签没接 role 的菜单项
        // 在界面上长得一模一样。
        hasClick: typeof i.click === 'function',
        submenu: i.submenu ? dump(i.submenu.items) : null,
      }))
      return { present: true, top: dump(m.items) }
    })()`

    const menu = mws ? await evalMain(mws, MENU_DUMP) : { present: false }
    console.log(`\n[C] Menu.getApplicationMenu() 读回来:\n${JSON.stringify(menu, null, 2)}`)

    const topItems = menu?.top ?? []
    const topLabels = topItems.map((i) => i.label)
    const findTop = (label) => topItems.find((i) => i.label === label)
    const subs = (label) => (findTop(label)?.submenu ?? [])
    const subLabels = (label) => subs(label).filter((i) => i.type !== 'separator').map((i) => i.label)
    const item = (menuLabel, itemLabel) => subs(menuLabel).find((i) => i.label === itemLabel)
    // 全部标签（含子项），用来抓「还有英文漏网」
    const allLabels = topItems.flatMap((i) => [i.label, ...(i.submenu ?? []).map((s) => s.label)])
    const englishLeft = allLabels.filter((l) => /^[A-Za-z][A-Za-z ]*$/.test(l))

    console.log(`\n[C] 顶级菜单: ${JSON.stringify(topLabels)}`)
    console.log(`[C] 编辑: ${JSON.stringify(subLabels('编辑'))}`)
    console.log(`[C] 视图: ${JSON.stringify(subLabels('视图'))}`)
    console.log(`[C] 窗口: ${JSON.stringify(subLabels('窗口'))}`)
    console.log(`[C] 帮助: ${JSON.stringify(subLabels('帮助'))}`)
    console.log(`[C] 仍是英文的标签: ${JSON.stringify(englishLeft)}`)

    assert('应用菜单真的装上了（Menu.getApplicationMenu() 非空）', menu?.present === true)
    assert('顶级菜单是 文件/编辑/视图/窗口/帮助',
      JSON.stringify(topLabels) === JSON.stringify(['文件', '编辑', '视图', '窗口', '帮助']), topLabels)
    // 只改标签、不改行为：每一项都必须是标准 role —— 快捷键与行为由 role 提供，
    // 自己写 label 而不写 role 的话，菜单会画出来但点了没反应。
    assert('文件 ▸ 退出 保留了 role=quit（走 app.quit()，before-quit 清理链照旧）',
      item('文件', '退出')?.role === 'quit', item('文件', '退出'))
    // role 项的动作由 Electron 挂载；没有 click 就是「画出来但点了没反应」。
    // 注意：这里**不点**它——点下去进程就没了，整个模式会被一起带走。
    // 真正走一遍 app.quit() → before-quit 清理链的是 SYSTEM 模式（托盘 ▸ 退出），
    // 两条路用的是同一个 app.quit()。
    // 注意这一条的**分量**：C5 的判别力自检实测到，连「只写 label、不写 role」的
    // 菜单项，它的 click 也是函数（Electron 会给 MenuItem 挂一个默认的 click）。
    // 也就是说 hasClick 分不出「有 role」和「没 role」，它只证明「这个字段不是空的」。
    // 真正证明「点下去有事发生」的是下面那张 role 表——行为与快捷键都由 role 提供。
    assert('菜单项都挂了 click（注意：这一条分不出有没有 role，见下面 C5 的 role 表）',
      topItems.every((i) => i.submenu === null || i.submenu.every((s) => s.type === 'separator' || s.hasClick === true)),
      topItems.flatMap((i) => (i.submenu ?? []).filter((s) => s.type !== 'separator' && !s.hasClick).map((s) => s.label)))
    assert('编辑 ▸ 复制/粘贴/剪切/全选 的 role 都在（中文标签不是自己画的样子货）',
      ['复制', '粘贴', '剪切', '全选', '撤销', '重做'].every((l) => {
        const it = item('编辑', l)
        return it && typeof it.role === 'string' && it.role.length > 0
      }), subLabels('编辑'))
    assert('编辑 ▸ 复制 的 role 就是 copy、粘贴就是 paste',
      item('编辑', '复制')?.role === 'copy' && item('编辑', '粘贴')?.role === 'paste',
      `${item('编辑', '复制')?.role} / ${item('编辑', '粘贴')?.role}`)
    // Electron 构筑菜单时会把 role 归一成小写（读回来是 'toggledevtools'），
    // 所以这里比的是小写形式——单测那边拿到的是模板原文（camelCase）。
    assert('视图 ▸ 重新加载/开发者工具 保留了 role',
      item('视图', '重新加载')?.role === 'reload'
      && String(item('视图', '开发者工具')?.role).toLowerCase() === 'toggledevtools',
      `${item('视图', '重新加载')?.role} / ${item('视图', '开发者工具')?.role}`)
    assert('窗口 ▸ 最小化/关闭 保留了 role',
      item('窗口', '最小化')?.role === 'minimize' && item('窗口', '关闭')?.role === 'close',
      `${item('窗口', '最小化')?.role} / ${item('窗口', '关闭')?.role}`)
    assert('整棵菜单树里再没有英文标签（默认的 File/Edit/View/… 已被替换掉）',
      englishLeft.length === 0, englishLeft)

    // ---- 1b. C5：accelerator 这个字段证明不了「快捷键保留」，role 表才能 ----
    //
    // 上面的 dump 里带了 `accelerator`，但实测它**一律是 null**——连 Electron
    // 自带的英文默认菜单读回来也是 null。也就是说这个字段对「有没有快捷键」
    // 没有分辨力，拿它当证据等于什么都没测。
    //
    // 所以这里做两件事：
    //   1) 判别力自检：造两个对照项，「只写 label 不写 role」与「label + role」各一个，
    //      把两者的 accelerator / role 都读出来。accelerator 两边都是 null（证明它
    //      确实量不出来），而 role 一个是 null、一个是 'copy'（证明 role 才是
    //      承载行为与快捷键的那个字段）；
    //   2) 五个菜单逐项读回 label→role，与预期表**逐项**比对：漏一项、错一项、
    //      顺序不对、多出项都会红。快捷键由 Electron 按 role 提供，role 表对上
    //      就等于「快捷键按 role 保持原样」——这句话的边界在报告里也写清楚。
    const accelControl = await evalMain(mws, `(() => {
      const { Menu } = require('electron')
      const one = (t) => {
        const i = Menu.buildFromTemplate(t).items[0]
        return { label: i.label, role: i.role ?? null, accelerator: i.accelerator ?? null, hasClick: typeof i.click === 'function' }
      }
      return { labelOnly: one([{ label: '复制' }]), withRole: one([{ label: '复制', role: 'copy' }]) }
    })()`)
    console.log(`\n[C5] accelerator 字段的判别力自检: ${JSON.stringify(accelControl)}`)
    assert('C5：accelerator 读回来是 null —— 只写 label 的与写了 role 的都一样（这个字段量不出快捷键）',
      accelControl?.labelOnly?.accelerator === null && accelControl?.withRole?.accelerator === null,
      accelControl)
    assert('C5（对照）：只写 label 的项没有 role；写了 role 的项 role=copy —— 差别在 role 上',
      accelControl?.labelOnly?.role === null && accelControl?.withRole?.role === 'copy',
      `${accelControl?.labelOnly?.role} / ${accelControl?.withRole?.role}`)
    // 顺带把「hasClick 也不能当证据」量出来：两个对照项的 click 都是函数，
    // 所以「菜单项有 click」这句话既不能证明有 role、也不能证明快捷键在。
    assert('C5（对照）：hasClick 两边都是 true —— 它同样分不出有没有 role（accelerator 与 hasClick 都不是证据）',
      accelControl?.labelOnly?.hasClick === true && accelControl?.withRole?.hasClick === true,
      `${accelControl?.labelOnly?.hasClick} / ${accelControl?.withRole?.hasClick}`)

    // 预期表：顺序即菜单顺序，分隔线不列入（上面 subLabels 已经滤掉）。
    // role 一律按小写比对：Electron 构筑菜单时把 role 归一成小写
    // （模板原文是 toggleDevTools，读回来是 toggledevtools）。
    const EXPECTED_ROLES = [
      ['文件', [['退出', 'quit']]],
      ['编辑', [
        ['撤销', 'undo'], ['重做', 'redo'], ['剪切', 'cut'], ['复制', 'copy'],
        // 读回来是 pasteandmatchstyle：Electron 是把整个 role 串 toLowerCase()
        // （实测），不是只首字母变小写——模板原文是 pasteAndMatchStyle。
        ['粘贴', 'paste'], ['粘贴为纯文本', 'pasteandmatchstyle'], ['删除', 'delete'], ['全选', 'selectall'],
      ]],
      ['视图', [
        ['重新加载', 'reload'], ['强制重新加载', 'forcereload'], ['开发者工具', 'toggledevtools'],
        ['实际大小', 'resetzoom'], ['放大', 'zoomin'], ['缩小', 'zoomout'], ['全屏', 'togglefullscreen'],
      ]],
      ['窗口', [['最小化', 'minimize'], ['关闭', 'close']]],
      ['帮助', [['关于 fnMusic', 'about']]],
    ]
    const roleActual = EXPECTED_ROLES.map(([menuLabel]) => [
      menuLabel,
      subs(menuLabel).filter((i) => i.type !== 'separator').map((i) => [i.label, String(i.role ?? '').toLowerCase()]),
    ])
    const roleMismatch = roleActual
      .map(([menuLabel, actual], i) => ({ menuLabel, actual, expected: EXPECTED_ROLES[i][1] }))
      .filter((r) => JSON.stringify(r.actual) !== JSON.stringify(r.expected))
    console.log(`[C5] 五个菜单的 label→role 逐项读回: ${JSON.stringify(roleMismatch.length ? roleMismatch : '全部与预期表一致')}`)
    assert('C5：五个菜单的 label→role 与预期表逐项一致（没有漏项、没有错 role、没有多余项）',
      roleMismatch.length === 0, roleMismatch)
    assert('C5：全部 19 个菜单项都有非空 role（没有一个「只画标签不接动作」的空壳）',
      roleActual.flatMap(([, items]) => items).every(([, role]) => role.length > 0),
      roleActual.flatMap(([, items]) => items).filter(([, role]) => role.length === 0))
    const roleCount = roleActual.flatMap(([, items]) => items).length
    console.log(`[C5] 菜单项总数（不含分隔线）: ${roleCount}`)
    // 1 + 8 + 7 + 2 + 1（分隔线不列入）——写死这个数是为了让「少了一项」
    // （比如哪天有人删掉「全选」）在行数上就露出来。
    assert('C5：菜单项总数与预期表一致（19 项）', roleCount === 19, roleCount)

    // ---- 2. 宽松大封面的尺寸：全部量出来，不靠肉眼 ----
    // 这一条是「宽松大封面」的全部内容。上一版是行 48px / 封面 36px，
    // 计划要求封面 48–56px，行高跟着封面走。
    const metrics = await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      const head = document.querySelector('.track-row--head')
      const row = rows[0]
      const cover = row.querySelector('img.cover') || row.querySelector('.cover-placeholder')
      const rs = row ? getComputedStyle(row) : null
      const hs = head ? getComputedStyle(head) : null
      const box = (el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } }
      const icon = document.querySelector('.sidebar-item-icon')
      const sidebarItems = [...document.querySelectorAll('.sidebar-item')]
      return {
        rowCount: rows.length,
        rowHeight: row ? Math.round(row.getBoundingClientRect().height) : null,
        rowGap: rs ? rs.rowGap : null,
        // 官方那张表是**固定行高**（48px）而不是靠上下内边距撑开，
        // 所以这里量横向内边距：它决定行内容离行首/行尾有多远。
        rowPadding: rs ? rs.paddingLeft + ' ' + rs.paddingRight : null,
        coverBox: cover ? box(cover) : null,
        coverRadius: cover ? getComputedStyle(cover).borderRadius : null,
        coverFit: cover ? getComputedStyle(cover).objectFit : null,
        headPosition: hs ? hs.position : null,
        headTop: hs ? hs.top : null,
        headBackground: hs ? hs.backgroundColor : null,
        titleFontSize: row ? getComputedStyle(row.querySelector('.track-title-text')).fontSize : null,
        sidebarWidth: Math.round(document.querySelector('.sidebar').getBoundingClientRect().width),
        iconCount: document.querySelectorAll('svg.sidebar-item-icon').length,
        iconsSized: sidebarItems.filter(e => {
          const s = e.querySelector('svg.sidebar-item-icon')
          if (!s) return false
          const b = s.getBoundingClientRect()
          return b.width >= 16 && b.height >= 16
        }).length,
        iconBox: icon ? box(icon) : null,
      }
    })()`)
    console.log(`\n[C] 曲目表 / 侧边栏的实测尺寸:\n${JSON.stringify(metrics, null, 2)}`)

    // 行高钉 48px、封面钉 40px —— 这是**官方值**。Task C 那一版是 72px / 52px
    // 的「宽松大封面」，向官方看齐就是回到紧凑密度：官方靠列（收藏/时长/大小/格式）
    // 与「歌曲」格里的两行文字承载信息，不靠加大行高。
    assert('行高 48px（官方密度）', metrics.rowHeight === 48, metrics.rowHeight)
    assert('封面是 40×40 的方形（官方尺寸）',
      metrics.coverBox !== null && metrics.coverBox.w === metrics.coverBox.h
      && metrics.coverBox.w === 40, metrics.coverBox)
    assert('行横向内边距 16px（内容不贴边）',
      metrics.rowPadding === '16px 16px', metrics.rowPadding)
    assert('表头吸顶（position: sticky, top: 0）',
      metrics.headPosition === 'sticky' && metrics.headTop === '0px', `${metrics.headPosition} ${metrics.headTop}`)
    assert('表头有不透明底色（否则吸顶会与下面的行叠字）',
      metrics.headBackground !== 'rgba(0, 0, 0, 0)' && metrics.headBackground !== 'transparent', metrics.headBackground)
    assert('侧边栏五栏的内联 SVG 图标都真的渲染出来了（有实际尺寸）',
      metrics.iconCount === 5 && metrics.iconsSized === 5, `${metrics.iconCount}/${metrics.iconsSized}`)

    const shotRows = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/taskC-tracks-spacious.png', Buffer.from(shotRows.data, 'base64'))
    console.log('\n截图: probe-output/taskC-tracks-spacious.png（宽松大封面的曲目表）')

    // ---- 3. 当前播放行高亮 ----
    // 双击第 3 行起播，再双击第 6 行，验证高亮**跟着走**而不是两行一起亮。
    const dblclick = (n) => evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      rows[${n}].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return true
    })()`)
    const PLAYING_SNAPSHOT = `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      const norm = rows.find(r => !r.classList.contains('track-row--playing'))
      const cs = (el) => { const s = getComputedStyle(el); return { bg: s.backgroundColor, titleColor: getComputedStyle(el.querySelector('.track-title-text')).color, boxShadow: s.boxShadow } }
      return {
        highlighted: rows.map((r, i) => r.classList.contains('track-row--playing') ? i : null).filter(v => v !== null),
        bars: rows.filter(r => r.querySelector('.playing-bars')).length,
        playerTitle: document.querySelector('.player-title')?.textContent.trim() ?? null,
        playing: cs(rows[rows.findIndex(r => r.classList.contains('track-row--playing'))] ?? rows[0]),
        normal: norm ? cs(norm) : null,
        highlightedTitle: (() => {
          const r = rows.find(x => x.classList.contains('track-row--playing'))
          return r ? r.querySelector('.track-title-text').textContent.trim() : null
        })(),
      }
    })()`

    await dblclick(2)
    const playingShown = await waitFor(ws, `document.querySelector('.track-row--playing') !== null`, 12_000)
    const play1 = await evaluate(ws, PLAYING_SNAPSHOT)
    console.log(`\n[C] 双击第 3 行之后:\n${JSON.stringify(play1, null, 2)}`)

    assert('双击一行后那一行高亮（.track-row--playing）', playingShown === true && play1.highlighted.length === 1, play1.highlighted)
    assert('高亮的是被双击的那一行（下标 2），且标题与播放栏一致',
      play1.highlighted[0] === 2 && play1.highlightedTitle === play1.playerTitle,
      `${play1.highlighted} / ${play1.highlightedTitle} vs ${play1.playerTitle}`)
    assert('当前播放行的底色与普通行**不同**（是可见的区分，不只是多一个类名）',
      play1.normal !== null && play1.playing.bg !== play1.normal.bg,
      `${play1.playing.bg} vs ${play1.normal.bg}`)
    assert('当前播放行有播放指示条（.playing-bars，内联元素，无新依赖）',
      play1.bars === 1, play1.bars)

    const shotPlaying = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/taskC-playing-row.png', Buffer.from(shotPlaying.data, 'base64'))
    console.log('截图: probe-output/taskC-playing-row.png（当前播放行高亮）')

    await dblclick(5)
    const moved = await waitFor(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      return rows[5] && rows[5].classList.contains('track-row--playing') && !rows[2].classList.contains('track-row--playing')
    })()`, 12_000)
    const play2 = await evaluate(ws, PLAYING_SNAPSHOT)
    assert('换一首之后高亮跟着走（同一时刻只有一行高亮）',
      moved === true && play2.highlighted.length === 1 && play2.highlighted[0] === 5, play2.highlighted)

    // ---- 3b. 行热区：整行都是双击起播的靶子，而且比上一版更高 ----
    // 表现层最容易悄悄弄坏的就是这个：封面变大、加了指示条之后，
    // 如果哪一层把双击挡在了子元素上，用户就得正好点到标题文字才行。
    // 这里**故意点最右边那格**（时长），证明命中的是整行。
    await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      rows[7].querySelector('.col-duration').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return true
    })()`)
    const fromFarCell = await waitFor(ws, `document.querySelector('.player-title')?.textContent.trim() === '测试曲目 0008'`, 12_000)
    const hitBox = await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      const r = rows[7].getBoundingClientRect()
      return {
        w: Math.round(r.width), h: Math.round(r.height),
        highlighted: rows.map((x, i) => x.classList.contains('track-row--playing') ? i : null).filter((v) => v !== null),
      }
    })()`)
    console.log(`\n[C] 双击最右边的「时长」格之后: ${JSON.stringify(hitBox)}`)
    assert('整行都是双击热区（点最右边的「时长」格也能起播）',
      fromFarCell === true && hitBox.highlighted.length === 1 && hitBox.highlighted[0] === 7, hitBox.highlighted)
    // 行高跟着官方回到 48px（Task C 那版是 72px）。这条钉的是「整行都是热区」
    // 这件事本身：高度必须等于真实行高、宽度必须等于整行宽，点最右边的格子也算数。
    assert(`行热区是整行宽 × ${hitBox.h}px（行高 48px，整行都是双击靶子）`,
      hitBox.h === 48 && hitBox.w > 400, `${hitBox.w}×${hitBox.h}`)

    // ---- 3c. C1：高亮在「翻页追加」与「切走再切回」之后必须还在 ----
    //
    // 评审现场（C1）：双击第 3 行起播 → 滚到底让第 2 页追加进来 → 高亮没了，
    // 歌还在放、第 3 行也还在 DOM 里。原因是最初的判据用**数组引用**
    // （`s.queue === items`），而两条最常见的路径都会换掉那个引用：
    //   · 翻页追加：pagedList 拼的是 `[...旧 items, ...新页]`，一个新数组；
    //   · 分区切换：TrackList 卸载，切回来时 load(1) 从 IPC 取回一批新对象。
    // 原来的覆盖只在双击之后立刻查一次，两条路都漏掉了——这一段就是补的那两条。
    const rowIndexes = () => evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      return { rowCount: rows.length, highlighted: rows.map((r, i) => r.classList.contains('track-row--playing') ? i : null).filter((v) => v !== null) }
    })()`)

    await dblclick(2)
    const row3Playing = await waitFor(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      return rows[2] !== undefined && rows[2].classList.contains('track-row--playing')
    })()`, 12_000)
    const beforeAppend = await evaluate(ws, PLAYING_SNAPSHOT)
    console.log(`\n[C1] 双击第 3 行、翻页之前: ${JSON.stringify({ highlighted: beforeAppend.highlighted, playerTitle: beforeAppend.playerTitle })}`)
    assert('C1 前置：双击第 3 行后高亮在第 3 行（下标 2），且播放栏是同一首',
      row3Playing === true && beforeAppend.highlighted.length === 1 && beforeAppend.highlighted[0] === 2
      && beforeAppend.highlightedTitle === beforeAppend.playerTitle,
      `${beforeAppend.highlighted} / ${beforeAppend.highlightedTitle} vs ${beforeAppend.playerTitle}`)

    // 滚到底 → 第 2 页追加（100 → 200 行）。追加会把 items 换成**新数组**。
    const rowsBeforeAppend = (await rowIndexes()).rowCount
    await scrollToBottom(ws)
    const appended = await waitFor(ws,
      `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE * 2}`, 15_000)
    const afterAppend = await evaluate(ws, PLAYING_SNAPSHOT)
    const appendedRows = await rowIndexes()
    console.log(`\n[C1] 翻页追加之后（${rowsBeforeAppend} → ${appendedRows.rowCount} 行，页码 ${JSON.stringify(seen.trackPages)}）: ${JSON.stringify({ highlighted: appendedRows.highlighted, title: afterAppend.highlightedTitle })}`)
    assert('C1 前置：第 2 页确实追加进来了（100 → 200 行）',
      appended === true && appendedRows.rowCount === PAGE_SIZE * 2, appendedRows.rowCount)
    assert('C1：翻页追加之后高亮仍在第 3 行（数组引用换了，行没换）',
      appendedRows.highlighted.length === 1 && appendedRows.highlighted[0] === 2, appendedRows.highlighted)
    assert('C1：追加之后点亮的仍是还在放的那一首（标题与播放栏一致），追加进来的新行没有被误点亮',
      afterAppend.highlightedTitle === beforeAppend.highlightedTitle
      && afterAppend.playerTitle === beforeAppend.highlightedTitle,
      `${afterAppend.highlightedTitle} / ${afterAppend.playerTitle}`)

    // 滚回顶部再截一张：刚才停在列表底部，第 3 行不在画面里。
    // 顺带证明「滚回来之后高亮还在」——用户回头去看那一行，看到的就是证据。
    await evaluate(ws, `(() => { document.querySelector('.content-area').scrollTop = 0; return true })()`)
    await sleep(300)
    const backAtTop = await rowIndexes()
    assert('C1：滚回顶部之后高亮仍在第 3 行（截图就是这一帧）',
      backAtTop.highlighted.length === 1 && backAtTop.highlighted[0] === 2, backAtTop.highlighted)
    const shotAfterAppend = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/taskC-playing-after-append.png', Buffer.from(shotAfterAppend.data, 'base64'))
    console.log('截图: probe-output/taskC-playing-after-append.png（翻页追加之后，第 3 行仍在放、仍点亮）')

    // 分区切换：切到专辑（TrackList 卸载），再切回「全部曲目」。
    // 切回来时 effect 重新 load(1)，store 从 IPC 拿回的是**一批新对象**
    // ——结构化克隆的必然结果，对象身份在这里也断。
    await clickNav(ws, '专辑')
    const albumsUp = await waitFor(ws, `document.querySelectorAll('.album-card').length === ${TOTAL_ALBUMS}`, 15_000)
    const unmounted = await evaluate(ws, `document.querySelectorAll('.track-row').length === 0`)
    await clickNav(ws, '全部曲目')
    // 等到重新取回的第 1 页落地：行数从「追加后的 200」回到 PAGE_SIZE，
    // 且首行是第 1 首——那一刻比的就是新对象了。
    const reloaded = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}
      && document.querySelector('.track-title-text')?.textContent.trim() === '测试曲目 0001'`, 15_000)
    const afterSwitch = await evaluate(ws, PLAYING_SNAPSHOT)
    const switchedRows = await rowIndexes()
    console.log(`\n[C1] 切到专辑再切回之后（重新取回第 1 页，行数 ${switchedRows.rowCount}）: ${JSON.stringify({ highlighted: switchedRows.highlighted, title: afterSwitch.highlightedTitle })}`)
    assert('C1 前置：切到专辑后曲目表真的卸载了（不是被藏起来）', albumsUp === true && unmounted === true, `${albumsUp} / ${unmounted}`)
    assert('C1 前置：切回「全部曲目」后重新取回了第 1 页（100 行、首行是第 1 首）', reloaded === true)
    assert('C1：切走再切回之后高亮仍在第 3 行（列表被重新取回、对象全是新的）',
      switchedRows.highlighted.length === 1 && switchedRows.highlighted[0] === 2, switchedRows.highlighted)
    assert('C1：切回来之后点亮的那一行就是还在放的那一首',
      afterSwitch.highlightedTitle === afterSwitch.playerTitle
      && afterSwitch.highlightedTitle === beforeAppend.highlightedTitle,
      `${afterSwitch.highlightedTitle} / ${afterSwitch.playerTitle}`)
    const shotAfterSwitch = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/taskC-playing-after-switch.png', Buffer.from(shotAfterSwitch.data, 'base64'))
    console.log('截图: probe-output/taskC-playing-after-switch.png（切走再切回之后仍然点亮）')

    // ---- 4. 表头吸顶的实测：滚下去之后它还在视口顶部 ----
    const scrollProbe = await evaluate(ws, `(() => {
      const a = document.querySelector('.content-area')
      a.scrollTop = 400
      const head = document.querySelector('.track-row--head')
      const hr = head.getBoundingClientRect()
      const ar = a.getBoundingClientRect()
      return {
        scrollTop: Math.round(a.scrollTop),
        headTopInViewport: Math.round(hr.top),
        areaTopInViewport: Math.round(ar.top),
        delta: Math.round(hr.top - ar.top),
      }
    })()`)
    console.log(`\n[C] 滚到 400 之后的表头位置: ${JSON.stringify(scrollProbe)}`)
    assert('滚动 400px 后表头仍贴在滚动容器顶部（delta 为 0）',
      scrollProbe.scrollTop > 0 && Math.abs(scrollProbe.delta) <= 1, scrollProbe.delta)

    await evaluate(ws, `(() => { document.querySelector('.content-area').scrollTop = 0; return true })()`)

    // ---- 5. 「加载中」这一态（人为拉长一个请求才抓得住） ----
    delayListPath = '/music/api/v1/play-history/list'
    delayListMs = 1500
    // 先把要延迟多久记下来：mock 那侧一收到请求就会把 delayListMs 清零，
    // 后面再读它只会打印出 0ms。
    const intendedDelay = delayListMs
    await clickNav(ws, '播放历史')
    const loadingSeen = await waitFor(ws, `document.querySelector('.view-loading') !== null`, 5000)
    const loadingShot = await evaluate(ws, `(() => {
      const el = document.querySelector('.view-loading')
      if (!el) return null
      const s = getComputedStyle(el)
      return {
        text: el.textContent.trim(),
        spinner: !!el.querySelector('.spinner'),
        padding: s.paddingTop,
        textAlign: s.textAlign ?? null,
      }
    })()`)
    console.log(`\n[C] 「加载中」现场（这一页被人为延迟了 ${intendedDelay}ms；mock 实际延迟了 ${seen.delayedList} 次）:\n${JSON.stringify(loadingShot, null, 2)}`)
    assert('C：列表在途时确实渲染「加载中」态', loadingSeen === true && loadingShot !== null, loadingShot)
    assert('C：加载态里有真的加载指示器（.spinner），不是干巴巴一行字',
      loadingShot?.spinner === true, loadingShot?.spinner)
    if (loadingSeen) {
      const shotLoading = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
      writeFileSync('probe-output/taskC-loading.png', Buffer.from(shotLoading.data, 'base64'))
      console.log('截图: probe-output/taskC-loading.png（加载态）')
    }
    const historyReady = await waitFor(ws,
      `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}
       && document.querySelector('.track-title-text')?.textContent.trim() === '历史曲目 0001'`, 15_000)
    assert(`C：延迟结束后历史第 1 页照常渲染（${PAGE_SIZE} 行）`, historyReady === true)

    // ---- 6. 无限滚动在新行高下仍然成立 ----
    await scrollToBottom(ws)
    const grewWithNewRows = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${TOTAL_HISTORY}`, 15_000)
    const hisAfter = await evaluate(ws, TRACK_LIST_SNAPSHOT)
    console.log(`\n[C] 滚到底之后的历史列表: rows=${hisAfter.rowCount} page=${JSON.stringify(seen.historyPages)}`)
    assert(`C：行被撑高之后滚到底照样自动取下一页（共 ${TOTAL_HISTORY} 行）`,
      grewWithNewRows === true && hisAfter.rowCount === TOTAL_HISTORY, hisAfter.rowCount)
    assert('C：页码序列为 [1,2]（无限滚动机制未变）', JSON.stringify(seen.historyPages) === '[1,2]', seen.historyPages)
    assert('C：DOM 里仍然没有「加载更多」控件',
      hisAfter.loadMoreControls === 0 && hisAfter.sentinelPresent === true, `${hisAfter.loadMoreControls}/${hisAfter.sentinelPresent}`)

    // ---- 7. 吸顶错误提示条在新样式下仍然吸得住、够得着 ----
    // 这是 B2 的现场，也是这一版最容易弄坏的东西：表格行变高、表头刚加上
    // position:sticky，任何一个 z-index 写错都会把提示条压到后面去。
    failFavPage = 2
    await clickNav(ws, '我的收藏')
    const favReady = await waitFor(ws,
      `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}
       && document.querySelector('.track-title-text')?.textContent.trim() === '收藏曲目 0001'`, 15_000)
    assert(`C：收藏页渲染 ${PAGE_SIZE} 行（前置）`, favReady === true)
    await scrollToBottom(ws)
    const bannerUp = await waitFor(ws, `document.querySelector('.view-error-banner') !== null`, 12_000)
    const banner = await evaluate(ws, TRACK_LIST_SNAPSHOT)
    console.log(`\n[C] 收藏第 2 页失败、停在底部时的提示条:\n${JSON.stringify({
      rowCount: banner.rowCount, banner: banner.banner, position: banner.bannerPosition,
      inViewport: banner.bannerInViewport, retryDisabled: banner.retryDisabled,
      headerSticky: metrics.headPosition,
    }, null, 2)}`)

    assert(`C：第 2 页失败后已加载的 ${PAGE_SIZE} 行仍在（没被错误屏替换）`, banner.rowCount === PAGE_SIZE, banner.rowCount)
    assert('C：错误降级成行内提示条而不是整屏错误',
      bannerUp === true && banner.fullScreenError === null && banner.banner?.startsWith('加载失败：') === true, banner.banner)
    assert('C：提示条仍是 sticky、且此刻就在视口里（用户够得着重试）',
      banner.bannerPosition === 'sticky' && banner.bannerInViewport === true,
      `${banner.bannerPosition} / ${banner.bannerInViewport}`)
    assert('C：提示条里的「重试」可点', banner.retryPresent === true && banner.retryDisabled === false, banner.retryDisabled)

    // z-index 的实测：提示条必须画在吸顶表头**之上**，否则「重试」会被表头盖住。
    const bannerOnTop = await evaluate(ws, `(() => {
      const b = document.querySelector('.view-error-banner')
      const h = document.querySelector('.track-row--head')
      if (!b || !h) return null
      const r = b.getBoundingClientRect()
      const hit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2))
      return { hitClass: hit ? hit.className : null, insideBanner: !!(hit && hit.closest('.view-error-banner')) }
    })()`)
    console.log(`[C] 提示条中心点上命中测试: ${JSON.stringify(bannerOnTop)}`)
    assert('C：提示条中心点上命中的是提示条自己（没有被吸顶表头压住）',
      bannerOnTop?.insideBanner === true, bannerOnTop)

    const shotBanner = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/taskC-banner-sticky.png', Buffer.from(shotBanner.data, 'base64'))
    console.log('截图: probe-output/taskC-banner-sticky.png（停在底部：行还在、提示条吸顶）')

    failFavPage = 0
    const favCallsBeforeRetry = seen.favoriteList
    await evaluate(ws, `document.querySelector('.retry').click(); true`)
    // 重试打的是失败的第 2 页 → 100 + 100 = 200 行。**不是** 250：
    // 追加进来的 100 行把内容撑高，哨兵已经不在视口里了，第 3 页要等用户
    // 再滚到底才会取——这正是「到底才加载」该有的样子。
    const favRecovered = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE * 2}`, 15_000)
    const favAfter = await evaluate(ws, TRACK_LIST_SNAPSHOT)
    console.log(`\n[C] 收藏重试之后: rows=${favAfter.rowCount} page=${JSON.stringify(seen.favoritePages)}`)
    assert(`C：重试补上失败的第 2 页（${PAGE_SIZE * 2} 行，页码序列 [1,2,2]）`,
      favRecovered === true && favAfter.rowCount === PAGE_SIZE * 2
      && JSON.stringify(seen.favoritePages) === '[1,2,2]',
      `${favAfter.rowCount} / ${JSON.stringify(seen.favoritePages)}`)
    assert('C：重试成功后提示条消失、错误槽清空', favAfter.banner === null && favAfter.fullScreenError === null, favAfter.banner)
    assert('C：重试只发了这一次请求（没连带重发别的页）', seen.favoriteList === favCallsBeforeRetry + 1, seen.favoriteList - favCallsBeforeRetry)

    // 再滚到底：第 3 页（250 = 100 + 100 + 50，末页不满）应当自动补上。
    await scrollToBottom(ws)
    const favDone = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${TOTAL_FAVORITES}`, 15_000)
    const favFinal = await evaluate(ws, TRACK_LIST_SNAPSHOT)
    console.log(`[C] 滚到底之后: rows=${favFinal.rowCount} last=${favFinal.lastTitle} page=${JSON.stringify(seen.favoritePages)}`)
    assert(`C：再滚到底自动补齐末页（共 ${TOTAL_FAVORITES} 行，末行「收藏曲目 0${TOTAL_FAVORITES}」）`,
      favDone === true && favFinal.rowCount === TOTAL_FAVORITES && favFinal.lastTitle === `收藏曲目 0${TOTAL_FAVORITES}`,
      `${favFinal.rowCount} / ${favFinal.lastTitle}`)
    assert('C：页码序列为 [1,2,2,3]（重试没打乱分页）',
      JSON.stringify(seen.favoritePages) === '[1,2,2,3]', seen.favoritePages)

    // ---- 8. 空状态 ----
    emptyAlbums = true
    await clickNav(ws, '专辑')
    const emptyShown = await waitFor(ws, `document.querySelector('.view-empty') !== null`, 12_000)
    const emptyStyle = await evaluate(ws, `(() => {
      const el = document.querySelector('.view-empty')
      if (!el) return null
      const s = getComputedStyle(el)
      return {
        text: el.textContent.trim(),
        padding: s.paddingTop,
        fontSize: s.fontSize,
        color: s.color,
        hasIcon: !!el.querySelector('svg'),
        box: (() => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })(),
      }
    })()`)
    console.log(`\n[C] 空状态（/album/list 成功但返回空）:\n${JSON.stringify(emptyStyle, null, 2)}`)
    assert('C：空状态文案仍在（加载完但为空 ≠ 加载中）', emptyShown === true && emptyStyle?.text === '暂无专辑', emptyStyle?.text)
    assert('C：空状态是有排版的块（有内边距、不是贴着表头的一行灰字）',
      emptyStyle !== null && parseFloat(emptyStyle.padding) >= 16,
      `${emptyStyle?.padding} / ${emptyStyle?.box?.h}px 高`)
    const shotEmpty = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/taskC-empty.png', Buffer.from(shotEmpty.data, 'base64'))
    console.log('截图: probe-output/taskC-empty.png（空状态）')
    emptyAlbums = false

    await finishMode(`Task C：应用菜单已汉化（${topLabels.join('/')}，role 保留）、原始网络错误码附中文与码、行高 ${metrics.rowHeight}px / 封面 ${metrics.coverBox?.w}px、当前播放行高亮、侧边栏图标、表头吸顶，且吸顶提示条与无限滚动未回归`)
  }

  // ======================================================================
  // Task 12：播放引擎 / 进度条 / 底部播放栏
  //
  // 这一节的重头戏是**拖动进度条必须另发一次 Range 请求**。
  // 它是 Task 6 那个本地代理存在的全部理由，也是最容易被静默破坏的性质：
  // 代理一旦把 Range 头丢掉、或者把 206 降级成 200，进度条看上去照常动，
  // 实际却在从 0 重新下载整个文件——只有 mock 这一侧的请求序列看得见。
  // ======================================================================
  if (PLAYER) {
    const rowsReady = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`播放验证前置：曲目表渲染 ${PAGE_SIZE} 行`, rowsReady === true)
    assert('双击之前没有播放栏', (await evaluate(ws, `document.querySelector('.player-bar') === null`)) === true)

    // 引擎的 <audio> 元素不在 DOM 里（new Audio() 不挂载），从外面看不见它。
    // 包一层 window.Audio，把造出来的元素收进 __audioEls：音量、currentTime、
    // 以及「引擎是不是每次渲染都重建元素」都靠它来查。只在这条验证路径里包。
    // 引擎的 <audio> 不在 DOM 里（new Audio() 不挂载），包一层 window.Audio
    // 才看得见音量、currentTime 与「引擎是不是每次渲染都重建元素」。见 patchAudioEls。
    const patched = await patchAudioEls(ws)
    assert('能把渲染进程的 window.Audio / HTMLMediaElement.load 包一层（否则元素与换源都无从观察）', patched === true, patched)

    // 播放中画面一直在重绘（进度条每 250ms 动一次），截图偶尔会超过 cdp() 默认的 20 秒。
    // 这是抓图超时，不是断言失败——给足时间，别让它把整轮验证带走。
    const shot = async (name) => {
      const r = await cdp(ws, 'Page.captureScreenshot', { format: 'png' }, 60_000)
      writeFileSync(`probe-output/${name}.png`, Buffer.from(r.data, 'base64'))
      console.log(`\n截图: probe-output/${name}.png`)
    }

    /** 播放栏 + 音频元素的合并快照 */
    const PLAYER_SNAPSHOT = `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const bar = document.querySelector('.player-bar')
      const fill = document.querySelector('.seekbar-fill')
      const el = window.__audioEls && window.__audioEls[0]
      const rail = document.querySelector('.seekbar')
      return {
        barPresent: !!bar,
        title: text(document.querySelector('.player-title')),
        titleAttr: document.querySelector('.player-title')?.getAttribute('title') ?? null,
        artist: text(document.querySelector('.player-artist')),
        times: [...document.querySelectorAll('.player-time')].map(e => e.textContent.trim()),
        playLabel: document.querySelector('.player-play')?.getAttribute('aria-label') ?? null,
        fillPct: fill ? fill.style.width : null,
        thumbLeft: document.querySelector('.seekbar-thumb')?.style.left ?? null,
        error: text(document.querySelector('.player-error')),
        volSliderValue: document.querySelector('.player-right input[type=range]')?.value ?? null,
        barHeight: bar ? Math.round(bar.getBoundingClientRect().height) : null,
        barTop: bar ? Math.round(bar.getBoundingClientRect().top) : null,
        barBorderTop: bar ? getComputedStyle(bar).borderTopWidth : null,
        barGrid: bar ? getComputedStyle(bar).gridTemplateColumns : null,
        /* 登出之后内容区已经卸载，快照必须还能拍——不能对着 null 取样式 */
        contentOverflowY: (() => {
          const a = document.querySelector('.content-area')
          return a ? getComputedStyle(a).overflowY : null
        })(),
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
        audioCount: window.__audioEls ? window.__audioEls.length : -1,
        /* 进度条的键盘可达性（R5）：role / tabIndex / aria-* 全在这里 */
        rail: rail ? {
          role: rail.getAttribute('role'),
          tabIndex: rail.tabIndex,
          ariaLabel: rail.getAttribute('aria-label'),
          ariaValueNow: rail.getAttribute('aria-valuenow'),
          ariaValueMax: rail.getAttribute('aria-valuemax'),
          ariaValueText: rail.getAttribute('aria-valuetext'),
          focused: document.activeElement === rail,
          outline: getComputedStyle(rail).outlineStyle + ' ' + getComputedStyle(rail).outlineWidth,
        } : null,
        audio: el ? {
          src: el.src,
          /* 属性的读写分开：失败落地时引擎是 removeAttribute('src') 清源，
             只看 el.src 会被解析成文档地址而看不出「源已经不在了」 */
          srcAttr: el.getAttribute('src'),
          currentTime: Math.round(el.currentTime * 1000) / 1000,
          duration: Number.isFinite(el.duration) ? Math.round(el.duration * 1000) / 1000 : null,
          volume: el.volume,
          paused: el.paused,
          ended: el.ended,
          /* 已缓冲到哪一秒：判断「还在响」到底是靠缓冲还是靠新请求 */
          bufferedEnd: el.buffered.length ? Math.round(el.buffered.end(el.buffered.length - 1) * 1000) / 1000 : null,
          readyState: el.readyState,
          errorCode: el.error ? el.error.code : null,
        } : null,
        coverPlaceholder: !!document.querySelector('.player-track .cover-placeholder'),
        storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
      }
    })()`

    // ---- 1. 双击第 1 行 → 播放栏出现、标题/歌手正确、真的开始播 ----
    // track-guid-1 是 30 分钟静音 PCM：足够长，缓冲里不可能装着拖动目标处的那一帧。
    await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      rows[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return true
    })()`)

    const barShown = await waitFor(ws, `document.querySelector('.player-bar') !== null`, 10_000)
    const playing = await waitFor(ws, `window.__audioEls[0] && window.__audioEls[0].currentTime > 0.3`, 15_000)
    const p1 = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] 双击第 1 行后的播放栏快照:\n${JSON.stringify(p1, null, 2)}`)
    console.log(`mock 此时收到的 /track/stream: ${JSON.stringify(seen.streamRequests)}`)

    console.log('\n[T12] 断言（双击起播）:')
    assert('双击曲目行后出现底部播放栏', barShown === true && p1.barPresent === true)
    assert('播放栏标题是第 1 首', p1.title === '测试曲目 0001', p1.title)
    assert('标题带 title（长名截断后仍可读）', p1.titleAttr === '测试曲目 0001', p1.titleAttr)
    assert('播放栏歌手正确（单艺术家）', p1.artist === '歌手丙', p1.artist)
    assert('音频真的在走（currentTime 已超过 0.3s）', playing === true, p1.audio?.currentTime)
    assert('引擎拿到了时长（进度条可拖的前提）', p1.audio?.duration !== null && p1.audio.duration > 60, p1.audio?.duration)
    assert('播放中（元素未暂停、按钮变成「暂停」）', p1.audio?.paused === false && p1.playLabel === '暂停', `${p1.audio?.paused}/${p1.playLabel}`)
    assert('音频地址走本地代理（127.0.0.1 的 /stream/，不是 mock 服务端）',
      (() => {
        if (typeof p1.audio?.src !== 'string') return false
        const u = new URL(p1.audio.src)
        return u.hostname === '127.0.0.1' && u.origin !== mockOrigin && u.pathname.startsWith('/stream/')
      })(), p1.audio?.src)
    assert('mock 侧确实收到了流请求，且带 music-token（代理注入了凭据）',
      seen.streamRequests.length > 0 && seen.streamRequests[0].cookie?.includes('music-token') === true,
      seen.streamRequests[0]?.cookie)
    assert('首次流请求带 Range，且 mock 回的是 206 + Content-Range',
      seen.streamRequests[0]?.range !== null
      && seen.streamServed[0]?.status === 206
      && seen.streamServed[0]?.range !== null,
      seen.streamServed[0])
    // 播放栏不再是通栏的实底条，而是**浮在内容上方的玻璃胶囊**（官方那样）：
    // 高 68px、全圆角、blur。它仍然有边框（玻璃胶囊的描边），只是四条边都有，
    // 所以这里只断言「有边框」，不再断言「有上边框」。
    assert('播放栏是 68px 高的浮动玻璃胶囊、有描边',
      p1.barHeight === 68 && parseFloat(p1.barBorderTop) > 0, `${p1.barHeight}/${p1.barBorderTop}`)
    assert('内容区仍可滚动（播放栏没有把布局挤坏）', p1.contentOverflowY === 'auto' && p1.horizontalOverflow === false, p1.contentOverflowY)
    assert('引擎只有一个 <audio> 元素（没有被 React 渲染反复重建）', p1.audioCount === 1, p1.audioCount)
    assert('渲染进程 localStorage / sessionStorage 为空', p1.storageKeys === 0, p1.storageKeys)

    mkdirSync('probe-output', { recursive: true })
    await shot('player-bar')

    // ---- 2. 进度条随播放前进 ----
    const pctOf = (s) => (s === null || s === undefined ? null : Number(String(s).replace('%', '')))
    const firstFill = pctOf(p1.fillPct) ?? 0
    const advanced = await waitFor(ws, `(() => {
      const f = document.querySelector('.seekbar-fill')
      return !!f && parseFloat(f.style.width) > ${firstFill}
    })()`, 10_000)
    const p2 = await evaluate(ws, PLAYER_SNAPSHOT)
    // 左侧时间是整秒显示的，起播 0.4 秒时它还是 0:00；等它真的翻到 1 秒再断言，
    // 否则「时间在走」这条会变成一个假的失败。
    const timeAdvanced = await waitFor(ws, `(() => {
      const t = document.querySelector('.player-time')
      return !!t && t.textContent.trim() !== '0:00'
    })()`, 10_000)
    const p2b = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] 进度条: ${p1.fillPct} → ${p2b.fillPct}，时间显示 ${JSON.stringify(p1.times)} → ${JSON.stringify(p2b.times)}`)

    console.log('\n[T12] 断言（进度条前进）:')
    assert('进度条填充宽度随播放增长（不是钉死在 0）', advanced === true && pctOf(p2.fillPct) > firstFill, `${p1.fillPct} → ${p2.fillPct}`)
    assert('左侧时间在走（m:ss 格式）', timeAdvanced === true && p2b.times[0] !== p1.times[0] && /^\d+:\d{2}$/.test(p2b.times[0]), `${p1.times[0]} → ${p2b.times[0]}`)
    assert('右侧显示总时长（30:00）', p2b.times[1] === '30:00', p2b.times[1])

    // ---- 3. 拖动进度条 → 必须另发一次带新起点的 Range 请求（本节的关键验收） ----
    const railBox = await evaluate(ws, `(() => {
      const r = document.querySelector('.seekbar').getBoundingClientRect()
      return { left: r.left, y: r.top + r.height / 2, width: r.width }
    })()`)
    const requestsBeforeSeek = seen.streamRequests.length
    const fromX = railBox.left + railBox.width * 0.2
    const toX = railBox.left + railBox.width * 0.6
    console.log(`\n[T12] 拖动进度条: 从 x=${Math.round(fromX)} 拖到 x=${Math.round(toX)}（轨道 ${Math.round(railBox.left)}..${Math.round(railBox.left + railBox.width)}，约 20% → 60%）`)

    await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: fromX, y: railBox.y, button: 'left', buttons: 1, clickCount: 1 })
    await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: fromX + (toX - fromX) / 2, y: railBox.y, button: 'left', buttons: 1 })
    await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: toX, y: railBox.y, button: 'left', buttons: 1 })
    await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: toX, y: railBox.y, button: 'left', buttons: 0, clickCount: 1 })

    const newRangeRequest = await waitForMock(() => seen.streamRequests.length > requestsBeforeSeek, 15_000)
    await sleep(500)
    const p3 = await evaluate(ws, PLAYER_SNAPSHOT)
    const seekRequests = seen.streamRequests.slice(requestsBeforeSeek)
    const seekServed = seen.streamServed.slice(requestsBeforeSeek)
    const expectedStart = Math.round(railBox.width > 0 ? 0.6 * (p3.audio?.duration ?? 0) * WAV_DATA_BYTES_PER_SEC : 0)

    console.log(`\n[T12] 拖动后 mock 新收到的 /track/stream 请求（共 ${seekRequests.length} 条）:`)
    seekRequests.forEach((r, i) => console.log(`  #${i + 1} guid=${r.guid} Range=${r.range ?? '（无）'}`))
    console.log(`[T12] mock 为新请求回的响应: ${JSON.stringify(seekServed.map((s) => ({ status: s.status, start: s.start, end: s.end, total: s.total })))}`)
    console.log(`[T12] 拖动落点约在总长的 60% ≈ 字节 ${expectedStart}（30 分钟 × 176400 B/s × 0.6）`)
    console.log(`[T12] 拖动后的播放状态: ${JSON.stringify({ fillPct: p3.fillPct, times: p3.times, currentTime: p3.audio?.currentTime, duration: p3.audio?.duration })}`)

    // R9：判定「不是重新下载」只有两条承重证据——mock 记下的 Range 头，
    // 以及 <audio> 的 currentTime。**不能**去断言 mock 回了 206 还是 200：
    // 那是 mock 自己按收到的请求决定的事，断言它等于同义反复。
    //
    // 而且查找器不能再「忽略 bytes=0-」：只挑一条起点 > 0 的请求，
    // 会把「既重新下载、又照常 seek」的实现放过去——那个实现在
    // 「拖进度条不重新下载」这件事上是错的，却照样能过。所以反过来断言
    // seek 窗口里【不存在】bytes=0-。
    const rangeStart = (r) => {
      const m = /^bytes=(\d+)-/.exec((r.range ?? '').trim())
      return m ? Number(m[1]) : null
    }
    const isReDownload = (r) => (r.range ?? '').trim().startsWith('bytes=0-')
    const reDownloads = seekRequests.filter(isReDownload)
    const rangedSeek = seekRequests.find((r) => (rangeStart(r) ?? 0) > 0)
    const seekStart = rangedSeek ? rangeStart(rangedSeek) : null
    // 播放头折算成字节（WAV 是 CBR：44 字节头 + 秒数 × 176400）
    const playedByte = p3.audio ? 44 + p3.audio.currentTime * WAV_DATA_BYTES_PER_SEC : null

    console.log('\n[T12] 断言（拖进度条必须另发 Range 请求）:')
    assert('拖动后 mock 确实收到了【新的】/track/stream 请求', newRangeRequest === true && seekRequests.length > 0, seekRequests)
    assert('新请求带 Range 头（不是无 Range 的全量重下）', rangedSeek !== undefined, seekRequests.map((r) => r.range))
    assert('R9：seek 窗口里没有 bytes=0-（拖动后的请求不是从头重新下载）',
      reDownloads.length === 0, reDownloads.map((r) => r.range))
    assert('R9：Range 起点与 <audio>.currentTime 指向同一处（两条承重证据互证）',
      seekStart !== null && playedByte !== null && Math.abs(playedByte - seekStart) < 2 * WAV_DATA_BYTES_PER_SEC,
      `Range 起点 ${seekStart} vs 播放头折算 ${Math.round(playedByte)}（差 ${Math.round(playedByte - seekStart)} 字节）`)
    assert('新 Range 的起点是拖动落点附近（不是又从头开始）',
      seekStart !== null && seekStart > 0.3 * expectedStart && seekStart < 1.5 * expectedStart,
      `Range 起点 ${seekStart} vs 期望 ≈ ${expectedStart}`)
    assert('拖动后播放头真的跳到了目标处（不是慢慢播过去的）',
      (p3.audio?.currentTime ?? 0) > 0.3 * (p3.audio?.duration ?? 0), `${p3.audio?.currentTime} / ${p3.audio?.duration}`)
    assert('拖动后进度条填充过半（UI 与播放头一致）', pctOf(p3.fillPct) > 50, p3.fillPct)
    assert('拖动过程中没有报错', p3.error === null, p3.error)

    // ---- R9 判别力自检 ----
    // 用【真实跑出来的请求】拼出「既重新下载、又照常 seek」的实现，看两条
    // 写法各自怎么判：旧写法（找一条起点 > 0 的、忽略 bytes=0-）会放过它，
    // 新写法必须拒绝它。同时确认新写法不是一味拒绝——真实的拖动窗口它要接受。
    const loadWindow = seen.streamRequests.slice(0, requestsBeforeSeek)
    const oldAccepts = (w) => w.some((r) => (rangeStart(r) ?? 0) > 0)
    const newAccepts = (w) => w.length > 0 && w.every((r) => !isReDownload(r))
    const mutatedWindow = [loadWindow[0], ...seekRequests]
    console.log('\n[R9] 判别力自检（三组窗口都用真实请求拼）:')
    console.log(`  首次加载（真实）   : ${JSON.stringify(loadWindow.map((r) => r.range))}`)
    console.log(`  拖动后（真实）     : ${JSON.stringify(seekRequests.map((r) => r.range))}`)
    console.log(`  重新下载 + seek（坏实现，拼出来的）: ${JSON.stringify(mutatedWindow.map((r) => r.range))}`)
    console.log(`  旧写法 接受? 首次加载=${oldAccepts(loadWindow)} 拖动后=${oldAccepts(seekRequests)} 坏实现=${oldAccepts(mutatedWindow)}`)
    console.log(`  新写法 接受? 首次加载=${newAccepts(loadWindow)} 拖动后=${newAccepts(seekRequests)} 坏实现=${newAccepts(mutatedWindow)}`)

    console.log('\n[R9] 断言（判别力）:')
    assert('R9 自检前置：首次加载确实以 bytes=0- 开头（否则拼不出「重新下载」）',
      loadWindow.length > 0 && isReDownload(loadWindow[0]) === true, loadWindow[0]?.range)
    assert('R9 判别力：坏实现（重新下载 + seek）会被新断言拒绝，而旧写法会放过它',
      newAccepts(mutatedWindow) === false && oldAccepts(mutatedWindow) === true,
      `新=${newAccepts(mutatedWindow)} 旧=${oldAccepts(mutatedWindow)}`)
    assert('R9 判别力：真实的拖动窗口被新断言接受（新断言不是一味拒绝）',
      newAccepts(seekRequests) === true && oldAccepts(seekRequests) === true)

    await shot('player-seek')

    // ---- 4. 音量滑块改的是 <audio> 元素的 volume ----
    await evaluate(ws, `(() => {
      const el = document.querySelector('.player-right input[type=range]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '0.35')
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    const volApplied = await waitFor(ws, `window.__audioEls[0] && Math.abs(window.__audioEls[0].volume - 0.35) < 0.001`, 8000)
    const p4 = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] 音量: 滑块=${p4.volSliderValue} <audio>.volume=${p4.audio?.volume}`)

    console.log('\n[T12] 断言（音量）:')
    assert('拖音量滑块改了音频元素的 volume（不是只改了自己的 state）', volApplied === true && p4.audio?.volume === 0.35, p4.audio?.volume)
    assert('音量滑块自身的值同步为 0.35', p4.volSliderValue === '0.35', p4.volSliderValue)

    // 顺手把元素音量降到 0：后面的用例还要继续放，别让机器真的出声。
    // （字节本身是静音 PCM，这一步是双保险。）
    await evaluate(ws, `(() => {
      const el = document.querySelector('.player-right input[type=range]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '0')
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    const silenced = await waitFor(ws, `window.__audioEls[0] && window.__audioEls[0].volume === 0`, 5000)
    assert('能把元素音量压到 0（验证过程真的出声时用它静音）', silenced === true, (await evaluate(ws, `window.__audioEls[0].volume`)))

    // ---- 5. 播完自动下一首 ----
    // 双击第 2 行（track-guid-2，1.2 秒的短文件）。真的播到 ended，
    // 不是手动把 ended 事件打进去——那只能证明监听器接上了，证明不了「播到头会翻页」。
    const beforeAdvance = seen.streamRequests.length
    await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      rows[1].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return true
    })()`)
    const secondLoaded = await waitFor(ws, `document.querySelector('.player-title')?.textContent.trim() === '测试曲目 0002'`, 10_000)
    console.log(`\n[T12] 双击第 2 行（1.2 秒的短文件）: 播放栏标题已切到第 2 首 = ${secondLoaded}`)

    const advancedToNext = await waitFor(ws, `document.querySelector('.player-title')?.textContent.trim() === '测试曲目 0003'`, 20_000)
    const p5 = await evaluate(ws, PLAYER_SNAPSHOT)
    const advanceRequests = seen.streamRequests.slice(beforeAdvance)
    console.log(`[T12] 自动续播: 标题=${p5.title} 元素 currentTime=${p5.audio?.currentTime} duration=${p5.audio?.duration} 播放中=${p5.audio?.paused === false}`)
    console.log(`[T12] 这一段的 /track/stream 请求: ${JSON.stringify(advanceRequests.map((r) => ({ guid: r.guid, range: r.range })))}`)

    console.log('\n[T12] 断言（自动下一首）:')
    assert('双击第 2 行后播放栏切到第 2 首', secondLoaded === true)
    assert('1.2 秒的曲目播完后自动切到第 3 首（真的走进了 ended，不是手动触发）', advancedToNext === true, p5.title)
    assert('第 3 首也真的起播了（换源播放成功，不是停在上一首的残骸）',
      p5.audio?.paused === false && (p5.audio?.duration ?? 0) > 60 && p5.audio?.src?.includes('track-guid-3') === true,
      `${p5.audio?.paused}/${p5.audio?.duration}/${p5.audio?.src}`)
    assert('自动续播期间没有报错', p5.error === null, p5.error)
    assert('全程只有一个 <audio> 元素（换曲没有重建引擎）', p5.audioCount === 1, p5.audioCount)

    // ---- 6. 错误路径：解不出来的流必须浮到界面上 ----
    // track-guid-4 是垃圾字节。以前最糟的形态是「点了没反应」——静默无声。
    await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      rows[3].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return true
    })()`)
    const errorShown = await waitFor(ws, `document.querySelector('.player-error') !== null`, 15_000)
    const p6 = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] 双击第 4 行（坏流）后:\n${JSON.stringify({ title: p6.title, error: p6.error, playLabel: p6.playLabel, paused: p6.audio?.paused, errorCode: p6.audio?.errorCode, src: p6.audio?.src }, null, 2)}`)
    console.log(`[T12] mock 收到的最后一条流请求: ${JSON.stringify(seen.streamRequests[seen.streamRequests.length - 1])}`)

    console.log('\n[T12] 断言（错误路径）:')
    assert('坏流在界面上报错（不是静默什么都不发生）', errorShown === true && typeof p6.error === 'string' && p6.error.length > 0, p6.error)
    // R6：这句文案必须来自引擎（带 code），不能被随后落地的浏览器英文
    // DOMException 覆盖——那就等于引擎里那句话是死代码。
    assert('R6：文案是引擎那一句（含 code），没有被 play() 的英文 DOMException 覆盖',
      p6.error.startsWith('音频加载失败') && /code \d+/.test(p6.error), p6.error)
    assert('错误时按钮回到「播放」（不能假装还在播）', p6.playLabel === '播放', p6.playLabel)
    assert('坏流确实打到 mock 上了（不是本地就被拦下）',
      seen.streamRequests.some((r) => r.guid === 'track-guid-4'), seen.streamRequests.map((r) => r.guid))
    assert('播放栏仍在（报错不等于把播放器整个拆掉）', p6.barPresent === true)
    assert('渲染进程 localStorage / sessionStorage 为空', p6.storageKeys === 0, p6.storageKeys)

    // R1 的另一半：错误态里的 ▶ 不能是死的。它应当重新走一遍
    // 「取地址 → load → play」，所以元素这里会**再被换一次源**。
    // 看的是引擎有没有再调 load()，而不是 mock 有没有再收到请求——同一个
    // 地址会命中浏览器的资源缓存，此时 mock 那边什么都看不到。
    const beforeRetryPlay = await evaluate(ws, `window.__loadCalls.length`)
    await evaluate(ws, `document.querySelector('.player-play').click(); true`)
    const retriedAfterError = await waitFor(ws, `window.__loadCalls.length > ${beforeRetryPlay}`, 10_000)
    await waitFor(ws, `document.querySelector('.player-error') !== null`, 10_000)
    const retryLoad = await evaluate(ws, `window.__loadCalls[window.__loadCalls.length - 1]`)
    const p6b = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] 错误态里按 ▶: 又换了一次源=${retriedAfterError}，新源=${retryLoad}，error=${p6b.error}，按钮=${p6b.playLabel}`)
    assert('R1：错误态里按 ▶ 会重新取地址并重试当前曲目（按钮不是死的）',
      retriedAfterError === true && typeof retryLoad === 'string' && retryLoad.includes('track-guid-4')
      && p6b.playLabel === '播放',
      `${retriedAfterError}/${p6b.playLabel}`)

    await shot('player-error')

    // ---- 7. 回到一首能放的曲目：R8（队首 ⏮ 重播）与 R5（进度条键盘可达） ----
    // 双击第 1 行本身也证明了一件事：坏流之后播放器还活着，新曲目照样能起播。
    await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      rows[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return true
    })()`)
    const recoveredFromGarbage = await waitFor(
      ws, `window.__audioEls[0] && window.__audioEls[0].paused === false && window.__audioEls[0].currentTime > 1`, 20_000)
    const p7 = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] 坏流之后双击第 1 行: ${JSON.stringify({ title: p7.title, error: p7.error, currentTime: p7.audio?.currentTime, paused: p7.audio?.paused })}`)

    console.log('\n[T12] 断言（坏流之后恢复正常）:')
    assert('坏流之后双击新曲目能正常起播（错误态不是终态）',
      recoveredFromGarbage === true && p7.error === null && p7.title === '测试曲目 0001',
      `${p7.title} / ${p7.error}`)

    // R8：此刻就在队首（index 0）。按 ⏮ 的通行约定是**重播当前曲目**，
    // 而不是静默什么都不发生。
    const beforePrev = p7.audio?.currentTime ?? 0
    await evaluate(ws, `document.querySelector('.player-controls button[aria-label="上一首"]').click(); true`)
    const restarted = await waitFor(ws, `window.__audioEls[0] && window.__audioEls[0].currentTime < 1`, 10_000)
    await sleep(300)
    const p8 = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] 队首按 ⏮: currentTime ${beforePrev} → ${p8.audio?.currentTime}，标题=${p8.title}，播放中=${p8.audio?.paused === false}`)

    console.log('\n[T12] 断言（R8：队首 ⏮ 重播当前曲目）:')
    assert('R8：队首按 ⏮ 重新起播当前曲目（不是静默无操作）',
      restarted === true && (p8.audio?.currentTime ?? 99) < beforePrev, `${beforePrev} → ${p8.audio?.currentTime}`)
    assert('R8：重播的仍是第 1 首，而且真的在放',
      p8.title === '测试曲目 0001' && p8.audio?.paused === false, `${p8.title}/${p8.audio?.paused}`)

    // R5：进度条必须是键盘可达的。播放按钮、音量滑块都有 aria-label，
    // 一条连 role / tabIndex 都没有的裸 div 就只能是疏漏。
    console.log(`\n[T12] 进度条的无障碍属性: ${JSON.stringify(p8.rail)}`)
    console.log('\n[T12] 断言（R5：键盘可达）:')
    assert('R5：进度条是 role=slider 且可聚焦（tabIndex=0）',
      p8.rail?.role === 'slider' && p8.rail?.tabIndex === 0, p8.rail)
    assert('R5：带 aria-label / aria-valuenow / aria-valuemax / aria-valuetext',
      p8.rail?.ariaLabel === '播放进度'
      && Number(p8.rail?.ariaValueNow) > 0
      && Number(p8.rail?.ariaValueMax) > 60_000
      && /^\d+:\d{2} \/ \d+:\d{2}$/.test(p8.rail?.ariaValueText ?? ''),
      p8.rail)

    const railFocus = await evaluate(ws, `(() => {
      const r = document.querySelector('.seekbar')
      r.focus()
      return {
        focused: document.activeElement === r,
        outline: getComputedStyle(r).outlineStyle + ' ' + getComputedStyle(r).outlineWidth,
      }
    })()`)
    const beforeKey = await evaluate(ws, `window.__audioEls[0].currentTime`)
    await cdp(ws, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 })
    await cdp(ws, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 })
    const keySeeked = await waitFor(ws, `window.__audioEls[0].currentTime > ${beforeKey + 4}`, 10_000)
    await sleep(300)
    const p9 = await evaluate(ws, PLAYER_SNAPSHOT)
    const keyDelta = Math.round(((p9.audio?.currentTime ?? 0) - beforeKey) * 100) / 100
    console.log(`\n[T12] 键盘右方向键: 可聚焦=${railFocus.focused} 焦点轮廓=${railFocus.outline}；currentTime ${Math.round(beforeKey * 1000) / 1000} → ${p9.audio?.currentTime}（+${keyDelta}s），aria-valuenow=${p9.rail?.ariaValueNow}`)

    console.log('\n[T12] 断言（R5：方向键真的能 seek）:')
    assert('R5：进度条能被 focus() 聚焦（裸 div 做不到）', railFocus.focused === true)
    assert('R5：方向键把播放头推了约 5 秒（走的是与拖动同一条 onSeek 路径）',
      keySeeked === true && Math.abs(keyDelta - 5) < 1.5, `+${keyDelta}s`)
    assert('R5：seek 后 aria-valuenow 跟着播放头走（屏幕阅读器读得到进度）',
      Math.abs(Number(p9.rail?.ariaValueNow) - (p9.audio?.currentTime ?? 0) * 1000) < 2000,
      `aria-valuenow=${p9.rail?.ariaValueNow} vs ${Math.round((p9.audio?.currentTime ?? 0) * 1000)}`)

    // ---- 8. R7：拖动被**取消**时不能把轨道卡在预览上 ----
    // 指针被系统收走（触摸被手势接管、设备被拔掉）时不会有 pointerup。
    // 没有 pointercancel 处理的话 dragging 会一直停在 true：轨道卡在过期的
    // 预览上，直到用户再点一次。这里按下并拖到 15%，然后派发 pointercancel。
    const railBox2 = await evaluate(ws, `(() => {
      const r = document.querySelector('.seekbar').getBoundingClientRect()
      return { left: r.left, y: r.top + r.height / 2, width: r.width }
    })()`)
    const beforeCancelRequests = seen.streamRequests.length
    const beforeCancel = await evaluate(ws, PLAYER_SNAPSHOT)
    const cFrom = railBox2.left + railBox2.width * 0.75
    const cTo = railBox2.left + railBox2.width * 0.15
    await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: cFrom, y: railBox2.y, button: 'left', buttons: 1, clickCount: 1 })
    await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: cTo, y: railBox2.y, button: 'left', buttons: 1 })
    await sleep(250)
    const duringDrag = await evaluate(ws, PLAYER_SNAPSHOT)
    await evaluate(ws, `(() => { window.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true })); return true })()`)
    await sleep(300)
    const afterCancel = await evaluate(ws, PLAYER_SNAPSHOT)
    // 取消那一刻收到的请求数：用来切开「取消窗口」与「松手窗口」两段，
    // 见下面两条断言的注释。
    const afterCancelRequestCount = seen.streamRequests.length
    // 取消之后再松手：即使指针回来了，这次拖动也已经作废，不该补一次 seek。
    await cdp(ws, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: cTo, y: railBox2.y, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(300)
    const afterRelease = await evaluate(ws, PLAYER_SNAPSHOT)
    const requestsAfterCancel = seen.streamRequests.slice(beforeCancelRequests, afterCancelRequestCount)
    const requestsAfterRelease = seen.streamRequests.slice(afterCancelRequestCount)
    const livePct = pctOf(afterCancel.fillPct)
    console.log(`\n[T12] 拖动取消: 拖动中 fill=${duringDrag.fillPct}（预览）→ 取消后 fill=${afterCancel.fillPct}（应为实时位置）→ 松手后 fill=${afterRelease.fillPct}`)
    console.log(`[T12] 播放头: 拖动前 ${beforeCancel.audio?.currentTime}s → 取消后 ${afterCancel.audio?.currentTime}s（15% 落点约 ${Math.round(0.15 * (afterCancel.audio?.duration ?? 0))}s）`)

    // R7：判据从「元素时间没动」换成「**有没有为这个落点真正 seek 过**」。
    // 旧写法拿墙钟做窗口（拖动前记到多少秒、250ms 后差不到 1.5 秒），
    // 机器一忙就会假红——实测抖动过一次：beforeCancel 记到 5.498s，
    // 250ms 后拖动中变成 10.779s（+5.28s，恰好是上一次方向键 seek 的落地时延），
    // 重跑才过。而「重跑才过」不算绿。
    // 三条新判据与墙钟无关：seek 会另发一次指向落点的 Range 请求（播放本身不会），
    // 播放头与 aria-valuenow 都不该出现在落点附近。
    const dragLandingSec = 0.15 * (duringDrag.audio?.duration ?? 0)
    const landingByte = 44 + dragLandingSec * WAV_DATA_BYTES_PER_SEC
    const requestsDuringDrag = seen.streamRequests.slice(beforeCancelRequests)
    /** 「这个窗口里有没有一条请求是奔着落点去的」——seek 会另发一条，播放本身不会 */
    const soughtTo = (win, landingBytes) => win.some((r) => {
      const s = rangeStart(r)
      return s !== null && s > 0.5 * landingBytes
    })
    console.log(`\n[R7] 拖动窗口内 mock 新收到的请求: ${JSON.stringify(requestsDuringDrag.map((r) => r.range))}`)
    console.log(`[R7] 落点 ≈ ${Math.round(dragLandingSec)}s（约 ${Math.round(landingByte)} 字节）；播放头 ${duringDrag.audio?.currentTime}s，aria-valuenow=${duringDrag.rail?.ariaValueNow}`)

    // 判别力自检：同一套判据去量**第 3 节真的提交了 seek 的那次拖动**（落点 60%），
    // 必须判成「发生了 seek」。否则上面那条只是因为判据永远返回 false 才绿的。
    console.log(`[R7] 判别力自检: 第 3 节的已提交拖动（落点≈${expectedStart} 字节）→ 判成发生了 seek？${soughtTo(seekRequests, expectedStart)}；本次被取消的拖动 → ${soughtTo(requestsDuringDrag, landingByte)}`)

    console.log('\n[T12] 断言（R7：拖动被取消）:')
    // 注意：这里**不能**用 aria-valuenow 当判据。实测拖动中它读到的是
    // 270000（= 15% 落点）：SeekBar 让 role=slider 的值跟着拖动预览走，
    // 那是有意为之的无障碍行为，不是「提交了 seek」的证据。
    // 承重的两条是「没有发往落点的 Range 请求」与「元素播放头不在落点上」。
    assert('R7：拖动过程中只改预览、不提交 seek（fill 走预览、没有发往落点的 Range 请求、元素播放头也没跳到落点）',
      Math.abs((pctOf(duringDrag.fillPct) ?? 0) - 15) < 3
      && soughtTo(requestsDuringDrag, landingByte) === false
      && (duringDrag.audio?.currentTime ?? Infinity) < 0.5 * dragLandingSec,
      `fill=${duringDrag.fillPct} t=${duringDrag.audio?.currentTime} 落点≈${Math.round(dragLandingSec)}s 期间新请求=${JSON.stringify(requestsDuringDrag.map((r) => r.range))}`)
    assert('R7 判别力：同一套判据在「真的提交了 seek」的那次拖动上必须判成发生了 seek',
      soughtTo(seekRequests, expectedStart) === true,
      `第 3 节落点≈${expectedStart} 字节，窗口=${JSON.stringify(seekRequests.map((r) => r.range))}`)
    assert('R7：pointercancel 之后轨道回到实时位置（dragging 没有卡在 true）',
      livePct !== null && Math.abs(livePct - 15) > 3, `${duringDrag.fillPct} → ${afterCancel.fillPct}`)
    // 这两条**不能**用「流请求总数没变」当判据。播放本身在缓冲耗尽时会再发一条
    // Range 请求——那是正常播放，不是 seek。旧写法要求窗口内一条新请求都没有，
    // 于是它只在这 600ms 恰好没有缓冲请求时才绿：实测抖动过一次
    // （同一段代码两次跑，一次 6→6、一次 6→7，而两次播放头都还停在几秒处）。
    //
    // 承重的判据是「有没有一条请求是奔着**落点**去的」：落点在 270 秒处，
    // 播放本身永远不会去要一个离当前播放头 264 秒远的位置，只有 seek 会。
    // 这条判据的判别力由上面那条自检保证——同一套判据在第 3 节真的提交了
    // seek 的拖动上必须判成 true。
    assert('R7：取消不提交落点（播放头没有跳到 15% 处，也没有为这个落点发过 Range 请求）',
      (afterCancel.audio?.currentTime ?? 0) < 0.05 * (afterCancel.audio?.duration ?? 0)
      && soughtTo(requestsAfterCancel, landingByte) === false,
      `t=${afterCancel.audio?.currentTime} 落点≈${Math.round(dragLandingSec)}s 取消后新请求=${JSON.stringify(requestsAfterCancel.map((r) => r.range))}`)
    assert('R7：取消之后即使指针回来（松手），也不会补一次 seek',
      soughtTo(requestsAfterRelease, landingByte) === false
      && Math.abs((afterRelease.audio?.currentTime ?? 0) - (afterCancel.audio?.currentTime ?? 0)) < 1.5,
      `松手后新请求=${JSON.stringify(requestsAfterRelease.map((r) => r.range))} 播放头 ${afterCancel.audio?.currentTime} → ${afterRelease.audio?.currentTime}`)

    // ---- 9. R2：队尾按 ⏭ 必须真的把音轨停下来 ----
    // 一路 ⏭ 到最后一首。连点时每次 playAt 都在 await 之前同步写 currentIndex，
    // 所以索引能一路推进；代次守卫保证只有最后一次真的去 load/play
    // （R4 的守卫就在这里跑）。
    const clickedToEnd = await evaluate(ws, `(async () => {
      const next = document.querySelector('.player-controls button[aria-label="下一首"]')
      for (let i = 0; i < 150; i++) {
        if (document.querySelector('.player-title')?.textContent.trim() === '测试曲目 0100') break
        next.click()
        await new Promise((r) => setTimeout(r, 25))
      }
      return document.querySelector('.player-title')?.textContent.trim()
    })()`, { awaitPromise: true, timeoutMs: 60_000 })
    const lastPlaying = await waitFor(
      ws, `window.__audioEls[0] && window.__audioEls[0].paused === false && window.__audioEls[0].currentTime > 0.2`, 20_000)
    const pEndBefore = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] 连点 ⏭ 到队尾: 标题=${clickedToEnd}，在放=${pEndBefore.audio?.paused === false}，currentTime=${pEndBefore.audio?.currentTime}`)

    await evaluate(ws, `document.querySelector('.player-controls button[aria-label="下一首"]').click(); true`)
    await sleep(400)
    const pEnd = await evaluate(ws, PLAYER_SNAPSHOT)
    const pausedAt = pEnd.audio?.currentTime ?? 0
    await sleep(1500)
    const pEndStill = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`[T12] 队尾按 ⏭ 之后: 标题=${pEnd.title}，paused=${pEnd.audio?.paused}，按钮=${pEnd.playLabel}，时间=${JSON.stringify(pEnd.times)} → 1.5 秒后 ${JSON.stringify(pEndStill.times)}`)

    console.log('\n[T12] 断言（R2：队尾 ⏭ 必须真暂停）:')
    assert('R2 前置：连点 ⏭ 之后真的停在了最后一首、而且正在放',
      clickedToEnd === '测试曲目 0100' && lastPlaying === true, `${clickedToEnd}/${lastPlaying}`)
    assert('R2：队尾按 ⏭ 之后元素**确实暂停了**（不是只把 playing 置 false）',
      pEnd.audio?.paused === true && pEnd.audio?.ended === false, `paused=${pEnd.audio?.paused}`)
    assert('R2：按钮与元素一致（元素停了，按钮就是 ▶）', pEnd.playLabel === '播放', pEnd.playLabel)
    assert('R2：停住之后时间不再走（timeupdate 真的停了）',
      JSON.stringify(pEndStill.times) === JSON.stringify(pEnd.times), `${JSON.stringify(pEnd.times)} → ${JSON.stringify(pEndStill.times)}`)
    assert('R2：队尾 ⏭ 不换曲、不报错（仍在第 100 首）',
      pEndStill.title === '测试曲目 0100' && pEndStill.error === null, `${pEndStill.title}/${pEndStill.error}`)

    // R2 的另一半（也是 R1 的现场）：这一首之后必须还能按 ▶ 接着放。
    // 老的写法对「正在播放的元素」调 play() 不触发 play 事件，按钮会永远卡在 ▶。
    await evaluate(ws, `document.querySelector('.player-play').click(); true`)
    const resumed = await waitFor(ws, `window.__audioEls[0].paused === false && window.__audioEls[0].currentTime > ${pausedAt + 0.3}`, 15_000)
    const pEndResume = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`[T12] 队尾按 ▶: paused=${pEndResume.audio?.paused}，currentTime ${pausedAt} → ${pEndResume.audio?.currentTime}，按钮=${pEndResume.playLabel}`)
    assert('R2：队尾停住之后按 ▶ 能接着放（元素真的恢复播放，按钮翻回 ⏸）',
      resumed === true && pEndResume.audio?.paused === false && pEndResume.playLabel === '暂停',
      `${pEndResume.audio?.currentTime}/${pEndResume.playLabel}`)

    // ---- 10. R1：streamUrl 失败必须停掉当前音轨 ----
    //
    // 怎么让 streamUrl 失败？harness 能碰到的只有两个面，两个都不行：
    //   1) mock —— 不行。streamUrl 只在主进程里拼一个本地代理地址
    //      （relay.url(guid)），全程不碰上游，mock 无从影响它；
    //   2) 替掉渲染进程的 window.fnmusic.player.streamUrl —— 也不行。
    //      contextBridge 暴露的对象是冻的：实测 Object.isFrozen(player) 为 true，
    //      属性 writable/configurable 全 false，赋值与 defineProperty 都抛/无效。
    //
    // 所以直接调 IPC 的 window.fnmusic.auth.logout()：主进程的会话被拆掉
    // （client 与 relay 清空），而渲染进程的 authStore 毫不知情——界面照旧停在
    // 已登录的主界面上、播放栏还在。此刻双击任何一行，streamUrl 必然回
    // { ok:false, error:{ message:'未登录' } }，走的正是 R1 要修的那条分支。
    const pFailBefore = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] R1 触发前的现场: 标题=${pFailBefore.title}，paused=${pFailBefore.audio?.paused}，currentTime=${pFailBefore.audio?.currentTime}，已缓冲到 ${pFailBefore.audio?.bufferedEnd}s`)

    const directLogout = await evaluate(ws, `(async () => {
      await window.fnmusic.auth.logout()
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      rows[2].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return {
        playerBarStillThere: !!document.querySelector('.player-bar'),
        titleAfterDblclick: document.querySelector('.player-title')?.textContent.trim(),
        elementStillPlayingAtThatMoment: window.__audioEls[0] ? !window.__audioEls[0].paused : null,
      }
    })()`, { awaitPromise: true })
    console.log(`\n[T12] R1 现场（主进程会话已拆、界面还不知道、刚双击第 3 行）: ${JSON.stringify(directLogout, null, 2)}`)

    const failShown = await waitFor(ws, `document.querySelector('.player-error') !== null`, 10_000)
    await sleep(300)
    const pFail1 = await evaluate(ws, PLAYER_SNAPSHOT)
    await sleep(1500)
    const pFail2 = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] streamUrl 失败后:\n${JSON.stringify({
      title: pFail1.title, error: pFail1.error, playLabel: pFail1.playLabel,
      times: pFail1.times, paused: pFail1.audio?.paused, srcAttr: pFail1.audio?.srcAttr, currentTime: pFail1.audio?.currentTime,
    }, null, 2)}`)
    console.log(`[T12] 1.5 秒后再看一次: times=${JSON.stringify(pFail2.times)} currentTime=${pFail2.audio?.currentTime} paused=${pFail2.audio?.paused} srcAttr=${pFail2.audio?.srcAttr}`)

    console.log('\n[T12] 断言（R1：streamUrl 失败必须停掉当前音轨）:')
    assert('R1 前置：触发之前音轨确实在放，且缓冲里还有货（否则「没停」没有承重的现场）',
      pFailBefore.audio?.paused === false
      && (pFailBefore.audio?.bufferedEnd ?? 0) > (pFailBefore.audio?.currentTime ?? 0) + 1,
      `paused=${pFailBefore.audio?.paused} buffered=${pFailBefore.audio?.bufferedEnd} t=${pFailBefore.audio?.currentTime}`)
    assert('R1 前置：主进程会话拆掉之后界面毫无察觉（播放栏还在、双击照常换曲）——这就是 R1 的触发条件',
      directLogout.playerBarStillThere === true && directLogout.elementStillPlayingAtThatMoment === true,
      `${directLogout.playerBarStillThere}/${directLogout.elementStillPlayingAtThatMoment}`)
    assert('R1 前置：store 已经切到第 3 首，元素里却还在放第 100 首（界面宣称的与元素实际做的不符）',
      pFail1.title === '测试曲目 0003' && directLogout.elementStillPlayingAtThatMoment === true,
      `${pFail1.title}/${directLogout.elementStillPlayingAtThatMoment}`)
    assert('R1(b)：失败浮到界面上', failShown === true && typeof pFail1.error === 'string' && pFail1.error.length > 0, pFail1.error)
    assert('R1(a)：元素**确实被暂停了**（不是只在 store 里置 playing:false）',
      pFail1.audio?.paused === true && pFail2.audio?.paused === true, `paused=${pFail1.audio?.paused}`)
    assert('R1(a)：引擎的源被清掉了（上一首的地址没有留在元素里）',
      pFail1.audio?.srcAttr === null && pFail2.audio?.srcAttr === null, pFail1.audio?.srcAttr)
    assert('R1：时间归零并**冻住**（duration 不再显示成 0 而 position 还在被 timeupdate 推着走）',
      JSON.stringify(pFail1.times) === JSON.stringify(['0:00', '0:00'])
      && JSON.stringify(pFail2.times) === JSON.stringify(['0:00', '0:00']),
      `${JSON.stringify(pFail1.times)} → ${JSON.stringify(pFail2.times)}`)
    assert('R1：按钮与元素一致（元素停了，按钮就是 ▶）', pFail1.playLabel === '播放', pFail1.playLabel)

    await shot('player-streamurl-failed')

    // R1(c)：错误态不是终态——再加载一首新曲目就能恢复。
    // 先用同一套**假**凭据把主进程会话建回来（凭据只在这一次 IPC 上出现，不落盘）。
    const reLoggedIn = await evaluate(ws, `(async () => {
      const r = await window.fnmusic.auth.login({
        origin: ${JSON.stringify(mockOrigin)},
        accessCode: ${JSON.stringify(FAKE_CODE)},
        username: ${JSON.stringify(FAKE_USER)},
        password: ${JSON.stringify(FAKE_PASS)},
        rememberPassword: false,
      })
      return r.ok
    })()`, { awaitPromise: true })
    await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      rows[4].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return true
    })()`)
    const recoveredPlay = await waitFor(
      ws,
      `document.querySelector('.player-title')?.textContent.trim() === '测试曲目 0005'
       && window.__audioEls[0].paused === false && window.__audioEls[0].currentTime > 0.3`, 20_000)
    const pRecover = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] R1 恢复（重新登录后双击第 5 行）: 登录成功=${reLoggedIn}，标题=${pRecover.title}，paused=${pRecover.audio?.paused}，src=${pRecover.audio?.srcAttr}，error=${pRecover.error}`)
    assert('R1(c)：错误之后加载新曲目能恢复（重新取到地址、起播、错误清空）',
      reLoggedIn === true && recoveredPlay === true && pRecover.error === null
      && (pRecover.audio?.srcAttr ?? '').includes('track-guid-5'),
      `${pRecover.title}/${pRecover.error}`)

    // ---- 11. R3：登出必须重置 playerStore（曲目、错误、引擎一起清） ----
    const pBeforeLogout = await evaluate(ws, PLAYER_SNAPSHOT)
    assert('R3 前置：登出前播放栏存在、且音轨在放（否则「重置」没有可观察的对象）',
      pBeforeLogout.barPresent === true && pBeforeLogout.audio?.paused === false,
      `${pBeforeLogout.barPresent}/${pBeforeLogout.audio?.paused}`)

    await evaluate(ws, `document.querySelector('.sidebar-logout').click(); true`)
    const backToLogin2 = await waitFor(ws, `document.querySelector('.login-card') !== null`, 12_000)
    await sleep(1500)   // 留出「如果没有 reset，音轨会继续响」的观察窗口
    const afterLogout = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] 登出之后: ${JSON.stringify({ loginCard: backToLogin2, barPresent: afterLogout.barPresent, title: afterLogout.title, error: afterLogout.error, audio: afterLogout.audio, audioCount: afterLogout.audioCount }, null, 2)}`)

    console.log('\n[T12] 断言（R3：登出重置 playerStore）:')
    assert('R3：登出后回到登录页、播放栏与侧边栏一起卸载',
      backToLogin2 === true && afterLogout.barPresent === false, `${backToLogin2}/${afterLogout.barPresent}`)
    assert('R3：引擎被真的停掉、源被清空（登出后界面上已经没有能停它的按钮了）',
      afterLogout.audio?.paused === true && afterLogout.audio?.srcAttr === null,
      `paused=${afterLogout.audio?.paused} src=${afterLogout.audio?.srcAttr}`)
    assert('R3：引擎仍是同一个元素（重置不该把播放器整个拆掉）', afterLogout.audioCount === 1, afterLogout.audioCount)

    // 重新登录：上一会话的曲目与陈旧错误都不许回来。
    await fillAndSubmitLogin(ws)
    const relogged = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 20_000)
    const afterRelogin = await evaluate(ws, PLAYER_SNAPSHOT)
    console.log(`\n[T12] 重新登录之后: ${JSON.stringify({ rowCount: relogged, barPresent: afterRelogin.barPresent, title: afterRelogin.title, error: afterRelogin.error, audio: afterRelogin.audio }, null, 2)}`)

    console.log('\n[T12] 断言（R3：重新登录后播放器是干净的）:')
    assert('R3：重新登录后播放栏没有回来（上一会话的 current 没有留在 playerStore 里）',
      relogged === true && afterRelogin.barPresent === false && afterRelogin.title === null, afterRelogin.title)
    assert('R3：上一会话的错误信息也没有回来', afterRelogin.error === null, afterRelogin.error)
    assert('R3：元素仍干净（没在放、没有源）', afterRelogin.audio?.paused === true && afterRelogin.audio?.srcAttr === null)

    await finishMode('播放引擎可用：双击起播、进度条前进、拖进度条另发 Range（且不是重新下载）、音量生效、播完自动下一首、坏流报错；失败必停引擎、队尾 ⏭ 必暂停、登出必重置、进度条键盘可达')
  }

  // ======================================================================
  // Task 13：全局媒体键 / 系统托盘 / playerCommand 往返
  //
  // 这一节验证的东西长在主进程和 OS 里，渲染进程的 CDP 照不到，所以额外用
  // 主进程的 V8 inspector 求值（见脚本头部）。三条承重证据：
  //   - 媒体键：globalShortcut.isRegistered 是真 OS 注册状态；并且**故意**先起
  //     一个进程把「播放/暂停」占住，验证「有加速器拿不到时应用照常启动」。
  //   - 托盘：给 Tray.prototype 打记录补丁，看 systemNowPlaying 有没有真的
  //     改到托盘（工具提示 + 菜单），而不是相信某个模块自报的字段。
  //   - playerCommand：主进程 webContents.send → 渲染进程 <audio> 元素真的变了。
  // ======================================================================
  if (SYSTEM) {
    const rowsReady = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`系统集成前置：曲目表渲染 ${PAGE_SIZE} 行`, rowsReady === true)

    // 引擎的 <audio> 元素不在 DOM 里（new Audio() 不挂载），包一层才看得见
    // 「元素到底停没停」——只改 store 不改元素是这一路反复修过的缺陷形态。
    const audioPatched = await patchAudioEls(ws)
    assert('能把渲染进程的 window.Audio 包一层（否则「真的暂停了」无从判断）', audioPatched === true, audioPatched)

    /** 播放栏 + 音频元素的状态快照 */
    const PLAY = `(() => {
      const el = window.__audioEls && window.__audioEls[0]
      return {
        title: document.querySelector('.player-title')?.textContent.trim() ?? null,
        playLabel: document.querySelector('.player-play')?.getAttribute('aria-label') ?? null,
        barPresent: !!document.querySelector('.player-bar'),
        paused: el ? el.paused : null,
        currentTime: el ? Math.round(el.currentTime * 1000) / 1000 : null,
      }
    })()`

    /** 主进程 → 渲染进程的下行指令（通道名取自 src/shared/ipc.ts，单测里钉死了字面量） */
    const sendCommand = (cmd) => evalMain(mws, `(() => {
      const win = require('electron').BrowserWindow.getAllWindows()[0]
      if (!win) return '没有窗口'
      win.webContents.send('player:command', ${JSON.stringify(cmd)})
      return 'sent'
    })()`)

    // ---- 1. 主进程 inspector + 探针 ----
    const mainTarget = await findMainTarget()
    assert('主进程 inspector 可达（--inspect）', mainTarget !== null, mainTarget?.url)
    const mws = mainTarget?.webSocketDebuggerUrl

    // ---- 1b. R5：还没有任何当前曲目时收到「播放/暂停」不该建引擎 ----
    // 全局媒体键在整个进程生命周期内都注册着，**登录页上也能按到**：那一刻
    // current 是 null、队列是空的。没有守卫时 toggle() 会 ensureEngine() →
    // 对一个没有 src 的元素调 play() → 被拒 → 把 error 写进一个界面上看不见的
    // 槽位（登录页根本没有播放栏）。这条在**双击任何一行之前**跑，正是那个状态；
    // 登录页那一路走的是同一个 store 状态（reset() 也把 current 置 null），
    // 见 src/renderer/src/stores/playerStore.test.ts 里的单测。
    const emptyToggleSent = await sendCommand('toggle')
    await sleep(1200)
    const audioAfterEmptyToggle = await evaluate(ws, `window.__audioEls.length`)
    const barAfterEmptyToggle = await evaluate(ws, `document.querySelector('.player-bar') === null`)
    console.log(`\n[T13][R5] 空队列时收到 toggle 之后: __audioEls=${audioAfterEmptyToggle}，还没有播放栏=${barAfterEmptyToggle}`)

    console.log('\n[T13] 断言（R5：空队列的媒体键指令不发散）:')
    assert('R5：空队列时收到 toggle 连引擎都不建（__audioEls 仍是 0，也就没有 play() 被拒、没有 error）',
      emptyToggleSent === 'sent' && audioAfterEmptyToggle === 0, audioAfterEmptyToggle)

    // 注意：探针是在应用起来之后才装的，所以**初始**那条工具提示与初始菜单
    // 抓不到。要断言的是「现在播放的这一首有没有报到托盘」，那是 setNowPlaying
    // 之后的每一次改写，全都会被记下来。
    const installed = await evalMain(mws, PROBE_INSTALL)
    assert('探针已装进主进程（Tray / globalShortcut 的调用被记录）', installed === 'installed', installed)

    // ---- R1：托盘图标必须是 PNG，而且真的解得出像素 ----
    // 空白图标是**没有任何断言能发现**的那类缺陷：托盘对象照常构造、
    // Tray.prototype.* 照常被调用、别的取证全绿，只是通知区里什么都没有。
    // 所以这里不查模块自报的字段，而是从**真正跑起来的那份产物**里取出图标用的
    // base64，用主进程里同一个 nativeImage 解一遍——包括 makeIcon() 里那句
    // addRepresentation({ scaleFactor: 2 })。
    // 判别力自检：旧的 SVG 写法拿同一个 API 解出来必须是空图（0×0），
    // 否则这条断言证明不了「修复前会红」。
    const iconCheck = await evalMain(mws, `(() => {
      const { nativeImage, app } = require('electron')
      const fs = require('fs')
      const path = require('path')
      const file = path.join(app.getAppPath(), 'out', 'main', 'index.js')
      const src = fs.readFileSync(file, 'utf8')
      // 产物里的 PNG 常量一定以 PNG magic 的 base64 开头，前后引号不定，所以从标记处往两边找
      const marker = 'iVBORw0KGgo'
      const consts = []
      let from = 0
      for (;;) {
        const at = src.indexOf(marker, from)
        if (at < 0) break
        const quote = src[at - 1]
        const end = src.indexOf(quote, at)
        consts.push(src.slice(at, end))
        from = end
      }
      const decoded = consts.map((b64) => {
        const img = nativeImage.createFromDataURL('data:image/png;base64,' + b64)
        const s = img.getSize()
        return { empty: img.isEmpty(), w: s.width, h: s.height }
      })
      const icon = consts.length >= 2
        ? (function () {
          const i = nativeImage.createFromDataURL('data:image/png;base64,' + consts[0])
          i.addRepresentation({ scaleFactor: 2, dataURL: 'data:image/png;base64,' + consts[1] })
          const s = i.getSize()
          return { empty: i.isEmpty(), w: s.width, h: s.height, scales: i.getScaleFactors() }
        })()
        : null
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="none" stroke="white" stroke-width="1.4"/><path d="M6.4 5.2v5.6l4.2-2.8z" fill="white"/></svg>'
      const svgImg = nativeImage.createFromDataURL('data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64'))
      return {
        file, pngConsts: consts.length, decoded, icon,
        hasPngPrefix: src.includes('data:image/png;base64,'),
        hasSvg: src.includes('svg+xml'),
        svg: { empty: svgImg.isEmpty(), w: svgImg.getSize().width, h: svgImg.getSize().height },
      }
    })()`)
    console.log(`\n[T13][R1] 托盘图标取证（从运行时产物 ${iconCheck?.file} 里取出图标常量，用同一个 nativeImage 解）:\n${JSON.stringify(iconCheck, null, 2)}`)

    console.log('\n[T13] 断言（R1：托盘图标必须非空）:')
    assert('R1：产物里的图标是 PNG（带 data:image/png;base64, 前缀，且不含 svg+xml）',
      iconCheck?.hasPngPrefix === true && iconCheck?.hasSvg === false,
      { png前缀: iconCheck?.hasPngPrefix, svg: iconCheck?.hasSvg })
    assert('R1：两个图标常量解出来都非空，且分别是 16×16 与 32×32',
      iconCheck?.decoded?.length === 2
      && iconCheck.decoded.every((d) => d.empty === false)
      && iconCheck.decoded[0].w === 16 && iconCheck.decoded[0].h === 16
      && iconCheck.decoded[1].w === 32 && iconCheck.decoded[1].h === 32,
      iconCheck?.decoded)
    assert('R1：makeIcon() 拼出来的那张图标非空、16×16，且带 @2x（scaleFactor=2）',
      iconCheck?.icon?.empty === false && iconCheck.icon.w === 16 && iconCheck.icon.h === 16
      && JSON.stringify(iconCheck.icon.scales) === JSON.stringify([1, 2]),
      iconCheck?.icon)
    assert('R1 判别力自检：旧的 SVG 写法用同一个 API 解出来就是空图（0×0）——修复前这几条必红',
      iconCheck?.svg?.empty === true && iconCheck.svg.w === 0 && iconCheck.svg.h === 0, iconCheck?.svg)

    // ---- 2. 媒体键的注册结果 ----
    const keyState = await evalMain(mws, `(() => {
      const { globalShortcut } = require('electron')
      const out = {}
      for (const acc of ${JSON.stringify(MEDIA_KEY_ACCELERATORS)}) {
        // 平台不认识的写法（本机实测 'MediaPlay' 就是）在这里会抛，按「没注册上」记
        try { out[acc] = globalShortcut.isRegistered(acc) } catch { out[acc] = false }
      }
      return out
    })()`)
    const selfReport = (appStdout.split('\n').find((l) => l.includes('媒体键已注册')) ?? '（应用没有报告）').trim()
    console.log(`\n[T13] 媒体键的 OS 注册状态: ${JSON.stringify(keyState, null, 2)}`)
    console.log(`[T13] 应用自己在 stdout 报告的注册结果: ${selfReport}`)
    console.log(`[T13] 辅助占用进程拿到的键: ${JSON.stringify(holderResult)}`)

    console.log('\n[T13] 断言（媒体键）:')
    assert('前置：辅助进程确实占住了「MediaPlayPause」这个媒体键',
      holderResult?.MediaPlayPause === true, holderResult)
    assert('被别处占住的「播放/暂停」没注册上；同组的另一个候选平台压根不认识（register 抛异常）——两种「拿不到」应用都活着',
      keyState?.MediaPlayPause === false && keyState?.MediaPlay === false, keyState)
    assert('「下一首 / 上一首」照常注册上（失败不牵连其他键）',
      keyState?.MediaNextTrack === true && keyState?.MediaPreviousTrack === true, keyState)
    assert('应用把注册结果报了出来（未注册的键也在里面）',
      /媒体键已注册/.test(appStdout) && /未注册: (MediaPlayPause, MediaPlay|MediaPlay, MediaPlayPause)/.test(appStdout),
      selfReport)
    assert('有加速器拿不到，应用照常启动且界面正常（不崩、不半启动）',
      (await evaluate(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length`)) === PAGE_SIZE)

    // ---- 3. system:nowPlaying → 托盘 ----
    await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      rows[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return true
    })()`)
    const playing = await waitFor(ws, `window.__audioEls[0] && window.__audioEls[0].currentTime > 0.3`, 20_000)
    assert('双击第 1 行后真的在放（后面的指令往返才有可观察的状态变化）', playing === true,
      (await evaluate(ws, PLAY)).currentTime)

    const tipArrived = await waitForMain(mws, `globalThis.__fnmusicProbe.tooltips.length > 0`, 15_000)
    const trayState = await evalMain(mws, `({
      tooltips: globalThis.__fnmusicProbe.tooltips,
      menus: globalThis.__fnmusicProbe.menus,
    })`)
    const lastTip = trayState?.tooltips?.[trayState.tooltips.length - 1] ?? null
    const lastMenu = trayState?.menus?.[trayState.menus.length - 1] ?? null
    console.log(`\n[T13] 托盘探针记录:\n${JSON.stringify(trayState, null, 2)}`)

    console.log('\n[T13] 断言（system:nowPlaying → 托盘）:')
    assert('system:nowPlaying 真的走到了托盘（工具提示被改写）', tipArrived === true && typeof lastTip === 'string', lastTip)
    assert('工具提示是「fnMusic — 曲名 — 歌手」',
      lastTip === 'fnMusic — 测试曲目 0001 — 歌手丙', lastTip)
    assert('托盘菜单第一项就是当前曲目，且菜单结构与顺序正确',
      JSON.stringify(lastMenu) === JSON.stringify(['测试曲目 0001 — 歌手丙', 'separator', ...TRAY_MENU_TAIL]), lastMenu)

    // ---- 3b. R2：畸形的 system:nowPlaying 载荷不许把主进程顶出未捕获异常 ----
    // 渲染进程传 null 时，主进程若不校验形状就会在 EventEmitter 的监听器里
    // 对 null 取属性（`${info.title}`）——没有 try/catch，也没有 Result 能吸收。
    // 这里从渲染进程真的发三条畸形载荷过去，再看主进程记下的未捕获异常。
    // 探针的自检：先自己造一条未捕获异常，证明记录器确实抓得到东西
    // （否则「errors 为空」可能只是记录器没装上）。
    await evalMain(mws, `(() => { setTimeout(() => { throw new Error('探针自检') }, 0); return 'scheduled' })()`)
    await sleep(300)
    const sentMalformed = await evaluate(ws, `(() => {
      const s = window.fnmusic.system
      s.setNowPlaying(null)
      s.setNowPlaying('不是对象')
      s.setNowPlaying({ title: 1 })
      return true
    })()`)
    await sleep(500)
    const errorsAfterMalformed = await evalMain(mws, `globalThis.__fnmusicProbe.errors`)
    // 再发一条形状正确的：畸形的那几条不许把这条通道弄死（校验不是一味丢弃）
    await evaluate(ws, `(window.fnmusic.system.setNowPlaying({
      title: '校验后的正常载荷', artist: '甲', album: '乙', playing: false,
    }), true)`)
    const validArrived = await waitForMain(
      mws, `globalThis.__fnmusicProbe.tooltips.indexOf('fnMusic — 校验后的正常载荷 — 甲') >= 0`, 10_000)
    console.log(`\n[T13][R2] 畸形载荷发出=${sentMalformed}；主进程记录的未捕获异常=${JSON.stringify(errorsAfterMalformed)}`)
    console.log(`[T13][R2] 紧接着那条形状正确的载荷是否照常改到托盘: ${validArrived}`)

    console.log('\n[T13] 断言（R2：畸形载荷不许抛进主进程）:')
    assert('R2 自检：未捕获异常的记录器是活的（自己造的那条被记下来了）',
      Array.isArray(errorsAfterMalformed) && errorsAfterMalformed.includes('探针自检'), errorsAfterMalformed)
    assert('R2：渲染进程传来 null / 字符串 / 缺字段时，主进程一条未捕获异常都没有',
      JSON.stringify(errorsAfterMalformed) === JSON.stringify(['探针自检']), errorsAfterMalformed)
    assert('R2：畸形载荷不会把这条通道弄死——紧接着的正常载荷照常改到托盘',
      validArrived === true)

    // ---- 4. playerCommand 往返（主进程 → preload → playerStore → 引擎） ----
    const beforeCmd = await evaluate(ws, PLAY)
    assert('前置：指令之前音轨确实在放（后面「被按停」才有可观察的落差）',
      beforeCmd.paused === false, { paused: beforeCmd.paused, currentTime: beforeCmd.currentTime })

    await sendCommand('toggle')
    const pausedByCommand = await waitFor(ws, `window.__audioEls[0] && window.__audioEls[0].paused === true`, 10_000)
    const afterOff = await evaluate(ws, PLAY)
    const titleAfterOff = afterOff.title

    await sendCommand('toggle')
    const resumedByCommand = await waitFor(ws, `window.__audioEls[0] && window.__audioEls[0].paused === false`, 10_000)
    await sleep(400)
    const afterOn = await evaluate(ws, PLAY)

    await sendCommand('next')
    const nextByCommand = await waitFor(ws, `document.querySelector('.player-title')?.textContent.trim() === '测试曲目 0002'`, 15_000)
    const afterNext = await evaluate(ws, PLAY)

    await sendCommand('prev')
    const prevByCommand = await waitFor(ws, `document.querySelector('.player-title')?.textContent.trim() === '测试曲目 0001'`, 15_000)

    console.log(`\n[T13] playerCommand 往返:`)
    console.log(`  toggle → ${JSON.stringify({ paused: afterOff.paused, 按钮: afterOff.playLabel, 标题: titleAfterOff })}`)
    console.log(`  toggle → ${JSON.stringify({ paused: afterOn.paused, 按钮: afterOn.playLabel, currentTime: afterOn.currentTime })}`)
    console.log(`  next   → ${JSON.stringify({ 标题: afterNext.title, paused: afterNext.paused })}`)
    console.log(`  prev   → ${JSON.stringify({ 标题: (await evaluate(ws, PLAY)).title })}`)

    console.log('\n[T13] 断言（playerCommand 往返）:')
    assert('主进程 send toggle → 渲染进程的音频元素**真的暂停了**（不是只把 store 置为暂停）',
      pausedByCommand === true && afterOff.paused === true && afterOff.playLabel === '播放',
      `paused=${afterOff.paused} 按钮=${afterOff.playLabel}`)
    assert('再 send 一次 toggle → 元素恢复播放，且按钮与元素一致',
      resumedByCommand === true && afterOn.paused === false && afterOn.playLabel === '暂停'
      && afterOn.currentTime > (afterOff.currentTime ?? 0),
      `paused=${afterOn.paused} t=${afterOff.currentTime}→${afterOn.currentTime}`)
    assert('send next → 播放栏切到第 2 首（走的是 playerStore.next，不是另建一套）',
      nextByCommand === true && afterNext.title === '测试曲目 0002', afterNext.title)
    assert('send prev → 回到第 1 首', prevByCommand === true)

    // ---- 5. 托盘菜单项点击（Menu.Item.click() 就是那个 click 回调本身） ----
    const clickTrayItem = (label) => evalMain(mws, `(() => {
      const menu = globalThis.__fnmusicTrayMenu
      const item = menu.items.find((i) => i.label === ${JSON.stringify(label)})
      if (!item) return '没有这一项'
      item.click()
      return 'clicked'
    })()`)

    const clickedNext = await clickTrayItem('下一首')
    const trayNext = await waitFor(ws, `document.querySelector('.player-title')?.textContent.trim() === '测试曲目 0002'`, 15_000)
    const clickedToggle = await clickTrayItem('播放 / 暂停')
    const trayToggled = await waitFor(ws, `window.__audioEls[0] && window.__audioEls[0].paused === true`, 10_000)
    const afterTray = await evaluate(ws, PLAY)

    console.log(`\n[T13] 托盘菜单项: 下一首=${clickedNext}（切到 ${afterTray.title}），播放/暂停=${clickedToggle}（paused=${afterTray.paused}，按钮=${afterTray.playLabel}）`)

    console.log('\n[T13] 断言（托盘菜单项）:')
    assert('托盘菜单的「下一首」驱动渲染进程切到下一首',
      clickedNext === 'clicked' && trayNext === true, afterTray.title)
    assert('托盘菜单的「播放 / 暂停」把正在放的那一首真的按停了',
      clickedToggle === 'clicked' && trayToggled === true && afterTray.paused === true && afterTray.playLabel === '播放',
      `paused=${afterTray.paused} 按钮=${afterTray.playLabel}`)

    // ---- 6. 退订契约：onCommand 返回的取消订阅函数必须真的摘掉监听器 ----
    // React 开发模式（StrictMode）下 effect 会挂载两次：退不掉就是两个监听器，
    // 按一次媒体键 toggle 两次——听感上正好是「按了没反应」。
    const offIsFunction = await evaluate(ws, `(() => {
      window.__cmdLog = []
      window.__offCommand = window.fnmusic.player.onCommand((c) => window.__cmdLog.push(c))
      return typeof window.__offCommand === 'function'
    })()`)
    await sendCommand('toggle')
    const loggedBeforeOff = await waitFor(ws, `window.__cmdLog.length === 1`, 10_000)
    await evaluate(ws, `(() => { window.__offCommand(); return true })()`)
    await sendCommand('toggle')
    await sleep(800)
    const logAfterOff = await evaluate(ws, `window.__cmdLog.length`)

    console.log('\n[T13] 断言（退订契约）:')
    assert('player.onCommand 返回可调用的取消订阅函数', offIsFunction === true, offIsFunction)
    assert('退订之前能收到主进程的指令', loggedBeforeOff === true)
    assert('退订之后不再收到（否则开发模式下一条指令会被处理两次）', logAfterOff === 1, logAfterOff)

    // ---- 7. 退出：走【用户真正走的那条路】——托盘菜单里的「退出」 ----
    // 这里以前是直接调 app.quit()，覆盖的只是 before-quit 那一半清理。
    // 真实用户点的是菜单项：它会先销毁一次托盘，随后
    // window-all-closed → app.quit() → before-quit 再销毁一次。
    // 幂等没做的话第二次就抛，而「销毁恰好一次」这条断言当时是绿的——
    // 因为用户走的那条路根本没人走过（R3）。
    try { rmSync(SYSTEM_PROBE_FILE) } catch { /* 本来就没有 */ }
    const beforeQuit = await evaluate(ws, PLAY)
    console.log(`\n[T13] 退出前现场: ${JSON.stringify({ 标题: beforeQuit.title, paused: beforeQuit.paused })}`)

    const clickedQuit = await clickTrayItem('退出').catch((err) => `点击后进程就退了: ${err.message}`)
    console.log(`[T13] 托盘菜单「退出」: ${clickedQuit}`)
    const exited = await waitForExit(15_000)
    assert('收到退出请求后进程真的退出了（窗口关了，托盘图标也该跟着消失）', exited === true, app.exitCode)

    const dump = readProbeDump()
    console.log(`\n[T13] 主进程探针在 will-quit 落下的记录:\n${JSON.stringify(dump, null, 2)}`)

    console.log('\n[T13] 断言（before-quit 清理）:')
    assert('before-quit 注销了本进程注册过的媒体键（且只注销拿到的那些）',
      JSON.stringify([...(dump?.unregistered ?? [])].sort()) === JSON.stringify(['MediaNextTrack', 'MediaPreviousTrack']),
      dump?.unregistered)
    assert('R3：用户路径（托盘菜单「退出」→ app.quit → before-quit）只销毁托盘一次；关窗那条路已经改成「收进托盘」，不再是退出',
      dump?.trayDestroyed === 1, dump?.trayDestroyed)
    assert('退出时四个候选媒体键都已是未注册状态（没有把快捷键漏给下一个进程）',
      JSON.stringify(dump?.quit?.isRegistered) === JSON.stringify(
        Object.fromEntries(MEDIA_KEY_ACCELERATORS.map((a) => [a, false]))),
      dump?.quit?.isRegistered)

    await finishMode('媒体键注册结果可查（拿不到的键不影响启动）、托盘图标非空且带 @2x、system:nowPlaying 更新托盘工具提示与菜单、畸形载荷进不了主进程、空队列的指令不发散、playerCommand 往返真的改变了音频元素、用户点「退出」只销毁托盘一次并注销快捷键')
  }

// ======================================================================
  // TRAY：后台播放——关窗 / 最小化收进托盘，音乐不能断
  //
  // 这个功能唯一真正要证明的事是「窗口不在了，声音还在走」。所以下面每条断言
  // 都围着同一个观察点转：隐藏之后 <audio> 的 currentTime 有没有继续涨。
  //
  // 三个刻意的取证选择：
  //   - 「窗口藏了没」只能问主进程（渲染进程看不见自己的可见性）；
  //   - 「还在放吗」读真实的媒体元素，而不是 store 里的 position——
  //     后者就算音频停了也可能被别的东西写进去；
  //   - 「叫得回来吗」走两个真实入口：托盘单击、托盘菜单的「显示主窗口」。
  // ======================================================================
  if (TRAY) {
    const rowsReady = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert('前置：曲目表渲染完成', rowsReady === true)
    // 引擎的 <audio> 不在 DOM 里，patch 必须在起播【之前】装（见 patchAudioEls）
    assert('前置：能把渲染进程的 window.Audio 包一层（否则「还在放吗」无从判断）',
      (await patchAudioEls(ws)) === true)

    // findMainTarget 返回的是调试**目标对象**，ws 地址在它的 webSocketDebuggerUrl 上
    // （直接把它塞给 cdp() 会得到 "Invalid URL"，与 inspector 有没有起来无关）
    const mws = (await findMainTarget())?.webSocketDebuggerUrl ?? null
    assert('前置：主进程 inspector 可用（窗口可见性只能在主进程问）', mws !== null)
    const installed = await evalMain(mws, PROBE_INSTALL)
    assert('前置：托盘探针已装进主进程', installed === 'installed', installed)

    await evaluate(ws, `(() => {
      document.querySelector('.track-row:not(.track-row--head)')
        .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return true
    })()`)
    const started = await waitFor(
      ws,
      `window.__audioEls[0] && !window.__audioEls[0].paused && window.__audioEls[0].currentTime > 0.3`,
      20_000,
    )
    assert('前置：双击起播、音频在走', started === true)
    // 后面要反复「等一会儿再量」，出声会持续几十秒；和 PLAYER 模式一样静音跑
    await evaluate(ws, `window.__audioEls[0].volume = 0; true`)

    const WIN = `(() => {
      const { BrowserWindow } = require('electron')
      const all = BrowserWindow.getAllWindows()
      const w = all[0]
      if (!w) return { windows: 0 }
      return {
        windows: all.length,
        visible: w.isVisible(),
        minimized: w.isMinimized(),
        destroyed: w.isDestroyed(),
      }
    })()`
    const AUDIO = `(() => {
      const el = window.__audioEls && window.__audioEls[0]
      return {
        elements: window.__audioEls ? window.__audioEls.length : -1,
        currentTime: el ? el.currentTime : null,
        paused: el ? el.paused : null,
        title: document.querySelector('.player-title')?.textContent.trim() ?? null,
        playLabel: document.querySelector('.player-play')?.getAttribute('aria-label') ?? null,
      }
    })()`

    const beforeHide = { win: await evalMain(mws, WIN), audio: await evaluate(ws, AUDIO) }
    console.log(`\n[TRAY] 收起之前: ${JSON.stringify(beforeHide)}`)
    assert('前置：窗口可见、只有一个窗口、正在放', beforeHide.win.visible === true && beforeHide.audio.paused === false)

    // ---- 1. 关窗（×）→ 收进托盘，音乐继续 ----
    //
    // 走真实入口：`win.close()` 就是点标题栏 × 时系统发 WM_CLOSE 之后走的那一步，
    // 会发出窗口的 'close' 事件——被测代码正是靠这个事件把窗口收进托盘的。
    //
    // 这里**不用**渲染进程的 window.close()：它一样会发出 close 事件，但 CDP 的
    // 求值调用会连着自己那条连接一起断掉（目标随关闭流程被摘掉），于是后面
    // 所有 evaluate 都会以「CDP 连接失败」告终——而窗口其实好好地藏在托盘里。
    await evalMain(mws, `(() => {
      require('electron').BrowserWindow.getAllWindows()[0].close()
      return true
    })()`)
    const hidden = await waitForMain(mws, `require('electron').BrowserWindow.getAllWindows()[0]?.isVisible() === false`, 8000)
    await sleep(1200)
    const afterClose = { win: await evalMain(mws, WIN), audio: await evaluate(ws, AUDIO) }
    console.log(`[TRAY] 关窗之后: ${JSON.stringify(afterClose)}`)
    assert('关窗后窗口只是藏起来，没有被销毁', hidden === true
      && afterClose.win.destroyed === false && afterClose.win.windows === 1, JSON.stringify(afterClose.win))
    assert('关窗后没有退出应用：进程还活着、页面还能求值、音频元素还在',
      afterClose.audio.elements === 1, JSON.stringify(afterClose.audio))
    assert('关窗后仍然是播放状态（这是「后台播放」四个字的全部意思）',
      afterClose.audio.paused === false && afterClose.audio.playLabel === '暂停',
      `paused=${afterClose.audio.paused} 按钮=${afterClose.audio.playLabel}`)

    // 隐藏期间位置必须继续前进。这一条才是关键：窗口藏起来了，
    // 但渲染进程没有被节流、音频也没有被挂起。
    await sleep(2000)
    const whileHidden = await evaluate(ws, AUDIO)
    console.log(`[TRAY] 隐藏 2 秒后: currentTime ${afterClose.audio.currentTime?.toFixed(2)} → ${whileHidden.currentTime?.toFixed(2)}`)
    assert('隐藏期间播放位置继续前进（后台播放的关键证据）',
      whileHidden.currentTime > afterClose.audio.currentTime + 1,
      `${afterClose.audio.currentTime?.toFixed(2)} → ${whileHidden.currentTime?.toFixed(2)}`)

    // ---- 2. 托盘单击把窗口叫回来 ----
    const clickedTray = await evalMain(mws, `(() => {
      const t = globalThis.__fnmusicTray
      if (!t) return '没有托盘实例'
      t.emit('click')
      return 'clicked'
    })()`)
    const shownAgain = await waitForMain(mws, `require('electron').BrowserWindow.getAllWindows()[0]?.isVisible() === true`, 8000)
    const afterRestore = { win: await evalMain(mws, WIN), audio: await evaluate(ws, AUDIO) }
    console.log(`[TRAY] 托盘单击后: ${JSON.stringify(afterRestore)}`)
    assert('单击托盘图标把窗口叫回来（用户找得到它）',
      clickedTray === 'clicked' && shownAgain === true, clickedTray)
    assert('回来之后窗口是正常状态（不是最小化着回来）',
      afterRestore.win.minimized === false && afterRestore.win.visible === true, JSON.stringify(afterRestore.win))
    assert('回来之后还是那首、还在放、位置接着往前走',
      afterRestore.audio.title === beforeHide.audio.title
      && afterRestore.audio.paused === false
      && afterRestore.audio.currentTime >= whileHidden.currentTime,
      `${afterRestore.audio.title} / paused=${afterRestore.audio.paused}`)

    // ---- 3. 最小化 → 【不进托盘】，老实待在任务栏 ----
    //
    // 这是刻意的分工：关窗 = 收进托盘继续放，最小化 = 任务栏里待着。
    // 所以这里要证明的正好是上一步的反面：窗口最小化了，但**没有**被藏起来、
    // 也**没有**弹「已收进托盘」的提示。
    const balloonsBeforeMin = await evalMain(mws, `globalThis.__fnmusicProbe.balloons.length`)
    await evalMain(mws, `(() => {
      require('electron').BrowserWindow.getAllWindows()[0].minimize()
      return true
    })()`)
    const minState = await waitForMain(mws, `require('electron').BrowserWindow.getAllWindows()[0]?.isMinimized() === true`, 8000)
    await sleep(1500)
    const afterMin = {
      win: await evalMain(mws, WIN),
      audio: await evaluate(ws, AUDIO),
      balloons: await evalMain(mws, `globalThis.__fnmusicProbe.balloons.length`),
    }
    console.log(`[TRAY] 最小化之后: ${JSON.stringify(afterMin)}`)
    assert('最小化真的最小化（不是被藏起来）—— 任务栏里还留着它',
      minState === true && afterMin.win.minimized === true && afterMin.win.destroyed === false,
      JSON.stringify(afterMin.win))
    // 托盘那条路没被走到：气泡只在关窗时弹过一次，最小化不该再弹
    assert('最小化没有走托盘那条路（没有再弹「已收进托盘」的提示）',
      afterMin.balloons === balloonsBeforeMin, `${balloonsBeforeMin} → ${afterMin.balloons}`)
    assert('最小化之后音乐照旧在放',
      afterMin.audio.paused === false && afterMin.audio.currentTime > afterRestore.audio.currentTime,
      `${afterRestore.audio.currentTime?.toFixed(2)} → ${afterMin.audio.currentTime?.toFixed(2)}`)

    // ---- 4. 托盘菜单能把**最小化的**窗口也叫回来（要求先 restore 再 show）----
    const clickMenu = (label) => evalMain(mws, `(() => {
      const menu = globalThis.__fnmusicTrayMenu
      if (!menu) return '还没有菜单'
      const item = menu.items.find((i) => i.label === ${JSON.stringify(label)})
      if (!item) return '没有这一项'
      item.click()
      return 'clicked'
    })()`)
    const clickedShow = await clickMenu('显示主窗口')
    const shown2 = await waitForMain(mws, `require('electron').BrowserWindow.getAllWindows()[0]?.isVisible() === true`, 8000)
    const afterMenu = await evalMain(mws, WIN)
    console.log(`[TRAY] 菜单「显示主窗口」之后: ${JSON.stringify(afterMenu)}`)
    assert('托盘菜单的「显示主窗口」也能还原', clickedShow === 'clicked' && shown2 === true, clickedShow)
    // 最小化的窗口若不先 restore() 就被 show()，会以最小化形态回来——
    // 「点了没反应」的经典写法。这条就是挡它的。
    assert('从最小化还原时窗口不是最小化状态（先 restore 再 show）',
      afterMenu.minimized === false, JSON.stringify(afterMenu))

    // ---- 5. 托盘上的曲目信息 + 收进托盘时的提示 + 主进程没有异常 ----
    const trayState = await evalMain(mws, `(() => {
      const p = globalThis.__fnmusicProbe
      return {
        tip: p.tooltips[p.tooltips.length - 1] ?? null,
        balloonCount: p.balloons.length,
        balloonTitle: p.balloons[0]?.title ?? null,
        menuFirst: (globalThis.__fnmusicTrayMenu?.items[0]?.label) ?? null,
        errors: p.errors,
      }
    })()`)
    console.log(`[TRAY] 托盘状态: ${JSON.stringify(trayState)}`)
    assert('托盘工具提示跟上了正在播放的曲目',
      typeof trayState.tip === 'string' && trayState.tip.includes('测试曲目'), trayState.tip)
    assert('托盘菜单首行也是正在播放的曲目', String(trayState.menuFirst).includes('测试曲目'), trayState.menuFirst)
    // 只提示一次：这个模式里只有关窗该弹它（最小化第 3 步已经验过不弹）
    assert('收进托盘给了用户一次提示（且只给一次）',
      trayState.balloonCount === 1, trayState.balloonCount)
    assert('整段过程主进程没有未捕获异常（隐藏/还原都不该抛）',
      JSON.stringify(trayState.errors) === '[]', JSON.stringify(trayState.errors))

    // 最后把窗口叫回来截图，留一张「从托盘还原后界面完好」的现场
    await sleep(300)
    const shotTray = await cdp(ws, 'Page.captureScreenshot', { format: 'png' }, 60_000)
    writeFileSync('probe-output/tray-restored.png', Buffer.from(shotTray.data, 'base64'))
    console.log('截图: probe-output/tray-restored.png')

    await finishMode('TRAY：关窗 = 收进托盘（窗口藏起来、不销毁、不退出，隐藏期间音频继续播、位置继续走）；最小化 = 留在任务栏（没被藏起来、也没弹托盘提示），音乐照旧在放；托盘单击与菜单「显示主窗口」都能把它叫回来（且回来时不是最小化状态）；托盘工具提示/菜单跟着正在播的曲目，收进托盘只提示一次，全程主进程无未捕获异常')
  }

  // 失败分支：曲目接口返回业务错误码时，界面必须给出可见的错误框而不是白屏，
  // **且必须带「重试」**——开机时 NAS 不可达（第 1 页就失败）是最常见的失败，
  // 而 error 只会在新的 loadTracks 调用里被清掉：没有按钮用户只能重启应用。
  // 这条路只有 FAIL_TRACKS / FAIL_TRACKS_ONCE 才走，跑完自行收尾（finally 不会执行）。
  if (FAIL_TRACKS || FAIL_TRACKS_ONCE) {
    const errShown = await waitFor(ws, `document.querySelector('.view-error')`, 12_000)
    const body = await evaluate(ws, `document.body.innerText.trim()`)
    console.log(`\n失败分支界面:\n${body.split('\n').map((l) => '  ' + l).join('\n')}`)

    // R8：把「第 1 页失败」这一刻的 DOM 整个抓下来
    const dom = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const err = document.querySelector('.view-error')
      const retry = document.querySelector('.retry')
      return {
        errorBox: text(err),
        errorRole: err ? err.getAttribute('role') : null,
        retryPresent: !!retry,
        retryText: text(retry),
        retryDisabled: retry ? retry.disabled : null,
        heading: text(document.querySelector('.view-header h2')),
        count: text(document.querySelector('.view-count')),
        rowCount: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        loadMorePresent: !!document.querySelector('.load-more'),
        // B1：分页控件是哨兵。整屏错误分支【不渲染哨兵】——它一行都没有，
        // 没有可分页的东西，所以这一条真的能失败。
        sentinelPresent: !!document.querySelector('.list-sentinel'),
        loading: text(document.querySelector('.view-loading')),
        storageKeys: Object.keys(localStorage).length + Object.keys(sessionStorage).length,
      }
    })()`)
    console.log(`\nR8 捕获的 DOM（第 1 页失败后）:\n${JSON.stringify(dom, null, 2)}`)
    console.log(`此时 mock 收到的 /track/list 页码: ${JSON.stringify(seen.trackPages)}`)

    console.log('\nR8 断言（失败即渲染）:')
    assert('渲染出错误框而非白屏', errShown === true)
    assert('错误文案形如「加载失败：…」', typeof dom.errorBox === 'string' && dom.errorBox.startsWith('加载失败：'), dom.errorBox)
    assert('错误框是 role=alert 的可访问节点', dom.errorRole === 'alert', dom.errorRole)
    assert('标题仍在（不是白屏）', dom.heading === '全部曲目', dom.heading)
    // R17：这个分支不渲染计数。第 1 页就失败时 tracksTotal 还是 0，
    // 渲染出来就是「全部曲目 0 首」紧挨着下面那句「加载失败」——
    // 读起来像「你的曲库是空的」，而不是「这次请求没成功」。
    assert('R17：整屏错误分支不渲染总数（没有「0 首」）', dom.count === null, dom.count)
    assert('R8：整屏错误分支里有「重试」控件', dom.retryPresent === true && dom.retryText === '重试', dom.retryText)
    assert('R8：重试可点（loading 已复位，没有卡死）', dom.retryDisabled === false, dom.retryDisabled)
    assert('loading 态已复位', dom.loading === null)
    assert('没有渲染出曲目行', dom.rowCount === 0, dom.rowCount)
    // B1：原来这条是 `assert('没有渲染「加载更多」', dom.loadMorePresent === false)`。
    // `.load-more` 已经从代码里删掉了，所以它恒真、不再有任何判别力。
    // 换成同一件事的**有内容**版本：整屏错误分支连分页控件都不该有——
    // 没有行可分页，自然没有哨兵。
    assert('整屏错误分支没有任何分页控件（哨兵与「加载更多」都不在）',
      dom.loadMorePresent === false && dom.sentinelPresent === false,
      `load-more=${dom.loadMorePresent} 哨兵=${dom.sentinelPresent}`)
    assert('渲染进程 localStorage / sessionStorage 为空', dom.storageKeys === 0, dom.storageKeys)

    mkdirSync('probe-output', { recursive: true })
    const shot = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/library-error.png', Buffer.from(shot.data, 'base64'))
    console.log('\n截图: probe-output/library-error.png')

    // ---- R8 的关键一击：点「重试」必须真的重发第 1 页（空列表时 lastPage === 0）----
    const beforeRetry = seen.trackPages.length
    await evaluate(ws, `document.querySelector('.retry').click(); true`)
    let reattempted = false
    for (let i = 0; i < 100 && !reattempted; i++) {
      await sleep(100)
      reattempted = seen.trackPages.length > beforeRetry
    }
    const afterRetry = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const retry = document.querySelector('.retry')
      return {
        errorBox: text(document.querySelector('.view-error')),
        banner: text(document.querySelector('.view-error-banner')),
        rowCount: document.querySelectorAll('.track-row:not(.track-row--head)').length,
        firstTitle: text(document.querySelector('.track-row:not(.track-row--head) .track-title-text')),
        count: text(document.querySelector('.view-count')),
        retryPresent: !!retry,
        retryDisabled: retry ? retry.disabled : null,
        loadMorePresent: !!document.querySelector('.load-more'),
        loading: text(document.querySelector('.view-loading')),
      }
    })()`)
    console.log(`\nR8 点「重试」后:\n${JSON.stringify(afterRetry, null, 2)}`)
    console.log(`mock 收到的 /track/list 页码: ${JSON.stringify(seen.trackPages)}`)

    console.log('\nR8 断言（重试行为）:')
    assert('R8：点「重试」确实又发了一次请求（按钮不是摆设）', reattempted === true, seen.trackPages)
    assert('R8：重试打的是第 1 页（空列表 lastPage=0，没有跳页也没有重复追加）',
      JSON.stringify(seen.trackPages) === '[1,1]', seen.trackPages)

    if (FAIL_TRACKS) {
      // 等「这一轮重试确实跑完了」：错误框回来了，且按钮重新可点
      // （按钮 disabled 说明 loading 还没复位——那正是 R11 要防的死锁）。
      const cycleDone = await waitFor(ws, `(() => {
        const r = document.querySelector('.retry')
        return !!r && r.disabled === false && document.querySelector('.view-error') !== null
      })()`, 8000)
      assert('一直失败时错误框仍在、且重试可再次点击（重试没有把错误吞掉、也没有卡在 loading）',
        cycleDone === true)
      assert('重试失败后仍没有曲目行', afterRetry.rowCount === 0, afterRetry.rowCount)
      // R17：失败一直没解除时也不能渲染「全部曲目 0 首」——那读起来像「曲库是空的」
      assert('R17：仍失败时页头不渲染总数（没有「0 首」）', afterRetry.count === null, afterRetry.count)

      await finishMode('第 1 页失败时渲染错误框且可重试（重试重发第 1 页，不跳页）')
    }

    // FAIL_TRACKS_ONCE：只失败第一次，重试必须真的把界面救回来
    const recovered = await waitFor(
      ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    console.log('\nR8 断言（重试后恢复）:')
    assert(`R8：重试后真的恢复了 ${PAGE_SIZE} 行`, recovered === true, afterRetry.rowCount)
    const recovered2 = await evaluate(ws, `(() => {
      const text = (el) => el ? el.textContent.trim() : null
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      return {
        errorBox: text(document.querySelector('.view-error')),
        firstTitle: text(rows[0]?.querySelector('.track-title-text')),
        lastTitle: text(rows[rows.length - 1]?.querySelector('.track-title-text')),
        count: text(document.querySelector('.view-count')),
        loadMorePresent: !!document.querySelector('.load-more'),
        // B1：分页控件现在是哨兵——「恢复了」这件事的唯一可见证据。
        sentinelPresent: !!document.querySelector('.list-sentinel'),
        banner: text(document.querySelector('.view-error-banner')),
      }
    })()`)
    console.log(`恢复后的快照: ${JSON.stringify(recovered2)}`)
    assert('恢复后错误框消失', recovered2.errorBox === null && recovered2.banner === null, `${recovered2.errorBox} | ${recovered2.banner}`)
    assert('恢复后首行是第 1 首（就是第 1 页的数据）', recovered2.firstTitle === '测试曲目 0001', recovered2.firstTitle)
    assert(`恢复后末行是第 ${PAGE_SIZE} 首`, recovered2.lastTitle === `测试曲目 ${String(PAGE_SIZE).padStart(4, '0')}`, recovered2.lastTitle)
    assert('恢复后总数正确', recovered2.count === `${TOTAL_TRACKS} 首`, recovered2.count)
    // B1（Critical）：这条原来断言的是 `loadMorePresent === true`，而 `.load-more`
    // 已随无限滚动一并删除，所以它**再也不可能通过**（该模式实测 exit 1）。
    // 它守的是 R8「首页失败 → 出现可用的重试 → 重试后界面照常可用」这条路径，
    // 正是本任务重构到的那条：分页控件现在是哨兵，就断言哨兵。
    assert('恢复后分页控件（哨兵）回来了（原先被 early return 一并吞掉）',
      recovered2.sentinelPresent === true, recovered2.sentinelPresent)
    assert('恢复后没有「加载更多」按钮（控件已删除，不是换了个名字隐藏）',
      recovered2.loadMorePresent === false, recovered2.loadMorePresent)

    const shotBack = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/library-retry-recovered.png', Buffer.from(shotBack.data, 'base64'))
    console.log('\n截图: probe-output/library-retry-recovered.png')

    await finishMode('第 1 页失败时渲染错误框、可重试，且重试后恢复为第 1 页')
  }

  // ---- R1：第 2 页失败（第 1 页已成功）不能抹掉已加载的 100 行，且必须能重试 ----
  if (FAIL_PAGE) {
    const firstPage = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`第 1 页正常渲染 ${PAGE_SIZE} 行`, firstPage === true)

    // Task B 之后没有按钮了，翻页靠把内容区滚到底。
    await scrollToBottom(ws)
    const bannerShown = await waitFor(ws, `document.querySelector('.view-error-banner') !== null`, 12_000)
    assert(`第 ${FAIL_PAGE} 页失败后渲染出行内提示条`, bannerShown === true)

    const r1 = await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      const text = (el) => el ? el.textContent.trim() : null
      const banner = document.querySelector('.view-error-banner')
      const retry = document.querySelector('.retry')
      const more = document.querySelector('.load-more')
      const area = document.querySelector('.content-area')
      const box = banner ? banner.getBoundingClientRect() : null
      return {
        rowCount: rows.length,
        firstTitle: text(rows[0]?.querySelector('.track-title-text')),
        lastTitle: text(rows[rows.length - 1]?.querySelector('.track-title-text')),
        heading: text(document.querySelector('.view-header h2')),
        count: text(document.querySelector('.view-count')),
        bannerPresent: !!banner,
        bannerRole: banner ? banner.getAttribute('role') : null,
        bannerText: text(banner),
        // B2：用户此刻停在列表底部（滚到底才触发的翻页）。提示条必须在**当前视口内**，
        // 否则「重试」就在用户上方约 4800px 处——旧版那个 .load-more 按钮本来是
        // 「够得着的重试」，它被删掉之后，只能靠 position: sticky 补上这个位置。
        scrolledToBottom: Math.round(area.scrollTop + area.clientHeight) >= area.scrollHeight - 4,
        scrollTop: Math.round(area.scrollTop),
        bannerBox: box ? { top: Math.round(box.top), bottom: Math.round(box.bottom), height: Math.round(box.height) } : null,
        bannerPosition: banner ? getComputedStyle(banner).position : null,
        bannerInViewport: box ? box.top >= 0 && box.bottom <= window.innerHeight : false,
        fullScreenError: text(document.querySelector('.view-error')),
        retryPresent: !!retry,
        retryText: text(retry),
        retryDisabled: retry ? retry.disabled : null,
        loadMorePresent: !!more,
        sentinelPresent: !!document.querySelector('.list-sentinel'),
      }
    })()`)
    console.log(`\nR1 捕获的 DOM 状态（第 ${FAIL_PAGE} 页失败后）:\n${JSON.stringify(r1, null, 2)}`)

    console.log('\nR1 断言:')
    assert(`已加载的 ${PAGE_SIZE} 行仍在屏幕上（没有被错误框替换）`, r1.rowCount === PAGE_SIZE, r1.rowCount)
    assert('首行仍是第 1 首（列表未被破坏）', r1.firstTitle === '测试曲目 0001', r1.firstTitle)
    assert(`末行仍是第 ${PAGE_SIZE} 首`, r1.lastTitle === `测试曲目 ${String(PAGE_SIZE).padStart(4, '0')}`, r1.lastTitle)
    assert('表头与总数仍在', r1.heading === '全部曲目' && r1.count === `${TOTAL_TRACKS} 首`, `${r1.heading} / ${r1.count}`)
    assert('错误渲染为行内提示条（不是整屏 view-error）', r1.fullScreenError === null && r1.bannerText?.startsWith('加载失败：') === true, `${r1.fullScreenError} | ${r1.bannerText}`)
    assert('提示条是 role=alert 的可访问节点', r1.bannerRole === 'alert', r1.bannerRole)
    assert('提示条里有「重试」控件', r1.retryPresent === true && r1.retryText === '重试', r1.retryText)
    assert('重试可点（loading 已复位）', r1.retryDisabled === false, r1.retryDisabled)
    // B2：翻页失败发生在用户**滚到底**之后，所以此刻用户就在底部。
    // 「重试」必须够得着——提示条吸顶（sticky）之后它就一直在视口里。
    assert('B2：翻页失败时用户正停在列表底部（这条断言的前提成立）',
      r1.scrolledToBottom === true, `scrollTop=${r1.scrollTop}`)
    assert('B2：提示条是 position: sticky（不是随内容滚走）', r1.bannerPosition === 'sticky', r1.bannerPosition)
    assert('B2：提示条**不需要滚动**就在视口里（重试够得着）',
      r1.bannerInViewport === true, `banner=${JSON.stringify(r1.bannerBox)}`)
    // Task B：翻页失败后【不能】自动重试。用户此刻就停在底部、哨兵还在视口里，
    // 观察器若在错误态下继续触发，一次瞬断会被放大成对一个坏服务端的死循环。
    // 恢复的唯一入口是提示条上那个「重试」。
    await sleep(1000)
    assert(`第 ${FAIL_PAGE} 页失败后没有自动重打（请求序列仍是 [1,${FAIL_PAGE}]）`,
      JSON.stringify(seen.trackPages) === JSON.stringify([1, FAIL_PAGE]), seen.trackPages)

    mkdirSync('probe-output', { recursive: true })
    const shotErr = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/library-page2-error.png', Buffer.from(shotErr.data, 'base64'))
    console.log('\n截图: probe-output/library-page2-error.png')

    // mock 只拒绝第一次，所以重试必须成功——且必须打在失败的那一页上
    await evaluate(ws, `document.querySelector('.retry').click(); true`)
    const retried = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE * 2}`, 15_000)
    const afterRetry = await evaluate(ws, SNAPSHOT)
    console.log(`\nR1 重试后的快照（节选）:\n${JSON.stringify({
      rowCount: afterRetry.rowCount,
      first: afterRetry.first?.title,
      lastTitle: afterRetry.lastTitle,
      count: afterRetry.count,
      errorBox: afterRetry.errorBox,
    }, null, 2)}`)

    console.log('\nR1 重试断言:')
    assert(`重试后补上第 ${FAIL_PAGE} 页，共 ${PAGE_SIZE * 2} 行`, retried === true && afterRetry.rowCount === PAGE_SIZE * 2, afterRetry.rowCount)
    assert(`请求页码序列为 ${JSON.stringify([1, FAIL_PAGE, FAIL_PAGE])}（重试打的是失败的那一页，不是第 1 页也不是下一页）`,
      JSON.stringify(seen.trackPages) === JSON.stringify([1, FAIL_PAGE, FAIL_PAGE]), seen.trackPages)
    assert('第 1 首仍在原位', afterRetry.first?.title === '测试曲目 0001', afterRetry.first?.title)
    assert(`末行是第 ${PAGE_SIZE * 2} 首（没有重复追加）`, afterRetry.lastTitle === `测试曲目 ${String(PAGE_SIZE * 2).padStart(4, '0')}`, afterRetry.lastTitle)
    assert('重试成功后提示条消失', (await evaluate(ws, `document.querySelector('.view-error-banner') === null`)) === true)

    await finishMode('第 2 页失败时保留已加载的列表、显示行内提示条、且能重试成功')
  }

  // ---- R2：某页少返时，下一页必须是 lastPage+1，不能从行数推算 ----
  if (SHORT_PAGE) {
    const firstPage = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE}`, 15_000)
    assert(`第 1 页正常渲染 ${PAGE_SIZE} 行`, firstPage === true)

    // Task B：滚到底代替点按钮。短页只补了 40 行（约 1900px），
    // 哨兵随之被推到视口外，所以下一次翻页仍然需要再滚一次——
    // 这恰好也证明了它不是「一到底就无限取」。
    await scrollToBottom(ws)
    const shortLoaded = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE + SHORT_SIZE}`, 15_000)
    assert(`第 ${SHORT_PAGE} 页只返回 ${SHORT_SIZE} 行，共 ${PAGE_SIZE + SHORT_SIZE} 行`, shortLoaded === true)

    // 关键一击：此时行数是 140，旧的 Math.floor(140/100)+1 会再拉一次第 2 页
    await scrollToBottom(ws)
    const thirdLoaded = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE + SHORT_SIZE + PAGE_SIZE}`, 15_000)
    assert(`再翻一次后共 ${PAGE_SIZE + SHORT_SIZE + PAGE_SIZE} 行`, thirdLoaded === true)

    const r2 = await evaluate(ws, `(() => {
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      const titles = rows.map(r => r.querySelector('.track-title-text').textContent.trim())
      const dup = (xs) => [...new Set(xs.filter((x, i) => xs.indexOf(x) !== i))]
      /* 第 141 行往后应当是第 3 页取回的 0201..0300（mock 的 page→区段映射，
         短页留下的 141..200 空洞是 mock 刻意造的）：重复追加第 2 页的话，
         这一段就会是 0101..0140。 */
      const tail = titles.slice(${PAGE_SIZE + SHORT_SIZE})
      return {
        rowCount: rows.length,
        firstTitle: titles[0],
        lastTitle: titles[titles.length - 1],
        count: document.querySelector('.view-count')?.textContent.trim() ?? null,
        duplicateTitles: dup(titles),
        uniqueTitles: new Set(titles).size,
        tailFromPage3: tail.length === ${PAGE_SIZE} && tail[0] === '测试曲目 0201' && tail[tail.length - 1] === '测试曲目 0300',
        tailSample: [tail[0], tail[tail.length - 1]],
      }
    })()`)
    console.log(`\nR2 观察到的 page 序列: ${JSON.stringify(seen.trackPages)}（另：每次返回 ${JSON.stringify(seen.trackReturned)} 行）`)
    console.log(`R2 DOM 快照:\n${JSON.stringify(r2, null, 2)}`)

    console.log('\nR2 断言:')
    assert('第 3 次请求的页码是 3（不是重复的第 2 页）', seen.trackPages[2] === 3, seen.trackPages)
    assert('完整页码序列为 [1,2,3]', JSON.stringify(seen.trackPages) === '[1,2,3]', seen.trackPages)
    assert('没有重复请求第 2 页（mock 只收到一次 page=2）', seen.trackPages.filter((p) => p === SHORT_PAGE).length === 1, seen.trackPages)
    assert('没有任何标题出现两次（guid 一一对应，没有重复行）', r2.duplicateTitles.length === 0, r2.duplicateTitles)
    assert('第 141 行起的 100 行来自第 3 页（0201..0300），不是第 2 页的第二次副本',
      r2.tailFromPage3 === true, r2.tailSample)
    // 第 3 页拿到的是第 201..300 首：末行是 0300 才说明第 3 次请求真的去取了【第 3 页】，
    // 而不是把第 2 页（0101..0140）又追加了一遍。
    assert('末行是第 3 页的最后一首（测试曲目 0300），证明确实取的第 3 页',
      r2.lastTitle === `测试曲目 ${String(PAGE_SIZE * 3).padStart(4, '0')}`, r2.lastTitle)
    assert(`行数 = 100 + 40 + 100 = ${PAGE_SIZE + SHORT_SIZE + PAGE_SIZE}（追加，条目数与请求一致）`,
      r2.rowCount === PAGE_SIZE + SHORT_SIZE + PAGE_SIZE, r2.rowCount)
    assert('总数显示不变', r2.count === `${TOTAL_TRACKS} 首`, r2.count)

    mkdirSync('probe-output', { recursive: true })
    const shotShort = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/library-short-page.png', Buffer.from(shotShort.data, 'base64'))
    console.log('\n截图: probe-output/library-short-page.png')

    await finishMode('某页少返时页码仍严格递增，没有重复追加')
  }

  // ---- R4：封面地址解析成功但上游 404，必须退回占位块而不是破图 ----
  if (MISSING_COVER) {
    const coversSettled = await waitFor(
      ws,
      `document.querySelectorAll('img.cover').length === ${IMG_COVERS}
       && document.querySelectorAll('.cover-placeholder').length === ${NULL_COVERS}
       && [...document.querySelectorAll('img.cover')].every(i => i.complete && i.naturalWidth > 0)`,
      15_000
    )
    assert(`封面稳定：${IMG_COVERS} 张缩略图全部加载成功、${NULL_COVERS} 行占位块`, coversSettled === true)

    const r4 = await evaluate(ws, `(() => {
      const imgs = [...document.querySelectorAll('img.cover')]
      const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
      /* 第 11 首（n=11）的 coverId 是 mock 会 404 的值 */
      const row11 = rows[10]
      return {
        rowCount: rows.length,
        coverImgs: imgs.length,
        coverPlaceholders: document.querySelectorAll('.cover-placeholder').length,
        /* 破图 = complete 且 naturalWidth 为 0 —— R4 修好前这里非 0 */
        brokenImgs: imgs.filter(i => i.complete && i.naturalWidth === 0).length,
        imgsWithSrc: imgs.filter(i => i.getAttribute('src')).length,
        pendingImgs: imgs.filter(i => !i.getAttribute('src')).length,
        row11HasImg: !!row11.querySelector('img.cover'),
        row11HasPlaceholder: !!row11.querySelector('.cover-placeholder'),
        row11Title: row11.querySelector('.track-title-text').textContent.trim(),
        row11PlaceholderLabel: row11.querySelector('.cover-placeholder')?.getAttribute('aria-label') ?? null,
      }
    })()`)
    console.log(`\nR4 捕获的 DOM 状态:\n${JSON.stringify(r4, null, 2)}`)
    console.log(`mock 按 coverId 回 404 的次数: ${seen.cover404}`)

    console.log('\nR4 断言:')
    assert('mock 确实对坏 coverId 回了 404（地址是「解析成功但取不回来」）', seen.cover404 > 0, seen.cover404)
    assert('没有破图（complete 且 naturalWidth=0 的 <img> 为 0）', r4.brokenImgs === 0, r4.brokenImgs)
    assert('没有 src 为空 / 未捕获错误的 <img>', r4.pendingImgs === 0, r4.pendingImgs)
    assert('404 的那一行渲染为 .cover-placeholder 而不是 <img>', r4.row11HasPlaceholder === true && r4.row11HasImg === false, `placeholder=${r4.row11HasPlaceholder} img=${r4.row11HasImg}`)
    assert('占位块带 alt（aria-label 为曲名）', r4.row11PlaceholderLabel === r4.row11Title, r4.row11PlaceholderLabel)
    assert(`占位块 ${NULL_COVERS} = 无 coverId 的 ${NO_COVER_ID} + 404 回退的 ${MISSING_COVERS}；缩略图 ${IMG_COVERS}`,
      r4.coverPlaceholders === NULL_COVERS && r4.coverImgs === IMG_COVERS, `${r4.coverPlaceholders}/${r4.coverImgs}`)

    mkdirSync('probe-output', { recursive: true })
    const shotCover = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
    writeFileSync('probe-output/library-cover-404.png', Buffer.from(shotCover.data, 'base64'))
    console.log('\n截图: probe-output/library-cover-404.png')

    await finishMode('封面取不回来时回退为占位块，没有破图')
  }

  const tableReady = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length > 0`, 15000)
  assert('曲目表已渲染出行', tableReady === true)

  const after = await evaluate(ws, `document.body.innerText.trim()`)
  console.log(`\n登录后界面（前 40 行）:\n${after.split('\n').slice(0, 40).map((l) => '  ' + l).join('\n')}`)

  const hasError = await evaluate(ws, `document.querySelector('.login-error')?.textContent ?? null`)
  console.log(`\n登录错误框: ${JSON.stringify(hasError)}`)

  // ---- 第一页断言 ----
  // 封面地址是异步经 IPC 从主进程拿的，图本身还要再下载一次；
  // 不等它稳定就快照，会把「还没加载完」误判成「封面坏了」。
  const coversSettled = await waitFor(
    ws,
    `document.querySelectorAll('img.cover').length === ${IMG_COVERS}
     && [...document.querySelectorAll('img.cover')].every(i => i.complete && i.naturalWidth > 0)`,
    15_000
  )
  assert('封面全部加载完成', coversSettled === true)

  const p1 = await evaluate(ws, SNAPSHOT)
  console.log(`\n第一页快照:\n${JSON.stringify(p1, null, 2)}`)

  console.log('\n第一页断言:')
  assert('标题为「全部曲目」', p1.heading === '全部曲目', p1.heading)
  assert(`总数显示 ${TOTAL_TRACKS} 首`, p1.count === `${TOTAL_TRACKS} 首`, p1.count)
  // 列序**照官方**：官方那张表是 # | 歌曲 | 专辑 | 收藏 | 时长 | 大小 | 格式，
      // 其中「歌曲」一格是曲名 + 艺术家上下两行（艺术家不再是独立一列）。
      // Task C 那版是 #/标题/艺术家/专辑/时长——这条断言钉的是列序本身，
      // 改版时必须跟着改，不能删。
      assert('表头列为 #/歌曲/专辑/收藏/时长/大小/格式',
        JSON.stringify(p1.headCols) === JSON.stringify(['#', '歌曲', '专辑', '收藏', '时长', '大小', '格式']),
        p1.headCols)
  assert(`首页正好 ${PAGE_SIZE} 行（分页生效，没有拉全量）`, p1.rowCount === PAGE_SIZE, p1.rowCount)
  assert('第 1 行序号为 1', p1.first?.index === '1', p1.first?.index)
  assert('第 1 行标题正确', p1.first?.title === '测试曲目 0001', p1.first?.title)
  assert('第 1 行歌手为「歌手丙」（单艺术家）', p1.first?.artist === '歌手丙', p1.first?.artist)
  assert('第 2 行歌手为「歌手甲、歌手乙」（多艺术家顿号连接）', p1.second?.artist === '歌手甲、歌手乙', p1.second?.artist)
  assert('第 1 行专辑为「测试专辑 1」', p1.first?.album === '测试专辑 1', p1.first?.album)
  assert('时长格式为 m:ss（4:18）', p1.first?.duration === '4:18', p1.first?.duration)
  assert(`无封面的 ${NULL_COVERS} 首渲染为占位块`, p1.coverPlaceholders === NULL_COVERS, p1.coverPlaceholders)
  assert(`有封面的 ${IMG_COVERS} 首渲染为缩略图`, p1.coverImgs === IMG_COVERS, p1.coverImgs)
  assert('封面经本地代理真的加载成功（naturalWidth > 0）', p1.coverLoaded === IMG_COVERS, `${p1.coverLoaded}/${p1.coverImgs}`)
  // R6：mock 服务端也在 127.0.0.1 上，只比 startsWith('http://127.0.0.1:') 区分不出
  // 「走了本地 relay」和「直连了 mock」。必须比到端口为止。
  // 用 URL.origin 精确比对而不是字符串前缀：relay 端口 12345 会误撞 mock 端口 1234 的前缀。
  const coverSrc = typeof p1.coverSrcSample === 'string' ? new URL(p1.coverSrcSample) : null
  assert('封面地址是 127.0.0.1 上的本地代理，且确实不是 mock 服务端（走了 relay 而非直连）',
    coverSrc !== null
      && coverSrc.hostname === '127.0.0.1'
      && coverSrc.origin !== mockOrigin
      && coverSrc.pathname.startsWith('/cover/')
      && coverSrc.searchParams.get('t') !== null,
    p1.coverSrcSample)
  // 尺寸钉的是**官方值** 40px（行高 48px）。Task C 那版是 52px「宽松大封面」，
  // 向官方看齐就是反过来一档——这条断言跟着官方走，见 TrackList 的 COVER_SIZE。
  assert('缩略图为 40×40（官方尺寸，行高 48px）',
    p1.thumbBox?.w === 40 && p1.thumbBox?.h === 40, p1.thumbBox)
  // 官方那三列的内容：大小是「124 MB」这种格式化结果，格式取 audioSpec.format，
  // 收藏列是只读状态（第 1 首已收藏、第 2 首未收藏，两种形态各钉一次）。
  assert('大小列为「124 MB」（字节数已格式化，不是原始 size）', p1.first?.size === '124 MB', p1.first?.size)
  assert('格式列取自 audioSpec.format（FLAC）', p1.first?.format === 'FLAC', p1.first?.format)
  assert('收藏列反映 isFavorite（第 1 首已收藏 → col-fav--on）',
    p1.first?.favOn === true && p1.second?.favOn === false, `${p1.first?.favOn}/${p1.second?.favOn}`)
  assert('无错误框 / 无 loading 残留', p1.errorBox === null && p1.loading === null)
  // Task B：翻页控件由「加载更多」按钮换成了无限滚动的哨兵。
  // 这里**必须**同时钉住「哨兵在」与「按钮没了」：只断言后者的话，
  // 把整段翻页逻辑删掉也能通过。
  assert('首页底部是无限滚动的哨兵（1066 > 100，还有下一页）', p1.sentinelPresent === true, p1.sentinelPresent)
  assert('DOM 里不再有「加载更多」按钮（控件已删除，不是隐藏）', p1.loadMorePresent === false && p1.loadMoreText === null, `${p1.loadMorePresent}/${p1.loadMoreText}`)
  assert('第 1 页请求 size 参数 = PAGE_SIZE', seen.trackSizes[0] === PAGE_SIZE, seen.trackSizes)
  assert('渲染进程 localStorage / sessionStorage 为空', p1.localStorage === 0 && p1.sessionStorage === 0, `${p1.localStorage}/${p1.sessionStorage}`)

  // ---- 截图（直接抓渲染进程画面，不受窗口遮挡影响） ----
  mkdirSync('probe-output', { recursive: true })
  const shot1 = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
  writeFileSync('probe-output/library-page1.png', Buffer.from(shot1.data, 'base64'))
  console.log('\n截图: probe-output/library-page1.png')

  // ---- 滚到底：自动取下一下页（控件已经没有了） ----
  const scrolledToBottom = await scrollToBottom(ws)
  console.log(`\n把内容区滚到底（scrollTop=${scrolledToBottom}），等哨兵触发翻页…`)
  const appended = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length === ${PAGE_SIZE * 2}`, 15000)
  assert(`滚到底自动加载出第 2 页（行数变为 ${PAGE_SIZE * 2}，全程没有任何按钮可点）`, appended === true)

  const p2 = await evaluate(ws, SNAPSHOT)
  console.log(`\n第二页快照（节选）:\n${JSON.stringify({ rowCount: p2.rowCount, first: p2.first, second: p2.second, lastTitle: p2.lastTitle, count: p2.count }, null, 2)}`)

  console.log('\n翻页断言:')
  assert('总数不变（追加而非重建）', p2.count === `${TOTAL_TRACKS} 首`, p2.count)
  assert(`行数 ${PAGE_SIZE * 2}（追加而非替换）`, p2.rowCount === PAGE_SIZE * 2, p2.rowCount)
  assert('原第 1 行仍在原位（未被第 2 页覆盖）', p2.first?.title === '测试曲目 0001', p2.first?.title)
  assert(`最后一行是第 ${PAGE_SIZE * 2} 首`, p2.lastTitle === `测试曲目 ${String(PAGE_SIZE * 2).padStart(4, '0')}`, p2.lastTitle)
  assert('请求页码序列为 [1, 2]', JSON.stringify(seen.trackPages) === '[1,2]', seen.trackPages)
  assert('两次请求 size 都是 PAGE_SIZE', JSON.stringify(seen.trackSizes) === `[${PAGE_SIZE},${PAGE_SIZE}]`, seen.trackSizes)
  assert('哨兵仍在（还有第 3 页）', p2.sentinelPresent === true)

  const shot2 = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
  writeFileSync('probe-output/library-page2.png', Buffer.from(shot2.data, 'base64'))
  console.log('\n截图: probe-output/library-page2.png')

  // 滚到底再看一眼。
  //
  // 注意：**不能**断言「末行在视口里」。滚到底这个动作本身就会让哨兵进入视口、
  // 触发下一页，等我们做测量时列表已经又长了 100 行——那是无限滚动正常的产物，
  // 不是布局错位。能稳定断言的是结构：哨兵紧跟在最后一行之后。
  await scrollToBottom(ws)
  await sleep(300)
  const bottom = await evaluate(ws, `(() => {
    const area = document.querySelector('.content-area')
    const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
    const last = rows[rows.length - 1].getBoundingClientRect()
    const sentinel = document.querySelector('.list-sentinel').getBoundingClientRect()
    return {
      scrollTop: Math.round(area.scrollTop),
      scrollHeight: area.scrollHeight,
      clientHeight: area.clientHeight,
      rowCount: rows.length,
      lastRowBottom: Math.round(last.bottom),
      sentinelTop: Math.round(sentinel.top),
      sentinelHeight: Math.round(sentinel.height),
      viewportHeight: window.innerHeight,
      horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
    }
  })()`)
  console.log(`\n滚到底部:\n${JSON.stringify(bottom, null, 2)}`)
  console.log('\n底部断言:')
  assert('列表可纵向滚动（内容高于视口）', bottom.scrollHeight > bottom.clientHeight, `${bottom.scrollHeight}/${bottom.clientHeight}`)
  assert('滚到底动作确实把内容区滚下去了（scrollTop > 0）', bottom.scrollTop > 0, bottom.scrollTop)
  assert('哨兵紧跟在最后一行之后（它是「快到底」的唯一触发点）',
    bottom.sentinelTop >= bottom.lastRowBottom, `${bottom.sentinelTop} >= ${bottom.lastRowBottom}`)
  assert('哨兵高度为 0（它只是个触发器，不占视觉位置）', bottom.sentinelHeight === 0, bottom.sentinelHeight)
  assert('无横向溢出', bottom.horizontalOverflow === false)

  const shot3 = await cdp(ws, 'Page.captureScreenshot', { format: 'png' })
  writeFileSync('probe-output/library-page2-bottom.png', Buffer.from(shot3.data, 'base64'))
  console.log('\n截图: probe-output/library-page2-bottom.png')

  // ---- R6：一直滚到底，把最后一页（1066 = 10×100 + 66）走完 ----
  // mock 故意用 1066 而不是 PAGE_SIZE 的整数倍，最后一页的边界以前从未被跑到。
  const totalPages = Math.ceil(TOTAL_TRACKS / PAGE_SIZE)
  console.log(`\n一直滚到最后一页（共 ${totalPages} 页，末页应为 ${TOTAL_TRACKS % PAGE_SIZE} 行）:`)
  // 用「行数不再增长就停」而不是「跑满 totalPages 次」：上面那次滚到底
  // 已经可能顺手多带了一页（哨兵进入视口是本动作的固有副作用），
  // 按次数循环会因此差一页，把一次正确的翻页报成失败。
  for (let guard = 0; guard < totalPages + 2; guard++) {
    const before = await evaluate(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length`)
    if (before >= TOTAL_TRACKS) break
    await scrollToBottom(ws)
    // 一次滚动必须就能翻页。
    //
    // B7 之前这里有「最多再滚 2 次」的有界重试，用来容忍「哨兵停在视口里、相交状态
    // 没变化、观察器不再回调」这个真实缺陷——那让测试对缺陷免疫。缺陷已在
    // TrackList 修掉（布防后当场复查哨兵是否已经在视口里），重试随之回退：
    // 再落空就是产品真的停住了，判负并打印现场。
    const grew = await waitFor(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length > ${before}`, 20_000)
    const now = await evaluate(ws, `document.querySelectorAll('.track-row:not(.track-row--head)').length`)
    console.log(`  滚到底: ${before} → ${now} 行`)
    assert(`滚到底后行数增加（${before} → ${now}）`, grew === true)
    if (!grew) {
      const diag = await evaluate(ws, `(() => {
        const area = document.querySelector('.content-area')
        const s = document.querySelector('.list-sentinel')
        const r = s ? s.getBoundingClientRect() : null
        const t = (el) => el ? el.textContent.trim() : null
        return {
          scrollTop: Math.round(area.scrollTop),
          scrollHeight: area.scrollHeight,
          clientHeight: area.clientHeight,
          sentinelTop: r ? Math.round(r.top) : null,
          sentinelBottom: r ? Math.round(r.bottom) : null,
          viewport: window.innerHeight,
          sentinelPresent: !!s,
          loading: t(document.querySelector('.view-loading')),
          banner: t(document.querySelector('.view-error-banner')),
        }
      })()`)
      console.log(`  诊断（没增长时的现场）: ${JSON.stringify(diag)}`)
      break
    }
  }

  // 到底之后再滚一次：不该再发出任何请求（哨兵不该无限重试）。
  // 「按钮消失」这个旧断言在这里换成了更强的形式——它不是「控件没了」，
  // 而是「已经到底之后，再滚也不会多打一次请求」。
  const trackListCallsAtEnd = seen.trackList
  await scrollToBottom(ws)
  await sleep(800)
  assert('到底后再滚到底不会多发请求（哨兵不空转）', seen.trackList === trackListCallsAtEnd, `${trackListCallsAtEnd} → ${seen.trackList}`)

  const last = await evaluate(ws, `(() => {
    const rows = [...document.querySelectorAll('.track-row:not(.track-row--head)')]
    const titles = rows.map(r => r.querySelector('.track-title-text').textContent.trim())
    const indexes = rows.map(r => r.querySelector('.col-index').textContent.trim())
    return {
      rowCount: rows.length,
      firstTitle: titles[0],
      lastTitle: titles[titles.length - 1],
      lastIndex: indexes[indexes.length - 1],
      uniqueTitles: new Set(titles).size,
      uniqueIndexes: new Set(indexes).size,
      /* 序号由位置推出，天然连续；真正要钉的是「第 N 行就是第 N 首」，
         重复追加 / 漏页都会让它在某个位置错开。 */
      titleMatchesIndex: titles.every((t, i) => t === '测试曲目 ' + String(i + 1).padStart(4, '0')),
      count: document.querySelector('.view-count')?.textContent.trim() ?? null,
      loadMorePresent: document.querySelector('.load-more') !== null,
      sentinelPresent: document.querySelector('.list-sentinel') !== null,
      coverImgs: document.querySelectorAll('img.cover').length,
      coverPlaceholders: document.querySelectorAll('.cover-placeholder').length,
      errorBox: document.querySelector('.view-error')?.textContent.trim() ?? null,
      banner: document.querySelector('.view-error-banner')?.textContent.trim() ?? null,
    }
  })()`)
  console.log(`\n最后一页快照:\n${JSON.stringify(last, null, 2)}`)
  console.log(`每页实际返回行数: ${JSON.stringify(seen.trackReturned)}`)

  console.log('\n最后一页断言:')
  assert(`行数等于总数 ${TOTAL_TRACKS}`, last.rowCount === TOTAL_TRACKS, last.rowCount)
  assert('页码序列为 1..' + totalPages, JSON.stringify(seen.trackPages) === JSON.stringify(Array.from({ length: totalPages }, (_, i) => i + 1)), seen.trackPages)
  assert('每次请求 size 都是 PAGE_SIZE', seen.trackSizes.every((s) => s === PAGE_SIZE) && seen.trackSizes.length === totalPages, seen.trackSizes)
  assert(`最后一页只返回 ${TOTAL_TRACKS % PAGE_SIZE} 行`, seen.trackReturned[seen.trackReturned.length - 1] === TOTAL_TRACKS % PAGE_SIZE, seen.trackReturned.slice(-3))
  assert('倒数第二页仍是满页（对照，证明末页是边界而不是提前截断）', seen.trackReturned[seen.trackReturned.length - 2] === PAGE_SIZE, seen.trackReturned.slice(-3))
  assert('「加载更多」按钮不存在（控件已删除）', last.loadMorePresent === false)
  assert('到底后哨兵仍在 DOM 里但不再触发（有下一页才武装）', last.sentinelPresent === true, last.sentinelPresent)
  assert(`末行是第 ${TOTAL_TRACKS} 首`, last.lastTitle === `测试曲目 ${TOTAL_TRACKS}`, last.lastTitle)
  assert(`末行序号为 ${TOTAL_TRACKS}`, last.lastIndex === String(TOTAL_TRACKS), last.lastIndex)
  assert('没有重复标题（每首只出现一次）', last.uniqueTitles === last.rowCount, `${last.uniqueTitles}/${last.rowCount}`)
  assert('序号连续 1..N 且与数据一一对应（第 N 行就是第 N 首）', last.uniqueIndexes === last.rowCount && last.titleMatchesIndex === true, `${last.uniqueIndexes}/${last.rowCount} match=${last.titleMatchesIndex}`)
  assert('每行恰好一个封面元素（缩略图或占位块）', last.coverImgs + last.coverPlaceholders === last.rowCount, `${last.coverImgs}+${last.coverPlaceholders}`)
  assert('全程无错误框 / 无提示条', last.errorBox === null && last.banner === null, `${last.errorBox} | ${last.banner}`)

  // 1066 行（每行一个封面）时截一张图要在合成器里等一个完整帧，
  // 20 秒的默认超时不够——PLAYER 模式的截图也是显式给 60 秒的。
  const shot4 = await cdp(ws, 'Page.captureScreenshot', { format: 'png' }, 60_000)
  writeFileSync('probe-output/library-last-page.png', Buffer.from(shot4.data, 'base64'))
  console.log('\n截图: probe-output/library-last-page.png')

  console.log(`\nmock NAS 收到的请求: ${JSON.stringify({
    access_code_verify: seen.accessCode, login: seen.login, sys_config: seen.sysConfig,
    track_list: seen.trackList, static_cover: seen.cover,
  })}`)
  console.log(`track/list 的 page 参数: ${JSON.stringify(seen.trackPages)}`)
  console.log(`登录请求携带的 cookie: ${seen.cookie ?? '（无）'}`)

  assert('登录成功（无错误框）', hasError === null, hasError)
  assert(`track/list 被真实调用 ${totalPages} 次（每页一次）`, seen.trackList === totalPages, seen.trackList)
  assert('封面走的是 static/cover 路径', seen.cover > 0, seen.cover)

  ok = failures.length === 0
  console.log(`\n结论: ${ok ? '✅ 登录后曲目表按页渲染、翻页为追加、最后一页（1066 = 10×100 + 66）边界正确' : `❌ 有 ${failures.length} 条断言未通过: ${failures.join('; ')}`}`)
  process.exitCode = ok ? 0 : 1
} catch (err) {
  console.error('\n验证失败:', err.message)
  process.exitCode = 1
} finally {
  try { app?.kill() } catch { /* 已退出 */ }
  killKeyHolder()
  await new Promise((r) => server.close(r))
  if (cdn) await new Promise((r) => cdn.server.close(r))
}
