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

## 3. 待验证假设（Phase 0 目标）

整套接口来自社区逆向，**在用户实例上尚未证实**。Phase 0 必须逐条验证：

| # | 假设 | 风险 |
|---|---|---|
| A1 | API 基址为 `https://192.168.0.106:11026/music/api/v1` | 自定义端口下可能不同 |
| A2 | `GET /access_code_verify` 携 `x-access-code`+`x-access-source: app` 通过后，后续请求可直接放行（会话 cookie 或逐请求带头） | 机制不明，两种都可能 |
| A3 | `POST /user/password-login` 接受 `{username, password: sha256hex, deviceId: 32hex}` | 字段名可能不同 |
| A4 | 登录响应中 token 字段名为 `userToken` | 字段名不确定 |
| A5 | 后续请求鉴权为 `Cookie: music-token=<token>` | 可能是 header |
| A6 | 各列表端点响应结构与字段名（`guid`/`title`/`durationMs`/`artists` 等） | 字段名来自第三方实现 |
| A7 | `GET /track/stream?guid=` 支持 Range 请求 | 拖进度条依赖此项 |
| A8 | `GET /lyric/list?trackGUID=` 返回 `data.list` / `data.preferred` | 歌词功能依赖此项 |
| A9 | 封面 `GET /static/cover/{type}?...` 的实际参数与返回 | 不确定 |

**Phase 0 产物**：`docs/api-contract.md`，记录每个端点的真实请求与响应样本（凭据脱敏）。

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
1. 访问码
   GET /access_code_verify
   headers: x-access-code: base64(UTF-8(code))
            x-access-source: app
   → 2xx 通过 / 401|403|429 码错

2. 登录
   POST /music/api/v1/user/password-login
   body: { username, password: sha256hex(明文), deviceId: 32位hex }
   → data.userToken   （错误码 120001 = 账号或密码错误）
   deviceId 首次生成后持久化，后续复用

3. 后续请求
   Cookie: music-token=<token>
```

**失效判定与恢复**：满足任一即为失效 —— HTTP `401`、body `code === 401`、body `msg` 含
`INVALID TOKEN`（大小写不敏感）。失效时静默重新登录一次；再失败则回到登录界面。

---

## 6. 端点清单（待 Phase 0 验证）

基址 `{base}` = `https://192.168.0.106:11026/music/api/v1`

**账号**：`POST /user/password-login`、`POST /user/auth-login`、`GET /user/me`、`POST /user/logout`

**曲库**：`GET /track/list`、`GET /track/detail`、`GET /track/metadata`（读/写）、
`GET /track/album-detail/list`、`GET /track/artist-detail/list`、`GET /track/genre-detail/list`、
`GET /track/playlist-detail/list`

**专辑 / 歌手 / 风格**：`GET /album/list`、`GET /album/list-all`、`GET /album/detail`、
`GET /artist/list`、`GET /artist/list-all`、`GET /artist/detail`、`POST /artist/create`、
`GET /genre/list`、`GET /genre/detail`、`POST /genre/create`

**歌单**：`GET /playlist/list`、`GET /playlist/detail`、`GET /playlist/batch-detail`、
`POST /playlist/create|edit|delete|add-track|remove-track|purge-track`、`GET /playlist/purge-track-count`

**收藏 / 历史**：`GET /favorite-track/list`、`POST /favorite-track/create|delete`、
`GET /play-history/list`、`POST /play-history/delete`

**搜索**：`GET /search/track|album|artist|playlist|suggest`、`POST /search/index/rebuild`

**播放**：`GET /track/stream?guid=`、`GET /track/hls/{guid}/{filename}`、
`POST /track/transcode`、`POST /track/transcode/heartbeat`、`POST /track/transcode/quit`、
`GET /track/roam-start|roam-next|roam-previous`

**歌词 / 封面**：`GET /lyric/list?trackGUID=`、`GET /static/cover/{track|album|artist|playlist}`、
`POST /static/cover/track`

**库管理**：`GET /shared-library/list|detail`、`POST /shared-library/create|edit|delete|scan|scan-all`、
`GET /app-center/authed-dir/list|sub/list`、`GET /task/list`、`POST /task/cancel|delete|retry`

**其他**：`GET /health`、`POST /event/report`

---

## 7. 分阶段范围

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| **Phase 0** | 契约验证 | `docs/api-contract.md` 记录真实请求/响应；上述 A1–A9 全部有结论 |
| **Phase 1** | 能听歌 | 访问码+登录、音乐库浏览、播放、底部播放栏、侧边栏布局、全局媒体键、托盘 |
| **Phase 2** | 歌词 | 行级/逐字歌词、桌面歌词窗口、歌词匹配与纠错 |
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
| 接口为逆向所得，官方升级可能变更 | 高 | 端点集中于 `ApiClient` 单文件；启动时探测 `/health` 与契约版本；失败时降级提示 |
| 自签证书 | 中 | 仅在 `certificate-error` 中对用户配置的主机放行，**不全局关闭校验** |
| 访问码/密码泄露 | 高 | `safeStorage` 加密；凭据只存主进程；日志脱敏；密码默认不持久化 |
| 本地流代理被本机其他程序滥用 | 中 | 仅绑定 `127.0.0.1`、随机端口、一次性校验 token |
| 大文件拖进度条卡顿 | 中 | 代理必须正确透传 Range 与 206；Phase 0 需验证服务端是否支持 Range |
| 音乐库规模大导致列表卡顿 | 中 | 虚拟滚动 + 分页（服务端 `page`/`size`） |

---

## 10. 未决问题

1. `/music/api/v1` 在自定义端口 11026 下是否成立（A1）
2. 访问码通过后是会话 cookie 还是需逐请求带头（A2）——决定客户端实现方式
3. `track/stream` 是否支持 Range（A7）——决定是否需要自建缓存层
4. 登录响应 token 字段名（A4）
5. 服务端返回的列表字段是否与第三方实现完全一致（A6）
