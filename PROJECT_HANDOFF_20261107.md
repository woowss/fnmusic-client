# fnMusic / fnmusic-ext 项目交接

记录日期：2026-11-07（JST）。本文件依据本次只读工作区核对、先前审查与用户提供的设备输出编写；设备、分支和远端状态可能变化，接手时必须重新核验。本文不是上线或部署证明。

## 目标与完成标准

用户要在飞牛音乐原生界面播放；在扩展管理页手动保存单曲或导入完整歌单到 NAS 曲库。母带优先，不可用时按账号实际可获得的最高档降级并显示实际档位；不能用扩展名、码率或请求参数冒充音质证据。仅实际 `.ncm` 需要转换为 `.flac`，其他源格式保留。输出须包含正确的歌曲、歌手、专辑等信息、封面和歌词；歌单保留重复位置并逐项报告结果。

**现状：尚不能上线。** 真实设备权限边界、停启与回滚、获授权的完整音频交付、带元数据的单曲链路和整张歌单逐项导入尚未完整验收。NCM 支持及可授权的获取/转换路径尚未证明。

## 工作区与保护原则

| 工作区 | 本次观察到的分支和 HEAD | 状态 |
| --- | --- | --- |
| `E:\fnmusic`（桌面端） | `phase1-playback`，`d31dedd2d7c0e32c9eb599b3385deaaff5d10709` | 大量已修改及未跟踪文件，需全部保护。 |
| `E:\fnmusic-ext-dev`（扩展） | `codex/fnmusic-prelaunch-20261025`，`cf843a40d735fb9a20e1bc850f711cd4693cb3aa` | 多个已修改文件及未跟踪候选，未提交状态；需全部保护。 |

不要以 HEAD、远端分支或旧交接文档代表这些未提交代码；不要 reset、clean、覆盖或混合两仓库改动。开始工作时分别执行 `git status --short --branch`、`git rev-parse HEAD`、`git diff`，对未跟踪候选单独检查。先前的 `PROJECT_HANDOFF_20261031.md`、`PROJECT_HANDOFF_20261101.md` 和 `PROJECT_HANDOFF_20261101_CODEX.md` 保留原样；其中 Git 快照是历史记录。

扩展 Project Memory V2 注册身份：repo `ec964d56-c239-47cf-9a3d-f143a88bea2d`、project `72440c04-87a8-4538-9d2e-0a598b27eac5`、worktree `784f1c98-9e86-4962-9327-3a6f936e775b`。桌面端 project `34a2c9f7-99a1-49f5-ada6-c85ccf1990de`、worktree `eed838ca-d723-4369-838c-a355b1de56b8`。身份须通过注册表及实际 Git common dir 重新确认。扩展 STATE 文件此前超过 V2 工具读取限制，snapshot 被拒绝；不得绕过校验覆盖，最近候选进展未能验证写入该 STATE。共享知识与各 Worktree 状态分开维护。

## 已有证据与范围

- 用户提供的 NAS 输出曾显示 `fnmusic-sources` 容器 healthy，其内部 `musicbox`、`webui` 运行；网易云接口曾返回已登录和可读取的歌单。账号与服务状态均可能变化。
- 隔离测试音乐文件夹 `/vol1/1000/fnmusic-test-20261031` 曾由用户注册到飞牛音乐。用户截图显示其中《Always in my heart》的两个文件已被索引；一个截图显示播放界面处于播放状态，不能单凭截图证明完整听完或整条保存链路。一个样本缺封面、歌词与作者信息，引发用户明确要求达到手动下载的质量。
- 用户提供的对照曲 `SUMMER ADVENTURE` 的只读检查显示 FLAC 内嵌 JPEG、TITLE/ARTIST/ALBUM 标签，旁边有同名 `.lrc`；这是期望效果的参照，不是扩展自动保存验收。
- 先前设备侧观察记录了隔离测试文件的封面、标签、同名歌词和一次完整解码；这些事实不能外推到当前部署版、全部歌曲或完整歌单。音源可播放链接、账号登录和 `jymaster` 响应也不单独证明永久权益或真实保存全链路。
- Unicode 敏感信息过滤修复曾通过限定范围独立复审；本地网关/账本合成测试 223 项及 29 个子测试通过，UI 149/149 通过。此结果绑定当时快照，不代表生产安全或当前全部 diff 均已审查。

## 当前两个关键候选

### 1. 位置与文件核验

`E:\fnmusic-ext-dev\scripts\verify_position_file_evidence.py` 及 `offline_tests\test_verify_position_file_evidence.py` 是未跟踪候选。扩展未提交改动还包含为成功发布位置记录写入存储层的字节 SHA-256 和大小的候选；该指纹不能证明磁盘重读、歌曲权益、实际音质、唯一文件路径、索引或播放。旧/新账本兼容和所有接口必须按实际最终快照重审。

扫描器的 Btrfs `GET_SUBVOL_INFO` 只读标志位已修复为 root item 的 bit 0；默认 `_BTRFS_GENERATION_RELOCK_GUARD_VALIDATED = False`，无法证明扫描期稳定时返回 `unknown`、CLI 非零。标志位、默认关闭门和测试返工曾获 **限定范围静态复审 PASS**；本地 8 passed、8 Linux 专用测试 skipped。真实 Linux `openat2`、Btrfs ioctl 及 RO→RW→写入→RO 的原生行为 **NOT RUN**，扫描器目前不能作为文件验收证据。操作说明见 `docs\MANUAL_SAVE_PLAYLIST_ACCEPTANCE_RUNBOOK.md`。

### 2. 隔离账本迁移

`scripts\migrate_ledger_snapshot.py`、`offline_tests\test_migrate_ledger_snapshot.py`、`docs\ISOLATED_LEDGER_MIGRATION.md` 是未跟踪候选。旧按路径创建输出的方案存在同 UID 目录替换竞态，已重构为内存 SQLite 与 Linux sealed memfd / Unix `SOCK_SEQPACKET` / `SCM_RIGHTS` 交接；它不负责落盘，不证明接收端安全、生产已停写或备份来源可信。协议字符串只是调用方声明，不能代替一致性证据。不可复制运行中数据库主文件冒充 SQLite backup。

先前独立复审对该候选为 **BLOCKED**：本机真实 SQLite WAL backup 的合成回归通过，原始输入保留；测试 11 passed、4 Linux 专用测试 skipped。原生 memfd、封条、SCM_RIGHTS 和合同规定的故障/竞争场景缺证据；不能用该工具处理生产账本。具体协议、64 MiB 限制及外部门见迁移文档。先前审查快照脚本 SHA-256 为 `9B05D196EFC9DDCC2EB950C97EF19E68B5E3D995622F89EA2C4D0EA1493D59F9`，接手应重新核对，不以该哈希证明安全。

## 部署与真实验收门

`E:\fnmusic-ext-dev\docs\MANUAL_SAVE_PLAYLIST_DEPLOY_CHECKLIST.md` 的生命周期及身份门仍为 **BLOCKED**。需针对当前设备和包核实服务、配置、所有数据库写者、一致备份、隔离停启与恢复、支持的回滚路径；同时证明真实浏览器到网关的管理员身份来源、外部身份头被剥离或覆盖，以及直接连接的边界。手工构造管理员头得到成功不是授权证明。未能确定对现有服务和数据的影响、或未验证可靠回滚时，不停止服务、不改配置、不安装或回滚。

`docs\MANUAL_SAVE_PLAYLIST_ACCEPTANCE_RUNBOOK.md` 的真实歌单验收仍为 **BLOCKED**。经独立审查和受控部署后，需在隔离测试库逐位置核对结果与实际文件、重复位置、失败报告、源格式、实际档位、完整标签、封面和 `.lrc`，再验证飞牛音乐索引与播放。不要把历史截图、mock、CI 或文件格式当作全链路通过。

