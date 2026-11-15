# fnMusic / fnmusic-ext 交接文档

**版本时间：2026-11-01 16:20 JST（Asia/Tokyo）**
适用范围：扩展仓库 `E:\fnmusic-ext-dev` + NAS `kotomi`（192.168.0.106）。
本文件取代此前同名文档的**追加式段落**；历史备份见 `PROJECT_HANDOFF_20261101.md.bak-20261101-*` 与 [PROJECT_HANDOFF_20261031.md](PROJECT_HANDOFF_20261031.md)。设备状态、进程、权限会变化，**执行任何写操作前必须重新核对实时状态**。

---

## 1. 用户要的最终结果

1. 网易云账号里的音乐能在**飞牛音乐原生界面**播放；用户在 **fnmusic-ext 管理页**主动保存单曲，或导入**选定的完整歌单**。
2. 优先实际可取得的**最高音质**；界面显示**真实档位**。不得把响应里的 `jymaster`、采样率或文件后缀单独映射成"超清母带"，也不得当作授权证明。
3. **只有实际拿到 `.ncm` 才需要转 `.flac`**，其它格式保持原样。
4. 文件要有接近手动下载体验的**封面、歌词、歌手/专辑**信息；缺失或失败必须明确提示，不能把歌手冒充作词/作曲。
5. 单曲与整张歌单一律落在**指定 NAS 曲库**并被索引、可播放；歌单必须**保留重复位置**、**逐首报告**无法获取的歌曲。

**完成度**（截至本文件时间）：

| 能力 | 状态 | 证据 |
|---|---|---|
| 单曲保存引擎（真实设备端到端） | ✅ 已验收 | 126,906,165 字节 FLAC、192 kHz/24-bit、内嵌 1668×1668 封面、944 字节 LRC、标签齐全、mode 0600、staging 空 |
| 封面/歌词/标签交付 | ✅ 已验收 | 同上；`cover_error`/`lyric_status` 八类/多态失败码已实现 |
| 歌单批量引擎（引擎原语） | ✅ 已实现+测试 | 提交 `ac63dcd`，97 用例；保留重复位置、逐首报告、预算/取消/续跑 |
| 管理页接歌单 + 真实整单验收 | ⏳ 未做 | 依赖部署与异步任务形态（见 §7） |
| G0 可信入口（身份边界） | ✅ 已实现+真机验证 | 提交 `f5fe383`，Linux 32/32，R1 已关闭 |
| 部署到用户 NAS | ⏳ **等待用户在应用中心安装** | 两个 FPK 已构建校验（§6） |
| 飞牛音乐索引/播放 | ✅ 测试库已验证 | 用户确认（"B 通过"）：新子目录条目显示封面/歌词/歌手并可播放 |
| NCM→FLAC | ✅ 结论：当前不适用 | NAS 上 0 个 `.ncm`；保存路径只拿到 flac/mp3 直链（§8） |

---

## 2. 仓库、分支、提交

### 2.1 扩展仓库 `E:\fnmusic-ext-dev`（主要工作区）
- 分支：`codex/fnmusic-prelaunch-20261025`
- HEAD：`f5fe3836d80d43af4b09ed2337e435431bc22cfc`
- 远端：`origin` = `https://github.com/woowss/fnos_music_ext.git`，**远端同名分支已同步到 `f5fe383`**。
- 工作区：已跟踪文件 0 diff；只剩 3 个**受保护未跟踪文件**（见 §2.3）。

本次会话新增并推送的 5 个提交（基于 `2143f02` 之后）：

| 提交 | 内容 | 审查 |
|---|---|---|
| `fcf04d0` | 交付守卫：质量未证实/目标不可信时 fail-closed | PASS（绑定哈希） |
| `d22048b` | 封面/歌词交付（证据门控） | PASS（绑定哈希） |
| `33e3764` | 接受 provider 的 `image/jpg` 别名 | PASS（绑定哈希） |
| `ac63dcd` | 离线有序歌单批量保存引擎 + 97 用例 + 文档 | PASS（绑定哈希） |
| `f5fe383` | G0 可信入口（L1–L6）+ 测试/文档 | PASS（含 P3 修正后复核） |

