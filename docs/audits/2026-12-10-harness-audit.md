# DeepBot 运行时（harness）提示词审计 · 2026-12-10

## 假设

- **范围**：`packages/agent` 里会作为文本送进模型的内容，包括前台契约 `FRONT_INSTRUCTIONS`（以及 `AGY_FRONT_INSTRUCTIONS`、`CHAT_FILE_INSTRUCTIONS`）、后台 `WORKER_INSTRUCTIONS`、Antigravity 的前台和后台系统契约、前台与后台工具描述、单条事件指引 `reportInputText`、explore 子代理提示，以及模型请求配置（`runtime/models.ts`、`runtime/app.ts`，还有它们调用的 `pi-ai` / `pi-durable` 1.5.0）。`AGENTS.md`、`CLAUDE.md` 和 `.agents/skills` 已在 `1b8746e` 做过 prompt-audit，这次不再覆盖。
- **目标模型**：Claude Sonnet 5.5（`models.ts:76` 里 anthropic provider 的默认值）。同一套提示词还会送给 OpenAI / Codex（`gpt-6.1-terra`、`gpt-6-sol`）和 Antigravity 运行时。行为类改动（F3、F5、F6、F7）的依据来自 Claude 的文档行为，用在别的模型上要先自己探测。
- 没有真实模型可以做前后对比。verify CLI 只有假模型，所以行为类改动在下文都算假设，不是结论。

## 摘要

影响最大的两条都出在 Antigravity（agy）运行时拼出来的提示词里：

1. **agy 后台分身被告知用不存在的工具**（F1）。agy 后台只挂了 `report_progress`、`report_question`、`record_artifact`、`pass_wait`、`connector_list`、`connector_call`。它拿到的 `WORKER_INSTRUCTIONS` 却让它用 `explore`、`handoff`，还让它“用 codemode 写脚本调用 tools.<名字>()”，紧跟着的一行又说用 `connector_list` / `connector_call`，同一份提示里前后矛盾。
2. **agy 前台的派活对象规则和通用规则冲突**（F8，只标记）。agy 契约写的是“长任务必须调用 `work_start(assignee: "self")`”，前台通用规则写的是“用户点名优先，确认的规矩其次，兜底 self”。

其余是几处小问题：措辞仍停留在“首期”阶段、一份会过时的工具名单、由单次事故堆出来的特例句、代码已经强制的规则又用“必须”重复强调。请求配置层基本干净：pi-ai 给 `claude-sonnet-5-5` 发的是 adaptive thinking、按消息 effort 和 `drop_block`，system 只追加不改写。不过“思考关闭”这一档的实际效果和名字相反（F9）。

| 组 | 进 diff 的发现 | 只标记 |
| --- | --- | --- |
| 1 过时提示文本 | 5（F2、F3、F5、F6、F7） | 1（F11） |
| 2 指令自相矛盾或事实过时 | 1（F1） | 2（F8、F12） |
| 3 工具描述 | 1（F4） | 0 |
| 4 请求配置与架构 | 0 | 2（F9、F10） |

## 发现（按置信度排序）

### F1 · 高 · agy 后台提示点名不存在的工具 · 组 2（事实过时 / 同一提示内冲突）

- **位置**：`packages/agent/src/runtime/app-agy-host.ts:29-31`，在 `:291` 拼进 agy 后台契约
- **原文**：「大范围代码库检索可用 explore 子代理…长任务跨阶段时可用 handoff 归档摘要…连接器的工具型能力用 codemode 写脚本调用 tools.<名字>()」；同一份契约的下一行：「以及 connector_list / connector_call（调用外部连接器工具）」
- **依据**：`buildWorkerToolSet` 只把 `shared`（`report_progress`、`report_question`、`record_artifact`、`pass_wait`）桥接给 agy（`tools.ts:1546`）。`handoff`（`:1453`）和 `explore`（`:1476`）只在 Pi 扩展里有，agy 后台也没有 codemode。模型会去调这些工具，调用失败或卡住。
- **动作**：`rewrite`。改成 `workerInstructions(tools, tooling, connectors)`：Pi 版输出和原来逐字相同，agy 版去掉 explore、handoff、codemode，并在 `:291` 改用 `AGY_WORKER_INSTRUCTIONS`。按组 2 规则，这条只提议，不自动应用。

### F2 · 中 · 「首期」阶段措辞 · 组 1d（迁移相对措辞）

