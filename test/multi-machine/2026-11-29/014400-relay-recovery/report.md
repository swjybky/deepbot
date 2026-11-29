# 跨端中继超时重连、重叠通道交接与 bulk 恢复验证记录

- 时间与时区：2026-11-29 01:44–02:21 PST（`-08:00`；`evidence report` 记录时间 `2026-11-29T10:19:08.289Z`）
- 验证人与实际执行模型：Agent（**Antigravity · Gemini 4 Neon**）
- 目标/触发条件：由主线派发任务接续确认范围执行：对照 [Android 全量迁移审计报告](../../../mobile/2026-11-29/011600-android-migration-and-gate-audit/report.md) 核对并补回历史交付 `relay-recovery.patch`（`/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/reconnect-20261127-1301/relay-recovery.patch`）的能力，修复 Coordinator 对新旧重叠 `control` / `bulk` 连接的路由及错误回送、Agent 控制与 `bulk` 通道握手/心跳超时与自动重连、以及结合当前协议（`AccountState.reconnecting`、桌面端只读提示/状态文案/历史重试与改名草稿保持）的迁移；以隔离中继与原生 UI 实测断线恢复、重叠连接交接及控制/大载荷（`bulk`）通道恢复。按任务边界不改动并行语音及 Android 文件（`apps/mobile/*`、`apps/desktop/ui/theme/icons.ts`、`test/patches-resolution.json`），不做正式打包、发布、部署或设备安装。
- 代码：Git SHA `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`。本轮在主工作树修改的文件：
  - Coordinator 服务端与测试：[packages/coordinator/src/server.ts](../../../../packages/coordinator/src/server.ts)、[packages/coordinator/tests/coordinator.test.ts](../../../../packages/coordinator/tests/coordinator.test.ts)、[packages/coordinator/tests/relay-recovery-e2e.test.ts](../../../../packages/coordinator/tests/relay-recovery-e2e.test.ts)
  - Agent 协议、编解码、中继客户端、管理器与单测：[packages/agent/src/protocol.ts](../../../../packages/agent/src/protocol.ts)、[packages/agent/src/wire.ts](../../../../packages/agent/src/wire.ts)、[packages/agent/src/multihost/relay-client.ts](../../../../packages/agent/src/multihost/relay-client.ts)、[packages/agent/src/multihost/manager.ts](../../../../packages/agent/src/multihost/manager.ts)、[packages/agent/tests/relay-recovery.test.ts](../../../../packages/agent/tests/relay-recovery.test.ts)
  - 桌面端状态、组件、Fixture、单测与功能文档：[apps/desktop/ui/state/history.ts](../../../../apps/desktop/ui/state/history.ts)、[apps/desktop/ui/state/bots.ts](../../../../apps/desktop/ui/state/bots.ts)、[apps/desktop/ui/features/chat/ChatPane.tsx](../../../../apps/desktop/ui/features/chat/ChatPane.tsx)、[apps/desktop/ui/features/settings/sections/ComputerSettings.tsx](../../../../apps/desktop/ui/features/settings/sections/ComputerSettings.tsx)、[apps/desktop/FixtureApp.tsx](../../../../apps/desktop/FixtureApp.tsx)、[apps/desktop/tests/multi-machine.test.tsx](../../../../apps/desktop/tests/multi-machine.test.tsx)、[references/features/multi-machine.md](../../../../references/features/multi-machine.md)
  - 验证资产与索引：[test/README.md](../../../README.md)、本目录 `test/multi-machine/2026-11-29/014400-relay-recovery/`（注：主工作树同时保留并行任务改动；全仓 `verify check` 已在收敛后的工作树复核通过）