### 2.2 桌面客户端 `E:\fnmusic`
- 分支 `phase1-playback`，HEAD `d31dedd`，**本次会话未改动**；工作区有既有修改（`.gitignore`、`docs/*`、`package.json`、`pnpm-lock.yaml` 等），不要清理、不要提交。
- 其 `gateway-process-candidate/` 存放多版隔离 FFmpeg 测试包与旧候选，**不要清理或误用旧包**。

### 2.3 受保护未跟踪文件（禁止修改/删除/提交）
```
87dd241d7ccee1eb9728ed51da00fefdd2d21b27914a2bc16cac591789b3d943  proxy/manual_save_verified_pipeline.py
332b3558bc386380f49dd2541c007dc2f141e396dc56784876e865dfecfa0f1e  offline_tests/test_manual_save_verified_pipeline.py
52a1f1308dc8e09eff2afdc254261210bc8434f5ae27911906018ce49ef6f1cd  docs/OFFLINE_VERIFIED_PIPELINE.md
```

### 2.4 推送注意
DSH 环境的 `credential.helper=helper-selector` 无 TTY 会失败；用：
```bash
git -c credential.helper= -c credential.helper=wincred push origin codex/fnmusic-prelaunch-20261025
```
github.com 仍会间歇性 `Connection was reset`，重试即可。

---

## 3. 已完成的实现（代码地图）

| 文件 | 作用 |
|---|---|
| `proxy/manual_save_core.py` | 纯离线保存核心：格式/魔数校验（含 NCM `CTENFDAM` 拒绝）、staging→发布（noreplace）、失败码 |
| `proxy/manual_save_route.py` | 单曲保存路由：质量阶梯（`jymaster/hires/lossless/exhigh`）、`_select_quality`/`_evaluate_quality_response`、媒体地址信任校验（DNS 全全局、1..32 地址、逐地址探测、手动重定向 ≤3、https→http 拒绝、固定探测地址传输）、封面（主机枚举 p1/p2 + MIME 别名 + 魔数）、歌词/信息有界重试、`SaveDeps` 全注入 |
| `proxy/manual_save_playlist.py` | 离线有序批量原语 `save_playlist(...)`：串行、保留重复位置、逐项 21 字段、continue/abort 码分类、预算/取消/锁/busy/`next_position` 续跑；**无默认 I/O** |
| `proxy/webui_gateway.py` | 管理入口（root）：手动保存 status/search/track、host-file、fs-check、maintenance；**G0 L1–L6**（socket 模式断言、SO_PEERCRED、head 严格校验、userid 必填） |
| `proxy/gateway_identity.py` | 严格头解析 `parse_untrusted_identity`、`read_peer_credentials`、G0 策略 `parse_peer_allow_list`/`parse_socket_mode`/`evaluate_channel`/`require_user_id` |
| `webui-service/app.py` | WebUI（8774）：管理页 API 与静态资源；`/api/manual-save*` 显式 **501**（特权收口） |
| `webui-service/static/app.js` | 管理页前端：真实档位/回退显示、封面失败原因文案、保存/搜索/歌单 UI |
| `docs/G0_TRUSTED_INGRESS.md` | G0 分层设计、常量/环境变量、拒绝码、真机证据、部署顺序 |
| `docs/MANUAL_SAVE_DELIVERY_GUARD.md` | 交付守卫合同（质量证据、目标地址信任） |
| `docs/MANUAL_SAVE_METADATA_DELIVERY.md` | 封面/歌词/标签交付合同（含 Addendum A1：`image/jpg` 别名） |
| `docs/OFFLINE_PLAYLIST_SAVE.md` | 批量引擎合同与验证记录 |