用户已授权自主开发、候选分支提交推送和可控 NAS 测试，并允许独立测试目录；执行具体设备变更前仍须只读确认目标，审查方案、备份并验证回滚。不得绕过账号访问控制；不要将密码、token、授权码或完整签名链接写进交接文件、日志或测试报告。

## 下一个接手动作

1. 在不改生产服务的前提下，取得可用的隔离 Linux 环境或 NAS 终端，先运行下列只读能力检查并记录原始输出：

   ```bash
   python3 -c 'import os, socket, sqlite3; print("memfd:", hasattr(os, "memfd_create")); print("SCM_RIGHTS:", hasattr(socket, "SCM_RIGHTS")); print("SQLite serialize:", hasattr(sqlite3.Connection, "serialize")); print("SQLite deserialize:", hasattr(sqlite3.Connection, "deserialize"))'
   ```

   截至本次交接，尚未收到该命令的用户输出。检查仅说明 API 是否存在，不证明隔离、协议或安全性。
2. 在用户授权的独立环境中，先审查并准备只使用合成数据的 Linux 原生测试；核实候选文件哈希，验证 memfd/seals/SCM_RIGHTS 的真实成功与失败路径及接收端行为。完成后交独立复审；不能将其自动等同于生产迁移、备份或回滚通过。
3. 设计并验证 Btrfs 快照一致性方案，尤其扫描期间状态被解除、写入、恢复的情形；不能仅因前后均只读或模拟 generation 变化就打开硬门。缺少可验证证明时继续返回 unknown。
4. 依据部署检查单补齐生命周期与身份证据，之后再按验收手册完成获授权真实音频的单曲及完整歌单验证。对封面、歌词、作者、实际音质与逐位置失败分别留证。

遵循用户提供的 AGENTS.md 多代理工作流：业务/测试代码由指定 implementer 修改，实质变更交独立 final-reviewer；审查 PASS 绑定实际快照；自动返工最多两轮，仍 FAIL/BLOCKED 时停止并请用户决定。设备授权和生命周期门不能由任务合同代替。

---

# 追加进展（2026-11-07 第二轮，Lead + Agent Teams）

本节为新进展记录；上文保留原样作为历史快照。**仍未上线，§0.1/§0.2 与其后各门禁仍为 BLOCKED。**

## 已完成并留证

1. **Linux 原生证据已取得并完成独立复审。** `E:\fnmusic-ext-dev\docs\LINUX_NATIVE_EVIDENCE_20261107.md`（被审版本 SHA-256 `47ba58bb…3532`）记录了在 NAS 真机 `/tmp` 合成环境中的 218 用例（账本 15 + 匿名 24 + 十模块 179）全部 OK、0 skip；独立复审者 `native-reviewer` 独立复跑得同一计数，环境与能力探测（memfd/seals `0xf`、EPERM、SCM_RIGHTS 单描述符、SQLite roundtrip）复现一致。复审报告：`docs/NATIVE_EVIDENCE_INDEPENDENT_REVIEW_20261107.md`（SHA-256 `1e472e2d…f51c`）。
   - **verdict = PASS-with-limits（限定范围）**：可把"迁移候选在真实 Linux 合成数据上的 memfd/seals/SCM_RIGHTS 路径及已演示拒绝路径"从 NOT RUN 改为已获限定证据；**生产账本迁移/部署仍 BLOCKED**。
   - 未解除的重要发现：F1 匿名暂存"全部失败/权限路径"过度声称（失败/权限分支仍为 mock）；F2"子进程隔离"措辞过强；F3 合同 6 类故障/竞争条款无显式用例；F4 文档未绑定 HEAD/匿名模块哈希。
   - 该证据文档在复审后被**并行会话**追加了 §6，其中多项归属不实（打包/scp、31/31 探针、审计钩子等非复审者所做）。Lead 已在文档 §7 逐条更正，并按 F1/F2/F3/F11 就地把 §4 的「子进程隔离」「全部失败/权限路径」等过度声称改写；权威结论以复审报告为准。当前文档哈希 `8372b562578e242cdf488ecd61be478ccc4840a152ece1b552ab349d0de0440c`（F4 的 HEAD/匿名模块哈希绑定仍只在复审报告附录 A，本文未补列）。

2. **部署检查单 §1.1 只读盘点已采集。** `docs/DEVICE_INVENTORY_20261107.md`（`device-inventory`，窗口 02:15–02:28 JST，全程只读）。
   - 平台 fnOS/TRIM `1.2.0903`、内核 `6.18.18.c1168-trim`；扩展 `/vol1/@appcenter/fnmusic-ext/repo`，VERSION `2.10.2`（不含 P1/P2/P4/P5/P6 整歌单代码）；`fnmusic-ext.service` enabled+active，无 drop-in；仅 `fnmusic-sources` 容器 healthy（127.0.0.1:8774→8004）；socket `600 root:root`；曲库 4 文件 363M、暂存 0，同 btrfs `st_dev=60` 且不在 repo/target 下。
   - **阻断项**：① `FNMUSIC_MANUAL_SAVE_ENABLED=true`（repo `.env` 来源，运行时 GET status 交叉确认 `enabled:true`）——§0.2 关闭门要求 false；② `FNMUSIC_MANUAL_SAVE_PLAYLIST_ENABLED` 键缺失；③ `FNMUSIC_MANUAL_SAVE_JOBS_DB` 在 `.env`/进程/unit 均缺失 → **账本路径 unknown**，无默认路径可推断；④ `FNMUSIC_PLAYLIST_MANIFEST_READONLY` 缺失。采样时无在途任务/写者，但写开关未关、journal 已轮转，不能证明历史无写入。
   - 另有并行会话产出的重叠只读证据 `docs/DEPLOY_GATE_READONLY_EVIDENCE_20261107.md`（结论一致，详见该文件）；两份可互相核对，但都**不**改变门禁。

