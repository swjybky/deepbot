# DeepBot Antigravity（agy）前台上下文纯净、轻量、高速化架构设计方案

> 状态：方案 C 全阶段（Phase 0–Phase 4）已落地并完成单测、30 轮压测与本机真实 `agy 1.5.22` 隔离实测验收
> 适用范围：DeepBot 前台对话引擎使用本机 Antigravity CLI（`agy`）时的上下文组织、状态注入、会话轮换、恢复与预热全链路（严格限定前台对话层，不改变后台 `self` Worker 的长轨迹执行语义）
> 底座依赖：基于已落地的 `agy` 模型生命周期与自愈底座（`20fd06f` Phase 0、`c8f744d` Phase 1、`1c72af9` Phase 2、`a539c23` Phase 3 及 Phase 4 桌面端防呆），与现有状态机、熔断器、预热竞态治理零冲突
> 事实标签约定：直接来自本机 `agy 1.5.22` 隔离探针或仓库最新源码的结论标为 **实测**；基于实测值按线性/模型推演的结论标为 **推断**；需在 Phase 0 实施前用 10 秒探针最后确认的协议边界标为 **待核验**。

---

## 1. 背景与核心目标

Antigravity CLI（`agy`）天生面向长周期代码工程与项目管理，其上下文窗口高达 **1M tokens**（实测 `usage_update.size = 1,048,576`），内部自动压缩触发极晚。而 DeepBot 的**前台对话层**定位截然不同：前台职责是「快速响应、短轮对话、派活（`work_start`）、验收（`work_review`）、维护记忆与规矩」，长耗时重任务一律交给后台分身 `self` 或外部执行器。

当前把 `agy` 直接当作无限续写的单长会话承载前台对话，导致三个叠加痛点：
1. **上下文越聊越臃肿**：单 Bot 永久绑定同一个 `cliSessions[threadId].sessionId`，几十上百轮旧对话、反复粘贴的动态状态、一次性的验收证据无限堆积。
2. **响应越来越慢且费用/配额浪费严重**：单轮有效用户输入往往只有几十 token，却要拖着十几万 token 的陈旧历史做 prefill，同时触发长上下文注意力稀释，指令遵循变差。
3. **15 分钟空闲回收与 30 分钟进程软轮换放大冷启体验波动**：重启 `agy acp` 进程固定消耗 3.25–3.57 秒，且当前通过 `session/load` 全量回放历史帧，而 DeepBot 收到后全部丢弃。

**设计目标**：在不破坏前台短程对话连贯性、核心记忆（`memory_set`）、事项看板与验收闭环（`work_detail` / `work_review`）及按需查历史（`history_search`）的前提下，将前台稳态上下文水位锁死在轻量上界（相对 30 轮长会话压减 **82%–89%**），将日常轮次非缓存新增输入压缩至几百 tokens，并把会话轮换协议开销控制在 **15 ms 以内（零进程冷启）**。

---

## 2. 现状根因全景分析与协议实测数据

### 2.1 本机 `agy 1.5.22` 隔离探针实测数据（Explain the Number）

在独立 `/tmp` 空目录执行隔离 ACP 探针（不触碰 `~/.deepbot`，使用 `agy acp --include-default-customizations=false` 与本地回环模拟 28 工具 HTTP MCP 服务），获得以下关键**实测**基线：

| 探测项 | 实测结果 | 对架构决策的直接影响 |
| --- | --- | --- |
| 进程首次冷启（`initialize` + 首次 `session/new` 或 `session/resume`） | `initialize`: **69–71 ms**；首次 `session/new` / `session/resume`: **3,246–3,569 ms**（含 OAuth + `loadCodeAssist` + `fetchAvailableModels`） | 进程级重启代价高昂（~3.5 秒），**会话轮换必须与进程重启彻底解耦**。 |
| **同热进程内**切换全新会话（`session/close` + `session/new` + `session/set_model`） | `session/close`: **1 ms**；`session/new`（带 28-tool HTTP MCP）: **6–8 ms**（`mcpInitDelta = 0`、`mcpToolsListDelta = 0`）；`session/set_model`: **0 ms** | **颠覆性发现**：在同一热进程内换一个绝对干净的新 session，总协议开销仅 **~7–9 ms**，无需杀进程冷启。 |
| 原生系统提示追加能力（`_meta.antigravity.systemPrompt.append`） | `initialize` 明确通告 `_meta.antigravity.systemPrompt.append: true`；在 `session/new` 传入 **实测生效**；在 `session/resume` 不传时 **自动保留**、传入新值时 **实时覆盖生效**；在 `session/prompt` 传入 **不生效** | `frontSystemContract` 可直接走原生系统提示通道，不再污染首条 user message；且会话内保持静态以守护 Prompt Cache 前缀。 |
| 原生上下文水位推送（`usage_update`） | 每轮 `session/prompt` 后自动推送 `{ sessionUpdate: "usage_update", used, size }`，其中 `size = 1,048,576`（1M） | DeepBot 无需纯靠盲猜估算，可直接订阅真实 token 水位触发精准轮换。 |
| 基础固定 token 占用 | 空 session（0 MCP tools）: **10,743 tokens**；挂载模拟 28 个 HTTP MCP tools 后: **16,196 tokens**（+5,453 tokens） | DeepBot 真实前台共挂载 **30 个 HTTP MCP 工具**（25 `frontBridge` + 3 `workingBridge` + 2 `connectorBridge`）+ ~3,700 字 `frontSystemContract`，**推断**单 session 固定基线 `B_base ≈ 19,000–21,000 tokens`。 |
| 文本增长斜率（无压缩验证） | 连续 3 轮各发 6,380 字符中文块，`used` 严格线性增长：`16,196 → 19,828 → 23,460 → 27,092`（每轮精准 **+3,632 tokens**，约 **0.57 token/中文字符**；JSON 混合约 **0.49 token/char**）；同进程 `close + new` 后瞬间归零回 **16,211 tokens** | 证实 1M 窗口下 `agy` 前台几乎永不自动压缩，单轮大载荷永久驻留；热轮换可毫秒级归零回收。 |
| `session/resume` vs `session/load` | `initialize` 宣称 `sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} }`；同进程 `session/resume`: **1 ms、`replayFrames = 0`**，完整返回 `models`（20 个）与 `configOptions`；同进程 `session/load`: 4 ms、`replayFrames = 8`（随历史轮次线性增长）；不支持 `session/compact` / `session/fork`（均返回 `-32601`） | 用 `session/resume` 替代 `session/load` 可彻底消除无意义的历史回放帧（当前 `agy-runtime.ts:973` 全部丢弃），同时保留模型目录通告。 |

### 2.2 源码逐条核实：前台上下文膨胀与变慢的 6 大根源（全部实测）

对照最新源码 `packages/agent/src/runtime/agy-runtime.ts`、`packages/agent/src/runtime/app.ts`、`packages/agent/src/bot/tools.ts`、`packages/agent/src/work/ledger.ts` 逐条核实：

