# Phase 1「能听歌」实现计划

## 终审修复 —— 第二轮（换栈引入的回归）

**C5（Critical）`redirect: 'manual'` 在 `net.fetch` 下会抛异常，C2 整段是死代码。**
实测（Electron 33.4.11）：`net.fetch(url, { redirect: 'manual' })` **抛
`"Redirect was cancelled"`**，而不是返回 3xx 响应。于是
`first.status >= 300` 那条分支**永远走不到**，任何 302 的流或封面都变成 relay 502。
这是 C1 换栈引入的**回归**：网盘曲目（302 跳 CDN）与封面重定向在 undici 下本来是好的。

**修法：删掉手动的同源/跨源 cookie 判断，改用 `redirect: 'follow'`。**
Chromium 的 cookie 会话本来就按主机隔离，而 `music-token` / `os-access-code`
都是 host-only cookie——跨源重定向**自动**不会带上它们。
这正是 C2 想防的泄漏，且不需要手工检查状态码。
（若将来确实需要观察 3xx，`net.request` 才支持 manual，`net.fetch` 不支持。）

**C6（Important）cookie 写入是 fire-and-forget，与注释承诺的顺序不符。**
`index.ts` 里是 `void jar.set(...)`，而 `app.ts` 的注释写着
「token 必须在渲染进程拉取之前就位」。promise 没被 await，所以没有顺序保证：
真实的、会校验鉴权的 NAS 可能让第一次 `listTracks` 撞上 401。
让 `onSessionToken` 返回该 promise，并在 `login()` 返回前 `await`。

**C7（Minor）手动 `Cookie` 头现在是死代码。**
`net.fetch` 会静默丢弃它（已实测）。留着会误导读者以为头在起作用，
而实际是会话 cookie 在送货。删掉。

**C8（Minor）失败的重新登录没有清掉旧 token。**
`login()` 的 catch 分支应调 `onSessionToken(origin, null)`。
今天无害（relay 已关、没有发往该源的流量），但「登出即移除」这个不变量要名副其实。

**C9（Minor）IPv6 白名单不匹配。**
`new URL('https://[::1]:x').hostname` 是**带方括号**的 `[::1]`，
而 Chromium 传给 verifyProc 的是不带括号的 `::1` —— IPv6 的自签 NAS 会被拒。

**C10（Minor）`setCertificateVerifyProc` 的结果会被网络服务缓存**，
已放行的主机会保持放行直到缓存清除。本应用无登出后访问旧源的流量，故无害，但值得知情。

---

## 终审（整分支评审）修复要求 —— 必须先做

整分支评审发现一条 **Critical**，任何单任务评审都看不到：
**自签证书策略对真实流量完全无效，应用连不上用户的 NAS。**

### 实测数据（Electron 33，本机，自签 HTTPS 服务端）

| 方式 | 结果 |
|---|---|
| 全局 `fetch`（undici，**应用现状**） | 失败 `DEPTH_ZERO_SELF_SIGNED_CERT` |
| `net.fetch`（Chromium 栈） | 失败 `net::ERR_CERT_AUTHORITY_INVALID` |
| `app.on('certificate-error')` | **两条栈都不触发，0 次** |
| `net.fetch` + `session.setCertificateVerifyProc` | **成功 HTTP 200** |

根因：主进程的所有请求走 Node 的 undici `fetch`，它**不走 Chromium 网络栈**，
而 `certificate-error` 是 Chromium 栈才有的事件。渲染进程按设计不发请求、
relay 是 127.0.0.1 明文 HTTP，所以 `net.ts` 装的那个监听器**对任何真实流量都不会触发**。
线索其实早在 Phase 0 就出现过：`scripts/probe.mjs` 需要
`NODE_TLS_REJECT_UNAUTHORIZED = '0'` 才能连上真实 NAS——当时没往下追。

**C1（Critical）网络改走 `net.fetch`，证书钩子换成 `setCertificateVerifyProc`。**
两件事必须一起做，只做一件都不通（见上表）。
- `src/main/net.ts`：把 `app.on('certificate-error')` 换成
  `session.defaultSession.setCertificateVerifyProc((req, cb) => cb(allowed ? 0 : -2))`，
  白名单判定仍复用 `isAllowedHost`（`0` 放行 / `-2` 拒绝 / `-3` 用 Chromium 默认）。
  保持幂等与「拒绝先于通知」的既有语义。
- **注入方式必须保持可测性**：`client.ts` 的 `fetchImpl` 与 `app.ts` 的 relay 上游
  都已经/可以走依赖注入，**不要在 `client.ts` 或 `app.ts` 里 `import { net } from 'electron'`**
  ——那两个文件是 Electron-free 的，223 个单测依赖这一点。
  在 `index.ts`（已经 import electron）里把 `net.fetch` 传进 `AppDeps`。
- 单测里传假 fetch，行为不变。
- **必须补一条自签 HTTPS 的端到端验证**：起一个本地自签 HTTPS 服务端，
  证明修复后能连通、且白名单外的主机仍被拒。这条是本 Critical 的回归网——
  现有四个 harness 模式全跑明文 127.0.0.1，**结构上不可能发现它**。

### 同时修（Important）

**C2** `src/main/app.ts` 的 `upstreamCover` 缺 `redirect: 'manual'` 与同源判断，
与 stream 那条不对称。今天靠运行时行为安全，但 C1 换成 `net.fetch` 后重定向语义会变，
必须一并显式化。

**C3** `save()` 无条件持久化 `accessCode`（勾不勾「记住密码」都存），
而启动时**没有任何代码消费它**。Phase 1 不用就少存一个秘密。

**C4** relay 的上游闭包捕获的是**可变的** `client` 而非当初构建它的那个。
今天靠「一次只有一个活跃 relay」维持正确，但任何让 relay 跨 `client` 重赋值存活的路径
都会静默注入错误会话的凭据——这是泄漏向量而不只是 bug。
把 `next` 显式传进闭包。

### 终审对 25 条累积 Minor 的分诊

- **必须合并前修**：无（阻塞项是 C1，它不在那 25 条里）
- **建议随 C1 一起修**：ledger #16（upstreamCover 重定向）、#24（登出重置在 await 之后）
- **记为后续工单**：#6、#12、#14、#5、#10
- **可保留**：其余

---



> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建一个能登录自建飞牛音乐、浏览音乐库、播放并拖进度条的 Electron 桌面客户端。

**Architecture:** 主进程独占所有网络与凭据（渲染进程通过 IPC 调用，`contextIsolation: true` + `nodeIntegration: false`）。
音频流经由主进程内嵌的 `127.0.0.1` 本地代理转发，以解决 `<audio>` 无法自定义请求头的问题并原样透传 HTTP Range。
渲染进程只做 UI 与音频播放。

**Tech Stack:** Electron 33、electron-vite、React 18、TypeScript 5、Zustand 4、Vitest、pnpm

## Global Constraints

- 包管理一律用 **pnpm**，不使用 npm / yarn。
- TypeScript `strict: true`，禁止 `any`（确需时用 `unknown` + 收窄）。
- 渲染进程**禁止** `nodeIntegration`；所有系统能力经 `contextBridge` 暴露。
- **凭据（访问码、密码、token）只能存在于主进程内存**，绝不进入渲染进程、绝不写入日志。
- 密码持久化默认关闭；用户勾选「记住密码」才存，且必须经 `safeStorage` 加密。
- 自签证书**只对用户配置的那一个主机**放行，禁止全局 `rejectUnauthorized: false`。
- 本地流代理**只绑定 `127.0.0.1`**，并校验一次性令牌。
- API 基址与端点常量集中在 `src/main/api/endpoints.ts`，不得散落硬编码。
- 所有 IPC 调用返回 `Result<T>`，不跨进程抛异常。
- **测试固件中禁止出现真实凭据**（访问码、密码、真实用户名、真实 NAS 地址）。
  一律用 `test-access-code` / `testuser` / `https://nas.example` 之类的占位值。
  真实凭据一旦进入 git 历史便无法撤回。
- **在 Bash 工具中启动 Electron 必须加 `env -u ELECTRON_RUN_AS_NODE`**。
  harness 注入了 `ELECTRON_RUN_AS_NODE=1`，会让 electron.exe 退化成普通 Node 运行，
  `import { app } from 'electron'` 会以 `cjsPreparseModuleExports` 报错——看起来像版本缺陷，实际不是。
  用户自己的终端没有这个变量，不受影响。
- 提交信息用中文，格式 `type(scope): 描述`。
- 直接 `git commit`，不要传 `-c user.name=` / `-c user.email=`（本机全局配置已有正确身份）。
- 每条提交信息末尾**必须**带空行 + `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
  用 `git commit -m "..." -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"`，
  或 amend 时补上。此前漏加的提交不追溯重写。

---

## 关键契约（实测，违反必然出 bug）

以下四条来自 `docs/api-contract.md`，是 Phase 0 对真实实例验证的结果：

1. **访问码端点在站点根路径** `{origin}/access_code_verify`，**不在** `/music` 前缀下。
   请求头 `x-access-code: base64(UTF-8(码))` + `x-access-source: app`。
   成功返回 **204** 且 `Set-Cookie: os-access-code`。
   **成功时响应头仍带 `X-Trim-Safe-Code-Challenge: 1`——不能用它判断，必须看状态码。**
2. **登录后 token 在 JSON body 的 `data.userToken`（32 字符），不是 Set-Cookie。**
   后续请求用 `Cookie: music-token=<token>`。
3. **参数名陷阱**：`lyric/list` 用 `trackGUID`；`search/*` 用 `q`。写错都返回 `code 100002`，**HTTP 仍是 200**。
4. **`track/stream` 支持 Range**：附 `Range: bytes=0-1023` 返回 `206` + `Content-Range`。
   网盘曲目会 302 跳 CDN——同源跳转保留 `music-token`，跨源必须剥离。

**响应信封**：`{ code, msg, data }`，`code === 0` 为成功。业务错误**仍返回 HTTP 200**。
token 失效：HTTP **401** 且 `code === 99999`，`msg === "INVALID TOKEN"`。

**免鉴权端点**：`GET /sys/config`、`GET /initialization/state`（用于启动探测，`/health` 不存在）。

---

## 文件结构

```
fnmusic/
├─ package.json
├─ electron.vite.config.ts
├─ tsconfig.json / tsconfig.node.json / tsconfig.web.json
├─ vitest.config.ts
├─ src/
│  ├─ shared/
│  │  └─ types.ts                 # 主进程与渲染进程共用的类型（无运行时依赖）
│  ├─ main/
│  │  ├─ index.ts                 # 应用入口：窗口、生命周期、组装各模块
│  │  ├─ api/
│  │  │  ├─ endpoints.ts          # 端点路径常量（唯一来源）
│  │  │  ├─ envelope.ts           # 信封解析、错误码映射（纯函数，易测）
│  │  │  ├─ cookies.ts            # 极简 cookie jar（Node fetch 无内置）
│  │  │  └─ client.ts             # FnMusicClient：访问码 / 登录 / 请求
│  │  ├─ credentials.ts           # safeStorage 凭据持久化
│  │  ├─ net.ts                   # 自签证书放行策略
│  │  ├─ relay.ts                 # 本地音频流代理（Range 透传）
│  │  ├─ ipc.ts                   # IPC handlers 注册
│  │  └─ system/
│  │     ├─ tray.ts               # 托盘图标与菜单
│  │     └─ mediaKeys.ts          # 全局媒体键 + Windows SMTC
│  ├─ preload/
│  │  └─ index.ts                 # contextBridge 暴露 window.fnmusic
│  └─ renderer/
│     ├─ index.html
│     └─ src/
│        ├─ main.tsx
│        ├─ App.tsx               # 顶层：未登录显示 LoginView，已登录显示主界面
│        ├─ stores/
│        │  ├─ authStore.ts       # 登录状态
│        │  ├─ libraryStore.ts    # 曲目/专辑/艺术家分页数据
│        │  └─ playerStore.ts     # 播放队列、当前曲目、进度
│        ├─ audio/engine.ts       # HTML5 Audio 封装（含进度、音量）
│        ├─ views/
│        │  ├─ LoginView.tsx      # 访问码 + 账号密码
│        │  ├─ TracksView.tsx     # 曲目表
│        │  ├─ AlbumsView.tsx     # 专辑网格
│        │  └─ ArtistsView.tsx    # 艺术家列表
│        └─ components/
│           ├─ Sidebar.tsx
│           ├─ ContentArea.tsx
│           ├─ PlayerBar.tsx
│           └─ SeekBar.tsx
└─ tests/
   ├─ helpers/mockServer.ts       # 模拟飞牛音乐服务端（含 Range 支持）
   ├─ envelope.test.ts
   ├─ client.test.ts
   ├─ relay.test.ts
   └─ credentials.test.ts
```

**职责边界：**

- `shared/types.ts` — 只有类型，**不得 import 任何运行时模块**（主进程与渲染进程都要引用它）。
- `api/*` — 纯网络层，不碰 Electron API，因此可用 Vitest 直接测。
- `relay.ts` — 纯 Node `http`，同样不碰 Electron，可直接测。
- `ipc.ts` — 唯一的进程边界，负责把 `api/` 的能力翻译成 `Result<T>`。
- `renderer/**` — 不直接发任何网络请求。

---

## 跨任务接口契约

后续任务只看到自己的任务描述，因此这里锁定所有共享签名。**任何任务都不得改动这些签名。**

### `src/shared/types.ts`

```ts
export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ApiError }

export type ApiErrorKind =
  | 'network'      // 连不上、超时、DNS
  | 'access-code'  // 访问码错误（401/403/429）
  | 'unauthorized' // token 失效（401 且 code 99999）
  | 'bad-request'  // code 100002
  | 'server'       // 其他非 0 code 或 5xx
  | 'unknown'

export interface ApiError {
  kind: ApiErrorKind
  code: number | null
  status: number | null
  message: string
}

export interface Envelope<T> { code: number; msg: string; data: T }

export interface Paged<T> { list: T[]; total: number; sort?: string }

export interface AudioSpec {
  bitDepth: number; sampleRate: number; channel: number; bitrate: number
  codec: string; container: string; duration: number; format: string
  path: string; size: number
}

export interface AlbumRef {
  guid: string; name: string; coverId: string | null
  releaseDate: string | null; barcode: string | null
  createdAt: number; updatedAt: number
}

export interface ArtistRef {
  guid: string; name: string; coverId: string | null
  createdAt: number; updatedAt: number
}

export interface GenreRef {
  guid: string; name: string; coverId: string | null
  createdAt: number; updatedAt: number
}

export interface Track {
  guid: string; title: string; coverId: string | null
  year: number | null; discNo: number | null; trackNo: number | null
  isrc: string | null
  duration: number            // 毫秒
  isCue: boolean
  createdAt: number; updatedAt: number
  album: AlbumRef | null
  artists: ArtistRef[]
  genres: GenreRef[]
  audioSpec: AudioSpec
  isFavorite: boolean
  accessStatus?: number
}

export interface Album {
  guid: string; name: string; coverId: string | null
  releaseDate: string | null; barcode: string | null
  createdAt: number; updatedAt: number
  artists: ArtistRef[]
  trackCount: number
}

export interface Artist {
  guid: string; name: string; coverId: string | null
  createdAt: number; updatedAt: number
  trackCount: number; albumCount: number
}

export interface User {
  guid: string; name: string; role: string
  lastAccessedAt: number | null
  createdAt: number; updatedAt: number
}

export interface LoginResult { userToken: string; user: User }

export interface ServerConfig {
  nasOAuth: { clientId: string }
  serverGUID: string; serverName: string
  serverVersion: string; mediasrvVersion: string
}

/** 主进程 ↔ 渲染进程的会话状态 */
export interface AuthStatus {
  loggedIn: boolean
  userName: string | null
  serverName: string | null
  rememberPassword: boolean
  savedUsername: string | null
}

/** 登录所需表单，渲染进程 → 主进程 */
export interface LoginInput {
  origin: string       // 例 https://192.168.1.10:5666
  accessCode: string
  username: string
  password: string
  rememberPassword: boolean
}

export type LibraryKind = 'tracks' | 'albums' | 'artists'
```

### `src/preload/index.ts` 暴露的 `window.fnmusic`

```ts
interface FnMusicBridge {
  auth: {
    status(): Promise<AuthStatus>
    login(input: LoginInput): Promise<Result<AuthStatus>>
    logout(): Promise<void>
  }
  library: {
    tracks(page: number, size: number): Promise<Result<Paged<Track>>>
    albums(page: number, size: number): Promise<Result<Paged<Album>>>
    artists(page: number, size: number): Promise<Result<Paged<Artist>>>
    coverUrl(coverId: string): Promise<Result<string>>
  }
  player: {
    streamUrl(guid: string): Promise<Result<string>>
  }
  system: {
    setNowPlaying(info: { title: string; artist: string; album: string; playing: boolean }): void
  }
}
```

### `src/main/api/client.ts`

```ts
export class FnMusicClient {
  constructor(opts: { origin: string; fetchImpl?: typeof fetch })

  /** 校验访问码；成功返回 void，失败抛 ApiError 形状的错误 */
  verifyAccessCode(code: string): Promise<void>

  /** 登录并保存 token 到内部 cookie jar */
  login(username: string, password: string): Promise<LoginResult>

  /** 携带 token 的 GET；返回 data 字段 */
  get<T>(path: string, params?: Record<string, string | number>): Promise<T>

  /** 携带 token 的 POST；返回 data 字段 */
  post<T>(path: string, body?: unknown): Promise<T>

  /** 免鉴权 GET（/sys/config 等） */
  getPublic<T>(path: string): Promise<T>

  /** 是否已持有 token */
  get hasToken(): boolean

  /** 清空 token */
  clearToken(): void
}
```

### `src/main/relay.ts`

```ts
export interface RelayHandle {
  port: number
  /** 带一次性令牌的本地播放地址 */
  url(guid: string): string
  /** 带一次性令牌的本地封面地址 */
  coverUrl(coverId: string): string
  close(): Promise<void>
}

/**
 * 启动本地资源代理（音频流 + 封面）。
 *
 * 存在的理由：<audio> 与 <img> 都无法自定义请求头，
 * 而 track/stream 与 static/cover 都需要 Cookie: music-token；
 * 且实例多为自签证书，渲染进程直接请求会被证书校验拦住。
 * 代理在回环地址上转发并注入凭据。
 *
 * 音频路由必须原样透传 Range / 206，否则大 FLAC 拖进度条会失效。
 */
export function startStreamRelay(deps: {
  upstream: (guid: string, headers: Record<string, string>) => Promise<Response>
  upstreamCover: (coverId: string) => Promise<Response>
  token: string          // 一次性令牌，请求必须带 ?t=<token>
  bindPort?: number      // 测试用；生产传 0 由系统分配
}): Promise<RelayHandle>
```

### `src/main/credentials.ts`

```ts
export interface StoredCredentials {
  origin: string
  username: string
  password?: string      // 仅当用户勾选记住时存在，且为 safeStorage 解密的明文
  accessCode?: string
}

export function loadCredentials(): StoredCredentials | null
export function saveCredentials(c: StoredCredentials): void
export function clearCredentials(): void
```

---

### Task 1: 项目脚手架与可运行的空窗口

**Files:**
- Create: `package.json`, `electron.vite.config.ts`, `tsconfig.json`, `tsconfig.node.json`, `tsconfig.web.json`, `vitest.config.ts`, `pnpm-workspace.yaml`, `.gitignore`(修改)
- Create: `src/main/index.ts`, `src/preload/index.ts`, `src/renderer/index.html`, `src/renderer/src/main.tsx`, `src/renderer/src/App.tsx`

**Interfaces:**
- Consumes: 无
- Produces: 可 `pnpm dev` 启动的 Electron 窗口；`src/renderer/src/App.tsx` 导出默认组件 `App`

- [ ] **Step 1: 初始化 package.json**

```json
{
  "name": "fnmusic",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "packageManager": "pnpm@11.22.0",
  "main": "./out/main/index.js",
  "scripts": {
    "dev": "electron-vite dev",
    "build": "electron-vite build",
    "start": "electron-vite preview",
    "typecheck": "tsc --noEmit -p tsconfig.node.json && tsc --noEmit -p tsconfig.web.json",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "devDependencies": {
    "electron": "^33.2.0",
    "electron-vite": "^2.3.0",
    "vite": "^5.4.11",
    "@vitejs/plugin-react": "^4.3.4",
    "typescript": "^5.7.2",
    "vitest": "^2.1.8",
    "@types/node": "^22.10.2",
    "@types/react": "^18.3.17",
    "@types/react-dom": "^18.3.5"
  },
  "dependencies": {
    "react": "^18.3.1",
    "react-dom": "^18.3.1",
    "zustand": "^4.5.5"
  }
}
```

- [ ] **Step 2: 批准构建脚本并安装依赖**

pnpm 10+ 默认拦截依赖的 postinstall 脚本，而 electron 正是靠 postinstall 下载它的二进制。
先创建 `pnpm-workspace.yaml`：

```yaml
allowBuilds:
  electron: true
  esbuild: true
```

> 注意键名是 `allowBuilds`。老的 `onlyBuiltDependencies` 在 pnpm 11 已被移除且会被**静默忽略**，
> 用错键名不会报错，但 electron 二进制不会下载，直到很后面才以「模块找不到」的形式炸出来。

Run: `pnpm install`
Expected: 成功，生成 `pnpm-lock.yaml` 与 `node_modules/`，且 `node_modules/electron/dist/electron.exe` 存在

- [ ] **Step 3: 写 electron-vite 配置**

`electron.vite.config.ts`：

```ts
import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

// 三个构建目标都要注册 @shared 别名。
// 只在 renderer 注册是不够的：preload 会 `import { IPC } from '@shared/ipc'`，
// 那是值导入（不是 import type，不会被擦除），缺别名会解析失败。
const sharedAlias = { '@shared': resolve(__dirname, 'src/shared') }

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: sharedAlias },
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts') } } },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: sharedAlias },
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') },
        // 强制输出 CommonJS。
        // sandbox: true 的渲染进程不支持 ESM preload，而 package.json 的
        // "type": "module" 会让 electron-vite 默认产出 .mjs——两者不能共存。
        // 我们的 preload 只用 contextBridge / ipcRenderer，不需要 ESM。
        output: { format: 'cjs', entryFileNames: 'index.cjs' },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    resolve: { alias: sharedAlias },
    plugins: [react()],
  },
})
```

- [ ] **Step 4: 写 tsconfig 三件套**

`tsconfig.json`：

```json
{
  "files": [],
  "references": [
    { "path": "./tsconfig.node.json" },
    { "path": "./tsconfig.web.json" }
  ]
}
```

`tsconfig.node.json`：

```json
{
  "compilerOptions": {
    "composite": true,
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "esModuleInterop": true,
    "types": ["node"],
    "baseUrl": ".",
    "paths": { "@shared/*": ["src/shared/*"] }
  },
  "include": [
    "src/main/**/*", "src/preload/**/*", "src/shared/**/*",
    "tests/**/*", "electron.vite.config.ts", "vitest.config.ts"
  ]
}
```

`tsconfig.web.json`：

```json
{
  "compilerOptions": {
    "composite": true,
    "target": "ES2022",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "bundler",
    "jsx": "react-jsx",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "esModuleInterop": true,
    "baseUrl": ".",
    "paths": { "@shared/*": ["src/shared/*"] }
  },
  "include": ["src/renderer/**/*", "src/shared/**/*"]
}
```

- [ ] **Step 5: 写 vitest 配置**

`vitest.config.ts`：

```ts
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
})
```

- [ ] **Step 6: 写主进程入口**

`src/main/index.ts`：

```ts
import { app, BrowserWindow, shell } from 'electron'
import { join } from 'node:path'

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 940,
    minHeight: 600,
    show: false,
    backgroundColor: '#0f0f0f',
    webPreferences: {
      // 必须与 electron.vite.config.ts 的 preload 输出格式配套：
      // sandbox: true 的渲染进程不支持 ESM preload，因此 preload 构建为
      // CommonJS 的 index.cjs。写成 .mjs 或 .js 都会路径/格式不匹配，
      // 表现是窗口能开但 window.fnmusic 是 undefined，所有 IPC 静默失效。
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // 开着沙箱。我们的 preload 只用 contextBridge / ipcRenderer，
      // 不需要 Node 权限，没有理由放宽。
      sandbox: true,
    },
  })

  win.on('ready-to-show', () => win.show())

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
```

- [ ] **Step 7: 写 preload 占位**

`src/preload/index.ts`：

