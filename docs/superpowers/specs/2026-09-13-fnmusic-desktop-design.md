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

### 4.0 决策零：关窗 = 收进托盘，音乐不停（后台播放）

一个音乐播放器关掉窗口就静音是不可接受的：用户点 × 之后的预期是「它退到后台
继续放」，而不是「它被我杀死了」。所以窗口的生命周期和应用的退出被**拆成两件事**：

| 动作 | 窗口 | 进程 | 音频 |
|---|---|---|---|
| × 关窗 | `hide()`（托盘仍在） | 活着 | 继续播 |
| 最小化 | 最小化，**留在任务栏** | 活着 | 继续播 |
| 托盘单击 / 菜单「显示主窗口」 | `restore()` + `show()` | 活着 | 继续播 |
| 托盘菜单「退出」/ 文件▸退出 / ⌘Q | 真的关闭 | 退出 | 停止 |

**最小化为什么不进托盘**：它和关窗不是同一个意图。最小化是「我先看别的东西，窗口
还在任务栏里等我」；关窗才是「我不看它了，但它继续放」。把最小化也吞掉，任务栏
按钮会凭空消失，用户会以为应用被自己弄没了。所以 `index.ts` 里**刻意没有** minimize
监听器——要反过来只需加一行 `win.on('minimize', () => win.hide())`，还原路径不用动。

两条不变量，缺一不可（都在 `src/main/system/backgroundMode.ts` 里，各有单测）：

1. **关窗时窗口只能藏，不能放行**——放行就等于销毁窗口，音频的宿主没了。
   唯一的例外是应用正在退出（`before-quit` 置的 `quitting`），那时必须放行，
   否则窗口永远关不掉，只能被强杀，`before-quit` 里的清理（注销媒体键、销毁托盘、
   关本地代理）全部跳过。
2. **窗口数归零不能退出应用**——能走到那一步说明窗口是被销毁的，而托盘还活着，
   那是用户唯一的入口。「非 macOS 就 `app.quit()`」这条旧规则正好与后台播放相反。

配套的两件事：

- `backgroundThrottling: false`。窗口隐藏时 Chromium 默认按「后台标签页」那套
  节流渲染进程，`<audio>` 还在出声，但 `timeupdate`、进度、歌词高亮会明显变慢甚至
  停住，托盘里的「正在播放」也不再更新——用户看到的是「缩到托盘就卡住了」。
- 收进托盘时给**一次**气泡提示（不是每次）。窗口凭空消失而进程还在，用户第一反应
  是「它是不是崩了」；气泡顺手告诉他去哪儿找它。它只影响「找得到」，失效也不影响播放，
  所以 `displayBalloon` 抛错是被吞掉的。

退出路径因此少了一环：托盘菜单的「退出」过去靠 `win.destroy()` → `window-all-closed`
→ `app.quit()`，现在必须显式 `app.quit()`（它会先发 `before-quit`，置位 `quitting`，
窗口的 close 处理器才肯放行）。这条链有 e2e 盯着（SYSTEM 模式断言「托盘只销毁一次」，
TRAY 模式断言关窗后进程还活着）。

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
`app.getPath('userData')/credentials.bin`。仅持久化 token 与 `deviceId`。

「记住登录」勾选与否决定落盘几样：

| 勾选状态 | 落盘内容 | 下次启动的行为 |
|---|---|---|
| 勾上 | `origin` + `username` + `password` + `accessCode`（全部密文） | 主进程用它们**自动登录**，不再出现表单 |
| 未勾 | `origin` + `username`（无秘密） | 表单预填地址与用户名，口令需重打 |

两条不变量：

1. **秘密不跨 IPC。** `AuthStatus` 只回 `origin` / `username` 与两个布尔位；口令与访问码
   一个字节都不进渲染进程。自动登录因此是主进程的事（`auth:auto-login` 不带参数，
   凭据只能从加密存储里读），表单里的口令框不会被预填。
2. **退出登录不清凭据。** 只拆会话。要真正抹掉已保存的凭据：取消勾选后登录一次，
   落盘内容会被覆盖成不含秘密的那一份。自动登录只在开机时尝试一次，所以退出后
   不会被立刻登回去。

注：全新 profile 的第一次运行里写了凭据、随后进程被硬杀（任务管理器 / 崩溃 / 断电）时，
`Local State` 里的 OSCrypt 密钥来不及落盘，那份密文将永久解不开。这是 DPAPI 方案的固有
性质，且失败方向安全——`load()` 把它与「没有凭据」一视同仁地返回 null，用户重登一次即可。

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
| 访问码/密码泄露 | 高 | `safeStorage` 加密；凭据只存主进程（`AuthStatus` 不回秘密，自动登录由主进程执行）；日志脱敏；勾选「记住登录」才持久化秘密，未勾时只存 origin + username |
| 已存凭据在全新 profile 上被硬杀后解不开 | 低 | DPAPI/OSCrypt 的固有性质（密钥在 `Local State` 里，随正常退出落盘）；失败方向安全：`load()` 视为「没有凭据」并回落到表单 |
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

## 11. 打包与发布（Windows）

一条命令：`pnpm dist`（`scripts/dist.mjs`）。产物在 `release/`：

| 文件 | 用途 |
|---|---|
| `fnMusic-<版本>-setup.exe` | 安装包。每用户安装（`perMachine: false`，不弹 UAC），可自选目录，带开始菜单与桌面快捷方式与卸载项 |
| `fnMusic-<版本>-portable.exe` | 单文件绿色版。双击即用，自己解到 `%TEMP%` 再运行 |
| `win-unpacked/` | 未打包的原始目录，排查问题用（配合 `--inspect` 等） |

都是 x64。**未做代码签名**：没有证书，首次运行 Windows 会拦一次
（SmartScreen「Windows 已保护你的电脑」→ 更多信息 → 仍要运行）。要让警告消失只能买一张
代码签名证书并在 `build.win` 里配 `certificateFile`/`certificatePassword`，与代码无关。

### 11.1 为什么不是「两条命令串起来」

`dist.mjs` 里三件事都是必要的，缺一个都会产出**看起来正常但不对**的包：

