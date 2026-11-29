# T3 派活采用目标项目完整默认模型 验证记录

- 时间与时区：2026-11-28 03:51:31 PST（UTC-08:00）
- 验证人：Antigravity（T3 Code Linux 线程）
- 目标/触发条件：修复 DeepBot `work_start` → `T3CodeConnector` → `t3_thread_launch` 未采用目标 T3 项目（Mac 端 `Mac写作项目-基础版本`，`b3348443-07d1-427a-ac74-c3b586ec2402`）默认选择 `{ instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] }` 而选成 `codex / gpt-6.1-sol` 的问题。
- 代码：Git 基线 `4a5ac0b`（工作区原有未提交改动已保留）；本任务改动文件：`packages/agent/src/protocol.ts`、`packages/agent/src/wire.ts`、`packages/agent/src/connectors/t3code.ts`、`packages/agent/src/main.ts`、`packages/agent/src/bot/tools.ts`、`packages/agent/src/runtime/app.ts`、`packages/agent/test/fixtures/t3-mcp.mjs`、`packages/agent/test/fixtures/t3-mcp.d.mts`、`packages/agent/test/connectors.test.ts`、`packages/agent/tests/runtime.test.ts`、`references/features/connectors.md`、`references/features/work.md`、`README.md`。
- 环境：Linux x64，NSH `0.4.0 (e626a8d)`，Node `v26.13.1`，Bubblewrap 沙箱隔离（`xvfb: null`，无 GUI 窗口改动）。
- 数据：隔离目录 `/var/tmp/deepbot-control-1000/9002423f2d003b5d/`（`runId=9002423f2d003b5d`）及临时 `mkdtemp` 隔离测试；使用本地 `startT3Fixture` 替身与模拟模型，不记录任何密钥、Bearer 头或私密凭据。
- 参照：用户需求、`references/features/connectors.md`、`references/features/work.md`、本机已安装 T3 Code `0.1.13-nightly.20261125.5258`（`/opt/T3 Code (Nightly)/resources/app.asar`）及 Linux DeepBot `1.0.0-20261127.063500`。
- 总结论：隔离复现、单测与全量 `verify check` 9/9 通过；Mac 真实派活与 Mac 端双日志对比因 Mac 不可达而阻塞未验证。

## 根因与优先级证据

1. **覆盖源 #1（DeepBot 自身 Codex 模型无意泄漏到内置 T3）**：
   - 修复前 [main.ts](/home/swj/project/deepbot/packages/agent/src/main.ts) 在未配置 `DEEPBOT_T3_PROVIDER` 且 DeepBot 默认模型 `runtime.provider === "openai-codex"` 时，合成 `{ provider: "codex", model: runtime.modelId }` 传入 `T3CodeConnector`，随后 `T3CodeConnector.start()` 在每次 `t3_thread_launch` 发送 `modelSelection: { instanceId: this.options.provider, model: this.options.model }`，直接覆盖目标 T3 项目默认模型并丢弃 `options`。同时只判断 `config.t3.provider` 会静默吞掉仅设 `DEEPBOT_T3_MODEL` 的错误配置。
   - Linux 对照未触发该路径的原因：Linux 本机 `~/.deepbot/models.json` 默认配置使用 `provider: "magpie"`（`codex/gpt-6.2-sol`），且 `~/.deepbot/connectors.json` 未设 `t3.provider`/`t3.model`、环境变量未设 `DEEPBOT_T3_*`，因此内置 `t3code` 与远端 `t3-remote-afbaa4fd70c9b8ddba4420cb` 均传 `{}`。
