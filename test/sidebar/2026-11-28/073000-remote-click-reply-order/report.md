# 点击远端 Bot 保持原位与新回复上移 验证记录

- 时间与时区：2026-11-28 07:30 PST
- 验证人：Antigravity（`/ccs-mode` + `verify`）
- 目标/触发条件：定位并修复「Mac 点击远端 Linux Bot，刚点击顺序就跳上去了」的紧急 Bug；沿用已确认规则（点开对话或仅用户发消息位置不变，收到 Bot 真正的新回复后移至未置顶区最前，保留置顶顺序），区分复现根因与历史补丁，不重复改动已有逻辑。
- 代码：Git 基线 `4a5ac0b`；修前隔离复现 `runId=aefa050857e68c8f`；修后隔离验证 `runId=b79decb1eef9230b`（`sourceVersion=f9b6bcc68951e3c0aa2de8bc32acd12eccb52f5d1df6dbd6bd72e56d9705cfcc`）。本次主工作树改动：
  - 协议与后端状态：`packages/agent/src/protocol.ts`、`packages/agent/src/wire.ts`、`packages/agent/src/work/ledger.ts`、`packages/agent/src/runtime/app.ts`
  - 多机目录与同步：`packages/agent/src/multihost/types.ts`、`packages/agent/src/multihost/peer-directory.ts`、`packages/agent/src/multihost/manager.ts`
  - 桌面端状态与测试夹具：`apps/desktop/ui/state/types.ts`、`apps/desktop/ui/state/runtime.ts`、`apps/desktop/ui/state/bots.ts`、`apps/desktop/FixtureApp.tsx`
  - 测试与验证场景：`packages/agent/test/peer-panel.test.ts`、`packages/agent/tests/multihost.test.ts`、`packages/agent/tests/runtime.test.ts`、`apps/desktop/tests/shell.test.tsx`、`apps/desktop/tests/sidebar-order.test.tsx`、`tools/control/directory-peer.mjs`、`tools/control/worker.mjs`、`tools/control/scenarios/peer-directory.json`
  - 文档与索引：`design/sidebar.md`、`references/features/sidebar.md`、`references/features/multi-machine.md`、`test/README.md`
- 环境：`Linux nxnj 7.0.0-43-generic #43-Ubuntu SMP PREEMPT_DYNAMIC Fri Oct 23 13:25:25 UTC 2026 x86_64 GNU/Linux`，`nsh 0.4.0 (e626a8d)`，GTK4 / X11（非 sudo Xvfb：`/var/tmp/deepbot-xvfb.txzEVm/unpacked/usr/bin/Xvfb`），窗口尺寸 `1270x790`（RGBA）。Mac 原生窗口真机因 `t3_environment_links` 为空（`links: []`）不可达；已通过共用 UI/后端逻辑 + `nsh/test` `platform: "macos"` 无头回归覆盖。
- 数据：双隔离账本与环回协调服务（`http://127.0.0.1:24878`、`directory@example.test`、`host-directory-fixture`「旅行电脑」与本地「办公电脑」）；确定性测试模型 `createDeterministicTestModels('旅行电脑')`（含 `DEEPBOT_VERIFY_LATE_REPLY` 4000ms 延迟回复）。
- 参照：`design/sidebar.md`、`references/features/sidebar.md`、`references/features/multi-machine.md`，以及未合入主树的历史证据 `test/sidebar/2026-11-27/042922-remote-click-order`、`test/sidebar/2026-11-27/211500-reply-order`。
- 总结论：Linux 双主机原生复现与修复验证、全量 10/10 代码检查（`b79decb1eef9230b`）及 14/14 视觉复核全部通过；共享主树并发 `preview.*` 在研改动使最新 `evidence report` 标记为 `stale`（最新主树定向单测与无头测试仍全过）；真实 Mac 硬件窗口点击待在有真机的环境补测。

## 复现根因与历史修复区分

