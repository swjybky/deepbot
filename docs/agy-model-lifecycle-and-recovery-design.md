# Antigravity CLI（agy）长驻 ACP 会话模型失效与全链路生命周期根治方案

> 状态：方案 C Phase 0–4 已全部落地并完成离线套件与原生 GTK 验证
> 适用范围：DeepBot（`packages/agent`、`apps/desktop`），围绕本机 Antigravity CLI（`agy`）的 ACP 长驻进程、前台对话、预热、后台分身（`self` worker）与模型目录全链路
> 事实标签约定：本文凡直接引用真实 ACP 运行日志、当前仓库源码或本机 CLI 实跑输出的结论，均标为 **实测**；基于日志与源码逻辑推导的结论标为 **推断**；需在编码前通过一次隔离探测确认的协议字段细节标为 **待原型验证**。

---

## 1. 事故现象与真实日志现场复盘

本节对照真实事故日志 `/home/swj/.gemini/antigravity-cli/log/acp-server-20261202_175620-1116249.log`（Antigravity ACP Server `1.5.22`，PID `1116249`）及恢复阶段日志（`acp-server-20261202_185250-1328943.log`、`185253-1329072.log`、`185307-1329720.log`）进行**实测**还原。

### 1.1 关键时间线（实测）

| 时间 | 日志位置 | 事件与证据 |
| --- | --- | --- |
| `17:56:20.531` | `1116249.log:1-15` | DeepBot 拉起 `agy acp`；认证尚未就绪时 `model_configs.go:234` 记录 `Auth mode is unspecified, skipping fetchAvailableModels and returning empty response`。 |
| `17:56:20.713`–`17:56:23.630` | `1116249.log:73-79` | Keyring OAuth 认证成功，随后执行 `v1internal:loadCodeAssist` 与 `v1internal:fetchAvailableModels`（首次成功）。 |
| `17:56:24.043`–`17:56:24.044` | `1116249.log:85-93` | `session/load` 恢复会话 `120c599a-83c7-4482-85a8-8d41c586dbed`，日志输出 `Advertising available models to client: current=gemini-4-neon-high, count=20`；随后 DeepBot 调用 `session/set_model` 切至 `Gemini 4 Neon (Medium)`（内部枚举 `MODEL_PLACEHOLDER_M533`）。冷启到可服务总耗时 **3.52 秒**。 |
| `17:56:24`–`18:45:56` | `1116249.log:97-446` | 同一 `agy acp` 进程持续存活并服务 8 轮对话。期间 `agy` 内部每 **5–6 分钟** 自动后台刷新一次 `v1internal:fetchAvailableModels`（共记录 9 次：`17:56:23`、`18:01:33`、`18:07:22`、`18:12:24`、`18:18:22`[token 刷新后]、`18:24:21`、`18:30:18`、`18:35:21`、`18:41:21`），均未异常。 |
| `18:46:27.083` | `1116249.log:447-458` | 当前轮次中模型调用了 `mcp_deepbot_work_start`（**已产生外部副作用**：在 DeepBot 账本创建了新事项并发出回执），监控器于 `18:46:29.549` 放行。 |
| `18:46:27.606` | `1116249.log:451` | 进程后台触发第 10 次 `v1internal:fetchAvailableModels`（Trace `0x733db1a520588dc0`）。 |
| `18:46:30.305` | `1116249.log:459-460` | 刷新后 **2.7 秒**，该轮继续生成下一步时报错：`agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M533: model not found`。**注意：这是带副作用的中途失败**。 |
| `18:50:30`、`18:51:05`、`18:51:09`、`18:51:45` | `1116249.log:461-484` | 用户连续发起 4 轮消息，均在 **4–5 毫秒内** 于读取 slash commands 与构造 executor 阶段直接失败：`failed to resolve cascade config: unknown model key MODEL_PLACEHOLDER_M533: model not found` 与 `failed to construct executor: unknown model key MODEL_PLACEHOLDER_M533: model not found`。**注意：这是零副作用的执行前失败**。 |
| `18:51:46.783` | `1116249.log:485` | 距上次刷新 **5 分 19 秒** 后，进程才再次发起 `v1internal:fetchAvailableModels`。 |
| `18:52:49.315` | `1116249.log:487-491` | 用户在 UI 切换模型，DeepBot 触发 `bot.upsert` → `agyRuntime.dropBot` 向旧进程发送 `SIGTERM`，进程退出。 |
| `18:52:50` / `18:52:53` / `18:53:07` | `1328943.log`、`1329072.log`、`1329720.log` | 用户连续切换模型族与思考等级，DeepBot 短时间内连续拉起 3 个 `agy acp` 进程（18:52:50 启动后 2.2 秒即被 `SIGTERM` 打断；18:52:53 启动为 Hydrogen Medium；18:53:07 启动为 Hydrogen High，`count=20` 正常恢复，冷启耗时 **3.59 秒**）。且当前在本机执行 `agy models` 仍稳定返回 20 个模型，包含 `gemini-4-neon-medium`（**实测**）。 |

### 1.2 从现场得出的两个核心洞察

1. **同一报错存在两种性质截然不同的故障点**：
   - `18:46:30` 发生在 `mcp_deepbot_work_start` **已执行之后**；若此时盲目重放用户 prompt，会重复创建后台事项，破坏幂等性。
   - `18:50:30`–`18:51:45` 发生在 `failed to construct executor` **执行之前**（零工具调用、零输出 chunk）；此时销毁毒化进程并自动重建重试完全幂等、对用户无感。
2. **「连续卡死 4 轮」不是上游持续不可用，而是 DeepBot 把毒化进程不断续命**：
   - `agy-runtime.ts` 在 `catch` 后既不杀进程，又在 `finally` 里调用 `scheduleFrontIdle(slot)` 重置 15 分钟空闲计时器。用户每重试一次，DeepBot 就帮这个缓存已坏的 `agy acp` 进程再续命 15 分钟，把所有后续请求继续送进同一毒化内存表。

---

## 2. 根因边界界定（上游 `agy` vs DeepBot）

为避免「只治标」或「在错误层加补丁」，必须先以 **Fix Root Causes（修根因）** 与 **Boundary Discipline（边界纪律）** 划清两层责任边界。

### 2.1 边界总览矩阵

| 归属层 | 问题实质 | 证据级别 | DeepBot 能否从源码消除 | 应对策略 |
| --- | --- | --- | --- | --- |
| **上游 `agy`（1.5.22）** | 长驻进程每 5–6 分钟后台调用 `v1internal:fetchAvailableModels` 刷新内存模型表；当某次刷新返回空/局部/异常结果或与内部缓存切换竞态时，覆盖了既有模型映射（`MODEL_PLACEHOLDER_M533` 丢失），且未保留 last-known-good，查表 miss 后也不触发即时强制刷新，导致进程持续毒化至少一个完整 TTL 周期（5+ 分钟）甚至直至退出。 | 实测日志 + 推断内部缓存覆盖机制 | **否**（`agy` 为外部闭源二进制） | 1. 整理完整现场与修复建议反馈上游；<br>2. DeepBot 将「长驻 `agy acp` 进程内存模型缓存」视为**不可信易毒化状态**，建立检测、隔离、自愈与熔断闭环。 |
| **上游 `agy` 参数误区** | `agy acp --help` 提供 `--process-per-session`（**实测**），但 DeepBot 当前已是「每 Bot 前台独立进程、每 Worker 独立进程」。 | 实测 | 不适用 | `--process-per-session` **不能**解决单会话长驻进程内部的后台缓存刷新毒化，不能将其当作解决方案。 |
| **DeepBot 侧（11 项结构性缺口）** | 缺乏故障分类与进程自愈、空闲计时器反向续命、会话打开语义错乱导致契约每轮重复注入、预热与 Worker 启动失败泄漏进程、Worker 冻结旧模型、目录空刷覆盖缓存、忽视 ACP 通告模型、UI 无失效模型标识等。 | **全部源码实测** | **是**（全部可在 DeepBot 侧根治） | 本方案第 4–5 节系统性消除。 |

