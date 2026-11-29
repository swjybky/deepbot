# 多机协同、单宿主执行与 Bot 右键迁移验证报告

## 一、运行环境与范围

- **日期**：2026-11-26
- **Git Commit**：`4a5ac0b`
- **OS / 显示环境**：Linux，GTK / X11（`GSK_RENDERER=cairo`、`GDK_BACKEND=x11`、Xvfb `1440×900` / `1280×800`）
- **Node.js**：`v26.13.1`
- **Verify Run ID**：`3c561508bbe560c5`（`sourceVersion: 6e8fb8d2297b19c3913c269a0151c89ce7bac010b65d40a9d6bd31ed00ab7e6d`）
- **交付范围**：
  1. 独立协调与加密中继服务 `@deepbot/coordinator`（[`packages/coordinator`](../../../../packages/coordinator)）：单主 `node:sqlite` WAL（仅存 `accounts`、`invites`、`devices`、`device_sessions`、`bot_leases`、`migrations`）、`scrypt` 口令认证与可撤销 `deviceToken`、`/ws/v1/control` 与 `/ws/v1/bulk` 双通道 E2EE 中继、Caddy TLS 配置（[`deploy/Caddyfile`](../../../../packages/coordinator/deploy/Caddyfile)）。
  2. Sidecar 多机引擎（[`packages/agent/src/multihost`](../../../../packages/agent/src/multihost)）：设备身份与防重放 `ReplayGuard`、40 条近期消息窗口 + 历史分页 + 二进制图片按需流式传输、严格单宿主路由（`rememberRemoteMessageHost`）、10+ 状态迁移引擎与原子 CAS 切换、数据目录外部单调守卫 `hostGuard` 与冷启动归属核验门槛。
  3. 桌面原生 GTK UI（[`apps/desktop`](../../../../apps/desktop)）：`设置 -> 电脑` 同账号登录/邀请注册/设备列表/改名与撤销、侧栏跨机在线/离线视图与只读锁定条、`升级为可迁移 Bot` 与 `迁移到其他电脑` 对话框、远端只读横幅与断网未核验 `重新核验` 入口。

## 二、协调服务（Coordinator）部署与运行说明

详细说明见 [`packages/coordinator/README.md`](../../../../packages/coordinator/README.md)。

1. **类型检查与安装**：
   ```bash
   pnpm install --offline
   pnpm --filter @deepbot/coordinator typecheck
   ```
2. **显式预置账号或生成一次性邀请码**（默认开启单账号模式 `DEEPBOT_COORDINATOR_SINGLE_ACCOUNT=1`）：
   ```bash
   # 方式 A：直接预置唯一账号（推荐自部署）
   pnpm --filter @deepbot/coordinator provision -- \
     --db /var/lib/deepbot-coordinator/coordinator.sqlite \
     --email me@example.com \
     --password 'your-strong-password'

   # 方式 B：生成一次性邀请码（支持 --ttl-hours，默认 24h）
   pnpm --filter @deepbot/coordinator create-invite -- \
     --db /var/lib/deepbot-coordinator/coordinator.sqlite \
     --email me@example.com
   ```
3. **启动协调服务与 Caddy TLS 反向代理**：
   ```bash
   DEEPBOT_COORDINATOR_DB=/var/lib/deepbot-coordinator/coordinator.sqlite \
   DEEPBOT_COORDINATOR_HOST=127.0.0.1 \
   DEEPBOT_COORDINATOR_PORT=8787 \
   pnpm --filter @deepbot/coordinator start
   ```
   参考 [`packages/coordinator/deploy/Caddyfile`](../../../../packages/coordinator/deploy/Caddyfile) 将 `coordinator.example.com` 反代至 `127.0.0.1:8787`（启用 `flush_interval -1` 以透传控制与大数据双 WebSocket 流）。客户端对非回环地址强制要求 `https://` / `wss://`。

## 三、全量自动校验与单元测试结果

所有代码编辑完成后统一执行并全部通过，零跳过、零失败：