1. **真实根因**：主工作树中 `apps/desktop/ui/state/bots.ts` 仍通过扫描 `runtime().messages` 计算 `lastActivity` 给普通区排序。多机模式下从本地（如 Mac）点击远端 Linux Bot 时，会话窗触发 `message.history` 拉取被点击 Bot 的最近 10 条远端消息并清空此前浏览的远端窗口，使被点击的远端 Bot 成为全局 `messages` 中时间最新的条目，从而立即跳到未置顶区第一位。
2. **与历史修复的区别（避免重复/盲目合入）**：
   - 2026-11-27 的两份历史记录（`042922-remote-click-order` 与 `211500-reply-order`）仅在隔离副本执行并保存补丁，**未合入主工作树**。
   - 当前主工作树已包含 `pinned`/`pinnedAt` 同步与侧栏远端电脑图标，因此本次**未重复改动**置顶同步与来源图标。
   - 历史 `211500-reply-order/artifacts/workspace.patch` 直接套用会在 `manager.ts` 和 `runtime.test.ts` 冲突，且遗漏两项关键加固，本次均已在主树补齐：
     1. **`packages/agent/src/wire.ts`**：为 `botExtras` 与 `eventFields["thread.delta"]` 补充 `lastReplyAt: number` 运行时校验（桌面端 `apps/desktop/ui/services/agent.ts` 使用 `isAgentMessage` 严格校验所有入站事件）。
     2. **`packages/agent/src/multihost/manager.ts`**：在 `handleIncomingControlPacket` 处理对端 `snapshot.sync.res`（含由 `directory.page` 转换的包）时按 `(id, ownerEpoch)` 对 `lastReplyAt` 做单调递增保护，防止乱序或陈旧目录包回退已知回复时间；并在 `onLocalAgentEvent` 中收到带回复时间戳的 `thread.delta` 时只推送一次轻量目录，避免对 `previewPeers` 重复推送。
     3. **`apps/desktop/FixtureApp.tsx`**：在早期 `ack` 早退分支补入 `message.history.close`（对齐 `MultiHostManager`），避免 `manualSync: true` 切换远端 Bot 时覆盖测试快照。
3. **验证入口与预期**：
   - 双宿主普通区按 `max(createdAt, lastReplyAt)` 降序排列：初始 `地图助手 > 行李助手 > 行程助手`。
   - 点开远端 `行程助手`、`行李助手` 并加载各自历史消息后，行顺序保持 `地图助手 -> 行李助手 -> 行程助手` 不跳位，各自草稿保持。
   - 用户向远端 `行程助手` 发送延迟消息（4000ms 后才回）并立即切回 `小菜` 键入「本机草稿」：回复到达前 `行程助手` 仍在第 3 位；4 秒后远端真正回复到达时，`行程助手` 移至普通区第 1 位，当前会话仍为 `小菜`，键盘按键 `x` 落入「本机草稿x」。
   - 取消置顶本机 `小菜` 后发送延迟消息并切换到远端 `地图助手` 键入「地图草稿」：本机 `小菜` 回复到达后移至普通区第 1 位并亮起未读圆点，当前会话与键盘焦点仍留在 `地图助手`（「地图草稿y」）。
   - 手动置顶/重排按 `pinnedAt` 先后保留置顶顺序。

## 代码检查