- 环境：
  - OS / 内核：`Linux 7.0.0-43-generic`
  - Node / NSH：`v26.13.1`、`nsh 0.4.0 (e626a8d)`
  - 原生 GUI 会话：用户态 Xvfb（`/var/tmp/deepbot-xvfb.Fzdj3c/unpacked/usr/bin/Xvfb`，见 [logs/native-display.log](logs/native-display.log)），所有原生截图尺寸均为 `1270 x 790`（8-bit/color RGBA PNG）
- 数据：
  - 隔离 `verify` 实例：`runId=0bc580a6e82ba27f`（`sourceVersion=7926627a45cc207d0687054e8d4e11a03fd785de1842e1745a0cca7439c65530`，已完成原生 UI 并干净停止，见 [artifacts/env-stop.json](artifacts/env-stop.json)）与独立全仓检查 `runId=ed4977c6c7bdbbe9`（`sourceVersion=85003e7fe21b4faa05081c55918e3cb792d830f19263586888ec6c560eb57edb`）
  - 隔离中继 E2E 与 45s 真实静默黑洞探针：回环 `CoordinatorServer` + 临时数据目录 + 可编程故障/丢包 TCP 代理，真实 `DeepBotApp` / `RelayClient`（见 [logs/coordinator-tests.log](logs/coordinator-tests.log)、[logs/silent-blackhole.log](logs/silent-blackhole.log)、[artifacts/silent-blackhole-timeline.json](artifacts/silent-blackhole-timeline.json)）
  - 原生 UI 验证使用 Fixture 与 `verify ui` 沙箱实例，无真实外部 API Key 或用户正式凭据
- 参照：
  - 历史补丁与审计报告：`relay-recovery.patch`、[011600-android-migration-and-gate-audit/report.md](../../../mobile/2026-11-29/011600-android-migration-and-gate-audit/report.md)
  - 设计文档：[DESIGN.md](../../../../DESIGN.md)、[design/layout.md](../../../../design/layout.md)、[design/sidebar.md](../../../../design/sidebar.md)、[design/components/list.md](../../../../design/components/list.md)、[design/components/dialog.md](../../../../design/components/dialog.md)、[design/components/input.md](../../../../design/components/input.md)、[design/components/switch.md](../../../../design/components/switch.md)
  - 修改前复现基线：[logs/pre-fix-repro.log](logs/pre-fix-repro.log)
- 总结论：**代码与逻辑验证全部通过，原生 UI 视觉复核通过**。Coordinator 修复 `latestOpenLane`、`sendControlToHost(source, payload)` 及按账户/通道判定的离线保护后，[coordinator-tests.log](logs/coordinator-tests.log) `15/15`（含新增重叠通道路由测试与隔离中继 E2E）全部通过；Agent `relay-client.ts`/`manager.ts`/`protocol.ts`/`wire.ts` 补齐 `6s` 握手、`15s`/`45s` 心跳超时、控制断连同步拆除 `bulk`、在途 `pendingImages` 拒绝与 `bulkBuffers` 清理、`401 TOKEN_REVOKED`/`INVALID_TOKEN` 停连及 `AccountState.reconnecting` 兼容映射后，[agent-relay-recovery-test.log](logs/agent-relay-recovery-test.log) `3/3` 与 `45s` 真实静默黑洞探针全部通过；全仓独立 `verify check`（`runId=ed4977c6c7bdbbe9`）`16/16` 全部通过（Agent `202/202`、Desktop `145/145`、Mobile `25/25`、Mobile NSH `7/7`、Control `22/22`、Rules `9/9`、Feature Map `73/73` 覆盖）；桌面 `multi-machine`、`account-form-refresh`、`peer-directory` 共 17 张原生 Xvfb 截图全部实拍并完成 `review save`（`visualStatus: passed`）。按当前范围，未执行正式打包、发布/部署、真实公网弱网测试及实体手机真机验证。

## 复现与预期

### 修改前复现（[logs/pre-fix-repro.log](logs/pre-fix-repro.log)）

