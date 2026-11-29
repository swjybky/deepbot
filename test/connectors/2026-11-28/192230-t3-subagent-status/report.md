# T3 事项内部派发子智能体运行态保持与结果自动回传 验证记录

- 时间与时区：2026-11-28 19:22 PST
- 验证人：Antigravity（由小器 DeepBot 派发 `assignment:tool:40306:assignment`）
- 目标/触发条件：修复 T3 Code 事项在内部通过 `delegate_task` 启动异步子智能体时，DeepBot 过早停留在等待/忽略唤醒续跑轮、且子智能体完成后原 Bot 收不到最终结果的问题；要求子智能体实际执行期间保持 `phase: "running"`，真实提问/审批保留 `phase: "waiting"`，续跑完成后自动回传原 Bot 并推进验收交付。
- 代码：基线 Git SHA `4a5ac0b`；工作树含其它并行事项未提交改动（已原样保留）。本次修改/新增：
  - [packages/agent/src/connectors/t3code.ts](../../../packages/agent/src/connectors/t3code.ts)
  - [packages/agent/src/work/board-store.ts](../../../packages/agent/src/work/board-store.ts)
  - [packages/agent/src/runtime/app.ts](../../../packages/agent/src/runtime/app.ts)
  - [packages/agent/test/fixtures/t3-mcp.mjs](../../../packages/agent/test/fixtures/t3-mcp.mjs)
  - [packages/agent/test/fixtures/t3-mcp.d.mts](../../../packages/agent/test/fixtures/t3-mcp.d.mts)
  - [packages/agent/test/connectors.test.ts](../../../packages/agent/test/connectors.test.ts)
  - [packages/agent/test/t3-subagent-runtime.test.ts](../../../packages/agent/test/t3-subagent-runtime.test.ts)（新增）
  - [references/features/work.md](../../../references/features/work.md)
- 环境：`Linux 7.0.0-43-generic x86_64`，`nsh 0.4.0 (e626a8d)`，`verify` Bubblewrap 隔离沙箱（`runId: 15e056f5872cb966`，`sourceVersion: d22deb6553e1b8993da7c74495aebfce988575904d3d6a960f7199761a752e34`，`browser: /opt/google/chrome/google-chrome`，`xvfb: null`）；本机真实 T3 Code MCP（`claudeAgent / claude-haiku-5-5`）。
- 数据：隔离运行目录、本机真实 T3 Code 只读验证线程与 [t3-mcp.mjs](../../../packages/agent/test/fixtures/t3-mcp.mjs) 替身（脱敏归档，无任何密钥/令牌）。
- 参照：用户现场截图线索（`修复 Pi 1.7.0 兼容并启动 DeepWr…`）、已安装本机运行时 `/home/swj/.local/opt/DeepBot/1.1.0/deepbot-runtime/agent/src/connectors/t3code.ts`（修改前原版逻辑）、以及修改前真实 T3 探针 [before-fix-live-probe.json](artifacts/before-fix-live-probe.json)。
- 总结论：**核心修复与实测通过；`agent` / `ui` / `control` / `feature-map` / `source-copies` 及宿主机 `check-rules` 全部通过；`verify check` 沙箱因并行线程的 `apps/mobile` 规则未进 `isolation.mjs` 而报告 `source-rules` 与 `rules-tests` 失败，且本机无 `xvfb` 与 Mac T3 不可达**（详见“失败、未验证项与复验”）。

## 复现与预期

