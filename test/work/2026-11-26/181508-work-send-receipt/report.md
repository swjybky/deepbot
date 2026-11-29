# 事项 `work_send`（重开/追加）及同源事项操作回执修复验证记录

- 时间与时区：2026-11-26 18:15–18:36 PST
- 验证人：Antigravity（Execution Agent）
- 目标/触发条件：修复用户触发 `work_send`（重开已结束事项 / 向运行中事项追加要求）时，模型把确认文本写在与 tool call 同一输出中（按契约被 `projectForeground` 跳过）随后直接 `pass` 或空回复导致聊天无回执的问题；同步校准排队/重开/停止状态表述、保证重放与异步转换幂等不重复冒泡、保持后台 `report:` 自主答复安静能力、按同一机制覆盖 `work_reassign` 与用户确认后 `work_cancel` 的回执缺口，并保留 `work_start` 与 `work_review` 既有行为。
- 代码：基准提交 `4a5ac0b` + 工作区改动（`sourceVersion: 1bbf70d6ece0d252f475d2dad0ba36d09db930f77f67e117b3c8e6d61755f59b`）。本次任务改动文件：
  - [packages/agent/src/bot/tools.ts](../../../../packages/agent/src/bot/tools.ts)（`runTrigger`、`requireCurrentReport`、`formatWorkReceipt`、`recordWorkReceipt`、`executeWorkSend`、`work_send` / `work_cancel` / `work_reassign` / `pass` 工具定义）
  - [packages/agent/src/runtime/app.ts](../../../../packages/agent/src/runtime/app.ts)（`FRONT_INSTRUCTIONS` 回执契约与 `processEffect` 中 `tool-send:` 完成后的进度更新）
  - [packages/agent/tests/runtime.test.ts](../../../../packages/agent/tests/runtime.test.ts)（新增 4 组回执/幂等/重放/后台静默/改派取消回归用例）
  - [apps/desktop/tests/shell.test.tsx](../../../../apps/desktop/tests/shell.test.tsx)（补充 `work-send-receipt` `kind: "text"` + `workTitle` 显示 `事项 · <title>` 而 `work-ack` 保持普通气泡的回归断言）
  - [references/features/work.md](../../../../references/features/work.md)（更新「注意事项」中补发/事项操作聊天回执契约与排查索引）
- 环境：`Linux nxnj 7.0.0-43-generic x86_64`、`nsh 0.4.0 (e626a8d)`、Node `v26.13.1`、Chrome 无头浏览器（`/opt/google/chrome/google-chrome`）；`pnpm --silent verify env doctor` 返回 `"xvfb": null`（未启动原生 Xvfb 窗口）。
- 数据：
  - 隔离沙箱实例 `runId: 7a250fa359bd3098`（Bubblewrap + 真实 sidecar + 本地模型替身，无外网、无真实模型、无真实 T3）；
  - 修改前后独立复现：隔离 `MemoryStorage` + 内存 `DeepBotApp` + 官方 `startT3Fixture` 本地 MCP fixture（临时目录跑完销毁，未触及用户真实事项、运行中桌面或 `~/.deepbot`）。
- 参照：原调查线程及方案、[references/features/work.md](../../../../references/features/work.md)、[references/features/chat.md](../../../../references/features/chat.md)、[skills/verify/SKILL.md](../../../../skills/verify/SKILL.md)。
- 总结论：`verify check` 9/9 全通过（0 failed、0 skipped，含 Agent 133/133 与 Desktop 114/114），修改前后原触发形式（同轮正文 + `work_send` 无 `reply` + `pass`）隔离复现从 `0` 条回执修复为恰 `1` 条带 `workTitle` 的校准回执；`verify evidence report` 返回 `status: "incomplete"`（仅缺 `ui:native` 与 `visual-review`，原因：本次无 UI 生产代码改动且默认 `env doctor` 返回 `"xvfb": null`，已用同沙箱 Web 宿主场景和 Desktop TSX 单测补充验证并在下节如实标记未验证项）。

## 复现与预期

1. **前置条件（原问题机制）**：
   - `projectForeground()` 按输出契约跳过含 `toolCall` 的助理消息文本，只投影工具调用之外的最终文本或 `say` 写入的账本消息。
   - 原 `work_send` 只修改账本和排队队列、不写聊天消息。当模型把确认文案写在 `work_send` 同轮（且随后 `pass` 或返回空文本）时，聊天区没有任何可见气泡。
