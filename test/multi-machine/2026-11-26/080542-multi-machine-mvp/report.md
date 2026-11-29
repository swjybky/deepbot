# 多机协同、单宿主执行与 Bot 右键迁移验证报告（安全加固与统计口径修订版）

## 一、运行环境、修复范围与验收口径

- **日期**：2026-11-26
- **Git Commit 基线**：`4a5ac0b`（叠加工作区修复：宿主复登挑战-响应身份绑定与基准口径修正）
- **OS / 显示环境**：Linux，GTK / X11（`GSK_RENDERER=cairo`、`GDK_BACKEND=x11`，`DEEPBOT_VERIFY_XVFB=/var/tmp/deepbot-xvfb.QQmuTl/usr/bin/Xvfb`）
- **Node.js**：`v26.13.1`
- **Verify Run ID**：`5a5aae7ca564e075`（`sourceVersion: bfad6bd265bcd4311579cbefc7e085cfcd1fed1abba791e0abc5e9bb319a4e26`）
- **本轮核心修复**：
  1. **宿主注册/登录/复登私钥持有证明（PoP）与身份不可变性**：
     - [`db.ts`](../../../../packages/coordinator/src/db.ts) 新增 `auth_challenges` 元数据表（仍零明文聊天/附件/模型凭据）。
     - [`auth.ts`](../../../../packages/coordinator/src/auth.ts) 与 [`server.ts`](../../../../packages/coordinator/src/server.ts) 新增 `POST /api/v1/auth/challenge`（60s 短时一次性随机挑战，严格绑定 `purpose`、`accountId`、`email`、`hostId`、`deviceId`、`label`、`platform`、`signPubKey`、`boxPubKey`、`pubKeyFingerprint` 及 `inviteCodeHash`）。`/api/v1/auth/register` 与 `/api/v1/auth/login` 必须提交挑战 ID 与 Ed25519 签名；对已注册 `hostId` **彻底移除公钥字段更新**，严禁替换 `signPubKey`、`boxPubKey`、`pubKeyFingerprint` 或 `deviceId`；验证失败或字段不匹配时原子烧毁挑战；设备撤销时同时清理在途挑战。
     - [`crypto.ts`](../../../../packages/agent/src/multihost/crypto.ts)、[`identity.ts`](../../../../packages/agent/src/multihost/identity.ts)、[`manager.ts`](../../../../packages/agent/src/multihost/manager.ts) 适配 Sidecar `account.login` 先向 Coordinator 拉取挑战、校验绑定字段并用本地 `signPrivKey` 签名后登录/复登。
  2. **基准报告统计口径修正**（[`perf-benchmark.ts`](../../../../packages/coordinator/tests/perf-benchmark.ts)）：
     - 场景名称更正为 `wan_80ms_2mibps_idle` 与 `wan_80ms_2mibps_concurrent_bulk`，带宽准确标注 **`2 MiB/s`（`2,097,152 B/s` ≈ `16.78 Mbps`）**。
     - 明确模拟代理每跳 RTT `80 ms` 在 `Host B <-> Coordinator <-> Host A` 双跳中继下对应 **`160 ms` 往返下限**，实测 P50/P95（约 `180–234 ms`）与此匹配。
     - 派工 `remoteCommandHostAck` 明确标注 **3 样本（小样本，仅供参考，P95 等于最大值）**。
     - `coordinatorResources` 中 RSS/CPU 明确标注为 **同一基准 Node.js 进程总计（含 `CoordinatorServer`、`SimulatedWanProxy` 与两台同进程测试宿主 `appA` + `appB`）**，仅控制/大包收发字节和帧数为 Coordinator 独立计数。

## 二、协调服务（Coordinator）部署与运行说明

详细说明见 [`packages/coordinator/README.md`](../../../../packages/coordinator/README.md) 与 [`references/features/multi-machine.md`](../../../../references/features/multi-machine.md)。

1. **安装与类型检查**：
   ```bash
   pnpm install --offline
   pnpm --filter @deepbot/coordinator typecheck
   ```
2. **显式预置账号或签发一次性邀请码**（默认单账号模式 `DEEPBOT_COORDINATOR_SINGLE_ACCOUNT=1`）：
   ```bash
   pnpm --filter @deepbot/coordinator provision -- \
     --db /var/lib/deepbot-coordinator/coordinator.sqlite \
     --email me@example.com \
     --password 'your-strong-password'

   # 或生成一次性注册邀请码（--ttl-hours 默认 24）
   pnpm --filter @deepbot/coordinator create-invite -- \
     --db /var/lib/deepbot-coordinator/coordinator.sqlite \
     --email me@example.com
   ```