```ts
import { contextBridge } from 'electron'

// Task 7 会替换为完整桥接
contextBridge.exposeInMainWorld('fnmusic', {})
```

- [ ] **Step 8: 写渲染进程最小页面**

`src/renderer/index.html`：

```html
<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>fnMusic</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

`src/renderer/src/main.tsx`：

```tsx
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
```

`src/renderer/src/App.tsx`：

```tsx
export default function App() {
  return <div style={{ padding: 24, color: '#eee' }}>fnMusic 启动成功</div>
}
```

- [ ] **Step 9: 更新 .gitignore**

在既有 `.gitignore` 末尾追加：

```
out/
dist/
*.tsbuildinfo
```

- [ ] **Step 10: 验证构建产物路径自洽**

先 `pnpm build`，然后确认 main 里引用的 preload 路径与实际产物**文件名一致**：

```bash
pnpm build
ls out/preload/                     # 实际产物名
grep -o "preload/index\.[a-z]*" out/main/index.js   # main 里引用的名字
```

Expected: 两者都应为 `index.cjs`。不一致的话窗口能打开但 `window.fnmusic` 是 undefined，
后续所有 IPC 调用都会静默失败——这类错误在 UI 上和「功能没写」长得一模一样，极难排查。

- [ ] **Step 11: 验证启动**

Run: `pnpm dev`
Expected: 弹出 Electron 窗口，显示「fnMusic 启动成功」。手动关闭窗口后进程退出。

- [ ] **Step 12: 验证类型检查与测试命令可用**

Run: `pnpm typecheck`
Expected: 无错误退出（退出码 0）

Run: `pnpm test`
Expected: 无测试文件时报 `No test files found` 并以非 0 退出——**这是预期的**，Task 2 会补测试。

- [ ] **Step 13: 提交**

```bash
git add -A
git commit -m "feat: Electron + React + TS 项目脚手架"
```

---

### Task 2: 共享类型与响应信封解析

**Files:**
- Create: `src/shared/types.ts`
- Create: `src/main/api/envelope.ts`
- Test: `tests/envelope.test.ts`

**Interfaces:**
- Consumes: 无
- Produces: `src/shared/types.ts` 中「跨任务接口契约」列出的**全部类型**；`parseEnvelope`、`isUnauthorized`、`toApiError`、`errorToApiError`、`FnMusicApiError`

- [ ] **Step 1: 写共享类型**

把「跨任务接口契约」中 `src/shared/types.ts` 一节的内容**原样**写入该文件。

- [ ] **Step 2: 写失败的测试**

`tests/envelope.test.ts`：

```ts
import { describe, it, expect } from 'vitest'
import {
  parseEnvelope,
  isUnauthorized,
  toApiError,
  errorToApiError,
  FnMusicApiError,
} from '../src/main/api/envelope'

/** 断言调用必定抛出，并把错误取出来供逐字段断言 */
function captureError(fn: () => unknown): { kind: string; code: number | null; status: number | null; message: string } {
  try {
    fn()
  } catch (e) {
    return e as never
  }
  throw new Error('预期该调用抛出，但它没有')
}

describe('parseEnvelope', () => {
  it('解析成功信封并返回 data', () => {
    const r = parseEnvelope<{ n: number }>(200, { code: 0, msg: '', data: { n: 7 } })
    expect(r).toEqual({ n: 7 })
  })

  it('code 100002 抛出，且 kind 映射为 bad-request、code 被保留', () => {
    const err = captureError(() => parseEnvelope(200, { code: 100002, msg: 'invalid arguments', data: null }))
    expect(err.kind).toBe('bad-request')
    expect(err.code).toBe(100002)
    expect(err.message).toBe('invalid arguments')
  })

  it('业务错误即使 HTTP 200 也抛出，且 kind 为 server', () => {
    const err = captureError(() => parseEnvelope(200, { code: 500, msg: 'boom', data: null }))
    expect(err.kind).toBe('server')
    expect(err.code).toBe(500)
  })

  // 下面三条各自【隔离】token 失效的三个信号之一。
  // 不能合并成一条：真实服务端三个信号同时出现，合并写的话任何一个分支被改坏
  // 其余分支都会兜住，测试永远绿——等于没有回归保护。
  it('隔离 status 分支：HTTP 401 单独出现即判定 unauthorized', () => {
    const err = captureError(() => parseEnvelope(401, { code: 500, msg: 'boom', data: null }))
    expect(err.kind).toBe('unauthorized')
    expect(err.status).toBe(401)
  })

  it('隔离 code 分支：HTTP 200 + code 99999 即判定 unauthorized', () => {
    // msg 必须【不】含 INVALID TOKEN。
    // 若同时带上那串文本，本条会被 msg 分支兜住，
    // code 分支被改坏时它依然绿——名义上隔离，实际没有。
    const err = captureError(() => parseEnvelope(200, { code: 99999, msg: 'boom', data: null }))
    expect(err.kind).toBe('unauthorized')
    expect(err.code).toBe(99999)
  })

  it('隔离 msg 分支：HTTP 500 + msg 含 INVALID TOKEN 即判定 unauthorized', () => {
    const err = captureError(() => parseEnvelope(500, { code: 500, msg: 'invalid token', data: null }))
    expect(err.kind).toBe('unauthorized')
  })
})

describe('isUnauthorized', () => {
  it('识别 code 99999', () => {
    expect(isUnauthorized(200, { code: 99999, msg: '', data: null })).toBe(true)
  })
  it('识别 msg 含 INVALID TOKEN（大小写不敏感）', () => {
    expect(isUnauthorized(200, { code: 0, msg: 'invalid token', data: null })).toBe(true)
  })
  it('仅凭 HTTP 401 即判定', () => {
    expect(isUnauthorized(401, { code: 0, msg: '', data: null })).toBe(true)
  })
  it('正常响应返回 false', () => {
    expect(isUnauthorized(200, { code: 0, msg: '', data: {} })).toBe(false)
  })
})

describe('toApiError', () => {
  it('把访问码 401 映射为 access-code', () => {
    const e = toApiError({ status: 401, inAccessCodeCheck: true })
    expect(e.kind).toBe('access-code')
    expect(e.status).toBe(401)
  })
  it('把网络异常映射为 network', () => {
    const e = toApiError({ networkMessage: 'ECONNREFUSED' })
    expect(e.kind).toBe('network')
    expect(e.message).toContain('ECONNREFUSED')
  })
})

describe('errorToApiError', () => {
  it('原样透传 FnMusicApiError 的 kind / code / status', () => {
    const e = errorToApiError(new FnMusicApiError('unauthorized', '未登录', 99999, 401))
    expect(e).toEqual({ kind: 'unauthorized', code: 99999, status: 401, message: '未登录' })
  })
  it('非 Error 的抛出物归为 unknown 并保留字符串化信息', () => {
    const e = errorToApiError('something odd')
    expect(e.kind).toBe('unknown')
    expect(e.message).toBe('something odd')
  })
})
```

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm vitest run tests/envelope.test.ts`
Expected: FAIL，报错为找不到模块 `../src/main/api/envelope`

- [ ] **Step 4: 写实现**

`src/main/api/envelope.ts`：

```ts
import type { ApiError, ApiErrorKind, Envelope } from '@shared/types'

export class FnMusicApiError extends Error implements ApiError {
  kind: ApiErrorKind
  code: number | null
  status: number | null

  constructor(kind: ApiErrorKind, message: string, code: number | null = null, status: number | null = null) {
    super(message)
    this.name = 'FnMusicApiError'
    this.kind = kind
    this.code = code
    this.status = status
  }
}

/** token 失效判定：HTTP 401，或 code 99999，或 msg 含 INVALID TOKEN（大小写不敏感） */
export function isUnauthorized(status: number, body: unknown): boolean {
  if (status === 401) return true
  if (body && typeof body === 'object') {
    const b = body as Partial<Envelope<unknown>>
    if (b.code === 99999) return true
    if (typeof b.msg === 'string' && /invalid token/i.test(b.msg)) return true
  }
  return false
}

/**
 * 解析信封。code === 0 返回 data，否则抛 FnMusicApiError。
 * 注意：业务错误通常仍是 HTTP 200，因此必须判 code 而非状态码。
 */
export function parseEnvelope<T>(status: number, body: unknown): T {
  if (!body || typeof body !== 'object') {
    throw new FnMusicApiError('server', `响应不是合法的 JSON 信封（HTTP ${status}）`, null, status)
  }
  const env = body as Partial<Envelope<T>>
  if (typeof env.code !== 'number') {
    throw new FnMusicApiError('server', '响应缺少 code 字段', null, status)
  }
  if (env.code === 0) {
    return env.data as T
  }
  if (isUnauthorized(status, body)) {
    throw new FnMusicApiError('unauthorized', env.msg || 'INVALID TOKEN', env.code, status)
  }
  const kind: ApiErrorKind = env.code === 100002 ? 'bad-request' : 'server'
  throw new FnMusicApiError(kind, env.msg || `请求失败（code ${env.code}）`, env.code, status)
}

export function toApiError(input: {
  status?: number
  code?: number | null
  msg?: string
  networkMessage?: string
  inAccessCodeCheck?: boolean
}): ApiError {
  if (input.networkMessage) {
    return { kind: 'network', code: null, status: null, message: input.networkMessage }
  }
  if (input.inAccessCodeCheck) {
    return { kind: 'access-code', code: null, status: input.status ?? null, message: '访问码错误' }
  }
  return {
    kind: 'server',
    code: input.code ?? null,
    status: input.status ?? null,
    message: input.msg || '未知错误',
  }
}

export function errorToApiError(err: unknown): ApiError {
  if (err instanceof FnMusicApiError) {
    return { kind: err.kind, code: err.code, status: err.status, message: err.message }
  }
  const message = err instanceof Error ? err.message : String(err)
  return { kind: 'unknown', code: null, status: null, message }
}
```

- [ ] **Step 5: 运行测试确认通过**

Run: `pnpm vitest run tests/envelope.test.ts`
Expected: PASS，14 个用例全绿，输出无警告

- [ ] **Step 6: 类型检查**

Run: `pnpm typecheck`
Expected: 无错误

- [ ] **Step 7: 提交**

```bash
git add -A
git commit -m "feat(api): 共享类型与响应信封解析"
```

---

### Task 3: 端点常量与 Cookie 容器

**Files:**
- Create: `src/main/api/endpoints.ts`
- Create: `src/main/api/cookies.ts`
- Test: `tests/cookies.test.ts`

**Interfaces:**
- Consumes: 无
- Produces:
  - `API_PREFIX = '/music/api/v1'`
  - `ACCESS_CODE_PATH = '/access_code_verify'`
  - `EP` 常量对象（端点路径）
  - `class CookieJar { setFromResponse(res: Response): void; header(): string; get(name): string | undefined; set(name, value): void; delete(name): void; clearToken(): void }`

- [ ] **Step 1: 写端点常量**

`src/main/api/endpoints.ts`：

```ts
/** API 前缀。基址 = {origin}/music/api/v1 */
export const API_PREFIX = '/music/api/v1'

/**
 * 访问码校验端点。
 * 注意：在【站点根路径】，不在 API_PREFIX 下——放错会拿到 SPA 兜底页。
 */
export const ACCESS_CODE_PATH = '/access_code_verify'

export const EP = {
  // 免鉴权
  sysConfig: '/sys/config',
  initState: '/initialization/state',

  // 账号
  passwordLogin: '/user/password-login',
  logout: '/user/logout',
  me: '/user/me',
  userList: '/user/list',

  // 曲库
  trackList: '/track/list',
  trackMetadata: '/track/metadata',
  albumList: '/album/list',
  albumDetail: '/album/detail',
  albumArtistDetail: '/album/artist-detail/list',
  artistList: '/artist/list',
  artistListAll: '/artist/list-all',
  artistDetail: '/artist/detail',
  trackAlbumDetail: '/track/album-detail/list',
  trackArtistDetail: '/track/artist-detail/list',

  // 歌单 / 收藏 / 历史
  playlistList: '/playlist/list',
  playlistDetail: '/playlist/detail',
  favoriteList: '/favorite-track/list',
  playHistoryList: '/play-history/list',

  // 搜索（参数名是 q，不是 keyword）
  searchTrack: '/search/track',
  searchAlbum: '/search/album',
  searchArtist: '/search/artist',
  searchSuggest: '/search/suggest',

  // 播放
  stream: '/track/stream',
  transcode: '/track/transcode',
  transcodeHeartbeat: '/track/transcode/heartbeat',
  transcodeQuit: '/track/transcode/quit',
  hlsPreset: (guid: string) => `/track/hls/${guid}/preset.m3u8`,

  // 歌词 / 封面（歌词参数名是 trackGUID，不是 guid）
  lyricList: '/lyric/list',
  staticCover: '/static/cover',
} as const
```

- [ ] **Step 2: 写失败的测试**

`tests/cookies.test.ts`：

```ts
import { describe, it, expect } from 'vitest'
import { CookieJar } from '../src/main/api/cookies'

function resWithSetCookie(...values: string[]): Response {
  const headers = new Headers()
  for (const v of values) headers.append('set-cookie', v)
  return new Response(null, { headers })
}

describe('CookieJar', () => {
  // 下面每个用例只【隔离】一个分支：改动对应分支时至少有一条用例会红。
  // 断言存活状态而不只是被删状态——只断言"没了"的写法，在实现把 jar 整个清空时
  // 依然会绿，等于没有回归保护。

  it('从 set-cookie 收集 cookie', () => {
    const jar = new CookieJar()
    jar.setFromResponse(resWithSetCookie('os-access-code=abc123; Path=/; HttpOnly'))
    expect(jar.get('os-access-code')).toBe('abc123')
  })

  it('setFromResponse 只取首个 name=value，丢弃 Path/HttpOnly 等属性段', () => {
    // 隔离"截断属性"这一分支：若实现按 = 盲切而不先按 ; 截断，
    // value 会变成 'abc123; Path'，header() 里就会混进属性，本用例变红。
    const jar = new CookieJar()
    jar.setFromResponse(resWithSetCookie('os-access-code=abc123; Path=/; HttpOnly'))
    expect(jar.header()).toBe('os-access-code=abc123')
  })

  it('setFromResponse 吸收同一次响应里的多个 set-cookie', () => {
    // 隔离遍历分支：飞牛服务端会同时下发访问码与登录态，
    // 只吸收第一个的话这条会红。
    const jar = new CookieJar()
    jar.setFromResponse(
      resWithSetCookie('os-access-code=ac; Path=/', 'music-token=tk; Path=/; HttpOnly'),
    )
    expect(jar.get('os-access-code')).toBe('ac')
    expect(jar.get('music-token')).toBe('tk')
  })

  it('setFromResponse 忽略缺名字的畸形 cookie，且不影响同批合法 cookie', () => {
    // 隔离 idx > 0 这个守卫：若放宽成 idx >= 0，会塞进一个空名 cookie，
    // header() 变成 '=nobody; os-access-code=ac'，本用例变红。
    const jar = new CookieJar()
    jar.setFromResponse(resWithSetCookie('=nobody; Path=/', 'os-access-code=ac; Path=/'))
    expect(jar.header()).toBe('os-access-code=ac')
  })

  it('header() 拼接多个 cookie', () => {
    const jar = new CookieJar()
    jar.set('music-token', 'tk')
    jar.set('os-access-code', 'ac')
    expect(jar.header()).toBe('music-token=tk; os-access-code=ac')
  })

  it('无 cookie 时 header() 返回空串', () => {
    expect(new CookieJar().header()).toBe('')
  })

  it('clearToken 只删 music-token，保留访问码 cookie', () => {
    const jar = new CookieJar()
    jar.set('music-token', 'tk')
    jar.set('os-access-code', 'ac')
    jar.clearToken()
    expect(jar.get('music-token')).toBeUndefined()
    // 关键：访问码必须【仍在】。清空整个 jar 的实现会让上一行也通过，
    // 只有这一行能把那种实现挡下来。
    expect(jar.get('os-access-code')).toBe('ac')
  })

  it('delete 只删指定名字，其余 cookie 原样保留', () => {
    const jar = new CookieJar()
    jar.set('music-token', 'tk')
    jar.set('os-access-code', 'ac')
    jar.delete('music-token')
    expect(jar.get('music-token')).toBeUndefined()
    expect(jar.get('os-access-code')).toBe('ac')
    expect(jar.header()).toBe('os-access-code=ac')
  })

  it('后设置的 cookie 覆盖同名旧值', () => {
    const jar = new CookieJar()
    jar.set('music-token', 'old')
    jar.set('music-token', 'new')
    expect(jar.get('music-token')).toBe('new')
    expect(jar.header()).toBe('music-token=new')
  })

  it('运行时缺少 getSetCookie() 时抛错，而非静默丢弃全部 cookie', () => {
    // 隔离能力探测分支：若退化成返回空数组，两个必需 cookie 会被静默丢弃，
    // jar 看起来"正常"但什么都没存下，故障要到很久之后的 401 / 99999 才暴露。
    // 本用例要求该分支【立刻可见】。
    const jar = new CookieJar()
    const fake = { headers: {} } as unknown as Response
    // 匹配守卫自己的文案而非 /getSetCookie/：后者会被
    // "headers.getSetCookie is not a function" 这类 TypeError 意外满足，
    // 那样即使删掉显式守卫，本用例依然绿。
    expect(() => jar.setFromResponse(fake)).toThrowError(/无法可靠读取 cookie/)
    // 抛错路径不应有任何副作用：jar 保持为空，而不是被写入半截数据。
    expect(jar.header()).toBe('')
  })
})
```

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm vitest run tests/cookies.test.ts`
Expected: FAIL，找不到模块 `../src/main/api/cookies`

- [ ] **Step 4: 写实现**

`src/main/api/cookies.ts`：

```ts
/**
 * 极简 cookie jar。
 * Node 的 fetch 不维护 cookie，而飞牛音乐同时依赖
 * os-access-code（访问码放行）与 music-token（登录态）两个 cookie，
 * 因此必须自己维护。
 */
export class CookieJar {
  private jar = new Map<string, string>()

  set(name: string, value: string): void {
    this.jar.set(name, value)
  }

  get(name: string): string | undefined {
    return this.jar.get(name)
  }

  delete(name: string): void {
    this.jar.delete(name)
  }

  /** 只清登录态，保留访问码凭据 */
  clearToken(): void {
    this.delete('music-token')
  }

  header(): string {
    return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  /**
   * 吸收响应里的 set-cookie。
   *
   * 服务端【同时】依赖 os-access-code 与 music-token 两个 cookie，
   * 若在缺少 getSetCookie() 的运行时静默退化成空数组，两个 cookie 全都不会被存下，
   * 故障会推迟到很久之后、以「原因不明的 401 / INVALID TOKEN」的形式出现，
   * 距离真正的原因极远。因此这里【直接抛错】而不是降级。
   * 目标运行时不会触发（Node 18.14+ 具备该方法；Electron 33 内置 Node 20.18），
   * 但真触发时必须立刻可见。
   */
  setFromResponse(res: Response): void {
    const headers = res.headers as { getSetCookie?: () => string[] }
    if (typeof headers.getSetCookie !== 'function') {
      throw new Error('当前运行时缺少 Headers.getSetCookie()，无法可靠读取 cookie')
    }
    for (const c of headers.getSetCookie()) {
      const pair = c.split(';')[0] ?? ''
      const idx = pair.indexOf('=')
      if (idx > 0) this.jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
    }
  }
}
```

- [ ] **Step 5: 运行测试确认通过**

Run: `pnpm vitest run tests/cookies.test.ts`
Expected: PASS，10 个用例全绿（既有 14 个信封用例不受影响）

- [ ] **Step 6: 提交**

```bash
git add -A
git commit -m "feat(api): 端点常量与 cookie 容器"
```

---

### Task 4: FnMusicClient — 访问码校验

**Files:**
- Create: `src/main/api/client.ts`（本任务只实现访问码部分）
- Create: `tests/helpers/mockServer.ts`
- Test: `tests/client.accesscode.test.ts`

**Interfaces:**
- Consumes: `CookieJar`（Task 3）、`ACCESS_CODE_PATH`（Task 3）、`FnMusicApiError`（Task 2）
- Produces: `class FnMusicClient`，含 `constructor({ origin, fetchImpl? })` 与 `verifyAccessCode(code: string): Promise<void>`

- [ ] **Step 1: 写测试用的模拟服务端**

`tests/helpers/mockServer.ts`：

```ts
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'

export interface MockRoute {
  method: string
  path: string
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void
}

export interface MockServer {
  baseUrl: string
  close(): Promise<void>
}

/**
 * fetch 规范里的「危险端口」表（undici 用它在 mainFetch 里做 bad-port 检查）。
 *
 * 请求打到这些端口时，fetch **在建连之前**就抛 `TypeError: fetch failed`
 * （cause.message === 'bad port'），因此监听在这些端口上的 mock 服务端
 * 一定会让用例以 `fetch failed` 变红——和被测代码毫无关系。
 */
const FETCH_BLOCKED_PORTS = new Set([
  21, 22, 23, 25, 53, 69, 110, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515,
  526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995,
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

// 注：161 在表内，162 不在——曾误加 162，实测逐端口枚举后移除。
// 该表只需覆盖本机临时端口范围（1024~15000）内真实被禁的端口。

/**
 * 监听 0 号端口，直到内核分到一个 fetch 可用的端口。
 *
 * 本机动态端口范围是 1024~15000（13977 个），与上面的禁用表有 19 个交集，
 * 于是每个用例约 0.14% 概率被分到禁用端口，整个测试文件随之随机变红
 * （每次全量约 30 个服务端 → 约 4% 的轮次会红）。分到就关掉重听。
 */
async function listenOnFetchablePort(server: Server): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    if (!FETCH_BLOCKED_PORTS.has(port)) return port
    await new Promise<void>((r) => server.close(() => r()))
  }
  throw new Error('mockServer 连续 10 次都分到 fetch 禁用端口，无法启动')
}

/**
 * 启动一个模拟飞牛音乐服务端，返回 baseUrl（http://127.0.0.1:<port>）。
 *
 * 只注册显式声明的路由；未命中的请求返回 404 + HTML —— 刻意模仿真实服务端的
 * SPA 兜底页：把端点打到错误路径（例如漏了站点根路径、误挂到 /music 前缀下）时，
 * 得到的不是「干净的失败」而是一个 404，从而能被测试立刻看见。
 */
export async function startMockServer(routes: MockRoute[]): Promise<MockServer> {
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', 'http://localhost')
      const route = routes.find((r) => r.method === req.method && r.path === url.pathname)
      if (!route) {
        res.writeHead(404, { 'content-type': 'text/html' })
        res.end('<!doctype html><html><body>SPA fallback</body></html>')
        return
      }
      route.handler(req, res, body)
    })
  })
  const port = await listenOnFetchablePort(server)
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((r) => {
        // 先断开 keep-alive 连接再关服务。否则 server.close() 会等待空闲的
        // keep-alive 连接自然结束，测试进程可能挂住而不是失败。
        // 不加可选链：keep-alive 已启用，若运行时不支持该方法，
        // server.close() 会等待空闲连接而挂住 afterEach —— 报错比挂住好排查。
        server.closeAllConnections()
        server.close(() => r())
      }),
  }
}

/** 从请求头取出 x-access-code */
export function accessCodeHeader(req: IncomingMessage): string | undefined {
  const v = req.headers['x-access-code']
  return Array.isArray(v) ? v[0] : v
}

export function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}
```

- [ ] **Step 2: 写失败的测试**

`tests/client.accesscode.test.ts`：

```ts
import { describe, it, expect, afterEach } from 'vitest'
import { FnMusicClient } from '../src/main/api/client'
import { startMockServer, accessCodeHeader, json, type MockRoute } from './helpers/mockServer'

const CODE = 'test-access-code'
const EXPECTED_B64 = Buffer.from(CODE, 'utf8').toString('base64')

let cleanup: (() => Promise<void>) | null = null
afterEach(async () => {
  if (cleanup) { await cleanup(); cleanup = null }
})

function makeRoutes(captured: { code?: string; source?: string }): MockRoute[] {
  return [
    {
      method: 'GET',
      path: '/access_code_verify',
      handler: (req, res) => {
        captured.code = accessCodeHeader(req)
        const src = req.headers['x-access-source']
        captured.source = Array.isArray(src) ? src[0] : src
        if (captured.code !== EXPECTED_B64) {
          res.writeHead(401)
          res.end()
          return
        }
        // 成功：204 + Set-Cookie
        res.writeHead(204, { 'set-cookie': 'os-access-code=abc123; Path=/' })
        res.end()
      },
    },
  ]
}