3. **`/vol1` Btrfs 原生探针（单次原子运行，3 秒，自清理）已完成。** 证据文档 `docs/BTRFS_VOL1_TMPFILE_PROBE_20261107.md`；驱动 `scripts/anonymous_staging_btrfs_probe.py`、`scripts/btrfs_subvol_state_probe.py`（证据工具，产品不导入）；原始 JSON 在 NAS `/tmp/fnmusic-vol1-probe/logs/`。关键结论：
   - 未提交匿名暂存候选在真实 `/vol1` 上：`O_TMPFILE` 请求 0600 实际得到 **0700**（`trimacl` ACL 继承），`fchmod` 后 0600；root 与 **euid 1000/CapEff=0** 均完成真实 `publish → release`，产物 0600/nlink=1/SHA-256 一致；真实 EEXIST 冲突不覆盖；三个负向校验按固定 reason 拒绝。
   - **非特权 `linkat(AT_EMPTY_PATH)` 在本机内核可用**（与候选文档"可能需 CAP_DAC_READ_SEARCH"的保守假设不同；候选的 EPERM 失败关闭路径本机未触发）。
   - `verify_position_file_evidence.py` 的 ioctl 号/结构偏移/treeid/generation/flags/uuid/parent_uuid 与 `btrfs-progs` 一致；RO 快照门与非特权进程门按设计接受/拒绝；非特权进程可读 `GET_SUBVOL_INFO`。
   - **阻断性平台发现**：本机 `/vol1` 上 `ro=true` 的 Btrfs 子卷**仍可被写入**（root 与 kurumi 均被接受，RO 位不被清除）；写入会推进 generation（`1691566→1691567`、`1691569→1691572`），仅 RO↔RW 切换不推进。→ `_BTRFS_GENERATION_RELOCK_GUARD_VALIDATED` 必须继续为 `False`；"RO 位=1 ⇒ 扫描期不可变"在本机不成立，扫描器当前**不能**作为文件验收证据。并行会话独立记录了同一现象（`docs/BTRFS_RO_ENFORCEMENT_FINDING_20261107.md`）；两份结论一致，但**不构成独立数据源**（早期运行与规范运行使用同一组脚本、同一文件系统、同一时段；详见该证据文档 §9 更正）。
   - 独立复审 `final-reviewer`：**PASS-with-limits，无阻断发现**（报告 `docs/BTRFS_VOL1_PROBE_INDEPENDENT_REVIEW_20261107.md`）。独立复跑 7/7 阶段 rc=0、0 个非易变字段差异、探针根/子卷/进程无残留、服务同一 InvocationID/MainPID 且 `NRestarts=0`、`/vol1/1000` 47 条目集合与生产路径指纹不变；复跑覆盖的 logs 已按 30/30 哈希恢复为规范运行字节。复审提出 F1（§9 归属/独立性不可核实，重要）与 F2–F7（候选标签、编排脚本未绑哈希、`/tmp` 副产物、措辞精度，次要），Lead 已逐项返工：证据文档改为 `ff3c4d0bc51aa9ac35a15064ce953472251e2d0a79acfcc278c5f7793c3206f4`，`scripts/run_vol1_probe.sh` 已加入工作区（SHA-256 `b5a2350ea46ab17ae0f43e2fa8cbc26f7d957d7f0fb761071d0cad979449953e`）。
   - 第 2 轮复核（`final-reviewer`）：**F1–F7 全部 resolved，无 unresolved、无新增阻断**，修订版维持 PASS-with-limits；报告最终哈希 `8ad667afc8b0d6e45b0bb1cb78dd6afbfb3332ce69804019b6dcc5072e94cb7d`。残留轻微项（不阻断，记录在案）：R1 并行文档未同步仍称"并行操作者/超出 Lead 只读任务范围"，跨文档矛盾已在本文件披露；N1「已提交于 HEAD 512a68c」措辞宜改为「提交 512a68c（HEAD cf843a4 的祖先）」；N2 `run_vol1_probe.sh` 在工作区为 untracked（"纳入仓库"指工作区）。

4. **离线失败路径与合同补测已完成并独立复审（F1/F3）。** implementer 仅改 `offline_tests/`（产品代码与 4 个候选哈希未变），新增真实内核失败路径（非特权 user+mount namespace 内 ro tmpfs → 真实 `EROFS`；小 tmpfs → 真实 `ENOSPC`；0555 目录 + 非 root → 真实 `EACCES`）与合同项（64 MiB/大小类型边界、四种部分封条、真实双描述符 `SCM_RIGHTS`、peer 关闭/无接收方、不写盘审计）；不可诱导项（EMLINK/EXDEV、读取期 size/seal 变化）显式 `MOCK ONLY` 且不计真实覆盖。套件总数：匿名 29 例、迁移 26 例（**含 MOCK-only**，引用须按此口径）；本地 Windows 29 OK(skip 23)/26 OK(skip 15)，NAS 真机匿名 kurumi+runner 29 OK 0 skip、迁移 root/kurumi 各 26 OK 0 skip。
   - 独立复审 `test-reviewer`：**PASS-with-limits，无阻断**（报告 `docs/OFFLINE_FAILURE_TESTS_REVIEW_20261107.md`，最终 SHA-256 `0840aed84e060f6ae01140109e49783700893a4980e52b7bd99ef58d4bcd00f7`）。重要发现 R1（EACCES 用例在 root 下 `skipTest` 而非 fail）已返工为 `self.fail`：Lead 在 NAS 以 root 属主 runner 复现 → `Ran 29 / FAILED (failures=1)`（此前 OK(skipped=1)），指定 kurumi runner 仍 29 OK；R5（证据文档 F1/F3 描述过时）已同步。第 2 轮复核确认 **R1/R5 均 resolved、无新问题**；R2/R3/R4/R6 为记录口径、范围限定与未来清理项（R6 fixture 累积待用户决定）。
   - 改动文件哈希：`offline_tests/test_manual_save_anonymous.py`=`c7bb6a4511074ab309eebb07fbdf311a567b9d48913c040c8b46c54bed894594`、`test_migrate_ledger_snapshot.py`=`1554a017c820fdac43431a9d3e0b19e147125dfd317618e259d475fded362f76`、新增 `_anonymous_ns_scenario.py`=`ecdd9ba47858a54f289780967487c80728fa166574527aed02251885d1522565`、`_audit_support.py`=`da1bfcb599953281fdd0bde718bdbae456061de64d59d9a035917121a806509b`。

5. **扫描期一致性问题已定威胁模型并给出重设计方案（待用户决定）。** 设计文档 `docs/SCAN_CONSISTENCY_REDESIGN_20261107.md`（608 行，SHA-256 `bf9c91c2d01539ec48c05c867ebbc0eda45518f66ed482b3992a90b9fa6b0f68`；仅设计、不改门禁、未执行设备写探针）。RO 位不可依赖；推荐分层组合 L1 时间点视图 + L2 视图 tuple/generation bracket + L3 对现存曲库逐位置独立重读 + L4 账本 `published_sha256/size` oracle + L5 fail-closed 证据封存（可选 L6 无写者证明），并给出失败注入 I1–I14、升级判据 G1–G7、残余风险 R1–R12。
   - 设计期只读发现：曲库是 `/vol1/1000`（子卷 256）内普通目录；用户子卷 **>100,001 文件**（超过扫描器 100k entries 上限）且无嵌套子卷；`/tmp` 为 ext4（不能 reflink）；fnOS 已有 `@snapshot/1000/<日期>` 只读快照。默认拓扑建议 **T-B**（用户子卷快照 + 扫描器子树模式，最小变更）、**T-A**（曲库独立子卷，长期形态）、**T-C**（reflink 副本，备选；FICLONE 未验证）。
   - **需用户决定（D1–D8）**：D1 停写窗口范围与是否接受 Grade A；D2 数据布局 T-A/T-B/T-C；D3 是否创建扫描器专用只读 uid+ACL（属受控部署变更）；D4 是否授权隔离环境原生失败注入（不授权则扫描器只能保持 `unknown`）；D5 外部竞态是否允许自动重试一次；D6 ambiguous/重复位置裁决与 basename 证据来源；D7 扫描证据何时进入 A4 判据；D8 视图目录位置。
   - **状态**：本文为设计提案，**尚未独立复审、未实现、不改门禁**；实现前建议由 `final-reviewer` 复审设计并逐项落实 D1–D8 的用户决定。