2. **覆盖源 #2 与 T3 省略参数行为（解释跨端及间歇选错）**：
   - 修复前 `T3CodeConnector.projects()` 丢弃了 `t3_project_list` 返回的 `defaultModelSelection`，导致在未设置连接器模型时 `t3_thread_launch` 省略了 `modelSelection`。
   - 核实本机已安装 T3 Code `0.1.13-nightly.20261125.5258` 服务端 `apps/server/dist/server-BpJVNGCt.mjs` 与 `runtimeLayer-COsUV49y.mjs`：
     - `modelSelection = validatedModelSelection ?? launchedModel ?? caller?.modelSelection ?? (projectDefaults ? resolveNewThreadModelSelection({ defaultSelection, fallbackSelection, providers, settings, projectId, now }).selection : null)`。
     - 外部 MCP 客户端（如 DeepBot）`caller === undefined`，不会继承调用线程模型（若误用线程级凭据则 `caller !== undefined` 且 `projectDefaults === undefined`，会直接继承 `caller.modelSelection`）。
     - 但省略 `input.modelSelection` 时会进入 `resolveNewThreadModelSelection`：当目标项目默认提供方（`claudeAgent`）存在已耗尽的额度窗口（`usedPercent >= 100 && resetsAt > now`）且服务端配置了 `fallbackModelSelection`（如 `codex / gpt-6.1-sol`）时，T3 会自动回退为 `codex / gpt-6.1-sol`；额度未耗尽时则正常用 `claudeAgent / claude-opus-5-5 / effort=high`。此外旧版未含 `withSavedProjectSettings` 的 T3 在 `projectSettingsFolded=true` 时还会忽略 SQLite `default_model_selection_json`。
   - 修复后显式读取目标项目 `defaultModelSelection` 并在 `t3_thread_launch` 完整传入，绕过上述回退分歧。
3. **最终优先级**：
   1. `work_start` 显式传入的 `t3ModelSelection`（含 `instanceId`、`model`、`options`，绑定到当前 T3 执行器，跨执行器改派不泄漏）；
   2. 显式连接器配置 `DEEPBOT_T3_PROVIDER` + `DEEPBOT_T3_MODEL`（或 `connectors.json` `t3.provider` + `t3.model`），绝不从 DeepBot 自身 `models.json`/Bot 模型派生；
   3. 目标 T3 项目保存的完整 `defaultModelSelection`（含 `instanceId`、`model`、`options`）；
   4. 目标项目无默认（`null`/缺失）时省略 `modelSelection`，交由 T3 服务端/环境默认决定。
   - 已有线程的 `work_send`（`t3_thread_send`）、`reattach` 与幂等重试均不传或改写 `modelSelection`。

## 复现与预期

1. 前置条件：目标 T3 项目 `b3348443-07d1-427a-ac74-c3b586ec2402`（`/Users/wenjia/project/deepwrite`）默认 `claudeAgent / claude-opus-5-5 / effort=high`；T3 备选 `codex / gpt-6.1-sol` 且 `claudeAgent` 额度耗尽；DeepBot 默认模型 `openai-codex / gpt-6.1-sol`。
2. 隔离复现（修复前 [repro-before.json](artifacts/repro-before.json)）：
   - Case A（内置连接器 + DeepBot Codex 默认）：`t3ModelFromMain = {"provider":"codex","model":"gpt-6.1-sol"}`，发给 `t3_thread_launch` 为 `codex / gpt-6.1-sol`。
   - Case B（远端连接器 + `claudeAgent` 额度回退）：`projects()` 丢弃 `defaultModelSelection`，`sentModelSelection = null`，T3 解析为 `codex / gpt-6.1-sol`。
3. 隔离复验（修复后 [repro-after.json](artifacts/repro-after.json)）：
   - Case A 与 Case B 均在 `t3_thread_launch` 完整发送并记录 `{"instanceId":"claudeAgent","model":"claude-opus-5-5","options":[{"id":"effort","value":"high"}]}`。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `pnpm --filter @deepbot/agent typecheck` | 0 / 0 错误 | passed | — |
| `node --test packages/agent/test/connectors.test.ts packages/agent/tests/runtime.test.ts` | 0 / 140 通过，0 跳过 | passed | — |
| `pnpm --silent verify check --run 9002423f2d003b5d` | 0 / 9 项全通过（180 agent、128 desktop、20 control、3 rules） | passed | [verify-check-9002423f2d003b5d.json](artifacts/verify-check-9002423f2d003b5d.json) |
| `pnpm --silent verify api snapshot --run 9002423f2d003b5d` | 0 / `ok: true` | passed | [verify-snap-9002423f2d003b5d.json](artifacts/verify-snap-9002423f2d003b5d.json) |
| `pnpm --silent verify evidence report --run 9002423f2d003b5d` | 0 / `status: "stale"`（未跑无关 GUI `ui:native` / `visual-review`，`agent`/`control` checks 为 `passed`） | 记录在案 | [verify-evidence-9002423f2d003b5d.json](artifacts/verify-evidence-9002423f2d003b5d.json) |

