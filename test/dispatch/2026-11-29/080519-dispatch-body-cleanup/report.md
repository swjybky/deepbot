# 派单正文精简与两类派单契约验证记录

- 时间与时区：2026-11-29 08:05–08:30 PST（UTC-08:00）
- 验证人：Antigravity（执行模型）
- 目标/触发条件：修复新开事项与已结束后重开事项发给执行者（T3 Code、远端 T3、ACP、`self`）的派单正文，并在验收返工中修正多轮重开产物上限：
  - 新开事项只发机器人名字和机器人安排的任务信息（`目标`、`验收标准`、显式 `范围`/`背景`）；
  - 重开事项只发机器人名字、最新确认的目标，以及**最多一个最近的真实相关产物（有才发）**——同时存在 `v1`、`v2` 时仅带最近的 `v2`，没有真实产物（或仅有 T3/ACP 完成汇报占位文本）时省略；
  - 严禁自动附带用户原话、聊天人设、旧目标与限制、历史汇报、长期记忆或元数据；系统层继续保留路由、权限与工作目录传递。
- 代码：Git HEAD `9aa88d86a4b394c835893b0530f285be33c9f9d1`（主工作树另含并行任务的未提交改动）；本次改动文件为 `packages/agent/src/protocol.ts`、`packages/agent/src/wire.ts`、`packages/agent/src/connectors/port.ts`、`packages/agent/src/bot/self.ts`、`packages/agent/src/bot/tools.ts`、`packages/agent/src/runtime/app.ts`、`packages/agent/test/multihost-models.ts`、`packages/agent/test/connectors.test.ts`、`packages/agent/tests/runtime.test.ts`、`references/features/work.md`。
- 环境：Linux，Node `v26.13.1`，Bubblewrap 隔离实例（`env doctor`：`bwrap: /usr/bin/bwrap`，`browser: /opt/google/chrome/google-chrome`，`xvfb: null`）。
- 数据：首轮隔离实例 `runId = 76bc68413dad754f` 留存 `DEEPBOT_VERIFY_WORK` 快照（[snapshot.json](artifacts/snapshot.json) · [protocol.json](logs/protocol.json)）；返工修正多轮重开单产物上限后以 `tsc`、Agent 定向回归测试（`164/164`）、实际格式化对照日志（[after.log](logs/after.log)）与全量 `pnpm --silent verify check` 复验，使用本地替身与 T3/ACP 协议测试替身，无密钥写入。
- 参照：修改前 `briefText()` 与 `formatBriefPrompt()` 复现输出（见 [before.log](logs/before.log)）。
- 总结论：返工修复后 `tsc`（0 错误）、定向全链路回归（164/164，含同时存在 `v1`/`v2` 时重开正文及 `brief.dispatch.artifacts` 仅保留 `v2`、无产物省略）通过，文档编辑完成后执行最终 `pnpm --silent verify check` 门禁收敛；原生截图与真实外部 T3/ACP 服务未验证。

## 复现与预期

1. 前置条件：Bot 配置聊天人设 `bot.instructions`、长期记忆 `memory_set`、关联对话 `sourceMessageIds`、已结束事项及占位/真实产物（单轮、无产物及多轮同时含 `v1.txt` 与 `v2.txt`）。
2. 修改前与返工前问题：
   - 修改前（[before.log](logs/before.log)）：`briefText()` 与 `formatBriefPrompt()` 输出 `[DeepBot assignment:...]`、人设、`messages` 用户原话、记忆、旧目标与限制、历史汇报及大段模板话术。
   - 首轮遗留问题：`collectPreviousArtifacts()` 与 `formatDispatchBrief()` 在重开时返回最近派工的全部真实产物（同时含 `v1.txt`、`v2.txt` 时输出两条 `- v1.txt\n- v2.txt`）。