describe('FnMusicClient.verifyAccessCode', () => {
  it('正确访问码返回 204 且不抛错', async () => {
    const captured: { code?: string; source?: string } = {}
    const srv = await startMockServer(makeRoutes(captured))
    cleanup = srv.close

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await expect(client.verifyAccessCode(CODE)).resolves.toBeUndefined()
  })

  it('以 base64(UTF-8) 编码访问码，且 x-access-source 为 app', async () => {
    const captured: { code?: string; source?: string } = {}
    const srv = await startMockServer(makeRoutes(captured))
    cleanup = srv.close

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.verifyAccessCode(CODE)

    expect(captured.code).toBe(EXPECTED_B64)
    expect(captured.source).toBe('app')
  })

  it('访问码错误时抛出 kind=access-code', async () => {
    const srv = await startMockServer(makeRoutes({}))
    cleanup = srv.close

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await expect(client.verifyAccessCode('wrong')).rejects.toMatchObject({ kind: 'access-code' })
  })

  it('访问码 429（限流）也判定为 access-code', async () => {
    const srv = await startMockServer([
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(429); res.end() } },
    ])
    cleanup = srv.close

    const client = new FnMusicClient({ origin: srv.baseUrl })
    await expect(client.verifyAccessCode('any')).rejects.toMatchObject({ kind: 'access-code' })
  })

  it('连接失败时抛出 kind=network', async () => {
    // 端口必须【不在】mockServer 的 FETCH_BLOCKED_PORTS 表里。
    // 用 127.0.0.1:1 是错的：1 本身就被 fetch 禁用，undici 在建连前就抛
    // bad port，根本走不到 ECONNREFUSED——用例会因错误的原因通过。
    // 取一个高位、未被禁用且无人监听的端口。
    const client = new FnMusicClient({ origin: 'http://127.0.0.1:49999' })
    await expect(client.verifyAccessCode(CODE)).rejects.toMatchObject({ kind: 'network' })
  })

  it('不跟随重定向：302 必须判为失败，而非跟到登录页拿到 2xx', async () => {
    // 隔离 raw() 里的 redirect: 'manual'。
    // 去掉那一行，fetch 会跟随 302 到 /login 并拿到 200，
    // verifyAccessCode 就会【误判访问码正确】—— 错误访问码被接受。
    // Task 5 的 get()/post() 复用同一个 raw()，这个洞会被一直继承下去。
    const srv = await startMockServer([
      {
        method: 'GET',
        path: '/access_code_verify',
        handler: (_r, res) => {
          res.writeHead(302, { location: '/login' })
          res.end()
        },
      },
      {
        method: 'GET',
        path: '/login',
        handler: (_r, res) => {
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end('<html>login</html>')
        },
      },
    ])
    cleanup = srv.close

    const client = new FnMusicClient({ origin: srv.baseUrl })
    // 302 不在 2xx 内，落到「其他非 2xx」分支 → kind=server。
    // 必须【同时】断言 status：只断言 kind 的话，302 / 404 / 500 都映射到
    // 'server'，一旦 /login 路由写错、302 跟到 mock 的 404 兜底，
    // 本用例会因错误的原因而通过，上面那个变异就静默存活了。
    await expect(client.verifyAccessCode('any')).rejects.toMatchObject({ kind: 'server', status: 302 })
  })
})
```

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm vitest run tests/client.accesscode.test.ts`
Expected: FAIL，找不到模块 `../src/main/api/client`

- [ ] **Step 4: 写实现**

`src/main/api/client.ts`：

```ts
import type { LoginResult, ServerConfig } from '@shared/types'
import { CookieJar } from './cookies'
import { ACCESS_CODE_PATH, API_PREFIX, EP } from './endpoints'
import { FnMusicApiError } from './envelope'

export interface ClientOptions {
  origin: string
  fetchImpl?: typeof fetch
}

export class FnMusicClient {
  private origin: string
  private fetchImpl: typeof fetch
  private jar = new CookieJar()
  private accessCode: string | null = null

  constructor(opts: ClientOptions) {
    this.origin = opts.origin.replace(/\/+$/, '')
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  private url(path: string): string {
    return `${this.origin}${path}`
  }

  /** 带访问码头与 cookie 的底层请求 */
  private async raw(
    method: string,
    path: string,
    init: { body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<Response> {
    const headers: Record<string, string> = { 'x-access-source': 'app', ...init.headers }
    if (this.accessCode !== null) {
      headers['x-access-code'] = Buffer.from(this.accessCode, 'utf8').toString('base64')
    }
    const cookie = this.jar.header()
    if (cookie) headers['Cookie'] = cookie

    let payload: string | undefined
    if (init.body !== undefined) {
      payload = JSON.stringify(init.body)
      headers['Content-Type'] = 'application/json'
    }

    let res: Response
    try {
      res = await this.fetchImpl(this.url(path), { method, headers, body: payload, redirect: 'manual' })
    } catch (err) {
      const cause = (err as { cause?: { code?: string } })?.cause?.code
      throw new FnMusicApiError('network', cause || (err as Error).message)
    }
    this.jar.setFromResponse(res)
    return res
  }

  /**
   * 校验访问码。
   * 成功为 HTTP 204；失败为 401/403/429。
   * 注意：成功时响应头仍带 X-Trim-Safe-Code-Challenge，不能据此判断，只能看状态码。
   */
  async verifyAccessCode(code: string): Promise<void> {
    this.accessCode = code
    const res = await this.raw('GET', ACCESS_CODE_PATH)
    if (res.status >= 200 && res.status < 300) return

    this.accessCode = null
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      throw new FnMusicApiError('access-code', '访问码错误', null, res.status)
    }
    throw new FnMusicApiError('server', `访问码校验失败（HTTP ${res.status}）`, null, res.status)
  }
}
```

> 说明：`login` / `get` / `post` / `getPublic` 在 Task 5 补全。本任务只交付 `verifyAccessCode`，
> 以便独立验证访问码这一段——它是整个链路上最容易出错的一环。

- [ ] **Step 5: 运行测试确认通过**

Run: `pnpm vitest run tests/client.accesscode.test.ts`
Expected: PASS，14 个用例全绿（既有 24 个用例不受影响）

- [ ] **Step 6: 提交**

```bash
git add -A
git commit -m "feat(api): FnMusicClient 访问码校验"
```

---

### Task 5: FnMusicClient — 登录、token 与请求方法

**Files:**
- Modify: `src/main/api/client.ts`（补全 `login` / `get` / `post` / `getPublic` / `hasToken` / `clearToken`）
- Test: `tests/client.test.ts`

**Interfaces:**
- Consumes: Task 4 的 `FnMusicClient`、Task 2 的 `parseEnvelope`/`isUnauthorized`
- Produces: `FnMusicClient` 的完整公开接口（见「跨任务接口契约」）

- [ ] **Step 1: 写失败的测试**

> **mockServer.ts 的两个注意点**（Task 4 评审提出，本任务会撞上）：
>
> - `close()` 包装的是 `server.close()`，会**等待进行中的响应结束**。若某个用例留下
>   未关闭的流式响应，`afterEach` 会**挂住**而不是失败。本任务用不到，但 Phase 1 后面的
>   流代理测试大概需要补 `closeAllConnections()`。
> - 路由用 `routes.find` 返回**第一个**匹配项，键是精确的 `method + pathname`。
>   同一个路径需要两种行为时，必须在**单个 handler 内部**分支，不能注册两条。
> - **302 映射的耦合**：`verifyAccessCode` 把 302 归为 `kind: 'server'`（Task 4 的用例
>   断言了 `status: 302`）。如果本任务的 `login()` 在凭证错误时也会遇到 302 跳登录页，
>   它需要的 kind 大概率是 `access-code` 或 `unauthorized`，而不是 `server`。
>   届时**必须同步改 Task 4 那条用例**，否则会以一条莫名其妙的失败暴露出来。

`tests/client.test.ts`：

```ts
import { describe, it, expect, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { FnMusicClient } from '../src/main/api/client'
import { startMockServer, json, type MockRoute } from './helpers/mockServer'

const USER = 'testuser'
const PASS = 'hunter2'
const SHA = createHash('sha256').update(PASS, 'utf8').digest('hex')
const TOKEN = 'a'.repeat(32)

let cleanup: (() => Promise<void>) | null = null
afterEach(async () => {
  if (cleanup) { await cleanup(); cleanup = null }
})

interface Captured {
  loginBody?: { username?: string; password?: string; deviceId?: string }
  cookieOnList?: string
}

function routes(cap: Captured): MockRoute[] {
  return [
    { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(204); res.end() } },
    {
      method: 'POST',
      path: '/music/api/v1/user/password-login',
      handler: (req, res, body) => {
        cap.loginBody = JSON.parse(body)
        json(res, 200, {
          code: 0, msg: '',
          data: { userToken: TOKEN, user: { guid: 'g1', name: USER, role: 'admin', lastAccessedAt: null, createdAt: 1, updatedAt: 2 } },
        })
      },
    },
    {
      method: 'GET',
      path: '/music/api/v1/track/list',
      handler: (req, res) => {
        const c = req.headers.cookie
        cap.cookieOnList = Array.isArray(c) ? c[0] : c
        if (!cap.cookieOnList || !cap.cookieOnList.includes(`music-token=${TOKEN}`)) {
          json(res, 401, { code: 99999, msg: 'INVALID TOKEN', data: null })
          return
        }
        json(res, 200, { code: 0, msg: '', data: { list: [], total: 0, sort: 'title,asc' } })
      },
    },
    {
      method: 'GET',
      path: '/music/api/v1/sys/config',
      handler: (_r, res) => json(res, 200, {
        code: 0, msg: '',
        data: { nasOAuth: { clientId: 'X' }, serverGUID: 'sg', serverName: 'kotomi', serverVersion: '1.0.1', mediasrvVersion: '0.8.41' },
      }),
    },
  ]
}

async function loggedInClient(): Promise<{ client: FnMusicClient; cap: Captured }> {
  const cap: Captured = {}
  const srv = await startMockServer(routes(cap))
  cleanup = srv.close
  const client = new FnMusicClient({ origin: srv.baseUrl })
  await client.verifyAccessCode('code')
  await client.login(USER, PASS)
  return { client, cap }
}

describe('FnMusicClient.login', () => {
  it('提交 sha256(密码) 的 hex，而非明文', async () => {
    const { cap } = await loggedInClient()
    expect(cap.loginBody?.password).toBe(SHA)
    expect(cap.loginBody?.password).not.toBe(PASS)
    expect(cap.loginBody?.password).toHaveLength(64)
  })

  it('提交 username 与 32 位 hex 的 deviceId', async () => {
    const { cap } = await loggedInClient()
    expect(cap.loginBody?.username).toBe(USER)
    expect(cap.loginBody?.deviceId).toMatch(/^[0-9a-f]{32}$/)
  })

  it('deviceId 在同一客户端内保持不变', async () => {
    const { client, cap } = await loggedInClient()
    const first = cap.loginBody?.deviceId
    await client.login(USER, PASS)
    expect(cap.loginBody?.deviceId).toBe(first)
  })

  it('返回 userToken 与 user', async () => {
    const { client } = await loggedInClient()
    expect(client.hasToken).toBe(true)
    const r = await client.login(USER, PASS)
    expect(r.userToken).toBe(TOKEN)
    expect(r.user.name).toBe(USER)
  })

  it('账号密码错误（code 120001）抛出且 kind 不是 unauthorized', async () => {
    const srv = await startMockServer([
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(204); res.end() } },
      {
        method: 'POST', path: '/music/api/v1/user/password-login',
        handler: (_r, res) => json(res, 200, { code: 120001, msg: '账号或密码错误', data: null }),
      },
    ])
    cleanup = srv.close
    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.verifyAccessCode('code')
    await expect(client.login(USER, 'bad')).rejects.toMatchObject({ code: 120001 })
  })
})

describe('FnMusicClient 鉴权请求', () => {
  it('登录后 get() 自动携带 Cookie music-token', async () => {
    const { client, cap } = await loggedInClient()
    const paged = await client.get<{ list: unknown[]; total: number }>('/track/list', { page: 1, size: 3 })
    expect(paged.total).toBe(0)
    expect(cap.cookieOnList).toContain(`music-token=${TOKEN}`)
  })

  it('访问码与登录态两个 cookie 都确实存进了 jar', async () => {
    // 不能拿「没抛错」当作 cookie 已存下的证据。
    // CookieJar 的兜底守卫只能发现 getSetCookie() 方法缺失，
    // 发现不了它存在但返回空数组的情形（例如在 Chromium 渲染进程里
    // Set-Cookie 会被过滤）。直接断言 jar 的真实内容才可靠。
    const { client } = await loggedInClient()
    const header = client.cookieHeader()
    expect(header).toContain(`music-token=${TOKEN}`)
    expect(header).toContain('os-access-code=ac123')
  })

  it('未登录时 get() 抛出 kind=unauthorized', async () => {
    const cap: Captured = {}
    const srv = await startMockServer(routes(cap))
    cleanup = srv.close
    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.verifyAccessCode('code')
    await expect(client.get('/track/list')).rejects.toMatchObject({ kind: 'unauthorized' })
  })

  it('clearToken 后 hasToken 为 false', async () => {
    const { client } = await loggedInClient()
    client.clearToken()
    expect(client.hasToken).toBe(false)
  })

  it('getPublic 不需要 token', async () => {
    const srv = await startMockServer(routes({}))
    cleanup = srv.close
    const client = new FnMusicClient({ origin: srv.baseUrl })
    const cfg = await client.getPublic<{ serverName: string }>('/sys/config')
    expect(cfg.serverName).toBe('kotomi')
  })

  it('get() 把查询参数拼进 URL', async () => {
    let seenUrl = ''
    const srv = await startMockServer([
      {
        method: 'GET', path: '/music/api/v1/search/track',
        handler: (req, res) => {
          seenUrl = req.url ?? ''
          json(res, 200, { code: 0, msg: '', data: { list: [], total: 0 } })
        },
      },
    ])
    cleanup = srv.close
    const client = new FnMusicClient({ origin: srv.baseUrl })
    await client.get('/search/track', { q: 'love', page: 1, size: 3 })
    expect(seenUrl).toBe('/music/api/v1/search/track?q=love&page=1&size=3')
  })

  it('响应体不是 JSON 时归为 server，而不是让 SyntaxError 逃逸', async () => {
    // 隔离 readJson 的 try/catch。删掉它，JSON.parse 会抛 SyntaxError，
    // 直接穿透 login()/get() 的错误分类，调用方拿到的是一个
    // 与 ApiError 无关的异常。
    const srv = await startMockServer([
      {
        method: 'GET',
        path: '/music/api/v1/track/list',
        handler: (_r, res) => {
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end('<html>not json</html>')
        },
      },
    ])
    cleanup = srv.close
    const client = new FnMusicClient({ origin: srv.baseUrl })
    // 同时断言 status：只查 kind 的话，若前缀写错打到 mock 的 404 兜底页，
    // 同样是 'server'，本用例会因错误的原因通过。
    await expect(client.get('/track/list')).rejects.toMatchObject({ kind: 'server', status: 200 })
  })
})
```

> 注意最后一条测试用 `q` 而非 `keyword`——这是实测确认的参数名。

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run tests/client.test.ts`
Expected: FAIL，`client.login is not a function`

- [ ] **Step 3: 补全实现**

在 `src/main/api/client.ts` 的 `FnMusicClient` 类中追加：

```ts
  private deviceIdValue: string | null = null

  private deviceId(): string {
    if (this.deviceIdValue === null) {
      // 32 位 hex，同一客户端内复用
      this.deviceIdValue = Array.from({ length: 32 }, () =>
        Math.floor(Math.random() * 16).toString(16)
      ).join('')
    }
    return this.deviceIdValue
  }

  get hasToken(): boolean {
    return this.jar.get('music-token') !== undefined
  }

  clearToken(): void {
    this.jar.clearToken()
  }

  /**
   * 登录。
   * 注意：token 在响应 body 的 data.userToken 里，不是 Set-Cookie，
   * 必须手动写入 cookie jar，否则后续请求全部 401。
   */
  async login(username: string, password: string): Promise<LoginResult> {
    const sha256hex = createHash('sha256').update(password, 'utf8').digest('hex')
    const res = await this.raw('POST', `${API_PREFIX}${EP.passwordLogin}`, {
      body: { username, password: sha256hex, deviceId: this.deviceId() },
    })
    const body = await this.readJson(res)
    const data = parseEnvelope<LoginResult>(res.status, body)
    if (!data?.userToken) {
      throw new FnMusicApiError('server', '登录响应缺少 userToken', null, res.status)
    }
    this.jar.set('music-token', data.userToken)
    return data
  }

  private async readJson(res: Response): Promise<unknown> {
    const text = await res.text()
    try {
      return JSON.parse(text)
    } catch {
      return null
    }
  }

  private query(path: string, params?: Record<string, string | number>): string {
    if (!params) return path
    const qs = new URLSearchParams(
      Object.entries(params).map(([k, v]) => [k, String(v)])
    ).toString()
    return qs ? `${path}?${qs}` : path
  }

  /** 免鉴权 GET */
  async getPublic<T>(path: string, params?: Record<string, string | number>): Promise<T> {
    const res = await this.raw('GET', this.query(path, params))
    return parseEnvelope<T>(res.status, await this.readJson(res))
  }

  /** 携带 token 的 GET */
  async get<T>(path: string, params?: Record<string, string | number>): Promise<T> {
    const res = await this.raw('GET', this.query(path, params))
    return parseEnvelope<T>(res.status, await this.readJson(res))
  }

  /** 携带 token 的 POST */
  async post<T>(path: string, body?: unknown): Promise<T> {
    const res = await this.raw('POST', path, { body })
    return parseEnvelope<T>(res.status, await this.readJson(res))
  }

  /** 供流代理使用：返回当前 cookie 头 */
  cookieHeader(): string {
    return this.jar.header()
  }

  get baseOrigin(): string {
    return this.origin
  }
```

并把文件顶部的 import 补全：

```ts
import { createHash } from 'node:crypto'
import type { LoginResult, ServerConfig } from '@shared/types'
import { CookieJar } from './cookies'
import { ACCESS_CODE_PATH, API_PREFIX, EP } from './endpoints'
import { FnMusicApiError, parseEnvelope } from './envelope'
```

> `ServerConfig` 目前未使用，但 Task 7 的启动探测会用到，保留 import 以便后续任务。

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run tests/client.test.ts`
Expected: PASS，14 个用例全绿（既有 38 个用例不受影响）

- [ ] **Step 5: 跑全量测试与类型检查**

Run: `pnpm test && pnpm typecheck`
Expected: 全部通过

- [ ] **Step 6: 提交**

```bash
git add -A
git commit -m "feat(api): 登录、token 管理与鉴权请求方法"
```

---

### Task 6: 本地音频流代理（Range 透传）

**Files:**
- Create: `src/main/relay.ts`
- Test: `tests/relay.test.ts`

**Interfaces:**
- Consumes: 无（`upstream` 由调用方注入）
- Produces: `startStreamRelay(deps): Promise<RelayHandle>`，见「跨任务接口契约」中 `src/main/relay.ts` 一节

- [ ] **Step 1: 写失败的测试**

`tests/relay.test.ts`：

```ts
import { describe, it, expect, afterEach } from 'vitest'
import { startStreamRelay, type RelayHandle } from '../src/main/relay'

const AUDIO = Buffer.from('fLaC' + 'x'.repeat(4092)) // 4096 字节，前 4 字节为 FLAC magic

let handle: RelayHandle | null = null
afterEach(async () => {
  if (handle) { await handle.close(); handle = null }
})

/** 模拟上游：支持 Range */
async function upstream(guid: string, headers: Record<string, string>): Promise<Response> {
  if (guid !== 'g1') {
    return new Response('not found', { status: 404 })
  }
  const range = headers['range'] ?? headers['Range']
  if (range) {
    const m = /bytes=(\d+)-(\d*)/.exec(range)
    const start = Number(m?.[1] ?? 0)
    const end = m?.[2] ? Number(m[2]) : start + 1023
    const slice = AUDIO.subarray(start, end + 1)
    return new Response(slice, {
      status: 206,
      headers: {
        'content-type': 'audio/flac',
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${AUDIO.length}`,
        'content-length': String(slice.length),
      },
    })
  }
  return new Response(AUDIO, {
    status: 200,
    headers: { 'content-type': 'audio/flac', 'accept-ranges': 'bytes', 'content-length': String(AUDIO.length) },
  })
}

/** 模拟封面上游：返回 PNG */
async function upstreamCover(coverId: string): Promise<Response> {
  if (!coverId.startsWith('track_')) return new Response('not found', { status: 404 })
  return new Response(Buffer.from('89504e470d0a1a0a', 'hex'), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })
}

/** 统一构造，避免每处都写两个上游 */
function makeRelay() {
  return startStreamRelay({ upstream, upstreamCover, token: 'secret' })
}

describe('startStreamRelay', () => {
  it('仅绑定 127.0.0.1', async () => {
    handle = await makeRelay()
    expect(handle.port).toBeGreaterThan(0)
  })

  it('缺少或错误的令牌返回 403', async () => {
    handle = await makeRelay()
    const r = await fetch(`http://127.0.0.1:${handle.port}/stream/g1`)
    expect(r.status).toBe(403)
  })

  it('正确令牌返回 200 与音频体', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.url('g1'))
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('audio/flac')
    const buf = Buffer.from(await r.arrayBuffer())
    expect(buf.length).toBe(AUDIO.length)
    expect(buf.subarray(0, 4).toString()).toBe('fLaC')
  })

  it('透传 Range 并原样返回 206 与 Content-Range', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.url('g1'), { headers: { Range: 'bytes=0-1023' } })
    expect(r.status).toBe(206)
    expect(r.headers.get('content-range')).toBe(`bytes 0-1023/${AUDIO.length}`)
    const buf = Buffer.from(await r.arrayBuffer())
    expect(buf.length).toBe(1024)
  })

  it('透传 Accept-Ranges 供播放器判断可拖进度', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.url('g1'), { headers: { Range: 'bytes=0-1023' } })
    expect(r.headers.get('accept-ranges')).toBe('bytes')
  })

  it('上游 404 原样透传', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.url('nope'))
    expect(r.status).toBe(404)
  })

  it('未知路径返回 404', async () => {
    handle = await makeRelay()
    const r = await fetch(`http://127.0.0.1:${handle.port}/nope`)
    expect(r.status).toBe(404)
  })

  it('令牌是查询参数的一部分，guid 被正确解析', async () => {
    handle = await makeRelay()
    const u = new URL(handle.url('g1'))
    expect(u.pathname).toBe('/stream/g1')
    expect(u.searchParams.get('t')).toBe('secret')
  })

  it('封面路由返回 PNG 且 content-type 正确', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.coverUrl('track_abc'))
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('image/png')
  })

  it('封面路由缺少令牌同样返回 403', async () => {
    handle = await makeRelay()
    const r = await fetch(`http://127.0.0.1:${handle.port}/cover/track_abc`)
    expect(r.status).toBe(403)
  })

  it('封面路由的上游 404 原样透传', async () => {
    handle = await makeRelay()
    const r = await fetch(handle.coverUrl('album_xyz'))
    expect(r.status).toBe(404)
  })

  it('coverUrl 的路径与令牌正确', async () => {
    handle = await makeRelay()
    const u = new URL(handle.coverUrl('track_abc'))
    expect(u.pathname).toBe('/cover/track_abc')
    expect(u.searchParams.get('t')).toBe('secret')
  })

  it('上游只发一个 chunk 后停住时，断开仍能释放 reader', async () => {
    // 隔离 onClose 里的 reader.cancel() —— 去掉那一行，本用例会红。
    //
    // 上游先给一个远小于 highWaterMark 的 chunk（不触发背压），
    // 之后第二次 pull 起永久停住。此时 handler 正挂在 reader.read() 上，
    // 循环顶部的 clientGone 检查根本没有机会执行。
    // 若 onClose 只置标志而不 cancel，这个 read 要等到「下一个 chunk」
    // 或 bodyTimeout 才返回 —— 期间 reader 一直不释放。
    let cancelled = false
    let filled = false

    const stallingUpstream = async (): Promise<Response> =>
      new Response(
        new ReadableStream({
          async pull(controller) {
            if (!filled) {
              filled = true
              controller.enqueue(new Uint8Array(1024))   // 1KiB << highWaterMark，不触发背压
              return
            }
            await new Promise<void>(() => { /* 永久停住 */ })
          },
          cancel() { cancelled = true },
        }),
        { status: 200, headers: { 'content-type': 'audio/flac', 'accept-ranges': 'bytes' } }
      )

    handle = await startStreamRelay({ upstream: stallingUpstream, upstreamCover, token: 'secret' })

    const ac = new AbortController()
    const res = await fetch(handle.url('g1'), { signal: ac.signal })
    const bodyReader = res.body!.getReader()
    await bodyReader.read()   // 确保那一个 chunk 已被转发，handler 已进入下一次 read
    ac.abort()

    await new Promise((r) => setTimeout(r, 300))
    expect(cancelled).toBe(true)
  })

  it('客户端在等待上游期间就断开，同样不泄漏', async () => {
    // 隔离「close 监听器挂在 await 之后」这个窗口。
    // 客户端在 await 上游期间断开时，'close' 事件已经发生过且不会重放；
    // 若只用 `let clientGone = false` 初始化，这个窗口会被完全漏掉，
    // 挂起与未 cancel 的 reader 原样复现。
    let cancelled = false

    const slowUpstream = async (): Promise<Response> => {
      // 模拟一次到 NAS 的网络往返
      await new Promise((r) => setTimeout(r, 400))
      return new Response(
        new ReadableStream({
          pull(controller) { controller.enqueue(new Uint8Array(256 * 1024)) },
          cancel() { cancelled = true },
        }),
        { status: 200, headers: { 'content-type': 'audio/flac', 'accept-ranges': 'bytes' } }
      )
    }

    handle = await startStreamRelay({ upstream: slowUpstream, upstreamCover, token: 'secret' })

    const ac = new AbortController()
    const pending = fetch(handle.url('g1'), { signal: ac.signal }).catch(() => null)
    await new Promise((r) => setTimeout(r, 100))   // 此刻仍在 await 上游
    ac.abort()
    await pending
    await new Promise((r) => setTimeout(r, 600))

    expect(cancelled).toBe(true)
  })

  it('客户端断开时取消上游 reader，不留挂起的连接', async () => {
    // 隔离 drain/close 竞争与 finally 里的 reader.cancel()。
    // 只等 drain 的实现：客户端断开后 socket 被销毁，write 恒返回 false，
    // drain 永不触发 → handler 永久挂起 → reader 永不 cancel，
    // 上游连接（携带 music-token）会挂到 undici 的 bodyTimeout。
    // 触发场景就是拖进度条：每拖一次断一次连接。
    let cancelled = false
    let pulled = 0

    const endlessUpstream = async (): Promise<Response> =>
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled += 1
            if (pulled > 200) { controller.close(); return }
            controller.enqueue(new Uint8Array(256 * 1024))
          },
          cancel() { cancelled = true },
        }),
        { status: 200, headers: { 'content-type': 'audio/flac', 'accept-ranges': 'bytes' } }
      )

    handle = await startStreamRelay({
      upstream: endlessUpstream,
      upstreamCover,
      token: 'secret',
    })

    const ac = new AbortController()
    const res = await fetch(handle.url('g1'), { signal: ac.signal })
    const bodyReader = res.body!.getReader()
    await bodyReader.read()   // 先读一点，确保流已真正开始
    ac.abort()                // 模拟播放器断开

    await new Promise((r) => setTimeout(r, 300))

    expect(cancelled).toBe(true)
    // 顺带确认没有被背压之外的逻辑把整个大文件拉下来
    expect(pulled).toBeLessThan(50)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run tests/relay.test.ts`
Expected: FAIL，找不到模块 `../src/main/relay`

- [ ] **Step 3: 写实现**

`src/main/relay.ts`：

```ts
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface RelayHandle {
  port: number
  url(guid: string): string
  coverUrl(coverId: string): string
  close(): Promise<void>
}