1. **Coordinator 重叠通道路由误投旧连接**：同一设备存在看似仍 `OPEN` 的旧 `control` / `bulk` socket 与新建替代（`replacement`）socket 时，修改前 Coordinator 将 `control` 与 `bulk` 流量均投递到 `original`（日志记录 `delivered to: original (expected replacement)`），且 `server.ts` 无 `latestOpenLane`。
2. **Agent 控制与 `bulk` 缺少重连、握手/心跳超时与状态暴露**：修改前 `RelayClient.reconnecting` 为 `undefined`；冷启动首次请求 ticket 返回 `503` 时直接报错且 600ms 内未自动退避重试（仅 `1` 次请求）；`relay-client.ts` 不含 `CONTROL_PONG_TIMEOUT_MS` 与 `CONTROL_OPEN_TIMEOUT_MS`。
3. **协同协议与界面兼容性差异**：历史补丁直接迁移至当前主工作树前，需保留现有 Coordinator `tokenHash` 吊销与 `disconnectHost(..., tokenHash)`、Android 设备标识（`smartphone` 图标与列表隐藏开关限制 `!h().self && h().platform !== "android"`），并在 `protocol.ts` / `wire.ts` 中将 `AccountState.reconnecting` 设为可选布尔字段以兼容旧快照。

### 修复实现与预期行为

1. **Coordinator 重叠通道交接与安全下线**（[packages/coordinator/src/server.ts](../../../../packages/coordinator/src/server.ts)）：
   - 新增 `latestOpenLane(lane, accountId, hostId)`，通过 `findLast` 选出同一账户与设备下最新处于 `WebSocket.OPEN` 状态的连接。
   - `sendControlToHost(source: ClientConn, payload)` 按来源 `accountId` / `hostId` 经 `latestOpenLane("control", ...)` 发送；`onControlMessage` 与 `onBulkMessage`（含 5 处 `sendControlToHost` 错误/状态回传）统一切到最新 `OPEN` 通道。
   - `attachClient` 的 `close` 回调仅当 `conn.lane === "control"` 且同账户同 `hostId` 下已无其它连接时才将设备标为离线，避免延后关闭旧 socket 时误把已上线新连接踢离线。
2. **Agent 超时检测、退避重连与 `bulk` 联动清理**（[packages/agent/src/multihost/relay-client.ts](../../../../packages/agent/src/multihost/relay-client.ts)、[packages/agent/src/multihost/manager.ts](../../../../packages/agent/src/multihost/manager.ts)）：
   - 定义 `CONTROL_OPEN_TIMEOUT_MS = 6_000`、`CONTROL_PING_INTERVAL_MS`（`15s`）与 `CONTROL_PONG_TIMEOUT_MS = CONTROL_PING_INTERVAL_MS * 3`（`45s`）；引入合并并发请求的 `connectControl()` / `openControl()`（退避 `350ms–8s`），遇到 `CoordinatorHttpError` `401`（`TOKEN_REVOKED` / `INVALID_TOKEN`）立即停止重连；`abandon()` 先执行 `disconnect(1006, reason)` 再无参调用 `ws.close()`（规避 Node 26 WHATWG `WebSocket.close(1006)` 抛 `InvalidAccessError`）。
   - 控制通道断开或 `bulk` 心跳 `45s` 无 `pong` 时调用 `dropBulk()` 主动拆除 `bulk` 连接；`ensureBulkConnected()` 增加 `bulkGeneration`、`abortBulkConnect`、`6s` 握手超时、`15s`/`45s` `bulk` 心跳及 `401` 吊销停连。
   - `manager.ts` 在启动异常时用 `this.lastAccountError ??= ...` 保留更明确的中继原因；`failPendingRpcForDisconnected()` 同步拒绝在途 `pendingImages` 并清空 `bulkBuffers`；`mergeSnapshot()` 向 `account` 投射 `...(this.relay?.reconnecting ? { reconnecting: true } : {})`。
