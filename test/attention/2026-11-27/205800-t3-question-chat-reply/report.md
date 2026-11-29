# 提问与审批：T3 结构化提问在聊天里答了却没解除（调查）

- 时间与时区：2026-11-27 20:40–21:10 PST，故障窗口 2026-11-28 04:05–04:51 UTC。下文时间都用 UTC。
- 验证人：调查线程（派工 `assignment:tool:36629`）
- 目标/触发条件：重建桌面排序事项 `work:tool:36434` 的真实 AskUserQuestion 时间线，说明为什么用户确认后仍在等待、后来是谁解除的，并给出修复方案。
- 代码：工作区 `4a5ac0b` 加未提交改动。故障时运行的是安装版 `1.0.0-20261127.063500`，进程 19:32 PST 启动，覆盖整个窗口。本链路上两边语义一致，见「运行版本差异」。
- 环境：Linux，T3 Code 0.1.13-nightly.20261125.5258，DeepBot 生产 sidecar，Android 手机作为同账号对端。
- 数据：只读。DeepBot 账本先用 `sqlite3 .backup` 复制到 `/tmp/inv-deepbot`；T3 用 `sqlite3 -readonly` 读 `statev2.sqlite`；T3 trace 复制到 `/tmp/inv-t3logs`（日志约 30 秒轮转一次）。复现放在临时目录，用合成数据。生产设置没改，也没替用户答题或审批。
- 总结论：根因已查明，复现通过，修复方案待实施。

## 结论

1. **提问生成和持久化已证实。** T3 在 04:05:50 产生 `user_input` 请求。DeepBot 在 04:05:52 写入一张 `decision` 卡片，带 `remoteRequest.kind = "question"` 和 3 个选项，同时写入一条 `kind: "ask"` 的聊天消息，事项进入 `waiting`。
2. **用户在手机上回答，手机没有提问卡。** 04:15:43 的「是的，是这个意思」来自 `peer:host-9452f86c…`，这个对端在本机缓存里的名字是「Android 手机」。已发布的 Android 源码（`DeepBot-Android-source.zip`）和当前源码一样，`client.ts` 的 `line()` 只保留 `id/mine/text/time/images`，丢掉 `kind` 和 `attentionId`。整个移动端没有任何 `attention` 处理。提问在手机上只是一条普通 Bot 消息，没有选项也没有答题入口。手机当时是否真的收到并显示了这条消息，没有日志可证，未核实。
3. **聊天文字按设计不会去答 T3 提问。** `message.send` 自动答卡的条件里明确排除了 `remoteRequest.kind === "question"`（`packages/agent/src/runtime/app.ts:1603`）。消息因此成了普通批次交给前台 Bot。
4. **Bot 看不到这是一道结构化提问，也没有答题工具。** 批次里只有事项看板，`phase: waiting`，`progress` 是问题原文，没有 `attentionId`、选项，也没有「需要结构化答复」的说明（pi entry 36441）。Bot 工具里能用的只有 `work_send`，它的描述还写着可以「回答问题」（`bot/tools.ts:339`）。`t3_pending_request` 被连接器归为内部工具，不开放给 Bot（`connectors/t3code.ts` 的 `internalTool`）。Bot 于是调用了 `work_send`。
5. **成功回执和未解除的等待会同时存在。** `t3_thread_send(mode:auto)` 在 04:15:52 返回 `delivery: "steered"`，连接器照搬成「补充已送达 T3 Code 当前运行」。这时 Claude 这一轮正阻塞在 AskUserQuestion 上，steer 消息只是进了 T3 的队列。它在 04:50:27.015 才进入这一轮，比提问解除晚 31 毫秒。所以「送达」只代表 T3 接受了这条消息，不代表被读到，更没有答上那道题。T3 的 `pendingRequestCount` 一直是 1。
6. **解除问题的是 T3 界面里的一次人工答复，不是 DeepBot。** 04:50:24.724 有一个 websocket UI 客户端打开这个线程（`thread.visit`），同一毫秒 T3 桌面渲染进程挂载了输入区。04:50:27.031 同一个 websocket 通道发出 `runtime-request.respond`，答案是「对，按这个做 (Recommended)」。这个线程的 respond 没有来自 MCP 的调用，DeepBot 连接器记录里也没有 `reply:` 报告。DeepBot 是在 04:50:28 轮询到 `pendingRequestCount = 0` 后才把卡片关掉的，值写成「T3 Code 已处理」。trace 没有记录 websocket 会话属于谁，所以「是用户本人点的」是推断：这次点击距 Bot 04:49:59 让用户去 T3 点第一项只隔 25 秒，时间吻合，但无法核实。
7. **桌面原聊天其实可以直接答。** 桌面的 `AttentionCard` 对这类卡片会渲染 `RemoteQuestionForm`，提交 `attention.reply` 并带 `answers`。Bot 在 04:49:59 却让用户去 T3 操作，因为它不知道原聊天里的卡片可以答。桌面那时有没有显示这张卡片，没有界面日志，未核实。