| 验证项 | 命令 / 渠道 | 结果 | 耗时 / 关键详情 | 原始日志 |
| --- | --- | --- | --- | --- |
| `@deepbot/coordinator` 类型检查 | `pnpm --filter @deepbot/coordinator typecheck` | 通过 (`exit 0`) | `$ tsc --noEmit` | [coordinator-typecheck.log](logs/coordinator-typecheck.log) |
| `@deepbot/coordinator` 单元 + E2E + 故障矩阵 | `pnpm --filter @deepbot/coordinator test` | **5 / 5 通过** (`0 failed, 0 skipped`) | `5317.19 ms`，覆盖 auth/scrypt/邀请码/撤销、跨账号隔离与零明文落盘、租约 CAS 互斥与禁离线强迁、双实例登录/远端浏览/图片流/单宿派工/迁移/重启续聊、4A–4E 与 R1–R6 + 旧快照边界 | [coordinator-test.log](logs/coordinator-test.log) |
| `verify check` — `feature-map` | `pnpm run verify -- check --run 3c561508bbe560c5` | 通过 (`exit 0`) | `12 个功能页覆盖代码中全部 56 个界面入口和协议命令`，`23 ms` | [map-check.log](logs/map-check.log) |
| `verify check` — `source-rules` | 同上 | 通过 (`exit 0`) | 24 条规则，`611 ms` | [source-rules.log](logs/source-rules.log) |
| `verify check` — `rules-tests` | 同上 | 通过 (`exit 0`) | `1292 ms`，`skipped: 0` | [rules-test.log](logs/rules-test.log) |
| `verify check` — `agent-types` | 同上 | 通过 (`exit 0`) | `0 diagnostics`，`2022 ms` | [agent-types.log](logs/agent-types.log) |
| `verify check` — `agent-tests` | 同上 | **127 / 127 通过** (`0 failed, 0 skipped`) | `18160.79 ms`（summary 计入封装耗时 `18182 ms`） | [agent-test.log](logs/agent-test.log) |
| `verify check` — `desktop-clippy` | 同上 | 通过 (`exit 0`) | `491 ms` | [ui-clippy.log](logs/ui-clippy.log) |
| `verify check` — `desktop-types` | 同上 | 通过 (`exit 0`) | `0 diagnostics`，`1012 ms` | [ui-types.log](logs/ui-types.log) |
| `verify check` — `desktop-tests` | 同上 | **114 / 114 通过** (`0 failed, 0 skipped`) | `202325 ms`，含 [`apps/desktop/tests/multi-machine.test.tsx`](../../../../apps/desktop/tests/multi-machine.test.tsx) 4 项 | [ui-test.log](logs/ui-test.log) |
| `verify check` — `control-tests` | 同上 | **15 / 15 通过** (`0 failed, 0 skipped`) | `14781.64 ms` | [control-test.log](logs/control-test.log) |
| `verify evidence report` | `pnpm run verify -- evidence report --run 3c561508bbe560c5` | **passed / fresh: true** | `failed: []`, `missing: []`, `visualStatus: passed` | [verify-evidence-report.json](logs/verify-evidence-report.json) |

## 四、性能与通道隔离基准测试（近端 vs 模拟公网 RTT/限速并发大包）

运行命令：`pnpm --filter @deepbot/coordinator bench:relay -- --out .../artifacts/perf-benchmark.json`（固定模型模拟回复耗时 `modelSimulatedReplyMs: 15`，原始数据见 [perf-benchmark.json](artifacts/perf-benchmark.json) 与 [perf-benchmark.log](logs/perf-benchmark.log)）。