### 2.2 DeepBot 侧全链路源码核对缺口清单（As-Is Audit，全部实测）

| 编号 | 环节 | 代码位置 | 现有行为（实测） | 引发的实际故障/风险 |
| --- | --- | --- | --- | --- |
| **G1** | 前台对话自愈 | `packages/agent/src/runtime/agy-runtime.ts:782-804` | `catch (error)` 仅上报 `errorMessage(error)`，不销毁/标记 `slot.acp`；`finally` 调用 `scheduleFrontIdle(slot)` 重置 `FRONT_IDLE_MS`（15 分钟）。 | 毒化进程被持续续命，用户每次重试都秒级撞同一报错直至手动切模型。 |
| **G2** | 会话打开语义与契约注入 | `packages/agent/src/runtime/agy-runtime.ts:236-281, 729-736, 1116-1122` | `ensureOpen` 仅在 `!this.sessionId` 时执行 `session/load` 并置 `resumed = true`；当内存会话**已打开**时返回 `{ sessionId, resumed: false }`。前台据此计算 `turnCount = opened.resumed ? ... : 0`，永远落入 `turnCount === 0`；后台多输入时 `!opened.resumed` 将 `record.turnCount` 归零。 | 前台**每一轮**都重复注入 `frontSystemContract` 与 `recentContext` 且覆盖 `turnCount=1`；后台同一进程连续处理多条输入时重复注入 `workerSystemContract`；且自愈重建时无法区分「内存复用 / 磁盘续接 / 全新创建」。 |
| **G3** | 预热与启动泄漏 | `packages/agent/src/runtime/agy-runtime.ts:550-580, 900-910` | `warmFront` 在 `ensureOpen`（如 `session/set_model`）抛错时 `.catch(() => {})` 吞掉错误，跳过 `scheduleFrontIdle(slot)` 且不 `kill()`，半初始化进程与 `bridge` 永久留在 `frontSlots`；`startWorker` 抛错同样不清理 `workerSlots` 与 `bridge`。 | 预热或派工模型校验失败即泄漏僵尸 `agy acp` 进程，且下一轮直接命中同一半残 slot。 |
| **G4** | 预热与 `dropBot` 竞态及连环冷启 | `packages/agent/src/runtime/agy-runtime.ts:550-580, 808-816`；`packages/agent/src/runtime/app.ts:2631, 2964-2966` | `dropBot` 不在 `frontSerial` 内且无 epoch 校验；用户连续点选模型族 + 思考等级时，每次 `bot.upsert` 立刻 `dropBot` + `warmFront` 无防抖，旧 `warmFront` 完成后还可能把旧 `sessionId/model` 覆盖写入 `cliSessions`。 | 实测日志 `18:52:50` → `18:52:53` → `18:53:07` 短时间连拉 3 个进程，且存在旧预热写脏 `cliSessions` 的竞态。 |
| **G5** | 后台 Worker 毒化与队列卡死 | `packages/agent/src/runtime/agy-runtime.ts:1190-1220` | 后台长耗时任务单轮超 5 分钟同样会遭遇 `agy` 缓存刷新毒化。`catch` 直接发 `failed` 并 `break`；`finally` 仅在「无 queued 输入」时 `kill` slot。若此时恰有新 `queued` 输入，毒化进程不释放且无人再调用 `pumpWorker`。 | 长耗时后台分身被偶发刷新直接打死；若存在排队追问，队列永久停滞并泄漏毒化进程。 |
| **G6** | 后台 Worker 模型冻结 | `packages/agent/src/bot/self.ts:90-131, 176-191`；`packages/agent/src/runtime/agy-runtime.ts:893, 1110` | `startWorker` 将 `modelId` 写入 `DurableRecords` 后，`sendWorker` / `reattachWorker` / `pumpWorker` 永远复用 `record.model`，不像 Pi Durable `SelfWorker.send()`（`self.ts:194-207`）那样重新读取 Bot 最新模型。 | 当某模型下线或损坏时，用户即便在 Bot 配置切了新模型，进行中/等待中/重连的后台事项仍死磕旧坏模型。 |
| **G7** | 模型目录空刷覆盖 | `packages/agent/src/runtime/agy-cli.ts:90-99`；`packages/agent/src/runtime/local-agents.ts:125-135` | `agy models` 若因上游抖动返回 0 个具体模型，`listAgyModels` 仍以 `["default"]` 成功返回，`LocalAgentRegistry.refresh` 直接覆盖原先已缓存的 20 个模型。 | 一次瞬态刷新退化导致整个 UI 模型下拉列表突然只剩「默认」。 |
| **G8** | 忽略 ACP 通告模型与 `default` 切回 | `packages/agent/src/runtime/agy-runtime.ts:237-281` | `agy acp` 在 `session/new` / `session/load` 明确通告实时可用模型（日志 `Advertising available models to client: current=..., count=20`），DeepBot 完全丢弃未校验；且 `appliedModel` 从具体模型切回 `"default"` 时因 `targetModel !== "default"` 跳过重设。 | 无法在启动/恢复期立即识别「进程启动即空表」或「所选模型已下线」，也无法跨进程复用时安全切回默认模型。 |
| **G9** | 配置校验缺失与前端一次性刷新锁死 | `packages/agent/src/runtime/app.ts:2560-2566`；`apps/desktop/ui/components/BotModelSelector.tsx:71-92`；`apps/desktop/ui/state/local-agents.ts:14-23` | `bot.upsert` 不核对目录；`BotModelSelector` 将已下线的 `currentModel` 静默混入选项无任何失效提示；`autoRefreshedAgents` 是无 TTL、失败不回退的进程级 `Set`，首次失败后直至重启软件都不再自动拉取模型。 | 用户选到或留存下线/拼错的模型后毫无感知，直到发消息报错；启动时未登录导致空列表，登录后打开配置也不会自动重刷。 |
| **G10** | RPC 错误丢失上下文与 `testAgyConnection` 掩盖真因 | `packages/agent/src/runtime/agy-runtime.ts:344-412`；`packages/agent/src/runtime/agy-cli.ts:202` | `onFrame` 丢弃 `raw.error.code` 与 `raw.error.data`，且未监听 `child.stdin` `error`；`testAgyConnection` 用 `classifyAgyFailure(stderr \|\| errorMessage(error))`，只要 `stderr` 有普通启动日志就会吞掉 `session/set_model` 或 `session/prompt` 返回的真实 `unknown model key` 报错。 | 测试连接报错信息失真，运行时难以精准区分错误域。 |
| **G11** | 成功轮次不清理旧错误横幅 | `packages/agent/src/runtime/app.ts:6954-6957` | `commitFrontTurn` 仅在 `outcome.error` 存在时写 `l.data.errors[threadId]`，成功轮次（如自愈恢复、后台汇报或例行唤醒）从不清除已有 `l.data.errors[threadId]`。 | 自愈或后续自动轮次恢复正常后，聊天区仍残留旧错误横幅，误导用户以为仍处于卡死状态。 |

---

## 3. 备选架构方案对比（Exhaust the Design Space）

按照 **Exhaust the Design Space（穷尽设计空间）** 与 **Experience First（体验优先）**，比较三种路线截然不同的架构方案：

### 3.1 候选方案定义

- **方案 A：每轮短进程（Per-Turn Ephemeral `agy acp`）**
  - 取消长驻进程和预热；每轮前台对话都新启 `agy acp` → `session/load` → `session/set_model` → `session/prompt` → 立即 `kill`。
- **方案 B：纯被动错误重试（Naive Catch-and-Replay）**
  - 保留现有长驻结构，仅在 `enqueueFrontTurn` / `pumpWorker` 的 `catch` 中匹配 `unknown model key` 后 `kill` 进程并直接重放原 prompt。