unknown class 检查：`ui-test.log` 与 `source-rules.log` 均为 0 违规。

## 原生截图与实际对比

本次改动仅涉及 Agent sidecar 协议、连接器模型解析、`work_start` 工具参数与文档，不涉及任何桌面界面改动；`env doctor` 报告 `xvfb: null`，故原生 GUI 截图不适用/未运行。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| 修复前隔离复现（Case A/B） | 复现 `codex/gpt-6.1-sol` 覆盖与省略回退 | 复现成功 | [repro-before.json](artifacts/repro-before.json) | 已复现 |
| 修复后隔离复现（Case A/B） | 完整发送 `claudeAgent / claude-opus-5-5 / effort=high` | 与预期一致 | [repro-after.json](artifacts/repro-after.json) | 通过 |
| `connectors.test.ts` + `runtime.test.ts`（含 `work_start` 全链路、显式覆盖、跨执行器改派、旧线程保持） | 全量通过 | 140/140 通过，0 跳过 | [agent-test.log](logs/agent-test.log)（全量 180/180） | 通过 |
| 真实 Mac 端（`10.10.18.254:3773`）与 `t3_environment_links` 探测 | 若可达则核对已装版本/日志并通过原入口实测 `b3348443-07d1-427a-ac74-c3b586ec2402` | 不可达：`curl` 3s 超时（2026-11-28T03:47:17-08:00），`t3_environment_links` 为空 `[]` | 本机 `~/.deepbot/connectors.json` 脱敏摘要 & 探测输出 | **阻塞/未验证** |

## 失败、未验证项与复验

- 缺失环境/失败步骤：
  1. Mac T3 服务 `http://10.10.18.254:3773/.well-known/t3/environment` 在 `2026-11-28T03:29:34` 与 `2026-11-28T03:47:17` 两次探测均 3s 超时；T3 `t3_environment_links` 返回 `links: []`；DeepBot 台账连接器状态为 `available: false`（`连接 T3 Code 超时`）。
  2. 未触碰或重启本机正在运行的 Linux DeepBot / T3 进程。
- 影响范围：
  - Mac 端实际安装的 DeepBot/T3 版本、`models.json`/`connectors.json` 配置、Mac 一次异常与一次正常派活的原始启动/运行记录对照、以及通过修复后原派活入口在 Mac 项目 `b3348443-07d1-427a-ac74-c3b586ec2402` 实际创建最小任务并核对 Claude 运行记录，均**尚未验证**。
  - 修复代码尚需在用户确认重启或部署到目标运行实例（Linux / Mac DeepBot sidecar）后才会在实机生效。
- 下一轮具体复验命令与人工操作：
  1. 恢复 Mac 在线连通性（或将本修复部署/重启 Mac DeepBot 桌面端及 sidecar）；
  2. 通过修复后的 DeepBot `work_start` 原入口向 `Mac写作项目-基础版本`（`b3348443-07d1-427a-ac74-c3b586ec2402`）发起一次最小任务，核对 `t3_thread_launch` 请求与新线程运行记录为 `claudeAgent`、`claude-opus-5-5`、`effort=high`；
  3. 同步核对显式指定模型、其他项目默认与已有线程 `work_send` 行为。

## 最终结论

- 代码检查：通过（`verify check` 9/9 全通过，0 失败、0 跳过、0 类型与规则诊断）。
- 原生显示：不适用（无 UI 改动且 `xvfb: null`）。
- 实际交互（隔离复现与端到端回归）：通过（180/180 agent 测试、128/128 desktop 测试、20/20 control 测试、隔离 `api snapshot` 与修复前后复现对照通过）。
- 真实业务（Mac 原入口真实派活及 Mac 双日志核对）：**未验证（受 Mac 端网络不可达阻塞）**。