| 指标 | `local_baseline`（0ms RTT，不限总带宽，无并发大包） | `wan_80ms_2mbps_idle`（80ms RTT，2 MiB/s WAN，客户端 Bulk 限速 1 MiB/s） | `wan_80ms_2mbps_concurrent_bulk`（80ms RTT，2 MiB/s WAN，并发 2 MiB 图片流 + 4 MiB 迁移包） |
| --- | --- | --- | --- |
| 远端发消息到宿主确认 P50 / P95（15 样本） | `7.12 ms` / `26.01 ms` | `178.45 ms` / `197.86 ms` | `183.86 ms` / `228.81 ms` |
| 远端派工命令到宿主确认 P50 / P95（3 样本） | `5.48 ms` / `11.1 ms` | `179.14 ms` / `180.95 ms` | `187.74 ms` / `215.6 ms` |
| 首个事件回复 Delta P50 / P95（含 `15 ms` 模型模拟延迟） | `55.65 ms` / `76.59 ms` | `251.64 ms` / `267.44 ms` | `250.94 ms` / `300.26 ms` |
| 断线重连增量补发耗时 / 丢消息数 | `33.05 ms` / **`0`** | `218.63 ms` / **`0`** | `208.08 ms` / **`0`** |
| 2 MiB 图片流耗时 / 吞吐 | `81.98 ms` / `24.4 MiB/s` | `3114.29 ms` / `0.64 MiB/s` | `3157.42 ms` / `0.63 MiB/s` |
| 4 MiB 分块迁移包耗时 / 吞吐（限速节流次数 / 服务端背压） | `174.74 ms` / `22.89 MiB/s` (`0` / `0`) | `5777.12 ms` / `0.69 MiB/s` (`19` / `0`) | `5911.49 ms` / `0.68 MiB/s` (`17` / `0`) |
| Coordinator 峰值 RSS | `194.72 MiB` | `233.84 MiB` | `236.02 MiB` |
| Coordinator CPU User / System | `745.18 ms` / `85.11 ms` | `3210.13 ms` / `352.68 ms` | `2443.41 ms` / `263.51 ms` |
| Control / Bulk 发送字节增量（帧数） | `671,451 B` (`215`) / `6,370,472 B` (`97`) | `684,566 B` (`219`) / `6,370,477 B` (`97`) | `680,732 B` (`217`) / `6,370,456 B` (`97`) |

- **并发挤占膨胀率**：`controlP95InflationUnderConcurrentBulk = 1.16`（`197.86 ms -> 228.81 ms`），交互控制 P95 在并发 2 MiB 图片与 4 MiB 分块迁移传输下仍保持在约 1 RTT 量级。
- **首版中继结论**：`v1RelayViableForInteractiveChat = true`，`/ws/v1/control` 与 `/ws/v1/bulk` 双通道隔离与客户端分块限速有效避免大图/迁移挤占交互，首版中继可直接上线；百 MiB 级以上大工作区迁移后续按规划接入 LAN/Tailscale 直连通道。

## 五、原生 GTK 界面与双隔离实例端到端验证

### 5.1 真实双隔离桌面进程 + Coordinator 闭环验证（Xvfb 原生 GTK）

在完全隔离的数据目录、`DEEPBOT_HOST_GUARD_DIR` 与本地 Coordinator 下同时拉起两套完整桌面 GTK UI（主机 A 与主机 B），完成登录发现、跨机查看与远程发消息、右键晋升、右键迁往主机 B、源机活跃副本清出（保持 0 本地活跃 Bot 并保留远端侧栏视图）及主机 B 继承原记忆续聊（生成晋升后唯一 ID：`bot-a5caf0b9-67cb-4919-863e-b86c96a6a7b3`）。全部截图经人工目视检查通过：

| 顺序 | 截图 | 核对结论 |
| --- | --- | --- |
| 1 | [dual-01-devices-connected.png](screenshots/dual-01-devices-connected.png) | 设置 -> 电脑页完整展示已登录账号、在线设备列表、设备改名与退出/撤销操作入口 |
| 2 | [dual-02-remote-bot-chat.png](screenshots/dual-02-remote-bot-chat.png) | 在远端实例侧栏选中对端在线 Bot，聊天区显示「正在操作远端电脑」，可正常浏览对话并派工到所属宿主机执行 |
| 3 | [dual-03-promote-dialog.png](screenshots/dual-03-promote-dialog.png) | 右键历史仅本机 Bot（`migratable=false`）弹出「升级为可迁移 Bot」说明与确认弹窗（说明生成全局新 ID、原本地副本封存等边界） |
| 4 | [dual-04-migrate-dialog.png](screenshots/dual-04-migrate-dialog.png) | 右键已晋升可迁移 Bot 打开「迁移到其他电脑」对话框，目标设备下拉正确列出在线对端机器并展示迁移影响清单 |
| 5 | [dual-05-source-evicted-remote-view.png](screenshots/dual-05-source-evicted-remote-view.png) | 迁移完成后源机本地活跃区清零，侧栏保留「在另一台电脑运行」的远端 Bot 视图，并在源机窗口直接向迁往主机 B 的 Bot 续聊（保留原记忆命中） |
| 6 | [dual-06-target-b-active-view.png](screenshots/dual-06-target-b-active-view.png) | 目标主机 B 桌面界面将迁入 Bot 显示为本机活跃 Bot，聊天窗与工作区上下文完整连续 |