6. **RO 快照可写：根因与缓解已验证（2026-11-07 上午）。** `docs/BTRFS_RO_ROOTCAUSE_AND_MITIGATION_20261107.md`（含脚本哈希与原始日志哈希）：同一内核、同一 loop btrfs 镜像，**不加 `trimacl` → RO 写入 EROFS；加 `trimacl` → 写入被接受**（根因是 fnOS `trimacl`/`trimafs2` 补丁，非 Btrfs 本身；未定位补丁代码）。已验证缓解：**M1** `-o ro` 挂载恢复强制（同子卷经 RW 路径仍可写，须叠 bracket）；**M2** `btrfs send`→`receive` 到独立 btrfs（无 trimacl）→ RO 强制 + 内容一致（最强独立视图，需全量拷贝+root helper）；**M3** reflink（FICLONE 在 `/vol1` 可用，filefrag 共享 extent、双向 COW）；**M4** 普通拷贝到 ext4。设计文档已追加 [§7 Addendum](E:/fnmusic-ext-dev/docs/SCAN_CONSISTENCY_REDESIGN_20261107.md)（749 行，114,285 B，新哈希 `6bef7134…`；N1 同步后旧前缀 89,481 B 仍 `ae7bc37f…`、文末戳 `96a7e092…` 已复核）。第 3 批证据独立复审最终 **PASS（无阻断）**：`docs/BTRFS_EVIDENCE_ROUND2_REVIEW_20261107.md`（`830ab5f9…`，50,508 B），F1/F2 已修正并复核，N1/N2 已收口；仍为"单机单次窗口 + 首次 stdout 未完整持久化"的有限 PASS。
7. **generation 语义已补证。** `docs/BTRFS_GENERATION_SEMANTICS_20261107.md`：数据/元数据/rename/truncate/ABA 恢复在提交后推进 generation；**`fsync(file)` 单独不推进，必须 `sync`/`syncfs`（等 35 秒也不保证）**；**普通读取可因 atime 推进（假阳性），`O_NOATIME` 与 `rw,noatime` 挂载均可消除**；并发 writer 可被 bracket 检出。原始日志/JSON 已从 NAS `/tmp` 固化到 [docs/evidence/20261107/](E:/fnmusic-ext-dev/docs/evidence/20261107/MANIFEST.md)（4 文件 + 哈希清单）。
8. **设备 unknown 续消解与部署异常。** `docs/DEVICE_INVENTORY_FOLLOWUP_20261107.md`：**设备上不存在 jobs DB**（全范围只读搜索；唯一 SQLite 为 musicbox 缓存 0 行）→ 路径仍 unknown 但"无 DB"成为新事实；FPK 2.10.2 与安装树 114 文件中 **113 一致、1 个不一致**（`webui-service/static/app.js` 有安装后补丁 `cache:"no-store"`，来源待查）；容器 NetEase-MusicBox 0.5.3 / Python 3.13.16；socket 600 root:root、peer 默认仅 root；`listen.sock` 不存在已解释为 takeover rename；升级/卸载白名单已提取（jobs DB/staging 不在其中）；`2.8.2-rollback` 为重建版（与历史 2.8.2 差 60 文件）→ 受支持回滚目标仍 unknown。
9. **§0.2 身份链路只读证据。** `docs/TRUSTED_INGRESS_READONLY_EVIDENCE_20261107.md`：外部未认证请求被 fnOS 安全码页拦截；`/app/` → root `trim_http_cgi`（Go，SHA-256 `7773bee8…`），无 token 时返回 `invalid token`，**伪造 X-Trim 头不能通过该层**；但**扩展网关信任 `X-Trim-*` 声明**——root 直连 socket + 伪造 admin 头 GET status 返回 200（实证 `G0_TRUSTED_INGRESS.md` 的 R1 在应用层成立），重复 identity 头会 400。**唯一剩余关键未知**：`trim_http_cgi` 在带有效会话时是否剥离/覆盖客户端自带的 `X-Trim-*` 头 → 需要一次真实登录（浏览器会话）才能验证；在此之前 §0.2 保持 BLOCKED。

10. **已部署代码异常分析（只读）。** `docs/DEPLOYED_CODE_ANOMALIES_20261107.md`：①FPK 2.10.2 与安装树 114 文件仅 1 处差异——`webui-service/static/app.js` 的 `manualSaveApi()` fetch 增加 `cache:"no-store"`；容器 `/srv` 与 repo 均 `22cde4ea…`，浏览器实际拿到补丁版；安全中立，来源最可能是 2026-11-01 部署窗口手工补丁（无脚本/日志证据）；升级/回滚会用 FPK 原版覆盖。②**2.10.2 启动与单曲保存都不读 jobs DB**（sqlite/jobs 引用=0；status.enabled 仅读 `.env`；设备历史上在"从无 DB"状态下已成功写出 4 个文件）→ **无 DB 不妨碍写文件**；唯一持久副作用是 `linkat` 发布到 target 曲库；当前 `ENABLED=true` 意味着写路径已就绪（但 target 是隔离测试目录 `/vol1/1000/fnmusic-test-20261031`，非生产曲库）；少见"发布结果不确定"会冻结 store 且无对账。③`2.8.2-rollback` 是混合树重建版，与历史 2.8.2 差 60 文件（23=当前 HEAD、34=两者皆非），**受支持回滚目标仍 unknown**，不得试探安装。
11. **`/vol1` 权限模型现场发现。** `docs/VOL1_PERMISSION_MODEL_FINDING_20261107.md`：受控实验显示 `/vol1`（trimacl）上 **POSIX mode 不是本地安全边界**——NAS 管理员 `kurumi` 可读写 root 0600 文件、可 connect root 0600 socket，`www-data` 可读 root 0600 普通文件（但连 socket、建 0700 目录被拒），`nobody`/`trim-media` 被正常拒绝；`/tmp`(ext4) 与 `/run`(tmpfs) 对照均按 POSIX 拒绝。**网关 L2（SO_PEERCRED allow-list）是实际边界**：非允许管理员连接被连接重置、无任何 HTTP 响应（fail-closed）。`TRUSTED_INGRESS_READONLY_EVIDENCE` 已追加 §9 更正：L1"socket 0600 ⇒ 仅 root"不成立，§0.2 安全论证改为 L1 限非管理员 + L2 fail-closed + trim_http_cgi token/头处理（后者仍未验证）。

12. **P1 验收证据 schema 草稿。** `docs/ACCEPTANCE_EVIDENCE_SCHEMA_20261107.md`（1,012 行，`38df19de…`）：EvidenceSet + 每 position 记录 + Draft 2020-12 JSON Schema + 14 条不变量；档位证据只接受 provider `data.level` reported token + 绑定 + 逐档 attempts + 字节矛盾检查 + 账本 `published_sha256/size` 绑定（扩展名/码率/请求档/URL/type/br/sr/UI/截图一律不得充当证据）；标签/封面/歌词/重复位置/逐项失败/索引播放各有判据与 16 条反例；列 G-Q/G-T/G-C/G-L/G-D/G-F/G-I/G-X 缺口与 Q1–Q7 用户决定。草案，未验收、未复审。
13. **开放决策清单。** `docs/OPEN_DECISIONS_20261107.md`：汇总设计 D1–D11 与本轮新出现的 U1–U8（开关关闭时机、app.js 补丁归属、回滚目标、secrets 权限模型、§0.2 登录验证、提交/推送策略、真实账号验收、隔离副本起服务授权），每项含推荐与"不决定会卡住什么"。