2. **从真实/等效入口执行的操作与前后对比**：
   - 使用固定脚本复现「用户触发重开已结束 T3 事项」与「用户触发向运行中 T3 事项追加要求」，且脚本严格复刻原触发形态：助理消息同时包含普通文本与无 `reply` 参数的 `work_send` tool call，随后下一轮直接调用 `pass()`。
   - **修复前**（[repro-before.json](artifacts/repro-before.json)）：
     - 重开：`t3Launches: 2`，`workState: "open"`，`workPhase: "running"`，`botReceiptsInChat: 0`。
     - 追加：`t3Sends: 1`，`workProgress: "补充已送达 T3 Code 当前运行\n..."`，`botReceiptsInChat: 0`。
   - **修复后**（[repro-after.json](artifacts/repro-after.json)）：
     - 重开：`t3Launches: 2`，`workState: "open"`，`workProgress: "已带新要求重新打开，等待 T3 Code 接收"`，`botReceiptsInChat: 1`；消息 `requestId: "work-send-ack:31"`，`workId: "work:init-work"`，`workTitle: "按 Web 重构 App AI 对话体验"`，`text: "已带着新要求重新打开，排队交给 T3 Code 继续处理，完成后告诉你"`。
     - 追加：`t3Sends: 1`，`workProgress: "补充已送达 T3 Code 当前运行\nT3 Code fixture 中文结果"`，`botReceiptsInChat: 1`；消息 `requestId: "work-send-ack:42"`，`workId: "work:init-work"`，`workTitle: "按 Web 重构 App AI 对话体验"`，`text: "补充已在 DeepBot 排队，等待 T3 Code 接收，送达状态会在事项进度中更新"`。
3. **其它同类入口与边界**：
   - `work_send` / `work_reassign` / `work_cancel` 共用 `runTrigger` 判断仅在 `batch:`（用户消息）或 `attention:`（用户提问答复）触发或显式传入非空 `reply` 时通过 `recordWorkReceipt` 在同一 `app.mutate` 事务内写入 `kind: "text"` + `workId` + `workTitle` 回执（UI 渲染 `事项 · <title>`）。
   - `formatWorkReceipt` 对自选 `reply` 做真实状态校准：进行中 `work_send` 追加与 `work_reassign` 拦截抢跑「已送达 / T3 已收到 / 后台分身已接单」声明；`work_cancel` 在非即时「已取消」状态下拦截「已停止 / 已终止」声明；若自定义 `reply` 漏写状态关键词则补 `（${status}）`。
   - `executeWorkSend` 先检查 `assignment:reopen:<taskId>` 再判断 `w.state === "ended"`，并在追加分支同时检查 `assignment.inputIds` 与未消费 `l.effects`，修复工具崩溃重放时重复重建/重复写进度的问题。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `pnpm --silent verify check --run 7a250fa359bd3098`（仓库根目录） | 0（9/9 项通过，0 skipped） | passed | [verify-check.json](artifacts/verify-check.json) |
| ├ `feature-map`（`node scripts/check-feature-map.mjs`） | 0（12 个功能页覆盖全部 56 个入口和命令） | passed | [map-check.log](logs/map-check.log) |
| ├ `source-rules`（`node scripts/check-rules.mjs`） | 0（24 条机器规则通过） | passed | [source-rules.log](logs/source-rules.log) |
| ├ `rules-tests`（`node --test scripts/check-rules.test.mjs`） | 0（3/3，0 skipped） | passed | [rules-test.log](logs/rules-test.log) |
| ├ `agent-types`（`tsc --noEmit`） | 0（0 diagnostics） | passed | [agent-types.log](logs/agent-types.log) |
| ├ `agent-tests`（`node --test`） | 0（133/133，0 skipped） | passed | [agent-test.log](logs/agent-test.log) |
| ├ `desktop-clippy`（`cargo clippy -D warnings`） | 0 | passed | [ui-clippy.log](logs/ui-clippy.log) |
| ├ `desktop-types`（`nsh check apps/desktop`） | 0（0 diagnostics） | passed | [ui-types.log](logs/ui-types.log) |
| ├ `desktop-tests`（`nsh test apps/desktop`） | 0（114/114，0 skipped，含 `shell.test.tsx` 新增 `work-send-receipt` 标题气泡断言） | passed | [ui-test.log](logs/ui-test.log) |
| └ `control-tests`（`tools/control/cli.test.mjs`） | 0（15/15，0 skipped） | passed | [control-test.log](logs/control-test.log) |