### 5.2 `verify ui` 原生 GTK 场景与回归核查

`verify review-save` 已记录如下原生 GTK 场景核查（日志见 [verify-ui-multi-machine.log](logs/verify-ui-multi-machine.log)、[verify-ui-sidebar-context.log](logs/verify-ui-sidebar-context.log)、[verify-ui-settings-permissions.log](logs/verify-ui-settings-permissions.log)）：

| 场景 | 截图 | 目视检查结论 |
| --- | --- | --- |
| `multi-machine` 01 | [native-multi-machine-01-computer-account-form.png](screenshots/native-multi-machine-1795707972343-631f4e90-01-computer-account-form.png) | 设置 -> 电脑页完整呈现「账号与多机同步」表单、「执行电脑」与「已连接的文件夹」结构 |
| `multi-machine` 02 | [native-multi-machine-02-login-error-feedback.png](screenshots/native-multi-machine-1795707972343-631f4e90-02-login-error-feedback.png) | 不可达 URL 提交后顶部红色报错清晰，地址/邮箱/设备名输入无丢失 |
| `sidebar-context` 02 | [native-sidebar-context-02-context-rename.png](screenshots/native-sidebar-context-1795707983046-47459038-02-context-rename.png) | 未登录右击「小菜」菜单及重命名弹窗保持原样，无越权或未登录迁移入口泄漏 |
| `settings-permissions` 01–04 | [01](screenshots/native-settings-permissions-1795707991270-a013b54c-01-permissions.png) / [02](screenshots/native-settings-permissions-1795707991270-a013b54c-02-browser-off.png) / [03](screenshots/native-settings-permissions-1795707991270-a013b54c-03-delete-permission-on.png) / [04](screenshots/native-settings-permissions-1795707991270-a013b54c-04-folder-not-found.png) | 权限开关及缺失文件夹报错弹窗回归正常 |

## 六、失败路径、恢复矩阵与持久信任边界

由 [`packages/coordinator/tests/e2e-multihost.test.ts`](../../../../packages/coordinator/tests/e2e-multihost.test.ts) 与 [`packages/coordinator/tests/coordinator.test.ts`](../../../../packages/coordinator/tests/coordinator.test.ts) 实测验证覆盖：

### 6.1 异常注入与安全防线（4A–4E 及防越权）

- **打包损坏自动撤销（4A-corrupt）**：传输中迁移包被篡改后目标端校验失败并由协调器原子置为 `ABORTED`，原机确认后安全解冻继续对话。
- **CAS 提交后回执丢失（4A-ack-loss）**：目标端 CAS 切换成功后若对原机连接断开，原机停留在持久化冻结状态 `CUTOVER_UNKNOWN`（拒绝写入并返回 `BOT_FROZEN_MIGRATING`），断网重启仍保持冻结；重新连上 Coordinator 后查询到 `ALREADY_COMMITTED` 即自动触发 `FENCED_OUT` 收敛封存并清出本机活跃副本，绝不双跑。
- **冻结后协调器宕机（4B-coordinator-down-post-freeze）**：原机进入 `CUTOVER_UNKNOWN` 后即使协调器宕机且原机断网重启，依然持久保持冻结不自行超时解冻；协调器重启后通过 `bot.migrate.cancel` 拿到原子 `ABORTED` 回执且核对仍归属原机后方可解冻并拦截晚到提交。
- **强制前置停稳与终态互斥（4C–4E）**：在途任务未清零（`inFlightCount > 0`）的冻结请求返回 HTTP `400`；目标激活阶段若 `freezeReceipt.inFlightCount !== 0` 或 `cutoverReceipt` 不匹配立即拒绝；`/api/v1/migrations/force-takeover` 显式返回 `409 OFFLINE_FORCE_TAKEOVER_FORBIDDEN` 禁止离线强迁。
- **未登录本地保留与禁止原地改标**：未登录或 `migratable=false` 的历史仅本机 Bot（如 `xiaocai`）可纯离线运行；尝试通过 `bot.upsert` 原地将 `migratable` 改为 `true` 或直接 `bot.migrate`（`NOT_MIGRATABLE`）均被拒绝，必须走 `bot.promote` 生成全新全局 ID 并封存旧副本。
- **端到端隔离与零明文落盘**：拒绝越权发包、跨账号路由与重放；直接检查 `coordinator.sqlite` 原始文件字节确认零 `CONFIDENTIAL_BODY`、零 `SECRET_CHAT_MARKER`、零模型密钥；远端聊天打开本机文件（`message.open-file`）被显式拦截；目标主机停机后源机远端视图自动变为 `remote_offline` 并拒绝写入。

