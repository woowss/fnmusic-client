# FNMusic 项目补充交接（Codex）

**记录时间：2026-11-01 21:25 JST**  
**动态状态提醒：**本文把较早交接记录与本轮观察分开标注。分支、文件、服务、保存开关、残留探针目录及设备状态都可能变化；下一位操作者须在任何操作前重新核对。用户已明确授权本项目所需 NAS root 操作；本轮仅要求写交接，未选择此前提出的两条后续方案，不因此推定方案选择；执行时仍核对实时状态、保护数据并遵守具体适用规则。本文不是部署报告。

## 1. 用户目标与当前完成度

用户最终希望在飞牛音乐原生界面正常播放，并能从 FNMusic 扩展界面明确选择单曲保存或完整歌单保存。保存时须准确选择音质；源文件格式应保持不变，仅将实际 NCM 文件转换为 FLAC；封面、歌词、艺人和专辑信息应正确保存；重复歌曲不得静默去重，且结果应逐曲可核对。

**尚未完成：**单曲保存流程曾有设备侧接受记录，但不能据此认定当前安装版与真实保存链路已经验收。用户选择整张歌单的保存、生产集成和完整端到端验收仍未完成。当前手工保存开关的本轮状态没有独立复核。

## 2. 扩展仓库的工作区快照

本节所列 Git 状态来自本轮记录的扩展仓库快照；继续工作前应重新运行只读 Git 状态检查并核对文件哈希。

- 仓库：`E:\fnmusic-ext-dev`
- 分支：`codex/fnmusic-prelaunch-20261025`
- HEAD：`f5fe3836d80d43af4b09ed2337e435431bc22cfc`
- 工作区有五个已跟踪修改：
  - `docs/OFFLINE_PLAYLIST_SAVE.md`
  - `docs/OFFLINE_SAVE_JOBS.md`
  - `offline_tests/test_manual_save_jobs.py`
  - `proxy/manual_save_playlist.py`
  - `proxy/tests/test_manual_save_playlist.py`

以下三个未跟踪文件是原有受保护工作，严禁覆盖、删除或重置：

- `docs/OFFLINE_VERIFIED_PIPELINE.md`
- `offline_tests/test_manual_save_verified_pipeline.py`
- `proxy/manual_save_verified_pipeline.py`

此外，R2、Btrfs、`/run` 和 bind 探针的脚本、测试与文档也处于未跟踪状态，必须保留：

- `docs/BIND_MOUNT_SOCKET_PROBE.md`
- `docs/BTRFS_SOCKET_PATH_PROBE.md`
- `docs/R2_ISOLATION_PROBE.md`
- `docs/RUN_SOCKET_PATH_PROBE.md`
- `offline_tests/test_bind_mount_socket_probe.py`
- `offline_tests/test_btrfs_socket_path_probe.py`
- `offline_tests/test_r2_isolation_probe.py`
- `offline_tests/test_run_socket_path_probe.py`
- `scripts/bind_mount_socket_probe.py`
- `scripts/btrfs_socket_path_probe.py`
- `scripts/r2_isolation_probe.py`
- `scripts/run_socket_path_probe.py`

当前 bind probe 候选快照的 SHA-256：

| 文件 | SHA-256 |
|---|---|
| `scripts/bind_mount_socket_probe.py` | `F515EB53D522FCA905D5EBB9693A51972E20B465C50503E0B1A9C4647896878C` |
| `offline_tests/test_bind_mount_socket_probe.py` | `A3003DC60E20D8B7B46B4ACB6EA814430537206AEB8D6F13865187B12B05B0FC` |
| `docs/BIND_MOUNT_SOCKET_PROBE.md` | `F9B918EB47956FB6B369B22207E88274CE195069E9D82EFDD3AD694733FBA504` |

哈希仅标识上述候选快照，不代表代码安全或通过审查。任何继续修改都应重新计算哈希并更新审查绑定。

## 3. 已有代码验证与审查结果

- 之前的歌单批量失败消息修复经过独立审查为 **PASS**；当时自动化测试结果为 **585 passed, 2 skipped**。该结果绑定于当时审查的代码快照，不自动覆盖后续变更或证明 NAS 当前部署正确。
- 账本崩溃恢复测试经过独立审查为 **PASS**；当时结果为 **37 passed, 50 subtests**。这是已有保护性测试证据，不是本轮重新执行的结果。
- bind probe 当前候选在最终审查中为 **FAIL / P1**。已自动返工两轮，次数用尽。审查指出：权限模式位及未发现 POSIX ACL，不能证明此 NAS 上 Btrfs 路径可信；候选检查仍可能把不安全路径判为可用。因此该候选不得运行、不得据此批准上线，也不能把问题描述为已修复。

## 4. NAS 观察：历史记录与本轮证据

以下身份与网络观察不包含密钥、口令或令牌。`kotomi-root` 是已验证可获得 UID 0 的 SSH 别名；这只记录既有连接能力，不构成本文对后续 NAS 操作的授权。

### 本轮只读观察记录