关键语义（接手时必须保持）：
- `quality_actual` = provider 报告的**实际**档位（不按请求档回填、不映射营销名）；低于请求档是**成功+回退**，不是失败。
- `quality_actual_status` ∈ `reported|unknown`；`quality_fallback` 仅表示"实得低于请求"。
- 失败一律固定码、fail-closed；部分完成**绝不标整单成功**（`ok` 仅当全部 published）。
- 不记录/不回显签名 URL、Cookie、token、密码。

---

## 4. 关键真机证据（2026-11-01，kotomi）

### 4.1 单曲端到端（隔离验收）
- 在 `/tmp` 复制已提交模块、uid 1000、不启动 gateway/takeover、不改 `.env`：
  - `fcf04d0`：jymaster FLAC **126,459,367 字节**（md5 `8ab58d1b…`，192 kHz/24-bit）。
  - `33e3764`：**126,906,165 字节**，内嵌 1668×1668 MJPEG（`attached_pic=1`）+ 944 字节同名 LRC，标签齐全，mode 0600，staging 空。
- 产物已放入测试库 `/vol1/1000/fnmusic-test-20261031/metadata-20261101/`（**只新增子目录，未改原有两份**），用户在飞牛音乐确认**封面/歌词/歌手显示且可播放**。

### 4.2 G0 安全边界（真机 + 内核）
- 修复前：`/vol1/@appcenter/fnmusic-ext/fnmusic-ext.sock` **0666 root**，父目录 0775；普通用户直连无头 403、自填 `x-trim-isadmin: true` → **200**；`127.0.0.1:8774` 同样 403/200。
- 透明代理实测（`/tmp/g0_peer_proxy2.py`，只读转发）：90 秒 8 次连接**全部来自** `trim_http_cgi`（`/usr/trim/bin/trim_http_cgi`，cgroup `/system.slice/trim_http_cgi.service`），**uid=0 root**。
- 每请求携带且仅一次：`x-trim-userid: 1000`、`x-trim-isadmin: true`、`x-trim-username`（6 字符）。
- **R1 已关闭**：在飞牛桌面 Console 用 `fetch('/app/fnmusic-ext/api/about',{headers:{'X-Trim-Isadmin':'false'}})` 得到 **200** → 官方网关会覆盖/剥离客户端自带头，登录用户无法自升管理员。
- 实验可逆性：两次 run 后 socket 均恢复 `0666`、inode 不变。
- Linux 实机（NAS，Python 3.11.2，非 root）自写 32 项内核级检查 **32/32 PASS**：SO_PEERCRED 取值、允许名单 allow/deny、`serve()` 对未列 uid 立即拒绝且**不连上游**、socket 0600 断言、非法策略拒绝启动 exit 2、head 边界。

### 4.3 已知残余风险（部署后仍需跟踪）
- **R2**：`127.0.0.1:8774` 上 manual-save 之外的 `/api/*` 仍以自填 claim 判权（本轮只把 `/api/manual-save*` 设为 501）；需要端口暴露评估或另立项。
- **R3**：uid 0 粒度 = 信任本机所有 root 进程；将来纳入非 root 必须显式 allow-list + 0660 group。
- 既有响应（host-file/fs-check）在 admin claim 之后会回显请求路径/OS 错误文本，非本轮新增。
- 升级/重装会把 socket 模式重置——已由"每次启动重断言"覆盖，但部署后要复验。

---

## 5. 测试基线与命令（必须保持不下降）

解释器：`C:\Users\admin\AppData\Local\Temp\fnmusic-testvenv-py314\Scripts\python.exe`（Python 3.14.6，含 pytest/fastapi/httpx/mutagen/qrcode）。
Windows 必须 `PYTHONUTF8=1`；`proxy/tests/test_webui_gateway.py` 等按 spec 加载模块的文件需要 `PYTHONPATH=proxy`。