14. **扫描器候选能力改进（未接入产品，待独立复审）。** `scripts/verify_position_file_evidence.py`=`341dd4f4…`（31,009 B）、`offline_tests/test_verify_position_file_evidence.py`=`de28e935…`（35,222 B）。新增：`O_NOATIME` 全 open + EPERM→unknown（不静默回退）；扫描前后 `syncfs`/`sync` barrier 并记录 generation（失败→unknown）；root 可为 RO 快照内子树（GET_SUBVOL_INFO 校验所在子卷 RO，openat2 `RESOLVE_BENEATH` 不越界）；`--max-entries` 可覆盖（默认 100k，触顶 unknown）；`--evidence-profile independent-copy`（不假装 RO 语义、complete 恒 false、受 `_INDEPENDENT_COPY_VIEW_VALIDATED=False` 门）。`_BTRFS_GENERATION_RELOCK_GUARD_VALIDATED=False` 保持，旧 JSON 键保留、默认路径与旧版逐字节一致。测试：Windows 18 passed/20 skipped；NAS Linux 38 passed/0 skipped（两轮）。NAS 仅写 `/tmp`，服务 active、`/vol1` 未动。
15. **§0.1 生命周期/备份/回滚 runbook 草稿（未执行、待独立复审）。** `docs/LIFECYCLE_BACKUP_ROLLBACK_RUNBOOK_DRAFT_20261107.md`（1,327 行，117,588 B，`09b6d1fc…`）：W1–W6 写者分类、设备事实/未知、三个隔离候选（A `/tmp` 复制树、B 复用镜像、C 第二 fnOS/VM；A+B 不足以过 §0.1-3）、无 DB 备份 B1–B10 + 校验 + 恢复演练、窗口 10 步 runbook、回滚边界与红线、12 项待决策、§0.1 六条映射。关键风险：`KillMode=mixed` 下网关可能被 SIGKILL；升级白名单不含 jobs DB/曲库/暂存；`app.js` 补丁会被升级覆盖；`2.8.2-rollback` 不可作回滚目标；`/vol1` 的 0700 备份目录对管理员不保密。

16. **P1 schema 与权限/身份证据独立复审（PASS-with-limits，无阻断）。** `docs/ACCEPTANCE_AND_PERMISSION_REVIEW_20261107.md`（30,092 B，`cd39c372…`）：P1 schema 哈希/戳成立、内嵌 Draft 2020-12 经独立 meta-schema 校验 PASS、硬规则与 P7/账本/扫描器一致；但实现前须修 **S1–S4**（14 条不变量与 schema/判据 4 处互斥；`claim_scope` 无字段；playback 无 method/machine_readable 且"截图不当播放证据"未强制；fail-closed 不变量缺位置唯一/汇总计数/state≠published⇒failure/fallback⇒attempts/failure.code 固定集/profile⇒scanner+view），S5–S8 次要。权限/身份两份文档结论有对照实验支撑、未把管理员特权误写成漏洞、L1/L2 更正准确；残留 M1–M5（陈旧"仅 root"表述、过时未知项、代码预期 vs 观测混写、边界不足）——Lead 已修 M1–M4。已派 designer 修订 P1 schema（task-20）。

17. **扫描器候选复审（PASS-with-limits，无阻断）。** `docs/SCANNER_CANDIDATE_REVIEW_20261107.md`（16,767 B，`3571ce3a…`）：被审文件哈希一致；本地 Windows 18 passed/20 skipped、NAS Linux /tmp 38 passed/0 skipped 两轮一致；门关闭路径与旧版 stdout 逐字节相同（`0ac7e178…`，rc 2）；三硬门均 False、未接路由。发现：SC-1 原生 Btrfs 能力未验证（仅合成测试，NAS 非 Btrfs/root）；SC-2 非特权路径未原生执行；SC-3/SC-4/SC-5 次要。已派原生冒烟（真实 RO 快照/子树/非特权，task-23）。
18. **§0.1 runbook：Rev-1 复审 → Rev-2 复核 → Rev-3（待复核）。** Rev-1 复审 `docs/LIFECYCLE_RUNBOOK_REVIEW_20261107.md`（`17547232…`，F1–F12）；Rev-2 = `76867809…`（151,576 B）经复核 `docs/LIFECYCLE_RUNBOOK_REV2_REVIEW_20261107.md`（`2ca80471…`）判 PASS-with-limits（F2–F6/F8–F12 实质修复，F4 按代码纠正为 3 GET+3 POST），但仍须修 R1（停服后重写 `BK_PRE` MANIFEST）与 R2（`.env` 强 diff 误拒 + `os.replace` 未 `fchown`）。Rev-3 = `docs/LIFECYCLE_BACKUP_ROLLBACK_RUNBOOK_DRAFT_20261107.md`=`6c4ace21…`（165,249 B / 1,834 行，戳 `f0eca772…98d7f` 已独立复算）：R1 改为 B12 停服前冻结 MANIFEST/manifest.hash/freeze/selftest、§5.5 停服后对 BK_PRE 只读校验（不一致即 REFUSE）、仅 BK_FINAL 生成自描述；R2 改为 fchmod/fchown 保留 mode/属主 + 键级结构化判定 + restore_env；R3 改 T0/T15 两轮采样 + marker 硬前置；R4–R6 亦修。待 Rev-3 复核（task-30）。§0.1/§0.2 仍 BLOCKED，未执行任何窗口操作。
19. **P1 schema Rev-3（限定复审 PASS，无阻断）。** Rev-2 复审 `docs/ACCEPTANCE_SCHEMA_REV2_REVIEW_20261107.md`（`8494a793…`）指出 V-1/V-2；Rev-3 = `dec0aabb…`（119,555 B，戳 `ef864823…` 复算）已修：V-1 UUID 32hex（原始 16 B Btrfs UUID，非 SHA-256，64hex 拒绝）、V-2 `byte_scan` 三分支（independent_view/snapshot/copy⇒scanner+view；directory_listing⇒scanner 且 view=null；none⇒not_run/unknown+view=null），实测负例全部符合；V-3（不可 schema 化条款）归入实现侧 G-X3。Rev-3 复审：`docs/ACCEPTANCE_SCHEMA_REV3_REVIEW_20261107.md`（`ee8b0437…`）**PASS**；剩余仅 G-X3 语义测试未实现与采集/部署/设备门禁未解除。
20. **§0.2 认证会话对比实验计划。** `docs/SECTION_0_2_AUTHENTICATED_TEST_PLAN_20261107.md`：待用户自行登录 DSH 浏览器后执行 L1（浏览器只读 GET 正向链路）/L2（伪造 `X-Trim-Isadmin` 头对比，若能安全注入），含判定表、不做的事与证据格式；不接触凭据、不导出 cookie。

21. **扫描器原生冒烟（SC-1/SC-2 部分闭合，复审 PASS-with-limits）。** 证据 `docs/SCANNER_NATIVE_SMOKE_20261107.md`=`5bec1fbf…`（72,531 B）+ `scripts/scanner_native_smoke_probe.py`=`fd59c730…`；原始 `result.json`=`7fec8e60…`（44,319 B）。复审 `docs/SCANNER_NATIVE_SMOKE_REVIEW_20261107.md`=`ba9838b0…`：哈希/HARNESS/24 断言/6 场景逐项一致；harness 仅内存 patch 两门、仓库三门仍 False、无路由接线；真实 btrfs/runuser/GET_SUBVOL_INFO/syncfs/O_NOATIME 非 mock；C/D/E/F fail-closed；判定 **SC-1/SC-2 部分闭合**（单机单次、极小树、无并发/长扫描/M1 `-o ro`/G1 矩阵、非特权仅 kurumi）。Lead 已补 **N5**：`docs/SCANNER_NATIVE_SMOKE_RECHECK_20261107.md` + `docs/evidence/20261107/SCANNER_NATIVE_SMOKE_RECHECK.log`（`0c54fe9e…`，882 B）独立复观察确认探针根消失、子卷 49/0 匹配、`/vol1/1000` 47 项 `c78985ba…` 不变、/tmp 无残留、服务 active（MainPID 1870197、NRestarts=0）、挂载未变。
22. **G-X3 语义校验器已实现（待独立复审）。** `scripts/verify_acceptance_evidence_semantics.py`=`ec287c9e…`（49,722 B）、`offline_tests/test_verify_acceptance_evidence_semantics.py`=`08983a82…`（32,282 B）；Lead 本地 pytest：**44 passed**。把 schema 不可表达的 INV-15/16/17/22/23、fallback⇒attempts、位置计数等做成 fail-closed 校验器 + 正/负例；未接产品路由、未访问设备。