export interface RelayDeps {
  /** 音频上游，签名与 fetch 子集一致，便于测试 */
  upstream: (guid: string, headers: Record<string, string>) => Promise<Response>
  /** 封面上游 */
  upstreamCover: (coverId: string) => Promise<Response>
  /** 一次性令牌，请求必须带 ?t=<token> */
  token: string
  /** 测试用；生产传 0 由系统分配随机端口 */
  bindPort?: number
}

const FORWARD_REQUEST_HEADERS = ['range', 'if-range', 'if-none-match', 'if-modified-since']
const FORWARD_RESPONSE_HEADERS = [
  'content-type', 'content-length', 'content-range',
  'accept-ranges', 'etag', 'last-modified', 'cache-control',
]

/**
 * 本地音频流代理。
 *
 * 存在的理由：<audio> 元素无法自定义请求头，而 track/stream 需要
 * Cookie: music-token。代理在回环地址上转发并注入凭据。
 *
 * 必须原样透传 Range / 206，否则大 FLAC 拖进度条会失效。
 */
export async function startStreamRelay(deps: RelayDeps): Promise<RelayHandle> {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      if (url.searchParams.get('t') !== deps.token) {
        res.writeHead(403)
        res.end()
        return
      }

      type Route = { kind: 'stream'; id: string } | { kind: 'cover'; id: string }
      let route: Route | null = null

      const streamMatch = /^\/stream\/([^/]+)$/.exec(url.pathname)
      const coverMatch = /^\/cover\/([^/]+)$/.exec(url.pathname)
      if (streamMatch) route = { kind: 'stream', id: decodeURIComponent(streamMatch[1]) }
      else if (coverMatch) route = { kind: 'cover', id: decodeURIComponent(coverMatch[1]) }

      if (!route) {
        res.writeHead(404)
        res.end()
        return
      }

      const fwd: Record<string, string> = {}
      for (const h of FORWARD_REQUEST_HEADERS) {
        const v = req.headers[h]
        if (typeof v === 'string') fwd[h] = v
      }

      const upstreamRes = route.kind === 'stream'
        ? await deps.upstream(route.id, fwd)
        : await deps.upstreamCover(route.id)

      const outHeaders: Record<string, string> = {}
      for (const h of FORWARD_RESPONSE_HEADERS) {
        const v = upstreamRes.headers.get(h)
        if (v !== null) outHeaders[h] = v
      }

      res.writeHead(upstreamRes.status, outHeaders)

      if (req.method === 'HEAD' || !upstreamRes.body) {
        res.end()
        return
      }

      const reader = upstreamRes.body.getReader()

      // 客户端断开（拖一次进度条就断一次）后 socket 被销毁，
      // res.write 会恒返回 false，而 'drain' 再也不会触发。
      // 只等 drain 会把本 handler 永久挂起，reader.cancel() 永远不执行，
      // 带着 music-token 的上游连接就会一直挂到 undici 的 bodyTimeout（约 5 分钟）。
      //
      // 【必须用 res.destroyed 初始化，而不是 false】：
      // 到这里之前已经 await 过一次上游请求（一次到 NAS 的网络往返）。
      // 客户端若在那个窗口内断开，'close' 事件早已发生过且不会重放，
      // 后挂的监听器永远收不到——同一个泄漏会原样复现。
      let clientGone = res.destroyed
      const onClose = () => {
        clientGone = true
        // 若此刻正挂在对上游的 read 上，cancel 能让它立刻返回；
        // 否则要等到下一个 chunk 或者 bodyTimeout 才发现客户端已经走了。
        void reader.cancel().catch(() => { /* 已结束，忽略 */ })
      }
      res.on('close', onClose)

      try {
        for (;;) {
          if (clientGone) break
          const { done, value } = await reader.read()
          if (done) break
          if (!res.write(Buffer.from(value))) {
            await new Promise<void>((resolve) => {
              const settle = () => {
                res.off('drain', settle)
                res.off('close', settle)
                resolve()
              }
              res.once('drain', settle)
              res.once('close', settle)
            })
          }
        }
      } finally {
        // 无论正常读完、客户端断开还是中途抛错，都必须释放上游 reader。
        res.off('close', onClose)
        await reader.cancel().catch(() => { /* 已结束，忽略 */ })
      }

      if (!clientGone) res.end()
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502)
        res.end(String((err as Error).message ?? err))
        return
      }
      // 响应头已发出、body 已经开始：此时往音频流里追加错误文本会污染二进制内容；
      // 若追加后总长超过已转发的 content-length，Node 会抛
      // ERR_HTTP_CONTENT_LENGTH_MISMATCH —— 而这段代码本身就在 catch 里，
      // 其 async 函数的 promise 无人观察，会变成 unhandled rejection。
      // 直接销毁连接，交给播放器按「流中断」处理。
      res.destroy()
    }
  })

  await new Promise<void>((resolve) => server.listen(deps.bindPort ?? 0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  return {
    port,
    url: (guid: string) => `http://127.0.0.1:${port}/stream/${encodeURIComponent(guid)}?t=${deps.token}`,
    coverUrl: (coverId: string) => `http://127.0.0.1:${port}/cover/${encodeURIComponent(coverId)}?t=${deps.token}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run tests/relay.test.ts`
Expected: PASS，28 个用例全绿（既有 52 个用例不受影响）

> 注：用例统一用文件里的 `launch()` 包装而非裸调 `startStreamRelay`，
> 以便继承 `FETCH_BLOCKED_PORTS` 的重听保护。

- [ ] **Step 5: 提交**

```bash
git add -A
git commit -m "feat: 本地音频流代理，支持 Range 透传"
```

---

### Task 7: 凭据存储与自签证书策略

**Files:**
- Create: `src/main/credentials.ts`
- Create: `src/main/net.ts`
- Test: `tests/credentials.test.ts`、`tests/net.test.ts`

**Interfaces:**
- Consumes: `StoredCredentials` 类型（本任务定义）
- Produces: `loadCredentials` / `saveCredentials` / `clearCredentials`；`installCertificatePolicy(opts)`

- [ ] **Step 1: 写失败的测试**

`tests/credentials.test.ts`：

```ts
import { describe, it, expect, beforeEach } from 'vitest'
import {
  createCredentialStore,
  type CredentialStoreDeps,
} from '../src/main/credentials'

function memDeps(): CredentialStoreDeps & { files: Map<string, Buffer>; cleared: number } {
  const files = new Map<string, Buffer>()
  const state = { files, cleared: 0 }
  return {
    ...state,
    get files() { return files },
    get cleared() { return state.cleared },
    read: (p) => files.get(p) ?? null,
    write: (p, b) => { files.set(p, b) },
    remove: (p) => { files.delete(p) },
    encrypt: (s) => Buffer.from(`enc:${s}`, 'utf8'),
    decrypt: (b) => b.toString('utf8').replace(/^enc:/, ''),
    isEncryptionAvailable: () => true,
    filePath: 'creds.json',
  }
}

describe('credential store', () => {
  it('保存后能读回', () => {
    const store = createCredentialStore(memDeps())
    store.save({ origin: 'https://nas:11026', username: 'testuser', password: 'p', accessCode: 'c' })
    expect(store.load()).toEqual({
      origin: 'https://nas:11026', username: 'testuser', password: 'p', accessCode: 'c',
    })
  })

  it('落盘内容是加密过的，不含明文密码', () => {
    const deps = memDeps()
    const store = createCredentialStore(deps)
    store.save({ origin: 'o', username: 'u', password: 'SUPERSECRET', accessCode: 'c' })
    const raw = deps.files.get('creds.json')!.toString('utf8')
    expect(raw).not.toContain('SUPERSECRET')
  })

  it('未保存过时 load() 返回 null', () => {
    expect(createCredentialStore(memDeps()).load()).toBeNull()
  })

  it('clear() 后 load() 返回 null', () => {
    const store = createCredentialStore(memDeps())
    store.save({ origin: 'o', username: 'u' })
    store.clear()
    expect(store.load()).toBeNull()
  })

  it('加密不可用时 save() 抛错，且【什么都没落盘】', () => {
    const deps = memDeps()
    deps.isEncryptionAvailable = () => false
    const store = createCredentialStore(deps)
    expect(() => store.save({ origin: 'o', username: 'u', password: 'p' })).toThrowError(/加密/)
    // 只断言「抛了」是不够的：先写明文再抛的实现同样满足，
    // 那样明文已经躺在磁盘上了。必须同时断言没有产生任何写入——
    // 这才是「不降级为明文」的真正含义。
    expect(deps.files.size).toBe(0)
  })

  it('损坏的文件不会导致抛错，只返回 null', () => {
    const deps = memDeps()
    deps.files.set('creds.json', Buffer.from('not-json'))
    expect(createCredentialStore(deps).load()).toBeNull()
  })

  it('不保存密码时，读回也不含 password 字段', () => {
    const store = createCredentialStore(memDeps())
    store.save({ origin: 'o', username: 'u' })
    const loaded = store.load()
    expect(loaded).not.toBeNull()
    expect(loaded!.password).toBeUndefined()
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run tests/credentials.test.ts`
Expected: FAIL，找不到模块 `../src/main/credentials`

- [ ] **Step 3: 写实现**

`src/main/credentials.ts`：

```ts
export interface StoredCredentials {
  origin: string
  username: string
  password?: string
  accessCode?: string
}

export interface CredentialStoreDeps {
  filePath: string
  read(path: string): Buffer | null
  write(path: string, data: Buffer): void
  remove(path: string): void
  encrypt(plain: string): Buffer
  decrypt(data: Buffer): string
  isEncryptionAvailable(): boolean
}

export interface CredentialStore {
  load(): StoredCredentials | null
  save(c: StoredCredentials): void
  clear(): void
}

function isStoredCredentials(v: unknown): v is StoredCredentials {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  if (typeof o.origin !== 'string' || typeof o.username !== 'string') return false
  // 可选字段【存在时】必须是字符串。
  // 否则 password 为数字/对象的 blob 会通过守卫，被当成 StoredCredentials 返回，
  // 而它的声明类型是 string —— 守卫存在就是为了防这个，不能在类型边界上撒谎。
  if (o.password !== undefined && typeof o.password !== 'string') return false
  if (o.accessCode !== undefined && typeof o.accessCode !== 'string') return false
  return true
}

/**
 * 依赖注入式凭据存储，便于在无 Electron 的测试环境中验证。
 * 真实实现见 src/main/credentials.electron.ts。
 *
 * 安全约定：加密不可用时【抛错】而不是降级写明文。
 */
export function createCredentialStore(deps: CredentialStoreDeps): CredentialStore {
  return {
    load(): StoredCredentials | null {
      try {
        // deps.read 必须【在 try 内】。生产实现用 readFileSync：
        // 文件被占用（EACCES）、被替换成目录（EISDIR，existsSync 仍为 true）
        // 等都会抛。本方法的契约是「坏文件不能让主进程崩」，
        // 那个 try 必须覆盖读取本身，而不只是解析。
        const buf = deps.read(deps.filePath)
        if (!buf) return null
        const parsed: unknown = JSON.parse(deps.decrypt(buf))
        return isStoredCredentials(parsed) ? parsed : null
      } catch {
        return null
      }
    },

    save(c: StoredCredentials): void {
      if (!deps.isEncryptionAvailable()) {
        throw new Error('系统加密不可用，拒绝以明文保存凭据')
      }
      const clean: StoredCredentials = { origin: c.origin, username: c.username }
      if (c.password) clean.password = c.password
      if (c.accessCode) clean.accessCode = c.accessCode
      deps.write(deps.filePath, deps.encrypt(JSON.stringify(clean)))
    },

    clear(): void {
      deps.remove(deps.filePath)
    },
  }
}
```

- [ ] **Step 4: 写 Electron 绑定**

`src/main/credentials.electron.ts`：

```ts
import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  createCredentialStore,
  type CredentialStore,
} from './credentials'

/** 生产环境的凭据存储：用 safeStorage（Windows 走 DPAPI）加密 */
export function createElectronCredentialStore(): CredentialStore {
  const filePath = join(app.getPath('userData'), 'credentials.bin')
  return createCredentialStore({
    filePath,
    read: (p) => {
      try {
        return existsSync(p) ? readFileSync(p) : null
      } catch {
        // 文件被占用 / 被替换成目录 / 权限不足：当作「没有凭据」，
        // 绝不能让读取异常掀翻主进程。
        return null
      }
    },
    write: (p, b) => {
      mkdirSync(dirname(p), { recursive: true })
      // 0o600：凭据密文不该是 world-readable
      writeFileSync(p, b, { mode: 0o600 })
    },
    remove: (p) => {
      try {
        if (existsSync(p)) rmSync(p)
      } catch {
        // 删不掉不是致命问题：下次 load 可能仍读到旧凭据，
        // 但那比让退出流程崩掉好；且凭据本身是加密的。
      }
    },
    encrypt: (s) => safeStorage.encryptString(s),
    decrypt: (b) => safeStorage.decryptString(b),
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  })
}
```

- [ ] **Step 5: 写自签证书策略**

`src/main/net.ts`：

```ts
import { app } from 'electron'

export interface CertificatePolicyOptions {
  /** 获取用户配置的 NAS 主机名；返回 null 表示尚未配置 */
  getAllowedHost(): string | null
  /** 记录被拒绝的证书，供 UI 提示。调用方代码，可能抛出。 */
  onRejected?(host: string, error: string): void
}

/** 调用方提供的取主机函数可能抛出；抛出按「未配置」处理（fail closed） */
function safeAllowedHost(opts: CertificatePolicyOptions): string | null {
  try {
    const v: unknown = opts.getAllowedHost()
    // 类型系统声明了 string | null，但 Task 8 接的是【用户可编辑的配置文件】。
    // 手改成数字（如 host: 11026）会让 normalizeHost 抛 TypeError，
    // 而那不在 try 内 —— 与「getAllowedHost 抛出」是同一个失败模式，
    // 只是换了输入：callback 不会被调用，请求挂住，异常冒成未捕获异常。
    return typeof v === 'string' ? v : null
  } catch {
    return null
  }
}

/**
 * 把用户可能填出的各种形态归一成 hostname。
 *
 * 用户很可能整段粘进来：`https://nas.local:11026` 或 `nas.local:11026`，
 * 也可能带上 FQDN 根点 `nas.local.`。这些都应该能被认出来。
 */
function normalizeHost(raw: string): string {
  const t = raw.trim()
  if (!t) return ''
  let host = t
  try {
    // 借 URL 解析器规范化：顺带处理协议、端口与大小写
    host = new URL(t.includes('://') ? t : `https://${t}`).hostname
  } catch {
    host = t.toLowerCase()
  }
  // URL 解析器【不会】去掉 FQDN 根点（'nas.local.' 原样保留），
  // 而 nas.local. 与 nas.local 是同一个 DNS 名字，必须视为相等。
  return host.toLowerCase().replace(/\.$/, '')
}

/** 判断 host 是否就是被允许的那一个（归一化后精确相等，不做后缀/前缀放宽） */
export function isAllowedHost(host: string | null, allowed: string | null): boolean {
  // 注意是 falsy 判断而非 null 判断：空串同样是「没配置」，
  // 而 '' === '' 会让它意外走进放行分支。
  if (!host || !allowed) return false
  const h = normalizeHost(host)
  const a = normalizeHost(allowed)
  // 归一化【之后】还要再判一次空：normalizeHost 可能把不同的非空输入
  // 都塌缩成空串（'.' 会被 URL 解析出 hostname '.'，再去根点就成了 ''），
  // 那会让两个无关的值相等。归一化后的空 host 一律拒绝。
  if (h === '' || a === '') return false
  return h === a
}

let installed = false
let currentOpts: CertificatePolicyOptions | null = null

/**
 * 自签证书处理。
 *
 * 只对用户显式配置的那一个主机放行，其余一律按 Electron 默认策略处理。
 * 绝不能全局 app.commandLine.appendSwitch('ignore-certificate-errors')。
 *
 * 幂等：重复调用只安装一次监听器（重复安装会让同一个决定回调多次，
 * 而 certificate-error 的回调被重复触发属未定义行为）；
 * 但**选项会更新**——调用方带着新的 getAllowedHost 再来一次是合理需求，
 * 静默沿用旧闭包会非常难查。
 */
export function installCertificatePolicy(opts: CertificatePolicyOptions): void {
  currentOpts = opts
  if (installed) return
  installed = true

  app.on('certificate-error', (event, _webContents, url, error, _cert, callback) => {
    let host: string | null = null
    try {
      host = new URL(url).hostname
    } catch {
      host = null
    }

    const opts0 = currentOpts
    const allowed = opts0 === null ? null : safeAllowedHost(opts0)

    if (isAllowedHost(host, allowed)) {
      event.preventDefault()
      callback(true)
      return
    }

    // 先交付决定，再通知 UI。onRejected 是调用方提供的代码，
    // 它若抛出，后面的 callback 就不会执行，请求会一直挂着而不是被拒绝。
    callback(false)
    try {
      opts0?.onRejected?.(host ?? url, error)
    } catch {
      // UI 通知失败不应影响证书决策
    }
  })
}
```

- [ ] **Step 6: 运行测试确认通过**

Run: `pnpm vitest run tests/credentials.test.ts`
Expected: PASS，22 个用例全绿（credentials 7 + net 15）

- [ ] **Step 7: 写 net.ts 的测试**

`credentials.electron.ts` 与 `net.ts` 都 import `electron`，但**可以用 `vi.mock` 测**——
`electron` 是真实的 devDependency，`vitest.config.ts` 无需改 `environment`。
证书白名单是本任务的安全核心，必须有回归网。

`tests/net.test.ts`：

```ts
import { describe, it, expect, beforeEach, vi } from 'vitest'

// 必须在导入被测模块之前 mock。
// net.ts 的 installCertificatePolicy 有模块级 installed 标志（幂等保护），
// 因此每个用例都要 vi.resetModules() 后重新动态导入，否则只有第一个用例能装上监听器。
type CertListener = (
  event: { preventDefault(): void },
  wc: unknown,
  url: string,
  error: string,
  cert: unknown,
  cb: (ok: boolean) => void,
) => void

let listeners: CertListener[] = []

vi.mock('electron', () => ({
  app: {
    on: (channel: string, fn: CertListener) => {
      if (channel === 'certificate-error') listeners.push(fn)
    },
  },
}))

async function loadNet() {
  vi.resetModules()
  listeners = []
  return await import('../src/main/net')
}

/** 触发一次证书错误，返回决策结果 */
function fire(url: string) {
  let allowed: boolean | null = null
  let prevented = false
  return {
    get allowed() { return allowed },
    get prevented() { return prevented },
    /** 触发现有监听器一次。放行哪个主机由注册时传入的 getAllowedHost 决定。 */
    run() {
      listeners[listeners.length - 1]!(
        { preventDefault: () => { prevented = true } }, {}, url,
        'ERR_CERT_AUTHORITY_INVALID', {},
        (ok) => { allowed = ok },
      )
    },
  }
}

describe('installCertificatePolicy', () => {
  beforeEach(() => { listeners = [] })

  it('配置的主机放行，且调用 preventDefault', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('https://nas.local:11026/music/')
    f.run()
    expect(f.allowed).toBe(true)
    expect(f.prevented).toBe(true)
  })

  it('大写的配置主机同样放行（URL().hostname 是小写的）', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'NAS.local' })
    const f = fire('https://nas.local:11026/')
    f.run()
    expect(f.allowed).toBe(true)
  })

  it('后缀伪装的主机被拒', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('https://nas.local.attacker.net/')
    f.run()
    expect(f.allowed).toBe(false)
    expect(f.prevented).toBe(false)
  })

  it('前缀伪装的主机被拒', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('https://evil-nas.local/')
    f.run()
    expect(f.allowed).toBe(false)
  })

  it('未配置主机时一律拒绝', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => null })
    const f = fire('https://nas.local/')
    f.run()
    expect(f.allowed).toBe(false)
  })

  it('端口不同不影响判断（比较的是 hostname）', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('https://nas.local:9999/')
    f.run()
    expect(f.allowed).toBe(true)
  })

  it('URL 非法时拒绝而不是抛出', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    const f = fire('not a url')
    expect(() => f.run()).not.toThrow()
    expect(f.allowed).toBe(false)
  })

  it('被拒时通知 onRejected', async () => {
    const net = await loadNet()
    const rejected: string[] = []
    net.installCertificatePolicy({
      getAllowedHost: () => 'nas.local',
      onRejected: (h) => { rejected.push(h) },
    })
    const f = fire('https://evil.local/')
    f.run()
    expect(rejected).toEqual(['evil.local'])
  })

  it('onRejected 抛出时仍然交付拒绝决定', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({
      getAllowedHost: () => 'nas.local',
      onRejected: () => { throw new Error('UI 炸了') },
    })
    const f = fire('https://evil.local/')
    expect(() => f.run()).not.toThrow()
    expect(f.allowed).toBe(false)
  })

  it('getAllowedHost 抛出时拒绝，而不是让请求挂住', async () => {
    // 取主机函数是调用方代码，可能抛出（配置损坏、读配置文件失败）。
    // 不包 try 的话 callback 根本不会被调用：请求既不通过也不拒绝，
    // 异常还会从 Electron 事件监听器冒成主进程未捕获异常——
    // 这正是本模块其他几处修复要消灭的失败模式。
    const net = await loadNet()
    net.installCertificatePolicy({
      getAllowedHost: () => { throw new Error('配置损坏') },
    })
    const f = fire('https://nas.local/')
    expect(() => f.run()).not.toThrow()
    expect(f.allowed).toBe(false)
    expect(f.prevented).toBe(false)
  })

  it('配置里带协议与端口也能匹配', async () => {
    // 用户很可能把地址整段粘进来
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'https://nas.local:11026' })
    const f = fire('https://nas.local:11026/music/')
    f.run()
    expect(f.allowed).toBe(true)
  })

  it('FQDN 根点不影响匹配', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local.' })
    const f = fire('https://nas.local/')
    f.run()
    expect(f.allowed).toBe(true)
  })

  it('空的配置主机不会意外放行空主机名', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => '' })
    const f = fire('https://nas.local/')
    f.run()
    expect(f.allowed).toBe(false)
  })

  it('重复调用会更新选项，而不是沿用旧闭包', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'old.local' })
    net.installCertificatePolicy({ getAllowedHost: () => 'new.local' })
    const f = fire('https://new.local/')
    f.run()
    expect(f.allowed).toBe(true)
    expect(listeners).toHaveLength(1)
  })

  it('重复调用只安装一次监听器', async () => {
    const net = await loadNet()
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    net.installCertificatePolicy({ getAllowedHost: () => 'nas.local' })
    expect(listeners).toHaveLength(1)
  })
})
```

- [ ] **Step 8: 类型检查与提交**

Run: `pnpm typecheck`
Expected: 无错误

```bash
git add -A
git commit -m "feat: 凭据加密存储与自签证书限定策略"
```

---

### Task 8: IPC 层与 preload 桥

## 评审修复要求（Task 8 第一轮）

**R1（Important）凭据注入闭包必须被测试。**
`app.ts` 给 relay 的上游请求注入 `Cookie`，并在 302 时按同源/跨源决定是否保留它——
这是整个流代理存在的理由（`<audio>`/`<img>` 自己带不了头）。
而**当前 mock 的 handler 从不读 `req`：删掉三处 `Cookie`、或把剥离逻辑写反，
153 个测试全绿**。必须：
- 让 stream / cover 的 mock 路由断言收到 `Cookie` 含 `music-token=`
- 补跨源 302 用例：第二跳的 mock 服务端**必须收不到** cookie
- 补同源 302 用例：第二跳**必须收到** cookie

（「永远保留」那个方向最危险：会把 music-token 交给任意 CDN 主机。）

**R2（Important）`ipc.ts` 与 `preload/index.ts` 并非无法测试。**
Task 7 的评审已证伪过同一说法——`tests/net.test.ts` 里就有可用的 `vi.mock('electron')` 设施。
这两个文件至少有两条安全声明需要回归网：
- `preload` **不暴露 `ipcRenderer`**（只暴露包装好的函数）
- 8 条 channel → `AppState` 方法的映射正确

新建 `tests/ipc.test.ts` 与 `tests/preload.test.ts`，用同一套 mock 手法。

**R3（Important，plan-mandated）`app.ts` 必须读回已存凭据。**
Task 9 的 `LoginView` 用 `status.savedUsername` / `status.rememberPassword` 预填表单，
但 `app.ts` 从不调 `credentialStore.load()`，两个字段永远是 `null` / `false`——预填是死代码。
在 `createApp` 里读取一次，**只回填用户名与布尔位**，口令与访问码仍留在主进程。

**R4（Important）`credentialStore.save()` 抛错不应把已成功的登录报成失败。**
当前 save 在状态提交与 relay 启动【之后】执行；它抛出时 catch 返回 `ok:false`，
而 `status().loggedIn` 已是 `true`——自相矛盾。用 try/catch 包住 save：
记账失败只意味着「下次要重新登录」，本次会话照常可用。

**R5（Minor）`login()` 失败时清掉 `client`。**
避免留下「`loggedIn: true` 但 relay 已关」的半状态（Phase 1 的 UI 走不到，
但 Task 10+ 加服务器切换就会）。

**R6（Minor）`page` / `size` 与 `?coverId=` 的参数传递无覆盖。**
mock 只按 `pathname` 匹配，丢参数或写反都看不出来。每个端点各加一条捕获断言。

**R7（Minor）并发登录会泄漏一个监听端口。**
其 token 从未下发，不构成凭据泄漏，但那个孤儿代理会注入**当前**会话的凭据。
加一个登录代次计数或在途登录守卫。

---

**Files:**
- Create: `src/shared/ipc.ts`（通道名常量，主进程与 preload 共用，避免两处硬编码不一致）
- Create: `src/main/app.ts`（应用级单例：客户端、流代理、凭据、登录态）
- Create: `src/main/ipc.ts`
- Modify: `src/preload/index.ts`
- Modify: `src/main/index.ts`（组装）
- Create: `src/renderer/src/types/global.d.ts`
- Test: `tests/app.test.ts`

**Interfaces:**
- Consumes: `FnMusicClient`（Task 4/5）、`startStreamRelay`（Task 6）、凭据存储（Task 7）、`EP`（Task 3）
- Produces:
  - `createApp(deps): AppState`，含 `login(input): Promise<Result<AuthStatus>>`、`status(): AuthStatus`、`logout(): void`、`library`/`player` 方法
  - `registerIpc(appState)` 
  - `window.fnmusic` 桥（类型见「跨任务接口契约」）

> **接线 `installCertificatePolicy` 时的两条硬要求**（Task 7 评审留的残余）：
>
> 1. `getAllowedHost` 的返回值来自**用户可编辑的配置**，必须当作不可信输入。
>    `net.ts` 的 `safeAllowedHost` 已加非字符串守卫，但 `app.ts` 侧也应只传
>    `typeof === 'string'` 的值，或干脆传规范化后的 hostname。
> 2. `credentials.electron.ts` 用了 `app.getPath('userData')`，**必须在
>    `app.whenReady()` 之后**构造，否则抛。
> 3. `installCertificatePolicy` 是幂等的（重复调用只装一次监听器但会更新选项），
>    调用一次即可，不要放进登录流程里反复调。

- [ ] **Step 1: 写失败的测试（应用层，不依赖 Electron）**

`tests/app.test.ts`：

```ts
import { describe, it, expect, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { createApp } from '../src/main/app'
import { startMockServer, json, type MockRoute } from './helpers/mockServer'

const TOKEN = 'b'.repeat(32)
const USER = 'testuser'
const PASS = 'pw'
const PASS_SHA = createHash('sha256').update(PASS, 'utf8').digest('hex')

const TRACK = {
  guid: 't1', title: '온도', coverId: 'track_abc', year: null, discNo: null, trackNo: 1,
  isrc: null, duration: 258071, isCue: false, createdAt: 1, updatedAt: 1,
  album: null, artists: [], genres: [],
  audioSpec: { bitDepth: 24, sampleRate: 192000, channel: 2, bitrate: 5406202, codec: 'flac',
               container: '', duration: 258071, format: 'flac', path: '/vol1/x.flac', size: 174395026 },
  isFavorite: false,
}

let cleanup: (() => Promise<void>) | null = null
afterEach(async () => {
  if (cleanup) { await cleanup(); cleanup = null }
})

function routes(): MockRoute[] {
  return [
    {
      method: 'GET',
      path: '/access_code_verify',
      handler: (_r, res) => {
        // 真实服务端校验通过时下发 os-access-code（见 docs/api-contract.md §1.1）
        res.writeHead(204, { 'set-cookie': 'os-access-code=ac123; Path=/' })
        res.end()
      },
    },
    {
      method: 'POST', path: '/music/api/v1/user/password-login',
      handler: (_r, res) => json(res, 200, {
        code: 0, msg: '',
        data: { userToken: TOKEN, user: { guid: 'g', name: USER, role: 'admin', lastAccessedAt: null, createdAt: 1, updatedAt: 1 } },
      }),
    },
    { method: 'GET', path: '/music/api/v1/sys/config', handler: (_r, res) => json(res, 200, {
      code: 0, msg: '',
      data: { nasOAuth: { clientId: 'x' }, serverGUID: 'sg', serverName: 'kotomi', serverVersion: '1.0.1', mediasrvVersion: '0.8.41' },
    }) },
    { method: 'GET', path: '/music/api/v1/track/list', handler: (_r, res) =>
      json(res, 200, { code: 0, msg: '', data: { list: [TRACK], total: 1, sort: 'title,asc' } }) },
    { method: 'GET', path: '/music/api/v1/track/stream', handler: (_r, res) => {
      res.writeHead(206, { 'content-type': 'audio/flac', 'accept-ranges': 'bytes', 'content-range': 'bytes 0-3/100' })
      res.end(Buffer.from('fLaC'))
    } },
  ]
}

async function makeApp() {
  const srv = await startMockServer(routes())
  cleanup = srv.close
  const app = createApp({ credentialStore: null })
  return { app, origin: srv.baseUrl }
}

describe('createApp 登录流程', () => {
  it('初始状态为未登录', async () => {
    const { app } = await makeApp()
    expect(app.status().loggedIn).toBe(false)
    expect(app.status().userName).toBeNull()
  })

  it('登录成功后 status 反映用户名与服务器名', async () => {
    const { app, origin } = await makeApp()
    const r = await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    expect(r.ok).toBe(true)
    expect(app.status().loggedIn).toBe(true)
    expect(app.status().userName).toBe(USER)
    expect(app.status().serverName).toBe('kotomi')
  })

  it('访问码错误时返回 ok:false 且 kind=access-code', async () => {
    const srv = await startMockServer([
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(401); res.end() } },
    ])
    cleanup = srv.close
    const app = createApp({ credentialStore: null })
    const r = await app.login({ origin: srv.baseUrl, accessCode: 'bad', username: USER, password: PASS, rememberPassword: false })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.kind).toBe('access-code')
  })

  it('密码错误时返回 ok:false 且 kind=server', async () => {
    const srv = await startMockServer([
      { method: 'GET', path: '/access_code_verify', handler: (_r, res) => { res.writeHead(204); res.end() } },
      { method: 'POST', path: '/music/api/v1/user/password-login',
        handler: (_r, res) => json(res, 200, { code: 120001, msg: '账号或密码错误', data: null }) },
    ])
    cleanup = srv.close
    const app = createApp({ credentialStore: null })
    const r = await app.login({ origin: srv.baseUrl, accessCode: 'c', username: USER, password: 'bad', rememberPassword: false })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.kind).toBe('server')
  })

  it('logout 后状态回到未登录', async () => {
    const { app, origin } = await makeApp()
    await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    app.logout()
    expect(app.status().loggedIn).toBe(false)
  })
})