3. **协议迁移、桌面端反馈与功能地图**（[packages/agent/src/protocol.ts](../../../../packages/agent/src/protocol.ts)、[packages/agent/src/wire.ts](../../../../packages/agent/src/wire.ts)、[apps/desktop/ui/state/history.ts](../../../../apps/desktop/ui/state/history.ts)、[apps/desktop/ui/state/bots.ts](../../../../apps/desktop/ui/state/bots.ts)、[apps/desktop/ui/features/chat/ChatPane.tsx](../../../../apps/desktop/ui/features/chat/ChatPane.tsx)、[apps/desktop/ui/features/settings/sections/ComputerSettings.tsx](../../../../apps/desktop/ui/features/settings/sections/ComputerSettings.tsx)、[references/features/multi-machine.md](../../../../references/features/multi-machine.md)）：
   - `AccountState.reconnecting` 在 `protocol.ts` 与 `wire.ts` 中均为可选布尔字段，兼容旧版本快照与重连前/后状态过渡。
   - `history.ts` 与 `ChatPane.tsx` 引入结构化 `HistoryError`（区分 `"recent" | "older"`），重连恢复后点击重试失败的近期拉取可重新打开订阅（即使已缓存分页游标），且 `showLoadMore` 支持 `!currentBot().isRemote || !!remoteThread()`。
   - `bots.ts`（`readOnlyReasonOf`）与 `ComputerSettings.tsx`（`deviceDescription`、`relayStatus`、`renaming`）在 `account.reconnecting === true` 时显示本机自动重连只读提示（`"本机正在自动重连协调服务，暂时只能查看已同步记录"`），并在后台刷新期间保持设备改名输入框草稿。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 / 产物 |
| --- | --- | --- | --- |
| `pnpm --filter @deepbot/coordinator typecheck && pnpm --filter @deepbot/coordinator test` | `0` · `tsc --noEmit` + `15/15`（`13059.3ms`） | 通过 | [logs/coordinator-tests.log](logs/coordinator-tests.log) |
| `node --test packages/agent/tests/relay-recovery.test.ts`（单独回归） | `0` · `3/3`（`1307.1ms`） | 通过 | [logs/agent-relay-recovery-test.log](logs/agent-relay-recovery-test.log) |
| `node --test apps/mobile/tests/relay.test.mjs`（跨端协议/中继互操作） | `0` · `3/3`（`5590.5ms`） | 通过 | [logs/mobile-relay-interop.log](logs/mobile-relay-interop.log) |
| `pnpm --silent verify check`（独立全仓，工作区已收敛，`runId=ed4977c6c7bdbbe9`） | `0` · `16/16 passed, 0 failed, 0 blocked` | 通过 | [artifacts/full-check-standalone.json](artifacts/full-check-standalone.json) |
| ↳ `feature-map` | `0` · 14 功能页 / 73 入口（`39ms`） | 通过 | [logs/map-check.log](logs/map-check.log) |
| ↳ `source-rules` / `rules-tests` | `0` · 24 条规则 / `9/9`（`842ms` / `2194ms`） | 通过 | [logs/source-rules.log](logs/source-rules.log)、[logs/rules-test.log](logs/rules-test.log) |
| ↳ `source-copies` / `source-copies-host` / `source-patches` | `0` · `27ms` / `33ms` / `517ms`（1 `pending-followup`） | 通过 | [logs/source-copies.log](logs/source-copies.log)、[logs/source-patches.log](logs/source-patches.log) |
| ↳ `agent-types` / `agent-tests` | `0` · `0` 诊断 / `202/202`（`28811ms`） | 通过 | [logs/agent-types.log](logs/agent-types.log)、[logs/agent-test.log](logs/agent-test.log) |
| ↳ `desktop-clippy` / `desktop-types` / `desktop-tests` | `0` · `0` 诊断 / `145/145`（`230514ms`，含 `multi-machine.test.tsx` 全部 8 条） | 通过 | [logs/ui-clippy.log](logs/ui-clippy.log)、[logs/ui-types.log](logs/ui-types.log)、[logs/ui-test.log](logs/ui-test.log) |
| ↳ `mobile-types` / `mobile-tests` / `mobile-nsh-tests` | `0` · `0` 诊断 / `25/25` / `7/7` | 通过 | [logs/mobile-types.log](logs/mobile-types.log)、[logs/mobile-tests.log](logs/mobile-tests.log)、[logs/mobile-nsh-tests.log](logs/mobile-nsh-tests.log) |
| ↳ `android-release-precheck` / `control-tests` | `0` · precheck 过 / `22/22`（`18184ms`） | 通过 | [logs/android-release-precheck.log](logs/android-release-precheck.log)、[logs/control-test.log](logs/control-test.log) |

