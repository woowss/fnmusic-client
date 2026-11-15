# 飞牛音乐 API 契约（实测验证版）

- 验证日期：2026-09-13
- 验证方式：对真实实例 `https://192.168.0.106:11026` 逐端点实测（`scripts/probe.mjs`）
- 权威性：端点路径与 HTTP 方法取自**官方前端自带路由表**（82 条映射），响应结构取自**实测样本**
- 实例版本：`serverName: kotomi`、`serverVersion: 1.0.1`、`mediasrvVersion: 0.8.41`

---

## 1. 接入前提

### 1.1 访问码网关（第一道门）

实例开启了「访问码」（安全码）。未通过时，`/music` 下**任意路径**都返回拦截页
（8893 字节，响应头 `X-Trim-Safe-Code-Challenge: 1`）。

```
GET {origin}/access_code_verify
  x-access-code:   base64(UTF-8(访问码))
  x-access-source: app          # 浏览器端用 web
→ 204 No Content                成功，并 Set-Cookie: os-access-code
→ 401 | 403 | 429               访问码错误
```

**注意**：

- 端点在**站点根路径**，不是 `/music` 前缀下
- 成功后**响应头仍带** `X-Trim-Safe-Code-Challenge: 1`，**不能拿它判断是否通过，要看状态码**
- 通过后凭 `os-access-code` cookie 放行；同时逐请求携带 `x-access-code` 头亦可

### 1.2 登录

```
POST {base}/user/password-login
  body: { "username": "...", "password": "<sha256(明文)的 hex>", "deviceId": "<32位hex>" }
```

实测响应：

```json
{
  "code": 0,
  "msg": "",
  "data": {
    "userToken": "<32 字符>",
    "user": {
      "guid": "64972aed1d8343d385e7f84439d6ebf1",
      "name": "kurumi",
      "role": "admin",
      "lastAccessedAt": null,
      "createdAt": 1787840306,
      "updatedAt": 1789233801
    }
  }
}
```

- **token 字段是 `data.userToken`（32 字符）**，在 JSON body 里，**不是 Set-Cookie**
- `deviceId` 客户端生成后持久化复用
- `createdAt` / `updatedAt` 为 **Unix 秒**

### 1.3 鉴权

```
Cookie: music-token=<userToken>
```

实测确认：四种候选方式中只有 `Cookie: music-token` 有效（`Bearer`、`X-API-Key`、
`Cookie: token` 均未被采纳）。

---

## 2. 通用约定

### 2.1 响应信封

```json
{ "code": 0, "msg": "", "data": { } }
```

- `code === 0` 为成功；非 0 时 `data` 通常为 `null`
- 业务错误**仍返回 HTTP 200**，需判 `code`

### 2.2 已实测的错误码

| code | msg | HTTP | 含义 |
|---|---|---|---|
| `0` | `""` | 200 | 成功 |
| `99999` | `INVALID TOKEN` | **401** | 未登录 / token 失效 |
| `100002` | `invalid arguments` | 200 | 参数错误 |

> `99999` 同时伴随 **HTTP 401**——客户端可只判状态码，但要同时容忍 `code`。

### 2.3 分页

请求参数：`page`（从 1 开始）、`size`
响应 `data`：`{ "list": [...], "total": N, "sort": "field,asc|desc" }`

官方前端的 `hasMore` 判定：`list.length === size && page * size < total`。

### 2.4 ID 与封面

- 所有实体 `guid` 为 **32 位 hex**
- `coverId` 形如 `<type>_<32hex guid>`，type ∈ `track` | `album` | `artist` | `playlist`
- 剥掉前缀即 `coverGUID`

---

## 3. 数据模型（实测样本）

### 3.1 Track

```json
{
  "guid": "dc803edfc59247649fb041c861ceff72",
  "title": "온도",
  "coverId": "track_f5c060ef610345e39f49a5ed9bce845b",
  "year": null,
  "discNo": null,
  "trackNo": 1,
  "isrc": null,
  "duration": 258071,
  "isCue": false,
  "createdAt": 1787917008,
  "updatedAt": 1787917008,
  "album": { "guid": "...", "name": "...", "coverId": "track_...", "releaseDate": null,
             "barcode": null, "createdAt": 0, "updatedAt": 0 },
  "artists": [ { "guid": "...", "name": "키쿄(CV.유영)", "coverId": "track_...",
                 "createdAt": 0, "updatedAt": 0 } ],
  "genres": [],
  "audioSpec": { "...": "见 3.2" },
  "isFavorite": false,
  "accessStatus": 0
}
```