describe('createApp 音乐库与播放', () => {
  it('未登录时 library.tracks 返回 unauthorized', async () => {
    const { app } = await makeApp()
    const r = await app.listTracks(1, 10)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.kind).toBe('unauthorized')
  })

  it('登录后 listTracks 返回曲目与 total', async () => {
    const { app, origin } = await makeApp()
    await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    const r = await app.listTracks(1, 10)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.total).toBe(1)
      expect(r.value.list[0].title).toBe('온도')
      expect(r.value.list[0].duration).toBe(258071)
    }
  })

  it('streamUrl 返回 127.0.0.1 的本地代理地址', async () => {
    const { app, origin } = await makeApp()
    await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    const r = await app.streamUrl('t1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      const u = new URL(r.value)
      expect(u.hostname).toBe('127.0.0.1')
      expect(u.pathname).toBe('/stream/t1')
    }
  })

  it('本地代理能取到音频且 206 状态被保留', async () => {
    const { app, origin } = await makeApp()
    await app.login({ origin, accessCode: 'c', username: USER, password: PASS, rememberPassword: false })
    const r = await app.streamUrl('t1')
    if (!r.ok) throw new Error('streamUrl failed')
    const audio = await fetch(r.value, { headers: { Range: 'bytes=0-3' } })
    expect(audio.status).toBe(206)
    expect(await audio.text()).toBe('fLaC')
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run tests/app.test.ts`
Expected: FAIL，找不到模块 `../src/main/app`

- [ ] **Step 3: 写应用层**

`src/main/app.ts`：

```ts
import { randomBytes } from 'node:crypto'
import type {
  Album, Artist, AuthStatus, LoginInput, Paged, Result, ServerConfig, Track,
} from '@shared/types'
import { FnMusicClient } from './api/client'
import { API_PREFIX, EP } from './api/endpoints'
import { errorToApiError, FnMusicApiError } from './api/envelope'
import { startStreamRelay, type RelayHandle } from './relay'
import type { CredentialStore } from './credentials'

export interface AppDeps {
  credentialStore: CredentialStore | null
}

export interface AppState {
  status(): AuthStatus
  /** 当前已登录服务器的源；未登录为 null。证书白名单据此动态放行。 */
  currentOrigin(): string | null
  login(input: LoginInput): Promise<Result<AuthStatus>>
  logout(): void
  listTracks(page: number, size: number): Promise<Result<Paged<Track>>>
  listAlbums(page: number, size: number): Promise<Result<Paged<Album>>>
  listArtists(page: number, size: number): Promise<Result<Paged<Artist>>>
  coverUrl(coverId: string): Promise<Result<string>>
  streamUrl(guid: string): Promise<Result<string>>
  close(): Promise<void>
}

async function ok<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await fn() }
  } catch (err) {
    return { ok: false, error: errorToApiError(err) }
  }
}

export function createApp(deps: AppDeps): AppState {
  let client: FnMusicClient | null = null
  let relay: RelayHandle | null = null
  let serverName: string | null = null
  let userName: string | null = null
  let savedUsername: string | null = null
  let rememberPassword = false

  function requireClient(): FnMusicClient {
    if (!client || !client.hasToken) {
      // 必须抛 FnMusicApiError，errorToApiError 才会映射出 kind='unauthorized'；
      // 抛普通 Error 会被归为 'unknown'，测试会失败。
      throw new FnMusicApiError('unauthorized', '未登录', 99999, 401)
    }
    return client
  }

  return {
    status(): AuthStatus {
      return {
        loggedIn: client !== null && client.hasToken,
        userName,
        serverName,
        rememberPassword,
        savedUsername,
      }
    },

    currentOrigin(): string | null {
      return client?.baseOrigin ?? null
    },

    async login(input: LoginInput): Promise<Result<AuthStatus>> {
      try {
        if (relay) { await relay.close(); relay = null }

        const next = new FnMusicClient({ origin: input.origin })
        await next.verifyAccessCode(input.accessCode)
        const loginResult = await next.login(input.username, input.password)

        // 启动探测：/sys/config 免鉴权，用于确认服务器可达并拿版本
        const cfg = await next.getPublic<ServerConfig>(EP.sysConfig)

        client = next
        userName = loginResult.user.name
        serverName = cfg.serverName
        rememberPassword = input.rememberPassword
        savedUsername = input.username

        // 启动本地资源代理，注入带凭据的上游取数函数
        relay = await startStreamRelay({
          token: randomBytes(16).toString('hex'),

          upstream: async (guid, headers) => {
            const origin = client!.baseOrigin
            const url = `${origin}${API_PREFIX}${EP.stream}?guid=${encodeURIComponent(guid)}`
            const first = await fetch(url, {
              headers: { ...headers, Cookie: client!.cookieHeader() },
              redirect: 'manual',
            })
            // 网盘来源的曲目会 302 跳 CDN。
            // 同源跳转保留凭据；跨源必须剥离，否则 music-token 会泄露给第三方 CDN。
            if (first.status >= 300 && first.status < 400) {
              const loc = first.headers.get('location')
              if (!loc) return first
              const target = new URL(loc, url)
              const sameOrigin = target.origin === new URL(origin).origin
              return fetch(target.toString(), {
                headers: sameOrigin ? { ...headers, Cookie: client!.cookieHeader() } : { ...headers },
                redirect: 'follow',
              })
            }
            return first
          },

          upstreamCover: async (coverId) => {
            const origin = client!.baseOrigin
            return fetch(
              `${origin}${API_PREFIX}${EP.staticCover}?coverId=${encodeURIComponent(coverId)}`,
              { headers: { Cookie: client!.cookieHeader() } }
            )
          },
        })

        if (deps.credentialStore && input.rememberPassword) {
          deps.credentialStore.save({
            origin: input.origin,
            username: input.username,
            password: input.password,
            accessCode: input.accessCode,
          })
        } else if (deps.credentialStore) {
          deps.credentialStore.save({
            origin: input.origin,
            username: input.username,
            accessCode: input.accessCode,
          })
        }

        return { ok: true, value: this.status() }
      } catch (err) {
        return { ok: false, error: errorToApiError(err) }
      }
    },

    logout(): void {
      client = null
      userName = null
      serverName = null
      if (relay) { void relay.close(); relay = null }
    },

    listTracks(page, size) {
      return ok(async () => requireClient().get<Paged<Track>>(EP.trackList, { page, size }))
    },

    listAlbums(page, size) {
      return ok(async () => requireClient().get<Paged<Album>>(EP.albumList, { page, size }))
    },

    listArtists(page, size) {
      return ok(async () => requireClient().get<Paged<Artist>>(EP.artistList, { page, size }))
    },

    async coverUrl(coverId: string): Promise<Result<string>> {
      return ok(async () => {
        requireClient()
        if (!relay) throw new Error('资源代理未启动')
        // 封面同样必须走本地代理：渲染进程的 <img> 带不了 Cookie，
        // 也过不了自签证书校验，直连 NAS 会拿不到图。
        return relay.coverUrl(coverId)
      })
    },

    async streamUrl(guid: string): Promise<Result<string>> {
      return ok(async () => {
        requireClient()
        if (!relay) throw new Error('流代理未启动')
        return relay.url(guid)
      })
    },

    async close(): Promise<void> {
      if (relay) await relay.close()
      relay = null
    },
  }
}

```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run tests/app.test.ts`
Expected: PASS，8 个用例全绿

- [ ] **Step 5: 写 IPC 注册**

`src/shared/ipc.ts`：

```ts
/**
 * IPC 通道名。
 * 主进程与 preload 必须引用同一份常量——两处各自硬编码字符串，
 * 改一处漏一处会造成 IPC 调用静默失败（Promise 永远 pending）。
 */
export const IPC = {
  authStatus: 'auth:status',
  authLogin: 'auth:login',
  authLogout: 'auth:logout',
  libraryTracks: 'library:tracks',
  libraryAlbums: 'library:albums',
  libraryArtists: 'library:artists',
  libraryCover: 'library:cover',
  playerStream: 'player:stream',
  playerCommand: 'player:command',
  systemNowPlaying: 'system:nowPlaying',
} as const
```

`src/main/ipc.ts`：

```ts
import { ipcMain } from 'electron'
import type { AppState } from './app'
import type { LoginInput } from '@shared/types'
import { IPC } from '@shared/ipc'

export function registerIpc(app: AppState): void {
  ipcMain.handle(IPC.authStatus, () => app.status())
  ipcMain.handle(IPC.authLogin, (_e, input: LoginInput) => app.login(input))
  ipcMain.handle(IPC.authLogout, () => { app.logout() })

  ipcMain.handle(IPC.libraryTracks, (_e, page: number, size: number) => app.listTracks(page, size))
  ipcMain.handle(IPC.libraryAlbums, (_e, page: number, size: number) => app.listAlbums(page, size))
  ipcMain.handle(IPC.libraryArtists, (_e, page: number, size: number) => app.listArtists(page, size))
  ipcMain.handle(IPC.libraryCover, (_e, coverId: string) => app.coverUrl(coverId))

  ipcMain.handle(IPC.playerStream, (_e, guid: string) => app.streamUrl(guid))
}
```

- [ ] **Step 6: 写 preload 桥**

`src/preload/index.ts`：

```ts
import { contextBridge, ipcRenderer } from 'electron'
import type {
  Album, Artist, AuthStatus, LoginInput, Paged, Result, Track,
} from '@shared/types'
import { IPC } from '@shared/ipc'

const bridge = {
  auth: {
    status: (): Promise<AuthStatus> => ipcRenderer.invoke(IPC.authStatus),
    login: (input: LoginInput): Promise<Result<AuthStatus>> => ipcRenderer.invoke(IPC.authLogin, input),
    logout: (): Promise<void> => ipcRenderer.invoke(IPC.authLogout),
  },
  library: {
    tracks: (page: number, size: number): Promise<Result<Paged<Track>>> =>
      ipcRenderer.invoke(IPC.libraryTracks, page, size),
    albums: (page: number, size: number): Promise<Result<Paged<Album>>> =>
      ipcRenderer.invoke(IPC.libraryAlbums, page, size),
    artists: (page: number, size: number): Promise<Result<Paged<Artist>>> =>
      ipcRenderer.invoke(IPC.libraryArtists, page, size),
    coverUrl: (coverId: string): Promise<Result<string>> => ipcRenderer.invoke(IPC.libraryCover, coverId),
  },
  player: {
    streamUrl: (guid: string): Promise<Result<string>> => ipcRenderer.invoke(IPC.playerStream, guid),
  },
  system: {
    setNowPlaying: (info: { title: string; artist: string; album: string; playing: boolean }): void => {
      ipcRenderer.send(IPC.systemNowPlaying, info)
    },
  },
}

contextBridge.exposeInMainWorld('fnmusic', bridge)

export type FnMusicBridge = typeof bridge
```

- [ ] **Step 7: 写渲染进程全局类型声明**

`src/renderer/src/types/global.d.ts`：

```ts
import type { FnMusicBridge } from '../../../preload/index'

declare global {
  interface Window {
    fnmusic: FnMusicBridge
  }
}

export {}
```

- [ ] **Step 8: 组装主进程入口**

把 `src/main/index.ts` 改为：

```ts
import { app, BrowserWindow, shell } from 'electron'
import { join } from 'node:path'
import { createApp } from './app'
import { createElectronCredentialStore } from './credentials.electron'
import { registerIpc } from './ipc'
import { installCertificatePolicy } from './net'

let mainWindow: BrowserWindow | null = null
let appState: ReturnType<typeof createApp> | null = null

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 940,
    minHeight: 600,
    show: false,
    backgroundColor: '#0f0f0f',
    webPreferences: {
      // 必须与 electron.vite.config.ts 的 preload 输出格式配套：
      // sandbox: true 的渲染进程不支持 ESM preload，因此 preload 构建为
      // CommonJS 的 index.cjs。写成 .mjs 或 .js 都会路径/格式不匹配，
      // 表现是窗口能开但 window.fnmusic 是 undefined，所有 IPC 静默失效。
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // 开着沙箱。我们的 preload 只用 contextBridge / ipcRenderer，
      // 不需要 Node 权限，没有理由放宽。
      sandbox: true,
    },
  })

  win.on('ready-to-show', () => win.show())
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return win
}

app.whenReady().then(async () => {
  const credentialStore = createElectronCredentialStore()
  const saved = credentialStore.load()

  appState = createApp({ credentialStore })
  installCertificatePolicy({
    getAllowedHost: () => {
      if (!saved?.origin) return null
      try { return new URL(saved.origin).hostname } catch { return null }
    },
  })
  registerIpc(appState)

  mainWindow = createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  void appState?.close()
})
```

- [ ] **Step 9: 验证类型检查与全量测试**

Run: `pnpm typecheck && pnpm test`
Expected: 全部通过

- [ ] **Step 10: 验证窗口仍能启动**

Run: `pnpm dev`
Expected: 窗口正常打开（UI 仍是 Task 1 的占位文案）

- [ ] **Step 11: 提交**

```bash
git add -A
git commit -m "feat: 应用层、IPC 与 preload 桥"
```

---

### Task 9: 登录界面

**Files:**
- Create: `src/renderer/src/stores/authStore.ts`
- Create: `src/renderer/src/views/LoginView.tsx`
- Create: `src/renderer/src/styles.css`
- Modify: `src/renderer/src/App.tsx`
- Modify: `src/renderer/src/main.tsx`（引入样式）

**Interfaces:**
- Consumes: `window.fnmusic.auth`（Task 8）
- Produces: `useAuthStore`（含 `status`、`login(input)`、`logout()`、`error`、`loading`）；`<LoginView />`

- [ ] **Step 1: 写 auth store**

`src/renderer/src/stores/authStore.ts`：