3. **启动协调服务与 Caddy 自动 TLS 反向代理**：
   ```bash
   DEEPBOT_COORDINATOR_DB=/var/lib/deepbot-coordinator/coordinator.sqlite \
   DEEPBOT_COORDINATOR_HOST=127.0.0.1 \
   DEEPBOT_COORDINATOR_PORT=8787 \
   pnpm --filter @deepbot/coordinator start
   ```
   参考 [`packages/coordinator/deploy/Caddyfile`](../../../../packages/coordinator/deploy/Caddyfile) 将 `coordinator.example.com` 反代至 `127.0.0.1:8787`（启用 `flush_interval -1` 透传 `/ws/v1/control` 与 `/ws/v1/bulk`）。客户端对非回环地址强制要求 `https://` / `wss://`。

## 三、全量自动校验与测试结果（全部于最终代码编辑后重跑）

| 验证项 | 命令 / 渠道 | 结果 | 耗时 / 关键详情 | 原始日志 |
| --- | --- | --- | --- | --- |
| `@deepbot/coordinator` 类型检查 | `pnpm --filter @deepbot/coordinator typecheck` | 通过 (`exit 0`) | `$ tsc --noEmit` | [coordinator-typecheck.log](logs/coordinator-typecheck.log) |
| `@deepbot/coordinator` 单元 + PoP 认证安全 + 双实例 E2E + 故障矩阵 | `pnpm --filter @deepbot/coordinator test` | **6 / 6 通过** (`0 failed, 0 skipped`) | `5516.33 ms`，含新增 PoP/重放/替钥/合法复登/撤销恢复回归（`606.32 ms`）与 E2E 复登阻塞冒充验证（`952.35 ms`） | [coordinator-test.log](logs/coordinator-test.log) |
| `verify check` — `feature-map` | `pnpm --silent verify check --run 5a5aae7ca564e075` | 通过 (`exit 0`) | `12 个功能页覆盖代码中全部 56 个界面入口和协议命令`，`23 ms` | [map-check.log](logs/map-check.log) |
| `verify check` — `source-rules` | 同上 | 通过 (`exit 0`) | `24 条机器规则已登记到 rules/README.md`，`585 ms` | [source-rules.log](logs/source-rules.log) |
| `verify check` — `rules-tests` | 同上 | **3 / 3 通过** (`0 failed, 0 skipped`) | `1275.56 ms`（wrapper `1294 ms`） | [rules-test.log](logs/rules-test.log) |
| `verify check` — `agent-types` | 同上 | 通过 (`exit 0`) | `0 diagnostics`，`2010 ms` | [agent-types.log](logs/agent-types.log) |
| `verify check` — `agent-tests` | 同上 | **128 / 128 通过** (`0 failed, 0 skipped`) | `18023.45 ms`（含新增挑战签名与字段篡改检验单测） | [agent-test.log](logs/agent-test.log) |
| `verify check` — `desktop-clippy` | 同上 | 通过 (`exit 0`) | `16526 ms` | [ui-clippy.log](logs/ui-clippy.log) |
| `verify check` — `desktop-types` | 同上 | 通过 (`exit 0`) | `0 diagnostics`，`1116 ms` | [ui-types.log](logs/ui-types.log) |
| `verify check` — `desktop-tests` | 同上 | **114 / 114 通过** (`0 failed, 0 skipped`) | `236391 ms`（`3m 56s`），含 [`apps/desktop/tests/multi-machine.test.tsx`](../../../../apps/desktop/tests/multi-machine.test.tsx) | [ui-test.log](logs/ui-test.log) |
| `verify check` — `control-tests` | 同上 | **15 / 15 通过** (`0 failed, 0 skipped`) | `14816.11 ms` | [control-test.log](logs/control-test.log) |
| `verify evidence report` | `pnpm --silent verify evidence report --run 5a5aae7ca564e075` | **passed / fresh: true** | `failed: []`, `missing: []`, `visualStatus: passed` | [verify-evidence-report.json](logs/verify-evidence-report.json) |

## 四、性能与双通道隔离基准测试（近端 vs 模拟公网 RTT/限速并发大包）