以下第 1 组为主修复完成后 `b79decb1eef9230b` 隔离快照（`sourceVersion=f9b6bcc68951e3c0aa2de8bc32acd12eccb52f5d1df6dbd6bd72e56d9705cfcc`）上执行的完整 `verify check` 与本地运行；第 2 组为共享主树合入并发 `preview.*` 在研改动后在最新主树上的定向复验：

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `verify check --run b79decb1eef9230b` -> `feature-map` | 0 / 14 页 59 入口 | 通过 | [map-check.log](logs/map-check.log) |
| `verify check --run b79decb1eef9230b` -> `source-rules` | 0 / 24 条规则 | 通过 | [source-rules.log](logs/source-rules.log) |
| `verify check --run b79decb1eef9230b` -> `source-copies` | 0 / 0 副本 | 通过 | [source-copies.log](logs/source-copies.log) |
| `verify check --run b79decb1eef9230b` -> `rules-tests` | 0 / 5 passed | 通过 | [rules-test.log](logs/rules-test.log) |
| `verify check --run b79decb1eef9230b` -> `agent-types` | 0 / 0 diagnostics | 通过 | [agent-types.log](logs/agent-types.log) |
| `verify check --run b79decb1eef9230b` -> `agent-tests` | 0 / 185 passed | 通过 | [agent-test.log](logs/agent-test.log) |
| `verify check --run b79decb1eef9230b` -> `desktop-clippy` | 0 | 通过 | [ui-clippy.log](logs/ui-clippy.log) |
| `verify check --run b79decb1eef9230b` -> `desktop-types` | 0 / 0 diagnostics | 通过 | [ui-types.log](logs/ui-types.log) |
| `verify check --run b79decb1eef9230b` -> `desktop-tests` | 0 / 136 passed（含 `sidebar-order` 4/4） | 通过 | [ui-test.log](logs/ui-test.log) |
| `verify check --run b79decb1eef9230b` -> `control-tests` | 0 / 21 passed | 通过 | [control-test.log](logs/control-test.log) |
| `verify ui run peer-directory --target native --run aefa050857e68c8f`（修前复现） | 1 / 0 passed, 1 failed | 按预期复现失败（点击 `行程助手` 后从 nth=2 跳上） | [before-native-peer-directory.log](logs/before-native-peer-directory.log) |
| `verify ui run peer-directory --target native --run b79decb1eef9230b`（修后） | 0 / 1 passed（双窗口通过） | 通过（主窗口 56.4s + 对端窗口 49.6s） | [after-native-peer-directory.log](logs/after-native-peer-directory.log) / [peer](logs/after-native-peer-directory-peer.log) |
| 最新主树定向复验：`node --test packages/agent/test/peer-panel.test.ts packages/agent/tests/multihost.test.ts` | 0 / 12 passed | 通过 | — |
| 最新主树定向复验：`node --test --test-name-pattern="the owner records a Bot's latest reply" packages/agent/tests/runtime.test.ts` | 0 / 1 passed | 通过 | — |
| 最新主树定向复验：`nsh test apps/desktop/tests/sidebar-order.test.tsx` | 0 / 4 passed（`linux` 2 + `macos` 2） | 通过 | — |
| 最新主树定向复验：`pnpm --filter @deepbot/coordinator typecheck && test` | 0 / 10 passed | 通过 | — |

`unknown class` 检查：0 处（已扫描原生测试日志与 `ui-test.log`）。

## 原生截图与实际对比

所有 18 张原图（修前 4 张、修后 14 张）均已在 Xvfb + GTK4 X11 下真实打开查看，像素尺寸均为 `1270 x 790`（8-bit RGBA），结构化复核记录见 [review-save.json](artifacts/review-save.json)（3/3 规则通过）。