- **`duration` 单位为毫秒**（258071 = 4:18）
- `isCue`：整轨 CUE 拆分标记
- `accessStatus`：出现在收藏/历史列表中
- `album` 与 `artists[]` 为**内嵌对象**，无需二次请求

### 3.2 audioSpec

```json
{
  "bitDepth": 24, "sampleRate": 192000, "channel": 2, "bitrate": 5406202,
  "codec": "flac", "container": "", "duration": 258071, "format": "flac",
  "path": "/vol1/1000/music/키쿄(CV.유영)/온도 - Memories in Melody .../키쿄(CV.유영) - 온도.flac",
  "size": 174395026
}
```

- `path` 为**服务器绝对路径**，`size` 为字节数
- 可用于展示码率、采样率、文件体积（音质标识）

### 3.3 Album / Artist / Genre

```
Album:  { guid, name, coverId, releaseDate, barcode, createdAt, updatedAt, artists[], trackCount }
Artist: { guid, name, coverId, createdAt, updatedAt, trackCount, albumCount }
Genre:  { guid, name, coverId, createdAt, updatedAt, trackCount }
```

### 3.4 Lyric

```
GET {base}/lyric/list?trackGUID=<track guid>
```

> ⚠️ 参数名是 **`trackGUID`**。用 `guid=` 会返回 `code 100002 invalid arguments`。

```json
{
  "code": 0,
  "data": {
    "list": [ {
      "guid": "926d846404014c039ab61597742c575c",
      "source": 2,
      "content": "[00:39.000]오늘 밤에도 당신 혼자네요\n[00:48.000]무엇을 찾아 거릴 서서 있나요\n...",
      "createdAt": 1787917008,
      "updatedAt": 1787917008,
      "isLRC": true,
      "offset": 0
    } ],
    "preferred": "926d846404014c039ab61597742c575c"
  }
}
```

**⚠️ 关键限制：只有行级 LRC，没有逐字歌词。**

`content` 为标准 LRC 文本，仅含行时间戳 `[mm:ss.xxx]`，无词级标签（无 `<mm:ss.xxx>` 形式）。
`isLRC: true`、`offset: 0`（毫秒偏移，客户端需自行应用）。

要实现「逐字歌词」必须引入第三方歌词源（见 `FnMusicEnhance` 插件提供的多平台接口），
本 API 无法提供。

### 3.5 SharedLibrary

```json
{ "guid": "74408c71aab34e339087f29b05fdaa85", "name": "", "path": "/vol1/1000/music",
  "autoDownloadLyric": false, "metadataPreference": "local_only",
  "contentLastChangedAt": 1787931835, "accessStatus": 0 }
```

### 3.6 User

```json
{ "guid": "...", "name": "kurumi", "role": "admin",
  "lastAccessedAt": 1789233795, "createdAt": 1787840306, "updatedAt": 1789233801,
  "sharedLibraryAccess": {...}, "trimNasUserId": "1000", "trimNasUsername": "kurumi",
  "isBanned": false, "bannedUntil": null }
```

---

## 4. 播放

### 4.1 音频流（✅ 支持 Range）

```
GET {base}/track/stream?guid=<track guid>
```

实测（附 `Range: bytes=0-1023`）：

```
HTTP/1.1 206 Partial Content
Content-Type: audio/flac
Accept-Ranges: bytes
Content-Range: bytes 0-1023/174395026
magic: 664c6143  ("fLaC")
```

**结论：服务端完整支持 HTTP Range，拖进度条可直接依赖。**

注意事项：

- 网盘来源的曲目会 **302 跳转到 CDN**；跟随重定向时同源保留 `music-token`，跨源必须剥离
- 大文件（如 174MB / 192kHz·24bit FLAC）务必走 Range，不要整文件缓冲

### 4.2 HLS

```
GET {base}/track/hls/:guid/preset.m3u8
GET {base}/track/hls/{guid}/{filename}
```

### 4.3 转码

```
POST {base}/track/transcode
body: { "guid": "...", "output": { "codec": "mp3", "channel": 2, "bitrate": 320 } }
```