- **方案 C（推荐）：全链路模型生命周期治理 + 代际隔离状态机 + 副作用感知自愈 + 滑动窗口熔断**
  - 保留长驻进程的低延迟体验，辅以轮间空闲软轮换；修复 `openMode`、目录 last-known-good、ACP 通告模型校验与预热防抖；建立结构化错误分类器，严格区分「零副作用（重建重试）」与「已产生副作用（立即隔离不重放 / 后台幂等核对续跑）」，并用三级熔断边界彻底封死死循环。

### 3.2 多维取舍对比表

| 评估维度 | 方案 A（每轮短进程） | 方案 B（纯被动重放） | 方案 C（全链路治理 + 副作用感知自愈，推荐） |
| --- | --- | --- | --- |
| **日常对话首字延迟** | **极差**：实测冷启需 **3.5–3.6 秒**，每轮固定叠加 | 优（命中长驻 < 50ms） | **优**（命中长驻 < 50ms；仅超软寿命轮间空闲或故障自愈时才冷启） |
| **长耗时后台 Worker 覆盖** | **无法解决**：单次 `session/prompt` 超 5 分钟仍会命中缓存毒化 | 局部覆盖，但重放会重复执行 bash/写文件 | **完整覆盖**：零副作用重建重试；中途毒化销毁进程后以幂等核对指令限额续跑 |
| **副作用安全性（幂等）** | 安全（不重放） | **高危**：实测 `18:46:30` 在 `work_start` 后报错，直接重放会重复派工/发消息 | **严格安全**：按 `hasSideEffects` 二分路径，已产生副作用绝不重放原 prompt |
| **模型真下线防死循环** | 差：每轮都会拉起新进程再报错 | **极差**：无熔断会反复重启打爆进程与 API | **严密防呆**：单轮预算 + `(agentId, modelId)` 滑动窗口熔断 + 联动刷新目录 |
| **消除 DeepBot 历史结构缺口（G2–G11）** | 仅规避 G1，其余 10 项全留存 | 仅缓和 G1，其余 10 项全留存 | **全部 11 项系统性根治** |
| **实现复杂度与可维护性** | 低（但牺牲体验且留盲区） | 最低（但埋下重复派工与死循环雷） | 中等可控：状态集中收敛在 `AgyAcpSession` / `AgyRuntime` / `LocalAgentRegistry`，边界清晰 |

### 3.3 最终结论与指导原则

**选定方案 C**。关键决策原则如下：
- **Fix Root Causes & Attack the Premise**：先攻破「切模型能好 = 模型坏了」的错觉，明确上游 `agy` 缓存刷新缺陷与 DeepBot 11 项生命周期缺口的边界；不在业务层做静默改模型掩盖问题。
- **Model the Domain & Type System Discipline**：用显式状态机（`AgySessionHealth`、`AgyOpenMode`、`AgyFailureKind`、`CircuitBreakerState`）替换隐式布尔值组合（`dead` / `resumed` / `appliedModel`）。
- **Make Operations Idempotent**：把「是否已产生外部副作用」作为自愈策略的一等分界线，避免把缓存故障放大成重复派工事故。
- **Laziness Protocol（偷懒协议）**：不引入额外外部守护进程、不引入重型持久化迁移框架，所有新增持久化字段保持可选向后兼容，尽量复用现有 `KeyedSerial`、`DurableRecords` 与 `LocalAgentRegistry` 结构。

---

## 4. 核心领域模型与状态机设计

在改代码前先定核心数据结构与不变量（**Foundational Thinking**）。

### 4.1 结构化错误与故障分类器

在 `packages/agent/src/runtime/agy-errors.ts`（或收敛在 `agy-runtime.ts` 边界内）定义统一错误模型：

```ts
export type AgyFailureKind =
  | "cancelled_by_host"      // dropBot / cancelTurn / interrupt / app.close 主动中止，禁止自愈
  | "model_not_found"        // unknown model key / failed to construct executor / set_model 拒绝
  | "session_not_found"      // session/load 找不到或损坏
  | "auth_error"             // 未登录 / OAuth 失效 / 401
  | "process_crashed"        // 进程非预期退出 / EPIPE / stdout 协议损坏
  | "rpc_timeout"            // initialize / session/* 请求超时
  | "unknown";

export class AgyRpcError extends Error {
  readonly method: string;
  readonly code?: number;
  readonly data?: unknown;
  readonly stderrTail: string;
  readonly generation: number;
  readonly processAgeMs: number;
  readonly modelId: string;
  readonly sessionId?: string;
  readonly failureKind: AgyFailureKind;
}
```

**确定性分类规则（按优先级从高到低）**：
1. 若 `closedByHost === true` 或 `turn.aborted === true` → `cancelled_by_host`（最高优先级，绝不误判为崩溃）。
2. 匹配模型缓存毒化/失效特征（覆盖 `session/set_model`、`session/load`、`session/prompt`）：
   - `/unknown model(?:\s+(?:key|id))?\b/i`（覆盖运行时 `unknown model key ...` 与 Phase 0 实测 `session/set_model` 返回的 `Unknown model ID: ...`）
   - `/model not found/i`
   - `/failed to construct executor/i`
   - `/failed to resolve cascade config/i`
   - `/invalid model|unsupported model|model .* unavailable/i`（仅当 `method === "session/set_model"` 或同时包含 `model` 关键词）
   - `method === "session/set_model"` 且 JSON-RPC `code === -32602`（Phase 0 实测非法模型返回 `-32602`）
   → `model_not_found`。
3. 匹配认证特征（复用 `agy-cli.ts` 现有规则：`unauthenticated|not logged in|authentication|login|oauth|401`）→ `auth_error`。
4. 匹配会话失效特征（`method === "session/load"` 且 `code === -32002` 或 `/session not found|conversation .* not found|unknown session/i`，Phase 0 实测缺失会话返回 `code: -32002, message: "Session not found: ..."`）→ `session_not_found`。
5. 匹配进程异常退出 / `EPIPE` / JSON-RPC 帧错误 → `process_crashed`；超时 → `rpc_timeout`；其余 → `unknown`。

### 4.2 会话打开语义与健康状态机

修正 `AgyAcpSession` 的打开返回类型与内部状态，消除 G2（`resumed: false` 语义混淆）与 G3（半残进程泄漏）：

```ts
export type AgyOpenMode =
  | "reused_live"        // 复用当前内存里已打开且健康的同一 sessionId
  | "resumed_persisted"  // 新启或刚切换的进程通过 session/load 恢复了磁盘持久化会话
  | "created_fresh";     // 通过 session/new 创建了全新会话

export type AgySessionHealth = "idle_unspawned" | "opening" | "healthy" | "poisoned" | "closed";

export type AgyOpenResult = {
  sessionId: string;
  openMode: AgyOpenMode;
  generation: number;
  advertisedModels?: readonly string[]; // 防御性解析 session/new|load 通告的实时模型 ID 列表
  currentModel?: string;
};
```

```mermaid
stateDiagram-v2
    [*] --> idle_unspawned
    idle_unspawned --> opening : "ensureOpen() spawn agy acp"
    opening --> healthy : "initialize + load/new + set_model 全部成功"
    opening --> closed : "任意步骤失败 → 原子 kill + 清理 slot"
    healthy --> healthy : "正常多轮 prompt (reused_live)"
    healthy --> poisoned : "命中 model_not_found / process_crashed"
    healthy --> closed : "空闲超时 / 超软寿命轮间回收 / dropBot / close"
    poisoned --> closed : "立即 kill，禁止重置 idleTimer"
    closed --> opening : "下轮或受熔断保护的单次重建 (generation + 1)"
```

### 4.3 模型目录与熔断器状态模型

