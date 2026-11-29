# Claude Desktop 作为 DeepBot 执行器可行性调研报告

- **调研日期**：2026-11-28（工作区本地时间；以下引用的外部官方文件与政策均标明各自原始生效日期或本次拉取核验日期）
- **调研性质**：只读技术与产品可行性调研（未修改任何产品代码、未安装软件、未操作 Mac、未触发真实开发任务、未使用用户凭据）
- **核心问题**：能否把用户本机已登录的 **Claude Desktop** 本身直接作为 **DeepBot** 的执行器，在指定项目下发代码开发任务，并完整跟踪状态、提问、审批、结果与取消？以及任务是否会出现在原 Claude Desktop UI 中？

---

## 1. 结论速览（Executive Summary）

1. **直接控制 Claude Desktop 本体作执行器：不可行（官方明确不支持）。**
   - Anthropic 官方文档 [Desktop application](https://code.claude.com/docs/en/desktop.md#feature-comparison) 与 [Platforms and integrations](https://code.claude.com/docs/en/platforms.md#where-to-run-claude-code) 明确标注：Desktop 仅面向交互式使用（`Desktop is interactive only`），`--print`、`--output-format`、脚本自动化与 Agent SDK 在 Desktop 上均为 **Not available（CLI-only）**。
   - Claude Desktop **没有**公开受支持的外部任务启动 API、实时状态订阅/轮询接口、结构化提问回调、人机审批中继或取消控制接口；它对外可配置的 `claude_desktop_config.json` / `.mcpb` / Connectors 属于**反向（Desktop 调外部工具）**能力，无法让 DeepBot 主动驱动 Desktop 会话。
   - `claude://` 与 `claude-cli://` 深链（Deep Links）只能拉起应用并预填提示词，**绝不自动提交执行**，也无任何状态或结果回传通道。

2. **“原 Claude Desktop UI 能不能看到任务？”——核心边界结论：**
   - **所有可编程执行路径，默认都不会实时出现在原 Claude Desktop 的 Code 侧栏中。** 官方在 [Desktop application](https://code.claude.com/docs/en/desktop.md#work-across-sessions) 与 [Manage sessions](https://code.claude.com/docs/en/sessions.md) 中明确说明：Desktop、终端 CLI、VS Code 扩展与云端 `claude.ai/code` 各自维护独立会话列表；Desktop 内的跨会话可见范围仅限 Desktop 自己运行的本地/SSH/WSL 会话，看不到 CLI 或其他客户端启动的会话。
   - **唯一受支持的官方桥接（仅限事后单向移入，非实时同步）：** 通过官方本机 `claude` CLI（或使用同源持久化格式且开启会话落盘的本地进程）产生的会话，在**使用 Claude 订阅登录（不能用 API Key）且原进程处于空闲/非运行状态**的前提下，可通过 `claude --desktop --resume <session-id>`（CLI v2.1.285+，仅 macOS 与 x64 Windows）或在 Desktop 输入 `/resume` **事后拉入**原 Claude Desktop UI 查看与继续对话。
   - 若通过 **T3 Code `claudeAgent`** 执行，任务会实时出现在 **T3 Code UI** 中，且 DeepBot 已内置一键桌面跳转「打开 T3 会话」（`t3code://threads/<environmentId>/<threadId>`），但不会出现在原 Claude Desktop UI 中。

3. **登录、计费与条款红线（最关键的商业/风控前提）：**
   - Anthropic 在 [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance.md)、[Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview.md) 与 [Consumer Terms of Service（生效日 2025-10-08）](https://www.anthropic.com/legal/consumer-terms) 中划清边界：消费级订阅（Free/Pro/Max/Ultra）OAuth 仅限普通人机交互使用官方原生客户端（`claude.ai`、Claude Desktop、未修改的 `claude` CLI）；**禁止第三方产品或基于 Agent SDK 的应用接入 `claude.ai` 登录或替用户路由消费者订阅额度**。
   - 此外，据公开渠道汇总的 Anthropic `2026-04-04` 计费政策变更（详见第 8 节核验口径）：第三方编排器（third-party harnesses）发起的请求不再计入 Pro/Max/Team 固定套餐额度，需要开启按量付费的 **Extra Usage（Usage Credits）** 或改用 **Claude Console API Key**。同时 CLI 的 `--bare` 模式不读取 OAuth/钥匙串，官方已注明 `--bare` 未来将成为 `-p` 的默认模式。

4. **最接近用户需求的推荐路线：**
   - **首选（零代码改动、完整派活闭环）：** 复用 DeepBot 现有 **T3 Code 执行器**（[t3code.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3code.ts) + [t3-approvals.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-approvals.ts)）连接目标主机上的 T3 Code `claudeAgent`（本机实时探测已证实 `claudeAgent` 已启用）。项目指定、进度跟踪、追问补发、多题提问、独立设备审批、取消与重启恢复全链路现成可用；唯一需要先通过最小 PoC 实测的，是目标账号在该路径下到底走订阅额度、Extra Usage 还是必须配 API Key。
   - **次选（不依赖 T3 Code、长期商业合规直连）：** 在 DeepBot 新增基于 **`@anthropic-ai/claude-agent-sdk`** 实现 `DispatchPort` 的独立执行器，并使用 **Claude Console API Key**（Commercial Terms 完全合规，原生 `canUseTool` 审批 + `AskUserQuestion` + `interrupt()` + `resume`）。
   - **明确不建议：** 使用 Mac GUI 自动化（AppleScript / `System Events` / `AXUIElement`）操控 Claude Desktop——同时触犯 Consumer Terms 自动化访问限制、无法在锁屏或无焦点状态下可靠工作，且无法建立安全可靠的人机审批与取消边界。

---

## 2. 调查假设与优先核验记录

遵循 DeepBot `.agents/skills/playbooks/investigate.md` 只读调查剧本，本次预先提出 4 个核心假设，并优先核验直接决定「方案是否成立」的**假设 1** 与**假设 3**：

| 编号 | 假设内容 | 优先序 | 核验依据 | 核验结论 |
| --- | --- | --- | --- | --- |
| H1 | Claude Desktop 本身是否提供外部可控 API（本地 HTTP/WS/IPC、CLI 驱动参数、AppleScript 词典或可执行深链）？ | **最高** | 直接抓取 [desktop.md](https://code.claude.com/docs/en/desktop.md)、[platforms.md](https://code.claude.com/docs/en/platforms.md)、[deep-links.md](https://code.claude.com/docs/en/deep-links.md)、[remote-control.md](https://code.claude.com/docs/en/remote-control.md)、[channels.md](https://code.claude.com/docs/en/channels.md) | **证伪。** Desktop 被明确定义为仅交互式客户端，脚本与 SDK 仅限 CLI；反向 MCP 与深链均无法自动下发并控制任务。 |
| H2 | 经由 CLI、Agent SDK 或 T3 Code 启动的本地任务，能否实时同步到原 Claude Desktop 侧栏？ | 高 | 核对 [desktop.md](https://code.claude.com/docs/en/desktop.md#work-across-sessions) 与 [sessions.md](https://code.claude.com/docs/en/sessions.md) | **证伪（仅支持事后拉入）。** 各端会话列表相互隔离；仅订阅登录下已落盘且非运行中的本地 CLI 会话可通过 `claude --desktop --resume <id>` 或 `/resume` 移入 Desktop。 |
| H3 | 能否用现有 Claude Desktop 订阅登录（Pro/Max 等）无额外费用地驱动第三方执行器（DeepBot / Agent SDK / T3 / CLI）？ | **最高** | 直接抓取 [legal-and-compliance.md](https://code.claude.com/docs/en/legal-and-compliance.md)、[agent-sdk/overview.md](https://code.claude.com/docs/en/agent-sdk/overview.md)、[authentication.md](https://code.claude.com/docs/en/authentication.md)、[costs.md](https://code.claude.com/docs/en/costs.md)、[consumer-terms](https://www.anthropic.com/legal/consumer-terms)，辅以 2026-04-04 公开政策搜索 | **受严格限制。** 禁止第三方产品代登录或路由消费者 OAuth；第三方 harness 需走 Extra Usage 或 Console API Key；CLI `--bare` 未来将成为 `-p` 默认并屏蔽 OAuth。账号实际在 T3 `claudeAgent` 下的扣费归属需在 PoC 实测确认。 |
| H4 | DeepBot 现有架构是否已覆盖派活、项目绑定、提问、审批、取消与断线重连？ | 中 | 实读仓库 `port.ts`、`t3code.ts`、`t3-approvals.ts`、`t3-questions.ts`、`acp.ts`、`app.ts` 及本机 T3 `orchestrator_capabilities` | **证实。** `T3CodeConnector` 已完整实现该生命周期并内置 `claudeAgent` 示例；`ACPConnector` 可跑 stdio JSON-RPC，但硬禁止通用命令执行。 |

**为什么优先验证 H1 与 H3**：如果 Desktop 根本不开放外部控制接口（H1），则任何在 DeepBot 侧围绕「直连 Desktop」做协议封装的研发都会直接作废；而若现有订阅不可合规复用或会触发 Extra Usage / 封号风控（H3），则选型重心必须立刻转向 API Key + Agent SDK 或验证 T3 `claudeAgent` 的真实计费口径。

---

## 3. Claude Desktop 内部三种模式与外部公开能力盘点

### 3.1 Claude Desktop 内的三种工作面对比

| 维度 | 普通聊天（Chat） | Claude Code（Desktop `Code` 标签页） | Cowork（含 Dispatch） |
| --- | --- | --- | --- |
| **定位与引擎** | 通用网页/桌面对话壳 | 与 `claude` CLI 同源的本地/云/SSH 编码 Agent 引擎 | 面向非开发/知识工作的多步自主任务环境 |
| **代码库与工具能力** | 仅聊天与外部连接器，无本地代码库编排循环 | 读写改代码、运行终端、Git Worktree 隔离、Diff 审查、内嵌 Browser/iOS Simulator 预览 | 操作授权的本地文件夹、浏览器（Chrome 侧栏）与云端连接器；支持子代理并行 |
| **配置与数据来源** | 账号云端会话 + `claude_desktop_config.json` / `.mcpb` / Connectors | 共享 `~/.claude.json`、`~/.claude/settings.json`、`CLAUDE.md`、hooks、skills，并额外读取 `claude_desktop_config.json` | 技能/插件/连接器通过 **claude.ai 账号同步**（`Customize` / `Plugins`），**不读 CLI 的 `~/.claude`** |
| **权限与审批模式** | Connector 工具调用确认 | `Manual`（`default`）、`Accept edits`、`Plan`、`Auto`、`Bypass permissions`（**无 `dontAsk`**） | 按文件夹授权、连接器与 Computer Use 确认 |
| **自动化/外部接口** | 无外部任务 API；支持 `claude://claude.ai/new` 预填打开 | 官方明示 **无 `--print` / `--output-format` / Agent SDK**；仅支持图形界面触发的本地定时任务 | 含 **Dispatch**（手机向桌面派活并可派生 Code 会话），但官方明确标注 **“Dispatch isn't available to new users”**，仅限 Pro/Max/Ultra，无公开第三方编排 API |
| **跨会话可见性** | 归属于普通聊天列表 | 仅看到 Desktop 自己运行的 Local / SSH / WSL 会话；**看不到终端 CLI、VS Code 或 Cloud 会话** | 在 Cowork 内运行，派生的 Code 会话会出现在 Desktop Code 侧栏 |

### 3.2 对周边公开接入能力的逐项核实（为何均不能充当 DeepBot 执行器）

1. **反向 MCP 接入（`claude_desktop_config.json` / `.mcpb` / Remote Connectors）**
   - 方向是 **Claude Desktop 作为 MCP Client → 调用外部 MCP Server**。即使把 DeepBot 伪装成 MCP Server 挂进 Desktop，也只能等待用户在 Desktop 里主动发起对话后由 Claude 决定是否调用 DeepBot 工具，**不能**由 DeepBot 主动推起一个指定项目目录的代码开发任务、接收权限拦截或强制取消。
   - **反向补充（CLI 的 `claude mcp serve`）：** 官方 [MCP 文档](https://code.claude.com/docs/en/mcp.md#use-claude-code-as-an-mcp-server) 明确指出，`claude mcp serve` 只是把 `claude` 的 Read/Edit/Bash 等原始工具通过 stdio 暴露给外部 MCP Client；它**不启动 Claude 的智能体规划循环，也不带权限提示 UI**（文档原话提醒客户端需自行实现单次工具确认）。

2. **深链（Deep Links：`claude://` 与 `claude-cli://`）**
   - **`claude-cli://open`（官方已发布完整文档 [deep-links.md](https://code.claude.com/docs/en/deep-links.md)）：** 在终端窗口中打开交互式 `claude` CLI，支持 `cwd`、`repo` 与最长 5,000 字符的 `q`。官方强调：**深链绝不会自动执行**，输入框下方会显示 `Prompt from an external link`，必须由用户阅读后手动按回车发送。
   - **`claude://`（Help Center 与桌面文档佐证）：** 支持 `claude://claude.ai/new?q=...`、`claude://claude.ai/chat/{id}`、`claude://claude.ai/project/{id}`、`claude://code/new?q=...&folder=...` 与 `claude://cowork/new`。同样仅负责唤起 Desktop 并预填提示词/切换目录，**不能自动提交执行，且没有任何回执、进度或取消通道**。

3. **会话共享、Remote Control 与跨端移交**
   - **Remote Control（[remote-control.md](https://code.claude.com/docs/en/remote-control.md)）：** 将本地运行的 `claude` 会话（CLI 或 Desktop）桥接到官方第一方网页 `claude.ai/code` 与 Claude 手机 App。不支持 API Key，仅面向第一方客户端，**不向第三方应用开放协议或 API**。
   - **Share Sessions（[share-sessions.md](https://code.claude.com/docs/en/share-sessions.md)）：** 只读快照分享链接，不能派活或交互控制。
   - **CLI → Desktop 移交（`/desktop` 与 `claude --desktop --resume <session-id>`）：** 官方 [desktop.md](https://code.claude.com/docs/en/desktop.md#coming-from-the-cli) 明确限制：
     - 仅在 **macOS 和 x64 Windows** 且使用 **Claude 订阅登录**时可用（**API Key、Bedrock、Vertex、Foundry 均不可用**）；
     - 只能移入已停止/非运行中的本地 CLI 会话（*“doesn't move a session that is open in another terminal or still running in the background”*）；
     - 属于**一次性事后交接**，无法实现任务运行期间 DeepBot 与 Desktop UI 的双向实时同步。

4. **其他容易混淆的扩展入口**
   - **Cloud Scheduled Tasks / 原 Routines（[routines.md](https://code.claude.com/docs/en/routines.md)）：** 虽提供 HTTP POST API 触发（Research Preview），但跑在 Anthropic 云端或企业自托管云环境，无法直接操作用户本机工作目录，也没有逐次人机工具审批回调。
   - **Channels（[channels.md](https://code.claude.com/docs/en/channels.md)、[channels-reference.md](https://code.claude.com/docs/en/channels-reference.md)）：** Research Preview 特性，是给**已启动的 CLI 会话**推入外部事件并支持实验性权限中继（`capabilities.experimental['claude/channel/permission']`），并非 Desktop 的外部调度/建会话 API。
   - **Mods（[plugins/mods/overview.md](https://code.claude.com/docs/en/plugins/mods/overview.md)）：** 运行在 CLI / Desktop Code / VS Code 会话进程内的 JS/TS 钩子，用于定制界面或拦截单会话内事件，无法从外部冷启动 Desktop 任务。
   - **Agent View（[agent-view.md](https://code.claude.com/docs/en/agent-view.md)）：** `claude agents` 与 `--bg` 面向终端 TUI 后台会话管理（Research Preview），同样不接入 Desktop UI 侧栏。

---

## 4. DeepBot 现有执行器结构与可复用基线（本仓一手证据）

要判断哪条替代路径最贴合 DeepBot，必须先对照 DeepBot 自身的执行器契约。DeepBot 通过统一的 `DispatchPort` 接口管理外部执行器（[port.ts:7-21](file:///home/swj/project/deepbot/packages/agent/src/connectors/port.ts#L7-L21)）：

- **必须能力：** `start({ assignmentId, brief }) -> SessionRef`、`send(session, { inputId, text })`、`cancel(session, reason)`、`reattach(session) -> "alive" | "lost"`、`events(session, cursor?) -> AsyncIterable<Report>`。
- **可选交互能力：** `isSettled?(session)`、`respondPermission?(session, reportId, approved)`、`respondRequest?(session, reportId, { inputId, value, answers? })`。
- **派工指令载荷：** `briefText()`（[port.ts:42-54](file:///home/swj/project/deepbot/packages/agent/src/connectors/port.ts#L42-L54)）把 `goal`、`criteria`、`scope`、`cwd`、`instructions`、`context`、`permissions`、`connectedFolders` 打包为结构化派工单。

### 4.1 现成链路 A：T3 Code 连接器（已内置 Claude Agent 能力）

DeepBot 现已实现相当成熟的 `T3CodeConnector`（[t3code.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3code.ts)）及配套模块：

1. **项目发现与绑定：** `resolveProject(cwd, projectId)`（[t3code.ts:796-809](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3code.ts#L796-L809)）支持按本地工作目录最深前缀匹配 T3 项目，或通过 `work_projects` / `t3ProjectId` 指定远端 T3 项目；`createWork`（[app.ts:2885-2909](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L2885-L2909)）把 `t3ProjectId`、`t3RequireApproval`、`t3ModelSelection` 持久化进事项与 `Brief`。
2. **明确支持 Claude 提供方：**
   - 模型优先级（[t3code.ts:110-137](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3code.ts#L110-L137)、[connectors.md:53](file:///home/swj/project/deepbot/references/features/connectors.md#L53)）：`work_start.t3ModelSelection` > `DEEPBOT_T3_PROVIDER` + `DEEPBOT_T3_MODEL`（或 `connectors.json` 的 `t3.provider` / `t3.model`）> 目标 T3 项目 `defaultModelSelection` > 省略由 T3 环境决定。
   - `work_start` 的 `t3ModelSelection` 参数 schema（[tools.ts:299-318](file:///home/swj/project/deepbot/packages/agent/src/bot/tools.ts#L299-L318)）本身即以 `instanceId: "claudeAgent"`, `model: "claude-opus-5-5"` 作为示例。
   - **本机实时探测事实（2026-11-28 调用 `orchestrator_capabilities`）：** 当前 T3 环境已启用 `providerInstanceId: "claudeAgent"`（`driverKind: "claudeAgent"`, `displayName: "Claude"`, `canRunChildTask: true`），暴露 `claude-opus-5-5`、`claude-sonnet-5-5`、`claude-fable-5-2`、`claude-haiku-5-5` 及 `effort` / `ultracode` / `fastMode` 参数。
3. **完整的状态、提问、审批与取消：**
   - **状态与补发：** `start`（L370-416）用稳定 `clientRequestId` 去重；`send`（L417-444）支持 `mode: "auto"` 转向或排队并追踪送达确认；`events`（L533-598）拉取消息、run 状态与待处理请求。
   - **结构化多题提问：** `syncRequests` + `t3_pending_request` + [t3-questions.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-questions.ts) 转为 DeepBot 聊天多题卡片，并支持外部在 T3 界面作答后的反向对齐（[attention.md:67](file:///home/swj/project/deepbot/references/features/attention.md#L67)）。
   - **独立设备审批与安全代批：** [t3-approvals.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-approvals.ts) 通过独立的 WebSocket/RPC 设备会话（`orchestration:read` + `orchestration:operate`）读取真实 `turnItems` 工具载荷，在非 `t3RequireApproval` 时仅对白名单只读命令与工作区内普通文件更新做 `canAutoApprove`（L153-171），其余全部生成 DeepBot 审批卡片供用户批准/拒绝。
   - **取消与重连：** `cancel` 调用 `t3_thread_interrupt(..., { stop: true })`（L449）；`reattach` 检查远端线程存活性（L511-520）。
   - **本机与远端双支持 + 界面直达：** 支持本机回环和远端 HTTPS / 可信私网 HTTP（[t3-remote.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-remote.ts)、[connectors.md:52](file:///home/swj/project/deepbot/references/features/connectors.md#L52)），并在事项详情提供「打开 T3 会话」按钮（`t3code://threads/<environmentId>/<threadId>`，[work.md:74](file:///home/swj/project/deepbot/references/features/work.md#L74)）。

### 4.2 现成链路 B：ACP 连接器（若配 Claude ACP 适配器）

DeepBot 已有通用 `ACPConnector`（[acp.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/acp.ts)，JSON-RPC 2.0 over stdio），并在 `connectors.json` 的 `acp` 数组中支持配置任意符合 ACP v1 的子进程（[config.ts:148-166](file:///home/swj/project/deepbot/packages/agent/src/connectors/config.ts#L148-L166)）。社区/ACP 官方注册表也已将原 `@zed-industries/claude-code-acp` 迁移为 `@agentclientprotocol/claude-agent-acp`（底层封装 Claude Agent SDK）。但直接把 Claude 挂到当前 `ACPConnector` 上有**两项关键代码限制**：

1. **通用命令硬拦截：** `deniedByPolicy()`（[acp.ts:334-355](file:///home/swj/project/deepbot/packages/agent/src/connectors/acp.ts#L334-L355)）明确拒绝所有 `action.kind === "command"`（提示「通用命令无法验证权限，请使用文件/浏览器专用工具或交给 Bot 自己的后台」），只放行 `read/edit/move/delete/search/fetch` 专用工具；而代码开发往往需要跑测试、git、构建命令，这会导致体验严重受限。
2. **交互能力弱于 T3：** `capabilities()`（[acp.ts:52-54](file:///home/swj/project/deepbot/packages/agent/src/connectors/acp.ts#L52-L54)）`steer` 为 `false`，且没有对接 T3 风格的多题结构化 `AskUserQuestion` 表单。

---

## 5. 五条技术路径（含 ACP 对照）全维度对比

### 5.1 总览对比矩阵

| 对比维度 | 路径 1：直接控制 Claude Desktop 本体 | 路径 2：Claude Code CLI（非交互 `-p` + `stream-json`） | 路径 3：Claude Agent SDK（TS/Python 库） | 路径 4：现有 T3 Code `claudeAgent` + DeepBot（另附 ACP 对照） | 路径 5：Mac GUI 自动化（AppleScript / `AXUIElement`，仅评估） |
| --- | --- | --- | --- | --- | --- |
| **是否有公开外部执行器 API** | **无**（官方明示 Desktop 仅交互使用；反向 MCP/深链均不能发起或控制任务） | **有**（`-p`、`--input-format/output-format stream-json`、`--permission-prompt-tool`、`--resume`） | **有**（`@anthropic-ai/claude-agent-sdk`：`query()`、`canUseTool`、`interrupt()`、`resume`） | **有且已接入 DeepBot**（T3 MCP + 审批 WS RPC；ACP 已有 stdio 适配但拦截命令） | **无受支持接口**（依赖逆向/辅助功能树模拟键鼠） |
| **能否复用现有 Claude 登录** | 若用深链/MCP 仅在本机界面内复用，无法编排 | **技术上可**（`claude auth login` 或 `CLAUDE_CODE_OAUTH_TOKEN`），但 `--bare` 模式**不读 OAuth** 且未来将成 `-p` 默认 | **不合规/受限**：SDK 底层调 CLI 二进制，官方文档禁止第三方产品接入 `claude.ai` 登录 | **T3 实操依赖宿主机 `claude auth login`（或 API Key）**；ACP 同基于 Agent SDK | 复用已登录桌面客户端 |
| **订阅覆盖与速率限制** | N/A（无法编排） | 官方交互使用计入订阅；作为第三方 harness 调用自 `2026-04-04` 起被排除出固定套餐额度，需 **Extra Usage**；并发会话共享配额 | **不允许用免费/Pro/Max 订阅额度路由**；必须 API Key / 云厂商凭据，或受限于第三方 harness Extra Usage 政策 | **存在重大核验项**：T3 调 `claudeAgent` 属第三方 harness，当前可能消耗 **Extra Usage** 或被服务端拦截要求 API Key（需 PoC 实测） | 表面走第一方 Desktop 流量，但属非人机自动化访问 |
| **API 费用** | N/A | 若设 `ANTHROPIC_API_KEY`（`-p` 模式下优先级高于订阅）或走 Extra Usage，按 token 计费 | **直接按 API token 计费**（Console 商业计费；官方企业均值参考 ~$13/人/活跃天、$150–250/人/月） | 用订阅/Extra Usage 则按对应额度扣减；若配置 API Key 则按 token 计费 | 表面无 API 账单，但隐含封号/限流风险 |
| **服务条款（ToS）边界** | 反向 MCP 与手动点击深链完全合规 | 个人本机未改二进制的合规边界灰区；作为 DeepBot 自动化编排器受第三方 harness 条款与政策收紧影响 | 使用 **API Key** 完全符合 Commercial Terms；使用消费者 OAuth 违背 Consumer Terms 与 SDK 文档要求 | 使用 **API Key** 合规；用消费者订阅给外部系统派活存在 Consumer Terms / 第三方 harness 边界风险 | **明确违反** Consumer Terms 禁止未授权 bot/script 自动化访问条款 |
| **项目指定 / 生命周期** | 仅 `claude://code/new?folder=...` 预填；无跟踪、无审批、无取消、无结果回传 | **完整**（`cwd`、`stream-json` 双向消息、`--permission-prompt-tool`、`--resume`、`SIGINT`/`SIGTERM`） | **最完整**（`cwd`、`canUseTool`、`AskUserQuestion`、`PreToolUse` `defer`、`interrupt()`、`resume`） | **T3 在 DeepBot 中已全通**（项目、进度、追问、多题提问、设备审批、`canAutoApprove`、取消、重连） | 极度脆弱（无结构化状态、易误点、锁屏/无焦点即中断） |
| **人机审批可靠性** | 不可回传 DeepBot | 中高（通过 `--permission-prompt-tool` 中继；注意 v2.1.199+ 对 `requiresUserInteraction` 工具在 prompt tool 下可能强制拒批） | **极高**（`canUseTool` 可精确区分普通工具审批与 `AskUserQuestion`，也可结合 `PreToolUse` `defer` 挂起） | **极高（T3）**（独立设备认证审批 RPC + DeepBot 卡片 + 工作区只读/安全改写代批） | **极低**（无法可靠解析 diff 与工具载荷并做路径权限闸校验） |
| **原 Claude Desktop UI 是否可见** | 打开后仅停留在预填待用户回车 | **运行中不可见**；仅订阅登录下空闲后可用 `claude --desktop --resume <id>` 或 Desktop `/resume` **事后拉入** | **运行中不可见**；仅当启用持久化且用订阅（非 API Key）时可事后通过 CLI session ID 拉入（API Key 不支持 `/desktop`） | **不可见于 Claude Desktop**；但实时可见于 **T3 Code UI**，DeepBot 详情页支持一键「打开 T3 会话」 | 可见，但会抢占用户前台窗口与键鼠焦点 |

---

### 5.2 分路径深度解析与关键技术陷阱

#### 路径 1：直接控制 Claude Desktop 本体（公开接口 / 反向 MCP + 深链）
- **事实核验：** Desktop 的 `Code` 标签页虽共享 `~/.claude` 配置文件与底层 Agent 引擎，但在进程边界与控制面上被严格封闭为**纯交互 GUI**。
- **可行性：** 作为「DeepBot 派活执行器」**0% 可行**；唯一合法且有用的用法是**人工移交（Handoff）**：DeepBot 拼装 `claude://code/new?q=...&folder=...` 让用户自行在桌面点开并按回车接管。

#### 路径 2：Claude Code CLI 非交互与双向流模式（`claude -p`）
- **核心机制（已核对 [headless.md](https://code.claude.com/docs/en/headless.md) 与 [cli-reference.md](https://code.claude.com/docs/en/cli-reference.md)）：**
  - 通过 `claude -p --input-format stream-json --output-format stream-json --verbose` 建立 NDJSON 双向管道。
  - 利用 `--permission-prompt-tool mcp__...` 将审批路由至外部 MCP 工具（注：若无需人在回路可配合 `--permission-prompts none` 或 `--permission-mode`；若需人类回答 `AskUserQuestion` 或高危审批，需要通过自定义 MCP / SDK 控制通道处理）。
  - 取消时官方特别警告：直接发 `SIGTERM` 会以 143 退出并让当前轮处于未完成状态；应先发 `SIGINT` 优雅中断当前 turn 再结束进程。
- **三大关键陷阱：**
  1. **`--bare` 趋势陷阱：** 官方在 [headless.md](https://code.claude.com/docs/en/headless.md#start-faster-with-bare-mode) 明确声明：`--bare` 不读取 OAuth 凭据或系统钥匙串（仅认 `ANTHROPIC_API_KEY` / `apiKeyHelper` / 3P 云凭据），且 **“will become the default for `-p` in a future release”**。未来依赖 `-p` 默认走本机 OAuth 的脚本会直接失效。
  2. **`ANTHROPIC_API_KEY` 静默覆盖陷阱：** 根据 [authentication.md](https://code.claude.com/docs/en/authentication.md#authentication-precedence)，在 `-p` 非交互模式下，只要环境变量里存在 `ANTHROPIC_API_KEY`，CLI **无视确认直接改走 API Key 计费**，即使本机已经 `/login` 订阅也会绕过订阅。
  3. **Desktop UI 不可见陷阱：** 运行期间 Desktop 侧栏完全看不到该任务；且 `claude --desktop --resume <id>` 禁止拉入仍在运行中的后台会话，也禁止在使用 API Key 时执行。

#### 路径 3：Claude Agent SDK（`@anthropic-ai/claude-agent-sdk`）
- **本质与能力（已核对 [agent-sdk/overview.md](https://code.claude.com/docs/en/agent-sdk/overview.md)、[user-input.md](https://code.claude.com/docs/en/agent-sdk/user-input.md)、[typescript.md](https://code.claude.com/docs/en/agent-sdk/typescript.md)）：**
  - SDK 底层仍是拉起打包的 Claude Code 原生可执行文件并通过 `stream-json` 控制协议通信，但提供了类型化的 `Query` 对象、`startup()`/`prewarm()` 预热、`interrupt()` 中断、`resume` 会话恢复与 `rewindFiles()`。
  - **`canUseTool` 回调：** 完美对齐 DeepBot 的 `permission` 与 `question` 两种卡点——普通工具调用落入此回调可转成 DeepBot 审批卡，`AskUserQuestion` 也**绕过 allow 规则直接进入 `canUseTool`**，可直接映射成 DeepBot 的多题 `RemoteQuestion` 卡片；配合 `PreToolUse` hook 的 `defer` 决策甚至允许进程休眠并在用户几天后回答时从会话恢复。
- **认证与条款硬约束：** 官方在 SDK 概览文档以警告框明示：除非预先获批，第三方开发者不得在基于 Claude Agent SDK 构建的产品中提供 `claude.ai` 登录或路由消费者额度，应使用 **Claude Console API Key** 或 Bedrock / Vertex / Foundry。

#### 路径 4：现有 T3 Code `claudeAgent` + DeepBot 执行器结构（及 ACP 对照）
- **为什么最贴合当下：** DeepBot 仓库已经完成了 **95% 以上的重工程**（`T3CodeConnector` + `T3ApprovalClient` + `t3-questions.ts` + `WorkDetail` 界面跳转 + 断线重试与幂等去重）。本机 T3 服务 `orchestrator_capabilities` 返回已明确显示 `claudeAgent` 处于启用可用状态。
- **为什么仍要单独核实账单与拓扑：**
  1. T3 的 `claudeAgent` 底层通过 `@anthropic-ai/claude-agent-sdk` 驱动本机 `claude` 登录态（或 API Key）。在 `2026-04-04` 政策调整后，通过 T3 调用 `claudeAgent` 到底是从你的 Pro/Max 套餐扣、从 Extra Usage 余额扣，还是被拒绝并提示使用 API Key，取决于 Anthropic 当前实时策略与你的账号设置。
  2. 如果 DeepBot 跑在 Linux、而你的 Claude 桌面与代码仓库跑在另一台 Mac 上，你需要把 Mac 上的 T3 Code 通过 HTTPS（或可信私网）作为 DeepBot 的**远端 T3 执行器**接入（DeepBot 已内置该支持，见 [connectors.md:52](file:///home/swj/project/deepbot/references/features/connectors.md#L52)）。
  3. 界面可见性方面：任务实时出现在 **T3 Code UI** 中，不会出现在 **Claude Desktop UI** 中。

#### 路径 5：Mac GUI 自动化（AppleScript / `System Events` / `AXUIElement`，仅作可行性评估）
- **技术现状：** Claude Desktop 是 Electron 应用，macOS 端没有面向编排的丰富 AppleScript `.sdef` 词典；若强行自动化只能靠 `System Events` 快捷键或 macOS `AXUIElement` 辅助功能树遍历 DOM/控件。
- **四重致命缺陷：**
  1. **条款违约：** 直接触犯 Anthropic [Consumer Terms of Service](https://www.anthropic.com/legal/consumer-terms) 第 3/使用限制条款：*“Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it, to access the Services through automated or non-human means, whether through a bot, script, or otherwise.”*
  2. **UI 极其脆弱：** Electron 版本升级或桌面布局调整（文档已见 `earlier layout` 与 `current layout` 差异）随时会导致控件定位失效。
  3. **人机审批与权限闸失灵：** 无法结构化解析即将执行的命令和修改文件路径，DeepBot 无法落实 `connectedFolders` 越界校验，也无法安全地向用户渲染审批摘要。
  4. **桌面干扰与不可挂起：** 必须亮屏解锁并频繁抢占焦点与剪贴板，无法稳定支持多并发或后台静默运行。

---

## 6. 推荐路线与分场景决策建议

按你的真实诉求拆分为四个清晰选项，避免在错误路线上投入开发成本：

1. **首选路线（最快落地、零代码改动）：DeepBot → 现有 T3 Code 执行器 → `claudeAgent`**
   - **适用条件：** 你希望 DeepBot 能真正按项目目录派活给 Claude 写代码、实时看进度/追问/多题提问/审批/取消，**且可以接受在 T3 Code 界面（而不是原 Claude Desktop 界面）查看执行过程**。
   - **限制：** 任务不会出现在 Claude Desktop 侧栏；需在 PoC-1 先验证账号在 T3 `claudeAgent` 下是否消耗 Extra Usage 或需要 API Key；若跨 Linux/Mac 部署需配置远端 T3（HTTPS 或私网）。

2. **次选路线（长期产品化、不依赖 T3 Code、100% 合规）：在 DeepBot 新增 `ClaudeAgentSdkConnector` + Console API Key**
   - **适用条件：** 希望 DeepBot 脱离 T3 Code 独立调用 Claude 编码引擎，且要求严格符合 Anthropic Commercial Terms、可发布给他人或稳定长期自动运行。
   - **映射方式：** 实现 `DispatchPort`：`start()` 调 `query()` 记录 `session_id`；`canUseTool` 分别产出于 DeepBot `permission` 与 `question` 卡片；`cancel()` 调 `query.interrupt()`；`reattach()` 走 `resume: sessionId`。
   - **限制：** 按 API token 计费；不显示在原 Claude Desktop UI（且 API Key 凭据无法用 `claude --desktop --resume` 移入 Desktop）。

3. **折中/个人实验路线（最低成本尝试订阅复用，风险自担）：个人本机未修改 `claude` CLI（非 `--bare`）或自建 `ACPConnector` 接入 `@agentclientprotocol/claude-agent-acp`**
   - **前提与警告：** 必须清楚 `2026-04-04` 第三方 harness 计费政策与未来 `-p` 默认启用 `--bare` 的演进方向，存在套餐额度不可用、自动扣 Extra Usage 或触发账号限制的不确定性；若走 `ACPConnector`，还需在 DeepBot 侧放宽或显式授权 `acp.ts` 对通用 `command` 的拦截并补齐多题提问支持。

4. **如果硬性要求「必须原生出现在原 Claude Desktop UI 中」：**
   - **结论：** 当前无合规且可靠的外部执行器方案。**建议放弃让 DeepBot 自动托管 Desktop**，退一步仅在需要人工去 Desktop 接手时，让 Bot 生成一条 `claude://code/new?q=...&folder=...` 链接供你点击打开并手动按回车启动（或对已结束的本地订阅 CLI 会话用 `claude --desktop --resume <id>` 事后导入查看）。

---

## 7. 下一步最小概念验证（PoC）设想

> 说明：以下 PoC 仅作规划建议，本次调研**未执行**任何代码修改、未连真实 Mac、未消费用户凭据。

### PoC-1（优先执行，零代码改动验证 T3 `claudeAgent` 闭环与真实扣费口径）

1. **前置核对：**
   - 在目标机（当前 Linux 或待连 Mac）确认 T3 Code 运行正常且已开启 `claudeAgent`；检查环境变量中**未误设** `ANTHROPIC_API_KEY`（以免绕过订阅），确认 `claude auth status` / `/status` 登录状态及 `claude.ai/settings/usage` 中 Extra Usage 开关与余额。
   - 建一个隔离的临时测试 Git 仓库，在 T3 Code 中登记为项目（项目默认模型选 `claudeAgent`）。
2. **验证步骤与可观测验收标准：**
   - **账单基线：** 记录测试前账号订阅 `/usage` 进度条与 Extra Usage 余额；通过 DeepBot `work_start`（或显式 `t3ModelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" }`）派发 1 个只读检查事项（如读取 `README.md` 并提出 1 个确认问题），执行完成后立刻复查 `/usage` 与 Extra Usage 变动，确认究竟走套餐、走 Extra Usage 还是报权限/计费错误。
   - **生命周期核对：**
     - 触发 `AskUserQuestion`：确认 DeepBot 对话里出现多题/单题提问卡片，答复后 `claudeAgent` 继续完成；
     - 开启 `t3RequireApproval: true` 派发 1 个文件修改事项：确认 DeepBot 弹出审批卡片（不自动代批），分别测「拒绝」与「批准」均按预期生效；
     - 派发 1 个长耗时任务后调用停止：确认 `work.cancel` 真实中断远端 `claudeAgent` 运行；
     - 点击 DeepBot 事项详情「打开 T3 会话」：确认跳转 T3 线程成功，并确认该会话**不会**出现在原 Claude Desktop 侧栏中。

### PoC-2（仅在决定不依赖 T3 Code、评估自研直连执行器时执行）

1. 在独立临时脚本（不改产品代码）验证 `@anthropic-ai/claude-agent-sdk`（使用专用低限额 API Key）映射 `DispatchPort`：验证 `canUseTool` 挂起等待外部批准、`AskUserQuestion` 结构体解析、`interrupt()` 及时终止子进程、以及杀进程后用 `resume: session_id` 接续上下文。
2. 若希望保留「事后在原 Mac Claude Desktop UI 查看」的能力，在 Mac 本机单独用**个人订阅登录（不设 API Key）**运行一次 `claude -p --output-format stream-json "列出当前目录文件"`，拿到输出中的 `session_id` 并确认进程退出后，执行 `claude --desktop --resume <session_id>`，实测确认该非交互会话能否无误地在 Claude Desktop Code 标签页打开（**重要未知项核验**）。

---

## 8. 证据来源、核验日期与未知项（Unknowns）

### 8.1 直接抓取核验的官方一手来源（核验日期：2026-11-28）

- Anthropic Claude Code 官方文档索引：`https://code.claude.com/docs/llms.txt`
- Claude Code on Desktop：`https://code.claude.com/docs/en/desktop.md`（覆盖 Code 标签页、权限模式、跨会话可见性、Dispatch 限制、`claude --desktop`、CLI 对照表 `Not available` 等）
- Desktop Quickstart & Scheduled Tasks：`https://code.claude.com/docs/en/desktop-quickstart.md`、`https://code.claude.com/docs/en/desktop-scheduled-tasks.md`
- 平台总览：`https://code.claude.com/docs/en/platforms.md`
- 会话管理与存储：`https://code.claude.com/docs/en/sessions.md`
- 非交互/无头与流式模式：`https://code.claude.com/docs/en/headless.md`、`https://code.claude.com/docs/en/cli-reference.md`
- 认证体系与凭据优先级：`https://code.claude.com/docs/en/authentication.md`
- 法律合规与 OAuth 限制：`https://code.claude.com/docs/en/legal-and-compliance.md`
- Agent SDK 官方文档：`https://code.claude.com/docs/en/agent-sdk/overview.md`、`https://code.claude.com/docs/en/agent-sdk/quickstart.md`、`https://code.claude.com/docs/en/agent-sdk/permissions.md`、`https://code.claude.com/docs/en/agent-sdk/user-input.md`、`https://code.claude.com/docs/en/agent-sdk/sessions.md`、`https://code.claude.com/docs/en/agent-sdk/typescript.md`
- 成本与 Usage Credits：`https://code.claude.com/docs/en/costs.md`
- 周边扩展与深链能力：`https://code.claude.com/docs/en/remote-control.md`、`https://code.claude.com/docs/en/deep-links.md`、`https://code.claude.com/docs/en/share-sessions.md`、`https://code.claude.com/docs/en/channels.md`、`https://code.claude.com/docs/en/channels-reference.md`、`https://code.claude.com/docs/en/routines.md`、`https://code.claude.com/docs/en/agent-view.md`、`https://code.claude.com/docs/en/cross-session-messaging.md`、`https://code.claude.com/docs/en/mcp.md`、`https://code.claude.com/docs/en/plugins/mods/overview.md`
- 个人消费者服务条款（页面标注生效日期 `Oct 8, 2025`）：`https://www.anthropic.com/legal/consumer-terms`

### 8.2 公开网络检索佐证项（基于检索摘要，未直接绕过前端渲染抓取完整正文）

- Anthropic `2026-04-04` 起将第三方 harnesses 从 Pro/Max/Team 固定套餐额度中排除、需启用 Extra Usage（按量余额）或改用 API Key 的政策变更（多方技术媒体与社区讨论一致印证；`support.claude.com` 单篇 Help Center 原始网页使用 Next.js 前端渲染且本次 `curl` 未解析其动态脚本载荷，故作为检索佐证标出）。
- Claude Desktop `claude://` 深链（如 `claude://claude.ai/new?q=...`、`claude://code/new?q=...&folder=...`、`claude://cowork/new`）及 Electron `AXUIElement` 辅助功能自动化特征。
- `@agentclientprotocol/claude-agent-acp`（原 `@zed-industries/claude-code-acp`）包迁移情况与 `pingdotgg/t3code` 依赖 `@anthropic-ai/claude-agent-sdk` 及本机 `claude auth login` 的社区/仓库讨论。

### 8.3 DeepBot 本仓代码与本机运行态一手证据

- 执行器接口契约：[port.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/port.ts#L7-L54)
- T3 Code 派工、模型优先级、提问与状态轮询：[t3code.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3code.ts#L110-L810)
- T3 独立设备审批与安全代批：[t3-approvals.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-approvals.ts#L48-L171)
- T3 多题结构化问答校验：[t3-questions.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-questions.ts#L4-L34)
- 远端 T3 配置校验：[t3-remote.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-remote.ts#L9-L56)
- ACP 适配器与通用命令权限拦截：[acp.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/acp.ts#L30-L355)
- 连接器配置加载与 Codex ACP 安装脚本：[config.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/config.ts#L128-L168)、[install-codex-acp.sh](file:///home/swj/project/deepbot/scripts/install-codex-acp.sh)
- Bot 派工工具、运行态调度与效果执行：[tools.ts](file:///home/swj/project/deepbot/packages/agent/src/bot/tools.ts#L281-L340)、[app.ts](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L2772-L3960)
- 功能地图说明：[connectors.md](file:///home/swj/project/deepbot/references/features/connectors.md#L52-L54)、[work.md](file:///home/swj/project/deepbot/references/features/work.md#L72-L82)、[attention.md](file:///home/swj/project/deepbot/references/features/attention.md#L5-L68)
- 本机 T3 运行态能力探测（`2026-11-28` 调用 `orchestrator_capabilities`）：确认本机环境已注册并启用 `providerInstanceId: "claudeAgent"`（`canRunChildTask: true`）。

### 8.4 未知项与待实测边界

1. **用户 Mac 的具体客户端与账号配置未知：** 尚不知道用户 Mac 上 Claude Desktop 的具体版本号、所属订阅档位（Pro / Max / Ultra / Team / Enterprise）、组织管理员策略（如是否禁用 Remote Control 或限定认证方式）以及是否开通了 Extra Usage。
2. **服务端实时扣费归属未知：** 本次未消耗用户真实凭据，尚不能实证当前时间点用户账号通过本机 T3 `claudeAgent` 或本地 `claude -p` 发起任务时，Anthropic 服务端实际是计入订阅内配额、扣除 Extra Usage 余额，还是要求提供 API Key。
3. **`claude --desktop --resume` 对非交互 `-p`/SDK 会话的实机兼容性未知：** 官方文档写明 `claude --desktop --resume <session-id>` 可将未运行的 CLI 会话移入 Desktop，但是否对 `-p` 落盘的所有 transcript 字段（含 `canUseTool` 中继后的格式）完全兼容，以及 Mac 上 `claude://code/new` 的精确安全弹窗体验，需在 Mac 实机小测验证。
4. **跨机部署拓扑未知：** DeepBot 当前运行在 Linux 环境，用户提及「已登录的 Claude Desktop」并提示「不要操作 Mac」，说明目标 Claude Desktop 可能在另一台 Mac 上。若后续采用 T3 `claudeAgent` 或远端执行器，需先明确 DeepBot 与目标代码所在 Mac 之间是同机迁移还是通过远端 T3（HTTPS / 可信私网）跨机调度。