```bash
cd /e/fnmusic-ext-dev
export PYTHONUTF8=1 PYTHONPATH="E:/fnmusic-ext-dev/proxy"
PY="C:/Users/admin/AppData/Local/Temp/fnmusic-testvenv-py314/Scripts/python.exe"

# 手动保存五套（route/gateway/delivery_guard/metadata/playlist）
"$PY" -B -m pytest -p no:cacheprovider -q proxy/tests/test_manual_save_route.py proxy/tests/test_manual_save_gateway.py proxy/tests/test_manual_save_delivery_guard.py proxy/tests/test_manual_save_metadata.py proxy/tests/test_manual_save_playlist.py
# offline
"$PY" -B -m pytest -p no:cacheprovider -q offline_tests
# WebUI node
cd webui-service && node test_app_js.js
```

当前基线：

| 套件 | 结果 |
|---|---|
| 手动保存五套（含歌单引擎） | **562 passed / 2 skipped** |
| `offline_tests` | **214 passed / 53 skipped / 196 subtests** |
| WebUI node | **102/102 passed** |
| identity + manual gateway + observation | **292 passed** |
| `test_webui_gateway.py`（Windows） | **42 failed / 32 passed** —— 42 个是该 Python 无 `socket.AF_UNIX` 的**既有平台失败**；干净 HEAD 基线为 42F/7P，失败数不变 |
| Linux-only（`test_gateway_channel_linux.py` 等） | Windows 跳过（5+1）；**必须在 Linux 跑**，本轮已在 NAS 用等价 harness 验证 32/32 |

已知既有失败（不得作为回归判据）：`node_modules` 依赖/平台相关测试、`scripts/run_tests.py --jobs 2` 在 Windows 的 POSIX-only 失败。

---

## 6. 部署状态（当前最重要的待办）

### 6.1 设备现状
- **实测状态（2026-11-01 17:45，Lead 核实）**：安装版本 **2.10.2**（`repo/VERSION`，安装时间 15:24:54）；`fnmusic-ext.service` 已重启（16:44:01，`User=root`，`/api/status` 返回 `version:"2.10.2"`）；`.env` 中 `FNMUSIC_MANUAL_SAVE_ENABLED='true'`（target `/vol1/1000/fnmusic-test-20261031`、staging `/vol1/1000/fnmusic-manual-save-staging` root 0700），`api/manual-save/status` 实测 `enabled:true`；socket **600 root:root**（G0 生效）；`ExecStartPost` 启动 `webui_gateway.py`。
  - 历史：升级前为 2.8.2（`610b307`，`repo/` 下无 `manual_save_*`）。
- 设备上**没有**原始 FPK/回滚包；先前的 `/tmp` 脚本会在重启后消失。
- 本次已构建并校验两个包（`fnpack 1.2.4`，NAS 上离线构建：用设备现有 lxserver artifact、对脚本做 CRLF 清理、对 ARM64 ensure 步骤做了构建期 stub——**x86_64 安装不受影响**）：

| 包 | 路径 | 大小 | SHA-256 |
|---|---|---|---|
| 升级包 2.10.2（含全部改动，手动保存默认关闭） | `E:\fnmusic\deploy-20261101\fnmusic-ext-2.10.2.fpk`；NAS `/vol1/1000/fnmusic-guard-accept-20261101/packages/fnmusic-ext-2.10.2.fpk` | 28,072,710 | `77bb7566609d80e2172fea503bfd75ce112ad423ad1c6c5ccb94d5d1d4029a0c` |
| 回滚包 2.8.2（重建自 `610b307`） | `E:\fnmusic\deploy-20261101\fnmusic-ext-2.8.2-rollback.fpk`；NAS 同目录 `fnmusic-ext-2.8.2-rollback.fpk` | 27,170,364 | `1379e2e9214c1ec887e14d0bcfc2befe92453d753643eb9a9531fca7822fdd85` |