时间线逐条证据见 [timeline.json](artifacts/timeline.json)。

## 证据分级

| 环节 | 结论 | 证据 |
| --- | --- | --- |
| T3 生成结构化提问 | 已证实 | T3 `projection_runtime_requests`：created 04:05:50.418，resolved 04:50:26.984；线程 item 29/30 |
| DeepBot 收到并持久化 | 已证实 | 连接器记录的 question 报告（04:05:51.879）；账本 attention、`ask` 消息（04:05:52.017） |
| 桌面原聊天呈现、可操作 | 代码已证实，当时是否显示未核实 | `AttentionCard.tsx:13-26`；没有界面日志 |
| 手机呈现 | 代码已证实不可操作；送达未核实 | 发布源码与当前源码 `apps/mobile/ui/client.ts:199`；移动端没有 `attention` 引用 |
| 用户答复来源 | 已证实来自 Android | 账本消息 requestId `peer:host-9452f86c…` + `cache/remote` 的 `hostLabel` |
| Bot 选择 `work_send` | 已证实 | pi entries 36441/36444/36447 |
| T3 接收普通消息 | 已证实，`steered`，但到 04:50:27 才进入这一轮 | T3 `projection_messages` created 04:15:52.209；item 31 updated 04:50:27.015 |
| 等待未解除 | 已证实 | T3 请求在 04:50:26.984 之前一直 pending；DeepBot attention 一直 open |
| 解除者 | T3 UI websocket 已证实；具体是谁未核实 | `server.trace.ndjson.8`：`thread.visit` → `runtime-request.respond`；`desktop.trace.ndjson` 的 IPC |
| DeepBot 是否代答 | 已证实没有 | 没有 MCP respond，没有 `reply:` 报告，attention.value =「T3 Code 已处理」 |

## 运行版本差异

安装版 `/home/swj/.local/opt/DeepBot/1.0.0-20261127.063500/agent/src` 与工作区对比：

- `connectors/t3-questions.ts` 相同。`work_send` 的定义和 `message.send` 的排除条件相同（行号 1504 → 1603）。
- `connectors/t3code.ts`、`runtime/app.ts` 的差异只是连接器记录改成异步存储（`DurableRecords` → `T3FileRecords`），以及 `reportOwner` 查询方式变了。`send`、`respondRequest`、`syncRequests` 的判断逻辑不变。
- 结论：用当前源码修复，就能覆盖这次故障的路径。

## 现有结构化答复能力

| 入口 | 能否答 T3 提问 | 说明 |
| --- | --- | --- |
| 桌面原聊天卡片 | 能 | `attention.reply` + `answers` → `answerAttention` → `remote-reply` effect → `T3CodeConnector.respondRequest` → `t3_pending_request respond` |
| 桌面输入框打字 | 不能 | `app.ts:1603` 排除了 T3 question |
| Android | 不能 | 没有卡片 UI；`multihost/manager.ts:989/1819` 已能路由转发来的 `attention.reply`，但手机不会发 |
| 前台 Bot | 不能 | 没有答题工具；`t3_pending_request` 属于内部工具；`work_send` 只能发普通消息 |
| T3 界面 | 能 | 本次实际解除路径 |

## 复现与预期

隔离复现文件是 [incident-repro.test.ts.txt](artifacts/incident-repro.test.ts.txt)，输出见 [incident-repro.txt](logs/incident-repro.txt)。它使用仓库的测试模型、`FixtureConnector`、`MemoryStorage`、真实的 `T3CodeConnector` 和 T3 MCP fixture，数据都放在临时目录。

| 用例 | 操作 | 当前实际结果 | 修复后应为 |
| --- | --- | --- | --- |
| REPRO-1 | 打开一张 T3 question 卡后，用户发「是的，是这个意思」，模型调用 `work_send` | attention 仍 `open`，`respondRequest` 调用 0 次，执行器收到 1 条普通输入，事项仍 `waiting`，提示里没有 attentionId 和选项 | `work_send` 被拒绝并引导到答题工具；答题工具恰好提交 1 次结构化答复，T3 确认后卡片才关闭 |
| REPRO-2 | T3 run 等提问时仍是 `running`（与本次真实行为一致），调用 `send` | 进度「补充已送达 T3 Code 当前运行」，`pendingRequestCount = 1`，问题仍 pending，没有 resolved | 进度说明「T3 正在等提问答复，补充要等提问解除后才会被读取」 |