运行命令：`pnpm --filter @deepbot/coordinator bench:relay -- --out .../080542-multi-machine-mvp/artifacts/perf-benchmark.json`（固定模型模拟回复耗时 `modelSimulatedReplyMs: 15`，原始数据见 [perf-benchmark.json](artifacts/perf-benchmark.json) 与 [perf-benchmark.log](logs/perf-benchmark.log)）。

- **模拟网络换算说明**：WAN 场景通过 `SimulatedWanProxy` 给客户端与 Coordinator 每条 TCP 连接施加 `80 ms` 往返延迟（单向 `40 ms`）；交互消息从 Host B 经 Coordinator 中继至 Host A 并回传 ACK 的路径为 **两跳中继（`B <-> Coordinator <-> A`）**，对应 **`160 ms` 理论传输往返下限**。WAN 总带宽限制为 **`2 MiB/s`（`2,097,152 B/s`，换算十进制约 `16.78 Mbps`）**，客户端 `/ws/v1/bulk` 主动限速 **`1 MiB/s`（`1,048,576 B/s`）**。
- **RSS / CPU 统计边界**：表中进程峰值 RSS 与 CPU 时间统计自**单一基准 Node.js 进程**，**同时包含 `CoordinatorServer`、`SimulatedWanProxy` 以及同进程运行的两个测试宿主（`appA` + `appB`）**；Control/Bulk 发送字节与帧数增量为 Coordinator 单独统计。

| 指标 | `local_baseline`（0ms 单跳，不限 WAN，无并发大包） | `wan_80ms_2mibps_idle`（80ms 单跳 / 160ms 双跳下限，`2 MiB/s` [约 `16.78 Mbps`] WAN，Bulk 限速 `1 MiB/s`） | `wan_80ms_2mibps_concurrent_bulk`（同左 WAN 条件，并发 2 MiB 图片流 + 4 MiB 分块迁移包） |
| --- | --- | --- | --- |
| 远端发消息到宿主确认 P50 / P95（15 样本） | `8.64 ms` / `24.86 ms` | `180.49 ms` / `207.26 ms` | `182.92 ms` / `233.59 ms` |
| 远端派工命令到宿主确认 P50 / P95（**3 样本，小样本仅供参考，P95 = Max**） | `3.76 ms` / `4.48 ms` | `166.74 ms` / `169.79 ms` | `186.82 ms` / `189.59 ms` |
| 首个事件回复 Delta P50 / P95（15 样本，含 `15 ms` 模型模拟延迟） | `43.18 ms` / `77.67 ms` | `255.97 ms` / `297.62 ms` | `254.6 ms` / `309.19 ms` |
| 断线重连增量补发耗时 / 丢消息数 | `33.07 ms` / **`0`** | `210.07 ms` / **`0`** | `211.42 ms` / **`0`** |
| 2 MiB 图片流耗时 / 吞吐 | `74.14 ms` / `26.98 MiB/s` | `3145.08 ms` / `0.64 MiB/s` | `3145.75 ms` / `0.64 MiB/s` |
| 4 MiB 分块迁移包耗时 / 吞吐（限速节流次数 / 服务端背压） | `170.74 ms` / `23.43 MiB/s` (`0` / `0`) | `5798.69 ms` / `0.69 MiB/s` (`21` / `0`) | `5907.36 ms` / `0.68 MiB/s` (`17` / `0`) |
| 共享基准进程峰值 RSS（含 Coordinator + Proxy + `appA` + `appB`） | `200.6 MiB` | `229.67 MiB` | `232.69 MiB` |
| 共享基准进程 CPU User / System（同上） | `736.76 ms` / `54.28 ms` | `3266.11 ms` / `369.45 ms` | `2544.53 ms` / `282.84 ms` |
| Coordinator 单独发送增量 Control / Bulk（字节 / 帧数） | `671,451 B` (`215`) / `6,370,472 B` (`97`) | `683,875 B` (`218`) / `6,370,478 B` (`97`) | `682,738 B` (`219`) / `6,370,457 B` (`97`) |