| 根源编号 | 源码位置 | 现状机制（实测） | 膨胀/延迟后果 |
| --- | --- | --- | --- |
| **R1：长会话永久续写、永不主动轮换** | `app.ts:6797-6831`、`agy-runtime.ts:1500-1507, 1624-1640`、`ledger.ts:97` | `l.cliSessions[threadId]` 永久绑定单个 `sessionId` 无限累加 `turnCount`。仅在切模型、删技能或旧会话报错损坏时清零。Phase 2 引入的 `FRONT_MAX_PROCESS_AGE_MS`（30 min）软轮换和 `FRONT_IDLE_MS`（15 min）空闲回收**只杀进程，刻意保留 `cliSessions[threadId]`**，下轮继续把越来越肥的旧会话加载回来。 | 上下文在 1M 窗口内无限单调递增，历史噪声永不清理，长聊后注意力退化、首字推理变慢。 |
| **R2：`renderFrontDynamicState` 每轮全量塞进 user 历史（$O(N^2)$ 堆积）** | `app.ts:5068`、`bot/tools.ts:208-262, 1041-1050`、`agy-runtime.ts:1648` | Pi Durable 模式通过 `section("deepbot_state")` 动态替换 system prompt 段落，**绝不写入对话历史**。而 `agy` 模式每轮执行 `preambleParts.push("当前 Bot 状态：\n" + input.dynamicState)`，把完整 `memories`（含 `botId`/`sourceMessageIds`/`createdAt`）、`folders`、`enabledSkills`、`dispatchers`（含 `herdrAgents` 全量 `models` 列表）、`toolConnectors`（含全量 `tools` 列表）、`rules`（含恒真字段）、`teams`、`collaborators` 作为普通文本**每轮永久追加**进 trajectory。 | 典型活跃 Bot 单次 `dynamicState` 约 3,000–8,000 字符（~1,600–4,200 tokens）。聊 30 轮仅重复状态就堆积 **48k–126k tokens**，且每次都要重新参与上下文注意力计算。 |
| **R3：`turnText` 每轮无条件重复塞入 `board` 与 `recentEnded`** | `app.ts:4998-5048` | 每轮无论用户是闲聊还是查任务，都固定拼入 `当前事项看板：${JSON.stringify(board)}`（空时也拼 `[]`）以及最多 5 条 `近期已结束事项：${JSON.stringify(recentEnded)}`（含 `id/title/outcome/folder/updatedAt`）。 | 20 轮纯聊天里完全相同的 5 条旧事项 JSON 被反复塞进历史 20 次（约 15k–25k 字符纯重复）。 |
| **R4：前台重型工具载荷永久滞留** | `bot/tools.ts:384-412, 874-969, 1005-1024`、`working-tools.ts:23-34`、`app.ts:6703-6724` | 一次事项验收调用 `work_detail`（含 `executionLog` 最多 40 条 × 8,000 字 + `reports` + `artifacts`）+ `read_file`（最多 400–2,000 行）+ `skill_read`（400–800 行），单轮即可灌入 **15,000–60,000 tokens**。验收完成后这些一次性证据不再需要，但在不轮换的长会话里永久拖拽后续几十轮聊天。 | 哪怕只聊 5 轮，只要夹杂 2 次代码验收，上下文立刻飙升至 80k–150k+ tokens。 |
| **R5：15 分钟空闲回收后的冷启延迟与 `session/load` 冗余回放** | `agy-runtime.ts:386-387, 617-630, 973, 1945-1952`、`app.ts:2134, 2993` | 闲置 15 分钟或软轮换 30 分钟后销毁进程，下次发消息必须冷启（实测 3.25–3.57 秒），且 `chat.send` 仅能借助 `debounceMs`（默认 1,200 ms）减去 300 ms 预热防抖抢跑 ~900 ms；同时恢复时调 `session/load` 迫使服务端把全部历史逐帧回放，而 DeepBot 在 `agy-runtime.ts:973` 以 `if (this.loading) return;` 全数丢弃。 | 空闲后首句体感卡顿 3–5 秒；历史越长，`session/load` 序列化、stdout 管道传输与 JSON 解析开销越重。 |
| **R6：系统契约占 user 通道且固定工具基线偏重** | `app.ts:206-207, 6769-6790`、`agy-runtime.ts:1642-1647` | `frontSystemContract`（`FRONT_INSTRUCTIONS` 3,089 字 + `CHAT_FILE_INSTRUCTIONS` 130 字 + 工具约定 ~450 字 ≈ 3,700 字）未利用 `agy 1.5.22` 原生 `_meta.antigravity.systemPrompt.append`，而是塞在首条 user message 中；且 `FRONT_INSTRUCTIONS` 混有仅 Pi 模式使用的 `codemode` 说明。 | 弱化了系统指令权重，并使首条 user message 体积额外膨胀 ~2,000 tokens。 |

---

## 3. 候选架构方案多维对比（Exhaust the Design Space）

遵循 **Exhaust the Design Space（穷尽设计空间）**、**Redesign from First Principles（从第一性原理重设计）** 与 **Experience First（体验优先）**，对比三条差异鲜明的架构路线。

### 3.1 候选方案定义

- **方案 A：长会话保留 + 仅做状态去重与 `session/resume`（增量止血派）**
  - 仍永久绑定单 `sessionId` 不轮换；仅把 `frontSystemContract` 挪入 `systemPrompt.append`，把 `renderFrontDynamicState` 改为按指纹增量发送，把 `session/load` 替换为 `session/resume`。
- **方案 B：热进程 + 每轮无状态纯净填入（超短单轮派）**
  - 保留长驻热 `agy acp` 进程（免 3.5 秒冷启），但**每一轮**都执行 `session/close(old)` + `session/new()`（实测 ~8 ms），每轮把 `frontSystemContract` 放入 `systemPrompt.append`，把最新 `dynamicState` + 最近 6–8 条聊天文本 + 看板 + 本轮事件一次性纯净填入单轮 prompt。
- **方案 C（推荐）：分层增量注入 + 有界轻量热窗口 + 同进程毫秒级主动轮换 + 确定性交接包**
  - 利用实测全部四项协议能力（`systemPrompt.append`、`usage_update`、`session/close` + `session/new` 仅 ~8 ms、`session/resume` 零回放）：
    1. **三层严格分离**：静态契约走 `systemPrompt.append` 永不变（锁稳 Prompt Cache 前缀）；动态状态切片瘦身 + 指纹增量发送（日常 90%+ 轮次 0 字节）；看板与 `recentEnded` 同步去重。
    2. **有界热窗口 + 双阈值热轮换**：单 session 允许自然延续 **最多 10 轮** 且 **增量 token（`used - baseTokens`）≤ 18,000**（绝对水位 ≤ 45,000）；超限、冷场超 30 分钟或大验收收尾后，在**轮间空闲安全边界**于同一热进程内花 **~8 ms** 执行 `session/close` + `session/new` 切换干净窗口。
    3. **零 LLM 阻塞的确定性交接包（Handoff Packet）**：轮换时不额外调 LLM 做摘要（0 ms 额外推理延迟、0 幻觉），直接从 `Ledger` 确定性拼装 ≤ 4,000 字符的紧凑交接包（近期 6–8 条带 `msgId`/`workId` 对话滑窗 + 活跃事项/提问 + 最近派活对象 + `history_search` 显式引导）。

### 3.2 多维对比矩阵

| 评估维度 | 现状（As-Is） | 方案 A（长会话 + 仅去重） | 方案 B（每轮无状态新建） | **方案 C（分层增量 + 有界热窗口 + 热轮换，推荐）** |
| --- | --- | --- | --- | --- |
| **第 30 轮稳态上下文水位（含 5 次验收，推断）** | **~210,000 tokens**（100 轮 > 500k） | **~120,000 tokens**（验收证据与对话仍无限累积） | **~24,500 tokens**（绝对下限） | **~22,000–38,000 tokens**（**压减 82%–89%**，永不无限增长） |
| **日常连续聊天的单轮非缓存新增输入（推断）** | ~3,500 tokens/轮 | ~300 tokens/轮 | ~4,000 tokens/轮（每轮重灌状态+滑窗） | **~150–400 tokens/轮**（增量状态 0 字节 + Prompt Cache 极高命中） |
| **Prompt Cache 前缀复用率** | 中（每轮尾增但历史过肥） | 高（但长上下文注意力衰减） | **低**（每轮换 session 重灌动态前缀） | **极高**（窗口内 10 轮前缀严格不变，仅轮换时重置一次） |
| **单次轮换协议开销（实测）** | 无轮换 | 无轮换 | 每轮 +8 ms（且每轮多写 1 份磁盘会话） | **仅每 ~10 轮或大验收后一次 ~8 ms**（且可在轮间空闲预换，体感 **0 ms**） |
| **短程工具证据连贯性（读文件/验收追问）** | 好 | 好 | **差**：上轮刚读的 `read_file`/`work_detail` 证据下轮即丢，追问被迫重调工具 | **优**：热窗口内完整保留近期工具证据，仅在安全轮间/交付收尾后清理 |
| **跨轮交互（停止二次确认、「用它再跑一遍」）** | 好 | 好 | 中（全靠文本滑窗截断，长句易丢细节） | **优**：热窗口内原生延续 + 跨窗时交接包显式保留锚点与待确认延迟护栏 |
| **15 分钟空闲重启恢复开销** | ~3.5s 冷启 + `session/load` 全量回放 | ~3.5s 冷启 + `session/resume` 0 回放 | ~3.5s 冷启 + `session/new` 0 回放 | **热窗口内 `session/resume` 0 回放；冷场/超限直接 `session/new` + 预热协同** |
| **实现复杂度与改动面** | 基准 | 低 | 低（但体验回退明显） | **中等且收敛**：核心变更集中在 `agy-runtime.ts`、`app.ts`、`bot/tools.ts` |