`unknown class` 检查：在全部原生 UI 运行日志 `logs/native-*.log` 中检索 `unknown`，结果为无匹配（`NO_UNKNOWN_IN_NATIVE_LOGS`）。

## 原生截图与实际对比

说明：先尝试 headless `--target browser` 验证多机场景时，[artifacts/ui-headless-multi-machine.json](artifacts/ui-headless-multi-machine.json) 因策略文件有意隔离 `account.login` 返回 `UI_FAILED`，[artifacts/ui-headless-peer-directory.json](artifacts/ui-headless-peer-directory.json) 返回 `SANDBOX_ERROR: 双机验收需要原生目标`，符合 [references/features/README.md](../../../../references/features/README.md) 中三项均标注为`（原生）`的设计。随后全部改为 Xvfb `--target native`（`runId=0bc580a6e82ba27f`）实拍全部 17 张原生 PNG（均已用 `read_file` 直接打开原图并完成 `evidence review save`，见 [artifacts/evidence-report.json](artifacts/evidence-report.json) `visualStatus: "passed"`）。

| 检查项与位置 | 参照/状态 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 电脑设置账号表单初始态（`multi-machine`） | `DESIGN.md` / `dialog.md` / `input.md` | [01-computer-account-form.png](screenshots/native-multi-machine-1795946666932-c58ec2dc-01-computer-account-form.png) | `1270x790`，完整渲染「账号与多机同步」登录表单与「执行电脑」本机卡片（`nxnj · 本机服务已连接`） | 通过 |
| 登录不可达协调服务错误提示（`multi-machine`） | 错误提示与输入保持 | [02-login-error-feedback.png](screenshots/native-multi-machine-1795946666932-c58ec2dc-02-login-error-feedback.png) | 顶部红色错误条准确显示 `错误：无法连接协调服务：fetch failed`，表单内 `http://127.0.0.1:1`、`demo@deepbot.local`、`办公电脑 A` 保持未清空 | 通过 |
| 后台推送刷新下继续输入名称（`account-form-refresh`） | `design/layout.md` 后台刷新与交互状态 | [01-continued-typing.png](screenshots/native-account-form-refresh-1795946825149-0336fc51-01-continued-typing.png) | 聊天后台 `已发起运行阶段验证事项` 推送刷新期间，设备名称框持续聚焦并保留连续键入值 `fixture-devicexy`，协调地址保持 `http://127.0.0.1:1` | 通过 |
| 多机已连接且开启对端 Bot 显示（`peer-directory`） | `design/components/switch.md` / `sidebar.md` | [device-on.png](screenshots/native-peer-directory-1795946848268-da7ad193-device-on.png) | 顶部账号栏显示 `directory@example.test`、`http://127.0.0.1:24878 · 中继已连接`；左侧显示本机 `小菜` 与对端小电脑标识 Bot | 通过 |
| 关闭对端显示开关（`peer-directory`） | `switch.md` | [device-off.png](screenshots/native-peer-directory-1795946848268-da7ad193-device-off.png) | 关闭「显示这台电脑的 Bot」开关后，侧栏仅剩本机 `小菜`，对端条目即时隐藏，本机已绑定项不含自切开关 | 通过 |
| 远端目录排序与多机路由返回（`peer-directory`） | 同设备目录与路由切换 | [directory-order.png](screenshots/native-peer-directory-1795946848268-da7ad193-directory-order.png) / [route-history.png](screenshots/native-peer-directory-1795946848268-da7ad193-route-history.png) / [bag-history.png](screenshots/native-peer-directory-1795946848268-da7ad193-bag-history.png) / [route-return.png](screenshots/native-peer-directory-1795946848268-da7ad193-route-return.png) | 各远端 Bot（`旅行电脑的小菜`、`行李助手`、`地图助手`、`行程助手`）独立保留会话历史与未发草稿（如 `行程草稿`） | 通过 |
| 跨电脑近期记录与向前分页加载（`peer-directory`） | 历史分页前插与视口稳定 | [recent.png](screenshots/native-peer-directory-1795946848268-da7ad193-recent.png) / [older.png](screenshots/native-peer-directory-1795946848268-da7ad193-older.png) | 初次进入显示 `旅行记录 15`–`24` 与顶部 `加载更多`；点选上翻后前插至 `旅行记录 12`–`24` 且视图稳定 | 通过 |
| 远/近端回复排序、反向路由与对端离线只读（`peer-directory`） | 置顶区/常规区排序与离线只读横幅 | [remote-reply-pending.png](screenshots/native-peer-directory-1795946848268-da7ad193-remote-reply-pending.png) / [remote-reply.png](screenshots/native-peer-directory-1795946848268-da7ad193-remote-reply.png) / [local-reply-pending.png](screenshots/native-peer-directory-1795946848268-da7ad193-local-reply-pending.png) / [local-reply.png](screenshots/native-peer-directory-1795946848268-da7ad193-local-reply.png) / [reply-order-done.png](screenshots/native-peer-directory-1795946848268-da7ad193-reply-order-done.png) / [reverse-route.png](screenshots/native-peer-directory-1795946848268-da7ad193-reverse-route.png) | 侧栏按回复顺序更新，`reverse-route.png` 显示对端发回 `来自旅行电脑的问候` 实时处理；`reply-order-done.png` 对端下线后顶部显示 `所属电脑当前离线，仅可只读查看已同步记录`，输入框锁定为 `当前仅可只读查看` | 通过 |