```ts
/** LocalAgentStatus 的向后兼容可选扩展（packages/agent/src/protocol.ts） */
export interface LocalAgentStatusExtension {
  modelsUpdatedAt?: number;      // 最近一次成功拉取非空模型目录的时间戳
  catalogDegraded?: boolean;     // 最近一次刷新返回空/失败，当前正回退使用 last-known-good 目录
  unavailableModels?: string[];  // 熔断器确认当前不可用的具体 modelId 列表（供 UI 标红提示）
}

/** 按 (agentId, modelId) 维度的滑动窗口熔断器（仅内存态，sidecar 重启自动清零） */
export type ModelBreakerState = "closed" | "open" | "half_open";

export interface ModelBreakerEntry {
  modelId: string;
  state: ModelBreakerState;
  /** 仅记录「重建全新进程后仍报 model_not_found」或「新进程通告目录明确不含该模型」的确认失败时间 */
  confirmedFailures: number[];
  openedAt?: number;
  cooldownUntil?: number;
  lastError?: string;
}
```

**关键语义区分**：
- **单次在老进程里遇到 `model_not_found`，且重建全新进程后成功**：这是「上游长驻缓存偶发毒化」被自愈成功，**不计入** `confirmedFailures`（仅记录观测指标 `recoveredPoisonCount`）！
- **重建全新进程后仍报 `model_not_found`，或新进程启动通告的 `advertisedModels`（非空且包含 ≥1 个具体模型）中明确缺失 `modelId`**：这代表「该模型此刻确实不可用/已下线」，**立即计入** `confirmedFailures`，并触发熔断与目录刷新。

```mermaid
stateDiagram-v2
    [*] --> closed
    closed --> open : "5分钟内 confirmedFailures >= 2 或新进程通告目录明确缺失该模型"
    open --> half_open : "冷却期(60s)到期 或 agent.refresh 发现模型重新出现"
    open --> closed : "用户切换为其他模型 或 agent.test(该模型) 成功"
    half_open --> closed : "单次探测/发言成功"
    half_open --> open : "探测仍报 model_not_found (冷却期指数退避 60s->180s->300s)"
```

---

## 5. 全链路根治设计

### 5.1 模型目录单一事实源、枚举校验与 UI 防呆

覆盖 `agy-cli.ts`、`local-agents.ts`、`app.ts`、`BotModelSelector.tsx`、`ui/state/local-agents.ts`：

1. **Last-Known-Good 目录守护（根治 G7）**：
   - `listAgyModels` 返回结构升级为 `{ models: string[]; concreteCount: number }`（或保留返回数组，在 `LocalAgentRegistry.refresh` 中检查 `concrete = loaded.filter(id => id !== "default")`）。
   - 若 `concrete.length === 0`（上游 `fetchAvailableModels` 偶发返回空页），**严禁覆盖** `this.cache` 中已有的有效具体模型列表：保留 `current.models`，仅置 `catalogDegraded = true`、记录 `reason = "本次刷新未获取到具体模型，暂时沿用上次可用列表"`，并返回 `ok: false`（若显式刷新单个 agent）。
   - 同时优化 `listAgyModels` 解析器：剔除 ANSI 转义序列与 `\r` spinner 行，同时兼容 `\t`（Phase 0 实测管道输出为 `<id>\t<Display Name>`，`Fetching available models...` 位于 `stderr`）与 `\s{2,}`（TTY 列对齐）分隔格式。
2. **双通道互验：解析 `agy acp` 实时通告模型（根治 G8）**：
   - 在 `AgyAcpSession.ensureOpen` 中，对 `session/new` 与 `session/load` 返回体做**防御性解析**（Phase 0 **实测确认**：`agy 1.5.22` 在 `session/new` 与 `session/load` 返回体中均提供 `result.models.availableModels: Array<{ modelId, name }>`（20 个完整具体模型 ID）与 `result.models.currentModelId`；而 `result.configOptions` 中 `id="model"` 的 `options` 仅包含 8 个模型族名，不含思考等级后缀，因此 `advertisedModels` 必须只取 `result.models.availableModels[].modelId`；若字段缺失——如未配置通告的测试 fixture——返回 `undefined`，不做误杀）。
   - 若 `advertisedModels` 非空（≥ 1 个具体模型）：
     - 回填/同步到 `LocalAgentRegistry.observeLiveCatalog("antigravity", advertisedModels)`，让目录新鲜度不再只依赖手工点「刷新模型」。
     - 在调用 `session/set_model(targetModel)` **之前**做前置校验：
       - 若 `targetModel !== "default"` 且 `!advertisedModels.includes(targetModel)`：立即抛出 `AgyRpcError(failureKind: "model_not_found")`，直接进入自愈/熔断判定，避免带着非法枚举进入 `session/prompt`。
   - 同时监听 `session/update` 中的 `config_option_update`（Phase 0 实测调用 `session/set_model` 后会推送含 `configOptions` 的 `config_option_update` 帧；若其中 `id === "model"` 的 `options` 变空，标记 `session.catalogSuspect = true` 供诊断记录）。
   - 修正 `modelId === "default"` 切回逻辑（Phase 0 实测 `session/set_model({ modelId: "default" })` 会被拒收并返回 `-32602 Unknown model ID: default`，绝不能直接把 `"default"` 发给 `agy`）：当 `this.appliedModel` 非空且新目标为 `"default"` 时，若已知服务端默认 `serverDefaultModelId`（来自 `result.models.currentModelId`），则调用 `session/set_model` 切回 `serverDefaultModelId` 并清空 `appliedModel`；若未知 `serverDefaultModelId`，则重建会话以恢复默认模型。
3. **修复 `testAgyConnection` 报错掩盖（根治 G10）**：
   - `agy-cli.ts:202` 改为：优先判断捕获到的 `errorMessage(error)`（JSON-RPC 明确错误，如 `unknown model key` / `model not found` / `Authentication required`），仅当 RPC 错误为空或为「进程提前退出」时才回退解析 `stderr`。
   - 在 `classifyAgyFailure` 中新增 `model_not_found` 明确中文提示：`所选模型（${modelId}）当前不可用或已下线，请点击「刷新模型」后切换其他模型或改用默认模型`。
4. **配置边界与桌面端防呆（根治 G9）**：
   - **前端刷新 TTL 修正**：将 `apps/desktop/ui/state/local-agents.ts` 的 `autoRefreshedAgents: Set<string>` 改为 `Map<string, { at: number; ok: boolean }>`：
     - 拉取失败（例如启动时未登录）允许在 15 秒后重新触发自动刷新；
     - 成功缓存 TTL 为 10 分钟，超过后打开 Bot 配置自动静默刷新一次；
     - 收到 `local-agent.result` 或 `snapshot` 更新时同步状态。
   - **`bot.upsert` 边界策略**：不粗暴拒绝保存旧 Bot 的其他字段编辑（例如修改 Bot 名字或关联文件夹时不能因为旧模型刚下线而报错阻止保存），仅在 **显式变更 `agentConfig.model`** 且 `LocalAgentRegistry` 已有非空新鲜目录且未降级时校验：若新选模型不在目录内，返回清晰错误阻止写入明显无效 ID；对已存量的下线模型则允许保留并通过状态标示引导迁移。
   - **UI 失效模型显式提示（Experience First）**：在 `BotModelSelector.tsx` 中，当 `currentModel` 不在 `agent.models`（且 `agent.models.length > 1`）或命中 `agent.unavailableModels` 时，在选项标题中显式标注 `（当前不可用）` 并在模型行下方显示一行轻量提示 +「刷新模型」入口，**绝不静默篡改用户选定的模型**。

### 5.2 长驻会话生命周期治理（前台、预热与软轮换）