### 3.3 量化收益建模（30 轮与 100 轮典型活跃前台会话，推断）

建模基准（结合第 2.1 节实测斜率与基线）：
- 固定基线 `B_base`（`agy` 10,743 + 30 MCP tools ~7,000 + `frontSystemContract` ~2,000）≈ **20,000 tokens**；
- 现状单轮 `dynamicState` + `recentEnded` 重复注入 ≈ **3,000 tokens**；
- 普通问答每轮净增（用户消息 + Bot 回复）≈ **400 tokens**；
- 每 6 轮发生 1 次事项验收（`work_detail` + `read_file` + `work_review`），单次净增 ≈ **18,000 tokens**；
- 方案 C 交接包 + 首轮瘦身动态状态 ≈ **2,400 tokens**。

| 指标 | 现状（As-Is） | 方案 B（每轮无状态） | **方案 C（推荐）** | 方案 C 相对现状改善 |
| --- | --- | --- | --- | --- |
| **第 30 轮瞬时上下文体积** | ~210,000 tokens | ~24,500 tokens | **~22,400–38,000 tokens**（验收后立刻归零至 ~22,400） | **↓ 82%–89%** |
| **第 100 轮瞬时上下文体积** | ~680,000 tokens | ~24,500 tokens | **~22,400–38,000 tokens**（恒定有界） | **↓ 94%–97%** |
| **30 轮累计总输入 tokens（估算）** | ~3,450,000 tokens | ~735,000 tokens（非缓存比例高） | **~760,000 tokens（其中 ~85% 可命中 Prompt Cache）** | **↓ ~78% 总量，非缓存 prefill 压减更显著** |
| **15 分钟后首轮协议回放帧数** | 60–300+ 帧（全量丢弃） | 0 帧 | **0 帧**（`session/resume` 或冷场 `session/new`） | **↓ 100%** |
| **轮换引入的额外阻塞延迟** | 0 ms（但不轮换导致推理越来越慢） | ~8 ms/轮 + 重 prefill 抖动 | **0 ms（轮间空闲预换）或 < 15 ms（同步热轮换）** | 零冷启、零额外 LLM 摘要耗时 |

### 3.4 选型结论与指导原则

**选定方案 C**。关键原则取舍：
- **Attack the Premise（攻击前提）**：通过探针实测打破「轮换新 session = 重启 3.5 秒 `agy` 进程」与「无法得知真实 token 水位」两个错误前提，解锁了 8 ms 同进程热轮换 + `usage_update` 精准控水。
- **Experience First（体验优先）**：放弃方案 B 的每轮清空（避免刚看完证据一追问就失忆），也放弃同步 LLM 摘要（避免轮换轮凭空卡 3–6 秒）。
- **Laziness Protocol（偷懒协议）**：不引入额外数据库、不引入前台后台双 LLM 同步摘要链，全部状态复用现有 `Ledger.cliSessions`（向后兼容可选字段）与 `fingerprint()`。
- **Model the Domain（为领域建模）**：把上下文预算、切片指纹、轮换条件、交接包全部显式类型化，消灭散落的字符串拼接和隐式状态。

---

## 4. 推荐方案（方案 C）详细架构设计

### 4.1 整体数据流与三层上下文模型

```mermaid
flowchart TD
    U["用户消息 / 后台汇报 / 例行唤醒"] --> A["app.ts 前台调度 (tick)"]
    A --> B["计算 FrontDynamicStateSections 切片与 fingerprint"]
    A --> C["组装精简 turnText (看板与 recentEnded 去重)"]
    B --> D["AgyRuntime.enqueueFrontTurn"]
    C --> D
    D --> E{"检查 FrontContextBudget & 安全护栏"}
    E -- "需轮换 且 热进程健康" --> F["同进程毫秒级热轮换 (~8ms): session/close -> session/new(_meta.systemPrompt) -> set_model"]
    E -- "需轮换 且 进程未启/超30m" --> G["冷启新进程: session/new(_meta.systemPrompt) -> set_model"]
    E -- "窗口健康 且 热进程存活" --> H["reused_live (0ms)"]
    E -- "窗口健康 且 进程未启" --> I["冷启新进程: session/resume (0回放, 失败回退 load/new) -> set_model"]
    F --> J["拼装 HandoffPacket + 首轮基线切片 + turnText"]
    G --> J
    H --> K["计算 stateHashes Diff: 仅拼入变更切片 (日常为0字节) + turnText"]
    I --> K
    J --> L["slot.acp.prompt -> 订阅 usage_update.used"]
    K --> L
    L --> M{"本轮成功且未打断?"}
    M -- 是 --> N["事务性提交 cliSessions: 更新 turnCount / lastUsedTokens / stateHashes / rotationPending"]
    M -- 否 --> O["不更新 stateHashes (下轮自动重发变更), 走 Phase 3 副作用感知自愈"]
    N --> P{"空闲且 rotationPending === true?"}
    P -- 是 --> Q["轮间空闲后台预换 (~8ms), 下轮零延迟开跑"]
    P -- 否 --> R["scheduleFrontIdle (15min)"]
```

### 4.2 核心领域模型与持久化扩展（Foundational Thinking）

#### 1. `AgyCapabilities`（`initialize` 能力协商）
在 `AgyAcpSession` 中保存 `initialize` 响应的协议能力，确保对旧版 `agy` 及离线单测 `agy-cli.mjs` 100% 向后兼容：

```ts
export type AgyProtocolCapabilities = {
  supportsSystemPromptAppend: boolean; // agentCapabilities._meta?.antigravity?.systemPrompt?.append === true
  supportsSessionResume: boolean;      // Boolean(agentCapabilities.sessionCapabilities?.resume)
  supportsSessionClose: boolean;       // Boolean(agentCapabilities.sessionCapabilities?.close)
};
```

#### 2. `FrontDynamicStateSections`（切片化与无损瘦身）
将 `packages/agent/src/bot/tools.ts` 中的 `renderFrontDynamicState` 拆分为结构化渲染器，保留现有 `renderFrontDynamicState()` 供 Pi Durable 的 `section("deepbot_state")` 调用（或共享瘦身逻辑），并为 `agy` 侧输出独立切片：

```ts
export type FrontStateSectionKey =
  | "memories"
  | "folders"
  | "enabledSkills"
  | "dispatchers"
  | "toolConnectors"
  | "rules"
  | "teams"
  | "collaborators"
  | "recentEnded";

export type FrontStateSlice = {
  key: FrontStateSectionKey;
  label: string;
  /** 空值时为 ""，用于检测“从非空变为空”并下发显式清空增量 */
  content: string;
  hash: string; // fingerprint(content)
};
```