1. 前置条件：
   - 对比现场线索与已安装版本 `T3CodeConnector`（与工作区修改前一致），发现两处断点：
     1. T3 线程第 1 轮（`ordinal:1`）调用 `delegate_task(mode: "async")` 并结束当轮后，`thread.status` 变为 `"waiting"`、`activeRunId` 变为 `null`、`pendingBackgroundTasks` 非空；随后子智能体完成到父线程 `ordinal:2` 唤醒前，还会经历短暂空窗（`status: "completed"`、`activeRunId: null`、`pendingBackgroundTasks: []`），而此时 `t3_thread_wait(runId: ordinal:1, timeoutMs: 1, untilDelegatedWorkSettled: true)` 仍返回 `{ timedOut: true }`。修改前 `T3CodeConnector` 既不检查 `blockedOnThreadWait`/`pendingBackgroundTasks`/`t3_thread_wait`，也只在 `ownedRuns()` 收录 `[firstRunId, runId, ...inputs]`，导致在 `ordinal:1` 结束瞬间误报 `ready`（或显示停滞），且彻底忽略子智能体完成后自动触发的无 `user_message` 续跑轮 `ordinal:2`。
     2. 当出现瞬态 `blocked`（如轮询超时错失恢复）把 `work.phase` 置为 `"waiting"` 且不存在未决提问/审批时，后续 `progress` 上报经 `BoardStore.progress()` 或 `DeepBotApp.acceptReport()` 均未将 `work.phase` 恢复为 `"running"`。
2. 从真实入口执行的操作：
   - 修改前使用未改动的 `T3CodeConnector` 对接本机真实 T3 Code 发起只读子智能体探针线程。
   - 修改后通过 `DeepBotApp` + `T3CodeConnector` 对接本机真实 T3 Code 发起完整生命周期实测，并用 `t3-mcp.mjs` 运行态测试覆盖多波次续跑、空窗期、续跑轮内真实提问/审批、`blocked -> running` 恢复（`partitioned=true/false`）及无 `t3_thread_wait` 的旧服务端退化。
3. 可观察的预期结果：
   - 子智能体运行中及唤醒间隙，`work.phase` 保持 `"running"`；
   - 若续跑轮发出真实结构化提问或审批请求，`work.phase` 正常切换为 `"waiting"`，用户答复后回到 `"running"`；
   - `ordinal:2` 完成后，连接器接管其输出并发出 `ready`，原 Bot 自动验收并向会话投递交付消息，`work.phase` 推进至 `"done"`。
4. 其它同类入口与边界：
   - `t3_thread_wait` 已加入 `internalTool` 过滤，避免暴露给前台 `codemode`（保持工具数断言为 4）。
   - 未通过 DeepBot 创建的人工 `user_message` 运行轮不会被 `isContinuationCandidate()` 误接管。
   - `BoardStore.progress()` 与 `DeepBotApp.acceptReport()` 恢复 `running` 前均校验不存在 `assignmentId === a.id || workId === w.id` 的未决 `open` attention。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `pnpm --filter @deepbot/agent typecheck && pnpm --filter @deepbot/agent test` | `0` / 196 项 | 通过（0 失败，0 跳过） | [agent-test.log](logs/agent-test.log) |
| `pnpm --silent verify ui run work-flow --run 15e056f5872cb966` | `0` / browser 场景 | 通过（生成 5 张浏览器截图） | [verify-work-flow.json](artifacts/verify-work-flow.json) |
| `pnpm --silent verify check --run 15e056f5872cb966`（`agent`/`ui`/`control`/`feature-map`/`source-copies` 8 项） | `0`（聚合退出码 `1` 为下述 2 项规则检查） | 8/10 通过（Agent 196/196，Desktop 137/137，Control 22/22，Feature Map 14/61，Source Copies 0 副本） | [verify-check.json](artifacts/verify-check.json) · [ui-test.log](logs/ui-test.log) · [control-test.log](logs/control-test.log) |
| `pnpm --silent verify check --run 15e056f5872cb966`（沙箱内 `source-rules` / `rules-tests` 2 项） | `1` / 6 通过 1 失败 | 失败（并行线程把 `apps/mobile/tests/activity-menu.test.mjs` 登记进 `rules/README.md`，但 `isolation.mjs` `sources` 未复制 `apps/mobile` 到沙箱） | [source-rules.log](logs/source-rules.log) · [rules-test.log](logs/rules-test.log) |
| `node scripts/check-rules.mjs && node --test scripts/check-rules.test.mjs`（宿主机主工作树直接运行） | `0` / 24 规则 + 7/7 规则测试 | 通过 | 待宿主机终检覆核 |
| `pnpm --silent verify evidence report --run 15e056f5872cb966` | `0` / `fresh: true` | `status: "failed"`（源自上述 2 项沙箱规则失败及缺 `ui:native`/`visual-review`） | [verify-evidence-report.json](artifacts/verify-evidence-report.json) |