3. 返工修改后可观察预期：
   - `runtime/app.ts` `collectPreviousArtifacts(..., { latestOnly: reopenGoal !== undefined })` 在得出匹配派工的真实非汇报占位产物后按 `(createdAt, 写入序号)` 稳定排序去重，重开场景仅取 `.slice(-1)` 最多 1 个最近真实产物；`connectors/port.ts` `formatDispatchBrief()` 在 `dispatch.kind === "reopen"` 分支同样仅取有效产物行的最后一条 `.at(-1)`。
   - 新开事项统一输出 `Bot：<botName>` + `目标：<goal>` + `验收标准` + 显式提供的 `范围`/`背景`。
   - 重开事项统一输出 `Bot：<botName>` + `目标：<最新确认目标>` + 至多 1 条 `上一次产物：\n- <最近真实产物>`；同时存在 `v1`、`v2` 时只带 `v2`；没有真实产物或仅有 T3/ACP 汇报占位时完全省略 `上一次产物`。
   - `sourceMessageIds` 路由与拒派、`cwd`/权限、`t3ProjectId`、`t3ModelSelection`、`t3RequireApproval` 及 `beforeTool` 边界继续由系统传递。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `packages/agent/node_modules/.bin/tsc -p packages/agent/tsconfig.json` | 0 | 通过（0 错误，返工后复跑） | — |
| `node --test packages/agent/test/connectors.test.ts packages/agent/test/t3-subagent-runtime.test.ts packages/agent/tests/runtime.test.ts packages/agent/tests/multihost.test.ts` | 0 / 164 | 通过（164/164，返工后复跑） | — |
| 首轮全量 `pnpm --silent verify check`（首轮文档前/后两次：`76bc68413dad754f` / `2dee9b6a7607c6f4`） | 0 / 16 项 | 首轮全部 passed（Agent 207/207） | [verify-check.json](artifacts/verify-check.json) · [agent-test.log](logs/agent-test.log) |
| 返工最终收敛 `pnpm --silent verify check` | 待最后一次编辑文档后执行并随汇报附上运行 ID | 本报告落盘后立即运行 | — |

`unknown class` 检查：不适用（本次为纯后端改动，未触及 NSH 界面）。

## 原生截图与实际对比

| 检查项与位置 | 参照/修改前图片 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 原生桌面截图 | — | — | 未验证（纯后端改动且当前环境 `xvfb: null`） | 未验证 |

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| 返工前后实际格式化输出对比（`new` / 无真实产物 `reopen` / `v1+v2` `reopen`） | `new` 精简；无产物或占位省略 `上一次产物`；同时含 `v1.txt` 与 `v2.txt` 仅输出 `v2.txt` | `briefText` 与 `formatBriefPrompt` 输出与预期逐字一致 | [before.log](logs/before.log) · [after.log](logs/after.log) | 通过 |
| 隔离实例发送 `DEEPBOT_VERIFY_WORK`（首轮采集，本轮未改动 `new` 派单结构） | `assignments[0].brief` 含 `dispatch: { kind: "new" }` 且 `instructions=""`、`context=""`、`scope=""` | 实测 `assignment:tool:54:assignment` 字段与预期完全一致 | [snapshot.json](artifacts/snapshot.json) · [protocol.json](logs/protocol.json) | 通过 |
| 返工后 T3 / 远端 T3 / ACP / `self` 全链路回归（`connectors.test.ts` + `runtime.test.ts`） | 第 2 轮写入 `v1.txt`、`v2.txt` 后第 3 轮 T3 重开正文及 `brief.dispatch.artifacts` 均仅保留 `v2.txt`（不含 `v1.txt`）；远端 T3 双产物重开仅发 `v2.md`；无真实产物重开省略 `上一次产物`；全量禁用词/wire/路由拒派全过 | 全部 164/164 用例通过 | — | 通过 |
| 真实外部 T3 Code / ACP / 真实大模型 | — | 测试使用本地确定性替身与 T3/ACP 协议测试替身 | — | 未验证 |

## 失败、未验证项与复验

- 未验证项 1：原生桌面截图（`ui:native` / `visual-review`），因本次未改界面且当前环境 `xvfb: null`；如需补验可在具备 Xvfb 环境执行 `pnpm --silent verify ui run work-flow --target native`。
- 未验证项 2：真实外部 T3 Code / ACP 进程与真实大模型触发派单的线上交互。
- 最后一次编辑本文档及 `test/README.md` 后将立即执行 `pnpm --silent verify check` 作为最终收敛检查。

## 最终结论

- 代码检查与定向回归（返工后）：通过（`tsc` 0 错误、`connectors`/`t3-subagent-runtime`/`runtime`/`multihost` 164/164 全过），并将在本文档落盘后运行最终 `pnpm --silent verify check`。
- 实际派单正文与多轮重开（返工后）：通过（`new`、无真实产物省略、`v1+v2` 仅附最近 `v2` 全链路断言通过）。
- 原生显示 / 真实外部执行器：未验证（原因如上）。