**无损瘦身规则（消除无关内部元数据，保留模型决策所需的全部语义）**：
- `memories`：仅序列化 `[{ id, text }]`（省去 `botId`、`createdAt`、`sourceMessageIds`；更新/遗忘时 `memory_set`/`memory_forget` 仅需 `id` 与文本，**预计压缩 ~45% 字节**）。
- `rules`：仅序列化 `[{ id, name, match, assignee, herdrAgent?, herdrModel?, askFirst }]`（省去恒为真的 `enabled: true`、`confirmed: true` 及 `botId`/`sourceMessageId`）。
- `enabledSkills`：保持 `[{ id, name, description }]`，空则省略。
- `dispatchers`：保留 `self` 与各派活连接器核心字段；对 `herdrAgents` 仅保留 `{ id, name, defaultModel?, models }`（若某 agent 模型列表过长可截断至摘要或按名称紧凑拼接，避免重复冗余键名）。
- `toolConnectors`：仅输出 `[{ id, name, toolNames: string[] }]`（仅传工具名数组而非完整对象，详细入参 Schema 由 `connector_list` 按需读取，**预计压缩 ~60% 字节**）。
- `recentEnded`：上限从 5 条收紧为 **3 条**（更早历史一律由 `history_search` 查），并纳入 `FrontStateSlice` 指纹增量，日常闲聊零重复注入！
- **空切片一律不在首轮输出**（无团队、无协作 Bot、无规矩时不占行）。

#### 3. `Ledger.cliSessions` 向后兼容扩展（`packages/agent/src/work/ledger.ts`）

```ts
export type CliFrontSessionRecord = {
  engine: "antigravity-cli";
  sessionId: string;
  model: string;
  turnCount: number;
  // ---- 以下均为向后兼容可选扩展字段，零迁移 ----
  /** 本 session 首轮结束后的基线 token 水位（agy base + MCP + contract） */
  baseTokens?: number;
  /** 最近一轮 usage_update.used 实测 token 水位 */
  lastUsedTokens?: number;
  /** 未收到 usage_update 时的累计文本字符估算兜底 */
  estimatedChars?: number;
  /** 最近一轮正常完成的时间戳（ms），用于冷场静音边界判断 */
  lastActiveAt?: number;
  /** 本 session 注入的 frontSystemContract 指纹（含 Bot 名、workspace、AGENTS.md 摘要哈希） */
  systemContractHash?: string;
  /** 本 session 历轮已确认送达的切片指纹表 */
  stateHashes?: Partial<Record<FrontStateSectionKey, string>>;
  /** 已达轮换阈值，等待下一个轮间安全边界执行同进程热轮换 */
  rotationPending?: boolean;
};
```

### 4.3 三层注入策略详解

#### Layer 0：静态系统契约（Session-Pinned）
- **通道选择**：
  - 当 `acp.capabilities.supportsSystemPromptAppend === true` 时：在 `session/new`（以及进程冷启后需要覆盖的 `session/resume`）的 `_meta.antigravity.systemPrompt.append` 传入 `frontSystemContract(botId)`；**绝不拼进 user prompt**。
  - 当不支持该能力（旧版 `agy` 或单测 fixture）时：沿用现有 `turnCount === 0` 时写入首条 user message preamble 的降级路径。
- **Prompt Cache 守护不变量**：同一 session 生命周期内 **不修改 `systemPrompt.append`**。若检测到 `systemContractHash` 变更（例如用户修改了 Bot 名称或 `AGENTS.md`），不覆盖旧 session 的 system prompt，而是直接触发一次同进程热轮换（~8 ms）开启新 session，让新契约干净生效。
- **文案精简**：为 `agy` 侧构建 `frontSystemContract` 时，剔除仅 Pi 模式使用的 `codemode` 描述（因为 `agy` 侧没有 `codemode` 工具，走的是 `connector_list` / `connector_call`），并合并与 `FRONT_INSTRUCTIONS` 重复的工具说明段，预计精简 ~400–600 字符。

#### Layer 1：动态状态指纹增量（Fingerprint Delta）
- **会话首轮（`openMode === "created_fresh"` 或 `turnCount === 0` 或旧记录无 `stateHashes`）**：
  - 输出 `[Bot 状态基线]`，包含全部非空切片；
  - 本轮 `session/prompt` 成功提交后，保存完整 `nextStateHashes` 到 `cliSessions[threadId]`。
- **会话后续轮次（`reused_live` / `resumed_persisted` 且已有 `stateHashes`）**：
  - 逐项对比 `slice.hash !== prevHashes[slice.key]`：
    - 若完全无变化（日常聊天 90%+ 轮次）：**不注入任何动态状态区块（0 字节）**；
    - 若某项变化且非空：仅输出 `[Bot 状态更新]` 下的变更行（例如 `- essential 记忆：[...]`)；
    - 若某项从非空变为空（例如删光了规矩或记忆）：显式输出 `- 已确认规矩：（已清空）`，防止模型沿用窗口早期的旧状态！
- **事务性提交（Make Operations Idempotent）**：`stateHashes` 仅在 `session/prompt` 正常完成（`!turn.aborted && !error`）后提交。若本轮被用户新消息打断（`interruptFrontAnswer`）或中途报错，保持旧 `stateHashes`，下一轮自动重新计算增量并补发，绝不丢失状态同步。

#### Layer 2：轮次实时工作台去冗余
改造 `app.ts:5048` 传给 `agy` 的 `turnText`：
- `当前时间`：保留精确到分钟的紧凑格式（如 `2026-12-02T20:15+08:00`）。
- `本批事件`：原样保留用户消息、后台汇报、协作消息或例行唤醒事件。
- `待答复提问（openAttentions）`：有则必发，无则省略（与现状一致）。
- `当前事项看板（board）`：
  - 若 `board` 为空且上轮已为空 → **省略整行**（仅在刚从非空变为空时提示 `当前事项看板：无进行中事项`）；
  - 若 `board` 非空 → 保留紧凑 JSON（`id, title, phase, assignee, folder, progress`），保证用户随时说「停下那个任务」时模型能精确定位。
- `近期已结束事项（recentEnded）`：从 `turnText` 移入 Layer 1 的 `FrontStateSlice` 指纹增量，平时不再每轮重复塞入。

### 4.4 有界热窗口与同进程毫秒级主动轮换（Hot Rotation）

#### 1. 预算阈值配置（支持环境变量与测试注入，复用 `resolveTimingMs` 风格）

| 阈值参数 | 推荐默认值 | 环境变量覆写 | 作用与设计依据 |
| --- | --- | --- | --- |
| `frontMaxSessionTurns` | **`10` 轮** | `DEEPBOT_AGY_FRONT_MAX_TURNS` | 防止纯短句闲聊无限累积导致指令遵循漂移；覆盖绝大多数一次多轮讨论/派活/追问周期。 |
| `frontMaxSessionDeltaTokens` | **`18,000` tokens** | `DEEPBOT_AGY_FRONT_MAX_DELTA_TOKENS` | 基于 `usage_update.used - baseTokens`；总水位牢牢锁在 ~38k–40k 内（远低于高延迟区）。 |
| `frontMaxSessionTotalTokens` | **`45,000` tokens** | `DEEPBOT_AGY_FRONT_MAX_TOTAL_TOKENS` | 绝对水位红线兜底（含工具大量返回场景）。 |
| `frontHardDeltaTokens` | **`35,000` tokens** | `DEEPBOT_AGY_FRONT_HARD_DELTA_TOKENS` | 即使存在 `openAttentions` 延迟保护也必须强制轮换的硬上限。 |
| `frontFallbackMaxChars` | **`32,000` chars** | `DEEPBOT_AGY_FRONT_MAX_CHARS` | 当 `agy` 或测试 fixture 未推送 `usage_update` 时的字符估算兜底（32k × 0.57 ≈ 18k tokens）。 |
| `frontStaleGapMs` | **`30 * 60_000`（30 min）** | `DEEPBOT_AGY_FRONT_STALE_GAP_MS` | 超过 30 分钟无交互视为新话题段；若已产生 ≥ 2 轮或 ≥ 4,000 增量 tokens，直接启干净新会话。 |
| `frontHeavyReviewDeltaTokens` | **`10,000` tokens** | `DEEPBOT_AGY_FRONT_HEAVY_REVIEW_TOKENS` | 本轮调用 `work_review(accepted: true)` 完成交付且累计增量 ≥ 10k tokens 时，标记立刻轮间清理一次性验收证据。 |

#### 2. 触发判定逻辑与安全保护护栏