- **升级前备份已完成**：`/vol1/1000/fnmusic-guard-accept-20261101/pre-upgrade-2.8.2-backup.tgz`（56 MB、3205 条目、含 `.env`/配置/代码/lxserver 包，sha256 `bb8b5bf5d1271b6869dfa7d7a2b1a91550cb559a4e9b94853f4b9bfa2c067a0b`，root 0700）。

### 6.2 待用户执行的安装步骤（G2）
1. 应用中心 → 手动安装/安装本地应用 → 选 `fnmusic-ext-2.10.2.fpk` → 若提示已存在选**升级/覆盖** → 等待完成（扩展重启，音乐 API 短暂中断）。
2. 若提示签名/来源不受信任：打开应用中心"允许安装未签名应用"再试；若提示 Docker/飞牛音乐缺失：先启动两者。
3. 回滚：同路径安装 `fnmusic-ext-2.8.2-rollback.fpk`；必要时用备份 tarball 还原。

### 6.3 装完必须做的验证（G3）
- `systemctl status fnmusic-ext.service` active、`/_ext/healthz` = `ok:true` 且 `upstream:ok`、`127.0.0.1:8774/healthz` ok；
- 管理页能打开、版本显示 2.10.2、手动保存仍为**关闭**；
- socket 模式应为 **0600**、属主 root（G0 生效）；普通用户直连应 `EACCES`；
- `/api/manual-save` 直连 8774 应 **501**；
- 音乐播放不中断（`/var/run/trim_music.socket` 链路独立）。

### 6.4 开启保存（G4，需用户明确同意）
- 在 `/vol1/@appcenter/fnmusic-ext/repo/.env` 增加 `FNMUSIC_MANUAL_SAVE_ENABLED=1`、目标目录等（参考 `.env.example`），重启服务；
- 管理页执行一次真实保存，确认落盘文件、标签/封面/LRC，再去飞牛音乐确认可播放；
- 保留 `FNMUSIC_GATEWAY_PEER_ALLOW`/`FNMUSIC_GATEWAY_SOCKET_MODE` 缺省值，不要放宽。

---

## 7. 部署后路线与阻塞

```
G0 可信入口（已完成，f5fe383）
  → G1 管理页接线（错误码/禁用态/歌单入口）
  → G2 部署演练（安装 2.10.2 + 回滚演练，本次已备包）
  → G3 默认关闭试运行（观察 24–72h 拒绝日志/无回归）
  → G4 开启写入口
  → G5 歌单批量并网（异步 worker 或每首一请求）
```

**硬约束**
- 网关 worker 超时 1200 s，单曲 worst case 已接近；**歌单不能塞进一个同步请求**，必须异步任务账本或前端逐首调用（`manual_save_playlist.py` 已提供引擎原语与 `next_position` 续跑）。
- 歌单清单必须来自**可验证的有序成员快照**（两次快照一致/持久 manifest），不能拿 `/preview` 冒充导入清单。
- 管理页接歌单前，G0 已就绪；但 R2（8774 其它 API）仍需决策。

---

## 8. NCM 结论（2026-11-01 核实）
- NAS `/vol1/1000` 下 `.ncm` 数量 **0**；手动保存从 musicbox 拿到的始终是 **flac/mp3 直链**；仓库对 NCM（`CTENFDAM`）只有**拒绝**逻辑。
- 结论：**当前路径不涉及 NCM，不需要转换器**。将来若引入本地 `.ncm` 集合，另立"本地文件转换"需求，且不得在保存路径里隐式转换或伪装 FLAC。

---

## 9. 环境、命令与纪律