1. **修正 `openMode` 终结契约重复注入（根治 G2）**：
   - `AgyAcpSession.ensureOpen` 明确返回 `openMode`：
     - `this.isAlive() && this.sessionId` → `openMode = "reused_live"`；
     - 新开或刚复用进程成功 `session/load` → `openMode = "resumed_persisted"`；
     - 走 `session/new` → `openMode = "created_fresh"`。
   - 前台 `enqueueFrontTurn`：
     - `reused_live` / `resumed_persisted` → 沿用 `persisted.turnCount`（若 `turnCount > 0` 则**不再重复注入** `frontSystemContract` 和 `recentContext`！）；
     - 仅在 `created_fresh` 或 `turnCount === 0` 时注入 `frontSystemContract`，且仅在 `created_fresh` 时注入 `recentContext`。
   - 后台 `pumpWorker`：
     - 仅在 `openMode === "created_fresh"` 时将 `record.turnCount` 归零；`reused_live` 与 `resumed_persisted` 保持 `record.turnCount` 递增。
2. **原子清理与 `frontEpoch` 竞态隔离（根治 G3、G4）**：
   - 在 `AgyRuntime` 维护 `frontEpochs = new Map<string, number>()`：每次 `dropBot(threadId)` 或 `recycleFrontSlot(threadId)` 递增 epoch。
   - `warmFront` 增加 **300ms 防抖**（同一 `threadId` 连续收到 `bot.upsert` 时取消前一个未执行的预热 timer），进入 `frontSerial` 前后校验 `epoch`：
     - 若执行前 `epoch` 已变更或该线程已有待处理用户消息（`hasActiveFrontTurn`），直接放弃预热；
     - 若 `ensureOpen` 抛错，**必须在 `catch` 中 `slot.acp.kill()` + `slot.bridge.revoke()` + `frontSlots.delete(threadId)`**，绝不遗留僵尸进程；
     - 写入 `saveFrontSessionState` 和 `scheduleFrontIdle` 前再次校验 `epoch === currentEpoch`，杜绝旧预热覆写新模型的 `cliSessions`。
   - `startWorker` 同理：若 `slot.acp.ensureOpen` 抛错，**必须在 `catch` 中销毁 `slot.acp`、吊销 `slot.bridge` 并从 `workerSlots` 删除**。
3. **前台轮间空闲软轮换（Soft Idle Rotation）**：
   - 保留 `FRONT_IDLE_MS = 15 * 60_000`（无交互 15 分钟彻底释放进程），新增 `FRONT_MAX_PROCESS_AGE_MS = 30 * 60_000`（进程年龄软上限，可经环境变量/构造参数配置以便测试）。
   - **触发时机（严守零打断原则）**：仅在某轮结束进入空闲（或下轮开始前发现进程已闲置超过一定阈值且 `Date.now() - slot.acp.spawnedAt >= FRONT_MAX_PROCESS_AGE_MS`）时，在**两轮之间**优雅关闭旧 `agy acp` 进程（保留 `cliSessions[threadId]`）；下一轮（或延迟预热）以新进程 `session/load` 无缝接回原会话。
   - **明确边界**：软轮换只是**降低长期累积暴露面的预防措施**，绝不能替代第 5.3 节的实时自愈（因为单次 5 分钟后台刷新就足以触发毒化）。

### 5.3 副作用感知的自愈流程（前台 + 后台全覆盖）

#### 5.3.1 副作用判定标准（核心不变量）

在每一轮执行开始时，精确追踪是否已产生不可逆外部副作用：
- **前台 (`enqueueFrontTurn`)**：
  ```ts
  const hasSideEffects =
    slot.bridge.peekCalls().length > 0 || // 已调用任何 DeepBot Bridge MCP 工具（work_start/say/memory_set/...）
    stepList.length > 0 ||                // 已触发任何 agy 内置工具步
    finalSegmentText.length > 0;          // 已产出流式回复文本
  ```
  > 注：需给 `BridgeMcpServer` 会话句柄补一个只读 `peekCalls()`（或由现有 `onStep` 回调计数 `mcpCallCount > 0`），避免在自愈决策前提前 `drainCalls()`。
- **后台 Worker (`pumpWorker`)**：
  ```ts
  const hasSideEffects =
    workerToolStepCount > 0 ||            // 已执行任何读写/bash/内置工具
    mcpCallCount > 0 ||                   // 已调用任何 DeepBot MCP 工具（report_progress/record_artifact/...）
    finalSegmentText.length > 0;          // 已产出回复文本
  ```

#### 5.3.2 前台对话自愈流程（根治 G1）

```mermaid
flowchart TD
    A["enqueueFrontTurn 捕获 AgyRpcError"] --> B{"failureKind === cancelled_by_host?"}
    B -- 是 --> Z1["正常中止收尾，不重试不报错"]
    B -- 否 --> C{"failureKind 属于 model_not_found 或 process_crashed?"}
    C -- 否 --> Z2["按原错误上报 (如 auth_error 提示重登)"]
    C -- 是 --> D["立即 poison & kill 当前 AgyAcpSession，删除 frontSlot"]
    D --> E{"terminatedByTool === true? (如 pass 已执行完)"}
    E -- 是 --> Z3["本轮业务已收尾：静默完成并清理 errors，下轮自动启新进程"]
    E -- 否 --> F{"hasSideEffects === true? (如 18:46:30 work_start 后失败)"}
    F -- 是 --> Z4["严禁重放原 prompt！保留已完成回执，向用户提示：本轮部分动作已执行但引擎缓存异常，进程已自动重置，请核对结果后直接继续"]
    F -- 否 --> G{"检查熔断器与单轮重试预算 (attempt < 1)"}
    G -- "熔断 OPEN 或预算耗尽" --> Z5["刷新模型目录 + 向用户展示可操作中文错误 (含建议刷新/切模型)"]
    G -- "允许重试" --> H["发布 live 进度: 正在重连反重力引擎..."]
    H --> I["阶段1: 启动新代 agy acp + 校验 advertisedModels + session/load(persistedId) + set_model"]
    I -- "阶段1 load 报 session/model 错误" --> J["阶段2: 清旧 cliSessions + session/new + set_model + 注入 systemContract/recentContext"]
    I -- "打开成功" --> K["重发当前 promptParts"]
    J -- "打开成功" --> K
    J -- "仍报 model_not_found" --> L["计入 confirmedFailures + 刷新 localAgents 目录 + 释放新进程"]
    K -- "成功" --> M["清除 l.data.errors[threadId] + 熔断器复位 + 正常 commitFrontTurn"]
    K -- "仍报 model_not_found" --> L
    L --> Z5
```

**关键细节说明**：
1. **保上下文优先**：阶段 1 复用持久化 `sessionId` 调 `session/load`，成功后用户完全不丢历史上下文，也不感知底层进程已经换代。
2. **破除坏会话绑定**：若旧 trajectory 在 `agy` 磁盘元数据里与损坏/退役枚举强绑定导致 `session/load` 自身失败，自动进入阶段 2（清 `cliSessions[threadId]` → `session/new` + 注入最近 8 条 `recentContext`）。
3. **带副作用失败的诚实体验（复盘 `18:46:30` 现场）**：
   - 在 `18:46:30` 现场，`work_start` 已执行并建好事项，此时 `hasSideEffects === true`。
   - 新方案立刻 kill 毒化进程，绝不重放 prompt（不会建出第二个重复事项），并给出明确人话提示：「反重力引擎模型缓存异常，本轮在已执行部分操作后中断；后台进程已自动重置，请核对刚才的动作结果并直接继续对话。」
   - 紧接着用户在 `18:50:30` 发下一条消息时，由于毒化进程早在 `18:46:30` 就已被销毁，新消息自动拉起健康新进程并 `session/load` 续接，**后面的 4 轮连环报错彻底消失**！

#### 5.3.3 后台 Worker（`self`）全链路自愈与模型同步（根治 G5、G6）