- **位置**：`src/bot/tools.ts:847`、`src/work/ledger.ts:26`、`src/runtime/app-attentions.ts:673`；测试 `tests/herdr-remote.test.ts:675,698`
- **原文**：「远端 Herdr…首期强制人工审批」
- **依据**：模型看不到阶段计划，“首期”暗示以后会放开，等于给了一个不存在的备选。规则本身（远端不能代审）`app-attentions.ts:670-680` 已在代码里强制。
- **动作**：`rewrite` 成「远端 Herdr 的权限请求只能由用户本人审批」，禁止的强度不变，同时更新两条测试断言。面向用户的同类文案（`policy/approval-policy.ts:1077`、`connectors/herdr-dispatch.ts:964,1314`）不进 diff，要统一的话一起改。

### F3 · 中 · 代码已强制的流程规则还用加重语气 · 组 1a（施压措辞）

- **位置**：`app-agy-host.ts:20`
- **原文**：「前台必须短，长活一定调用 work_start」「work_start 必须写明确目标、验收标准与范围」「收到 ready 汇报必须 work_detail 检查证据」
- **依据**：这段提示里有 6 个「必须」、3 个「绝不」、2 个「严禁」，标记一多就不再分轻重。这三处都是流程规则：`goal` 和 `criteria` 是 schema 必填项，`reviewWork` 会逐条要求证据并限制最多返工两次（`app-work.ts:1335,1404`）。当前模型会照字面执行，加重语气反而让它过度触发。
- **动作**：`rewrite` 成平常语气，并附上理由（“这样并行事项不阻塞聊天”）。诚实类、审批类、删除前确认类的禁令一律不动（keep 第 5 条）。

### F4 · 中 · agy 前台契约里手写的工具名单 · 组 3（与真实工具列表重复）

- **位置**：`app-agy-host.ts:285`
- **原文**：「（say、pass、react、bot_message、work_*、…、connector_list、connector_call）」
- **依据**：现在和桥接出去的工具一致，但新增或删除工具时没有任何检查，名单会悄悄过时。模型本来就能从 MCP 的工具列表看到全部工具。
- **动作**：`rewrite`，只保留「你仅通过已挂载的 deepbot MCP 服务与 DeepBot 前端交互」。

### F5 · 中 · 单次事故写成的特例句 · 组 1d（补丁堆积）

- **位置**：`app-agy-host.ts:20`
- **原文**：「用户回复「用它再跑一遍」时结合上一轮确定派活对象。」
- **依据**：只覆盖一个原句，换个说法就不起作用。应写成通用原则。
- **动作**：`rewrite` 成「用户用「它」「刚才那个」等指代派活对象时，按上下文确定是哪一个。」

### F6 · 中 · ACP 的能力限制写在全局提示里 · 组 1d（补丁堆积，应修上下文）

- **位置**：`app-agy-host.ts:20`；`src/bot/tools.ts:261-297`（`buildFrontDispatchers`）
- **原文**：「不要假定 ACP 连接器提供内部 read_file…它不能运行通用命令。让它使用专用文件编辑工具交付…不要把内部工具或不必要的执行方式强加为验收标准。」
- **依据**：这是某一类执行器的事实，却作为特例写进每一轮的全局提示。放进「派活对象」里对应执行器的条目上，模型只会在看到 ACP 执行器时读到它。`ConnectorStatus.transport` 可以区分 ACP。
- **动作**：`move`。全局提示只留「验收标准不要要求它做不到的执行方式」，ACP 条目加 `note`。

### F7 · 中 · 后台“不许提前停”的督促句 · 组 1d（Sonnet 5.5 点名的复测项）

- **位置**：`app-agy-host.ts:31`
- **原文**：「不要说后续可以做却停止，除非受阻。」
- **依据**：对 Sonnet 5.5，迁移指南把 “do not be lazy” 一类的督促句列为应先删再复测的对象。这句在 GPT/Codex 上的必要性没有证据。
- **动作**：`remove`，放在单独的补丁里，因为它和 F1 改的是同一段。如果后台实际跑的是 GPT 或 Gemini，或者删掉后出现带着“后续可以…”就停下的回报，就保留。

### F8 · 高 · 只标记 · agy 前台派活对象规则冲突 · 组 2

- **位置**：`app-agy-host.ts:285`「长任务必须调用 work_start(assignee: "self") 派给你的后台分身执行」，对照 `:20`「用 work_start 的 assignee 选择；用户点名优先，确认的规矩其次，兜底 self」
- **为什么不直接改**：按 git 顺序，agy 那行（`e3263f5`，12-01）比通用规则（`4a5ac0b`，11-25）新。照规则应该把旧的改成新的，也就是全部派给 self，但这和 Pi 运行时、`work_start` 的 `assignee` 参数、已确认的规矩都冲突，看起来不像本意。
- **需要你决定**：agy 前台是否也按点名和规矩选执行器？如果是，删掉 `(assignee: "self")`，改成「长任务用 work_start 交给后台」。