| 检查项与位置 | 参照/修改前图片 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 初始目录与三段排序 | [before-directory-order.png](screenshots/before-directory-order.png) | [directory-order.png](screenshots/directory-order.png) | 置顶区为「小菜」「旅行电脑…」，普通区按「地图助手」「行李助手」「行程助手」排列，远端行带弱色电脑图标 | 通过 |
| 点击远端 Bot 并加载历史（核心缺陷） | [before-failed.png](screenshots/before-failed.png)（刚点击「行程助手」即跳到普通区第 1 位） | [route-history.png](screenshots/route-history.png) / [bag-history.png](screenshots/bag-history.png) / [route-return.png](screenshots/route-return.png) | 修后加载「行程助手的历史」「行李助手的历史」期间，列表始终维持「地图→行李→行程」，且切回保留各自草稿 | 通过 |
| 发给远端 Bot、未回前保持原位 | — | [remote-reply-pending.png](screenshots/remote-reply-pending.png) | 向「行程助手」发送 `DEEPBOT_VERIFY_LATE_REPLY` 并切回「小菜」键入「本机草稿」时，「行程助手」仍停在第 3 位 | 通过 |
| 远端 Bot 真正回复到达后上移 | — | [remote-reply.png](screenshots/remote-reply.png) | 4 秒后远端回复到达，「行程助手」移至普通区第 1 位；当前仍选中「小菜」，按键 `x` 落入「本机草稿x」 | 通过 |
| 本机 Bot 未回复前与回复到达后上移 | — | [local-reply-pending.png](screenshots/local-reply-pending.png) / [local-reply.png](screenshots/local-reply.png) | 取消置顶「小菜」并切到「地图助手」后，未回复前「小菜」在第 2 位；回复到达后「小菜」跃至第 1 位并亮未读圆点，「地图草稿y」焦点不丢 | 通过 |
| 手动置顶顺序与远端 10 条分页 | — | [recent.png](screenshots/recent.png) / [older.png](screenshots/older.png) | 右键置顶「行李助手」追加在置顶区第 3 个，未打乱原有置顶序；「旅行记录 15–24」点击加载更多展至 `12–24` | 通过 |
| 设备开关、离线只读与对端视角 | [before-device-on.png](screenshots/before-device-on.png) / [before-reverse-route.png](screenshots/before-reverse-route.png) | [device-on.png](screenshots/device-on.png) / [device-off.png](screenshots/device-off.png) / [reply-order-done.png](screenshots/reply-order-done.png) / [reverse-route.png](screenshots/reverse-route.png) | 开关样式与在线点一致；取消置顶再重pin「小菜」按最新置顶列于「旅行电脑…」右侧；对端下线后只读横幅与锁输入框无遮挡 | 通过 |

- 是否实际打开原图：是（全 18 张原图逐一 `read_file` 审阅）。截图尺寸/环境一致：是（`1270 x 790`，同一 Xvfb GTK4 环境）。
- 实际入口点击、输入、保存和持久化结果：通过（真实左侧栏点击、右键置顶/取消置顶菜单、输入框键入、切换草稿恢复、设备开关重连及多机协议通道均实际跑通）。
- Fixture 覆盖范围与真实业务覆盖范围：`peer-directory` 使用双真实 `DeepBotApp` 宿主、真实 `MultiHostManager` 通道与真实环回 `CoordinatorServer`，仅 LLM 响应采用 `createDeterministicTestModels` 延迟模拟、宿主机均为 Linux；真实大模型与跨物理机 Mac AppKit 原生渲染未在本次直接连线执行。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| 隔离双宿主原生全流程（修前） | 预期第 24 步 `行程助手` 保持在 `nth=2` | 点击 `行程助手` 后立刻跳至第 1 位，90s 等待失败 | [before-native-peer-directory.log](logs/before-native-peer-directory.log) | 复现成功 |
| 隔离双宿主原生全流程（修后） | 全流程 133 步断言通过，不跳位且真实回复置首 | 56.4s 主端 + 49.6s 对端双窗口全部通过 | [native-after.json](artifacts/native-after.json) / [after-native-peer-directory.log](logs/after-native-peer-directory.log) | 通过 |
| 验证门禁聚合检查与视觉存档 | 10/10 check + 3/3 视觉规则通过 | 10/10 与 `visualStatus: "passed"` 落盘（并发 `preview.*` 改动后报 `stale`） | [check.json](artifacts/check.json) / [review-save.json](artifacts/review-save.json) / [evidence-report.json](artifacts/evidence-report.json) | 通过（快照有效，`stale` 原因已核清） |

## 失败、未验证项与阻塞