![电脑登录失败提示](screenshots/native-multi-machine-1795946666932-c58ec2dc-02-login-error-feedback.png)
![后台刷新保持设备名称输入](screenshots/native-account-form-refresh-1795946825149-0336fc51-01-continued-typing.png)
![电脑设置中继已连接与对端开关开启](screenshots/native-peer-directory-1795946848268-da7ad193-device-on.png)
![关闭对端显示开关](screenshots/native-peer-directory-1795946848268-da7ad193-device-off.png)
![对端历史向前分页加载](screenshots/native-peer-directory-1795946848268-da7ad193-older.png)
![对端离线只读横幅与回复排序完成](screenshots/native-peer-directory-1795946848268-da7ad193-reply-order-done.png)
![反向路由消息收发](screenshots/native-peer-directory-1795946848268-da7ad193-reverse-route.png)

- 是否实际打开原图：是（已逐一打开全部 17 张原生截图，并通过 `verify evidence review save` 保存 3 条检查项摘要）。截图尺寸/环境是否一致：是（全部 `1270 x 790`，Xvfb `--target native`）。
- 实际入口点击、输入、保存和持久化结果：真实输入协调地址/账号/设备名提交、后台推送下继续按键输入、`显示这台电脑的 Bot` 开关切换、置顶右键菜单、分页加载更多与跨机发送消息均正常响应；单测 `multi-machine.test.tsx` 亦验证了 `account.reconnecting`、等待态目录文案、刷新保留改名草稿与近期记录失败重试。
- Fixture 覆盖范围与真实业务覆盖范围：`verify ui run` 验证电脑设置交互与双机目录/历史/置顶/只读渲染；中继协议超时、503 重连、`401` 停连、静默丢包黑洞及 `control` + `bulk` + 图片预览恢复由下方真实 `CoordinatorServer` + 双 `DeepBotApp` 隔离闭环实测覆盖。
- 动画关键帧/录屏：未录制视频，过程状态以静态帧 `*-pending.png` 与实测时间线 JSON 留证。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| 真实计时 `45s` 静默 TCP 黑洞探针（静默旧 `control` + `bulk` socket 不发 FIN） | `45s` 心跳超时后置 `reconnecting: true`、尝试重连并经新 socket 接管 `control`+`bulk`，期间存在 `3` 条重叠连接且延后拆除旧连接后保持在线 | `306ms` 健康(`control=2,bulk=2`)并静默旧通道 -> `45180ms` 心跳超时进入 `reconnecting` -> `45497ms` 代理阻断重连尝试 -> `45563ms` 放通 -> `46200ms`/`46266ms` 新 `control` 建连并顶着重叠旧通道生效(`control=3`) -> `46323ms`/`46327ms` 新 `bulk` 建连并生效(`bulk=3`) -> `46436ms` 旧 socket 拆除后 `control=2,bulk=2,online:true` 且完成第 3 份 PNG `bulk` 传输 | [logs/silent-blackhole.log](logs/silent-blackhole.log)、[artifacts/silent-blackhole-timeline.json](artifacts/silent-blackhole-timeline.json) | 通过 |
| 隔离中继 E2E：`relay-recovery-e2e.test.ts`（冷启动 `503` -> 恢复、硬断开 `control`+`bulk`+预览恢复、仅客户端发 FIN 造成服务端重叠连接交接） | `503` 自动重连上线；硬断连清理在途请求并重建 `control`+`bulk`+文件预览；重叠期间消息与 `bulk` 直达新连接且延后断开旧连接不触发误离线 | 用例 `isolated relay E2E: cold-start outage, hard drop recovery across control & bulk, and overlapping socket handoff` `1977.6ms` 一次性通过 | [logs/coordinator-tests.log](logs/coordinator-tests.log) | 通过 |
| Coordinator 重叠通道与 `bulk.error` 单测 | 新 `control`/`bulk` 在旧 socket 未关时接管定向投递与 `bulk.error`；关闭旧 socket 不误标离线 | `a replacement lane receives directed traffic and bulk errors while the old socket still appears open, and closing the old socket preserves online state` (`124.9ms`) 通过（总 `15/15`） | [logs/coordinator-tests.log](logs/coordinator-tests.log) | 通过 |
| Agent 中继恢复边界单测（[relay-recovery.test.ts](../../../../packages/agent/tests/relay-recovery.test.ts)） | 首次 ticket 503 自动退避且并发合并，`401` 吊销即停；6s 握手超时 / 45s 无 pong 仅淘汰对应连接；控制断连拆除 `bulk`、45s `bulk` 无 pong 触发重建 | `3/3` 用例全部通过（`1307.1ms`） | [logs/agent-relay-recovery-test.log](logs/agent-relay-recovery-test.log) | 通过 |
| 17 张原生 UI 截图 SHA-256 与视觉审核台账 | 全部 17 张原图可验证对应 | 17/17 截图 SHA-256 见 [artifacts/review-input.json](artifacts/review-input.json)，`review save` 已存证（[artifacts/review-saved.json](artifacts/review-saved.json)） | [artifacts/evidence-report.json](artifacts/evidence-report.json) | 通过 |