unknown class 检查：`nsh check apps/desktop` 与 `nsh test apps/desktop` 均 0 诊断。

## 原生截图与浏览器工具补充

- 原生截图（`--target native`）：**未验证**。`pnpm --silent verify env doctor`（[verify-env-doctor.json](artifacts/verify-env-doctor.json)）报告 `"xvfb": null`，且本次未修改任何 `apps/desktop/ui/` 或 `apps/desktop/src/` 生产代码，未对用户现用桌面操作。`evidence report`（[verify-evidence-report.json](artifacts/verify-evidence-report.json)）返回 `status: "incomplete"`、`missing: ["ui:native", "visual-review"]`、`visualStatus: "unverified"`。
- 浏览器工具补充（Web 宿主，不代替原生）：在同一沙箱 `7a250fa359bd3098` 下运行无头 Chrome 场景：
  - `pnpm --silent verify ui run work-flow --run 7a250fa359bd3098`：通过（[browser-work-flow.log](logs/browser-work-flow-1795746263139-cd0b1d6b.log)），5 张 Web 截图存档于 [artifacts/](artifacts/)。
  - `pnpm --silent verify ui run work-deliveries --run 7a250fa359bd3098`：通过（[verify-ui-work-deliveries.json](artifacts/verify-ui-work-deliveries.json)、[browser-work-deliveries.log](logs/browser-work-deliveries-1795746286877-47cd0fb3.log)），实际查看 [01-deliveries](artifacts/browser-work-deliveries-1795746286877-47cd0fb3-01-deliveries.png) 与 [02-panel](artifacts/browser-work-deliveries-1795746286877-47cd0fb3-02-panel.png)，核对 `work_start` 回执保持普通气泡、带 `workTitle` 的交付消息显示 `事项 · <title>`。
- 协议快照核对：`pnpm --silent verify api snapshot --run 7a250fa359bd3098`（[verify-api-snapshot.json](artifacts/verify-api-snapshot.json)）核对 `work-ack:*` 不写 `workTitle`、`delivery:review:*` 写入完整 `workTitle`，普通对话消息按顺序持久化。

## 真实业务与回归矩阵（含幂等、异步重试与后台静默）