实测响应：

```json
{ "code": 0, "data": { "status": "success", "errno": "", "errmsg": "",
  "hlsTime": 2, "url": "/music/api/v1/track/hls/<guid>..." } }
```

配套：`POST /track/transcode/heartbeat`、`POST /track/transcode/quit`

### 4.4 漫游

`GET /track/roam-start`、`/track/roam-next`、`/track/roam-previous`

---

## 5. 静态资源

```
GET {base}/static/cover?coverId=<coverId>
```

实测：`HTTP 200  image/png`，674884 字节，`Accept-Ranges: bytes`，magic `89504e47`（PNG）。

`coverId` 需 URL 编码。封面同样支持 Range 与缓存（前端会附 `t=<updatedAt>` 做失效）。

---

## 6. 搜索

```
GET {base}/search/track?q=<关键词>&page=1&size=N
```

> ⚠️ 参数名是 **`q`**，不是 `keyword`。用 `keyword=` 会返回 `code 100002 invalid arguments`。
> （依据：官方前端 `await $n.search.track({ q: query, page, size: pageSize })`）

同族：`/search/album`、`/search/artist`、`/search/playlist`、`/search/suggest`，参数相同。
另有 `POST /search/index/rebuild`。

---

## 7. 免鉴权端点

实测以下端点在**未携带 token** 时仍返回 `code 0`：

| 端点 | 返回 |
|---|---|
| `GET /sys/config` | `{ nasOAuth:{clientId}, serverGUID, serverName, serverVersion, mediasrvVersion }` |
| `GET /initialization/state` | `{ initialized: true }` |

**用途**：客户端启动时探测服务器可达性、版本、以及是否已完成初始化——
**这是替代不存在的 `/health` 的正确做法**。

---

## 8. 本实例的规模（用于性能设计）

| 项 | 数量 |
|---|---|
| 曲目 | **1,066** |
| 专辑 | 429 |
| 艺术家 | 491 |
| 风格 | 1 |
| 歌单 | 0 |
| 收藏 | 393 |
| 播放历史 | 1,016 |
| 共享音乐库 | 1（`/vol1/1000/music`） |

`GET /artist/list-all` 一次返回全部 491 条（80KB，116ms）——全量拉取艺术家可行。
曲目量级 1000+，列表必须分页 + 虚拟滚动。

---

## 9. 已证伪的端点（勿使用）

来自第三方逆向资料，实测**不存在**，请求会落到 SPA 兜底页（9126 字节 HTML）：

| 端点 | 实际做法 |
|---|---|
| `GET /health` | 用 `/sys/config` 探测 |
| `GET /track/detail` | 用 `/track/metadata` |
| `GET /album/list-all` | 不存在（只有 `/artist/list-all`） |

---

## 10. 复现方式

```bash
node scripts/probe.mjs
```

交互式输入站点源、应用前缀、访问码、账号密码；凭据仅存内存不落盘；
输出中 token / cookie 一律脱敏。完整结果写入 `probe-output/raw.json`（已 gitignore）。

---

## 11. 歌单浏览与在线扩展

桌面端歌单浏览使用飞牛音乐 API，不单独登录或请求网易云：

```text
GET /playlist/list?page=<page>&size=<size>
GET /playlist/detail?guid=<playlist-guid>
GET /track/playlist-detail/list?playlistGUID=<playlist-guid>&page=<page>&size=<size>
```

列表和曲目列表按通用分页形状 `{ list, total, sort }` 读取。歌单摘要包含
`guid`、`name`、`coverId`、`trackCount`；`createdAt`、`updatedAt` 以及扩展标记
（例如 `isDaily`）可能缺省。

扩展可在 `/playlist/list` 的每一页前面重复注入每日推荐、热门推荐和网易云歌单摘要，
因此客户端按原样的 `guid` 去重，并依据去重后的新增条目及 `total` 判断是否继续翻页。
在线歌单 ID（例如 `online:playlist:nm:<id>`）不是 32 位 GUID，必须原样用于
歌单详情和曲目请求。在线曲目的流与封面继续使用现有媒体资源代理。

扩展注入与在线曲目形状依据公开扩展实现整理，未对用户当前安装的扩展或 NAS 运行态
进行验证。歌单写入、网易云账号登录及独立网易云 API 不在桌面端接入范围内。