1. **现画图标**（`scripts/make-icon.cjs`）。图标不许另画一遍：那个红方块 + 白色音符就是
   `Sidebar.tsx` 里那条 path，脚本把它交给 **Chromium 自己的 Path2D** 去填充、渐变交给它的
   canvas 渐变，于是图标必然是界面品牌块的放大版。忘了这步会打着旧图标发版。
2. **先 build 再 package，中间失败立刻停**。否则会拿上一次的 `out/` 打出「文件是新的、
   代码是旧的」的包——这种包极难查。
3. **把本机解包好的 Electron 交给 electron-builder**（`--config.electronDist`）。
   默认它会去 GitHub 下一份 Electron 的 zip；这台机器上第一次能下、第二次就
   `ETIMEDOUT 20.205.243.166:443` 了。本机 `node_modules` 里那份解包的 Electron 版本
   必然一致，于是打包完全离线。

### 11.2 包里没有 node_modules（是刻意的）

`build.files` 显式排除了 `node_modules`，`app.asar` 因此只有 375KB / 11 个条目
（`out/main`、`out/preload`、`out/renderer`、`package.json`）。依据是产物里的 import 清单：
main 与 preload 只 import `electron` 与 node 内置模块，渲染进程的 react/react-dom/zustand
已经被 vite 打进 bundle。不排的话 electron-builder 会把 `dependencies` 那三个（含它们的
传递依赖）一起塞进 asar，多 5.2MB 死重量——运行时一次都用不到。

### 11.3 两个环境坑（都已修掉，别退回去）

- **pnpm 11 会把「某个包没跑构建脚本」当成安装失败**。electron-builder 带进
  `electron-winstaller`（只有 squirrel 目标用得上，我们用 nsis/portable），它的构建脚本被
  pnpm 拦下 → `pnpm install` 退出码 1 → `pnpm dist` 还没启动就死在依赖检查里。
  修法：`.npmrc` 里 `strict-dep-builds=false` + package.json 声明
  `pnpm.ignoredBuiltDependencies`。两处都要，前者让脚本能跑起来，后者说明「这是我们不需要的」。
- **不要用 `shell: true` + 参数调用 `node_modules/.bin/*.cmd`**。Node 22+ 会为此发
  DeprecationWarning（参数只做拼接不做转义）。`dist.mjs` 改成直接 `require.resolve` 出包自己的
  JS 入口，用当前这个 node 跑，路径里的空格也不用操心。

### 11.4 已验证

- 三个形态都起得来：`win-unpacked/fnMusic.exe`、portable、装完之后的 `fnMusic.exe`
  ——都直接进主界面（沿用同一份 `%APPDATA%\fnMusic` 凭据，无需重新登录）
- 图标确实嵌进 exe：`ExtractAssociatedIcon` 取回来的是那个红方块音符，标题栏也是它
- 安装包走了一遍完整的静默安装 + 静默卸载：装出的 exe 版本信息正确
  （`ProductName=fnMusic`、`FileVersion=0.1.0`），桌面与开始菜单快捷方式都建了，
  卸载后安装目录、两个快捷方式、残留文件全部归零
- 打包后的 exe 仍保留后台播放行为（关窗进托盘、最小化留任务栏），与开发态一致

## 12. 网易云音乐接入：产品目标与当前差距（2026-10-18）

本节记录用户确认的产品范围和已观察到的界面差距；它描述目标，不代表当前接口、安装包或 NAS 服务已经具备这些能力，也不批准具体接入架构。

### 12.1 用户确认的产品范围

- 用户希望在飞牛音乐中使用自己的网易云音乐账号直接播放。
- 曲库保存由用户明确触发：手动保存单曲，或手动导入用户选定的整张歌单；文件保存到 NAS 音乐库，作为普通音频文件供飞牛音乐正常扫描和管理。
- 格式规则：仅将 `.ncm` 输入转换为 `.flac`；其他音频格式保留原格式，不做额外转码。将有损音源封装为 FLAC 不会提升音质。
- 播放与文件保存是两项独立能力：能够播放在线曲目，不等于存在可保存的普通音频文件。

### 12.2 已安装界面的只读核对

核对环境：fnOS 1.2.0800、飞牛音乐 About 面板显示 `1.0.10 (0.8.43)`。在在线每日推荐歌单中看到 20 首曲目。单曲菜单包含播放、队列、收藏、加入歌单、查看专辑/歌手、从歌单移除和曲目信息；未看到下载或保存到曲库入口。歌单菜单包含多选、清理无效歌曲、编辑和删除；未看到手动导入网易云歌单或将整张歌单保存到曲库的入口。曲库管理页显示已配置的音乐库和扫描控件；本次没有启动扫描。

本次只检查界面，没有播放、下载、导入、安装或修改 NAS 配置。因此，已验证的是当前可见 UI 缺少单曲保存和整歌单导入入口；这不能证明后端接口或扩展服务不具备相关能力，也没有验证扩展的实际运行行为。

### 12.3 与当前 API 契约的关系及待验证项

当前 `docs/api-contract.md` 记录的是飞牛音乐 API 的在线歌单透传，桌面端不独立登录网易云。该契约描述现有客户端边界；本节新增的是待实现的产品目标，两者不应混写成已交付能力。

进入实现前仍需验证：受支持的网易云账号授权方式和可用音频文件交付路径；`.ncm` 的合法转换路径、解码与 FLAC 输出；非 `.ncm` 文件格式保留；以及 NAS 音乐库写入和索引更新方式。对于账号权限不允许导出的曲目，应明确显示不可保存，不能把可播放流或受保护缓存当作普通文件来源。