23. **文档哈希绑定与自校验戳审计（Lead，只读）。** 新增 `scripts/audit_doc_hash_bindings.py`（`956f4430…`）+ `docs/DOC_HASH_BINDINGS_AUDIT_20261107.md`：索引 295 文件、扫描 74 份 `.md`，**164 条有效绑定、13 个自校验戳全部重算通过、0 失效戳**、202 个历史/外部 token（历史版本哈希/被引戳值/NAS 侧未入库产物/前缀哈希，均非错误）。脚本退出码在有失效戳时为 1，可作收口门。审计为 13:08 快照，Rev-4 落地后需重跑。
24. **runbook Rev-3 两处代码级缺陷已被 Lead 独立复现（Linux root + kurumi 双轮）。** 新增 `scripts/repro_runbook_rev3_defects.py`（`4ed39842…`）+ `docs/RUNBOOK_REV3_DEFECT_REPRO_20261107.md`（`906fa46d…`，戳 `89e8f306…` 已验）：①R2 `os.fchmod(path,…)` 在 Linux/Windows 均抛 `TypeError: 'str' object cannot be interpreted as an integer` → `.env` 编辑必然失败；②R3 写入名 `w3.env.t0.sha256` vs 查找名 `w3..env.t0` 永不相等 → 3.5 恒 REFUSE、marker 永不生成。Linux 上 8/8 检查通过（root 与 kurumi 各一轮），并验证 fd 形式 `fchmod/fchown` 可把模式设 0600、属主保持调用者。已派 runbook Rev-4（task-32）修这两处。

25. **G-X3 校验器复审（PASS-with-limits）→ Rev-2 待办。** 复审最终版 `docs/SEMANTICS_VALIDATOR_REVIEW_20261107.md`（`ed047277…`，16,966 B，戳 `240c3d09…` 已复算；中间版 `b4920a00…` 作废）：26 checks、44 passed/0 skipped、失败码与 schema `$defs.reason_code` 37/37 一致、20+ 负例全 exit 2、只读无写盘、`not_checked` 诚实。需修：**G-2（重要）** `schema_version` 未白名单——复审实测把 `https://secret.example/token=SECRET` 放进该字段可 `result=pass/exit 0` 且 stdout 回显 secret（建议只回显固定 `0.1-draft-20261107`，否则 `<invalid>` 并 fail）；**G-3** `tier_requested=""` 时静默跳过 INV-18 检查；**G-4** `collection_version_manifest` 比文档更严（文档允许 null）；**G-5** INV-15 manifest_order 升序即 pass 属代理判定；**G-6** 补上述边界测试与 INV-19 第二个负例。**G-1**：Lead 摘要的 INV-17 口径有误，实现按文档正确，不改实现。已派 Rev-2（task-34）。
26. **runbook Rev-4 已交付（待复核）。** `docs/LIFECYCLE_BACKUP_ROLLBACK_RUNBOOK_DRAFT_20261107.md`=`74155b9e…`（171,830 B / 1,887 行，`REV4-HASH-STAMP=f212e9de…3f982` 已独立复算）：R2 改 fd 形式 `os.fchmod(fh.fileno(),…)`/`os.fchown(fh.fileno(),…)` 置于 `with os.fdopen` 内且在最终 fsync 之前（顺序 write→flush→fchmod→fchown→fsync→replace→dir-fsync，无 `os.fchown` 平台 fail-closed）；R3 统一 `w3.<tag>.{env,sources-data,cache-logs}.sha256` + 比对读 `w3.t0/t15.$f.sha256` + 存在性断言（缺失即 REFUSE 打印路径）；次要项（residual-procs 按 `$REPO` 过滤、marker 绑定时效、tar rc、§5.2-7、3.7 grep）亦修。待复核（task-33，要求真机实跑片段）。

27. **上游（javycoder/fnos_music_ext）已更新到 2.12.0；本分叉与上游严重分叉（2026-11-07 只读核查）。** 上游发布：`v2.11.0`（2026-10-29）、`v2.12.0`（2026-11-05，FPK `2.12.0-8`，sha256 `bcf93c76…`，适配飞牛音乐 1.0.10）；本地/设备仍是 `2.10.2`。`git fetch` 后核对：我方 HEAD `cf843a4` 与上游 main `101caf7` 为 **386 ahead / 469 behind**，merge-base = 初始提交 `6a09dcd` → 不是"简单 pull"，而是长期独立演进（我方另有 `proxy/manual_save*.py` 一整套手动保存/歌单代码，**上游没有**，属我方新增）。与本次工作直接相关的上游改动：**扫库时间窗**（`72ac2e9 feat(tee-save): 落盘后曲库重扫支持 JSON 请求体与可配置扫库时间窗`、`3a6e6e6` 修调度漏洞/认证重放/安装源覆盖）——正是 P0-2 在解的"扫描窗口"；**降权后以临时 root 身份只读官方音乐库**（`dd19e81`）——正是我们 `VOL1_PERMISSION_MODEL_FINDING` 发现的 ACL 问题的上游解法；还有"官方库只读权限覆盖打开→查询→取完→关闭全过程 + 只读与降权用同一并发租约""实际交付格式按 `type`/`level` 而非 Content-Type/目录启发""音质七档逐级下降不回升探档"等。结论：我方设计需与上游这些做法对齐而非重复造；是否升级到 2.12.0 / 是否 rebase 需用户决策（升级属 §0.1 门禁动作，且当前回滚目标 unknown）。未做任何合并/切换/设备变更。
28. **runbook Rev-4 复核（真机实跑）：PASS-with-limits，抓到 3 处只有实跑才暴露的缺陷。** 报告 `docs/LIFECYCLE_RUNBOOK_REV4_REVIEW_20261107.md`（`7ace09c1…`）：①§5.3:1104 f-string 含反斜杠 → 目标 **Python 3.11.2** 上 SyntaxError（PEP 701 仅 3.12+）→ editor rc=1 + validator REFUSE（单行预计算后真机通过：rc=0、mode/uid/gid 600/1000/1000 保留、export+行尾注释保留、两键 false、二次幂等）；②§5.5-4.0 `grep -qx 'status=exited'` 与真实 `status=exited exit=0` 不匹配 → 恒 REFUSE；③§5.4-3.5 ss 断言把官方 `trim_music` socket 的 12 条 established 算入 → 真实窗口必误拒。R1/R4–R6 未回归、附录 E 18/18 一致、服务/容器/vol1 未动、/tmp 已清理。已派 Rev-5（task-35）。
29. **G-X3 Rev-2 已交付（待复审）。** `scripts/verify_acceptance_evidence_semantics.py`=`f448fd0e…`（53,859 B）、`offline_tests/test_verify_acceptance_evidence_semantics.py`=`2fc2946a…`（36,649 B）；修 G-2（`schema`/`schema_version` 只回显固定常量，不匹配 fail + `<invalid>`，已用复审原攻击串复现 exit 2 且 stdout 无 secret）、G-3（空 requested → unknown + exit 2）、G-4（`collection_version_manifest` null 允许、非 null 才 64hex）、G-5（改名 `INV-15.manifest_order_ascending_proxy` + details 标 proxy）、G-6 补测；本地 pytest **51 passed / 0 skipped**、baseline 仍 26 checks、失败码仍 37 且与 schema 一致。

## 30. 迁移到上游 2.12.0 基线（2026-11-07 完成，待独立复审）

用户决策「以最新的上游为基准」后已完成迁移，**设备未做任何变更**（未升级/未停启/未改配置）。