```mermaid
stateDiagram-v2
    [*] --> Fresh : "session/new (~7ms)"
    Fresh --> Active : "首轮完成，记录 baseTokens & stateHashes"
    Active --> Active : "deltaTokens < 18k 且 turns < 10 且无重验收收尾"
    Active --> PendingRotate : "满足任一: deltaTokens>=18k / total>=45k / turns>=10 / 重验收交付 / systemContractHash变更"
    PendingRotate --> Deferred : "存在 openAttentions 或待停确认 且 deltaTokens < 35k"
    Deferred --> PendingRotate : "openAttentions 结清 或 达硬上限 35k"
    PendingRotate --> Rotating : "轮间空闲边界 (pendingFrontCounts === 0) 或 下轮入队前"
    Rotating --> Fresh : "热进程健康: session/close(1ms) -> session/new(7ms) -> set_model(0ms)"
    Rotating --> ColdFresh : "进程未启或超 FRONT_MAX_PROCESS_AGE_MS(30m): 重建进程 + session/new"
    ColdFresh --> Active : "首轮注入 HandoffPacket + 基线切片"
```

**关键安全保护（严防打断用户心流）**：
1. **绝不在单轮进行中轮换**：只发生在轮间空闲或下一轮开始前。
2. **未决交互延迟护栏**：若当前线程存在 `openAttentions`（例如正在等用户回答提问卡或确认规矩），或 Bot 上一条消息刚问出「已经开始了，确定要停止吗？」等待用户二次确认，且 `deltaTokens < 35,000`（未触碰硬红线），自动将轮换延后至该次交互闭环之后，确保短程追问 100% 零损耗。
3. **进程软寿命合并优化**：触发轮换时若 `slot.acp.processAgeMs() >= FRONT_MAX_PROCESS_AGE_MS`（30 分钟），直接销毁旧进程并启动新进程 `session/new`（合并 Phase 2 进程换代与本次会话轮换，避免连续折腾两次）；若进程仍年轻（< 30 分钟），则执行 **~8 ms 同进程热轮换**！
4. **熔断器联动**：若 `this.breaker.isOpen("antigravity", modelId)`，禁止轮间空闲预换，遵循 Phase 3 零 spawn 快速失败边界。

#### 3. `AgyAcpSession` 新增最小协议原语
在 `packages/agent/src/runtime/agy-runtime.ts` 的 `AgyAcpSession` 上仅新增两个内聚方法，不破坏既有状态机：
- **`rotateSession(options)`**：仅在 `this.isHealthy()` 时调用：
  1. 若 `capabilities.supportsSessionClose && this.sessionId`，异步容错调用 `session/close({ sessionId })`（1 ms，失败不阻断）；
  2. 调用 `session/new({ cwd, mcpServers, additionalDirectories, ...(supportsSystemPromptAppend && systemPromptAppend ? { _meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } } } : {}) })`（~7 ms）；
  3. 更新 `this.sessionId`、解析 `advertisedModels`、若 `targetModel !== "default"` 调用 `session/set_model`（0 ms）；
  4. 返回 `{ sessionId, openMode: "created_fresh", generation: this._generation, ... }`。
  - 若 `rotateSession` 任意 RPC 失败（如恰好撞上进程崩溃或缓存毒化），原子销毁进程，无缝交由 Phase 3 既有自愈链路重建！
- **`ensureOpen` 恢复路径升级**：
  - 当传入 `resumeSessionId` 时：若 `capabilities.supportsSessionResume`，优先调用 `session/resume`（0 回放帧，实测 1 ms，返回完整 `models` 与 `configOptions`）；若服务端返回 `-32601`（不支持）或能力表未宣称，自动回退 `session/load`。
  - 在 `onFrame` 处理 `session/update` 时新增：
    ```ts
    if (kind === "usage_update" && number(update.used)) {
      this.activeCallbacks?.onUsageUpdate?.({
        used: update.used,
        ...(number(update.size) ? { size: update.size } : {}),
      });
      return;
    }
    ```

### 4.5 零 LLM 延迟的确定性「交接包（Handoff Packet）」

当新会话以 `created_fresh` 启动（包括主动热轮换、冷场切窗、切换引擎、Sidecar 故障回退 Stage 2）时，用结构化、有界（总预算 **≤ 4,000 字符 ≈ 2,000 tokens**）的 `HandoffPacket` 替代当前粗糙的 `recentContext`（`app.ts:6800-6804`）。

```ts
export type FrontHandoffPacket = {
  /** 最近 6–8 条有效对话（保留 msgId 与 workId，支撑 memory_set / react / work_start 来源引用） */
  recentMessages: Array<{
    id: string;
    role: "用户" | "Bot";
    at: string;          // 紧凑时间（MM-DD HH:mm）
    workId?: string;
    workTitle?: string;
    replyToId?: string;
    files?: string[];
    text: string;        // 单条上限 280 字符，超长截断并标注已截断
  }>;
  /** 最近一次派活锚点，支撑跨窗后“用它再跑一遍” */
  lastDispatchAnchor?: {
    workTitle: string;
    assignee: string;
    herdrAgent?: string;
    herdrModel?: string;
    folder?: string;
  };
  /** 明确告诉模型：哪些未载入、何时查 history_search */
  hasEarlierHistory: boolean;
};
```

**拼装预算与裁剪算法（确定性、0 ms LLM 开销）**：
1. 从 `l.data.messages` 取当前 `threadId` 最近 8 条 `kind === "text"`（排除无意义空回执）；按时间正序排列。
2. 逐条截断至 280 字符；若总长度超过 3,200 字符，从最早一条开始缩减为 6 条或缩短单条至 180 字符，确保总包严格 ≤ 4,000 字符。
3. 从 `l.data.works` + `l.data.assignments` 提取最近一条已派工记录生成 `lastDispatchAnchor`（仅在存在非 `self` 或近期派工时附带，~120 字符）。
4. 头部固定一句锚点指引：
   > `[会话窗口交接摘要] 本窗口已精简重启，仅载入近期对话与当前工作态；无需重复回答旧消息。若用户提及更早讨论细节、旧决定或已结束事项，请直接调用 history_search 检索原文。`
5. **与异步滚动摘要的边界判断**：遵循 **Laziness Protocol**，首发版本**不做**额外 LLM 滚动摘要——实测 DeepBot 前台的持久事实已沉淀在 `memories`、正在推进的任务沉淀在 `works`、近期原文保留在 `HandoffPacket`、更早原文靠 `history_search` 精确查回（零幻觉、零成本）。仅在接口上预留可选字段，若上线后真实观测到高频「跨 15 轮纯文字非结构化讨论且未写记忆」痛点，再在 Phase 4 考虑纯异步空闲摘要。

---

## 5. 与现有核心能力的衔接设计

### 5.1 与记忆系统（`memory_set` / `memory_forget`）的衔接
- **零损失读写**：
  - `memories` 切片在会话首轮以精简 `{ id, text }` 注入，之后只要不变就 0 字节；
  - 当 Bot 调用 `memory_set` 或 `memory_forget`（或用户在 UI 编辑记忆）后，下轮计算 `memories` 切片指纹必然变化，立即精准下发最新记忆列表；
  - `HandoffPacket` 保留近期 6–8 条消息的真实 `messageId`，即使刚轮换完会话，用户说「把刚才那句记住」，Bot 依然有合法的 `sourceMessageIds` 调用 `memory_set`（更早消息则先 `history_search` 拿到 `messageId` 再 `memory_set`）。

