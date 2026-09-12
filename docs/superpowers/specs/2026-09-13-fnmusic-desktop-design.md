# fnMusic Desktop — 飞牛音乐桌面客户端 设计文档

- 日期：2026-09-13
- 状态：待 Phase 0 契约验证后定稿
- 目标用户：部署了 fnOS + 飞牛音乐、希望有比官方 App 更好用界面的自建用户（本文档语境下即项目作者本人）

---

## 1. 背景与目标

用户在自有 NAS（fnOS）上部署了「飞牛音乐」（内部包名 `trim.music`）。官方客户端功能与界面无法满足需求，
因此自建一个 Windows 桌面播放器，直接对接飞牛音乐的原生 API。

**要解决的问题**（用户明确选定的四个方向）：

1. 歌词体验 — 逐行/逐字歌词、桌面歌词、歌词匹配纠错
2. 音乐库与歌单管理 — 歌单增删改、收藏、智能歌单、批量编辑
3. 播放与音质 — 均衡器、无缝播放、淡入淡出、音量归一化、输出设备选择
4. 界面观感与流畅度 — 现代视觉、主题、自定义布局、搜索与筛选响应速度

**非目标（明确排除）**：

- 不做移动端、不做 Web 版、不做 TV 版
- 不做 FN Connect 外网中继（用户确认仅局域网使用）
- 不做服务端功能（刮削、转码调度等由 NAS 上官方应用负责）
- 不修改 NAS 上的任何文件、数据库或官方应用

---

## 2. 关键调研结论

### 2.1 官方 API 状况

飞牛官方开放平台（developer.fnnas.com，2026-07-31 上线）**不提供任何音乐能力**。
穷举其全部 scope 与 req 后仅有两组：

- scope：`trim.file.sharedAccess`、`trim.file.userAccess`、`trim.file.userAcl`、`trim.file.path`、`trim.system.getPlatformConfig`
- req：`trim.file.getSharedAccessibleFolders`、`trim.file.delSharedAccessibleFolder`、
  `trim.file.getUserAccessibleFolders`、`trim.file.delUserAccessibleFolder`、`trim.file.checkUserACL`、
  `trim.file.convertPath`、`trim.system.getPlatformConfig`

官方论坛对「开发音乐类应用」的答复为「目前还没有公开的 API」。

**结论：只能走社区逆向出的原生接口。**

### 2.2 社区生态（参考实现）