1. **动态模型解析（消除模型冻结）**：
   - 在 `AgyRuntimeHost` 增加 `resolveBotAntigravityModel(botId: string): Promise<string | undefined>`。
   - `pumpWorker` 每次调用 `ensureOpen` 前（以及 `startWorker`、`reattachWorker`），优先读取该 Bot 当前的 `agentConfig.model`（若 Bot 仍为 `antigravity` 且模型与 `record.model` 不同，同步更新 `record.model` 并通过 `session/set_model` 应用新模型；若 Bot 已切至其他引擎或被删除，沿用 `record.model` 完成当前存量事项）。
   - `SelfWorker.start` 在 reopen（复用 `prev` 的 `agy:` sessionId）时，若新旧模型不同，允许仍传 `reuseAgySessionId` 并在新进程加载后显式 `session/set_model(newModel)`；若加载失败则 `ensureOpen` 自动回退 `session/new`（并由 `formatBriefPrompt` 附带交接摘要）。
2. **`startWorker` 与 `pumpWorker` 故障自愈**：
   - **`startWorker` 阶段**：`ensureOpen` 报 `model_not_found` 时，先销毁半初始化 slot；若不在熔断期且 `reuseSessionId` 存在，先去 `reuseSessionId` 回退一次 `session/new`（排除旧 session 绑定坏模型）；仍失败则计入 `confirmedFailures`、刷新目录并抛出清晰中文错误给 `assignmentTask`。
   - **`pumpWorker` 零副作用失败**（发生在 `ensureOpen` 或 `prompt` 尚无任何工具/输出前）：
     - 立即 `kill` 毒化进程并释放 `workerSlots`；
     - 在单输入重试预算内（每 `inputId` 最多 1 次）且未熔断时：同步进度「反重力模型缓存异常，正在重建进程重试…」，用新代进程 `session/load`（失败则 `session/new`）+ `set_model` 重试当前 `nextInput`。
   - **`pumpWorker` 中途带副作用失败**（长耗时任务跑过 5 分钟，已执行部分读写/bash 工具后遭遇缓存毒化）：
     - **严禁重放原 `nextInput`**！
     - 立即 `kill` 毒化进程；
     - 检查该 `assignmentId` 的总续跑预算（`record.modelRecoveryCount < 2`，且未熔断）：
       - **预算充足**：将原 `nextInput.state` 置为 `"done"`，递增 `record.modelRecoveryCount`，记录一条 `toolLog` 说明重建原因，同步进度「反重力进程模型缓存失效，已自动重建进程核对现场继续」，并向 `record.inputs` 压入一条与 `reattachWorker` 语义一致的幂等恢复输入（`inputId: model-recover:${nextInput.inputId}:${count}`）：
         > 「后台反重力进程因模型缓存失效已自动重建，上一轮在运行中途中断。未知副作用命令不会自动重放；请先检查当前目录和文件现场，不要重复已完成的操作，再继续完成未完的派工目标。」
         随后 `while` 循环继续泵送该恢复输入（以全新干净进程 `session/load` 续接）。
       - **预算耗尽或已熔断**：标记 `nextInput.state = "done"`，刷新 `localAgents` 目录，写入清晰的 `failed` 报告，并在 `finally` 中**强制销毁毒化进程与 `workerSlots`**（彻底修复 `catch -> break` 时若还有 `queued` 输入导致进程泄漏与队列永久卡死的 G5 缺陷；若是因为可恢复异常且仍有其他 `queued` 输入，则安全退出并显式标记受阻/失败，绝不静默滞留僵尸队列）。

### 5.4 防死循环与熔断硬边界清单（Anti-Loop Guardrails）

所有重试与恢复全部受以下 **4 道硬编码上界** 约束，杜绝任何形式的进程风暴或无限循环：

| 防线维度 | 硬边界配置（默认值） | 触发后行为 | 复位条件 |
| --- | --- | --- | --- |
| **1. 单轮重试上限** | 前台同 `requestId` / 后台同 `inputId` 最多自动重建 **1 次**（含 `session/load → session/new` 两阶段回退，总 spawn ≤ 2） | 停止重试，向用户/负责人返回结构化中文报错 | 新一轮请求自动重置 |
| **2. 单派工续跑总上限** | 后台单个 `assignmentId` 全生命周期因 `model_not_found` 触发的带副作用续跑最多 **2 次**，第 2 次前加 2s 退避 | 停止续跑，落盘 `failed` 报告并彻底清理 `workerSlot` | 仅新开 `assignmentId` 重新计数 |
| **3. 模型级滑动窗口熔断器** | 按 `(agentId, modelId)`：5 分钟窗口内 **≥ 2 次**「新进程确认失败」，或新进程通告的非空目录明确缺失该模型 → 进入 `OPEN`（冷却 60s，连续再败退避至 180s / 300s） | 熔断期间直接快速失败（不拉起新 `agy acp` 进程），触发一次节流 `localAgents.refresh`（最小间隔 30s），在 `LocalAgentStatus.unavailableModels` 标出该模型 | 冷却到期进入 `HALF_OPEN` 单次探测成功；或用户切换模型；或 `agent.refresh` / `agent.test` 确认模型恢复 |
| **4. 宿主主动中止豁免** | `dropBot`、`interruptFrontAnswer`、`cancelWorker`、`close()` 均先置 `closedByHost = true` 并递增 `epoch` | 分类为 `cancelled_by_host`，**零重试、不计入熔断、不写错误横幅** | 不适用 |

### 5.5 错误状态清理与可观测性增强（根治 G10、G11）

1. **成功轮次清理错误横幅（G11）**：
   - 在 `app.ts` `commitFrontTurn`（`app.ts:6954-6957`）中：当 `!outcome.aborted && !outcome.error` 且 `l.data.errors[threadId]` 存在时，**删除 `l.data.errors[threadId]`** 并在 `thread.delta` 中体现已清错，保证自愈或后续自动轮次恢复后界面立即摘除错误横幅。
2. **管道卫生与结构化诊断日志**：
   - `AgyAcpSession.spawnProcess` 补齐 `child.stdin.on("error", err => onExit(err))`，防止写入已关闭管道触发未捕获异常。
   - 在进程回收/自愈/熔断状态变更时输出单行结构化诊断日志（写入 sidecar stderr，不含任何凭据或用户消息正文）：
     ```json
     {"event":"agy.recovery","scope":"front|worker","threadOrAssignmentId":"...","modelId":"gemini-4-neon-medium","generation":3,"processAgeMs":3012450,"failureKind":"model_not_found","hasSideEffects":false,"action":"recycle_and_retry_load|recycle_and_retry_new|quarantine_no_replay|breaker_open","outcome":"recovered|failed"}
     ```
3. **反馈 Antigravity CLI（`agy`）上游的精准修复建议**：
   - 提供实测日志 `acp-server-20261202_175620-1116249.log` 关键行（15, 79, 90, 93, 451, 459-485）与 Trace `0x733db1a520588dc0`；
   - 建议上游修复三点：
     1. `model_configs` 后台 `fetchAvailableModels` 返回空表或局部错误时保留 last-known-good，不做破坏性替换；
     2. `resolve cascade config` / `construct executor` 查表命中 `unknown model key` 时，若距离上次成功刷新存在异常或键缺失，触发带限流的 singleflight 即时刷新后再判失败；
     3. 若会话当前模型枚举在刷新后确实下线，通过 ACP `session/update` 显式通知客户端并给出结构化错误码，而非在每次 prompt 上重复抛裸字符串。

---

## 6. 数据迁移、兼容性与断线重连影响分析

遵循仓库规范，明确所有持久化格式变更、旧数据迁移与断线重连语义。

### 6.1 持久化格式与旧数据迁移

