# T3 结构化提问原聊天可选与 Bot 代答确认 验证记录

- 时间与时区：2026-11-27 22:01:53 PST
- 验证人：AI 执行代理（`/ccs-mode`）
- 目标/触发条件：落实调研报告 [205800-t3-question-chat-reply](../205800-t3-question-chat-reply/report.md) 选定方案：让归属 PC 上 T3 待答问题在同账号 Android 原聊天展示可操作选项、保持桌面端可答并标注 Bot 代答来源；允许 Bot 将用户对普通提问的明确答复通过 `question_answer` 绑定来源消息并经 T3 确认后才解除与回执；严格隔离审批/外部请求、多题歧义、并发/重复、过期与跨会话边界；遵循用户纠正不打包、不生成测试 APK。
- 代码：Git HEAD `4a5ac0b` + 工作区改动（`packages/agent/src/{protocol,wire,work/ledger,connectors/port,connectors/t3code,bot/tools,bot/turn-receipt,runtime/app,multihost/peer-directory,multihost/manager}.ts`、`apps/desktop/ui/{components/ChoiceCard.tsx,features/chat/AttentionCard.tsx,state/runtime.ts}`、`apps/desktop/FixtureApp.tsx`、`apps/mobile/{ui/attentions.ts,ui/AttentionCard.tsx,ui/client.ts,App.tsx}` 及回归测试与功能地图）。
- 环境：Linux `7.0.0-43-generic x86_64`、Node `v26.13.1`、`nsh 0.4.0 (e626a8d)`、`verify` bubblewrap 隔离环境（`runId=abf499e1de3af965` 全套门禁、`runId=a24856bc0362b928` UI/API 实跑）。
- 数据：隔离临时目录 + [t3-mcp.mjs](../../../../packages/agent/test/fixtures/t3-mcp.mjs) + [CoordinatorServer](../../../../packages/coordinator/src/server.ts) + [DeviceRelay](../../../../apps/mobile/ui/relay.ts) + `nsh` 无头原生桌面（`FixtureApp.tsx`）+ 无头 Chromium 浏览器（`attention-flow`）。
- 参照：[205800-t3-question-chat-reply/report.md](../205800-t3-question-chat-reply/report.md)、[design/components/list.md](../../../../design/components/list.md)、[design/layout.md](../../../../design/layout.md)。
- 总结论：产品代码及可用隔离端到端/桌面无头/移动中继与协议测试全部通过；因宿主机无 `Xvfb`（`xvfb: null`）且按用户约定不构建 Android APK，X11 原生宿主截图与 Android 真机/模拟器 APK 安装未验证。

## 复现与预期

1. 前置条件：PC 端 Bot 向 T3 派活，T3 通过 `WAIT_QUESTION` 进入运行中等待提问（`pendingRequestCount: 1`），提问卡处于 `open` 状态。
2. 从真实入口执行的操作与边界：
   - **Android 原聊天通道**：打开 Bot 原聊天拉取 `message.history` 及实时接收 `thread.delta` 上的 `attentions[]`，显示可点选项及多题表单，点击发送 `attention.reply`（带 `expectedEpoch` 與 `answers`）。
   - **桌面端原聊天与 Bot 代答通道**：引用卡片或直接文字回复，Bot `runTick` 收到 `待答复提问` 与 `replyTo.attentionId`；误调 `work_send` 被拒；调用 `question_answer` 绑定 `sourceMessageIds` 提交；审批/外部/规矩卡、多题未引用、重复绑定、早于提问的消息及跨会话消息均被拒绝；T3 界面外部解决后从 `activity` 读取真实所选答案并同步，解锁后续 `work_send`；`remote-reply` effect 支持进程重启持久化送达。