### 5.2 与事项看板、派活及验收闭环的衔接
- **派活与「用它再跑一遍」**：热窗口内完整保留上下文；跨窗后 `HandoffPacket.lastDispatchAnchor` 明确保留最近一次派活对象（含 `assignee` / `herdrAgent` / `herdrModel` / `folder`），保证「用它再跑一遍」100% 命中。
- **两轮停止确认**：Bot 问「“事项标题”已经开始了，确定要停止吗？」后，延迟护栏防止该两轮之间发生非硬限轮换；即使触碰硬限轮换，该条提问在 `HandoffPacket.recentMessages` 末尾完整保留，且 `board` 包含对应 open work，用户回「确认」后可准确 `work_cancel`。
- **验收闭环（`ready` → `work_detail` → `read_file` → `work_review`）**：
  - 验收单轮内绝不切窗，模型完整读取证据、核验文件并调用 `work_review` 交付；
  - 验收通过（`work_review(accepted: true)`）且该轮使 `deltaTokens >= 10,000` 后，自动标记 `rotationPending = true`，在**本轮结束后的轮间空闲**执行 ~8 ms 热轮换，瞬间甩掉 15k–60k tokens 的一次性验收日志与源码片段，用户下一句闲聊轻装上阵！
  - 若验收不通过（`accepted: false` 退回返工）或中途向用户追问（`ask`），不强制触发重验收清理，保留本轮证据便于紧接的返工讨论。

### 5.3 与 `history_search` 的衔接
- `history_search`（`packages/agent/src/bot/tools.ts:874-969`）已同时覆盖当前 `Ledger` 与归档页（`searchThreadMessages`）以及全部历史 `works` + `artifacts`；
- 配合主动热轮换，把 `history_search` 从「几乎用不到的冷门工具」升级为「轻窗口架构的一等按需回忆通道」：
  - 在 `HandoffPacket` 显式告知 `hasEarlierHistory` 并指引按需调用 `history_search`；
  - 对 `history_search` 返回体积保持克制（当前默认 `limit = 10`、单条截断 `600` 字符，最大单次约 6k 字符，安全可控）。

### 5.4 与预热机制（`warmFront`）的衔接
结合源码实测（`app.ts:2134, 2993, 6680-6700` 与 `agy-runtime.ts:1344-1421`）：
1. **轮间空闲后台预换（核心收益，零 UI 改动）**：
   - 当某轮在 `enqueueFrontTurn` 的 `finally` 阶段检测到 `rotationPending === true`、`nextCount <= 0`（无排队消息）、`slot.acp.isHealthy()`、`processAgeMs < FRONT_MAX_PROCESS_AGE_MS` 且熔断器关闭时，**在当前 `frontSerial` 尾步或微任务中直接完成 `rotateSession()`（~8 ms）并持久化新 `sessionId`（`turnCount = 0`）**；
   - 下一轮用户发消息时直接命中热且干净的全新 session，连 8 ms 轮换时间都隐藏在两轮之间！
2. **`warmFront` 冷启智能路由**：
   - `warmFront` 在 `chat.send`（利用 1,200 ms `debounceMs` 抢跑 ~900 ms）与 `bot.upsert`（300 ms 防抖）触发；
   - 预热打开进程时，同样应用「健康热窗口 → `session/resume`（0 回放）；超限/冷场 → `session/new`（带 `_meta.systemPrompt.append`）」策略，绝不在预热阶段把一个已过期的臃肿旧会话加载回来！
3. **可选增强（Phase 3 评估）**：用户从桌面端点击切换到一个已空闲超 15 分钟的 `antigravity` Bot 聊天页时，发送一个只读无副作用的 `bot.warm` 提示事件触发 `warmBotIfAntigravity`（受 300 ms 防抖、熔断器、单线程节流保护），将 3.5 秒冷启完全隐藏在用户阅读与打字时间内。

### 5.5 与 Phase 0–4 生命周期底座的衔接边界（零冲突核对）

| 已落地底座（Phase 0–4） | 交汇点 | 零冲突协同规则 |
| --- | --- | --- |
| `AgyAcpSession` 状态机与 `openMode`（`1c72af9`） | `ensureOpen` / `rotateSession` | `openMode` 保持 `"reused_live" \| "resumed_persisted" \| "created_fresh"` 三态不变；热轮换产出 `created_fresh`（`turnCount = 0`），自动走首轮基线注入，完全复用 G2 修复。 |
| `advertisedModels` 回填与 `default` 切回（`1c72af9`） | `session/new` / `session/resume` | 实测 `session/resume` 返回与 `session/load` 完全一致的 `result.models.availableModels` 与 `currentModelId`，`parseAdvertisedAgyModels` 直接复用。 |
| `frontEpochs` 竞态隔离与 `warmFront` 防抖（`1c72af9`） | 轮间后台预换 & `warmFront` | 轮间后台预换同样在 `frontSerial` 内校验 `epoch === currentFrontEpoch(threadId)`，若期间发生 `dropBot` 或新消息入队立即放弃，绝不写脏 `cliSessions`。 |
| `FRONT_MAX_PROCESS_AGE_MS` 30 分钟软轮换（`1c72af9`） | 进程换代 vs 会话轮换 | 两者职责正交（防上游缓存毒化 vs 防上下文膨胀）；轮换时若进程已近/超软寿命，合并为一次进程重建 + `session/new`。 |
| 副作用感知自愈与 `AgyModelBreaker`（`a539c23`） | 故障恢复与熔断 | 1. 熔断 `OPEN` 时跳过预热与后台预换；<br>2. 零副作用自愈 Stage 1 改走 `session/resume`（回退 `session/load`），Stage 2 回退 `session/new` 时直接注入高质量 `HandoffPacket`；<br>3. 带副作用中断依然严禁重放且不提交本轮 `stateHashes`。 |
| 后台 `self` Worker（`a539c23`） | `pumpWorker` / `startWorker` | **严格隔离**：不对后台 `self` Worker 启用前台短窗口轮换（后台长任务需完整轨迹）；仅受益于 `session/resume` 零回放恢复（重启 `reattachWorker` 或自愈续跑时省掉历史回放帧）。 |
| Phase 4 桌面端 UI 失效模型标识与 TTL 刷新 | `apps/desktop/**` | 本方案默认 **0 处桌面端 UI 必改项**（仅 Phase 3 可选会话聚焦预热涉及极轻前端通知），完全不与当前工作区并行改动冲突。 |

---

## 6. 边界条件、数据迁移与风险防控

### 6.1 边界条件清单

| 编号 | 边界场景 | 确定性处理策略 |
| --- | --- | --- |
| **B1** | **热进程 `session/close(old)` → `session/new()` 后调用 Bridge MCP 工具是否畅通？** | **实测通过（Phase 0 隔离探针，`agy 1.5.22`）**：同进程 `session/close(sid1)`（0 ms）→ `session/new(sid2)`（10 ms，复用同一 `TOKEN_1`）零 `initialize`/`tools/list` 重连开销，直接向 HTTP Bridge MCP 发起 `tools/call` 成功返回，且 `usage_update.used` 立即回落归零（`11,975 → 11,139`）；若换发新 `TOKEN_2`（`sid3`，`session/new` 7 ms）亦会干净重连并用新 token 鉴权。结论：热轮换直接复用当前 slot 的 `BridgeMcpServer` token 即可，无需额外换发或重建 slot。 |
| **B2** | **测试 fixture（`agy-cli.mjs`）或旧版 `agy` 不支持 `session/resume` / `session/close` / `_meta.antigravity.systemPrompt.append` / `usage_update`** | 全部基于 `initialize.agentCapabilities` 能力协商与错误码 `-32601` 优雅降级：`resume` → `load`；`close` → 忽略；`systemPrompt.append` → 首轮 preamble；无 `usage_update` → 回退 `estimatedChars >= 32,000` 字符估算。现有全部单测零破坏。 |
| **B3** | **轮次中途被新消息打断（`interruptFrontAnswer`）或异常失败** | 严禁提前写入 `stateHashes`、`turnCount` 与 `lastUsedTokens`。仅在 `!turn.aborted && !error` 成功提交后持久化状态；下轮自动重算完整 diff，绝不漏发已变更的记忆/规矩/技能。 |
| **B4** | **技能被禁用或删除（`bot.skill.set` / `skill.access.update` / `skill.delete`）** | 延续现有安全不变量：必须立即清除旧会话上下文（防止旧 session 残留已禁用技能的 `SKILL.md`）。保持 `delete l.cliSessions[threadId]` 与 `dropBot`（或在确认安全后切为强制热轮换并清旧 `sessionId`）。 |
| **B5** | **用户编辑 Bot 人设（`AGENTS.md`）或修改 Bot 名称** | `frontSystemContract` 计算 `systemContractHash`（纳入 `bot.name`、`workspace` 与 `AGENTS.md` 内容哈希）；检测到与 `cliSessions[threadId].systemContractHash` 不一致时，触发一次同进程热轮换（~8 ms），新契约即刻生效。 |
| **B6** | **单轮包含超大工具返回（如一次 `work_detail` + `read_file` 直接吃掉 40k tokens）** | 本轮正常完成不中断；轮末 `usage_update.used` 捕获跃升后立刻置 `rotationPending = true`，在轮间空闲完成热轮换，下轮立刻回落至 ~22k 基线。 |
| **B7** | **多机共享 / Bot 迁移 / Sidecar 重启 / 桌面断线重连** | `cliSessions` 为本机专属不随迁移包传输，迁入新主机自动以 `created_fresh` + `HandoffPacket` 启动；Sidecar 重启后读取 `Ledger.cliSessions`，未超阈且未冷场用 `session/resume` 0 回放恢复，否则直接 `session/new` + `HandoffPacket`；断线重连不影响 `thread.delta` 推送。 |
| **B8** | **老账本数据兼容性与回滚安全** | `CliFrontSessionRecord` 全部新增字段均为可选。老账本加载时缺省字段安全回退：首次命中时因无 `stateHashes` 补发一次基线切片并记录指纹，零迁移脚本、支持随时回滚到旧版 Sidecar。 |