| 存储对象 | 现有结构（实测） | 本方案变更 | 旧数据兼容性与迁移策略 |
| --- | --- | --- | --- |
| `Ledger.cliSessions`（`work/ledger.ts:97`） | `Record<threadId, { engine: "antigravity-cli"; sessionId: string; model: string; turnCount: number }>` | **无破坏性变更**（结构保持不变） | 零迁移；老账本直接读取。自愈阶段 2 仅在 `session/load` 明确失效时删除单条坏记录。 |
| `DurableRecords<AgyWorkerRecord>`（`connectors/self-agy/*.json`） | `{ assignmentId, brief, model, sessionId?, ref?, inputs, reports, toolLogs, cancelled, turnCount }` | 仅增加可选字段 `modelRecoveryCount?: number`、`lastRecoveredAt?: number` | 零迁移；旧记录读取时缺省视为 `0`。`pumpWorker` 续跑时动态对齐 Bot 当前 `agentConfig.model`。 |
| `SnapshotView.localAgents`（`protocol.ts:40-54`） | `LocalAgentStatus[]` | 仅增加可选字段 `modelsUpdatedAt?: number`、`catalogDegraded?: boolean`、`unavailableModels?: string[]` | 前后端完全向后兼容；旧桌面端/移动端忽略未知可选字段，新桌面端按可选字段渲染失效标识。 |
| `models.json` | 已在 `ModelSettings.open` 自动迁移旧 `antigravity-cli` 条目 | 不改动 | 无影响。 |

### 6.2 断线重连、Sidecar 重启与多机共享行为

| 场景 | 预期行为与保障 |
| --- | --- |
| **桌面端与 Sidecar 断线重连** | 重连后 Sidecar 推送最新 `snapshot`，包含更新后的 `localAgents`（含 `models`、`unavailableModels`、`catalogDegraded`）以及 `errors` 清理状态；若断线期间后台自愈正在进行，`thread.delta` / `work.updated` 继续正常同步。 |
| **Sidecar 进程重启 / 崩溃恢复** | 1. 内存态熔断器清零，启动时执行一次 `localAgents.refresh` 拉取最新目录；<br>2. 前台 `cliSessions` 通过 `session/load` 恢复，若原会话已失效或绑定坏模型则自动走 2 阶段回退；<br>3. 后台 `self` worker 由 `assignmentTask` 调用 `reattachWorker`，优先读取 Bot 最新模型并以干净进程 `session/load` 恢复（若原 `running` 输入被中断，保持现有核对现场恢复输入逻辑，且受自愈引擎保护）。 |
| **多机共享（Owner / Guest）与 Bot 迁移** | `cliSessions` 为本机专属不随迁移包传输，迁入新主机后新主机自动以 `created_fresh` + `recentContext` 起新会话；`bot.agentConfig` 随 Bot 配置迁移，若目标主机未安装 `agy` 或目标账号无对应模型权限，首次执行通过 `advertisedModels` 校验 + 熔断快速给出明确中文提示，不会陷入无限重启。 |

---

## 7. 分阶段实施计划与验收方案

遵循 **Sequence Work into Verifiable Units（拆成可验证单元）** 与 **Prove It Works（证明它能用）**，后续进入编码阶段时按以下 5 个独立可验证阶段推进（当前仅输出方案，待确认后再逐阶段实施）：

### 阶段依赖总览

```mermaid
flowchart LR
    P0["Phase 0: 隔离原型探测 agy ACP 响应字段"] --> P1["Phase 1: 目录防呆与 agy-cli 报错修复"]
    P0 --> P2["Phase 2: AgyAcpSession 状态机、openMode 与预热治理"]
    P1 --> P3["Phase 3: 前后台副作用感知自愈 + 熔断器 + Worker 模型同步"]
    P2 --> P3
    P3 --> P4["Phase 4: 桌面 UI 失效模型标识、TTL 自动刷新与全量验收"]
```

### Phase 0：真实 `agy acp` 协议字段快速原型核对（已完成，实测）
- **依赖**：无。
- **探测对象**：本机 `agy 1.5.22`（Antigravity ACP Server `1.5.22`），在独立临时目录 `deepbot-agy-phase0-*` 中隔离运行 `agy models` 及两轮 `agy acp --include-default-customizations=false`。
- **实测结论**：
  1. **`agy models` 输出格式**：管道模式下 `stderr` 输出 `Fetching available models...\n`，`stdout` 为 `<modelId>\t<Display Name>\n`（20 个具体模型，不含 `default`）。
  2. **`session/new` 与 `session/load` 通告字段**：两者返回体完全一致，均包含：
     - `result.models.availableModels`: `Array<{ modelId: string; name: string }>`（20 个完整具体 `modelId`，与 `agy models` 一一对应）；
     - `result.models.currentModelId`: `string`（实测 `"gemini-4-neon-high"`）；
     - `result.configOptions`: `Array<{ id: "model" | "thought_level" | "mode", currentValue, options }>`，注意其中 `id === "model"` 的 `options[].value` **仅为 8 个模型族名**（如 `"gemini-4-neon"`），不含思考等级后缀，不能用于校验 `session/set_model` 的具体 `modelId`。
  3. **错误码与报错文案**：
     - `session/set_model` 传入不存在模型 ID：返回 `{ code: -32602, message: "Unknown model ID: <modelId>" }`；
     - `session/set_model` 传入 `"default"`：同样返回 `{ code: -32602, message: "Unknown model ID: default" }`，确认 `"default"` 仅是 DeepBot 内部占位值，切回默认时必须切至 `serverDefaultModelId` 或重建进程；
     - `session/load` 传入不存在的 `sessionId`：返回 `{ code: -32002, message: "Session not found: <sessionId>" }`。
  4. **`session/update` 模型变更帧**：调用合法 `session/set_model` 后，服务端推送 `sessionUpdate: "config_option_update"`，附带更新后的 `configOptions` 数组（含 `model` 与 `thought_level` 的 `currentValue` 与 `options`）；另伴随 `available_commands_update` 与 `usage_update` 通知帧。
- **验收标准**：已消除全部「待原型验证」项，并同步修正第 4.1 节错误分类规则与第 5.1 节解析/切回设计。

### Phase 1：模型目录防呆与 `agy-cli` / `local-agents` 加固（已完成）
- **依赖**：Phase 0。
- **涉及文件**：`packages/agent/src/runtime/agy-cli.ts`、`packages/agent/src/runtime/local-agents.ts`、`packages/agent/src/protocol.ts`、`packages/agent/src/wire.ts`、`packages/agent/test/fixtures/agy-cli.mjs`、`packages/agent/test/antigravity.test.ts`。
- **关键改动**：
  - [x] `listAgyModels` 清理 ANSI/spinner 并支持识别空列表退化；
  - [x] `LocalAgentRegistry` 实现 last-known-good 保护、`modelsUpdatedAt` / `catalogDegraded` / `unavailableModels` 与 `observeLiveCatalog`；
  - [x] 修复 `testAgyConnection` 报错优先级（RPC 优先于普通 `stderr`）及 `classifyAgyFailure` 的 `model_not_found` 提示。
- **验证方式**：
  - [x] 单元测试：在 `agy-cli.mjs` 注入空模型响应、ANSI/spinner 输出与 `stderrStartupNoise` + `rejectSetModel`，断言空刷不清空既有模型目录、`agent.test` 精准报模型不可用；
  - [x] 离线检查：`pnpm --silent verify test agent-types agent` 全绿；
  - [x] 性能：`n/a: 仅涉及控制面低频刷新与连接探测，不引入额外子进程调用`。