## 失败、未验证项与复验

- 失败/过期状态说明：
  1. `verify evidence report --run 0bc580a6e82ba27f`（[artifacts/evidence-report.json](artifacts/evidence-report.json)）返回 `visualStatus: "passed"`、`failed: []`，但整报告 `status: "stale"`（`missing: ["checks:agent","checks:ui"]`），原因是并行任务于本轮跑完 `--run` 原生场景后修改了主工作树其余文件，导致实例化源码指纹从 `7926627a...` 变为 `85003e7f...`（见 [artifacts/full-check.json](artifacts/full-check.json) `CHECK_SOURCE_STALE`）。已紧接着在收敛工作树单独运行全量 `pnpm --silent verify check`（`runId=ed4977c6c7bdbbe9`）取得 `16/16` 全通过补证（[artifacts/full-check-standalone.json](artifacts/full-check-standalone.json)）。
  2. headless `--target browser` 下 `multi-machine`（`UI_FAILED`，[artifacts/ui-headless-multi-machine.json](artifacts/ui-headless-multi-machine.json)）与 `peer-directory`（`SANDBOX_ERROR`，[artifacts/ui-headless-peer-directory.json](artifacts/ui-headless-peer-directory.json)）按规则仅支持 `--target native`，不适用浏览器目标。