```ts
import { create } from 'zustand'
import type { AuthStatus, LoginInput } from '@shared/types'

interface AuthState {
  status: AuthStatus
  loading: boolean
  error: string | null
  refresh(): Promise<void>
  login(input: LoginInput): Promise<boolean>
  logout(): Promise<void>
  clearError(): void
}

const INITIAL: AuthStatus = {
  loggedIn: false,
  userName: null,
  serverName: null,
  rememberPassword: false,
  savedUsername: null,
}

export const useAuthStore = create<AuthState>((set, get) => ({
  status: INITIAL,
  loading: false,
  error: null,

  async refresh() {
    const status = await window.fnmusic.auth.status()
    set({ status })
  },

  async login(input) {
    set({ loading: true, error: null })
    try {
      const r = await window.fnmusic.auth.login(input)
      if (r.ok) {
        set({ status: r.value, loading: false })
        return true
      }
      set({ error: r.error.message, loading: false })
      return false
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), loading: false })
      return false
    }
  },

  async logout() {
    await window.fnmusic.auth.logout()
    set({ status: INITIAL })
    void get().refresh()
  },

  clearError() {
    set({ error: null })
  },
}))
```

- [ ] **Step 2: 写登录视图**

`src/renderer/src/views/LoginView.tsx`：

```tsx
import { useState, type FormEvent } from 'react'
import { useAuthStore } from '../stores/authStore'

export function LoginView() {
  const { status, loading, error, login, clearError } = useAuthStore()
  const [origin, setOrigin] = useState('')
  const [accessCode, setAccessCode] = useState('')
  const [username, setUsername] = useState(status.savedUsername ?? '')
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(status.rememberPassword)

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    await login({ origin: origin.trim(), accessCode, username, password, rememberPassword: remember })
  }

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={onSubmit}>
        <h1>fnMusic</h1>
        <p className="login-sub">连接你自建的飞牛音乐</p>

        <label>
          服务器地址
          <input
            value={origin}
            onChange={(e) => { setOrigin(e.target.value); clearError() }}
            placeholder="https://192.168.1.10:5666"
            autoComplete="off"
          />
        </label>

        <label>
          访问码
          <input
            type="password"
            value={accessCode}
            onChange={(e) => { setAccessCode(e.target.value); clearError() }}
            autoComplete="off"
          />
        </label>

        <label>
          用户名
          <input
            value={username}
            onChange={(e) => { setUsername(e.target.value); clearError() }}
            autoComplete="username"
          />
        </label>

        <label>
          密码
          <input
            type="password"
            value={password}
            onChange={(e) => { setPassword(e.target.value); clearError() }}
            autoComplete="current-password"
          />
        </label>

        <label className="login-checkbox">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          记住密码（使用系统密钥加密存储）
        </label>

        {error && <div className="login-error">{error}</div>}

        <button type="submit" disabled={loading}>
          {loading ? '连接中…' : '登录'}
        </button>
      </form>
    </div>
  )
}
```

- [ ] **Step 3: 写全局样式**

`src/renderer/src/styles.css`：

```css
:root {
  --bg: #0f0f0f;
  --bg-elevated: #1a1a1a;
  --bg-hover: #242424;
  --border: #2e2e2e;
  --text: #ededed;
  --text-dim: #a0a0a0;
  --accent: #0066ff;
  --danger: #e5484d;
  color-scheme: dark;
}

* { box-sizing: border-box; }

html, body, #root {
  height: 100%;
  margin: 0;
}

body {
  background: var(--bg);
  color: var(--text);
  font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  -webkit-font-smoothing: antialiased;
  user-select: none;
}

button {
  font: inherit;
  cursor: pointer;
}

input {
  font: inherit;
}

/* 登录页 */
.login-page {
  display: grid;
  place-items: center;
  height: 100%;
}

.login-card {
  width: 380px;
  padding: 32px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: 12px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.login-card h1 {
  margin: 0;
  font-size: 22px;
  letter-spacing: 0.5px;
}

.login-sub {
  margin: 0 0 8px;
  color: var(--text-dim);
  font-size: 13px;
}

.login-card label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
  color: var(--text-dim);
}

.login-card input[type="text"],
.login-card input[type="password"],
.login-card input:not([type]) {
  padding: 9px 11px;
  background: #111;
  border: 1px solid var(--border);
  border-radius: 7px;
  color: var(--text);
  outline: none;
}

.login-card input:focus {
  border-color: var(--accent);
}

.login-checkbox {
  flex-direction: row !important;
  align-items: center;
  gap: 8px !important;
  color: var(--text-dim);
}

.login-error {
  padding: 9px 11px;
  background: rgba(229, 72, 77, 0.12);
  border: 1px solid rgba(229, 72, 77, 0.4);
  border-radius: 7px;
  color: #ff9a9d;
  font-size: 13px;
}

.login-card button[type="submit"] {
  margin-top: 6px;
  padding: 10px;
  background: var(--accent);
  border: none;
  border-radius: 7px;
  color: #fff;
  font-weight: 500;
}

.login-card button[type="submit"]:disabled {
  opacity: 0.55;
  cursor: default;
}
```

- [ ] **Step 4: 改写 App 顶层**

`src/renderer/src/App.tsx`：

```tsx
import { useEffect } from 'react'
import { useAuthStore } from './stores/authStore'
import { LoginView } from './views/LoginView'

export default function App() {
  const status = useAuthStore((s) => s.status)
  const refresh = useAuthStore((s) => s.refresh)

  useEffect(() => {
    void refresh()
  }, [refresh])

  if (!status.loggedIn) return <LoginView />

  return (
    <div style={{ padding: 24 }}>
      已登录：{status.userName} @ {status.serverName}
    </div>
  )
}
```

- [ ] **Step 5: 引入样式**

`src/renderer/src/main.tsx` 改为：

```tsx
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
```

- [ ] **Step 6: 手动验证登录**

Run: `pnpm dev`
Expected:
1. 出现登录表单
2. 填错访问码 → 显示「访问码错误」
3. 填对访问码、正确账号密码 → 进入「已登录：kurumi @ kotomi」

- [ ] **Step 7: 验证密码不落盘**

登录时**不勾选**「记住密码」，成功后在 Windows 上检查：

Run: `ls "$APPDATA/fnmusic"` （或 PowerShell `dir $env:APPDATA\fnmusic`）
Expected: 存在 `credentials.bin`；用文本编辑器打开**看不到明文用户名/密码**（内容为二进制密文）。

勾选「记住密码」重新登录后再次检查，仍应为密文。

- [ ] **Step 8: 提交**

```bash
git add -A
git commit -m "feat: 登录界面与鉴权状态管理"
```

---

### Task 10: 音乐库数据层与曲目表

## 评审修复要求（Task 10 第三轮）

**R14（Important）catch 路径的代次检查必须被测试。**
上一轮加了两处 `gen !== generation` 检查（成功路径与 catch 路径），
但**只有成功路径被测试覆盖**：删掉 catch 那处，8 个新用例全绿。
它守的失败是真实的——`reset()` 之后一个**被拒绝**的旧请求会走到
`set({ error: 旧服务器的错误信息, tracksLoading: false })`，
把上个服务器的错误糊到新会话上，还顺带清掉新会话的 loading
（于是「加载更多」被重新放出、在途守卫也被解除）。
补一个用例：让 A 的第 2 页返回一个可拒绝的 promise → `reset()` → 启动 B 的第 1 页
→ 拒绝 A 的 promise → 断言 `tracksLoading === true` 且 `error === null`。

**R15（Minor，但 Task 11 立刻会踩）`loadAlbums` / `loadArtists` 也要查代次。**
它们既不比对 `generation` 也没有 try/catch，R9 刚为 tracks 修好的
「陈旧响应污染」对这两个加载器依然敞着。今天不可达（全仓无调用点），
但 **Task 11 的侧边栏正是第一个调用者**。每个加载器补上同样的两行。

**R16（Minor）删掉不可判别的断言。**
`libraryStore.test.ts` 里 `expect(albums).not.toBe(artists)` 在任何实现下都成立
（两个字面量数组本来就是不同实例），读起来像证据但永远不会红。
它上面那两条（`not.toBe(loaded)`、`not.toBe(first)`）才是真正承担 R10 的。

**R17（Minor）空列表失败时页头显示「全部曲目 0 首」，紧挨着「加载失败」。**
读起来像「你的曲库是空的」而不是「加载失败」。空列表分支不要渲染计数。
（改了记得同步 e2e 里断言 `count: "0 首"` 的那处。）

**R18（Minor）测试标签**：`R9/R11：失败响应本身不改页码…` 实际测的是 R1/R2 的页码语义，
标签改为对应编号即可。

---

## 评审修复要求（Task 10 第二轮）

**R8（Important）首页失败也必须能重试。**
上一轮只补了「列表非空」那半：`tracks.length === 0` 时仍然渲染裸错误行，
而 early return 连「加载更多」都不渲染。**开机时 NAS 不可达是最常见的失败**，
用户依然只能重启应用。在空列表分支渲染同一个「重试」按钮，
调用 `loadTracks(lastPage + 1)`——列表为空时 `lastPage === 0`，正好重发第 1 页。

**R9（Important）`reset()` 必须能作废在途请求。**
当前 `loadTracks` 拿到响应后**无条件** `set(...)`，而 `reset()` 只清状态、召回不了已发出的请求。
场景：对服务器 A 的翻页请求还在飞，用户登出（触发 `reset()`）再登入 B；
B 的第 1 页先到（100 行、`lastPage = 1`），随后 **A 的第 2 页响应走了追加分支**——
结果 200 行里第 101–200 行是 A 的歌，`lastPage` 变成 2，而 A 的第 1 页永远缺失。
若 A 的响应先到，则重现「登出后仍渲染上个服务器曲目」。
加一个 `generation` 计数：`reset()` 递增；每次请求落地前比对自己出发时的代次，
不符就丢弃。注意这条**在途守卫（R3）挡不住**，因为 `reset()` 恰好会清掉 `tracksLoading`。

**R10（Minor）`INITIAL` 的数组不要跨状态共享引用。**
`reset()` 复用同一个 `INITIAL` 对象，其 `tracks`/`albums`/`artists` 是同一批数组实例。
今天安全（只整体替换、从不原地改），但只要将来有人写 `tracks.push(...)`，
就会永久污染 `INITIAL`。在 `reset()` 里内联 `tracks: []` 等即可。

**R11（Minor）`loadTracks` 补 try/catch。**
`ipcRenderer.invoke` 若被拒绝，`tracksLoading` 会永远停在 `true`：
「加载更多」永久隐藏，且由于新加的在途守卫，后续所有加载都会被挡住且不显示任何错误。

**R12（Minor）报告措辞**：`loadAlbums`/`loadArtists` 写共享的 `error` 字段，
将来相册页失败会在曲目表上显示「加载失败」。

**R13（Minor）验证报告措辞要准确**：
「六条全部变异验证」言过其实——实际只有 R2 与 R4 做了变异对照，
R1 是从代码结构论证的（结论成立，但没跑还原版），R3/R5 无探针。

---

## 评审修复要求（Task 10 第一轮）

**R1（Important）翻页失败不得抹掉已加载的列表，且必须能重试。**
`TracksView.tsx` 在表格之前就 early-return 了错误框：只要第 2 页失败，
屏幕上已有的 100 行会被一整行红字替换掉，而错误分支里**没有任何按钮能重新触发加载**
（`error` 只会在新的 `loadTracks` 调用里被清掉）。用户只能重启。
改为：`tracks.length > 0` 时**保留表格**，把错误渲染成表格上方的行内提示条，
并给一个「重试」按钮调用 `loadTracks(lastPage + 1)`。

**R2（Important）页码必须来自 store 记录的 `lastPage`，不能从 `tracks.length` 推算。**
`Math.floor(tracks.length / PAGE_SIZE) + 1` 仅在「每页都恰好返回 PAGE_SIZE 行」时成立。
某页少返（权限过滤、曲目被删、`accessStatus` 过滤）就会重算同一页码并**再追加一遍**：
重复行、重复 `key={t.guid}`、重复序号，总数与渲染结果也不再对得上。
在 store 里记 `lastPage`，用 `lastPage + 1`。

**R3（Minor，与 R2 同根）`loadTracks` 加在途守卫。**
同一个 tick 内两次 `loadTracks(2)` 都会通过 `tracks.length` 检查并各自追加第 2 页。
用 `tracksLoading` 早退即可。

**R4（Minor）`CoverImage` 补 `onError` 回退，并在 `coverId` 变化时清 src。**
URL 解析成功但随后失败（relay 403、上游 502）会留下破图图标而不是占位块——
补 `onError={() => setSrc(null)}` 即可，无需重试。
另外 `src` 只在 `!coverId` 分支被重置，`coverId` 从 A 变 B 时 A 会残留到 B 的 IPC 返回。

**R5（Minor）store 加 `reset()`，登录态变化时清空。**
`libraryStore` 是模块级单例且无重置入口：登出再登录后，
**上一个服务器的曲目会先渲染出来**，直到新的 `loadTracks(1)` 返回。
今天走不到（没有登出 UI），但 Task 11 加侧边栏就会出现。

**R6（Minor）验证脚本两处加固。**
- 封面断言只检查了 `startsWith('http://127.0.0.1:')` 与 `includes('?t=')`，
  而 **mock 也在 127.0.0.1 上**——这条断言区分不了「走了 relay」和「直连了 mock」。
  记下 mock 的 origin 并断言 `!coverSrc.startsWith(mockOrigin)`。
- **最后一页边界从未被验证**：mock 故意用 `TOTAL_TRACKS = 1066`（不是 100 的整数倍），
  但运行只点到 200 行就停了。补上一直点到「加载更多」按钮消失，
  验证第 11 页返回 66 行、按钮正确隐藏。

---

**Files:**
- Create: `src/renderer/src/stores/libraryStore.ts`
- Create: `src/renderer/src/views/TracksView.tsx`
- Create: `src/renderer/src/components/CoverImage.tsx`
- Modify: `src/renderer/src/App.tsx`

**Interfaces:**
- Consumes: `window.fnmusic.library`（Task 8）
- Produces: `useLibraryStore`；`<TracksView />`；`<CoverImage coverId={string | null} size={number} />`

- [ ] **Step 1: 写 library store**

`src/renderer/src/stores/libraryStore.ts`：

```ts
import { create } from 'zustand'
import type { Album, Artist, Track } from '@shared/types'

export const PAGE_SIZE = 100

interface LibraryState {
  tracks: Track[]
  tracksTotal: number
  tracksLoading: boolean
  albums: Album[]
  artists: Artist[]
  error: string | null
  loadTracks(page?: number): Promise<void>
  loadAlbums(): Promise<void>
  loadArtists(): Promise<void>
}

export const useLibraryStore = create<LibraryState>((set, get) => ({
  tracks: [],
  tracksTotal: 0,
  tracksLoading: false,
  albums: [],
  artists: [],
  error: null,

  async loadTracks(page = 1) {
    set({ tracksLoading: true, error: null })
    const r = await window.fnmusic.library.tracks(page, PAGE_SIZE)
    if (r.ok) {
      const merged = page === 1 ? r.value.list : [...get().tracks, ...r.value.list]
      set({ tracks: merged, tracksTotal: r.value.total, tracksLoading: false })
    } else {
      set({ error: r.error.message, tracksLoading: false })
    }
  },

  async loadAlbums() {
    const r = await window.fnmusic.library.albums(1, 200)
    if (r.ok) set({ albums: r.value.list })
    else set({ error: r.error.message })
  },

  async loadArtists() {
    const r = await window.fnmusic.library.artists(1, 200)
    if (r.ok) set({ artists: r.value.list })
    else set({ error: r.error.message })
  },
}))
```

- [ ] **Step 2: 写封面组件**

`src/renderer/src/components/CoverImage.tsx`：

```tsx
import { useEffect, useState } from 'react'

interface Props {
  coverId: string | null
  size: number
  alt?: string
}

/**
 * 封面图。
 * static/cover 需要 music-token，<img src> 无法自定义头，
 * 因此地址由主进程经本地代理给出（代理已注入 Cookie 并绕过自签证书）。
 */
export function CoverImage({ coverId, size, alt = '' }: Props) {
  const [src, setSrc] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    if (!coverId) {
      setSrc(null)
      return
    }
    void window.fnmusic.library.coverUrl(coverId).then((r) => {
      if (cancelled) return
      setSrc(r.ok ? r.value : null)
    })
    return () => { cancelled = true }
  }, [coverId])

  const style = { width: size, height: size, borderRadius: 6 }

  if (!src) {
    return <div className="cover-placeholder" style={style} aria-label={alt} />
  }
  return <img className="cover" style={style} src={src} alt={alt} loading="lazy" />
}
```

- [ ] **Step 3: 写曲目表视图**

`src/renderer/src/views/TracksView.tsx`：

```tsx
import { useEffect } from 'react'
import { useLibraryStore, PAGE_SIZE } from '../stores/libraryStore'
import { CoverImage } from '../components/CoverImage'

function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function TracksView() {
  const { tracks, tracksTotal, tracksLoading, error, loadTracks } = useLibraryStore()

  useEffect(() => {
    void loadTracks(1)
  }, [loadTracks])

  if (error) return <div className="view-error">加载失败：{error}</div>

  return (
    <div className="tracks-view">
      <header className="view-header">
        <h2>全部曲目</h2>
        <span className="view-count">{tracksTotal} 首</span>
      </header>

      <div className="track-table">
        <div className="track-row track-row--head">
          <span className="col-index">#</span>
          <span className="col-title">标题</span>
          <span className="col-artist">艺术家</span>
          <span className="col-album">专辑</span>
          <span className="col-duration">时长</span>
        </div>

        {tracks.map((t, i) => (
          <div className="track-row" key={t.guid}>
            <span className="col-index">{i + 1}</span>
            <span className="col-title">
              <CoverImage coverId={t.coverId} size={36} alt={t.title} />
              <span className="track-title-text">{t.title}</span>
            </span>
            <span className="col-artist">{t.artists.map((a) => a.name).join('、') || '—'}</span>
            <span className="col-album">{t.album?.name ?? '—'}</span>
            <span className="col-duration">{formatDuration(t.duration)}</span>
          </div>
        ))}
      </div>

      {tracksLoading && <div className="view-loading">加载中…</div>}

      {!tracksLoading && tracks.length < tracksTotal && (
        <button className="load-more" onClick={() => void loadTracks(Math.floor(tracks.length / PAGE_SIZE) + 1)}>
          加载更多
        </button>
      )}
    </div>
  )
}
```

- [ ] **Step 4: 追加曲目表样式**

在 `src/renderer/src/styles.css` 末尾追加：

```css
.view-header {
  display: flex;
  align-items: baseline;
  gap: 12px;
  margin-bottom: 16px;
}

.view-header h2 {
  margin: 0;
  font-size: 20px;
}

.view-count,
.view-loading {
  color: var(--text-dim);
  font-size: 13px;
}

.view-error {
  padding: 16px;
  color: var(--danger);
}

.track-table {
  display: flex;
  flex-direction: column;
}

.track-row {
  display: grid;
  grid-template-columns: 40px minmax(220px, 2fr) minmax(120px, 1fr) minmax(120px, 1fr) 64px;
  align-items: center;
  gap: 12px;
  padding: 6px 10px;
  border-radius: 6px;
}

.track-row--head {
  color: var(--text-dim);
  font-size: 12px;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  margin-bottom: 4px;
}

.track-row:not(.track-row--head):hover {
  background: var(--bg-hover);
}

.col-index {
  color: var(--text-dim);
  font-variant-numeric: tabular-nums;
  text-align: right;
  font-size: 13px;
}

.col-title {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.track-title-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.col-artist,
.col-album {
  color: var(--text-dim);
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.col-duration {
  color: var(--text-dim);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.cover {
  object-fit: cover;
  flex-shrink: 0;
}

.cover-placeholder {
  background: var(--bg-hover);
  flex-shrink: 0;
}

.load-more {
  margin-top: 16px;
  padding: 8px 16px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: 6px;
  color: var(--text);
}

.load-more:hover {
  background: var(--bg-hover);
}
```

- [ ] **Step 5: 接入 App**

`src/renderer/src/App.tsx` 中，把已登录分支替换为：

```tsx
  return (
    <div className="app-shell">
      <main className="content-area">
        <TracksView />
      </main>
    </div>
  )
```

并在文件顶部补 `import { TracksView } from './views/TracksView'`。

再追加样式：

```css
.app-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.content-area {
  flex: 1;
  overflow-y: auto;
  padding: 24px;
}
```

- [ ] **Step 6: 手动验证**

Run: `pnpm dev`，登录后
Expected:
1. 显示「全部曲目」与总数（应为 1066）
2. 列表显示前 100 首，含封面缩略图、标题、艺术家、专辑、时长
3. 时长格式为 `4:18` 形式
4. 点「加载更多」追加下一页

- [ ] **Step 7: 提交**

```bash
git add -A
git commit -m "feat: 音乐库数据层与曲目表视图"
```

---

### Task 11: 侧边栏与内容区布局

## 评审修复要求（Task 11 第一轮）

**R1（Important）`error` 是三个资源共用的单槽位，必须拆开。**
根因：`libraryStore` 只有一个 `error` 字段，而只有 `loadTracks` 会清它。
后果有两条，第二条更糟：
- 冷启动 NAS 不可达 → 曲目页失败置位 `error` → NAS 恢复后点「专辑」，
  `loadAlbums()` **成功**了，页面却仍显示 `加载失败：…` 且**没有重试按钮**；
- 因为 `AlbumsView` 订阅同一个 `error`，**任何一次后来的曲目失败都会把已经渲染好的
  专辑卡片网格替换成错误页**——用户可能正看着 12 张卡片，点一次「加载更多」失败，
  网格就没了，而 `/album/list` 明明正常。
- 若只有 `/track/list` 坏，专辑与艺术家两页**永远进不去**，重启也一样。

改为按资源分槽：`tracksError` / `albumsError` / `artistsError`，
并各配一个 loading 标志（`tracksLoading` 已有，补 `albumsLoading` / `artistsLoading`）。
三个视图各读自己那个。

**R2（Minor，与 R1 同根）空库会永远显示「加载中…」。**
`albums.length === 0` 把「还没加载」和「加载完了但是空的」混为一谈。
有了 `albumsLoading` 就能区分：加载中显示「加载中…」，加载完且为空显示「暂无专辑」。

**R3（Minor）专辑的失败不该显示在曲目表上。**
现在 `loadAlbums` 失败也会让 `TracksView` 弹出横幅，而它的「重试」调的是
`loadTracks`——**清了专辑的错误却没有重试专辑**。分槽之后这条自然消失。

**R4（Minor）专辑/艺术家页补重试按钮**，与 `TracksView` 的 R17 先例一致：
`error && list.length === 0` 时渲染全屏错误 + 重试；`list.length > 0` 时保留网格。

**R5（Minor）侧边栏当前项需要被无障碍技术感知。**
`sidebar-item--active` 只是视觉的。给当前项加 `aria-current="page"`。

**R6（Minor）回到「全部曲目」时可能不回到第 1 页。**
在途守卫会静默丢弃重挂载时的 `loadTracks(1)`（点加载更多 → 切专辑 → 很快切回来）。
不产生重复行，属表现问题；但要在代码里注明这是有意的，
或让切换时显式重置到第 1 页。

**R7（Minor）切换分区不重置滚动位置。**
`.content-area` 从不重挂载，`scrollTop` 会带过去。在分区切换时把它归零。

---

**Files:**
- Create: `src/renderer/src/components/Sidebar.tsx`
- Create: `src/renderer/src/components/ContentArea.tsx`
- Create: `src/renderer/src/views/AlbumsView.tsx`
- Create: `src/renderer/src/views/ArtistsView.tsx`
- Create: `src/renderer/src/stores/navStore.ts`
- Modify: `src/renderer/src/App.tsx`
- Modify: `src/renderer/src/styles.css`

**Interfaces:**
- Consumes: `useLibraryStore`（Task 10）
- Produces: `useNavStore`（`section: NavSection`、`setSection`）；`<Sidebar />`、`<ContentArea />`

- [ ] **Step 1: 写导航 store**

`src/renderer/src/stores/navStore.ts`：

```ts
import { create } from 'zustand'

export type NavSection = 'tracks' | 'albums' | 'artists' | 'favorites' | 'history'

interface NavState {
  section: NavSection
  setSection(section: NavSection): void
}

export const useNavStore = create<NavState>((set) => ({
  section: 'tracks',
  setSection: (section) => set({ section }),
}))
```

- [ ] **Step 2: 写侧边栏**

`src/renderer/src/components/Sidebar.tsx`：