- 设备别名：`kotomi-root`；观察到 UID 0。
- `fnmusic-ext.service` 当时为 active。
- 应用目录中的版本标记为 `2.10.2`。
- 用户普通登录 UID 1000 属于 `Administrators` 组。
- 在本地 8774 端口，请求 `/api/status` 不带管理员头返回 403；带自行构造的 `X-Trim-Isadmin:true` 返回 200，响应正文已丢弃。这说明该本地接口对当前网络可达性和身份边界需要继续核验；不能外推为公网可达，也不能推断非 Administrators 用户的结果。
- 生产 gateway socket 当时观察为 `root:root`、模式 `0600`。UID 1000 的连接曾成功到达网关后触发 reset；不要将该现象说成文件 DAC 拒绝，也不要据此断言其已经取得有效网关会话。

### 旧交接记录（未在本轮独立复核）

2026-11-01 17:45 的交接记录称手工保存开关为 `enabled:true`，并记录了测试库目标位置。本文未重新验证该开关或目标路径；执行前应重新检查。尤其应考虑另一个 DeepSeek Harness 会话可能正在并行操作同一 NAS，先协调当前状态。

### 隔离实验的边界

- 在单独创建的 Btrfs 测试目录上，分别测试 0755、0777 和观察到的精确 ACL；UID 1000（GID 1001、补充组 1000、零 capability）均曾成功连接 root-owned 0600 模拟 socket、重命名/替换目录项，root 侧随后观察到假 socket。由于生产应用目录的 `st_dev` 与实验目录不同，这不能证明生产 socket 已被替换；真实机制仍未知。
- 在 `/run` tmpfs 的 0755 环境实验中，同一测试身份连接 root socket 和重命名时收到 EACCES；0777 阳性替换实验成功。这仅说明该次实验条件下的结果，不能证明正式 gateway 对 `/run` 路径兼容。
- 飞牛官方 gateway 注册文档说明 `gatewaySocket` 填安装 target 下的文件名，而不是绝对路径：[Gateway registration](https://github.com/fnnas/fnnas-docs/blob/main/docs/core-concepts/gateway-registration.md)。因此不能仅凭 `/run` 实验推断官方注册方式支持绝对路径。

## 5. 探针残留与清理约束

bind probe 在 2026-11-01 的 setup 阶段 ACL 精确匹配校验失败（实测 `getfacl` 条目相同但 mode 为 `0700`，具体原因未证实），在启动 namespace worker 或挂载之前即 **BLOCKED**。可能残留目录如下：

- `/run/bind-sock-run-53697955ef7bf96665d091cc75d92a32`
- `/vol1/1000/bind-sock-btrfs-08bc2bdc6966b3afd642b185f30a3878`

其中含模拟目录和 socket，但没有完整的逐对象创建 inode 账本。**不得按路径名信任归属，不得按名称递归删除或自动清理。**本轮只读核对在当前 namespace 未见匹配 bind-sock 挂载或匹配监听；这不能证明其他 namespace 中不存在挂载。

以下两个空根目录也曾保留，应先核实后再考虑任何处置：

- `/run/sock-path-probe-ea403557cf24a0dc780ace09ff002f02`
- `/vol1/1000/btrfs-sock-probe-5abd658ffc52a568787c3b3b557185b5`

R2 的 `/tmp` 探针已记录为完成清理。该结论仅针对此前那次探针，不替代当前核对。

## 6. 下一步与权限边界

用户已明确授权本项目所需 NAS root 操作；本轮仅要求写交接，未选择此前提出的两条后续方案，不因此推定方案选择；执行时仍核对实时状态、保护数据并遵守具体适用规则。本轮文档编写仅进行 NAS 只读状态核对，未执行写入、重启或配置更改。bind probe 的失败审查已将设计决策交回用户：选择另立隔离 Btrfs 镜像方案合同，或改用另一种安全架构。此前未得到该决策；当前不得将其虚构为已批准。若考虑新的 loop 镜像方案，主机级共享的 loop 设备并不会因私有 namespace 自动隔离，须另行制定合同与审查。

继续之前应：

1. 与正在运行的 DeepSeek Harness 会话协调 NAS 写操作及保存开关状态。
2. 只读复核当前 Git 分支、HEAD、工作区和上列文件哈希，保护五个已跟踪改动、原三个受保护未跟踪文件及全部探针候选。
3. 等待用户明确选择 socket 安全架构；在新的设计合同和审查完成前，不运行当前 bind probe 候选。
4. 对任何 NAS 残留先建立可信的逐对象身份与挂载核对依据；没有依据时保留，不按名字递归清理。
5. 后续仍须完成用户选择整张歌单的保存、质量与元数据验证，以及真实安装环境的端到端验收。

## 7. 项目记忆状态

扩展项目记忆标识记录为：项目 UUID `72440c04-87a8-4538-9d2e-0a598b27eac5`，Worktree-ID `784f1c98-9e86-4962-9327-3a6f936e775b`。当前 Worktree `STATE.md` 超出 helper 能处理的限制，snapshot/write 流程受阻。不得手工截断、覆盖或绕过版本校验；需要另行安全恢复记忆状态。该限制不改变 Git 工作区或 NAS 的事实状态，也不授权修改项目记忆。

---

本交接是基于已记录证据的状态汇总，不是审查 PASS、部署报告或 NAS 操作批准。开始任何后续操作前，应确认上述动态状态仍成立。