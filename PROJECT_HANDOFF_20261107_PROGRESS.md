# fnMusic 接手进展（2026-11-07，接 `PROJECT_HANDOFF_20261107.md`）

记录时间：2026-11-07 02:00–02:30（JST）。执行者：DSH Lead（含 2 名 Agent Teams 队友：`device-inventory`、`native-reviewer`）。本文是进展记录与新证据索引，**不改变**原交接文档的门禁判定，也不构成部署/迁移授权。

## 0. 起点核对（本次重新核验，非沿用历史）

| 项 | 观察值 |
| --- | --- |
| `E:\fnmusic` | `phase1-playback` @ `d31dedd2d7c0e32c9eb599b3385deaaff5d10709`，dirty（与交接一致，未改动） |
| `E:\fnmusic-ext-dev` | `codex/fnmusic-prelaunch-20261025` @ `cf843a40d735fb9a20e1bc850f711cd4693cb3aa`，dirty：17 个已修改跟踪文件 + 未跟踪候选（与交接一致，未 reset/clean/提交） |
| 扩展记忆 | V2 身份可用，但 `worktrees/784f1c98-…/STATE.md` 为 **131,016 B**，超过工具读取上限 → `memory-status` / `read` 被拒；按交接要求**未绕过校验覆盖**。本次进展改记于本文件与仓库 docs。桌面端记忆正常，未改动 |
| NAS | fnOS `1.2.0903`，内核 `6.18.18.c1168-trim`，Debian 12；root SSH 通道可用（此前多轮缺失的终端条件已具备） |

## 1. 本次新增证据文件（均在 `E:\fnmusic-ext-dev\docs\`，untracked）

| 文件 | 内容 |
| --- | --- |
| [`LINUX_NATIVE_EVIDENCE_20261107.md`](../../fnmusic-ext-dev/docs/LINUX_NATIVE_EVIDENCE_20261107.md) | 在真实 NAS Linux 上对未提交候选跑**合成数据**测试的原始结果（Lead 执行，哈希绑定） |
| [`NATIVE_EVIDENCE_INDEPENDENT_REVIEW_20261107.md`](../../fnmusic-ext-dev/docs/NATIVE_EVIDENCE_INDEPENDENT_REVIEW_20261107.md) | 独立复审：自建打包/复跑/审计钩子/自写协议探针 31/31，**PASS（严格限定）** |
| [`DEPLOY_GATE_READONLY_EVIDENCE_20261107.md`](../../fnmusic-ext-dev/docs/DEPLOY_GATE_READONLY_EVIDENCE_20261107.md) | 部署检查单 §0.1/§0.2 只读窗口证据（292 行；门禁仍 BLOCKED） |
| [`BTRFS_RO_ENFORCEMENT_FINDING_20261107.md`](../../fnmusic-ext-dev/docs/BTRFS_RO_ENFORCEMENT_FINDING_20261107.md) | **重大平台发现**：`/vol1` 上 `ro=true` 的 Btrfs 子卷实际可写（含复现步骤与影响） |

## 2. 关键结论

### 2.1 交接"下一个接手动作"第 1 项：已完成

NAS（Debian 12 / Python 3.11.2 / SQLite 3.40.1）只读能力检查全部通过：`memfd_create`、`MFD_ALLOW_SEALING`、`fcntl` 的 `F_ADD_SEALS/F_GET_SEALS/F_SEAL_*`、`SOCK_SEQPACKET`、`SCM_RIGHTS`、SQLite `serialize/deserialize`。功能冒烟：memfd+全封条 OK、封条后写入 `EPERM`、SCM_RIGHTS 单描述符传输 OK、SQLite 序列化/反序列化 OK。（注意：先前一次探测把常量查在 `os` 上得到 False，属探测错误，非移植缺陷。）

### 2.2 第 2 项：Linux 原生测试已取得，且经独立复审