```bash
mkdir -p /tmp/inv-repro && ln -sfn "$PWD/packages/agent/node_modules" /tmp/inv-repro/node_modules
echo '{"type":"module"}' > /tmp/inv-repro/package.json
cp test/attention/2026-11-27/205800-t3-question-chat-reply/artifacts/incident-repro.test.ts.txt /tmp/inv-repro/repro.test.ts
(cd /tmp/inv-repro && node --test --test-reporter=spec repro.test.ts)   # 退出码 0，2/2 通过 = 缺陷已复现
```

Fixture 有一处与真实 T3 不一致：`test/fixtures/t3-mcp.mjs` 在提问等待时把线程标成 `waiting`，所以 `t3_thread_send` 返回 `queued`。真实 T3 返回 `steered`。REPRO-2 手动把状态改成 `running` 来模拟真实行为。

## 修复方案

按[错误变规则](../../../../.agents/skills/ccs-mode/SKILL.md#错误变规则)从上往下排。

### 1. 改接口，堵住错误路径

- **`work_send` 遇到未决结构化提问时拒绝**（`packages/agent/src/bot/tools.ts`，`workSendResult` 和 `work_send` 定义约 100–160、339 行）。目标事项有 `state: "open"` 且带 `remoteRequest`（question/approval/external）的 attention 时，直接返回错误：「该事项正在等结构化提问 <attentionId>，请用 question_answer 提交，或在原聊天请用户在卡片上选择」。同时删掉描述里的「回答问题」。这样就不会再出现「已送达」却没答题的情况。
- **新增 Bot 工具 `question_answer`**，参数为 `{ attentionId, answers, sourceMessageIds, reply? }`，放在 `ask` 旁边（约 481 行）。服务端强制以下约束：
  - 只接受 `kind: "decision"` 且 `remoteRequest.kind === "question"` 的卡片，或者内部的 decision 卡片。`approval`、`permission`、`external`、`rule` 一律拒绝，提示「权限审批必须由你本人在卡片上操作」。
  - `sourceMessageIds` 必须是同一会话里用户本人的消息，`createdAt` 晚于卡片创建时间，且没有绑定过别的卡片。
  - 用 `validateT3Answers` 校验答案。
  - 校验通过后复用 `answerAttention` 的远端分支（`runtime/app.ts:2227-2246`）：设置 `replyPending`，写入稳定 ID 为 `bot-answer:<attentionId>` 的 `remote-reply` effect。卡片上记录 `answeredVia: { kind: "bot", messageIds }`。
  - 聊天回执只在 `respondRequest` 拿到 T3 的 `sequence` 后发出，内容如「已按你 04:15 的确认在提问卡选择「对，按这个做」」。这一步就是「确认消费」。
- 迁移：`answeredVia` 是可选字段，旧账本不用迁移。重启或断线后，`remote-reply` effect 按原 ID 重试。`respondRequest` 会先 `list`，请求已不在就返回「T3 Code 已处理」，不会重复提交。

### 2. 给 Bot 正确的上下文（`runtime/app.ts:3336-3358`）

批次提示里加一段「待答复提问」，每项带 `attentionId`、`workId`、`kind`、问题（截到 300 字）、选项 label、`createdAt` 和 `replyPending`。Bot 据此判断：

- 用户明确选了某个选项（例如对「对吗？可以开始吗？」答「是的」，而选项里正好有对应的肯定项），且只有一张未决卡，或用户引用了这张卡：调用 `question_answer`。
- 有歧义、有多张卡且用户没引用、或问题需要权限审批：不要代答。在原聊天用一句话指向卡片，桌面和手机都能点选。

### 3. 回执写实（`connectors/t3code.ts`）

- `send()`（298–317 行）：发送时如果 `record.pendingRequests` 不为空，或线程的 `pendingRequestCount > 0`，`steered` 的进度改成「补充已交给 T3 Code；它正在等你回答提问，提问解除前不会读取」，并在 input 上记 `blockedByRequest`。
- `events()` 和 `syncRequests()`（472–545 行）：请求解除后，读出 T3 timeline 里 `user_input_request` 和 AskUserQuestion 的实际答案。`resolvedRequests.value` 写成「在 T3 Code 选择：对，按这个做」，不再是笼统的「T3 Code 已处理」。用户能看到答案是什么、在哪答的。

### 4. 原聊天提供可操作选项（Android）

- `apps/mobile/ui/client.ts:199` 的 `line()` 保留 `kind` 和 `attentionId`。历史和面板响应带上该会话的未决 attention 摘要，可以在 `multihost/manager.ts` 的对端视图（约 2870 行）里按 Bot 过滤。
- 手机把 `decision` 和 T3 question 渲染成选项卡，提交 `attention.reply` 并带 `answers`。`manager.ts:989/1819` 已经能把它路由到归属 PC。`approval` 显示「批准 / 拒绝」，这是本人在原聊天审批。`external` 显示「请在电脑上的 T3 Code 处理」。

### 5. 多个事项、迟到和重复答复

- **多个未决**：`question_answer` 必须带 `attentionId`。同一会话有多张未决卡、来源消息又没引用任何一张时，服务端拒绝，Bot 改为请用户在卡片上选或引用回复。
- **迟到**：卡片已经 `resolved` 或 `replyPending` 时，工具返回当前状态、已选答案和来源（T3 / 卡片 / Bot），不再提交。如果和用户新表达的决定不一致，Bot 告诉用户，再用 `work_send` 发更正。此时已没有未决提问，`work_send` 会放行。
- **重复**：卡片答复和 effect 都有稳定 ID，同一来源消息不能绑两张卡，`respondRequest` 在提交前先 `list`。用户在卡片上答和 Bot 代答撞在一起时，由已有的「答复正在提交」守卫保证只提交一次。

### 6. 文档

只写需要人判断的部分：在 [attention.md](../../../../references/features/attention.md) 注意事项写明「聊天文字不会答 T3 提问，`steered` 不等于被读取」以及 Bot 代答的边界。工具就位后，删掉 Bot 提示里已被工具覆盖的说明。

## 回归办法

| 层 | 位置 | 用例 |
| --- | --- | --- |
| 后端运行时 | `packages/agent/tests/runtime.test.ts`，放在「remote T3 question stays open until its structured reply succeeds」（190 行）旁边 | REPRO-1 反过来断言：`work_send` 被拒；`question_answer` 只调用 1 次 `respondRequest`，确认前不发回执；approval/external/rule 被拒；同一消息绑第二张卡被拒；卡已解除时返回现状；有两张卡且未引用时拒绝 |
| 连接器 | `packages/agent/test/connectors.test.ts`（约 412 行附近） | REPRO-2：提问 pending 时 `steered` 要写「提问解除前不会读取」；外部解除后 `resolvedRequests.value` 带实际答案 |
| Fixture | `packages/agent/test/fixtures/t3-mcp.mjs` | 提问等待时线程保持 `running`、`send` 返回 `steered`，与真实 T3 一致；加一个「在 UI 里回答」的辅助函数，并在 timeline 写入 `user_input_request` 和答案 |
| 桌面 | `apps/desktop/tests/shell.test.tsx`、`choice-card.test.tsx` | 卡片显示「由 Bot 按你的消息代选」的来源 |
| Android | `apps/mobile/tests` | 提问卡渲染、选项提交转发 `attention.reply`、审批按钮、external 提示 |
| 实际运行 | `pnpm --silent verify ui run attention-flow --target native --run "$R"`；`remote-t3` 场景配隔离 T3 fixture；Android 按 [android.md](../../../../references/features/android.md) 用模拟器 | 原生截图核对卡片、代选回执和解除状态 |
| 全量 | `pnpm --silent verify check` | 必须全部通过 |

## 失败、未验证项与复验

- 未核实：手机是否收到并显示了 04:05:52 的提问消息（没有手机日志）；04:50:27 T3 界面是谁点的（trace 没有会话身份）；桌面在 04:05–04:49 是否显示过卡片。
- 本轮只读，没有改产品代码。在仓库里只新增了本报告目录和索引一行。没有运行 `verify check`，因为没有代码改动；修复实施后按上表执行。
- T3 server trace 约 30 秒轮转一次，04:50 前后的原始日志只在 `/tmp/inv-t3logs` 留有副本，报告只引用了脱敏摘要。

## 最终结论

- 代码检查：不适用，本轮是调查，没有改产品代码。
- 原生显示：未验证，留给修复实施后完成。
- 实际交互：根据生产只读数据重建了时间线，并在隔离环境复现了两段缺陷（2/2）。
- 真实业务：确认了根因和解除者类型；修复方案待用户确认后实施。