| 项目 | 价值 |
|---|---|
| [kuilei0926/FeiNiuMusic](https://github.com/kuilei0926/FeiNiuMusic) | Flutter 安卓客户端，`lib/app/services/feiniu/api_client.dart` 是事实上的 API 参考 |
| [qianlipp/fn-music-bridge](https://github.com/qianlipp/fn-music-bridge) | 「音桥」，转 OpenSubsonic/Jellyfin/Ampache（本项目**不采用**，仅作交叉验证） |
| [kuilei0926/FnMusicEnhance](https://github.com/kuilei0926/FnMusicEnhance) | 服务端增强插件，暴露 `music.db` 结构与 token 鉴权细节 |
| [javycoder/fnos_music_ext](https://github.com/javycoder/fnos_music_ext) | socket 接管式代理，印证 `/var/run/trim_music.socket` |
| [dtapps/fnmusic-sync](https://github.com/dtapps/fnmusic-sync) | Last.fm/ListenBrainz scrobble 透明代理 |

### 2.3 架构事实

- 官方音乐后端为 Go 二进制 `trim-music`，nginx 经 Unix socket `/var/run/trim_music.socket` 反代
- 官方 SQLite 库：`/usr/local/apps/@appdata/trim.music/db/music.db`（表 `shared_library`、`user_token`）
- 曲目 `guid` 为 32 位 hex；封面 `coverId` 形如 `track_<guid>` / `album_<guid>` / `artist_<guid>` / `playlist_<guid>`
- 统一响应信封 `{code, msg, data}`，`code === 0` 为成功
- 分页通用参数 `page` / `size` / `sort`，`data` 形如 `{list: [...], total: N, sort: ...}`

### 2.4 用户实例实测（2026-09-13）

对 `https://192.168.0.106:11026` 的直接探测：

- **访问码（安全码）网关已开启**，拦在所有请求之前
- 未通过访问码时，**任意路径**（含 `/music/api/v1/*`）均返回同一个 8893 字节拦截页，
  响应头 `X-Trim-Safe-Code-Challenge: 1`
- `GET /access_code_verify` 返回 `401`（未携带有效访问码），`Content-Length: 0`
- 证书：HTTPS，需处理自签证书

拦截页自带 JS 源码揭示了访问码机制（逐字摘录）：

```js
fetch("/access_code_verify", {
  method: "GET",
  credentials: "same-origin",
  headers: {
    "x-access-code": encodeBase64(code),
    "x-access-source": "web",
  },
})
```

其中 `encodeBase64` 为 UTF-8 感知的 base64：

```js
function encodeBase64(value) {
  var bytes = new TextEncoder().encode(value);
  var binary = "";
  for (var index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary);
}
```

错误映射：`401 / 403 / 429` → 「访问码错误」；其余 → 「网络异常」。

> 服务端对浏览器用 `x-access-source: web`，对 App 用 `x-access-source: app`。本项目使用 `app`。

---

## 3. Phase 0 验证结果

### 3.1 已证实（对真实实例实测）

| # | 假设 | 结论 | 证据 |
|---|---|---|---|
| A1 | API 基址 | **✅ 成立** | `GET /music/api/v1/track/list` → `401 JSON {"code":99999,"msg":"INVALID TOKEN"}` |
| A2 | 访问码机制 | **✅ 成立，且为 Cookie** | `GET /access_code_verify` → `204`，`Set-Cookie: os-access-code` |
| A5 | 鉴权失败形态 | **✅ 成立，但状态码是 401** | HTTP `401`（非调研所说的 200）+ `code: 99999` + `msg: "INVALID TOKEN"` |
| — | 响应信封 | **✅ 确认** | `{code, msg, data}`，`data` 可为 `null` |
| — | `/health` 端点 | **❌ 不存在** | 该路径落 SPA 兜底页；调研中的此条为误传 |

### 3.2 路由结构（实测）

`https://192.168.0.106:11026` 下只有两类路径被真实路由，其余全部落到音乐 App 的 SPA 兜底页（9126 字节）：

- `/music/api/v1/*` → 音乐后端（返回 JSON）
- `/music/static/*` → 前端静态资源
- 根路径 `/access_code_verify` → 访问码网关（**不在** `/music` 前缀下）

> **踩坑记录**：`/health` 不存在，用它做基址探测锚点会导致定位失败（v1/v2 探针都栽在这里）。
> 正确的锚点是 `/track/list` —— 未登录时返回 `code 99999`，能拿到 JSON 即证明命中了后端。

### 3.3 登录态验证结果（B1–B6 全部解决）

| # | 待验证 | 结论 |
|---|---|---|
| B1 | 登录字段与 token 字段名 | **✅** token = `data.userToken`（32 字符），在 JSON body 而非 Set-Cookie |
| B2 | 列表端点真实字段名 | **✅** 见 `docs/api-contract.md` §3；`duration` 为**毫秒**，`album`/`artists` 内嵌 |
| B3 | `track/stream` 是否支持 Range | **✅ 完整支持**：`206` + `Accept-Ranges: bytes` + `Content-Range` |
| B4 | 歌词是否含逐字 | **❌ 只有行级 LRC，无逐字**（见下） |
| B5 | `static/cover` 返回 | **✅** `image/png`，支持 Range 与缓存 |
| B6 | `track/transcode` 返回 | **✅** `{status, hlsTime, url}`，url 指向 HLS m3u8 |

**鉴权方式实测**：`Cookie: music-token=<token>` 有效；`Bearer`、`X-API-Key`、`Cookie: token` 均无效。

**免鉴权端点**：`/sys/config`、`/initialization/state` 无需 token——用于启动时探测服务器可达性与版本，
替代不存在的 `/health`。

### 3.4 ⚠️ 重要约束：逐字歌词不可得

`lyric/list` 返回的 `content` 是**标准行级 LRC**，只有行时间戳，没有词级时间标签。
`isLRC: true`、`offset: 0`。

这直接影响用户选定的「歌词体验」目标：**逐字滚动歌词无法由服务端数据实现**。

**✅ 已决策（2026-09-13）：走 A —— 接受行级歌词，不引入第三方依赖。**

歌词体验改由以下方式实现，均不依赖逐字数据：

- 桌面歌词（置顶透明窗口）
- 全屏歌词页
- 逐行高亮 + 平滑滚动 + 行内进度指示
- 手动匹配与纠错（歌词搜索、上传、选择 `preferred`）
- 偏移微调（利用 `offset` 字段，客户端可再叠加用户级偏移）
- 双语歌词（部分歌词含翻译行）

**明确不做**：逐字（卡拉OK）滚动。这需要第三方歌词源（如 `FnMusicEnhance` 的 QRC/KRC 代理），
本项目为保持零服务端依赖而放弃。

**本实例规模**（用于性能设计）：曲目 1,066 / 专辑 429 / 艺术家 491 / 收藏 393 / 播放历史 1,016，
1 个共享音乐库。列表必须分页 + 虚拟滚动。

**Phase 0 产物**：`docs/api-contract.md` —— 完整契约，含实测请求/响应样本与错误码。

---

## 4. 架构

```
┌─ Electron 主进程 ───────────────────────┐
│  FnMusicClient    HTTP 客户端            │  ← 统一注入访问码 + Cookie
│  ├─ AuthGate      访问码 → 登录 → token   │
│  ├─ ApiClient     端点封装                │
│  └─ CredentialStore  safeStorage 加密     │
│  StreamRelay      本地流代理 127.0.0.1    │
│  Tray / 全局媒体键 / SMTC                 │
│  IPC handlers                             │
└───────────────┬──────────────────────────┘
                │ contextBridge（nodeIntegration: false）
┌───────────────▼─ 渲染进程 React ─────────┐
│  UI  ├─ 侧边栏 / 内容区 / 底部播放栏      │
│      ├─ 音乐库 / 专辑 / 歌手 / 歌单 / 搜索 │
│      ├─ 播放器 + 歌词视图                 │
│      └─ 均衡器 / 无缝播放 / 音量归一化     │
│  Audio  指向 http://127.0.0.1:<port>      │
└───────────────────────────────────────────┘
```

### 4.1 决策一：全部网络请求走主进程

渲染进程通过 IPC 调用主进程，不直接发请求。

- 绕开跨域
- 凭据只存在于主进程，渲染进程无法读取（配合 `contextIsolation: true`、`nodeIntegration: false`）
- token 刷新、失效重登、访问码重试集中在一处
- 便于统一重试、日志脱敏、契约版本探测

### 4.2 决策二：音频流走本地代理

`<audio>` 元素无法自定义请求头，而流接口需要 `Cookie: music-token`。主进程起一个仅监听
`127.0.0.1` 的 HTTP 代理，将 `/stream/:guid` 映射到真实接口并注入凭据。

顺带解决三件事：

1. **Range 请求** — 大 FLAC 拖进度条依赖断点续传，代理需原样透传 `Range` / `206 Partial Content`
2. **302 跳转** — 网盘曲目 `track/stream` 会 302 到 CDN；同源跳转保留 Cookie，跨源跳转剥离
3. **转码会话保活** — 走 `track/transcode` 时需周期性 `heartbeat`，会话随播放器状态机管理

代理仅绑定回环地址，使用随机端口，并以一次性 token 校验请求来源，避免被本机其他程序滥用。

### 4.3 决策三：凭据存储

访问码与密码明文**绝不落盘**。使用 Electron `safeStorage`（Windows 下走 DPAPI）加密后存入
`app.getPath('userData')`。仅持久化 token 与 `deviceId`；密码默认不保存，除非用户显式勾选。

---

## 5. 认证流程

两段式，缺一不可：

```
1. 访问码（根路径，不在 /music 下）
   GET https://<host>/access_code_verify
   headers: x-access-code: base64(UTF-8(code))
            x-access-source: app
   → 204 成功，Set-Cookie: os-access-code
   → 401 | 403 | 429  访问码错误
   实测：成功后凭 os-access-code cookie 放行，无需逐请求再带 header

2. 登录
   POST {base}/user/password-login
   body: { username, password: sha256hex(明文), deviceId: 32位hex }
   → 待实测字段名（见 §3.3 B1）
   deviceId 首次生成后持久化，后续复用

3. 后续请求
   Cookie: music-token=<token>
```

> 实测补充：`GET /access_code_verify` 成功时返回 `204 No Content`（空 body），
> 且响应头仍带 `X-Trim-Safe-Code-Challenge: 1`，**不能拿这个头判断是否通过，要看状态码**。

**失效判定与恢复**：满足任一即为失效 —— HTTP `401`、body `code === 401`、body `msg` 含
`INVALID TOKEN`（大小写不敏感）。失效时静默重新登录一次；再失败则回到登录界面。

---

## 6. 端点清单（权威）

**来源**：官方前端 bundle `.../music/static/assets/bdf49c3c...js` 内自带的客户端路由表，
共 82 条 `{method, path}` 映射。**这是官方实现本身，不是逆向推测**，优先级高于任何第三方项目。

基址 `{base}` = `https://192.168.0.106:11026/music/api/v1`

### 6.1 账号与初始化

| 方法 | 路径 |
|---|---|
| POST | `/user/password-login` |
| POST | `/user/auth-login` |
| POST | `/user/logout` |
| GET | `/user/me` |
| GET | `/user/list`、`/user/exists` |
| POST | `/user/create`、`/user/edit`、`/user/delete`、`/user/unbanned`、`/user/passwd-change` |
| GET | `/initialization/state` |
| POST | `/initialization/prepare`、`/initialization/confirm` |

### 6.2 曲库

| 方法 | 路径 |
|---|---|
| GET | `/track/list` |
| GET | `/track/metadata` / POST `/track/metadata`（读 / 写） |
| GET | `/track/album-detail/list`、`/track/artist-detail/list`、`/track/genre-detail/list`、`/track/playlist-detail/list` |
| GET | `/album/list`、`/album/detail`、`/album/artist-detail/list` |
| GET | `/artist/list`、`/artist/list-all`、`/artist/detail` / POST `/artist/create` |
| GET | `/genre/list`、`/genre/detail` / POST `/genre/create` |

### 6.3 歌单 / 收藏 / 历史

| 方法 | 路径 |
|---|---|
| GET | `/playlist/list`、`/playlist/detail`、`/playlist/batch-detail`、`/playlist/purge-track-count` |
| POST | `/playlist/create`、`/playlist/edit`、`/playlist/delete`、`/playlist/add-track`、`/playlist/remove-track`、`/playlist/purge-track` |
| GET | `/favorite-track/list`、`/favorite-track/purge-track-count` |
| POST | `/favorite-track/create`、`/favorite-track/delete`、`/favorite-track/purge-track` |
| GET | `/play-history/list` / POST `/play-history/delete` |

### 6.4 播放

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/track/stream` | 音频流 |
| GET | `/track/hls/:guid/preset.m3u8` | HLS 播放列表 |
| POST | `/track/transcode`、`/track/transcode/heartbeat`、`/track/transcode/quit` | 转码会话 |
| GET | `/track/roam-start`、`/track/roam-next`、`/track/roam-previous` | 漫游播放 |

### 6.5 歌词 / 封面 / 搜索

| 方法 | 路径 |
|---|---|
| GET | `/lyric/list` |
| GET | `/static/cover` / POST `/static/cover/track`、`/static/cover/playlist` |
| GET | `/search/track`、`/search/album`、`/search/artist`、`/search/playlist`、`/search/suggest` |
| POST | `/search/index/rebuild` |

### 6.6 库管理 / 系统

| 方法 | 路径 |
|---|---|
| GET | `/shared-library/list`、`/shared-library/detail` |
| POST | `/shared-library/create`、`/shared-library/edit`、`/shared-library/delete`、`/shared-library/scan`、`/shared-library/scan-all` |
| GET | `/app-center/authed-dir/list`、`/app-center/authed-dir/sub/list` |
| GET | `/sys/config` |
| GET | `/settings/server` / POST `/settings/server`；GET `/settings/user` / POST `/settings/user` |
| GET | `/task/list` / POST `/task/cancel`、`/task/delete`、`/task/retry` |
| POST | `/event/report` |

### 6.7 调研中不存在的端点（勿使用）

第三方逆向资料中流传但官方前端路由表里**没有**的路径：

- `GET /health` —— 实测落到 SPA 兜底页
- `GET /track/detail` —— 不存在，曲目详情用 `/track/metadata`
- `GET /album/list-all` —— 不存在（只有 `/artist/list-all`）
- `POST /user/password-login` 之外的登录变体，以 6.1 为准

---

## 7. 分阶段范围

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| **Phase 0** | 契约验证 | ✅ **已完成** —— `docs/api-contract.md` |
| **Phase 1** | 能听歌 | 访问码+登录、音乐库浏览、播放（含 Range 拖进度）、底部播放栏、侧边栏布局、全局媒体键、托盘 |
| **Phase 2** | 歌词 | 行级 LRC 渲染、桌面歌词窗口、歌词匹配与纠错、偏移调整（逐字需先决策 §3.4 A/B/C） |
| **Phase 3** | 库管理 | 歌单增删改、收藏、智能歌单、批量编辑 |
| **Phase 4** | 音质与观感 | 均衡器、无缝播放、淡入淡出、音量归一化、主题与视觉打磨 |

**Phase 1 界面形态**（用户已确认）：侧边栏 + 内容区 + 底部播放栏。
**Phase 1 系统集成**（用户已确认）：全局媒体键 + Windows SMTC + 托盘图标。

---

## 8. 技术栈

- **Electron** + **React** + **TypeScript**（用户选定）
- 构建：electron-vite
- 状态管理：Zustand
- 音频：渲染进程 HTML5 Audio（Chromium 原生支持 FLAC / MP3 / AAC / Opus / WAV）
- 音频效果：Web Audio API（均衡器、增益归一化、淡入淡出）
- 包管理：pnpm

---

## 9. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 接口为逆向所得，官方升级可能变更 | 高 | 端点集中于 `ApiClient` 单文件；启动时用 `/sys/config` 探测服务器版本（`serverVersion`/`mediasrvVersion`），版本不符时降级提示 |
| 自签证书 | 中 | 仅在 `certificate-error` 中对用户配置的主机放行，**不全局关闭校验** |
| 访问码/密码泄露 | 高 | `safeStorage` 加密；凭据只存主进程；日志脱敏；密码默认不持久化 |
| 本地流代理被本机其他程序滥用 | 中 | 仅绑定 `127.0.0.1`、随机端口、一次性校验 token |
| 大文件拖进度条卡顿 | 中 | 代理必须正确透传 Range 与 206；Phase 0 需验证服务端是否支持 Range |
| 音乐库规模大导致列表卡顿 | 中 | 虚拟滚动 + 分页（服务端 `page`/`size`） |

---

## 10. 未决问题

**Phase 0 已全部解决**：API 基址、访问码机制、鉴权方式与失败形态、响应信封、路由结构、
权威端点清单（82 条）、数据模型、Range 支持、歌词形式、封面、转码、服务器版本、库规模。

**进入 Phase 2 前需要决策**：

1. **逐字歌词走哪条路**（§3.4 的 A/B/C）——影响 Phase 2 是否引入服务端依赖
2. 是否实现 Phase 3 的歌单写操作（当前库中歌单数为 0，用户可能不用官方歌单体系）
3. 音频输出设备选择是否需要（Electron 下多设备切换需额外处理）

**实现期需注意**：

- `lyric/list` 的参数名是 `trackGUID`；`search/*` 的参数名是 `q`——两者都容易写错
- 全量刷新艺术家可一次拉完（491 条 / 80KB），曲目必须分页