- **实测结论**：在 `80 ms` 单跳 RTT（`160 ms` 双跳中继传输下限）与 `2 MiB/s`（约 `16.78 Mbps`）WAN 限速下，即使并发执行 2 MiB 图片二进制流与 4 MiB 分块迁移，交互控制确认 P95 仅从 `207.26 ms` 微升至 `233.59 ms`（**`controlP95InflationUnderConcurrentBulk = 1.13x`**），重连零丢消息（`v1RelayViableForInteractiveChat = true`），证明 `/ws/v1/control` 与 `/ws/v1/bulk` 双通道隔离与客户端分块限速有效。首版中继可满足交互与中小工作区迁移，百 MiB 级以上迁移仍建议后续接入 LAN/Tailscale 直连。

## 五、宿主身份绑定安全验证与合法恢复路径

### 5.1 新增身份绑定、抗重放与防替钥测试（[`coordinator.test.ts`](../../../../packages/coordinator/tests/coordinator.test.ts) & [`e2e-multihost.test.ts`](../../../../packages/coordinator/tests/e2e-multihost.test.ts) & [`multihost.test.ts`](../../../../packages/agent/tests/multihost.test.ts)）

1. **拒绝缺失挑战**：直接向 `/api/v1/auth/login` 或 `/api/v1/auth/register` 提交设备身份但无 `challengeId`/`signature` 返回 `401 AUTH_CHALLENGE_REQUIRED`。
2. **拒绝未授权公钥与设备号替换**：对已注册 `host-a`，持账号口令并读取 `/api/v1/devices` 公开信息后尝试替换 `boxPubKey`（无论在 `/auth/challenge` 还是持合法挑战在 `/auth/login` 提交）均返回 `403 DEVICE_KEY_MISMATCH`，替换 `deviceId` 返回 `403 DEVICE_IDENTITY_MISMATCH`，数据库 `devices.sign_pub_key` 与 `devices.box_pub_key` 保持原值；且失败时自动烧毁当次挑战。
3. **拒绝公开材料重放与私钥伪造**：完全复刻目标主机全部公开字段取得挑战并用攻击者 Ed25519 私钥签名提交返回 `401 DEVICE_PROOF_INVALID`；该失败挑战已被消费，即便改用真私钥重试也返回 `401 AUTH_CHALLENGE_REPLAYED`。
4. **挑战一次性、防篡改与 TTL 过期**：重放已登录挑战返回 `401 AUTH_CHALLENGE_REPLAYED`；跨宿主、改写绑定 `label`、或跨账号（`singleAccount: false`）提交挑战一律返回 `403 AUTH_CHALLENGE_MISMATCH`；注入时钟超过 `challengeTtlMs`（`1,000 ms`）提交返回 `401 AUTH_CHALLENGE_EXPIRED`，回拨时钟重用仍报 `401 AUTH_CHALLENGE_REPLAYED`。
5. **合法复登与撤销后新身份恢复**：
   - `host-a` 正常退出（`/api/v1/auth/logout`）后旧凭证报 `401 TOKEN_REVOKED`；原机持注册 `signPrivKey` 与同一 `deviceId` 仅改展示名 `label` 走全新挑战签名成功复登并恢复租约核验，服务端原公钥保持不可变。
   - 双隔离 `DeepBotApp` 端到端链路额外实测：`appA` 执行 `account.logout` 后 `bot-alpha` 进入 `BOT_UNVERIFIED_READONLY` 只读锁定；外部持 `appA` 公开字段发起替钥和伪造签名均被拒绝；随后 `appA` 执行 `account.login` 完成 PoP 认证成功恢复连接、核验租约、解锁 `bot-alpha` 并正常完成后续对话、迁往 `appB` 与冷重启续聊。
   - 撤销设备时服务端同步清除该设备未消费的 `auth_challenges`；被撤销设备即便仍持原始 `signPrivKey` 也无法请求新挑战或使用原在途挑战复登（`403 DEVICE_REVOKED` / `401 AUTH_CHALLENGE_INVALID`），必须以新生成 `hostId` 与新密钥对重新注册登录恢复。

### 5.2 既有 4A–4E、R1–R7 恢复边界与持久信任边界

- **既有故障与快照防御回归（全部随 `coordinator.test` 6/6 一并重跑通过）**：继续覆盖包篡改自动 `ABORTED` 解冻（4A）、CAS 提交后回执丢失持久冻结 `CUTOVER_UNKNOWN` 并于重连查得 `ALREADY_COMMITTED` 后自动 `FENCED_OUT`（4A-ack-loss）、协调器宕机持久冻结直至原子中止（4B）、停稳校验与禁止离线强迁 `409 OFFLINE_FORCE_TAKEOVER_FORBIDDEN`（4C–4E）、`<dataDir>` 回滚登录前/晋升前/篡改 `migratable=false` 被数据目录外 `hostGuard` 拦截、全盘回滚离线锁只读与重连收割。
- **持久信任边界**：依赖 Coordinator 单主 SQLite 原子事务与 `auth_challenges`/`devices` 不可变绑定、数据目录外 `hostGuard` 文件、不可变 `migratable` 谱系及各节点运行支持 Cold-Boot Ownership Gate 与 PoP 挑战登录的版本。