```tsx
import { useAuthStore } from '../stores/authStore'
import { useNavStore, type NavSection } from '../stores/navStore'

const ITEMS: { key: NavSection; label: string }[] = [
  { key: 'tracks', label: '全部曲目' },
  { key: 'albums', label: '专辑' },
  { key: 'artists', label: '艺术家' },
]

export function Sidebar() {
  const { section, setSection } = useNavStore()
  const { status, logout } = useAuthStore()

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">fnMusic</div>

      <nav className="sidebar-nav">
        {ITEMS.map((it) => (
          <button
            key={it.key}
            className={`sidebar-item${section === it.key ? ' sidebar-item--active' : ''}`}
            onClick={() => setSection(it.key)}
          >
            {it.label}
          </button>
        ))}
      </nav>

      <div className="sidebar-footer">
        <div className="sidebar-server" title={status.serverName ?? ''}>
          {status.userName} @ {status.serverName}
        </div>
        <button className="sidebar-logout" onClick={() => void logout()}>
          退出登录
        </button>
      </div>
    </aside>
  )
}
```

- [ ] **Step 3: 写专辑与艺术家视图**

`src/renderer/src/views/AlbumsView.tsx`：

```tsx
import { useEffect } from 'react'
import { useLibraryStore } from '../stores/libraryStore'
import { CoverImage } from '../components/CoverImage'

export function AlbumsView() {
  const { albums, loadAlbums, error } = useLibraryStore()

  useEffect(() => {
    void loadAlbums()
  }, [loadAlbums])

  if (error) return <div className="view-error">加载失败：{error}</div>
  if (albums.length === 0) return <div className="view-loading">加载中…</div>

  return (
    <div>
      <header className="view-header">
        <h2>专辑</h2>
        <span className="view-count">{albums.length} 张</span>
      </header>
      <div className="album-grid">
        {albums.map((a) => (
          <div className="album-card" key={a.guid}>
            <CoverImage coverId={a.coverId} size={160} alt={a.name} />
            <div className="album-name" title={a.name}>{a.name}</div>
            <div className="album-meta">{a.trackCount} 首</div>
          </div>
        ))}
      </div>
    </div>
  )
}
```

`src/renderer/src/views/ArtistsView.tsx`：

```tsx
import { useEffect } from 'react'
import { useLibraryStore } from '../stores/libraryStore'
import { CoverImage } from '../components/CoverImage'

export function ArtistsView() {
  const { artists, loadArtists, error } = useLibraryStore()

  useEffect(() => {
    void loadArtists()
  }, [loadArtists])

  if (error) return <div className="view-error">加载失败：{error}</div>
  if (artists.length === 0) return <div className="view-loading">加载中…</div>

  return (
    <div>
      <header className="view-header">
        <h2>艺术家</h2>
        <span className="view-count">{artists.length} 位</span>
      </header>
      <div className="album-grid">
        {artists.map((a) => (
          <div className="album-card" key={a.guid}>
            <CoverImage coverId={a.coverId} size={160} alt={a.name} />
            <div className="album-name" title={a.name}>{a.name}</div>
            <div className="album-meta">{a.trackCount} 首</div>
          </div>
        ))}
      </div>
    </div>
  )
}
```

- [ ] **Step 4: 写内容区路由**

`src/renderer/src/components/ContentArea.tsx`：

```tsx
import { useNavStore } from '../stores/navStore'
import { TracksView } from '../views/TracksView'
import { AlbumsView } from '../views/AlbumsView'
import { ArtistsView } from '../views/ArtistsView'

export function ContentArea() {
  const section = useNavStore((s) => s.section)

  switch (section) {
    case 'albums':
      return <AlbumsView />
    case 'artists':
      return <ArtistsView />
    case 'tracks':
    default:
      return <TracksView />
  }
}
```

- [ ] **Step 5: 接入 App**

`src/renderer/src/App.tsx` 的已登录分支改为：

```tsx
  return (
    <div className="app-shell">
      <div className="app-body">
        <Sidebar />
        <main className="content-area">
          <ContentArea />
        </main>
      </div>
    </div>
  )
```

补 import：

```tsx
import { Sidebar } from './components/Sidebar'
import { ContentArea } from './components/ContentArea'
```

- [ ] **Step 6: 追加布局样式**

在 `styles.css` 末尾追加：

```css
.app-body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.sidebar {
  width: 200px;
  flex-shrink: 0;
  background: #0b0b0b;
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  padding: 14px 10px;
}

.sidebar-brand {
  font-size: 16px;
  font-weight: 600;
  padding: 6px 10px 18px;
  letter-spacing: 0.5px;
}

.sidebar-nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
}

.sidebar-item {
  text-align: left;
  padding: 8px 10px;
  background: transparent;
  border: none;
  border-radius: 6px;
  color: var(--text-dim);
}

.sidebar-item:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.sidebar-item--active {
  background: var(--bg-elevated);
  color: var(--text);
  font-weight: 500;
}

.sidebar-footer {
  border-top: 1px solid var(--border);
  padding-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.sidebar-server {
  font-size: 12px;
  color: var(--text-dim);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 0 10px;
}

.sidebar-logout {
  padding: 7px 10px;
  background: transparent;
  border: 1px solid var(--border);
  border-radius: 6px;
  color: var(--text-dim);
  font-size: 12px;
}

.sidebar-logout:hover {
  color: var(--danger);
  border-color: var(--danger);
}

.content-area {
  flex: 1;
  overflow-y: auto;
  padding: 24px;
  min-width: 0;
}

.album-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 20px;
}

.album-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.album-name {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.album-meta {
  font-size: 12px;
  color: var(--text-dim);
}
```

- [ ] **Step 7: 手动验证**

Run: `pnpm dev`，登录后
Expected:
1. 左侧出现 200px 侧边栏，含「全部曲目 / 专辑 / 艺术家」
2. 点击可切换内容区，专辑页显示网格与封面，艺术家页同理
3. 侧边栏底部显示「kurumi @ kotomi」与「退出登录」
4. 点「退出登录」回到登录页

- [ ] **Step 8: 提交**

```bash
git add -A
git commit -m "feat: 侧边栏、内容区路由与专辑/艺术家视图"
```

---

### Task 12: 播放引擎与底部播放栏

## 评审修复要求（Task 12 第一轮）

三条 Important，都属于同一类：**播放器对外宣称的状态与实际不符**。

**R1（Important）`streamUrl` 失败时必须停掉当前音轨。**
`playAt` 在 await 之前就写了 `current`，而 `!r.ok` 分支只设 `error`/`playing:false`，
**从不碰引擎**。后果：上一首继续在响（从未暂停），`timeupdate` 仍在写 `position`
而 `duration` 停在 0（界面显示 `1:23 / 0:00`），且点 ▶ 是对一个已在播放的元素调 `play()`
——**不触发 `play` 事件**，于是 `playing` 永远回不到 true，按钮卡死。
首次就失败时引擎没有 `src`，▶ 直接是死的。
修：`!r.ok` 时 `pause()` 并清掉引擎的 `src`；或让 `toggle`/`play` 在 `error` 非空时早退。
（验证脚本覆盖不到这条：它的 `streamUrl` 永远成功，43/43 只覆盖了解码失败路径。）

**R2（Important）队尾按 ⏭ 不能只改 `playing` 而不暂停。**
`next()` 在队尾执行 `set({ playing: false })` 却没有 `pause()`：
音轨还在响，按钮翻成 ▶，而且因为 R1 同样的原因（对已播放元素调 `play()` 不触发 `play` 事件），
**这一首从此无法暂停**。修：队尾时 `pause()` 并同步 `playing`。

**R3（Important）登出必须重置 `playerStore`。**
`current` 会存活，`error` 只在 `playAt` 里被清，于是重新登录后
上一会话的曲目连同陈旧错误信息一起出现在播放栏。
修：加 `playerStore.reset()`，并接进 `authStore.logout()` 的既有清理链
（那里已经在调 `libraryStore.reset()`）。这是本任务自己新建的状态，不该推给 Task 13。

**R4（Minor）补一个请求代次守卫，关掉 `ended` 与 ⏭ 的子帧竞态。**
`playAt` 在首个 await 前同步写 `currentIndex`，所以两次 `next()` 不会从同一索引各自前进；
但 ⏭ 的点击若落在 `ended` 任务的同一个 turn 窗口内，会连跳两首。参照 `libraryStore` 的做法。

**R5（Minor）SeekBar 需要键盘可达。**
当前是一个裸 `div`，没有 `role="slider"` / `tabIndex` / `aria-valuenow` / 键盘处理，
**键盘用户完全无法拖动进度**。而播放/音量控件都有 aria-label，对比之下更像疏漏而非取舍。

**R6（Minor）引擎的错误文案是死代码。**
`engine.ts` 写的 `音频加载失败（code N）` 随后被 `play()` 的拒绝覆盖成浏览器英文
DOMException（实测输出里胜出的是 `Failed to load because no supported source was found.`）。
`playAt` 的 catch 里仅在 `error` 仍为空时才写。

**R7（Minor）拖动被取消时进度条会冻住。**
没有 `pointercancel` 监听也没有 `setPointerCapture`：指针丢失时 `dragging` 停在 true，
轨道卡在过期预览上直到下一次点击。

**R8（Minor）`prev()` 在索引 0 时是静默空操作**，通常约定是重播当前曲目。

**R9（Minor）验证脚本两处收紧。**
- `mock 对新请求回 206 而不是 200` 是在断言 mock 自己控制的东西，属同义反复；
  真正承重的是 mock 记下的 `Range` 头与 `<audio>.currentTime`。
- 查找器**主动忽略** `bytes=0-` 而不是失败，于是「既重新下载又 seek」的实现也能过。
  改为断言 seek 窗口内**不存在** `bytes=0-`，才真正证明「不是重新下载」。

---

**Files:**
- Create: `src/renderer/src/audio/engine.ts`
- Create: `src/renderer/src/stores/playerStore.ts`
- Create: `src/renderer/src/components/SeekBar.tsx`
- Create: `src/renderer/src/components/PlayerBar.tsx`
- Modify: `src/renderer/src/views/TracksView.tsx`（点击播放）
- Modify: `src/renderer/src/App.tsx`
- Modify: `src/renderer/src/styles.css`

**Interfaces:**
- Consumes: `window.fnmusic.player.streamUrl`（Task 8）
- Produces: `usePlayerStore`（`queue`、`currentIndex`、`current`、`playing`、`position`、`duration`、`volume`、`playQueue(tracks, index)`、`toggle()`、`next()`、`prev()`、`seek(ms)`、`setVolume(v)`）

- [ ] **Step 1: 写音频引擎**

`src/renderer/src/audio/engine.ts`：

```ts
export interface AudioEngineEvents {
  onTime(ms: number): void
  onDuration(ms: number): void
  onEnded(): void
  onError(message: string): void
  onPlayingChange(playing: boolean): void
}

/**
 * HTML5 Audio 封装。
 * 音频源为本地代理地址，代理已注入 Cookie 并透传 Range，
 * 因此拖动进度条会触发新的 Range 请求，不会重新下载整个文件。
 */
export class AudioEngine {
  private el: HTMLAudioElement
  private events: AudioEngineEvents

  constructor(events: AudioEngineEvents) {
    this.events = events
    this.el = new Audio()
    this.el.preload = 'auto'

    this.el.addEventListener('timeupdate', () => {
      this.events.onTime(this.el.currentTime * 1000)
    })
    this.el.addEventListener('loadedmetadata', () => {
      this.events.onDuration(this.el.duration * 1000)
    })
    this.el.addEventListener('ended', () => this.events.onEnded())
    this.el.addEventListener('play', () => this.events.onPlayingChange(true))
    this.el.addEventListener('pause', () => this.events.onPlayingChange(false))
    this.el.addEventListener('error', () => {
      const code = this.el.error?.code
      this.events.onError(`音频加载失败（code ${code ?? 'unknown'}）`)
    })
  }

  load(url: string): void {
    this.el.src = url
    this.el.load()
  }

  async play(): Promise<void> {
    await this.el.play()
  }

  pause(): void {
    this.el.pause()
  }

  seek(ms: number): void {
    this.el.currentTime = ms / 1000
  }

  setVolume(v: number): void {
    this.el.volume = Math.max(0, Math.min(1, v))
  }
}
```

- [ ] **Step 2: 写播放器 store**

`src/renderer/src/stores/playerStore.ts`：

```ts
import { create } from 'zustand'
import type { Track } from '@shared/types'
import { AudioEngine } from '../audio/engine'

interface PlayerState {
  queue: Track[]
  currentIndex: number
  current: Track | null
  playing: boolean
  position: number
  duration: number
  volume: number
  error: string | null
  playQueue(tracks: Track[], index: number): Promise<void>
  toggle(): void
  next(): Promise<void>
  prev(): Promise<void>
  seek(ms: number): void
  setVolume(v: number): void
}

/**
 * 引擎单例。store 外持有，避免进入 React 渲染依赖。
 * 引擎回调通过 setState 回写，不产生 React 重渲染风暴。
 */
let engine: AudioEngine | null = null

export const usePlayerStore = create<PlayerState>((set, get) => {
  function ensureEngine(): AudioEngine {
    if (engine) return engine
    engine = new AudioEngine({
      onTime: (ms) => set({ position: ms }),
      onDuration: (ms) => set({ duration: ms }),
      onEnded: () => { void get().next() },
      onError: (message) => set({ error: message, playing: false }),
      onPlayingChange: (playing) => set({ playing }),
    })
    engine.setVolume(get().volume)
    return engine
  }

  async function playAt(index: number): Promise<void> {
    const { queue } = get()
    const track = queue[index]
    if (!track) return

    set({ currentIndex: index, current: track, position: 0, duration: 0, error: null })

    const r = await window.fnmusic.player.streamUrl(track.guid)
    if (!r.ok) {
      set({ error: r.error.message, playing: false })
      return
    }
    const eng = ensureEngine()
    eng.load(r.value)
    try {
      await eng.play()
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), playing: false })
    }
  }

  return {
    queue: [],
    currentIndex: -1,
    current: null,
    playing: false,
    position: 0,
    duration: 0,
    volume: 1,
    error: null,

    async playQueue(tracks, index) {
      set({ queue: tracks })
      await playAt(index)
    },

    toggle() {
      const { playing } = get()
      const eng = ensureEngine()
      if (playing) eng.pause()
      else void eng.play().catch(() => set({ playing: false }))
    },

    async next() {
      const { currentIndex, queue } = get()
      if (currentIndex + 1 < queue.length) await playAt(currentIndex + 1)
      else set({ playing: false })
    },

    async prev() {
      const { currentIndex } = get()
      if (currentIndex > 0) await playAt(currentIndex - 1)
    },

    seek(ms) {
      ensureEngine().seek(ms)
      set({ position: ms })
    },

    setVolume(v) {
      ensureEngine().setVolume(v)
      set({ volume: v })
    },
  }
})
```

- [ ] **Step 3: 写进度条组件**

`src/renderer/src/components/SeekBar.tsx`：

```tsx
import { useEffect, useRef, useState } from 'react'

interface Props {
  position: number
  duration: number
  onSeek(ms: number): void
}

/** 进度条。拖动时本地预览，松手才真正 seek，避免频繁触发 Range 请求。 */
export function SeekBar({ position, duration, onSeek }: Props) {
  const railRef = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState(false)
  const [preview, setPreview] = useState(0)

  const shown = dragging ? preview : position
  const pct = duration > 0 ? Math.min(100, (shown / duration) * 100) : 0

  /** 把鼠标横坐标换算成毫秒；轨道不可用或时长未知时返回 null */
  function msFromClientX(clientX: number): number | null {
    const rail = railRef.current
    if (!rail || duration <= 0) return null
    const rect = rail.getBoundingClientRect()
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    return ratio * duration
  }

  useEffect(() => {
    if (!dragging) return
    function onMove(e: globalThis.PointerEvent) {
      const ms = msFromClientX(e.clientX)
      if (ms !== null) setPreview(ms)
    }
    function onUp(e: globalThis.PointerEvent) {
      const ms = msFromClientX(e.clientX)
      if (ms !== null) onSeek(ms)
      setDragging(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [dragging, duration, onSeek])

  return (
    <div
      className="seekbar"
      ref={railRef}
      onPointerDown={(e) => {
        const ms = msFromClientX(e.clientX)
        if (ms === null) return
        setPreview(ms)
        setDragging(true)
      }}
    >
      <div className="seekbar-fill" style={{ width: `${pct}%` }} />
      <div className="seekbar-thumb" style={{ left: `${pct}%` }} />
    </div>
  )
}
```

- [ ] **Step 4: 写底部播放栏**

`src/renderer/src/components/PlayerBar.tsx`：

```tsx
import { usePlayerStore } from '../stores/playerStore'
import { SeekBar } from './SeekBar'
import { CoverImage } from './CoverImage'

function fmt(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00'
  const total = Math.floor(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function PlayerBar() {
  const {
    current, playing, position, duration, volume, error,
    toggle, next, prev, seek, setVolume,
  } = usePlayerStore()

  if (!current) return null

  return (
    <footer className="player-bar">
      <div className="player-track">
        <CoverImage coverId={current.coverId} size={48} alt={current.title} />
        <div className="player-track-text">
          <div className="player-title" title={current.title}>{current.title}</div>
          <div className="player-artist">
            {current.artists.map((a) => a.name).join('、') || '—'}
          </div>
        </div>
      </div>

      <div className="player-center">
        <div className="player-controls">
          <button onClick={() => void prev()} aria-label="上一首">⏮</button>
          <button className="player-play" onClick={toggle} aria-label={playing ? '暂停' : '播放'}>
            {playing ? '⏸' : '▶'}
          </button>
          <button onClick={() => void next()} aria-label="下一首">⏭</button>
        </div>
        <div className="player-progress">
          <span className="player-time">{fmt(position)}</span>
          <SeekBar position={position} duration={duration} onSeek={seek} />
          <span className="player-time">{fmt(duration)}</span>
        </div>
        {error && <div className="player-error">{error}</div>}
      </div>

      <div className="player-right">
        <span className="player-vol-icon">🔊</span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={volume}
          onChange={(e) => setVolume(Number(e.target.value))}
          aria-label="音量"
        />
      </div>
    </footer>
  )
}
```

- [ ] **Step 5: 让曲目行可点击播放**

`src/renderer/src/views/TracksView.tsx`：

在文件**顶部的 import 区**追加（import 必须在模块顶层，不能放进组件体内）：

```tsx
import { usePlayerStore } from '../stores/playerStore'
```

并将曲目行的 `div` 改为可点击：

```tsx
        {tracks.map((t, i) => (
          <div
            className="track-row"
            key={t.guid}
            onDoubleClick={() => void usePlayerStore.getState().playQueue(tracks, i)}
          >
```

（其余列内容保持不变。）

- [ ] **Step 6: 接入 App**

`src/renderer/src/App.tsx` 的已登录分支改为：

```tsx
  return (
    <div className="app-shell">
      <div className="app-body">
        <Sidebar />
        <main className="content-area">
          <ContentArea />
        </main>
      </div>
      <PlayerBar />
    </div>
  )
```

补 `import { PlayerBar } from './components/PlayerBar'`。

- [ ] **Step 7: 追加播放栏样式**

在 `styles.css` 末尾追加：

```css
.player-bar {
  height: 72px;
  flex-shrink: 0;
  display: grid;
  grid-template-columns: 1fr 2fr 1fr;
  align-items: center;
  gap: 16px;
  padding: 0 16px;
  background: #0b0b0b;
  border-top: 1px solid var(--border);
}

.player-track {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.player-track-text {
  min-width: 0;
}

.player-title,
.player-artist {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.player-title {
  font-size: 13px;
}

.player-artist {
  font-size: 12px;
  color: var(--text-dim);
}

.player-center {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}

.player-controls {
  display: flex;
  align-items: center;
  gap: 10px;
}

.player-controls button {
  background: transparent;
  border: none;
  color: var(--text);
  font-size: 15px;
  padding: 4px 8px;
  border-radius: 50%;
}

.player-controls button:hover {
  background: var(--bg-hover);
}

.player-play {
  font-size: 18px !important;
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  background: var(--bg-elevated) !important;
}

.player-progress {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  max-width: 520px;
}

.player-time {
  font-size: 11px;
  color: var(--text-dim);
  font-variant-numeric: tabular-nums;
  min-width: 34px;
  text-align: center;
}

.seekbar {
  position: relative;
  flex: 1;
  height: 16px;
  display: flex;
  align-items: center;
  cursor: pointer;
}

.seekbar::before {
  content: '';
  position: absolute;
  inset-inline: 0;
  height: 3px;
  border-radius: 2px;
  background: #333;
}

.seekbar-fill {
  position: absolute;
  left: 0;
  height: 3px;
  border-radius: 2px;
  background: var(--text);
}

.seekbar-thumb {
  position: absolute;
  width: 10px;
  height: 10px;
  margin-left: -5px;
  border-radius: 50%;
  background: #fff;
  opacity: 0;
  transition: opacity 0.12s;
}

.seekbar:hover .seekbar-thumb {
  opacity: 1;
}

.player-error {
  font-size: 11px;
  color: var(--danger);
}

.player-right {
  display: flex;
  align-items: center;
  gap: 8px;
  justify-content: flex-end;
}

.player-vol-icon {
  font-size: 13px;
  opacity: 0.7;
}

.player-right input[type="range"] {
  width: 90px;
}
```

- [ ] **Step 8: 手动验证播放与拖进度（关键验收）**

Run: `pnpm dev`，登录后
Expected:
1. 双击任意曲目 → 底部出现播放栏，开始播放
2. 进度条随播放前进，时间显示正确
3. **拖动进度条到中段 → 音频从该处继续播放**（验证 Range 生效，不是重新缓冲）
4. 音量滑块可调
5. 播完自动下一首

**验证 Range 确实生效**：播放一首大文件（如该 174MB 的 FLAC），打开 DevTools → Network，
过滤 `stream`，确认：
- 首次请求返回 `206 Partial Content`，带 `Content-Range`
- 拖动进度条后出现**新的** `206` 请求，`Content-Range` 起点为拖动位置附近
- 响应头有 `Accept-Ranges: bytes`

若看到 `200` 且下载整个文件，说明 Range 未透传，需回到 Task 6 检查。

- [ ] **Step 9: 提交**

```bash
git add -A
git commit -m "feat: 播放引擎、进度条与底部播放栏"
```

---

### Task 13: 全局媒体键与系统托盘

## 评审修复要求（Task 13 第一轮）

**R1（Important）托盘图标必须是 PNG，不能是 SVG——并加非空断言。**
计划里的 `makeIcon()` 用 SVG data URL，**实测产出空图标**：
```
nativeImage.createFromDataURL('data:image/svg+xml;base64,...')
  → isEmpty() === true, getSize() === { width: 0, height: 0 }
```
`nativeImage` 只解 PNG/JPEG。**而空白图标没有任何断言能发现**——
托盘对象照常构造、`Tray.prototype.*` 照常被调用，运行时取证全绿，
只是屏幕上什么都没有。这恰好是 Phase 1 验收标准「托盘图标与菜单可用」点名的那一项。
改为内联 PNG（16×16 + `@2x` 的 32×32），并在 `makeIcon()` 里加
`if (icon.isEmpty()) throw` 让同类失败永远不可能再静默。
（计划已把两个已验证非空的 base64 常量写进代码块。）

**R2（Minor）新增的 `ipcMain.on` 处理器要校验载荷形状。**
它把渲染进程传来的 `info` 不加校验地交给 `hooks.onNowPlaying`，
后者直接取 `${info.title}`。渲染进程若有 bug 传了 `null`，会在 EventEmitter
监听器里抛出 → 主进程未捕获异常，没有 try/catch 也没有 `Result` 兜底。
而该文件的注释恰恰承诺「畸形输入不会造成这种后果」。

**R3（Minor）托盘 `destroy()` 要幂等。**
用户从托盘菜单点「退出」时，`tray.destroy()` 被调一次，
随后 `window-all-closed → app.quit() → before-quit` 又调一次，
而模块级变量从未置空。取证的断言只覆盖了 `app.quit()` 那条路径，
**用户真正走的那条没被覆盖**。加一个 `destroyed` 标志，或去掉菜单项里那次
（`before-quit` 已经覆盖）。

**R4（Minor）macOS 的 `activate` 不会重新指向托盘。**
`createTray(win, …)` 闭包捕获的是当时的 window；`activate` 换掉 `mainWindow`
后，托盘的「显示主窗口」与单击会 `show()` 一个已销毁的窗口。
本项目只做 Windows，但这是 Phase 2 的工单而非报告脚注——
修法是把签名从 `BrowserWindow` 换成 `getWindow()` 访问器。