### 6.2 恢复路径与旧版本/快照支持边界（R1–R6）

1. **进程重启 / 崩溃恢复**：冷启动时可迁移 Bot 进入 `PENDING_LEASE_VERIFY`，连上 Coordinator 核验 `(homeHostId, ownerEpoch)` 后放行或自动 `FENCED_OUT`。
2. **断网冷启动与重连恢复**：协调器不可达时可迁移 Bot 锁定为只读 `OFFLINE_UNVERIFIED_LOCKED`，提示联网后点击「重新核验」或等待自动重连恢复；未注册仅本机 Bot（`migratable=false`）在断网下保持本地可用但不可迁移。
3. **未知提交结果重启恢复**：进入 `migrating_out` 时同步写入 `<dataDir>/placement-state.json` 与数据目录外单调守卫 `hostGuard`，重启核验期间保持 `FROZEN_MIGRATING`，严格依赖 Coordinator 终态裁决收敛。
4. **`<dataDir>` 旧快照回滚与篡改防御**：将 `<dataDir>` 回滚至「登录前」「晋升前」或「冻结前且人工篡改 `migratable=false`」快照后离线重启，冷启动合并检查位于数据目录外的 `hostGuard` 立即拦截并拒绝执行（`BOT_FENCED_OUT` / `BOT_UNVERIFIED_READONLY`）。
5. **全盘 / VM 级旧快照回滚防御**：对于已登录新建（出生即 `migratable=true`）或经 `bot.promote` 生成新 ID 的可迁移 Bot，连同 `<dataDir>` 与 `hostGuard` 一起全盘回滚并离线冷启时，因无注册前本地模式记录而被 `BOT_UNVERIFIED_READONLY` 锁为只读；待连上协调器后自动收割为 `FENCED_OUT` 并清出本机副本。
6. **换机 / 重装与设备撤销**：新设备登录生成独立 `hostId` 与设备密钥对；在设置页撤销旧设备后协调器即时吊销其凭证并踢断连接。

### 6.3 不支持边界与持久信任边界

- **不支持边界**：不支持使用**未实现单主机冷启动归属核验门槛的旧版本 DeepBot** 打开已接入多机的 `<dataDir>`；MVP 严禁针对离线或永久失联唯一宿主执行单边强制接管（`409 OFFLINE_FORCE_TAKEOVER_FORBIDDEN`）。
- **持久信任边界**：
  1. Coordinator 单主 SQLite 的原子事务与持久化完整性（权威租约、冻结收据、CAS 终态互斥与不可变 `migratable` 登记）。
  2. 宿主机操作系统上独立于 `<dataDir>` 的 `hostGuard` 文件单调持久化（未设置 `DEEPBOT_DATA_DIR` 时位于 `$XDG_STATE_HOME/deepbot/host-guard.json`）。
  3. 全局不可变 `botId` 与 `migratable` 出生/晋升谱系（绝不原地翻转已存在本地 ID 资格）。
  4. 所有接入设备均运行包含 Cold-Boot Ownership Gate 的 DeepBot 版本。

## 七、归档文件索引

- 性能原始报告：[artifacts/perf-benchmark.json](artifacts/perf-benchmark.json)
- 全部日志：`logs/`（包含 `verify-check.json`、`verify-evidence-report.json`、`coordinator-test.log`、`perf-benchmark.log`、`agent-test.log`、`ui-test.log`、`control-test.log` 等 20 个文件）
- 全部截图：`screenshots/`（包含 6 张双隔离实例原生 GTK 截图 + 7 张 `verify ui` 原生 GTK 截图，共 13 张 PNG）