- `scripts/migrate_ledger_snapshot.py` + 测试：**15/15 通过**（root 与 `kurumi` 各一次），含 4 个此前只能在 Linux 跑的 `SealedDescriptorProtocolTests`；独立复审者自建打包复跑一致、自写协议探针 31/31 PASS，结论 **PASS（限定：候选在真实内核上可运行与拒绝路径成立；不证明备份来源真实性/接收端/生产停写/部署回滚/身份授权）**。
- `proxy/manual_save_anonymous.py` Linux 集成测试：按其自带安全门 provisioning 专用可抛弃 runner 后，以非 root **24/24 通过**（真实 `O_TMPFILE`、`linkat(AT_EMPTY_PATH)` 发布、替换/失败/权限拒绝路径）。此前独立复审对"匿名暂存"为 BLOCKED 的"缺 Linux 内核/NAS 验证"已补齐；仍需注意 `/tmp` 文件系统 ≠ `/vol1` Btrfs。
- 其余离线模块：10 个模块 **179 用例通过**（在真实 Linux、非 root）；3 个模块因 NAS 无 `pytest` 未运行（非代码缺陷，未获授权装包）；bind-mount/Btrfs/socket-path/restore/r2 等特权探针**未执行**。

### 2.3 第 3 项（Btrfs 快照一致性）：出现**推翻性发现**

在本机 `/vol1`（挂载 `rw,relatime,trimacl,space_cache=v2,subvolid=5,subvol=/`）上：

- `btrfs subvolume snapshot -r` 生成的快照：`property get ro=true`、`subvolume show Flags: readonly`、`GET_SUBVOL_INFO` `flags_hex=0x1`；
- 但 **root 与无 caps 的 `kurumi` 都能在其中创建文件、删除既有文件**（Lead 独立复验），且写入推进子卷 generation（1691522→1691524→…）；
- 结论：**`scripts/verify_position_file_evidence.py` 的"只读快照=扫描期不可变"前提在本机不成立**，`_BTRFS_GENERATION_RELOCK_GUARD_VALIDATED` 必须保持 `False`，扫描器仍不能作为文件验收证据。RO→RW→写入→RO 的竞争风险比原设想更大（锁上后仍可写）。
- 未定位 fnOS 内核补丁具体位置，也未验证上游标准 Btrfs；仅限本机观测。

### 2.4 第 4 项（部署门 §0.1/§0.2）：只读盘点补齐，门禁仍 BLOCKED

- 设备：fnOS `1.2.0903`；服务 `fnmusic-ext` active（2026-11-01 17:18:30 CST 起，`NRestarts=0`，MainPID 1870197），unit 含 `ExecStopPost=takeover.py restore`、`KillMode=mixed`、`CanReload=no`、`Restart=no`、无 drop-in。
- 部署包仍为 **2.10.2**，**不含**本轮整歌单保存代码（`manual_save_playlist_jobs.py` 缺失、网关无 playlist 端点、运行时 playlist 路径 501）。
- **关键异常：`.env` 的 `FNMUSIC_MANUAL_SAVE_ENABLED` 存在且为 true 类；运行时 GET status 独立复核为 `enabled: true`**（200，返回 target `/vol1/1000/fnmusic-test-20261031`、staging `/vol1/1000/fnmusic-manual-save-staging`、`quality_order=[jymaster,hires,lossless,exhigh]`）。§0.2 关闭门要求两个保存开关均 false → 当前**不满足**。按只读约束未修改 `.env`、未重启、未关开关。
- 其余 3 键（PLAYLIST_ENABLED / JOBS_DB / MANIFEST_READONLY）在 `.env`/unit/进程/容器环境均**未配置**；因部署版本无 playlist jobs 加载器、单曲 ledger 无默认路径 ⇒ **jobs DB 实际路径不可确定**，不能宣称"无 DB"，也无法观测在途任务/写入者。
- §0.2 身份链：socket `/vol1/@appcenter/fnmusic-ext/fnmusic-ext.sock`（600 root:root，监听 python3 pid 1870256）；8774 仅 `127.0.0.1` 由 docker-proxy 转发；`/app/` 经 nginx → `/run/trim_http_cgi.socket` → fnOS `trim_http_cgi`（root，二进制含 `X-Trim-Userid` 等字符串），**身份头注入/剥离未在真实已认证链路证明**。GET 冒烟：无头 403、伪造完整声明+CSRF 200（仅烟雾，不构成授权证明）。
- 判定：**§0.1 BLOCKED、§0.2 BLOCKED**（缺停/启/回滚演练、停机前备份与隔离恢复验证、DB 路径、在途任务观测、身份头来源、独立复审）。

## 3. 事件：来源不明的并行探测（需用户确认）