1. **真实 Mac 设备 AppKit 原生操作未实测（环境阻塞）**：
   - 原因：`t3_environment_links` 返回 `links: []`，当前未连接真实 Mac 主机。
   - 影响与已替代覆盖：Mac 与 Linux 共用同一套前端排序/状态逻辑（`apps/desktop/ui/state/bots.ts`、`runtime.ts`、`Sidebar.tsx`）和同一套 Node sidecar 多机目录实现（`packages/agent/src/multihost/manager.ts`、`peer-directory.ts`、`runtime/app.ts`），且已在 `apps/desktop/tests/sidebar-order.test.tsx` 对 `platform: "macos"` 与 `platform: "linux"` 运行双端无头闭环（4/4 通过）。仅物理 Mac 桌面 AppKit 真实窗口点击交互尚未实机运行。
   - 下一轮真实 Mac 复验步骤：在绑定同一账号的 Mac 与 Linux 两台真机打开 DeepBot（Linux 作为远端宿主），在 Mac 侧栏依次点击非置顶区靠后的 Linux Bot 并加载历史、仅向该 Bot 发一条消息且等待回复前观察位置、待 Linux Bot 真正回复后再核对它上移到未置顶区首位且原有置顶 Bot 顺序不变；如需跑自动化无头与协议核对，在 Mac 仓库根目录执行：
     `nsh test apps/desktop/tests/sidebar-order.test.tsx && pnpm --filter @deepbot/agent test`
2. **`evidence report` 的 `stale` 状态说明**：
   - `evidence-report.json` 中 `failed: []`、`missing: []`、`visualStatus: "passed"`、10/10 checks 全部 `passed`，但 `status: "stale"`、`fresh: false`。
   - 原因是 `07:19:18` 为 `b79decb1eef9230b` 创建代码快照并完成全量门禁后，共享主工作树上的另一个并发任务在 `07:23–07:26` 改动了 `packages/agent/src/preview.ts` 等无关文件（并使当前最新主树 `check-feature-map.mjs` 缺少 `preview.resolve`/`preview.release`、`check-rules.mjs` 出现 4 条 `preview.*` 的 `[desktop-agent-modules]` 报错）。本次任务的全部 `lastReplyAt` 改动在最新主树完整保留，且最新主树上定向 `peer-panel`+`multihost` 12/12、`runtime` 1/1、`sidebar-order`（`linux`+`macos`）4/4 与 `coordinator` 10/10 均已复验通过。

## 最终结论

- **代码检查**：通过（`b79decb1eef9230b` 快照 `verify check` 10/10 全过；最新主树并发改动后定向单测、`sidebar-order` `linux`/`macos` 4/4 与 `@deepbot/coordinator` 10/10 全过；`unknown class` 0 处）。
- **原生显示**：通过（Linux Xvfb GTK4 下 14/14 截图实看通过，修前 `before-failed.png` 与修后 `route-history.png` / `remote-reply-pending.png` / `remote-reply.png` / `local-reply.png` 对照清晰）。
- **实际交互**：Linux 双主机原生通过；macOS 由 `platform: "macos"` 无头 UI 回归覆盖，物理 Mac 真机原生点击待实机复验。
- **真实业务**：双 `DeepBotApp` sidecar + 环回 Coordinator + 延迟回复闭环通过；跨物理机 Mac 与真实大模型联调未在当前环境执行。

对话中展示的最终结果图片（已归档原图）：
- 修前复现失败：`test/sidebar/2026-11-28/073000-remote-click-reply-order/screenshots/before-failed.png`
- 修后点开远端 Bot 加载历史保持原位：`test/sidebar/2026-11-28/073000-remote-click-reply-order/screenshots/route-history.png`
- 修后已发消息未回复前保持原位：`test/sidebar/2026-11-28/073000-remote-click-reply-order/screenshots/remote-reply-pending.png`
- 修后远端 Bot 真正回复到达后上移并保焦点：`test/sidebar/2026-11-28/073000-remote-click-reply-order/screenshots/remote-reply.png`
- 修后本机 Bot 回复到达后上移且亮未读：`test/sidebar/2026-11-28/073000-remote-click-reply-order/screenshots/local-reply.png`