---

## 7. 分阶段实施与验证计划（Multi-Phase Plan）

遵循 **Sequence Work into Verifiable Units（拆成可验证单元）** 与 **Prove It Works（证明它能用）**，后续进入编码阶段按以下 4 个可独立验证的阶段推进（当前仅输出设计方案，待审定后执行）：

### 阶段依赖总览

```mermaid
flowchart LR
    P0["Phase 0: 10秒探针核验热轮换后 Bridge MCP 调用"] --> P1["Phase 1: 协议能力协商 + systemPrompt.append + session/resume + usage_update"]
    P1 --> P2["Phase 2: 动态状态瘦身与指纹增量注入 + 看板/recentEnded 去重"]
    P1 --> P3["Phase 3: 有界热窗口、同进程热轮换、HandoffPacket 与轮间预换"]
    P2 --> P3
    P3 --> P4["Phase 4: 全链路压测基准、隔离 GTK 验收与可选 UI 激活预热评估"]
```

### Phase 0：热轮换后 Bridge MCP 工具调用前置探针（预计 10 分钟）
- **依赖**：无。
- **改哪些文件**：无业务源码改动（仅隔离临时脚本验证后更新本文档第 6.1 节 B1 结论）。
- **做出那一个改动**：在隔离 `/tmp` 目录启动真实 `agy 1.5.22` + 本地 HTTP Bridge MCP 服务，完成 `session/new(sid1)` → 调一次 MCP 工具 → `session/close(sid1)` → 同进程 `session/new(sid2)` → 在 `sid2` 上真实调用一次 MCP 工具并验证成功返回与鉴权 token 行为。
- **验收复选框**：
  - [x] 单元：`n/a: 外部二进制协议探测`。
  - [x] 实测：本机 `agy 1.5.22` 隔离探针验证通过：`initialize` 70 ms（`systemPrompt.append: true`、`sessionCapabilities.{resume,close,load}` 均宣称）；`sid1` 冷启 `session/new` 3,385 ms、`probe_ping` 调用成功、`usage_update.used` 达 `11,975`；`session/close(sid1)` 0 ms；同进程 `sid2`（复用 `TOKEN_1`）`session/new` 10 ms、0 次重复 `initialize`/`tools/list`、`probe_ping` 真实调用返回 `{"pong":"sid2-same-token","token":"TOKEN_1","seq":2}`、`usage_update.used` 归零回落至 `11,139`；同进程 `sid3`（换发 `TOKEN_2`）`session/new` 7 ms、`probe_ping` 使用 `TOKEN_2` 返回 `seq: 3`。结论：复用现有 `BridgeMcpServer` token 即可安全热轮换，同时发现单轮首帧可能推送 `used: 0`，需过滤仅采纳 `used > 0` 水位。
  - [x] 性能：热轮换 `session/close` + `session/new` 总协议开销 **10 ms**（< 50 ms 阈值），零进程冷启。

### Phase 1：ACP 协议现代化底座（`systemPrompt.append`、`session/resume`、`usage_update`、`session/close`）
- **依赖**：Phase 0。
- **改哪些文件**：`packages/agent/src/runtime/agy-runtime.ts`、`packages/agent/src/runtime/app.ts`、`packages/agent/test/fixtures/agy-cli.mjs`、`packages/agent/test/antigravity.test.ts`。
- **做出那一个改动**：
  - 在 `AgyAcpSession` 解析 `initialize.agentCapabilities`（`supportsSystemPromptAppend`、`supportsSessionResume`、`supportsSessionClose`）；
  - `session/new` 支持 `_meta.antigravity.systemPrompt.append`（不支持时降级首轮 preamble）；
  - 持久化恢复优先 `session/resume`（回退 `session/load`），同步惠及前台与后台 Worker；
  - 订阅 `usage_update` 回调透传真实 `used`/`size`；实现 `rotateSession()` 原语。
- **看得到的结果**：首条 user message 不再夹带 ~3,700 字系统契约，恢复旧会话回放帧归零，运行时实时掌握真实 token 水位。
- **验证方式**：
  - [x] 单元：在 `agy-cli.mjs` 分别模拟「全能力新版 `agy`」与「旧版降级 `agy`」，断言能力协商、`_meta.systemPrompt.append` 注入、`session/resume` 优先与 `-32601` 回退 `session/load`、`usage_update` 捕获、以及 `rotateSession()` 行为；跑 `pnpm --silent verify test agent-types agent` 全绿（51 任务，5.5s）。
  - [x] 实测：在真实 `agy 1.5.22` 隔离脚本跑 `AgyAcpSession` 完整闭环：首轮 `_meta.systemPrompt.append` 生效（回复 `[DEEPBOT-CONTRACT-OK] Hello!`，`usage_update` 上报 `10,958`），杀进程后 `session/resume` 0 回放恢复并保留系统契约（回复 `[DEEPBOT-CONTRACT-OK] Goodbye!`，返回全部 20 个模型），随后同进程 `rotateSession()` 仅耗时 **19 ms** 切出新会话并生效新系统契约（回复 `[ROTATED-OK] Hi!`）。
  - [x] 性能：同进程 `rotateSession()` 耗时 **19 ms**（< 50 ms 阈值），`session/resume` 0 回放帧且不引入额外冷启。

### Phase 2：动态状态切片瘦身、指纹增量注入与工作台去重
- **依赖**：Phase 1。
- **改哪些文件**：`packages/agent/src/bot/tools.ts`、`packages/agent/src/work/ledger.ts`、`packages/agent/src/runtime/app.ts`、`packages/agent/src/runtime/agy-runtime.ts`、`packages/agent/test/antigravity.test.ts`。
- **做出那一个改动**：
  - 将前台动态状态拆分为 `FrontStateSlice[]` 并应用第 4.2 节无损瘦身规则；将 `recentEnded` 收紧为 3 条并纳入切片指纹；
  - 在 `cliSessions[threadId]` 扩展可选 `stateHashes` 字段，实现事务性指纹增量下发（未变 0 字节，变更单切片下发，清空显式通告，打断/报错不提交）；
  - `turnText` 空 `board` 连续未变时省略；精简 `agy` 侧 `frontSystemContract` 去除 Pi 专属 `codemode` 描述。