| 项 | 值 |
| --- | --- |
| 上游基线 | `javycoder/fnos_music_ext` `v2.12.0` = `71ade6b`，`VERSION` 2.12.0-8 |
| 新分支 | `codex/fnmusic-2.12-baseline` @ `406c4d5` |
| 新工作区 | `E:\fnmusic-ext-212`（独立 worktree；旧工作区 `E:\fnmusic-ext-dev` 保持不动） |
| 迁移报告 | `docs/MIGRATION_TO_2_12_0_20261107.md`（方法/22 处冲突解决/5 处回归修复/验证证据/剩余风险） |
| 相对 v2.12.0 | 181 个文件差异（含我方 74+ 新增：manual_save 全套、gateway_identity、离线测试、全部 20261107 证据与复审文档、候选脚本） |

**验证（NAS `/tmp` 真实 Linux）——两个方法必须分开看**：
- 方法A（系统 python + `PYTHONPATH` 依赖）：`proxy/tests` 42 failed / 3128 passed，失败集与纯净 v2.12.0 逐条一致；但此法下 `test_maintenance_startup.py` 的子进程会重置 `PYTHONPATH` → 8 个假失败。
- 方法B（真实 venv，子进程可 import）：新树 **31 failed / 3268 passed / 4 skipped** vs 纯净 **64 failed**；**「仅新树失败」= 0 条**，新树修复纯净版 33 个失败 → **合并没有引入新失败**。
- 其他：lxmusic 2=2；infra 2=2（缺 PIL）；JS `test_app_js` **193/193**、`public_playlists_frontend` 14/14、llm 用量 UI passed；`offline_tests` 按专用隔离协议在真机 **kurumi 494 passed / 3 skipped / 0 failed**（root 下 1 个失败属预期）；**候选能力在新基线上复验**：扫描器位置证据校验器单测 **38 passed**（真机 Linux，kurumi 与 root 一致）、G-X3 语义校验器 **51 passed**（Windows 与 Linux 一致）、文档哈希绑定审计 **STALE 0**（360 文件 / 81 文档 / active 151 / valid stamps 17，Linux 与 Windows 一致）。限制：扫描器的 Btrfs 只读快照端到端验证仍无法在 `/tmp`（ext4）进行，需 `/vol1` 上的只读探针，属门禁动作。

**过程中的错误与真实缺陷（已纠正并记录）**：
① 首次合并误用 `snapshot/pre-212-worktree` 标签（当时指向 `cf843a4`，漏掉 92 项未提交改动）→ 已用补丁完整补入（94 文件零冲突），并把两个 snapshot 标签重指 `2d35f63`；
② 我方旧仓库 318 个文本文件为 CRLF、上游 LF → 已全部规范化为 LF（未规范化时 `sh` 直接解析失败）；
③ 区分环境噪声与真实回归（先在纯净树上取基线再比对）；
④ **维护模式降权缺陷（真代码 bug）**：上游 2.12 新增 `detect_library_dir()/_drop_privileges()` 在 `lifespan` 无条件执行，合并后维护模式进程也会降权 → 特权维护操作会失败；已加 `if not maintenance_startup:` 守卫（`ad880b4`），且该缺陷只有用统一 runner 跑 guard 保护的测试才能发现；
⑤ 两个 Linux-only 离线测试缺陷（Windows 绿/Linux 红）：`test_bind_mount_socket_probe` rename 后在错误路径重建目录、`test_restore_fixture` 期望值在 mock 退出后才取样 → 已修（`8b0ca6e`），真机离线套件转绿；
⑥ 报告首版 5 处数字/表述不实（纯净 passed 1776→1726、webui 7F/330P→8F/452P 等）由独立复审指出并已更正（`617c783`）。

**行为变更提示**：`FNMUSIC_TEE_SAVE_ENABLED` 在新基线默认 **true**（上游 2.12 官方行为），本项目旧分支曾默认 false；需保守部署时在 `.env` 显式设 false。

**复审状态（两轮，均为独立复审）**：
- 验证证据半：`docs/MIGRATION_2_12_EVIDENCE_REVIEW_20261107.md`（test-reviewer）**PASS-with-limits**，指出并已更正报告 5 处数字；
- 结构/特性/冲突半：`docs/MIGRATION_2_12_REVIEW_20261107.md`（native-reviewer）**最终 PASS**，F1/F2/F3 全部解除；自校验戳 `ea167ce0…` 已独立重算一致。

**迁移最终判定：完成（HEAD `0272096`；两轮独立复审 PASS / PASS-with-limits）。**

**剩余**：设备升级仍受 §0.1 门禁与 unknown 回滚目标约束；依赖版本偏新（fastapi 0.162/pytest 9.2 高于上游下限），CI 应按上游锁定版本复跑；`offline_tests` 的 Linux 用例需按专用隔离 runner 协议执行（kurumi 494/3/0 已通过）；旧工作区在复审通过前保留。

**迁移收尾状态（2026-11-07 19:05 CST 复核）**：
- 新基线分支 `codex/fnmusic-2.12-baseline`，HEAD `0807550`；工作树 clean；**未 push**（远端 `origin` 只有 `main` = `839fd31` 与 `codex/fnmusic-prelaunch-20261025`）。
- **复审绑定**：两轮复审结论绑定 `1c2686f`/`8b0ca6e`；此后提交仅为文档（`0272096`/`5712372`/`0807550`，`git diff --name-only 1c2686f..HEAD` 仅 `docs/MIGRATION_*.md`），不影响结论。
- **P2 待决策**：是否把迁移分支 push 到 `origin`、是否合并到 `main`（当前默认：未获明确决定前不推送）。
- 两轮独立复审均通过：证据半 PASS-with-limits（并已按其更正 5 处数字）、结构/特性/冲突半 **PASS**（F1–F3 全解除，自校验戳 `ea167ce0…` 已独立重算一致）。
- 设备全程未变更（只读复核）：`fnmusic-ext.service` active/running、MainPID `1870197`、NRestarts 0、InvocationID `53d953f3…`（与迁移前一致）；`/vol1` 挂载选项不变；扩展包版本仍 `2.10.2`；`/vol1/1000` 条目 46 + 隐藏 1 = 47（与上次记录一致，无新增/删除）。
- `/vol1/1000` 内仍存有**历史探针/测试目录**（如 `fnmusic-test-20261029/20261031`、`*-staging`、`bind-sock-btrfs-*`、`btrfs-sock-probe-*`、`fnmusic-guard-accept-20261101*`）：均为本项目早前验证产物、非生产数据；**清理需用户授权**（属设备写操作，需确认清单 + 校验删除），本次未动。

**runbook Rev-5 复核完成（2026-11-07，任务板全部收口）**：
- 报告 `docs/LIFECYCLE_RUNBOOK_REV5_REVIEW_20261107.md`（整文件 `f038f864…`，自校验戳 `7e265fce…`）：**PASS-with-limits**。
- **真机 Python 3.11.2 片段测试 27 PASS / 0 FAIL**：§5.3 f-string 修复（LF/CRLF、export/注释保留、mode/owner 640/600+1000:1000、二次幂等）、键级校验 A–F、`grep '^status=exited( |$)'` 命中且拒绝 running、`ss` 官方 12 条+本应用 0 条不误拒/本应用 1 条能检出。
- 唯一 F1（次要）：附录 E 中 `docs/MANUAL_SAVE_PLAYLIST_JOB.md` 绑定为旧版 118,962 B / `4b5610ce…`，当前磁盘为 117,678 B / `c3c17774…`。**处置：按 runbook 附录 E 既有规则「窗口内必须重算，旧值仅作追溯」接受，不修改被审文档**（避免改变被审字节、使复审绑定失效）。不阻断。
- 设备未变更：服务 MainPID/NRestarts 前后一致，NAS `/tmp` 已清理。