## 六、原生 GTK 界面验证证据

### 6.1 本轮最新隔离 `verify ui --target native` 截图（Run `5a5aae7ca564e075`，全部重新目视核验通过）

| 场景 | 本轮归档截图 | 目视核验结论 |
| --- | --- | --- |
| `multi-machine` 01 | [native-multi-machine-01-computer-account-form.png](screenshots/native-multi-machine-1795709307987-1537f493-01-computer-account-form.png) | 设置 -> 电脑页完整呈现「账号与多机同步」5 项表单、「执行电脑」与「已连接的文件夹」结构 |
| `multi-machine` 02 | [native-multi-machine-02-login-error-feedback.png](screenshots/native-multi-machine-1795709307987-1537f493-02-login-error-feedback.png) | 提交不可达 URL 后顶部红色错误横幅清晰显示，表单输入保留无丢失 |
| `sidebar-context` 02 | [native-sidebar-context-02-context-rename.png](screenshots/native-sidebar-context-1795709392804-a4bba952-02-context-rename.png) | 未登录右击「小菜」菜单及重命名弹窗保持原样，无越权或未登录迁移入口泄漏 |
| `settings-permissions` 01–04 | [01](screenshots/native-settings-permissions-1795709401966-1ef4a86d-01-permissions.png) / [02](screenshots/native-settings-permissions-1795709401966-1ef4a86d-02-browser-off.png) / [03](screenshots/native-settings-permissions-1795709401966-1ef4a86d-03-delete-permission-on.png) / [04](screenshots/native-settings-permissions-1795709401966-1ef4a86d-04-folder-not-found.png) | 权限开关及缺失文件夹报错弹窗正常 |

### 6.2 双隔离桌面 GTK 实例实景走查参照截图（基线 `074453` 归档，UI 组件本轮未改）

以下 6 张双隔离 GTK 窗口完整交互走查截图采集自同日稍早基线归档 [074453-multi-machine-mvp](../074453-multi-machine-mvp/report.md)（本轮修复未改动桌面端 JSX/GTK 组件，双实例登录复登新路径由上述最新 `e2e-multihost.test.ts` 全链路实测覆盖）：
- 设备已登录互见：[dual-01-devices-connected.png](../074453-multi-machine-mvp/screenshots/dual-01-devices-connected.png)
- 跨机浏览与派工：[dual-02-remote-bot-chat.png](../074453-multi-machine-mvp/screenshots/dual-02-remote-bot-chat.png)
- 右键「升级为可迁移 Bot」：[dual-03-promote-dialog.png](../074453-multi-machine-mvp/screenshots/dual-03-promote-dialog.png)
- 右键「迁移到其他电脑」：[dual-04-migrate-dialog.png](../074453-multi-machine-mvp/screenshots/dual-04-migrate-dialog.png)
- 源机清出保留远端视图续聊：[dual-05-source-evicted-remote-view.png](../074453-multi-machine-mvp/screenshots/dual-05-source-evicted-remote-view.png)
- 目标主机 B 接管为活跃 Bot：[dual-06-target-b-active-view.png](../074453-multi-machine-mvp/screenshots/dual-06-target-b-active-view.png)

## 七、归档文件索引

- 性能基准 JSON：[artifacts/perf-benchmark.json](artifacts/perf-benchmark.json)
- 原生截图目录：`screenshots/`（本轮 `5a5aae7ca564e075` 产出的 7 张 `native-*.png`）
- 校验与测试日志：`logs/`（`coordinator-typecheck.log`、`coordinator-test.log`、`perf-benchmark.log`、`verify-check.json`、`verify-review-input.json`、`verify-review-save.json`、`verify-evidence-report.json`、`verify-env-stop.json`、`agent-test.log`、`ui-test.log`、`control-test.log`、`map-check.log`、`source-rules.log`、`rules-test.log` 等全部原始输出）