现场配置与源码核对（2026-10-18）：用户提供的 NAS 终端输出显示 `/vol1/@appcenter/fnmusic-ext/repo/.env` 中 `FNMUSIC_TEE_SAVE_ENABLED='true'`，并显示安装目录内 `proxy/app.py` 将该值读入 `tee_save_enabled`、`webui-service/app.py` 将它标记为 `reload: hot`。对照公开 v2.8.2 源码，该开关默认 `true`，功能是边听边存；它也在 `.env` 热重载白名单中。热重载监听默认开启、约每 2 秒检查一次，但代理只有在后台任务启用且 `FNMUSIC_ENV_WATCH` 开启时才启动监听。[proxy 配置与热重载代码](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/proxy/app.py#L113-L117) [重载白名单与监听循环](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/proxy/app.py#L457-L475) [WebUI 热更新元数据](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/webui-service/app.py#L70-L90) [v2.8.2 功能与监听默认值](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/README.md#L18-L25) [热重载默认值与配置说明](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/README.md#L139-L149)。因此配置意图与手动保存单曲、手动导入歌单的产品范围冲突；将值改为 `false` 是建议的配置方向，且监听正常时无需重启代理。但本机后台任务/监听是否实际启用，以及运行进程是否已加载当前 `.env` 尚未通过日志或运行态核实。当前未修改 NAS 配置、未重启服务，也未用完整播放触发自动保存。

WebUI 保存语义核对（2026-10-18）：v2.8.2 前端把复选框状态收集到配置表单，只有点击“保存并生效”才会向 `/api/config` 发出 `PUT`；后端将更新写入 `.env`，配置页的 `GET /api/config` 读取该文件。`FNMUSIC_TEE_SAVE_ENABLED` 的 schema 标记为热更新；代理监听器默认每 2 秒检查 `.env` 并在应用变化后写入热重载日志，但能否生效仍取决于代理进程实际启动了监听器。因此，设置页显示未勾选只证明当前表单显示值，不单独证明 `.env` 或代理运行值已更新。[前端收集配置与显式保存按钮](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/webui-service/static/app.js#L2264-L2272) [前端 PUT 保存](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/webui-service/static/app.js#L2449-L2547) [后端配置读取与写入](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/webui-service/app.py#L3153-L3180) [后端 PUT 写入](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/webui-service/app.py#L3259-L3443) [代理热重载与日志](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/proxy/app.py#L3002-L3061) [监听循环与生效日志](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/proxy/app.py#L3383-L3438)。

### 12.4 本轮只读运行态与上游下载能力核验

- 2026-10-18 通过已登录的 fnOS 页面只读查看：扩展管理台显示 `fnmusic-ext v2.8.2`、当前音源为网易云音乐盒子，`musicbox` 与 WebUI 显示 `RUNNING`；音乐源页显示网易账号已登录，网易账号歌单开关已启用。这里只记录状态，不保存账号昵称。进程显示运行与账号已登录不能证明某首曲目的音频源可播放。
- 当前“边听边存”设置页显示：边听边存未勾选，自动下载封面已勾选，自动下载歌词和收藏自动绑定未勾选。此次没有点击“保存并生效”；这是管理页当前显示值，不单独证明 `.env`、进程环境或热重载后的有效值。
- 音乐页每日推荐显示 20 首；可见列表的格式列显示 FLAC，但大小为 `--`。该显示不能证明曲目是 NAS 本地文件。此前只读查看的单曲“更多操作”和歌单级菜单没有出现下载/保存或整歌单导入入口。
- 本轮尝试在独立浏览器测试标签点播一首在线曲目时，浏览器控制等待超时；未能确认点击结果、实际播放或持续出声。上一轮页面控制台曾出现在线流 `source-not-found`，但根因未确定；本轮没有通过应用日志或服务日志复核。未触发下载/保存、未改 NAS 配置，也未改变曲库文件。
- 公开 v2.8.2 `proxy/app.py` 已有飞牛音乐单曲下载兼容路由 `/music/api/v1/download/track/transcode/{prepare,status,file}`。源码中的在线下载任务会在没有本地缓存时走整轨取源，并以 `_tee_finalize(..., True)` 完成落盘；曲库目录由 `tee_save_dir()` 解析。因此，若飞牛音乐客户端确实调用该下载路由，源码路径会将下载曲目保存到扩展配置的曲库目录；这与“播放时边听边存”开关是不同路径。[v2.8.2 单曲下载路由](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/proxy/app.py#L5788-L5857) [整轨落盘流程](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/proxy/app.py#L4652-L4710) [曲库目录解析](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/proxy/app.py#L1706-L1720)。这证明的是扩展源码具备后端兼容路径，不证明当前 1.0.10 页面有可触发的用户入口，也不证明这台 NAS 上触发后已成功索引。
- 该路由的 `prepare` 会立即在进程内登记任务并启动下载协程，因此调用它本身就可能写入曲库，不能用作只读探测；`delete` 只移除任务记录，没有取消后台协程或删除已保存文件，不能作为可靠的取消或回滚保证。[prepare 启动任务](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/proxy/app.py#L5813-L5817) [delete 仅移除任务记录](https://github.com/javycoder/fnos_music_ext/blob/v2.8.2/proxy/app.py#L5857-L5871)。如果扩展侧要支持整歌单导入，需另行具备可恢复、幂等且可取消的批量任务状态；不能把当前单曲协议直接当作持久任务队列。
- 上游正式最新版为 v2.9.0（GitHub Release 标注 2026-10-15 发布），而本机管理页显示 v2.8.2。2.9.0 主要增加网易账号歌单常驻、公共推荐歌单和曲库命名模板等能力，没有宣称新增手动单曲保存入口、手动整歌单导入或 NCM 转换。[v2.9.0 发布说明](https://github.com/javycoder/fnos_music_ext/releases/tag/v2.9.0) [v2.9.0 更新日志](https://github.com/javycoder/fnos_music_ext/blob/v2.9.0/CHANGELOG.md#L6-L25)
- 对 v2.9.0 源码的只读复核确认：`proxy/app.py` 仍有飞牛音乐客户端的 `/download/track/transcode/prepare` 兼容路由；在线曲目请求会登记任务并立即启动 `_dl_produce`。这证明后端兼容路径仍存在，但不是 UI 新增了用户可见的保存按钮；调用仍属于可能写入曲库的操作。[v2.9.0 下载任务入口](https://github.com/javycoder/fnos_music_ext/blob/v2.9.0/proxy/app.py#L6260-L6293)。本次审阅的 v2.9.0 `webui-service/app.py` 和 `static/app.js` 未发现手动下载/导入入口；这仅限于已检查的管理台服务和前端文件。[管理台服务源码](https://github.com/javycoder/fnos_music_ext/blob/v2.9.0/webui-service/app.py) [管理台前端源码](https://github.com/javycoder/fnos_music_ext/blob/v2.9.0/webui-service/static/app.js)
- 对公开 v2.9.0 `proxy/app.py` 与更新日志的检索均未发现 NCM 解码或 `.ncm → .flac` 转换；更新日志及管理台代码也未发现手动整歌单批量保存。因此升级到 2.9.0 本身不会闭合当前需求缺口；这不是对整个上游仓库的绝对不存在证明。[v2.9.0 代理源码](https://github.com/javycoder/fnos_music_ext/blob/v2.9.0/proxy/app.py) [v2.9.0 更新日志](https://github.com/javycoder/fnos_music_ext/blob/v2.9.0/CHANGELOG.md#L6-L25)
- 后续只读工作：独立核实边听边存当前有效运行值，并将 `source-not-found` 播放故障作为单独问题定位。即使已有边听边存文件出现在曲库，也不代表手动保存入口、整歌单导入或 `.ncm → .flac` 已通过；继续禁止将 `prepare` 当探针或为本需求升级扩展。
- 后续只读验收（2026-10-18）：通过当前 Edge 会话打开官方音乐库 `/music/library`，页面显示共 1079 首歌。按添加日期倒序后，前三项依次为 `THERE IS A REASON`（4:52、36.1 MB、FLAC）、`失眠飞行`（3:27、20.8 MB、FLAC）和 `ごめんね`（2:56、19.7 MB、FLAC）。它们与用户此前粘贴的日志中三条 `tee finalize done` / `tee_saved` 记录对应；日志记录的目标目录为 `/vol1/1000/music`，三条输出均为 `ext=flac`、`tee=True`。因此，**官方曲库索引核对对这三首为 PASS**；这证明的是边听边存结果已出现在官方音乐库，不证明存在或验证了手动保存入口，也未独立读取/解码文件字节。`失眠飞行` 的日志艺人字段为“薛明媛”，官方音乐库显示“薛黛霏”，该元数据差异待核对。
- 后续用户粘贴的 NAS 终端输出（晚于上文最初读到 `true` 的输出）用 `grep` 读回 `.env` 中 `FNMUSIC_TEE_SAVE_ENABLED='false'`，并从过滤后的代理日志看到 `.env 热重载生效` 事件，时间为 `2026-10-18 01:21:47`。这支持配置文件当时已关闭且代理记录过热重载；日志没有明确回报 `tee_save_enabled=false` 的进程值，且本轮未从 NAS 实时读取，因此当前运行值仍未直接核实。三条落盘日志时间为 00:38:32、00:38:46、00:38:51，早于该热重载记录，不能据此归因于手动保存。只读 `trim-cli system host-name` 本轮返回主机 `kotomi`、fnOS `1.2.0800`；`trim-cli file ls /vol1/1000/music` 返回 errno 135168，未重试，因此文件字节、解码和哈希仍未独立核验。本轮未播放、下载、调用写入路由、扫描或修改 NAS 设置。

### 12.5 下一里程碑：原生能力验收合同 `FNM-NATIVE-CAPABILITY-20261018-01`

**目标：** 在 fnOS 1.2.0800、飞牛音乐 1.0.10、当前扩展 v2.8.2 上，分别核验在线播放、原生显式单曲保存、保存目录、实际文件格式与官方曲库索引；据此决定后续应复用原生入口，还是在扩展管理台实现保存入口。此合同是验收计划，不是实现已完成的声明。

**范围和保护边界：**

- 先建立运行版本、目标曲库目录、已有下载任务和曲库文件基线；记录时脱敏，不复制完整 `.env`、Cookie、账号标识或整段日志。
- 播放验收单独进行：观察播放至少 30 秒，确认进度推进；做一次 seek 后继续播放，再暂停并确认停止。只看到播放图标或进度条时，结论限于界面状态，不声称听感通过。
- 检查飞牛音乐当前版本可见的单曲操作和官方保存入口。没有可见入口时停止设备写入，不猜测 URL，也不调用下载 `prepare` 做探测。
- `prepare` 是写入型动作：请求会立即启动后台下载，可能在客户端超时前后写入曲库。触发前必须确定一首明确样本、预期质量/原格式、曲库目的地，并记录文件基线；超时后先核查任务和文件，不能直接重试。
- 当前 `delete` 只移除任务记录，不能证明后台下载已取消，也不能撤销已落盘文件。任何验收或后续批量任务都不得把它作为回滚保证。
- 仅在以上写入条件成立、且存在可见的手动保存入口时，执行一首样本的单曲保存验收。保存文件、曲库索引分别判定；先确认文件完整可解码，再确认官方曲库能定位该文件。
- 单曲验收应选非 NCM 样本，核对保存后真实格式仍与输入一致；不能用列表格式标签或任务“成功”代替文件证据。`.ncm → .flac` 是独立门槛，需另有可合法处理的 NCM 样本及验证过的转换路径。

**结果标准和后续分支：** 每项记录 `PASS / FAIL / BLOCKED / NOT RUN`，标明证据来自公开源码、界面、运行态还是实际文件。用户已确认单曲保存与整歌单导入均从 fnMusic 扩展管理页发起，播放继续使用飞牛音乐原生 UI；是否存在原生保存入口不再改变该交互选择。后端现有单曲下载能力仅可在目标实现源码及版本核实后评估复用。整歌单导入必须另有可持久恢复、幂等、逐曲报告和真实取消语义的任务层；不得直接把进程内单曲任务表当作批量队列。只有单曲保存验收完成后，才进入整歌单验收；NCM 转换继续独立验收。

**当前状态：** 手动单曲保存仍为 `BLOCKED`：当前可见的单曲菜单和歌单菜单没有手动保存入口，因此没有尝试设备级手动写入。独立的官方曲库索引核对对上述三首边听边存结果为 `PASS`；手动保存链路、文件字节完整性/解码、`.ncm → .flac` 转换和整歌单导入仍未通过验收。用户提供的 `online:playlist:daily:20261018:64972aed1d83` 仍是整歌单候选对象。用户截图中播放器显示播放态，但实际持续出声未独立验证。当前有效边听边存开关尚未从设备实时读取。没有发起下载请求、NAS 文件写入、设置更改、服务重启或曲库扫描。

### 12.6 上游预发布动态（2026-10-18，只读）

- GitHub Releases 的最新正式版仍为 `v2.9.0`；仓库已有 `v2.10.0a` 预发布标签，完整提交为 `79ac805ce1ef52d62509c537116942f80eca8560`。预发布说明明确标注未经完整人工验证，不能把它当作用户当前安装版或稳定升级建议。[最新正式版](https://github.com/javycoder/fnos_music_ext/releases/latest) [v2.10.0a 修复提交](https://github.com/javycoder/fnos_music_ext/commit/79ac805ce1ef52d62509c537116942f80eca8560)
- `v2.10.0a` 修复上游 Issue #67：读取收藏或歌单列表时不再因 pending 绑定而补下载；只重试已存在文件的绑定，显式收藏、加入歌单和播放仍按原开关处理。该修复属于预发布，不证明用户设备上的 `v2.8.2` 已包含它，也不证明本机曾发生该问题。[Issue #67 及维护者提交](https://github.com/javycoder/fnos_music_ext/issues/67) [预发布更新日志](https://github.com/javycoder/fnos_music_ext/blob/v2.10.0a/CHANGELOG.md)
- 上游 Issue #53 的维护者说明暂不改官方网页或 App，并提到官方页面没有可用的下一页接口；Issue 虽被关闭，但讨论没有交付手动保存按钮或整歌单导入。对本项目而言，整歌单选择/任务状态更适合作为扩展管理台的候选功能来评估，而不是依赖修改官方 UI。[Issue #53 讨论](https://github.com/javycoder/fnos_music_ext/issues/53)
- `v2.10.0a` 的 `proxy/app.py` 仍保留飞牛音乐下载兼容路由：对在线曲目，`prepare` 登记任务后立即 `asyncio.create_task(_dl_produce)`；若本地没有文件，后台任务会进入 `_full_fetch_download`。因此该路由仍可能触发 NAS 文件写入，不能当只读探测接口，也不等于新增了用户可见的手动保存入口。[v2.10.0a 下载任务路由与生产器](https://github.com/javycoder/fnos_music_ext/blob/v2.10.0a/proxy/app.py#L6587-L6683)
- 对 `v2.10.0a` 更新日志及 `proxy/app.py` 的定向检索未发现手动整歌单文件导入或 `.ncm → .flac` 转换实现；单曲保存入口也未见于这次预发布说明。此结论限于已检查的文件，不代表对所有源码路径的绝对不存在证明。此次只读取公开源码和发行信息，没有访问 NAS 页面、发起下载、改设置或运行服务。

### 12.7 已确认的保存入口与下一阶段边界（2026-10-18）

- **用户确认的交互边界：** 手动保存单曲与手动导入整张歌单都从 fnMusic 扩展管理页操作；播放仍留在飞牛音乐原生 UI。该选择取代 12.5 中“扩展管理页是否作为备用入口”的待定分支。它确认的是产品入口，不证明现有管理页已具备这些功能。
- **手动语义：** 保存只由用户在管理页显式发起。播放、完整听完、收藏或加入歌单不应隐式创建保存任务；现有边听边存设置和手动保存任务应分别呈现、分别验收。
- **单曲与歌单任务：** 单曲入口与整歌单导入均应返回可查询任务状态。歌单须先冻结完整曲目 ID 与顺序，再逐曲处理和报告；失败项不阻断其他曲目。持久化、重复提交幂等、重启恢复和取消后不再发布未完成项目是实现验收项，不能用现有进程内任务表或 `prepare` 路由代替证明。
- **文件格式：** 仅当输入确为 `.ncm` 且存在受支持、获授权的转换路径时才转为经验证的 FLAC；其他音频格式保持原格式，不作默认转码。若 NCM 路径不可用，应明确报告不支持，不从受保护离线缓存提取，也不将重命名冒充转换成功。
- **曲库发布：** 完整文件先在非扫描暂存区校验，成功后再发布到目标曲库；默认不得覆盖冲突文件。文件已写入、等待官方索引和索引成功需分开显示，不得在未观察到官方曲库结果时报告已入库。
- **版本与实机边界：** 本轮通过既有 `kotomi2` trim-cli profile 的只读 `system host-name` 命令核实 NAS 主机 `kotomi`、fnOS 1.2.0800。`app list` 仍返回 HTTP 400（向 HTTPS 端口发送了明文 HTTP），因此飞牛音乐 1.0.10 与 fnmusic-ext 2.8.2 在本轮仍为用户报告值，未从安装状态或扩展源码独立核实。公开 v2.10.0a 是预发布，不可当作安装版本。后续实施前先只读确定 fnmusic-ext 实际实现仓库、目标版本和 commit；现有下载 `prepare` 被源码审阅标记为可能启动写入的路径，严禁将其作为探针。
- **下一步顺序：** (1) 只读核对实际扩展仓库和目标 commit；(2) 把管理页入口、任务 API/持久化、格式分支、取消/重试和索引状态写成接口契约；(3) 明确获授权的单曲样本与目标曲库目录后，才规划单曲落盘验收；(4) 单曲通过后再设计多页歌单验收。当前虽已有用户提供的歌单候选 URL，但尚无明确样曲和目标曲库目录，因此不做 NAS 文件写入验收。
- **Task Contract：** `FNM-EXT-IMPORT-SPEC-20261018-01`。本合同记录本轮规划边界和验收标准，不代表扩展实现、部署或 NAS 文件写入已发生或通过。

### 12.8 固定上游 v2.8.2 管理台与下载链路核对（2026-10-18）

- **源码身份与边界：** 公开 `v2.8.2` 标签解析到 commit `8b4480567fbff60dcfae881e91130dddf3852ef2`。这是对固定公开源码的审阅；用户界面曾显示版本 `2.8.2`，但未比对 NAS 安装包文件或 commit，不能据此认定设备源码与该提交完全一致。
- **可复用候选：** 管理台已有网易扫码登录、登录状态查询和管理员会话保护；可作为后续显式导入入口的账号/鉴权基础。代理已有飞牛客户端单曲下载兼容流程 `prepare/status/file`，并可取得曲目元数据、将正常音频保存到已配置曲库目录及尝试通知扫描。这是原生客户端触发的后端能力候选，不等于管理台已有手动保存按钮；直接复用前要把取源和最终发布分开，避免下载完成前文件已进入曲库。
- **管理台缺口（仅限已审阅文件）：** 固定提交的 `webui-service/static/index.html`、`static/app.js`、`webui-service/app.py` 展示概览、音乐源、播放与推荐、搜索、边听边存、目录及高级设置；包含网易登录/状态与配置接口，但未发现单曲保存或整歌单导入的管理页操作及对应导入任务 API。网易账号歌单开关不等于歌单选择/导入能力；此结论限于上述管理台文件。
- **下载接口不能充当导入任务契约：** `prepare` 会建立进程内 `_DL_TASKS` 项并立即启动后台下载；任务记录有 TTL，不具备跨进程重启恢复。无本地文件时的整轨流程会调用曲库落盘逻辑。`delete` 只移除任务表记录，不会终止后台下载，也不删除已发布文件。因此它是有写入副作用的兼容路由，不能用于健康探测，也不能提供可靠取消、重试或持久状态。当前标准音质路径会输出 MP3；原始档才跟随源格式，审阅的代理文件中未发现 `.ncm → .flac` 解码/转换实现。
- **建议的新接口边界（规划，尚未实现）：** 在管理员保护的管理台增加“手动导入”页，复用账号状态与已选曲目来源，显示曲目信息、歌单曲目数/顺序、目标目录和格式后由用户明确确认。新增独立单曲/歌单建任务、查询批次与逐曲状态、取消及重试失败项的 API；歌单任务创建前冻结完整有序曲目清单。导入 worker 需有持久任务记录和真实取消语义；取源写入任务专属暂存区，校验完整性/格式后再无覆盖发布到曲库，并将“文件已保存”和“官方曲库已索引”分开报告。现有下载/元数据组件仅可在确认不会绕过暂存、格式和授权门槛后作为内部适配器复用；不得把 `prepare/delete` 直接包装成新的管理台产品 API。
- **格式与安装门槛：** `.ncm` 只有在取得受支持且获授权的转换路径后才能转成通过 FLAC 解码验证的 `.flac`；其他格式保持源格式。不能从受保护离线缓存提取，也不能以改扩展名代替转换。实施和设备写入验收仍须先确认目标源码/安装版本、单曲样本、目标曲库目录和可用索引路径；本轮没有调用下载接口、改 NAS、写音乐文件或运行测试。
- **固定源码链接：** [管理台服务](https://github.com/javycoder/fnos_music_ext/blob/8b4480567fbff60dcfae881e91130dddf3852ef2/webui-service/app.py)、[管理台前端](https://github.com/javycoder/fnos_music_ext/blob/8b4480567fbff60dcfae881e91130dddf3852ef2/webui-service/static/index.html)、[前端逻辑](https://github.com/javycoder/fnos_music_ext/blob/8b4480567fbff60dcfae881e91130dddf3852ef2/webui-service/static/app.js)、[单曲下载与任务路由](https://github.com/javycoder/fnos_music_ext/blob/8b4480567fbff60dcfae881e91130dddf3852ef2/proxy/app.py#L5646-L5871)、[曲库落盘实现](https://github.com/javycoder/fnos_music_ext/blob/8b4480567fbff60dcfae881e91130dddf3852ef2/proxy/app.py#L3960-L3997)。

### 12.9 管理台显式导入 API 契约（候选，2026-10-18）

> **状态：候选接口合同，尚未实施或批准为上游既成架构。** 本节服务于后续扩展端实现；接口、字段、状态和资源上限均为提议。固定参考源码是公开 fnmusic-ext v2.8.2 commit 8b4480567fbff60dcfae881e91130dddf3852ef2，不代表 NAS 安装包与其一致。实际扩展仓库、目标 commit、部署边界及音源文件交付能力核实前，不开始扩展代码实现。

#### 目标与边界

Task Contract：FNM-EXT-MGMT-IMPORT-API-20261018-01。

- 用户在 fnmusic-ext 管理页显式保存单曲或导入选定的整张歌单；播放继续使用飞牛音乐原生 UI。
- 保存任务与播放、收藏、加入歌单及边听边存完全分离。不得由播放行为隐式创建保存任务。
- 仅真实 NCM 输入可进入获授权的 NCM 转 FLAC 适配器；其他格式保持源格式。无获授权且受支持的文件交付或转换路径时，明确拒绝对应条目，不改扩展名、不转为 MP3、不提取受保护离线缓存。
- 本阶段只定义接口与验收边界；不实现业务代码，不访问 NAS 写入端点，不运行下载、扫描、设置变更或服务重启。
- 实施文档范围仅为本产品规格新增本节；保留 §§12.1–12.8 及当前工作树所有其他改动。实施前另需核对 fnmusic-ext 的真实源码工作区和 commit，不能将桌面端 E:\fnmusic 的 HEAD 当成扩展端实现基线。

#### API 总体约定（提议）

统一前缀：/api/import/v1，在扩展管理台现有同源入口下访问。所有 GET 必须只读，不启动音频获取、建目录、写曲库或触发扫描。所有有副作用的 POST 都须有显式确认；创建、取消、重试请求须携带 Idempotency-Key 和同源会话绑定的 CSRF token。

| 方法和路径 | 提议用途 |
|---|---|
| GET /capabilities | 查询当前账号绑定状态、允许的目标曲库引用、支持的格式/转换能力、导入限制；不创建目录或任务 |
| GET /netease/playlists?cursor=…&limit=… | 分页浏览当前登录账号的可选歌单；只读元数据 |
| POST /snapshots | 为一首曲目或一个完整歌单建立不可变的有序曲目快照；不获取音频 |
| GET /snapshots/{snapshot_id} | 查询快照构建状态、完整性、数量和摘要 |
| GET /snapshots/{snapshot_id}/items?cursor=…&limit=… | 按快照顺序读取曲目和重复项位置 |
| POST /preflights | 对快照、服务端配置目标及格式策略执行无文件副作用预检 |
| POST /jobs | 用户确认后持久创建单曲或歌单导入任务 |
| GET /jobs?cursor=…&limit=… | 查询当前管理员可见的批次任务 |
| GET /jobs/{job_id} | 查询批次状态、汇总计数、目标引用、取消屏障及索引状态 |
| GET /jobs/{job_id}/items?cursor=…&limit=… | 查询逐项结果、尝试次数和可恢复错误 |
| POST /jobs/{job_id}/cancel | 持久请求取消，阻止尚未越过发布边界的后续曲目 |
| POST /jobs/{job_id}/retries | 以关联的新任务重试用户指定的失败项 |
| POST /jobs/{job_id}/index-retries | 仅重试已保存文件的索引通知；不得重新获取或发布音频 |

成功和错误信封统一为 { "ok": true, "data": {}, "request_id": "…" } 与 { "ok": false, "error": { "code": "…", "message": "…", "retryable": false }, "request_id": "…" }。建议状态码：查询 200，新建资源 201，异步处理中 202，无效输入 400/413/422，身份错误 401/403，资源不可见 404，幂等或状态冲突 409，过期快照 410，限流 429，持久存储或依赖不可用 503。不得在失败时降级调用飞牛音乐原生下载路由。

#### 快照、预检与任务创建（提议）

曲目或歌单快照请求只接收经服务端校验的网易曲目 ID、歌单引用或服务端签发的不透明引用；不接受客户端提供的任意下载 URL、文件系统路径或任意曲目数组。单曲请求形状：

~~~json
{
  "kind": "track",
  "source": { "provider": "netease", "track_id": "123456" }
}
~~~

歌单请求形状：

~~~json
{
  "kind": "playlist",
  "source": { "provider": "netease", "playlist_ref": "opaque_server_issued_ref" }
}
~~~

歌单快照只有在全部页成功读取并冻结来源曲目 ID、原始顺序、重复位置、账号绑定及源版本后才可标记 ready。保留不可用曲目的位置并报告其状态；不得静默截断、去重或重排。遇到页超时、游标循环/重复、数量矛盾、源版本变化或达成上限时，快照不得变为完整，且不得启动音频任务。若来源没有可证明完整性的一致分页方式，应返回 SNAPSHOT_CONSISTENCY_UNSUPPORTED，不能把官方页面第一页称为整张歌单。

预检请求绑定快照摘要、服务端配置目标 target_id、目标配置版本和格式策略：

~~~json
{
  "snapshot_id": "snap_…",
  "snapshot_digest": "sha256:…",
  "target_id": "configured-library",
  "target_revision": "targetrev_…",
  "policy_version": "preserve-v1"
}
~~~

预检只读取已配置目标、目录/挂载身份、空间信息和已核实的静态能力；不得调用会创建目录或自动回退目录的旧解析函数，不创建探测文件、不获取音频、不通知扫描。目标路径不可由浏览器任意指定。目标缺失、挂载变化、暂存位置可能被扫描、无原子无覆盖发布能力或剩余空间不足时阻断；不自动改用其他目录。预检令牌建议 5 分钟失效，并绑定账号、快照摘要、目标版本和策略。

任务创建请求须引用未变更的快照和有效预检，且由用户确认：

~~~json
{
  "snapshot_id": "snap_…",
  "snapshot_digest": "sha256:…",
  "preflight_id": "pf_…",
  "target_id": "configured-library",
  "target_revision": "targetrev_…",
  "policy_version": "preserve-v1",
  "index_mode": "manual",
  "confirmed": true
}
~~~

建议语义 preserve-v1：非 NCM 不转码并保留源格式；坏无损不能降级 MP3；仅通过独立授权门槛的 NCM 适配器可输出 FLAC；不得覆盖已有文件；不隐式下载歌词/封面，不创建飞牛原生播放歌单。index_mode 默认为 manual；只有核实了受支持的索引通知和结果查询方式，才可提供用户主动选择的通知模式。

#### 幂等与持久状态（提议）

- Idempotency-Key 按授权主体和操作路径隔离，并与规范化请求摘要绑定。同键同请求返回原快照/任务；同键不同请求返回 409 IDEMPOTENCY_CONFLICT。响应丢失、并发重放和服务重启均不能创建第二个批次。
- 在开始 worker 前，须在一个持久事务中写入批次、完整曲目项、目标/策略绑定及幂等记录。推荐先评估扩展已有持久数据目录内的 SQLite；实际写入进程、目录挂载和升级兼容性核实前，不锁定数据库位置或方案。
- 批次状态建议为 queued、running、paused、cancelling、cancelled、succeeded、partial、failed。逐项状态建议为 queued、resolving、fetching、converting（仅 NCM）、validating、publishing、saved、reused、failed、cancelled、needs_reconciliation。索引状态独立记录为 not_requested、pending、requested、indexed、failed、timed_out 或 unsupported。
- 每项任务至少持久记录快照位置、来源 ID、尝试次数、授权账号绑定、目标身份、策略版本、输入/输出实际格式、大小与摘要、错误类别、暂存文件所有权、发布意图、最终资产引用及索引证据。不得持久化 cookie、令牌、签名下载 URL、音频内容或未经脱敏的上游响应。
- 重启恢复须先取得单一 worker 所有权，再验证目标挂载、暂存文件摘要、取消标志和已记录的发布意图。网络临时文件默认丢弃后重取；不确定发布结果必须进入 needs_reconciliation 并暂停，不可猜成成功或再次发布。只能核对任务拥有的精确路径和摘要，不得删除来源不明的目标文件。

#### 取消、重试与文件发布（提议）

文件尚未原子发布到曲库前均可取消。目标音频首次原子可见的瞬间是不可逆边界：已发布文件保留，取消不删除文件，也不撤回已经提交给官方系统的扫描。发布和取消须经过同一持久屏障；只有确认取消标志已提交、发布临界区已结束且后续发布闸门关闭，才返回 cancel_accepted: true。取消后仍显示已保存/待索引项数；未发布项停止处理并清理其自有暂存文件。

重试仅针对用户选择的失败项，创建引用父任务的新批次，父任务历史不改写。成功项不重新获取；沿用原冻结快照，不静默读取更新后的歌单。索引重试只重试索引步骤。账号失效、权限不足、NCM 能力缺失、格式校验失败及文件冲突不自动重试；暂时性网络错误才可按有限次数退避。

下载、必要的 NCM 转换、格式识别、完整解码校验和必要标签处理必须全部在曲库扫描范围外的任务暂存区完成。最终候选文件和目标曲库须位于同一文件系统，使用已验证的原子“仅当不存在时发布”能力；不能以“先检查再替换”作为不覆盖保证，不能直接复制未完成文件到曲库。目标变更、符号链接替换或挂载身份变化时停止发布。文件名须清除路径分隔符、路径穿越片段、控制字符和超长部分，并加入稳定来源 ID 以减少碰撞。

建议重复处理：同一歌单快照内重复来源 ID 保留所有位置但只取源一次，其余位置关联首项结果；经资产记录和摘要确认相同的文件可标为 reused；同名但内容不同或来源不明时标为 FILE_CONFLICT，不覆盖、不全库扫描寻找重复。该策略是候选，仍需在扩展实现前复核目录和文件名惯例。

#### 格式与账号隔离门槛（提议）

- 音频格式须由文件内容识别和实际解码验证；扩展名、MIME 和 UI 的 FLAC 标签不构成证据。HTML 错误页、截断文件、未知容器或解码失败均不得发布。
- 非 NCM 文件保持源容器/编码；若产品要求字节级保留，应验证源与落盘文件摘要一致，不在发布后补写标签或转换。
- NCM 能力默认为关闭。只有已确认获授权的文件交付来源、受支持且获授权的转换器、NAS 目标架构可运行性、资源限制以及真实 FLAC 解码验证后才可开启。输出需由格式识别器确认是 FLAC 并完整解码；不得凭改名成功，不得从受保护离线缓存提取。能力不可用时逐项报告 NCM_UNSUPPORTED，不影响其他格式处理。
- 快照、任务和 worker 必须绑定创建时的账号身份版本。账号切换后，旧任务不得借用新账号的凭据继续取源；对认证失效任务暂停并要求重新授权。对外只展示不透明账号绑定标识，不存账号口令或 cookie。

#### 管理页状态、索引和错误语义（提议）

管理页应有显式单曲保存、歌单选择/完整预览/最终确认，以及批次和逐曲状态列表。创建任务前展示歌单名称、预计曲目数、来源账号、目标曲库及格式策略；预览结果和任务使用同一快照摘要。播放仍在飞牛音乐，不因管理页打开、预览、收藏或播放操作自动保存。

文件阶段与官方曲库索引阶段分开呈现：“文件已保存，等待扫描”只能证明文件发布；只有在官方曲库结果能可靠关联目标文件时才显示“已入库”。扫描通知成功不等于索引成功；未核实索引查询接口时显示“索引状态未知/待官方扫描”。错误使用稳定机器码，如 ACCOUNT_CHANGED、SOURCE_NOT_EXPORTABLE、SNAPSHOT_INCOMPLETE、TARGET_CHANGED、NO_SPACE、FORMAT_INVALID、NCM_UNSUPPORTED、FILE_CONFLICT、PUBLISH_UNCERTAIN，用户消息不得带 token、完整 URL 或敏感路径。

#### 安全资源边界与建议初值（提议）

所有接口要求经验证的 fnOS 管理员会话。复用网关注入管理员标志前，必须确认外部客户端无法伪造该标志且不存在直连绕过；否则阻断导入写接口。变更请求校验同源 Origin、会话绑定 CSRF token 和 JSON Content-Type；不开放跨源凭据 CORS，不允许 GET 改变状态。内部 worker 通道不得把浏览器头当作服务间鉴权。

仅允许服务端已配置音源与目标引用，不接受任意 URL、file://、客户端绝对路径或可重定向到 NAS 内网地址的取源 URL。路径操作需抵御穿越、符号链接替换和挂载变化；转换器用固定程序及参数数组调用，不经过 shell，并限制时间、内存、输出大小和并发。数据库故障、审计记录失败、磁盘空间不足均须 fail closed，不得无任务记录地发布文件。日志仅写必要的任务 ID、状态和脱敏错误。

资源限制需在目标 NAS 上评估后定值。候选初值：每页最多 200 项、单快照最多 10,000 个位置、全局音频 worker 1 个、单管理员最多 1 个快照构建、音频并行度 1、每文件上限 1 GiB、自动网络重试最多 2 次、未引用快照 24 小时后过期、终态任务及幂等记录至少保留 30 天。活动任务、待恢复暂存和已发布文件不得由历史清理器删除。

#### 实施验收标准与后续门槛

实现后必须逐项提供证据，不可用静态计划代替：

1. 新入口只在 fnmusic-ext 管理页；飞牛音乐原生播放保持不变，播放、收藏和听完歌曲均不触发保存。
2. 单曲快照准确；整歌单跨页保留完整顺序和重复位置。页失败、版本变化、游标循环、超限或无法证明完整性时不创建保存任务。
3. 预览与预检无音频读取、目录创建、设置修改或扫描副作用；配置路径不存在时不自动回退到其他路径。
4. 相同幂等键与请求只创建一个持久任务；同键不同请求返回冲突；任务、逐曲项和幂等记录在启动 worker 前已持久提交。
5. 在暂存、转换、验证、发布前后注入崩溃，重启后能按发布意图和摘要恢复，且不会重复发布、覆盖或删除来源不明文件。
6. 取消成功屏障关闭后，发布计数不再增加；已发布文件保留；未发布工作停止；重启后取消状态仍有效。
7. 普通格式文件通过真实格式/完整解码校验且符合保留规则；坏无损不能降为 MP3。NCM 门槛未满足时明确拒绝；启用后 FLAC 必须通过格式识别与完整解码。
8. 同名冲突、并发发布、目标挂载变化、符号链接替换、目标目录不可写和空间不足均不造成覆盖、越界写入或曲库半成品。
9. 失败项重试不重新处理成功项；索引重试不重取音频；父任务历史不变。
10. 文件保存与官方索引分别报告；仅有文件和官方曲库关联证据时分别判为对应 PASS。
11. 非管理员、CSRF 缺失、跨源请求、账号切换、伪造网关头、越权资源、任意 URL/路径及超限请求均被拒绝。
12. 实机验收另绑定用户确认的样曲、来源交付路径、目标目录和文件/索引证据；这些条件满足前一律 BLOCKED，不得运行 NAS 文件写入验收。

实施前仍须解决：fnmusic-ext 实际源码工作区/commit 与安装包身份；WebUI、代理和 worker 的实际进程/挂载/持久化边界；完整歌单分页与来源一致性能力；账号可用且获授权的普通音频文件交付路径；安全管理员网关/CSRF 条件；配置曲库与非扫描同设备暂存目录；官方曲库索引确认方式；以及 NCM 获授权转换器。回滚只停用新任务接收和 worker，保留任务数据库、资产登记、已发布文件及待恢复数据；不得自动删除曲库文件或回退为旧 prepare/delete 的取消语义。