unknown class 检查：在 [verify-check.json](artifacts/verify-check.json) 中 `desktop-clippy`、`desktop-types`（0 诊断）、`desktop-tests`（137/137）全部 `passed`（注：`source-rules` 在沙箱内因 `apps/mobile` 规则登记中断于规则校验步）。

## 原生截图与实际对比

| 检查项与位置 | 参照/修改前图片 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 原生桌面截图（`verify ui run work-flow --target native`） | — | — | 未执行：`verify env doctor` 返回 `xvfb: null` | 未验证（环境缺 `xvfb`） |

是否实际打开原图：否（本机无 `xvfb`，仅执行并验证了无头 `work-flow` browser 场景）。截图尺寸/环境是否一致：不适用。
实际入口点击、输入、保存和持久化结果：由 `DeepBotApp` 真实运行态 + `T3CodeConnector` + `t3-mcp.mjs` / 本机真实 T3 Code 端到端实测验证通过。
Fixture 覆盖范围与真实业务覆盖范围：`t3-mcp.mjs` 与 `t3-subagent-runtime.test.ts` 覆盖父轮等待、空窗期、多波次续跑、续跑轮提问与审批、重启重连、`blocked -> running`（分区/非分区）恢复以及无 `t3_thread_wait` 旧服务端退化；本机真实 T3 Code 额外实测完整端到端派工与自动回传。
动画关键帧/录屏（如适用）：不适用（本次改动为后端连接器与事项状态推进，不涉及桌面视觉与动画样式）。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| 修改前：本机真实 T3 只读子智能体探针 | 复现过早 `ready` 与忽略 `ordinal:2` | `ordinal:1` 结束、子智能体仍在 `running` 且 `t3_thread_wait` 返回 `timedOut: true` 时，原版 `T3CodeConnector` 发出 `ready`（`已派发子智能体，等待结果`），随后忽略 `ordinal:2` 最终结果 | [before-fix-live-probe.json](artifacts/before-fix-live-probe.json)（线程 `mcp:launch:a77bf1da454dde3ad885df3524c50422885d6001a3c6d365a2a6e911b3b33583`） | 复现定位成功 |
| 修改后：本机真实 T3 只读端到端实测（`DeepBotApp` + `T3CodeConnector`） | 子智能体执行与唤醒全过程保持 `phase: "running"`；`ordinal:2` 完成后自动回到原 Bot 并交付至 `phase: "done"` | `queued -> running`；子智能体 `running` 且 `t3Status: "waiting"` / `t3ActiveRunId: null` 时 `phase` 持续保持 `running`；`ordinal:2` 启动并完成后，`adoptedRuns` 接管 `ordinal:2`，Bot 收到 `ready` 并向 `dm:xiaocai` 发出结果消息，`work.phase === "done"`、`state === "ended"` | [after-fix-live-e2e.json](artifacts/after-fix-live-e2e.json)（工作 `work:live-e2e-1795921405861`、父线程 `mcp:launch:80325b1a1cf449f040bcf2b918019868f4df2405a9db5c6bbc75215d74e881fb`、子线程 `thread:delegated-task:command%3Amcp%3Ae03079af-3ee7-4d2a-a92c-5f23977c77a9%3Adelegate-task%3A49f25eb1-569e-4aba-9c4c-71a1bc8131c5`、交付消息 `msg-6d4a2bc0-0fec-4875-85cf-c9c11f799233`） | 通过 |
| 运行态隔离集成测试（含续跑轮提问、`blocked -> running` 恢复） | 续跑轮真实提问转 `waiting`、答复后回 `running`、瞬态 `blocked` 收到 `progress` 恢复 `running` | 全部 3 条运行时用例 + 38 条连接器用例（共 41/41）全部通过 | [agent-test.log](logs/agent-test.log) | 通过 |