- 未验证范围：
  - 未在真实公网弱网（丢包、NAT 超时、蜂窝/Wi-Fi 实际切换）下连线正式线上协调服务器测试；所有中继断连、503 及 `45s` 黑洞均在隔离回环 `CoordinatorServer` + 故障 TCP 代理上实测。
  - 未进行正式打包（桌面安装包 / Android 正式包）、签名、发布、部署或实体手机真机实测（按任务禁区留待用户统一发起）。
- 下一轮复验建议：正式打包前如需单跑本次焦点套件，可执行：
  - `pnpm --filter @deepbot/coordinator typecheck && pnpm --filter @deepbot/coordinator test`
  - `node --test packages/agent/tests/relay-recovery.test.ts apps/mobile/tests/relay.test.mjs`
  - `pnpm --silent verify check`

## 最终结论

- 代码检查：**通过**（`coordinator` `tsc` + `15/15`、Agent 新增单测 `3/3`、跨端 `mobile/relay` `3/3`、全仓 `verify check` `ed4977c6c7bdbbe9` `16/16` 全部零失败）。
- 原生显示：**通过**（`0bc580a6e82ba27f` Xvfb 原生实拍 `17/17` 张 PNG，逐图打开确认布局与状态反馈，无 `unknown` 组件/样式类）。
- 实际交互：**通过**（账号登录失败保持输入、后台刷新续打字、对端显示开关与隔离目录/草稿/置顶/分页/离线只读锁交互均在原生窗口实测通过；桌面 `multi-machine.test.tsx` 8 条包含 `reconnecting` 与失败重试）。
- 真实业务（隔离环境）：**通过**（真实计时 `45s` 静默 TCP 黑洞探针 + 真实 `CoordinatorServer` 双 `DeepBotApp` 隔离 E2E 实证冷启动 503 重连、重叠 `control`/`bulk` 交接、延后拆旧不误离线与大载荷 PNG 传输恢复；真实公网与实体手机真机未测，按指令未正式打包）。

对话中展示的最终结果图片：本轮原生核心截图路径已在上方嵌入 `screenshots/native-multi-machine-1795946666932-c58ec2dc-02-login-error-feedback.png`、`screenshots/native-account-form-refresh-1795946825149-0336fc51-01-continued-typing.png`、`screenshots/native-peer-directory-1795946848268-da7ad193-device-on.png`、`screenshots/native-peer-directory-1795946848268-da7ad193-device-off.png`、`screenshots/native-peer-directory-1795946848268-da7ad193-older.png`、`screenshots/native-peer-directory-1795946848268-da7ad193-reply-order-done.png`、`screenshots/native-peer-directory-1795946848268-da7ad193-reverse-route.png`，并在最终答复中直接展示关键原图。