**任务板状态**：除本轮新增的迁移复核/证据复核/runbook 复核已完成外，**无 pending 任务**。下一步唯一实质动作是**按 runbook 开真实部署窗口**（备份 → 停服/停容器 → 安装/升级 → 启动健康检查 → 验收 → 回滚预案），属设备写操作，**需用户明确授权**。

**P1 验收证据「保存时采集」（2026-11-07 推进，仍未接流水线）**：
- `proxy/acceptance_capture.py`（纯 stdlib，不 import `proxy.app`）：EvidenceSet 组装（summary 由 position 派生、record_sha256 规范化重算、脱敏自检）+ **provider 白名单抽取**（quality/container/metadata/cover/lyric/integrity；URL 只记存在性、md5 归一、level 不在阶梯不推断等价、trial 检测、integrity 判定矩阵）。
- `scripts/observe_delivered_evidence.py`（470 行，只读）：`O_NOFOLLOW` 读 + 单遍 sha256/md5 + ffprobe/ffmpeg；产出 schema §2.4.3 全字段（basename_ref/stat/audio/decode/tags/cover/lyric/可选 mode_owner），证据落受控目录；缺工具显式失败（exit 3）。
- 测试：`offline_tests/test_acceptance_capture.py`（28）+ `test_observe_delivered_evidence.py`（13）。**NAS 真机 41 passed**（含 ffprobe/ffmpeg 端到端：WAV pcm_s16le 8000/1ch、带标签 MP3 44100/2ch）；Windows 38 passed / 3 skipped。结构契约：抽取/观测结果嵌入 EvidenceSet 后 G-X3 `_structure_issues` 零违规。
- 设计：`docs/ACCEPTANCE_CAPTURE_DESIGN_20261107.md`（§4.0 抽取、§4.1 观测器、5 个未决问题）。
- **门禁不变**：`PIPELINE_INTEGRATION_ALLOWED=False`，模块未接入保存路径；剩余 P1 缺口 = 真实保存时挂钩（需部署窗口）+ `byte_scan` 独立视图（受扫描器硬门阻塞）。

**本轮（目标第 3 轮）候选能力复验与 P1 端到端（2026-11-07）**：
- 证据文档 `docs/P1_E2E_AND_SCANNER_REVALIDATION_20261107.md` + 复现脚本 `scripts/e2e_scan_failclosed.sh`、`scripts/e2e_p1_pipeline.sh`。
- 扫描器 fail-closed 复验（NAS `/tmp` ext4 副本、non-root）：`independent-copy` → `complete=false`、`ro_semantics=unavailable`、`O_NOATIME`、`syncfs` barrier、`identity=ok`、positions `unknown`、rc=2；`btrfs-ro-snapshot` 在 ext4 上 fail-closed；前后文件 sha256 不变。**Btrfs RO 路径仍未验证（需 /vol1，门禁动作）。**
- P1 端到端（真实 ffprobe）：观测（真机 WAV）→ 白名单抽取（含伪 secret provider 响应）→ EvidenceSet → G-X3 CLI：`result=pass`（26/26 checks）、`violations=[]`、`summary.overall_verdict=unknown`、`find_sensitive_leaks=[]`、证据目录无 token/cdn 泄漏。
- 全量离线套件真机（kurumi + 专用隔离）：**535 passed / 3 skipped / 274 subtests**（迁移收尾 494 → 新增 41）。
- 记忆同步：Hindsight `ingest_document` 仍返回 **402 Insufficient credits**，无法写入；所有结论只落在本交接与 `docs/`（已知限制）。
- 本轮创建的 NAS `/tmp` 可弃目录已清理；保留 `/tmp/fnm212*`（工作副本/依赖/venv）供复验；`/tmp` 另有**更早会话遗留**的探针目录与日志（属历史证据，未删）。
- 设备未变更：服务 MainPID `1870197` / InvocationID `53d953f3…` / NRestarts 0；`/vol1/1000` 47 项（含隐藏）。

## ⚠️ 当前权威交接：`HANDOFF_20261107_DEPLOY.md`（2026-11-07 20:20）

应用当前处于**已卸载**状态（`/vol1/@appcenter/fnmusic-ext` 不存在、service 不存在），用户已授权**安装 2.12**。
安装包（`cd5d71ff…`）、回滚包（2.10.2 `77bb7566…`、2.8.2 `1379e2e9…`）、配置备份（`aaf75e6e…`）、
保留数据（`/vol1/fnmusic-ext-data`）全部就绪。**下一步、步骤、回滚与责任说明见 `E:\fnmusic\HANDOFF_20261107_DEPLOY.md`**。

## 门禁状态（未变）

- `docs/MANUAL_SAVE_PLAYLIST_DEPLOY_CHECKLIST.md` §0.1 生命周期门：**BLOCKED**（无停/启/回滚验证、无停写前备份与隔离恢复、无一致快照来源证明）。
- §0.2 身份与路径门：**BLOCKED**（另因 `FNMUSIC_MANUAL_SAVE_ENABLED=true`、`PLAYLIST_ENABLED` 缺失；身份头来源与生产路径拒绝矩阵未验证）。
- 验收手册真实歌单：**BLOCKED**（部署版本 2.10.2 不含整歌单代码；jobs DB 路径 unknown；未获授权真实音频全链路）。
- 本轮**未**停止/启动/重启服务、**未**改配置、**未**安装/回滚、**未**写生产曲库/暂存/账本；`/vol1/1000` 顶层条目运行前后一致，探针树与子卷已核验清理。

## 下一步（按优先级）

1. **处理复审 F1/F3**：为匿名暂存候选补真实内核失败路径与合同 6 类故障/竞争场景（目标目录 `EROFS`、磁盘满、fsync/write 失败、被替换、多描述符、部分封条、peer 关闭、读取期 size/seal 变化、64 MiB 边界、不写盘断言），再交独立复审。生产管线仍不得接入。
2. **解决 jobs DB 路径 unknown**：按当前配置解析规则（网关 repo `.env` 优先、缺键回退进程环境；单曲路由 `manual_save_route.load_config()`）确认实际路径；若无法确定，保持停止部署。**不得**靠猜测默认值或改生产配置"修复"。
3. **重新设计扫描期一致性**：RO 位不可依赖。候选方向：停写后一次性快照 + 扫描前后 generation 对比 + 逐文件独立重读校验，或扫描副本而非快照；设计需针对"写入推进 generation、仅切标志不推进"的行为做失败注入验证，再交独立复审。`_BTRFS_GENERATION_RELOCK_GUARD_VALIDATED` 保持 `False` 直到有针对性证据。
4. **§0.1 生命周期**：在隔离副本上验证停/启/健康检查/失败恢复与回滚，含在途任务重复派发检查、停写前独立备份（SQLite backup API）与隔离恢复验证；通过后再按验收手册做真实音频单曲与整歌单验收。
5. **并行会话协调**：同一工作区/同一 NAS 上有另一会话并行推进（已产生重叠文档与一次探针树清理）。写入前先检查文件 mtime/哈希；证据文档被外部修改时以哈希绑定版本+独立复审为准；避免同时执行 `/vol1` 写探针。
6. **Project Memory V2**：扩展 worktree 的 `STATE.md` 超过 V2 工具读取限制，`memory-status` 被拒绝；按规则**不得绕过**。已把进展写入本文件；恢复 V2 记忆需要用户决定如何处理超限 STATE。