### F9 · 中 · 只标记 · 「思考：关闭」在 Sonnet/Opus 5.5 上反而是 effort high · 组 4

- **位置**：`runtime/app.ts:927-949,1537-1573`；pi-ai `dist/api/anthropic-messages.js:898-976`
- **依据**：这两个模型在 pi-ai 目录里是 `thinkingLevelMap.off: null`，于是 thinking level 为 "off" 时走按消息 effort 的分支，`activeEffort = options.effort ?? "high"`。用户选“关闭”，实际得到的是 high，比模型默认还高。
- **建议**：DeepBot 这边遇到 `thinkingLevelMap.off === null` 的模型时，把 "off" 映射成 "low"，或者向 pi-ai 报告。改动落在代码里，修复位置要你来选，所以不放进 diff。

### F10 · 低 · 只标记 · 默认 Claude 模型没配拒答回退 · 组 4

`claude-sonnet-5-5` 返回 `stop_reason: "refusal"` 时，这一轮 Bot 就直接结束。pi-ai 支持 `compat.allowedFallbackModels`，会转成服务端的 `fallbacks`，可以给默认模型配上 `claude-sonnet-5`。

### F11 · 低 · 只标记 · Herdr 代审规则写了四遍

前台提示（`:20`）、工具描述（`tools.ts:847`）、单条事件指引（`ledger.ts:26-28`）、代码强制（`app-attentions.ts:670-680`）各写一遍。内容一致，属于还在正常工作的冗余（keep 第 8 条），所以不进 diff。以后改这条规则时，要记得四处一起改。

### F12 · 低 · 只标记 · 两处脆弱的派生和缺失的约束

- `AGY_FRONT_INSTRUCTIONS` 是对 `FRONT_INSTRUCTIONS` 做 `String.replace` 得到的（`app-agy-host.ts:22`），没有测试保护。以后一改 codemode 那句，替换就会悄悄失效，agy 又拿回 codemode 的说法。建议加一条断言：`AGY_FRONT_INSTRUCTIONS` 包含 `connector_call`、不含 `codemode`。
- Pi 后台提示写着“可以联网”，但 Pi 路径没有像 agy 那样注入权限边界那一行（`app.ts:1574`）。策略闸门会拦下越权调用，模型却会白白尝试。

### 明确保留的部分

- 停止确认的原话「“事项标题”已经开始了，确定要停止吗？」：代码 `isPendingStopConfirmationMessage` 按这句话识别状态，`test/antigravity.test.ts:2465` 也有断言。
- Herdr 清理时保护 working、blocked 等状态的写法：这是破坏性操作，需要精确脚本（keep 第 3 条），`herdr.ts` 里也有对应实现。
- 「严禁礼貌性确认或无意义来回互发造成死循环」：已经写了原因。
- 所有审批、权限、删除前确认和诚实交付类的禁令。

## 提议的 diff

- [2026-12-10-harness-audit.patch](2026-12-10-harness-audit.patch)：F1、F2、F3、F4、F5、F6。`FRONT_INSTRUCTIONS` 整段在源码里只占一行，所以 F3、F5、F6 的前台部分合在同一个 hunk 里；想只要其中一部分，照上面各条的原文和新文手改。
- [2026-12-10-harness-audit-worker-finish.patch](2026-12-10-harness-audit-worker-finish.patch)：F7，要在主补丁之后应用。
- 两份补丁都不碰 `AGY_FRONT_INSTRUCTIONS` 依赖的 codemode 那句，`String.replace` 继续有效。

```bash
git apply docs/audits/2026-12-10-harness-audit.patch
git apply docs/audits/2026-12-10-harness-audit-worker-finish.patch
```

## 已验证

- 两份补丁都应用后：`tsc --noEmit` 通过。`pnpm --silent verify test agent agent-types` 的 74 个任务里 73 个通过，失败的是 `tests/routine-relay.test.ts` 的耗时断言（26 路并行下 48 ms，上限 20 ms），带补丁单独运行 7/7 通过，判断为负载导致的抖动。验证完已反向应用，工作区恢复干净。
- **没验证的**：行为类改动（F3、F5、F6、F7）对真实模型的效果。假模型测不出来，要在实际使用的模型上各跑几轮相关场景，比如“它再跑一遍”、ACP 验收、后台长任务收尾。