## 失败、未验证项与复验

- 缺失环境/失败步骤：
  1. **Mac 远端 T3（`http://10.10.18.254:3773/mcp`）不可达**：从本机 Linux 访问超时（`The operation was aborted due to timeout`），未能在线读取用户截图里的 Mac 原事项 `修复 Pi 1.7.0 兼容并启动 DeepWr…`；已通过现场截图、本机同源 1.1.0 运行时对比与本机真实 T3 复现确认完全一致的根因并完成修复与实测。
  2. **原生桌面 UI 截图（`--target native`）未执行**：`verify env doctor` 显示 `xvfb: null`，`evidence report` 中 `ui:native` 与 `visual-review` 标记为缺失。
  3. **`verify check` 沙箱中 `source-rules` 与 `rules-tests` 失败**：并行活动线程 `0cbeb913` 在主工作树 [rules/README.md](../../../rules/README.md) 登记了 `apps/mobile/tests/activity-menu.test.mjs` 用例并更新了 [check-rules.mjs](../../../scripts/check-rules.mjs)，但 [isolation.mjs](../../../tools/control/isolation.mjs) `sources` 未包含 `apps/mobile`，导致沙箱副本缺少 `apps/mobile/`。因按约定不能越界修改并行线程所属文件，已在宿主机主工作树直接运行 `node scripts/check-rules.mjs && node --test scripts/check-rules.test.mjs` 通过（24 条规则 / 7/7 测试全过）。
  4. **未打包或部署**：严格遵守任务边界（「交付源码和验证证据，不打包或部署」），未覆盖本机已安装的 `~/.local/opt/DeepBot/1.1.0` 运行时。
- 影响范围：后端连接器与事项运行态逻辑已在主工作树修复并经全套后端/桌面/控制测试与本机真实 T3 实测验证；Mac 现场原单、原生 Xvfb 桌面截图以及并行 Android 线程尚未合并完的 `isolation.mjs` 暂未在本轮覆盖。
- 下一轮具体复验命令与人工操作：
  - 待并行 Android 线程更新 `tools/control/isolation.mjs` 或合一后，在带 `xvfb` 的 Linux/Mac 环境重跑 `pnpm --silent verify check` 与 `pnpm --silent verify ui run work-flow --target native`；如需在 Mac 上验证原现象，按发布流程打包/更新 Mac 端后再建或复测含子智能体的 T3 事项。
- 关联功能地图或检查规则（如适用）：已更新 [references/features/work.md](../../../references/features/work.md) 第 5 节「注意事项」。

## 最终结论

- **代码检查**：本任务涉及的 `agent`（196/196）、`desktop`（clippy / types / 137/137 tests）、`control`（22/22）、`feature-map`、`source-copies` 全部通过，宿主机 `check-rules` / `check-rules.test.mjs`（7/7）通过；`verify check` 沙箱仅因并行线程的 `apps/mobile` 规则未被 `isolation.mjs` 阶段复制而报告 `source-rules` / `rules-tests` 失败。
- **原生显示**：未验证（环境 `xvfb: null`，且本次改动不含 UI 样式）。
- **实际交互**：通过（`DeepBotApp` 全生命周期集成测试 + 隔离浏览器 `work-flow` 场景通过）。
- **真实业务**：通过（修改前/后均基于本机真实 T3 Code MCP `claudeAgent` 线程完成只读对比实测，子智能体执行期间保持 `phase: "running"`，完成后自动接管 `ordinal:2` 并回传 `dm:xiaocai` 完成交付；Mac 原宿主因网络超时未直接连上）。

对话中展示的最终结果图片：无原生截图（本机 `xvfb: null`，本次修复集中于后端状态映射与 T3 连接器轮询链路，详见本报告与 `verify` 浏览器截图产物）。