- **看得到的结果**：连续多轮聊天时，第 2 轮起无状态变更的 prompt 体积骤降 70%–90%，修改记忆/规矩/技能后下轮立即精准同步。
- **验证方式**：
  - [x] 单元：断言连续多轮对话仅第 1 轮下发 `[Bot 状态基线]`、第 2–3 轮动态状态 0 字节、第 4 轮调用 `memory_set` 后第 5 轮仅下发瘦身后的 `memories` 增量；断言删除全部规矩后下发 `- 已确认规矩：（已清空）`；断言 `board` 非空变空时仅提醒一次并随后省略；断言 `interruptFrontAnswer` 打断后不提交指纹并在下轮重发变更切片；断言老账本缺省 `stateHashes` 自动补发一次基线后转入零增量；跑 `pnpm --silent verify test agent-types agent` 全绿。
  - [ ] 实测：隔离原生 GTK 多轮对话回归留待 Phase 3/4 联合端到端验收。
  - [x] 性能：典型活跃 Bot（5 条记忆、2 条规矩、5 条已结束事项、2 个目录）10 轮连续对话（含 1 次记忆变更）实测动态状态总字符数由 **28,220 chars** 降至 **1,525 chars**（首轮基线本身由 2,822 chars 降至 965 chars，无变更轮 0 chars），压减 **94.6%**（远超 ≥ 80% 门槛）。

### Phase 3：有界热窗口、同进程毫秒级热轮换、确定性交接包与轮间预换
- **依赖**：Phase 1、Phase 2。
- **改哪些文件**：`packages/agent/src/runtime/agy-runtime.ts`、`packages/agent/src/runtime/app.ts`、`packages/agent/src/work/ledger.ts`、`packages/agent/test/antigravity.test.ts`。
- **做出那一个改动**：
  - 实现 `FrontContextBudget` 判定器（10 轮 / +18k deltaTokens / 45k totalTokens / 32k fallbackChars / 30 min 冷场 / 重验收交付清理 / `systemContractHash` 变更）；
  - 实现未决 `openAttentions` 与两轮停止确认延迟护栏（硬红线 +35k deltaTokens）；
  - 实现有界 ≤ 4,000 字符的确定性 `HandoffPacket`（含近期带 `msgId`/`workId` 对话滑窗、`lastDispatchAnchor`、`history_search` 显式引导），同步用于主动轮换、冷场切窗与 Phase 3 自愈 Stage 2 回退；
  - 实现轮间空闲后台预换（受 `frontEpochs` 与 `AgyModelBreaker` 保护）及与 30 分钟进程软轮换的合并策略；
  - 在诊断 stderr 输出结构化观测事件 `agy.context.rotate`（含触发原因、旧 `turnCount`、`deltaTokens`、轮换耗时 ms，不含任何用户正文或凭据）。
- **看得到的结果**：前台长聊或重验收后上下文水位自动归零保持轻量，跨窗后「用它再跑一遍」、停止二次确认、记偏好与按需 `history_search` 体验连续无断层。
- **验证方式**：
  - [x] 单元：覆盖全部 8 类触发与边界场景：(1) 达 `maxTurns` 同进程热轮换且 `generation` 不变（零进程重启）；(2) 模拟 `usage_update` 跃升 +20.5k 触发轮间预换；(3) `work_review(accepted: true)` 重验收后自动清场（`accepted: false` 与含 `ask` 保留证据）；(4) `openAttentions` 与两轮停止确认存在时延迟轮换、达硬红线（+35k）仍安全轮换；(5) 跨窗后保留 `lastDispatchAnchor`（`assignee`/`herdrAgent`/`herdrModel`/`folder`）与真实 `messageId` 且总包严格 ≤ 4,000 字符；(6) 冷场超 30 min 冷启直接走 `session/new` 不调 `session/resume`/`session/load`；(7) `AGENTS.md` 磁盘编辑与 Bot 改名触发 `systemContractHash` 变更同进程热轮换；(8) 进程软寿命合并优化与后台 `self` Worker 长轨迹严格隔离；跑 `pnpm --silent verify test agent-types agent` 全绿（53 任务全过）。
  - [x] 实测：在独立 `/tmp` 隔离目录以真实 `agy 1.5.22` 驱动生产 `DeepBotApp` + `AgyRuntime` 完成 6 轮连续对话（含 2 轮 ~9,000 字大载荷日志 + 轮间预换 + 跨窗追问暗号）：首轮基线 `baseTokens = 20,197`，第 2 轮纯聊天仅增 `+286 tokens`（`20,483`），第 3–4 轮灌入大日志攀升至 `31,152`（`deltaTokens = +10,955`）后触发轮间空闲后台预换 `agy.context.rotate`（`mode: "idle_pre_rotate"`、`reason: "max_turns"`、`generation: 1` 零进程重启、`durationMs: 9 ms`）；第 5 轮在新会话直接命中热进程，真实 `usage_update.used` 瞬间回落至 **`20,687 tokens`**（较空基线仅 +490 tokens），并依托零延迟 `HandoffPacket` 准确答出第 1 轮暗号 `ALPHA-7721`；第 6 轮仅增 `+214 tokens`（`20,901`，端到端耗时 `3.43s`）。（注：隔离 GTK 假模型不包含真实 `agy` 二进制，按 `AGENTS.md` 边界说明通过真实 `agy 1.5.22` 隔离实测 + 离线单测联合验收。）
  - [x] 性能：真实 `agy 1.5.22` 同进程热轮换实测耗时 **`9 ms`**（< 30 ms 阈值），零进程冷启，轮换后水位即刻回落至基线 `+490 tokens`。

### Phase 4：长程压测基准与收尾验收
- **依赖**：Phase 3。
- **改哪些文件**：`packages/agent/test/antigravity.test.ts`、`packages/agent/test/fixtures/agy-cli.mjs`、`docs/agy-front-context-optimization-design.md`（桌面端切会话预热与 `work_detail` 日志收紧按设计保持解耦，后续单独立项）。
- **验证方式**：
  - [x] 单元 + 离线全量：`pnpm --silent verify test agent-types agent --jobs 8` 全绿（53/53 任务通过，`agent-types` + 52 个 `agent` 任务，`antigravity.test.ts` 22/22 全绿）。
  - [x] 长程压测（30 轮 + 5 次重验收交付）：在 `antigravity.test.ts` 以贴合实测斜率（`base=20,000`、`normalTurnDelta=400`、`charSlope=0.55`、`heavyReviewDelta=18,000`）跑 30 轮连续前台对话（第 6/12/18/24/30 轮执行重验收交付、第 15 轮执行 `memory_set`）：全程严格保持 **1 个常驻 `agy` 进程**（`acpSpawns = 1`、`generation = 1`），5 次热轮换全部在轮间静默完成（`mode: "idle_pre_rotate"`，耗时 `7–13 ms`，用户体感 0 ms 额外等待）；全周期峰值 `43,796 tokens`（< 45k 红线），非验收轮稳态 ≤ `28,000 tokens`，每次重验收后次轮立刻回落回基线 ± 3.5k；相对无界基线（第 30 轮 `~212,000 tokens`）压减 **> 85%**（远超 ≥ 75% 验收门槛）。
  - [x] 实测对照：真实 `agy 1.5.22` 6 轮隔离实测进一步印证了基线（`20,197 tokens`）、日常单轮增量（`+214 ~ +286 tokens`）、轮间热轮换耗时（`9 ms`）与跨窗回落（`31,152 → 20,687 tokens`）均落在设计预期区间内。

---

## 8. 总结：落地后对用户的直接变化

1. **上下文永不滚雪球**：无论同一个 Bot 聊了几天、几百轮还是验收了多少次大项目，前台稳态上下文始终锁在轻量的 ~22k–38k tokens 区间，日常对话不再拖着十几万 token 的旧账本和几十份重复状态。
2. **日常发言更快更干净**：90%+ 的连续对话轮次不再重复注入数 KB 的动态状态和已结束事项，静态契约移入 `agy` 原生系统提示通道，最大化命中上游 Prompt Cache；重验收后的大证据在轮间 8 ms 内静默甩掉，全程不触发 3.5 秒进程冷启。
3. **不失忆、不断链、不冲突**：热窗口保护短程追问与工具证据，跨窗由零延迟确定性交接包承接核心锚点与近期 `messageId`，更早历史由 `history_search` 精确查回，并与已落地的 Phase 0–4 自愈、熔断、预热底座完全正交协同。