### Phase 2：`AgyAcpSession` 状态机、`openMode` 修正与预热/竞态治理（已完成）
- **依赖**：Phase 0。
- **涉及文件**：`packages/agent/src/runtime/agy-runtime.ts`、`packages/agent/src/runtime/app.ts`、`packages/agent/test/fixtures/agy-cli.mjs`、`packages/agent/test/antigravity.test.ts`。
- **关键改动**：
  - [x] 引入 `AgyRpcError`、`AgySessionHealth`、`AgyOpenMode`、`generation`、`spawnedAt`、`closedByHost` 及 `child.stdin.on("error")`；
  - [x] 解析 `session/new|load` 通告模型并做前置校验 + 修正 `default` 模型切回；
  - [x] 修复 `ensureOpen` 在 `reused_live` 下误置 `resumed: false` 导致的契约重复注入（G2）；
  - [x] `warmFront` 增加 300ms 防抖、`frontEpochs` 竞态隔离与失败原子销毁；`startWorker` 失败原子销毁；
  - [x] 实现前台轮间空闲软轮换（`FRONT_MAX_PROCESS_AGE_MS`，可注入测试值）；
  - [x] `commitFrontTurn` 成功轮次自动清除 `l.data.errors[threadId]`。
- **验证方式**：
  - [x] 单元测试：断言第 2 轮对话及多轮后台分身不再重复注入系统契约；连续 3 次快速 `bot.upsert` 只触发 1 次预热且无僵尸进程；`dropBot` 中断在途预热不写脏 `cliSessions`；预热与 `startWorker` `set_model` 失败后 slot 归零；超软寿命空闲后下轮自动换代并保留 `sessionId`；成功轮次清除旧 `errors[threadId]`；
  - [x] 离线检查：`pnpm --silent verify test agent-types agent` 全绿；
  - [x] 性能：基线为现状连续切模型触发 3 次冷启（实测 ~10.5s 累计）；改动后 300ms 窗口内连续切换合并为 1 次冷启（实测 1 次 spawn），常规命中长驻轮次开销增加 < 1ms。

### Phase 3：前后台副作用感知自愈引擎、熔断器与 Worker 动态模型同步（已完成）
- **依赖**：Phase 1、Phase 2。
- **涉及文件**：`packages/agent/src/runtime/agy-runtime.ts`、`packages/agent/src/runtime/agy-cli.ts`、`packages/agent/src/runtime/bridge-mcp.ts`、`packages/agent/src/runtime/local-agents.ts`、`packages/agent/src/bot/self.ts`、`packages/agent/src/runtime/app.ts`、`packages/agent/test/fixtures/agy-cli.mjs`、`packages/agent/test/antigravity.test.ts`。
- **关键改动**：
  - [x] 实现 `AgyFailureKind` 分类器与 `AgyModelBreaker`（`(agentId, modelId)` 滑动窗口熔断 + 冷却退避 + 节流刷新目录 + `unavailableModels` 同步）；
  - [x] 前台 `enqueueFrontTurn` 实现二分自愈：零副作用（重建 `session/load` → 回退 `session/new`）与带副作用（严禁重放，立即销毁毒化进程 + 诚实提示，`terminatedByTool` 静默回收）；
  - [x] 后台 `pumpWorker` 实现零副作用重建重试 + 中途带副作用限额核对续跑（上限 2 次）+ `pumpingWorkers` 并发隔离与失败强制释放 `workerSlot`；
  - [x] `SelfWorker` / `AgyRuntime` 动态读取 Bot 最新 `agentConfig.model` 并补齐 `bot.upsert` 目录校验边界。
- **验证方式**：
  - [x] 单元测试（在 `agy-cli.mjs` 完整模拟事故现场的 6 类故障注入）：
    1. **零副作用缓存毒化**：模拟老进程 `session/prompt` 报 `failed to construct executor: unknown model key MODEL_PLACEHOLDER_M533: model not found`，断言自动 kill 旧进程、新进程 `session/load` 恢复原 `sessionId`、首轮即无感成功且用户无错误横幅；
    2. **旧会话损坏回退**：模拟 `session/load` 也报 `model not found`，断言自动清 `cliSessions` 并以 `session/new + recentContext` 成功；
    3. **复现 `18:46:30` 带副作用中途毒化**：模拟 `work_start` 执行完成后同轮报 `generating and executing: unknown model key ...`，断言**绝不重复创建第 2 个 work**、毒化进程立即被杀、下一轮发言自动启新进程恢复正常；
    4. **模型真实下线防死循环**：模拟新旧进程均报 `model not found`，断言单轮仅重建 1 次即停手，连续 2 轮触发熔断后第 3 轮**0 次 spawn** 秒级返回可操作提示，并联动刷新 `localAgents`；
    5. **后台 Worker 零副作用 & 中途毒化自愈**：模拟 Worker 工具执行前毒化直接重试成功；模拟写入部分文件后毒化，断言不重放原输入而是发送核对现场续跑指令并最终交付，超预算（2 次）后干净失败且无僵尸进程；
    6. **Worker 动态模型同步 & 宿主主动停止豁免**：模拟受阻后切换 Bot 模型再 `work_send` 生效新模型；模拟 `dropBot` / `cancelWorker` / `interruptFrontAnswer` 期间打断不触发任何重试或熔断。
  - [x] 离线检查：`pnpm --silent verify test agent-types agent` 全绿；
  - [x] 性能：零副作用自愈恢复耗时 ≤ 1 次冷启（~3.6s）+ 单次推理，对比现状「永久卡死直至人工干预」；熔断状态下失败响应延迟 < 20ms（0 子进程开销）。

### Phase 4：桌面端失效模型标识、自动刷新 TTL 与端到端原生验收（已完成）
- **依赖**：Phase 3。
- **涉及文件**：`apps/desktop/ui/components/BotModelSelector.tsx`、`apps/desktop/ui/state/local-agents.ts`、`apps/desktop/ui/state/runtime.ts`、`apps/desktop/ui/features/bot-info/BotConfiguration.tsx`、`apps/desktop/ui/features/create-bot/CreateBotDialog.tsx`、`apps/desktop/ui/features/settings/sections/AgentSettings.tsx`、`apps/desktop/FixtureApp.tsx`、`apps/desktop/tests/shell.test.tsx`。
- **关键改动**：
  - [x] `local-agents.ts` 改为带 10 分钟成功 TTL 与 15 秒失败重试退避的自动刷新机制，并与 `runtime.ts` 的 `local-agent.result` / `snapshot` 同步；
  - [x] `BotModelSelector.tsx` 与 `AgentSettings.tsx` 为已下线/熔断不可用及降级模型展示 `（当前不可用）` 标识、轻提示与一键「刷新模型」入口；
  - [x] 补齐 `shell.test.tsx` 与隔离原生 GTK 改前/改后实测验证。
- **验证方式**：
  - [x] 单元测试：`apps/desktop/tests/shell.test.tsx` 覆盖失效模型展示、降级提示、刷新恢复与 TTL 策略；
  - [x] 原生实测：在隔离原生 GTK 实例核验「失效模型标识 → 刷新模型 → 切换可用模型正常对话」交互，采集改前改后原生截图证据，并通过 `pnpm --silent verify quick`；
  - [x] 性能：`n/a: UI 状态派生仅基于已有 signal 列表 O(n)（n≈20）过滤，无额外重渲染开销`。

---

## 8. 总结：落地后对用户的直接变化

1. **偶发缓存毒化不再卡死**：即使长驻 `agy acp` 进程再次撞上上游 5 分钟后台刷新毒化，零副作用轮次会在数秒内无感重建并续接上下文完成回复；中途已执行工具后报错则立即清理毒化进程并保底不重复派工，下一句即可正常对话，无需再靠「临时切别的模型」绕过。
2. **模型真下线不再反复空转**：通过 `advertisedModels` 校验、last-known-good 目录保护与模型级熔断器，快速给出可操作提示并在配置页标出不可用模型，杜绝进程风暴和死循环。
3. **前后台与预热全链路闭环**：顺带根除实测发现的每轮重复注入系统契约、预热失败泄漏僵尸进程、连续切模型连环冷启、后台 Worker 冻结旧模型及成功轮次不消错误横幅等 11 项隐蔽缺陷。