**R5（Minor）登出状态下按媒体键会往一个看不见的槽位写错误。**
`toggle()` 在空队列时会 `play()` 一个没有 src 的元素 → 被拒绝 → 写 `error`。
媒体键在整个进程生命周期内都注册着，所以**在登录页也能触发**。
加一句 `if (!get().current) return` 即可关掉这一族。

**R6（Minor）`MediaKeyRegistration` 有第三种不可见状态**：
因已被占用而跳过的加速器既不在 `registered` 也不在 `failed`。
今天的调用方只有一个，但类型是导出的，读起来像穷举。

**R7（Minor）`PLAYER=1` 那条偶发断言不是本任务的回归，是 Task 12 的断言设计问题。**
它测的是媒体时间（300ms 拖动窗口内元素 currentTime 走了 +5.28s），
在忙的机器上会因墙钟延迟而红。改为断言「**是否发生了 seek**」而不是「走了多少秒」：
检查拖动窗口内没有针对拖动偏移量的新 `streamRequests`，
或断言 `aria-valuenow` 未变。**重跑才过不算绿**，要记为未决项。

---

**Files:**
- Create: `src/main/system/mediaKeys.ts`
- Create: `src/main/system/tray.ts`
- Modify: `src/main/ipc.ts`（`system:nowPlaying` 通道）
- Modify: `src/main/index.ts`（组装）
- Create: `src/renderer/src/hooks/useNowPlayingReporter.ts`
- Modify: `src/renderer/src/App.tsx`

**Interfaces:**
- Consumes: `IPC.systemNowPlaying`（Task 8）
- Produces: `registerMediaKeys(opts)`、`createTray(opts)`

- [ ] **Step 1: 写媒体键处理**

`src/main/system/mediaKeys.ts`：

```ts
import { globalShortcut } from 'electron'

export interface MediaKeyHandlers {
  playPause(): void
  next(): void
  prev(): void
}

/**
 * 注册全局媒体键。
 * 注意：不同键盘的媒体键支持的加速器写法不同，
 * 对同一个动作注册多个候选，失败的不影响其他。
 */
export function registerMediaKeys(handlers: MediaKeyHandlers): () => void {
  const bindings: [string[], () => void][] = [
    [['MediaPlayPause', 'MediaPlay'], handlers.playPause],
    [['MediaNextTrack'], handlers.next],
    [['MediaPreviousTrack'], handlers.prev],
  ]

  const registered: string[] = []
  for (const [accelerators, fn] of bindings) {
    for (const acc of accelerators) {
      try {
        if (globalShortcut.register(acc, fn)) registered.push(acc)
      } catch {
        // 该加速器不被当前平台支持，跳过
      }
    }
  }

  return () => {
    for (const acc of registered) globalShortcut.unregister(acc)
  }
}
```

- [ ] **Step 2: 写托盘**

`src/main/system/tray.ts`：

```ts
import { Menu, Tray, nativeImage, type BrowserWindow } from 'electron'

export interface TrayHandlers {
  togglePlay(): void
  next(): void
  prev(): void
}

export interface TrayHandle {
  setNowPlaying(text: string): void
  destroy(): void
}

/**
 * 托盘图标：内联 PNG，避免引入二进制资源文件。
 *
 * 【必须用 PNG，不能用 SVG】。实测（Electron 33）：
 *   nativeImage.createFromDataURL('data:image/svg+xml;base64,...')
 *   → isEmpty() === true，尺寸 0x0 —— 图标是空白的。
 * nativeImage 只解 PNG / JPEG；SVG 没有解码器。
 * 而空白图标没有任何断言能发现：托盘对象照常构造、方法照常调用，
 * 只是屏幕上什么都看不到。
 *
 * 同时必须有 `data:image/png;base64,` 前缀：裸 base64 同样是空的。
 * 下面两个 base64 是程序生成的 16x16 白色圆环+播放三角，已实测非空。
 */
const ICON_16_PNG = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAnUlEQVR42q1TwQ3EIAxjhIzQEToSI9wIbMAIjJQRboSO4PbhSC4Hn4NIkVAwdmIgAUiDPADkZ12YmbUfbF8wAA3zaMQMCU4Al4AdQGW61C9iXwQmh10BnYALiSlBk8M28SWEXMZJYVjE2SnapJOII9HhUFdgYaufAUl0kQMImtUTRHwpFHuV9bKFYHmEZROXr3HLQ1p+yls+01/f+QYKO12S8bIuFAAAAABJRU5ErkJggg=='

const ICON_32_PNG = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABE0lEQVR42tWXURHDIAyGKwEJSEACUpCAhDmohEiohElASiX8u93Ru94WMmB0YdzxUkj6JSQhLAAWzdmy2QAIAAhAwvtIeS3kvcMAnspWADvqx55lzLcAsfHHHEjsBSCMG9QKkARlW7bKA3B5+vxtE+RSLQAJVtiKmLEfdIgAsXCOviPFfCF+YgnAMAJ7dnFvnruCTsMBrAytH1BsPKN3fQXgrKeBFY9KXjg2BIbSChbdG71jGf3hDEBMqtW4dKvMjIVJUToDJClSK860JkUjVxeOxZbg80KxuQn1n5MrArhOgCPAOBD3VwA/PwL1IFRPQ/VCpF6K1S+jKa5j9YZkipZsiqZ0irZ8iofJFE+zKR6nl84Hk6h4gpeTYAsAAAAASUVORK5CYII='

function makeIcon(): Electron.NativeImage {
  const icon = nativeImage.createFromDataURL(`data:image/png;base64,${ICON_16_PNG}`)
  // 高分屏用 @2x 变体，否则 16x16 被放大后发虚
  icon.addRepresentation({ scaleFactor: 2, dataURL: `data:image/png;base64,${ICON_32_PNG}` })

  // 失败必须【响】而不是静默：空图标只会表现成「托盘里什么都没有」，
  // 而那是本项目里最难归因的一类症状。
  if (icon.isEmpty()) {
    throw new Error('托盘图标为空——检查内联 PNG 是否合法且带 data:image/png;base64, 前缀')
  }
  return icon
}

export function createTray(win: BrowserWindow, handlers: TrayHandlers): TrayHandle {
  const tray = new Tray(makeIcon())
  let nowPlaying = 'fnMusic'

  function rebuild(): void {
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: nowPlaying, enabled: false },
      { type: 'separator' },
      { label: '播放 / 暂停', click: handlers.togglePlay },
      { label: '上一首', click: handlers.prev },
      { label: '下一首', click: handlers.next },
      { type: 'separator' },
      { label: '显示主窗口', click: () => { win.show(); win.focus() } },
      { label: '退出', click: () => { tray.destroy(); win.destroy() } },
    ]))
  }

  tray.setToolTip('fnMusic')
  rebuild()

  // 单击托盘显示窗口
  tray.on('click', () => { win.show(); win.focus() })

  return {
    setNowPlaying(text: string) {
      nowPlaying = text
      tray.setToolTip(`fnMusic — ${text}`)
      rebuild()
    },
    destroy() {
      tray.destroy()
    },
  }
}
```

- [ ] **Step 3: 在 IPC 中处理 nowPlaying**

在 `src/main/ipc.ts` 的 `registerIpc` 函数签名前追加一个可选回调参数：

```ts
export interface IpcHooks {
  onNowPlaying?(info: { title: string; artist: string; album: string; playing: boolean }): void
}

export function registerIpc(app: AppState, hooks: IpcHooks = {}): void {
```

并在函数体末尾追加：

```ts
  ipcMain.on(IPC.systemNowPlaying, (_e, info) => {
    hooks.onNowPlaying?.(info)
  })
```

（原有的 `ipcMain.handle` 调用保持不变。）

- [ ] **Step 4: 在渲染进程上报播放状态**

`src/renderer/src/hooks/useNowPlayingReporter.ts`：

```ts
import { useEffect } from 'react'
import { usePlayerStore } from '../stores/playerStore'

/** 把当前播放信息同步给主进程（托盘提示、系统媒体控制） */
export function useNowPlayingReporter(): void {
  const current = usePlayerStore((s) => s.current)
  const playing = usePlayerStore((s) => s.playing)

  useEffect(() => {
    if (!current) return
    window.fnmusic.system.setNowPlaying({
      title: current.title,
      artist: current.artists.map((a) => a.name).join('、'),
      album: current.album?.name ?? '',
      playing,
    })
  }, [current, playing])
}
```

- [ ] **Step 5: 主进程组装托盘与媒体键**

在 `src/main/index.ts` 中，把 `app.whenReady()` 的回调改为：

```ts
app.whenReady().then(async () => {
  const credentialStore = createElectronCredentialStore()
  const saved = credentialStore.load()

  appState = createApp({ credentialStore })

  // 证书白名单动态读取当前登录的服务器；
  // 若只读启动时的 saved.origin，用户换地址后自签证书会被拒。
  installCertificatePolicy({
    getAllowedHost: () => {
      const origin = appState?.currentOrigin() ?? saved?.origin ?? null
      if (!origin) return null
      try { return new URL(origin).hostname } catch { return null }
    },
  })

  mainWindow = createWindow()

  tray = createTray(mainWindow, {
    togglePlay: () => mainWindow?.webContents.send(IPC.playerCommand, 'toggle'),
    next: () => mainWindow?.webContents.send(IPC.playerCommand, 'next'),
    prev: () => mainWindow?.webContents.send(IPC.playerCommand, 'prev'),
  })

  registerIpc(appState, {
    onNowPlaying: (info) => {
      tray?.setNowPlaying(`${info.title} — ${info.artist}`)
    },
  })

  unregisterMediaKeys = registerMediaKeys({
    playPause: () => mainWindow?.webContents.send(IPC.playerCommand, 'toggle'),
    next: () => mainWindow?.webContents.send(IPC.playerCommand, 'next'),
    prev: () => mainWindow?.webContents.send(IPC.playerCommand, 'prev'),
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
  })
})
```

并在文件顶部补：

```ts
import { createTray, type TrayHandle } from './system/tray'
import { registerMediaKeys } from './system/mediaKeys'
```

以及模块级变量与清理：

```ts
let tray: TrayHandle | null = null
let unregisterMediaKeys: (() => void) | null = null
```

`app.on('before-quit')` 改为：

```ts
app.on('before-quit', () => {
  unregisterMediaKeys?.()
  tray?.destroy()
  void appState?.close()
})
```

- [ ] **Step 6: 渲染进程响应播放指令**

在 `src/preload/index.ts` 的 `player` 段追加：

```ts
    onCommand: (cb: (cmd: 'toggle' | 'next' | 'prev') => void): void => {
      ipcRenderer.on(IPC.playerCommand, (_e, cmd) => cb(cmd))
    },
```

并在 `src/renderer/src/App.tsx` 的组件内追加：

```tsx
  useEffect(() => {
    window.fnmusic.player.onCommand((cmd) => {
      const p = usePlayerStore.getState()
      if (cmd === 'toggle') p.toggle()
      else if (cmd === 'next') void p.next()
      else void p.prev()
    })
  }, [])
```

同时调用上报 hook（在 `App` 组件体内）：

```tsx
  useNowPlayingReporter()
```

补 import：

```tsx
import { usePlayerStore } from './stores/playerStore'
import { useNowPlayingReporter } from './hooks/useNowPlayingReporter'
```

- [ ] **Step 7: 同步 preload 的类型定义**

`src/preload/index.ts` 的 `player` 对象类型更新后，`src/renderer/src/types/global.d.ts` 无需改动（它引用 `typeof bridge`）。

- [ ] **Step 8: 类型检查与测试**

Run: `pnpm typecheck && pnpm test`
Expected: 全部通过

- [ ] **Step 9: 手动验证**

Run: `pnpm dev`，登录并播放一首歌，然后
Expected:
1. 托盘出现图标，单击可唤回窗口
2. 右键托盘显示当前曲目名与「播放/暂停 / 上一首 / 下一首 / 显示主窗口 / 退出」
3. 按键盘媒体键「播放/暂停」可控制播放
4. 托盘菜单的「下一首」生效
5. 关闭窗口后进程退出，托盘图标消失

- [ ] **Step 10: 提交**

```bash
git add -A
git commit -m "feat: 全局媒体键与系统托盘"
```

---

## 完成标准（Phase 1 验收）

全部满足才算 Phase 1 完成：

- [ ] `pnpm typecheck` 无错误
- [ ] `pnpm test` 全绿
- [ ] 能用真实访问码 + 账号登录，错误码有可读提示
- [ ] 退出登录后回到登录页，且需重新输入访问码
- [ ] 曲目列表显示 1066 首，分页加载正常
- [ ] 专辑 / 艺术家视图可切换并显示封面
- [ ] 双击曲目能播放，底部播放栏显示正确元数据与时长
- [ ] **拖动进度条后音频从目标位置继续，且 DevTools 中看到新的 206 请求**
- [ ] 音量可调，播完自动下一首
- [ ] 托盘图标与菜单可用，媒体键可控制播放
- [ ] `credentials.bin` 为密文，文本编辑器中看不到明文密码

## 已知限制（Phase 1 不做，留给后续）

- 桌面歌词、全屏歌词页（Phase 2）
- 歌单增删改与收藏操作（Phase 3）
- 均衡器、无缝播放、音量归一化（Phase 4）
- 搜索（Phase 2 与歌词一起做，注意参数名是 `q`）
- 播放历史上报（`POST /event/report`）——Phase 2 再做，避免污染用户历史

---

# Phase 2 前置：界面易用性与汉化

用户实机验收通过后的第一轮改进。三条明确需求 + 一条口味选择：

1. **汉化** —— 渲染进程文案已是中文，缺的是**应用菜单**（`File Edit View Window Help`）
   与 `net:ERR_*` 这类原始错误提示
2. **收藏单独一栏** —— 接口 `GET /favorite-track/list` 已存在（用户库中 393 首），但无 UI 入口
3. **去掉「加载更多」按钮，改自动加载** —— 滚到底自动取下一页
4. **侧边栏再加**：播放历史（`/play-history/list`，用户库中 1016 条）、搜索框（`/search/track`，参数是 `q`）
5. **视觉方向**：**宽松大封面**（行高更大、封面更大，Apple Music / 网易云 那种观感）

## 现状与关键约束

- `libraryStore` 里 `tracks` / `albums` / `artists` **各有一套** `(items, loading, error)`，
  `tracks` 还额外有 `total` / `lastPage` / `pendingRestart` / 模块级代次。
  再加三个列表就是第四五六份重复——**先抽一层**。
- 上一轮的教训必须继承：
  - 页码只能由请求层记（`lastPage`），不能从 `items.length` 推算（少返页会重算并重复追加）
  - `reset()` 必须递增代次作废在途请求（陈旧响应会跨服务器污染）
  - 每个资源**各自一个**错误槽位，「谁失败谁置位、谁重试谁清空」
  - 在途守卫 + 被丢弃的「重新开始」要补发
- **230 个单测必须继续通过**，其中 18 个是 `libraryStore` 的行为测试，它们钉住了上面这些语义。

## Task A — 数据层：分页列表抽象

**Files:**
- Create: `src/renderer/src/stores/pagedList.ts`
- Modify: `src/renderer/src/stores/libraryStore.ts`（`tracks` 迁到工厂；`albums`/`artists` 保持原样）
- Modify: `src/preload/index.ts` + `src/main/app.ts` + `src/main/ipc.ts` + `src/shared/ipc.ts`（新增 favorites/history/search 通道）
- Test: `tests/pagedList.test.ts`（新）、`libraryStore.test.ts`（保持通过）

**工厂签名：**

```ts
export interface PagedListState<T> {
  items: T[]
  total: number
  loading: boolean
  error: string | null
  lastPage: number
  load(page?: number): Promise<void>
  reset(): void
}

export function createPagedList<T>(opts: {
  fetch: (page: number, size: number) => Promise<Result<Paged<T>>>
  pageSize: number
}): { useStore: UseBoundStore<StoreApi<PagedListState<T>>>; resetAll(): void }
```

**要点：** 工厂内部维持模块级代次与 `pendingRestart`（语义照搬现有 `loadTracks`）；
新建的每个列表都注册进一张表，`resetAllPagedLists()` 一次作废全部——
`authStore.logout()` 改调它，替代现在手工逐个 reset。

**已有语义一条都不能丢**：在途守卫、代次比对（成功与 catch 两条路径都要）、
`lastPage` 只由成功响应推进、错误槽位独立、`reset()` 递增代次并清 `pendingRestart`。

## Task B 评审修复 第二轮

**B7（Important，产品缺陷）`IntersectionObserver` 只在相交状态【变化】时回调，
所以哨兵停留在视口内时不会再次触发分页——列表会停住。**

修复者把它当成「既有设计」并只在 harness 里加了有界重试（最多滚 3 次），
**这是在容忍一个真实缺陷**：用户快速滚到底、哨兵始终没离开视口时，
下一次加载就永远不会发生，而界面上既没有加载指示也没有错误，列表就是不再增长。
实测 25 次里复现 3 次。

修法：**布防之后主动查一次哨兵当前是否已在视口内**（`getBoundingClientRect()`
与视口比较），是则立刻 `requestNext()`。在途守卫与 B4 的「没有增长」守卫
共同防止由此产生的循环。
同时**回退 harness 里那处有界重试**——它让测试对真实缺陷免疫了。
若回退后仍有偶发失败，那说明还有别的原因，如实报告而不是再加容忍。

---

## Task B 评审修复要求

**B1（Critical）`FAIL_TRACKS_ONCE=1` 模式被永久弄坏了。**
`verify-login-e2e.mjs` 里 `assert('恢复后「加载更多」回来了', recovered2.loadMorePresent === true)`
——而 `.load-more` 已被删除，这条断言**再也不可能通过**（实测该模式 exit 1）。
它是 R8「首页失败 → 出现可用的重试」的回归网，正是本次重构动到的路径。
改为 `recovered2.sentinelPresent === true`（哨兵现在是分页控件）。
同时：`没有渲染「加载更多」` 那条断言现在恒真、已失去意义；
`切走后曲目表已卸载` 那条标签写着「没有哨兵」但实际查的是 `loadMorePresent`——补上真实检查。
**实现者的模式表漏列了 `FAIL_TRACKS` / `FAIL_TRACKS_ONCE` / `MISSING_COVER` 三个模式**，
补全并跑通。

**B2（Important）页底失败后用户够不着重试——被删掉的按钮本来就是那个"够得着的重试"。**
`.content-area` 是滚动容器、`.view-error-banner` 没有 sticky、行高约 48px，
所以第 N 页失败时提示条在用户上方约 4800px 处。旧代码的
`<button className="load-more" onClick={retry}>` 正好在用户所在的位置，
点一下就恢复；现在底部**什么都没有**——没有错误文字、没有「加载中…」、列表就是不再增长。
修法（**不能影响空列表的全屏错误分支**，那是另一个元素、且不渲染哨兵）：
给 `.view-error-banner` 加 `position: sticky; top: 0; z-index: 1;`。

**B3（Important）搜索只实现了「回车」，缺「停止输入后」。**
计划写的是「回车或停止输入后」。补上防抖（~300ms）即可，并确保
防抖与回车不会并发发出两次同样的查询。

**B4（Minor）列表"没有增长"时没有守卫。** `requestNext` 挡了在途、错误、到底三种情况，
但没挡「请求成功返回 0 行而 total 仍大于 items.length」——那时哨兵不回移，
每次 loading 翻转都重新布防，可能每个往返发一次请求、无限循环。
加一句：`lastPage` 推进了但 `items.length` 没变就不再自动请求。
（实测未复现，属加固。）

**B5（Minor）`key={t.guid}` 假设了 guid 在列表内唯一——播放历史不满足。**
同一首歌播两次就是两行、同一个 guid：React key 重复，且 `playQueue(items, i)` 的索引歧义。
用户历史里有 1016 条，这是真实场景而非理论问题。
改为 `key` 带上下标（或让历史行带上自己的条目 id）。
**动之前先确认 `play-history/list` 的真实返回形状**（Phase 0 的记录显示它返回的是
曲目形状的对象、带 `guid`），把结论写进报告。

**B6（Minor）重复提交同一个查询不会重置滚动位置。**
`listKey` 只在查询串变化时改变，所以「滚到下面 → 再搜同一个词」仍会命中 §3 修过的那个缺陷。
让重复提交也算一次重置。

---

## Task B — 无限滚动、侧边栏、搜索

**Files:**
- Create: `src/renderer/src/components/TrackList.tsx`（tracks/favorites/history/search 共用）
- Create: `src/renderer/src/components/SearchBox.tsx`
- Create: `src/renderer/src/views/FavoritesView.tsx`、`HistoryView.tsx`
- Modify: `Sidebar.tsx`、`ContentArea.tsx`、`navStore.ts`、`TracksView.tsx`（改为薄封装）
- Modify: `styles.css`

**无限滚动**：列表底部放一个哨兵 `div`，`IntersectionObserver` 进入视口即调
`load(lastPage + 1)`；加载中在底部显示指示；到底后哨兵不再触发。
删除「加载更多」按钮。**失败仍保留行内提示条 + 重试**（不要因为改了加载方式就丢掉错误处理）。

**搜索**：侧边栏顶部输入框，回车或停止输入后查询 `/search/track?q=`，结果进内容区。
注意参数名是 **`q`** 而不是 `keyword`（写错返回 `code 100002`）。

## Task C 评审修复要求

**C1（Important）当前播放行高亮会在日常操作中消失。**
`TrackList.tsx` 用**数组身份**判断（`s.queue === items ? s.currentIndex : -1`）。
但每次分页追加（`pagedList` 用 `[...items, ...list]`）与每次切分区回来重挂载
都会换掉那个数组引用，于是**高亮消失而歌还在播**。
复现：双击第 3 行 → 滚到底加载第 2 页 → 高亮没了；
或播放中切到「专辑」再切回「全部曲目」→ 同样没了。
harness 只在分页/切分区**之前**检查高亮，所以漏了。
修法：追加时 spread 的是**同一批 `Track` 对象引用**，
所以用 `items[i] === queue[currentIndex]` —— 既扛得住追加与重挂载，
又不会因 guid 重复（播放历史）而歧义。
**并在 harness 里补一条：分页之后、切分区回来之后，高亮仍要在。**

**C2（Minor）两条映射的归因不准，会把人引向错误方向。**
- `ECONNABORTED` → 「连接被服务器关闭」：这通常是**客户端**主动中止/超时，怪到服务器头上
- `ERR_NETWORK_CHANGED` → 「网络不可达」：这其实是换了网络（Wi-Fi 切有线），不是不可达

**C3（Minor）`ERR_INVALID_URL` 复用了「缺少协议头」那句话。**
在协议头存在、只是 URL 其余部分畸形时会误导。

**C4（Minor）`errorToApiError` 的 unknown 分支绕过了映射。**
今天不可达（client.raw 先接住），但把 `describeNetworkError(message)` 加进去是零成本的
——未识别的输入原样返回，对非网络错误是 no-op。

**C5（Minor）harness 读回了 `accelerator` 却什么都没断言**，
而且它对该字段恒为 `null`（连 Electron 自带的英文菜单也是 null），
所以「快捷键保留」这条目前只有 role 层面的论证、没有测量。

---

## Task C — 汉化与视觉（宽松大封面）

**Files:**
- Create: `src/main/menu.ts`（中文应用菜单）
- Modify: `src/main/index.ts`（安装菜单）
- Modify: `src/main/api/envelope.ts` 或新增 `src/main/errors.ts`（`net:ERR_*` → 中文提示）
- Modify: `styles.css`（宽松布局）

**汉化**：`Menu.setApplicationMenu` 装中文菜单（文件/编辑/视图/窗口/帮助），
快捷键保留；复制反馈用中文（`role: 'copy'` 由 Electron 处理，标签自己写）。
错误映射：`net::ERR_CERT_AUTHORITY_INVALID` → 「服务器证书不被信任」、
`ERR_CONNECTION_REFUSED` → 「连不上服务器，请检查地址与网络」、
`ERR_UNKNOWN_URL_SCHEME` → 「服务器地址格式不对，需要以 http:// 或 https:// 开头」等。
**不要**把原始英文码丢掉——附在中文后面，便于排查。

**视觉（宽松大封面）**：行高加大、封面从 36px 提到 48–56px、行间距与内边距放宽、
侧边栏加图标与分组、当前播放行高亮、表头吸顶、滚动条样式、空状态与加载态更好看。
**只改表现层**，不动数据与交互语义。