3. 可观察的预期结果：
   - `work_send` 在存在未决远端提问/审批/外部请求时报错拒绝；
   - 提交给 T3 前卡处于 `open`、`replyPending: true`、事项停在 `waiting`、无 `bot-answer-receipt:` 消息；
   - T3 返回确认后卡片才变为 `resolved`（`answeredVia: { kind: "bot", messageIds }` 或 `{ kind: "card" }`）、桌面与手机卡片显示 `由 Bot 按你的消息代选`、事项恢复 `running` 并仅写入一条带 `workId`/`workTitle` 的确认回执；
   - `t3_thread_send` 返回 `steered` 时进度明确提示 `补充已交给 T3 Code；它正在等你回答提问，提问解除前不会读取`。
4. 其它同类入口与边界：`approval`（`批准`/`拒绝`）、`external`（仅提示 `请在电脑上的 T3 Code 处理`）、`rule`、并发 `reply_pending`、中途被 T3 UI 抢先解决（`resolvedBy: "t3"`）、T3 报错回滚 `replyPending`/`answeredVia` 并写失败提示、旧版 PC 缺失 `attentions` 时手机降级显示 `ask` 文本气泡。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `pnpm --silent verify check`（`runId=abf499e1de3af965`） | `0`（9/9 项通过，0 失败，0 skipped） | 通过 | [verify-check.json](artifacts/verify-check.json) |
| `agent-tests`（含 `connectors.test.ts` 33 + `runtime.test.ts` + 其余单测） | `0`（177 passed / 0 failed / 0 skipped，25.0s） | 通过 | [agent-test.log](logs/agent-test.log) |
| `desktop-tests`（`nsh test apps/desktop` 全套） | `0`（128 passed / 0 failed，4m 19s） | 通过 | [ui-test.log](logs/ui-test.log) |
| `nsh check apps/mobile && node --test apps/mobile/tests/*.test.mjs` | `0`（静态检查通过 + 4/4 移动协议与 UI 单测通过） | 通过 | 对话命令实测输出 |
| `node scripts/check-feature-map.mjs && node scripts/check-rules.mjs` | `0`（14 功能页 58 入口；24 条机器规则） | 通过 | [verify-check.json](artifacts/verify-check.json) |

注：最终文档（本报告与 [test/README.md](../../../README.md)）落盘后，另执行一次完整的 `pnpm --silent verify check && nsh check apps/mobile && node --test apps/mobile/tests/*.test.mjs` 作为最终修改后门禁复核。

## 原生截图与实际对比

| 检查项与位置 | 参照/修改前图片 | 本次截图 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| `verify ui run attention-flow` 待答复态（Browser） | [design/components/list.md](../../../../design/components/list.md) | ![待答复提问卡](screenshots/browser-attention-flow-01-open.png) | 使用 `read_file` 打开检查：左侧边栏 Bot 正常，中间问答卡左对齐、`A 整理周报`/`B 检查资料`/`C 其他` 排布清晰，无截断或重叠 | 通过（Browser 目标） |
| `verify ui run attention-flow` 已答复态（Browser） | [design/components/list.md](../../../../design/components/list.md) | ![已答复提问卡](screenshots/browser-attention-flow-02-answered.png) | 使用 `read_file` 打开检查：卡片保留提问正文与高亮选中的 `[A] 整理周报`，无多余 `由 Bot 按你的消息代选` 来源行，后续会话气泡完整 | 通过（Browser 目标） |
| `nsh test apps/desktop/tests/choice-card.test.tsx` Bot 代答来源标注（桌面无头原生渲染） | [ChoiceCard.tsx](../../../../apps/desktop/ui/components/ChoiceCard.tsx) | 无头原生 Runner（未输出 PNG） | 测试断言实测通过：屏幕文本含 `对，按这个做` 与 `由 Bot 按你的消息代选`（`id:attention-t3-bot-answered-source`），用户直点卡 `q1` 无 `-source` | 通过（无头行为断言） |