| 测试/验证项 | 覆盖路径与输入 | 实际结果与证据 | 结论 |
| --- | --- | --- | --- |
| 原触发前后对照（reopen + append） | 同轮解释文字 + 无 `reply` 的 `work_send` + 下一轮 `pass()` | 修复前 `botReceiptsInChat: 0`；修复后 `reopen`/`append` 各恰 `1` 条带 `workTitle` 回执（[repro-before.json](artifacts/repro-before.json) · [repro-after.json](artifacts/repro-after.json)） | 通过 |
| `formatWorkReceipt` 校准单元 | 合法回复、漏状态补充、抢跑「已送达/T3 已收到/后台分身已接单」拦截、非即时取消抢跑「已停止」拦截、允许 Bot「已收到，已排队」 | `formatWorkReceipt preserves valid replies...` 通过（[agent-test.log](logs/agent-test.log#L127)） | 通过 |
| 用户触发 + 空最终文本 / 自定义 `reply` | `work_send` 重开/追加配合同轮文本+`pass()`、合法排队 `reply`、漏状态 `reply`、抢跑 `已送达` `reply`、工具后空最终文本 `""` | 每轮均恰产生 `1` 条带 `workTitle` 气泡，无重复气泡（[agent-test.log](logs/agent-test.log#L128)） | 通过 |
| 异步重试 + T3 状态转换 + `self` 送达 + 崩溃重放幂等 | `effectTask` 首次发送失败重试、T3 `queued`→`steered` 进度推进、`self` 送达更新 `work.progress = "补充已送达后台分身"`、`executeWorkSend` 重开后重放与追加前/后重放 | `l.effects` 重试成功、全流程聊天仅 `1` 条回执不重复、重放不重复新建/入队且不回退已送达进度（[agent-test.log](logs/agent-test.log#L129)） | 通过 |
| 后台静默 + 同源 `work_reassign`/`work_cancel` + 非重复性 | 后台 `report:question`/`report:blocked` 自主调用不填 `reply`；`work_start` 与 `work_review` 原路径；用户触发 `work_reassign`（无/有 `reply`）；用户确认 `work_cancel`（异步 `self` 停止拦截抢跑已停止、即时结束 `已取消`、已结束事项无 `reply` 静默） | 后台无新增聊天气泡；`work_start`/`work_review` 各恰 1 条；`work_reassign`/`work_cancel` 按预期发出带 `workTitle` 的准确回执（[agent-test.log](logs/agent-test.log#L130)） | 通过 |
| 桌面气泡标题渲染回归 | `apps/desktop/tests/shell.test.tsx` 中混合普通聊天、`work-ack`（无 `workTitle`）、`work-send-receipt`（`kind: "text"` + `workTitle`）与 `work-review` | `shows a title for work deliveries without labeling ordinary chat` 通过，`事项 · 修复图片粘贴与发送` 正常渲染且 `message-work-title-work-ack` 不存在（[ui-test.log](logs/ui-test.log#L69)） | 通过 |

## 已覆盖与未覆盖入口说明（失败、未验证项与复验）

- **已覆盖入口**：
  - 前台工具：`work_send`（重开与追加）、`work_reassign`、`work_cancel`、`pass`、`work_start`（普通回执非重复）、`work_review`（交付标题非重复）。
  - 前台运行期：同轮 text + toolCall 被 `projectForeground` 跳过场景、`batch:` 用户触发 vs `attention:` 提问答复触发 vs `report:` 后台自主触发；后台 `processEffect`（`tool-send:` `self` 完成与连接器重试进度）。
  - 桌面端 UI 气泡逻辑：`shell.test.tsx` 对 `kind: "text"` 携带 `workId` + `workTitle` 渲染「事项 · 标题」及 `work-ack` 例外的组件测试；`verify` 浏览器宿主 `work-flow` 与 `work-deliveries` 场景及 `api snapshot`。
- **未覆盖 / 未验证项**：
  1. **原生 GTK 窗口渲染（`verify ui run --target native` + 视觉复核）**：因默认 `verify env doctor` 返回 `"xvfb": null`（且本次未改 UI 生产代码），未在本轮运行原生截图与视觉复核，`verify evidence report` 状态为 `incomplete`（`missing: ["ui:native", "visual-review"]`）。若后续部署需补原生证据，可在安装 `xvfb` 或配置 `DEEPBOT_VERIFY_XVFB` 后运行：`pnpm --silent verify env start --run 7a250fa359bd3098 && pnpm --silent verify ui run work-deliveries --target native --run 7a250fa359bd3098`。
  2. **真实在线大模型 + 真实 T3 Desktop 会话**：受限于隔离验证与「不给真实事项追加消息、不操作现用桌面」约束，真实 LLM（如线上小水模型输出习惯）与真实远程/本地 T3 桌面端未联机实测，后续在隔离真实账号或测试对话复验。
- **权限与安全约束**：严格遵守 `deleteFiles: false`，未删除仓库或 `/var/tmp` 下验证临时目录；仅通过 `pnpm --silent verify env stop --run 7a250fa359bd3098` 停止沙箱实例，未动用 `tools/control/`、真实事项或现用桌面。

## 最终结论

- 代码检查：通过（`pnpm --silent verify check --run 7a250fa359bd3098` 9/9 全通过，`0` skipped、`0` diagnostics）。
- 原生显示：未验证（无系统 `xvfb` 且无 UI 生产代码修改；已由 `apps/desktop/tests/shell.test.tsx` 及隔离浏览器 `work-flow` / `work-deliveries` 补充覆盖）。
- 实际交互：通过（离线复现与回归测试覆盖同轮文本 + `pass`、空回复、`reply` 状态校准、后台静默、`work_reassign`/`work_cancel` 与 `work_start`/`work_review` 非重复）。
- 真实业务：核心协议与 `T3CodeConnector` / `self` 异步队列/重放已在隔离 fixture 上验证通过；线上真实模型与真实 T3 桌面因安全禁区未触发，列为未验证项。