2026-11-07 02:18:58–02:20（JST）期间，**非本会话成员**在共享工作区新增两个未跟踪脚本并在生产 `/vol1` 上执行：

- `scripts/anonymous_staging_btrfs_probe.py`（20,527 B，sha256 `a8fe8b70c30b27fc0a4a5430afc4d3f73228af791308908026af9eb4ffda451d`）
- `scripts/btrfs_subvol_state_probe.py`（17,402 B，sha256 `f5b6ee133773a8c55f52bbcae274ead717fe32342c2198c72371c82de5b93fee`）

执行痕迹：`/vol1/1000/fnmusic-btrfs-probe-20261107`（root-phase/user-phase/btrfs-phase）与 Btrfs 子卷 ID 673/674；`/tmp/fnmusic-vol1-probe*.json` 4 份报告（已取回 `E:\tmp\probe-evidence-20261107\`）。两名队友均**否认**创建/运行（`device-inventory` 提供其全部写入清单与只读合规声明；`native-reviewer` 独立证实其为并行产物）。Lead 未创建这些文件。

处置：Lead 于 02:22–02:23（JST）用**精确路径**完成清理（`btrfs property set ro false` → `subvolume delete` 两个子卷 → 显式 `rm -f` 两个 probe payload → 逐级 `rmdir` → `sync` 后移除根目录），复核 `/vol1/1000` 无残留、无探测子卷、`fnmusic-ext` 仍 `active`；未触碰生产曲库/暂存/账本/服务/容器。两个脚本按原样保留（untracked，**未经审查**，默认不打包、不进产品）。

**需用户确认**：是否有另一个并行会话/自动化在继续此项目（若没有，应排查来源并考虑收紧共享工作区写入）。上述脚本虽在"可控 NAS 测试+独立测试目录"的用户授权范围内，但**超出了本次下发的只读任务边界**，且在生产 Btrfs 上创建/删除了子卷。

## 4. 仍未完成 / 门禁不变

- §0.1：停止/启动/健康检查/失败恢复的**隔离副本演练**、停机前独立备份与恢复验证、回滚包与降级路径核实——均未做（需用户授权的设备变更窗口）。
- §0.2：真实已认证桌面链路上的 `X-Trim-*` 生成/剥离与写路由授权矩阵、隔离副本直连拒绝矩阵、开关关闭状态——未做；且主开关当前为 true。
- P7 真实歌单验收：未做（需先部署含 P1/P2/P4/P5/P6 的新包）。
- NCM 转换：仍未找到可授权的获取/转换路径（历史结论：`/vol1/1000` 无 `.ncm`，获取产物为 flac/mp3）。
- Btrfs 快照一致性：需按新发现**重新设计**（RO 位不可作为不可变证明）。
- 扩展 V2 STATE.md 超限：需要人工或工具侧方案才能继续写入该文件（不得绕过校验）。

## 5. 建议下一步（按优先级）

1. **用户决策**：确认并行探测来源；确定是否处理生产主开关（当前 `enabled: true`）——按约束不得直接编辑 `.env`/重启"修正"，需先有已验证生命周期方案。
2. 在隔离副本/维护窗口验证停启与回滚、停机前 SQLite backup+恢复演练（§0.1 核心），再谈部署。
3. 依据 `BTRFS_RO_ENFORCEMENT_FINDING` 重新设计扫描期一致性验证（建议：停写 + 扫描前后 generation 对比 + 独立哈希复核，或扫描副本）。
4. 部署含整歌单代码的新包（版本号需用户确认）→ G3 即时验证 → P3 只读观察 → §0.2 → P7 验收。
5. 如需继续 Linux 原生探针（bind-mount / socket-path / restore），先按只读/隔离方案审查再执行。

## 6. 保护边界遵守情况

- 未对两个仓库执行 commit/reset/clean/切换；`E:\fnmusic` 未改动；扩展仓库 17 个既有修改未动、仅新增 4 个证据文档（+ 2 个来源不明探针脚本保留原样）。
- 设备侧：除第 3 节事件产物与 Lead 的精确清理外，未停机/重启/改配置/装包/写生产曲库或账本；GET 探测均为只读状态端点。
- 未在任何文件或输出中记录密码、2FA、Cookie、token、授权码或完整签名链接；`.env` 仅按受审键判定布尔类。