是否实际打开原图：是（已打开两张 `browser-attention-flow` PNG）。截图尺寸/环境是否一致：Browser 视口一致；X11 原生宿主截图未跑（无 Xvfb）。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| Android 端到端与单位测试（`apps/mobile/tests/attention.test.mjs`） | 接收 `thread.delta` 与 `message.history` 内含 T3 选项，提交 `attention.reply` 解锁 T3，拒绝对话错 epoch/重复/`external`/非法 `approval` | 2/2 测试通过：T3 fixture 收到 `{ branch: ["dev"] }`，卡变 `resolved` (`answeredVia: { kind: "card" }`)，work 回 `running` | [attention.test.mjs](../../../../apps/mobile/tests/attention.test.mjs) | 通过 |
| REPRO-1 与 `question_answer` 全边界（`runtime.test.ts`） | `work_send` 拒绝，`question_answer` 仅在 T3 确认后落回执，并发/外部解决/重启/审批/歧义/重复绑定与前置消息校验准确 | 5 组新增测试及全套 141/141 通过；重启后持久化 `remote-reply` 送达 T3 fixture 并写入 `bot-answer-receipt:` | [runtime.test.ts](../../../../packages/agent/tests/runtime.test.ts)、[agent-test.log](logs/agent-test.log) | 通过 |
| T3 `WAIT_QUESTION` 阻塞 `steered` 提示与 UI 解题提取（`connectors.test.ts`） | 挂起期间 `steered` 显示等待提示；UI 解题后从 `activity` 提取 `在 T3 Code 选择：开发分支`，未轮询时 `respondRequest` 返回 `resolvedBy: "t3"` | 33/33 通过，无多余 `respond` 调用 | [connectors.test.ts](../../../../packages/agent/test/connectors.test.ts) | 通过 |
| `verify api snapshot` 与异常 `attention.reply` 探测 | 返回快照并准确拒绝不存在提问 | `seq: 16`；不存在卡退出码 `1`，错误码 `API_REJECTED`（`提问已处理或不存在`） | [api-snapshot.json](artifacts/api-snapshot.json)、[missing-reply.json](artifacts/missing-reply.json) | 通过 |

## 失败、未验证项与复验

- **`verify ui run attention-flow --target native`**：未验证。宿主机 `verify env doctor` 返回 `"xvfb": null`（系统未安装 `Xvfb`，历史 `/var/tmp/.../Xvfb` 脚本指向不存在的 `/work/capture-Xvfb`），无法在 `bwrap` 中启动私有 X11 显示。替代覆盖为 `nsh test apps/desktop` 全套 128 项桌面无头原生渲染测试及 Browser 目标 `attention-flow`。如需补齐原生截图，需先在宿主机安装 `Xvfb` 后执行 `R=$(pnpm --silent verify env start | node -pe 'JSON.parse(require("fs").readFileSync(0)).runId') && pnpm --silent verify ui run attention-flow --target native --run "$R"`。
- **Android 模拟器 / 真机安装新 APK 交互**：未验证（按约定不启动打包流程、不生成测试 APK）。Android 界面类型/组件与时间线/多机同步协议已通过 `nsh check apps/mobile` 与 `node --test apps/mobile/tests/*.test.mjs` 验证；后续如需真机 UI 点击验收，可在允许打包时按 [apps/mobile/README.md](../../../../apps/mobile/README.md) 构建并在模拟器/ADB 验证原聊天卡片点击与多题表单。

## 最终结论

- 代码检查：通过（`verify check` 9/9 通过，`nsh check apps/mobile` 与规则/功能地图校验通过）。
- 原生显示：无头原生桌面渲染断言 128/128 通过；`attention-flow` Browser 截图通过；X11 原生宿主截图因缺少 `Xvfb` 未验证。
- 实际交互与真实业务：连接器 33/33、运行时 141/141（含 REPRO-1 全路径与重启持久送达）、桌面无头 128/128、Android 中继与协议 4/4 及隔离 `verify` UI/API 检查全部通过；Android 新包实机安装未验证。