### 9.1 NAS kotomi
- SSH：`ssh -i ~/.ssh/fnos_kotomi_dsh -p 721 kurumi@192.168.0.106`（uid 1000，groups Users+Administrators；sudo 仍需密码）
- **root SSH（2026-11-01 开通，key-only）**：`ssh kotomi-root '…'`（`~/.ssh/fnos_kotomi_root`，端口 721）；`PermitRootLogin` 由 `no` 改为 `prohibit-password`，原配置备份 `/etc/ssh/sshd_config.dsh-bak-20261101`、安装日志 `/var/log/dsh-root-enable.log`
- 管理 API 直连（root 本机）：`curl --unix-socket /vol1/@appcenter/fnmusic-ext/fnmusic-ext.sock -H 'x-trim-userid: 1000' -H 'x-trim-isadmin: true' -H 'x-trim-username: kurumi' -H 'x-fnmusic-save: 1' http://127.0.0.1/app/fnmusic-ext/api/manual-save/status`（缺 `x-fnmusic-save: 1` 会 403）
- Web 桌面：`https://192.168.0.106:11026`（自签证书）
- 关键路径：应用 `/vol1/@appcenter/fnmusic-ext`（repo/config/ui/socket）；官方音乐 socket `/var/run/trim_music.socket`；服务 `fnmusic-ext.service`
- 测试库：`/vol1/1000/fnmusic-test-20261031`；验收产物：`/vol1/1000/fnmusic-guard-accept-20261101`

### 9.2 纪律（来自 AGENTS.md 与用户要求）
- 流程：architect（合同）→ implementer（唯一写者）→ final-reviewer（独立审查，PASS 绑定哈希）→ Lead 提交；最多 2 轮返工。
- 功能**默认关闭**；未经用户明确同意不改 `.env`、不部署、不重启服务。
- 不启动第二个 gateway、不跑 `takeover.py`、不重启 `fnmusic-ext.service`（除非部署窗口内且有用户同意）。
- 不记录/不回显签名 URL、Cookie、token、密码；不发明 CDN 白名单、不强制 HTTPS。
- 未知状态一律 fail-closed，不得静默降级。
- 3 个受保护未跟踪文件永远不动。

---

## 10. 记忆与文档索引
- Project Memory V2：project `72440c04-87a8-4538-9d2e-0a598b27eac5`，worktree `784f1c98-9e86-4962-9327-3a6f936e775b`；桌面项目 `34a2c9f7-…`/`eed838ca-…`，两者独立。
- **`STATE.md` 已到 131,016/131,072 字节，无法再追加**：下轮开始前必须先做压缩/归档（不得直接截断历史），或把新状态写进 `shared/DECISIONS.md`（本轮已追加 G0 决策，sha256 `7156b228…`）。
- 相关文档：本文件、`PROJECT_HANDOFF_20261031.md`、`docs/G0_TRUSTED_INGRESS.md`、`docs/MANUAL_SAVE_*.md`、`docs/OFFLINE_PLAYLIST_SAVE.md`。

---

## 11. 本次会话变更日志（2026-11-01）
1. 推送恢复（wincred），此前积压的 3 个提交 + 新增 2 个提交全部上远端。
2. `ac63dcd`：歌单批量引擎（离线原语，97 用例）。
3. `f5fe383`：G0 可信入口（L1–L6 + Linux 32/32 + R1 关闭）。
4. 测试库验证通过（用户确认封面/歌词/歌手/播放）。
5. NCM 结论：不适用当前路径。
6. 部署准备：2.10.2 升级包 + 2.8.2 回滚包 + 升级前备份，等待用户安装。
7. 记忆更新：`STATE.md` 追加到上限；`shared/DECISIONS.md` 追加 G0 决策。
8. **部署落地**：2.10.2 已安装（15:24:54），服务按新配置重启（16:44:01）；`.env` 开启手动保存（备份 `.env.pre-manual-save.20261101162531`），实测 `manual-save/status` → `enabled:true`。
9. **root 通道开通**（用户授权）：借 `run_proxy.sh` 一次性引导块（服务以 root 启动）安装 root 公钥并改 `PermitRootLogin=prohibit-password`；引导块已还原（md5 `d68a22b7…`），本机私钥 `~/.ssh/fnos_kotomi_root`，别名 `kotomi-root`。
10. G3 只读核验：socket `600 root:root`、`healthz` 200、`repo/VERSION=2.10.2`、takeover 回滚日志正常。
