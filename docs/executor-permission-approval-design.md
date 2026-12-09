# DeepBot 执行器权限聊天一键审批与 Bot 分级代批架构设计方案

> 状态：阶段 1 架构设计方案（纯调研与设计，未修改业务源码）
> 适用范围：DeepBot（`packages/agent`、`apps/desktop`、`apps/mobile`），统一兼容 Herdr 终端执行器（`hc 0.1.23`）与 T3 Code 执行器（并预留 ACP 对齐口）
> 事实标签约定：本文凡引用仓库源码、`hc --skill` 或 `hc schema` 的结论均标为 **实测**；基于架构推导的结论标为 **推断**；需在开发前用真实 CLI 实跑确认的细节标为 **待原型验证**。

---

## 1. 目标、范围与核心设计原则

### 1.1 目标

解决用户使用 Herdr 终端智能体（Antigravity / Claude Code / Codex / Pi / OpenCode 等）和 T3 Code 执行器时的两个核心痛点：

1. **模式 A（聊天内一键审批）**：将 Herdr 终端与 T3 Code 的权限审批统一接入 DeepBot 聊天审批卡片（桌面端与手机端均可点击「批准 / 拒绝」），确认后由宿主 DeepBot 安全回传对应执行器，不再需要用户手动切回 Herdr 终端按快捷键处理。
2. **模式 B（Bot 级分级代批）**：支持按单个 Bot 开启并配置「权限代批」策略；开启后，低风险只读检查、测试、构建、Lint 等操作可由确定性安全策略（及后续可选低风险 LLM 辅助）自动代批放行，高风险与未知操作强制拦截交由主人人工审批；保留完整可查的审批审计记录与随时一键关闭能力；严守共享访客不得审批、不得触发代批、不得窥探审批内容的隐私与安全边界。

### 1.2 指导本次设计的架构原则

- **Redesign from First Principles（从第一性原理重设计）**：不把 Herdr 审批写成 T3 逻辑上的补丁，而是把「执行器权限请求 → 风险评估 → 策略代批或人审卡片 → 幂等安全回传 → 审计归档」抽象为执行器无关的统一管道，T3 Code、Herdr、ACP 只是该管道的不同 Adapter。
- **Foundational Thinking（地基思维） & Type System Discipline（类型纪律）**：先定统一类型模型（`UnifiedPermissionProposal`、`BotApprovalPolicy`、`ApprovalRiskAssessment`、`ApprovalAuditRecord`），让「访客代批」「绕过高危拦截」「永久授权扩大」在类型与边界层无法表达。
- **Boundary Discipline（边界纪律）**：所有安全不变量（访客隔离、路径沙箱、Shell 元字符拦截、敏感目录禁区、高危硬拦截、单次授权）全部前置在宿主侧确定性策略层执行，绝不依赖提示词或前端 UI 约束。
- **Make Operations Idempotent（操作幂等）**：审批点击、手机重传、Sidecar 崩溃重启、用户在终端抢先处理，均基于请求指纹与状态机前置校验收敛到同一终态，杜绝误发按键或重复执行。
- **Experience First（体验优先）**：桌面端与手机端采用一致的卡片信息层级（来源执行器、风险分级徽章、命令/路径摘要、明确加载与结果归因）；对无法可靠解析的终端弹窗诚实降级为「在 Herdr 打开」，绝不盲发按键赌运气。
- **Sequence Work into Verifiable Units（拆成可验证单元）**：将实施拆为 Phase 0（Herdr 实机弹窗原型）至 Phase 6（审计与移动端增强），每阶段独立可测、可验收。

---

## 2. 现有架构源码核对与关键缺口（As-Is Audit）

以下结论全部基于当前 `/home/swj/project/deepbot` 主工作树源码与本机 `hc 0.1.23` (`hc schema` / `hc --skill`) **实测**核对：

### 2.1 现有模块能力对照表

| 维度 | Herdr 现状（实测） | T3 Code 现状（实测） | 统一层 / UI 现状（实测） |
| --- | --- | --- | --- |
| **通信通道** | 短生命周期子进程调用 `hc` / `herdr-app` CLI（`packages/agent/src/connectors/herdr.ts:25-41`），无长连接/事件订阅 | MCP 工具 + 独立 WebSocket RPC `T3ApprovalClient`（`t3-approvals.ts:48-129`） | `assignmentTask` 每 750ms 轮询 `dispatcher.events`（`runtime/app.ts:504-564`） |
| **阻塞/权限观测** | `herdr-dispatch.ts:270-276,293-311` 每 2.5s 调 `hc get --json` 检测 `status.state === "blocked"`，已读 `status.kind`（`permission`/`question`/`auth`）和 `status.msg` 并 `hc read` 20 行；**未读 `status_ms` / `reported` / `screen` 字段** | `t3code.ts:807-894` 调 `orchestration.getThreadProjection`，通过 `liveApprovals`（`t3-approvals.ts:131-147`）关联结构化 `ToolItem`（`command_execution` / `file_change`） | `app.ts:4358-4433` 仅对 `report.remoteRequest && responder` 或 `kind === "permission"` 建 `Attention` 卡；Herdr 发 `kind: "blocked"` 只把 `work.phase` 置 `"waiting"` 并发文本提醒 |
| **回传能力** | `capabilities().permissionRelay: false`（`herdr-dispatch.ts:68`）；未实现 `respondRequest` / `respondPermission`；未调用 `hc keys` | `permissionRelay: !!this.approval`（`t3code.ts:344`）；实现 `respondRequest`（`t3code.ts:493-542`）调 `runtime-request.respond` | `answerAttention`（`app.ts:3239-3295`）入队 `remote-reply` effect → `processEffect`（`app.ts:5201-5295`）调 `dispatcher.respondRequest` |
| **自动代批** | 无 | `t3-approvals.ts:159-177` `canAutoApprove` 硬编码放行少量命令与工作区 `update`；**无 Bot 开关、无分级、未校验访客来源** | 仅记入 `Work.botApprovals: string[]`（上限 20 条，`app.ts:4332`）；`app.ts:3358` 禁 Bot 前台工具代答 `approval` |
| **权限策略引擎** | 启动时拍 `brief.permissions` 快照，`main.ts:78` 未注入实时权限回调 | `main.ts:75` 注入 `activePermissions` 查全局 `settings.permissions` | `policy/gate.ts:1-72` 仅有路径规范化（`canonical`/`within`/`pathInRoots`）与 URL 校验，**无风险分级规则引擎** |
| **多端与共享** | `work.open-herdr` 仅本机所有者可用（`app.ts:2148`, `multihost/manager.ts:1730-1735`） | 桌面 + 手机经 E2EE `command.fwd`（`attention.reply`）响应，`thread.delta` 同步 `replyPending`/`resolved` | `share-access.ts:41-45` 定义 `guestMayAnswer`；`panel.ts:160` 对访客隐藏 `botApproved` |

### 2.2 核对发现的 5 个关键架构与安全缺口（必须在设计中根治）

1. **【高危安全缺口】共享访客对执行器 `approval` 卡片的归属与操作边界存在漏洞（实测）**
   - `packages/agent/src/runtime/app.ts:3885-3886`：共享访客发消息触发 `work_start` 时，`Work.requestedBy` 会记为 `acct:<guestAccountId>`。
   - `packages/agent/src/runtime/app.ts:3534`：`openAttention` 对 `kind === "approval"` 且 `remoteRequest?.kind !== "external"` 设 `attributed = true`，会将访客 ID 写入 `attention.requestedBy`。
   - `packages/agent/src/multihost/share-access.ts:41-45`：`guestMayAnswer` 允许 `attention.kind === "approval"` 且 `remoteRequest?.kind !== "external"` 时由访客回答！这意味着若访客触发了 T3 Code（或未来的 Herdr）权限审批卡片（`remoteRequest.kind === "approval"`），访客不仅能看到宿主命令/路径详情，还能直接点击「批准」！
   - 同时 `packages/agent/src/connectors/t3code.ts:845-853` 在调用 `canAutoApprove` 时未检查 `work.requestedBy === "me"`，存在访客通过共享聊天诱导 Bot 自动代批宿主命令的风险。
2. **【Herdr 协议核心约束】`hc keys` 无原子前置条件且存在 ~3s 静默等待 TOCTOU 窗口（实测 `hc 0.1.23`）**
   - `hc schema` 明确显示：`terminal.keys` 参数仅有 `terminal`、`keys`、`caller`，**没有 `if_status` / `if_status_ms` / `if_turn` 条件校验**，且说明为 `"Press named keys, encoded for the program's current keyboard modes, after ~3 s of quiet. Does not wait for an unsent draft."`
   - 这意味着如果用户在 DeepBot 发送按键前后的 3 秒窗口内自己在 Herdr 窗口里按了确认键，无保护的 `hc keys` 可能把按键打进已经开始工作的终端或另一个弹窗。本方案第 5 节专门设计了 7 层防误发机制与上游 `herdr-core` CAS 增强建议。
3. **【去重键缺陷】Herdr 当前阻塞去重键无法区分同轮次连续两次权限请求（实测）**
   - `packages/agent/src/connectors/herdr-dispatch.ts:276` 当前使用 `blocked:${record.round}:${observed.turn}:${observed.kind ?? ""}`。若某智能体在同一次 `turn` 内连续弹出第二个权限确认（`blocked -> blocked` 未经过 `working`，`turn` 不递增），旧去重键会吞掉第二次请求。必须引入 `status_ms` 与屏幕弹窗指纹构成 `blockKey`。
4. **【T3 强耦合】UI 与状态机多处将 `remoteRequest` 硬编码等同于 T3 Code（实测）**
   - `apps/desktop/ui/state/t3-thread.ts:43-46`：`isT3Request(attention)` 第一行写 `if (attention.remoteRequest) return true;`。若直接让 Herdr 发出 `remoteRequest: { kind: "approval" }`，桌面卡片会错误渲染「打开 T3 Code」按钮。
   - `packages/agent/src/runtime/app.ts:3262-3273, 4335, 5251`：多处报错文案与 `resolvedBy === "t3"` 硬编码 T3 Code。
   - `apps/mobile/ui/AttentionCard.tsx:196, 232`：提交中与外链提示硬编码 `"正在提交给 T3 Code…"`、`"请在电脑上的 T3 Code 处理"`。
5. **【移动端体验与隐私对齐缺口】移动端未渲染 `HeldAttentionCard` 且缺少完整归因（实测）**
   - `apps/mobile/ui/attentions.ts:40-66, 105-110` 未消费 `attentionPlaceholders`，且 `attentionSourceNote` 仅处理 `answeredVia.kind === "bot"`。

---

## 3. 目标架构总览

### 3.1 端到端架构与控制流

```mermaid
flowchart TD
    subgraph Executors["执行器层"]
        H["Herdr 终端 (hc / Claude / Codex / Agy / Pi / OpenCode)"]
        T["T3 Code (MCP + T3ApprovalClient WS RPC)"]
        A["ACP 连接器 (stdio JSON-RPC)"]
    end

    subgraph Adapters["连接器归一化与安全回传层"]
        HA["HerdrDispatch + HerdrApprovalAdapters\n(OSC 7501 + 屏幕解析 + 7层安全按键回传)"]
        TA["T3CodeConnector + t3-approvals\n(Projection + ToolItem 关联 + RPC 回传)"]
        AA["ACPConnector\n(allow_once / reject_once 预留对齐)"]
    end

    subgraph Core["DeepBot 宿主核心 (packages/agent)"]
        NORM["UnifiedPermissionProposal\n统一权限提案"]
        POL["ApprovalPolicyEngine\n(4层确定性策略 + 访客硬阻断 + 熔断)"]
        AUD["ApprovalAuditStore\n(BoardStore 分页审计持久化)"]
        ATT["Attention 状态机 & Effect 队列\n(openAttention / answerAttention / remote-reply)"]
        SH["share-access & MultiHostManager\n(所有者多端同步 + 访客全脱敏隔离)"]
    end

    subgraph Clients["客户端展示与交互"]
        D["桌面端 (GTK NSH)\nAttentionCard / BotConfiguration / 审计列表"]
        M["移动端 (Android NSH)\nMobileAttentionCard / HeldAttentionCard / 紧急关闭"]
    end

    H <-->|"hc get/read/keys/(events)"| HA
    T <-->|"MCP + WS RPC"| TA
    A <-->|"JSON-RPC"| AA

    HA --> NORM
    TA --> NORM
    AA -.-> NORM

    NORM --> POL
    POL -->|"模式 B: 低风险放行\n(仅 owner + 开关开启 + 通过底线)"| AUD
    POL -->|"自动回传批准 (单次)"| Adapters
    POL -->|"模式 A: 中高风险 / 未知 / 访客 / manual"| ATT
    POL -->|"策略硬拒绝 (如 files=false)"| AUD

    ATT <--> SH
    ATT -->|"remote-reply effect (幂等)"| Adapters
    ATT -->|"决议收敛"| AUD

    SH <-->|"本地 stdio JSON-lines"| D
    SH <-->|"E2EE Relay command.fwd / thread.delta"| M
```

### 3.2 核心分层与职责边界

| 层 | 所在模块（规划） | 职责与边界 |
| --- | --- | --- |
| **执行器适配层** | `connectors/herdr-approval-adapters.ts`、`connectors/herdr-dispatch.ts`、`connectors/t3-approvals.ts`、`connectors/t3code.ts` | 将不同执行器的原始审批事件归一化为 `UnifiedPermissionProposal`，并执行各自协议的安全回传与外部收敛探测。**不各自私写策略逻辑**。 |
| **统一策略引擎** | `policy/approval-policy.ts`（复用 `policy/gate.ts` 路径沙箱） | 纯函数/无副作用（除只读 `realpath`）评估提案风险等级（`low`/`medium`/`high`/`critical`）、硬拦截底线、Bot 分级开关、熔断配额与访客红线。 |
| **宿主状态与审计** | `runtime/app.ts`、`work/board-store.ts`、`work/approval-audit.ts` | 维护 `Attention` 生命周期、`remote-reply` 幂等 effect、Bot 级实时上下文查询 `activeApprovalContext(assignmentId)`、以及独立分页审计存储。 |
| **多机与共享隔离** | `multihost/share-access.ts`、`multihost/panel.ts`、`multihost/manager.ts` | 强制执行器权限审批对访客完全不可见、不可操作、不可触发代批；向所有者其他设备与手机安全转发 `attention.reply` 与紧急停用命令。 |
| **桌面与移动端 UI** | `apps/desktop/ui/...`、`apps/mobile/ui/...` | 统一渲染多执行器审批卡片（含风险标签与执行器兜底跳转）、Bot 配置中的分级代批设置、以及可筛选可追溯的审计视图。 |

---

## 4. 统一数据模型、协议扩展与持久化设计

### 4.1 统一领域类型（`packages/agent/src/protocol.ts`）

遵循 **向后兼容** 原则：所有新增字段均为可选或带安全默认值，旧版本快照与老版本远端节点可无缝反序列化。

#### 4.1.1 执行器元信息与风险评估模型

```ts
export const APPROVAL_EXECUTOR_KINDS = ["t3", "herdr", "acp"] as const;
export type ApprovalExecutorKind = typeof APPROVAL_EXECUTOR_KINDS[number];

export const APPROVAL_RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export type ApprovalRiskLevel = typeof APPROVAL_RISK_LEVELS[number];

export const APPROVAL_CATEGORIES = [
  "read_inspect",       // 只读排查：git status/diff/log, ls, rg, cat 等
  "test_lint_build",    // 验证构建：lint, typecheck, test, build
  "workspace_edit",     // 工作区内修改已有文件（不含重命名/删除）
  "workspace_create",   // 工作区内新建文件
  "command_general",    // 通用本地命令、脚本、复合管道
  "network_external",   // 联网、装包、SSH、远端 API
  "delete_destructive", // 删除文件、清理数据、git reset --hard 等
  "vcs_publish",        // git push/tag、发版、发布包
  "out_of_bounds",      // 越界目录、符号链接逃逸、敏感凭据路径
  "system_privileged",  // sudo、chmod/chown、系统服务、杀进程
  "unknown",            // 无法可靠解析（强制 Fail-Closed 人工审批）
] as const;
export type ApprovalCategory = typeof APPROVAL_CATEGORIES[number];

export type ApprovalExecutorMeta = {
  kind: ApprovalExecutorKind;
  assignee: string;       // 如 "herdr" | "t3code" | "t3-remote-1"
  label: string;          // 面向用户的展示名，如 "Herdr · Claude Code" / "T3 Code"
  terminal?: string;      // Herdr 终端地址，如 "t7" / "vps/t3"
  where?: string;         // Herdr 标签页/空间名
  agent?: string;         // Herdr 智能体 ID，如 "claude" | "codex" | "antigravity"
};

export type ApprovalRiskAssessment = {
  level: ApprovalRiskLevel;
  category: ApprovalCategory;
  /** structured: T3/ACP 结构化工具载荷；high: Herdr 高置信度弹窗解析；low: 截断或低置信度 */
  parseConfidence: "structured" | "high" | "low";
  reasons: string[];
  /** true 表示触发不可逾越的硬拦截底线，任何 Bot 策略都不得自动代批 */
  hardBlocked: boolean;
};
```

#### 4.1.2 扩展 `RemoteRequest` 与 `AttentionAnswerSource`

```ts
export type RemoteRequest =
  | { kind: "question"; questions: RemoteQuestion[]; executor?: ApprovalExecutorMeta }
  | {
      kind: "approval";
      options: ("批准" | "拒绝")[];
      executor?: ApprovalExecutorMeta;
      risk?: ApprovalRiskAssessment;
      /** Herdr 终端弹窗原始摘录（仅主人可见，访客投影自动脱敏剥离） */
      screenExcerpt?: string;
      /** 显式标注 DeepBot 仅回传单次授权（allow_once），永不扩大为永久授权 */
      singleShotOnly?: true;
    }
  | { kind: "external"; executor?: ApprovalExecutorMeta; reason?: string };

export type AttentionAnswerSource =
  | { kind: "bot"; messageIds: string[] }
  | { kind: "bot_policy"; ruleId: string; riskLevel: ApprovalRiskLevel }
  | { kind: "card" }
  | { kind: "chat" }
  | { kind: "t3" }
  | { kind: "herdr" }
  | { kind: "person"; id: AccountPersonId; messageIds?: string[] };
```

#### 4.1.3 单 Bot 分级代批配置（挂载于 `Bot.approvalPolicy`）

```ts
export const BOT_APPROVAL_MODES = ["manual", "low_risk_auto", "custom"] as const;
export type BotApprovalMode = typeof BOT_APPROVAL_MODES[number];

export type BotApprovalPolicy = {
  /**
   * manual（默认）：所有执行器权限请求均弹出聊天审批卡由主人决定。
   * low_risk_auto：允许确定性策略自动代批低风险只读排查与 lint/test/build，其余强制人审。
   * custom：允许主人在安全白名单内细粒度勾选类别或追加无元字符的命令前缀，仍受高危硬拦截底线约束。
   */
  mode: BotApprovalMode;
  allowCategories?: {
    readInspect: boolean;     // low_risk_auto 默认 true
    testLintBuild: boolean;   // low_risk_auto 默认 true
    workspaceEdit: boolean;   // 默认 false，仅 custom 下可显式开启（且仅限结构化或高置信工作区内更新）
  };
  /** 仅 custom 模式生效；边界校验拒绝任何含 shell 元字符、路径穿越或黑名单命令的前缀 */
  customAllowCommandPrefixes?: string[];
  /** 是否允许对 Herdr 终端（基于屏幕解析）启用自动代批；默认 true（仅限 parseConfidence === "high"），主人可单独关闭 */
  allowHerdrAutoApprove?: boolean;
  /** 可选（后期开关，默认 false）：在通过 Layer 0/1 硬底线后，对未命中静态白名单的疑似低风险请求做只读 LLM 复核 */
  llmAssistLowRisk?: boolean;
  /** 单次派工自动代批熔断上限（默认 20，范围 1..100），超限后该派工剩余请求强制转人工 */
  maxAutoApprovalsPerWork?: number;
  updatedAt?: number;
};
```

#### 4.1.4 审批审计记录模型（`ApprovalAuditRecord`）

```ts
export type ApprovalAuditActor =
  | { kind: "owner_card"; hostId?: string }
  | { kind: "owner_chat"; hostId?: string }
  | { kind: "owner_executor"; executor: ApprovalExecutorKind }
  | { kind: "bot_policy"; ruleId: string }
  | { kind: "bot_llm_assist"; ruleId: string; rationale: string }
  | { kind: "system_guard"; reason: string };

export type ApprovalAuditOutcome =
  | "approved"
  | "rejected"
  | "escalated_to_human"
  | "hard_denied"
  | "external_resolved"
  | "stale_aborted"
  | "delivery_failed";

export type ApprovalAuditRecord = {
  id: string;
  botId: string;
  workId: string;
  assignmentId: string;
  attentionId?: string;
  reportId: string;
  executor: ApprovalExecutorMeta;
  action: Action;
  risk: ApprovalRiskAssessment;
  decision: "approve" | "reject" | "escalate" | "deny";
  outcome: ApprovalAuditOutcome;
  actor: ApprovalAuditActor;
  /** 对应 Herdr 发送的按键或 T3 commandId，便于排障（绝不记录密钥或用户隐私环境变量） */
  deliveryMeta?: { keys?: string[]; commandId?: string; terminal?: string; error?: string };
  createdAt: number;
  settledAt?: number;
};
```

### 4.2 协议命令、事件与 `DispatchPort` 扩展

1. **命令扩展（`protocol.ts:712-789` & `wire.ts:276-351`）**：
   - `bot.upsert`：在 `bot` 对象中支持可选 `approvalPolicy?: BotApprovalPolicy | null`（传 `null` 重置为默认 `manual`）。
   - **新增轻量命令 `bot.approval-policy.set`**：
     `{ type: "bot.approval-policy.set"; botId: string; policy: BotApprovalPolicy | null }`
     - **用途**：支持桌面端快速切换开关，也允许**所有者手机端**通过 `command.fwd` 执行「一键紧急关闭代批」（切为 `{ mode: "manual" }`）而不必开放整个 `bot.upsert` 全量写权限。
     - **鉴权**：严格 owner-only，绝不加入 `GUEST_COMMAND_TYPES`（`share-access.ts:7`）。
   - `panel.query`（`protocol.ts:447-451`）：在 `PANEL_TOPICS` 新增 `"approvals"`，支持按 `botId` 分页查询 `ApprovalAuditRecord` 列表（可选按 `workId` 或 `mode` 过滤），访客调用直接抛 `ownerOnly()`。
2. **`DispatchPort` 接口统一（`packages/agent/src/connectors/port.ts:8-22`）**：
   - 保持 `respondRequest` 签名向后兼容，泛化返回来源字段：
     ```ts
     respondRequest?(
       session: SessionRef,
       reportId: string,
       input: { inputId: string; value: string; answers?: RemoteAnswers }
     ): Promise<
       | { value: string; resolvedBy?: "self" | "t3" | "herdr"; audit?: Partial<ApprovalAuditRecord> }
       | { error: string; code?: "stale" | "unconfirmed" | "unavailable" | "unsupported" }
     >;
     ```
   - `Report`（`protocol.ts:460-480`）增加可选 `approvalAudit?: ApprovalAuditRecord` 字段，使得连接器在自动代批或回传收敛时，能原子地把结构化审计记录随 report 写入同一 `BoardStore` 事务！
3. **实时审批上下文注入（`main.ts:72-79` & `app.ts:967-972`）**：
   - 将现有仅供给 T3 的 `activePermissions(assignmentId)` 升级为统一回调 `activeApprovalContext(assignmentId)`，同时注入 `T3CodeConnector` 与 `HerdrConnector`：
     ```ts
     export type ActiveApprovalContext = {
       botId: string;
       workId: string;
       cwd: string;
       workspace: string;
       allowedRoots: string[];
       permissions: Permissions;
       policy: BotApprovalPolicy;          // 实时读取，用户关闭开关立即生效
       requestedBy: PersonId;              // 用于严守访客不得触发代批
       t3RequireApproval: boolean;
       autoApprovedCountInWork: number;    // 事项级熔断计数
       autoApprovedCountRecent10m: number; // Bot 级滑动时间窗熔断计数
     };
     ```

### 4.3 持久化与旧数据迁移策略

- **为什么审计日志不放进 `Snapshot`**：`Snapshot` 每次变更都会经 stdio 广播并参与多机同步。如果把几百条带命令文本的审计日志塞进 `Snapshot`，会显著放大同步载荷。
- **落盘方案**：
  - `Bot.approvalPolicy` 随 `Bot` 存入 `BoardStore` 的 `WorkflowItem`（`bots` 集合），体积极小（< 500 字节），直接进入 `Snapshot`，便于桌面端即时渲染开关状态。
  - `ApprovalAuditRecord` 在 `BoardStore` 中新增独立分片文档族 `ApprovalAuditPageDoc`（按 `botId` 分页，每页 50 条，单 Bot 保留最近 500 条滚动归档，遵循 `MessageArchivePageDoc` `work/ledger.ts:60-69` 相同模式）。
  - 兼容保留 `Work.botApprovals`（最近 20 条可读摘要字符串），确保旧版 `WorkDetail` 与已有测试不断裂。
- **旧数据迁移与默认行为**：
  - 已有 `Bot` 记录缺少 `approvalPolicy` 字段时，运行时统一解释为 `{ mode: "manual" }`（安全默认，**Fail-Closed**）。
  - **关键产品取舍说明**：旧版 `t3code.ts:846` 曾对窄白名单 T3 请求静默自动批准且无开关。升级后，**所有 Bot 默认进入 `manual`（全部进聊天审批卡）**，并在首次遇到可低风险自动代批的请求时在卡片底部/设置页提示「可在 Bot 配置中开启低风险自动代批」。这样避免「用户以为没开代批却被静默放行」的信任违背。

---

## 5. 模式 A：Herdr 终端权限检测与安全回传深度设计

这是整个方案技术难度最高、对可靠性要求最严苛的部分。以下设计严格基于本机 `hc 0.1.23` 的 `hc schema` 与 `hc --skill` **实测**能力。

### 5.1 权限提示检测机制（OSC 7501 主信号 + 零副作用读屏）

1. **主信号必须来自 Herdr Core 的 OSC 7501 状态（禁止纯屏幕猜测）**：
   - `hc --skill` 第 251–260 行明确要求：*"Status comes from the program's OSC 7501 reports: `idle`, `working`, `done`, `blocked`, `error`; plain programs report none. Do not guess status from screen text."*
   - 升级 `HerdrDispatch.observe()`（`herdr-dispatch.ts:293-311`），从 `hc get --json -- <terminal>` 补齐提取：
     - `state`: `"live" | "finished"`
     - `status.state`: `"idle" | "working" | "done" | "blocked" | "error"`
     - `status.kind`: `"permission" | "question" | "auth" | null`
     - `status.app` / `status.title` / `status.msg`
     - `status_ms`: `number | null`（**新增**：状态上次变更的毫秒时间戳，用于精确识别每次独立弹窗）
     - `turn`: `number`
     - `reported`: `boolean`（**新增**：是否曾上报 OSC 7501）
     - `screen`: `"exact" | "inexact"`（**新增**：Core 崩溃恢复后屏幕可能不完整）
     - `foreground`: `{ pid, name, argv, cwd }`
2. **不同 `blocked` 子类的分流规则**：
   - `status.kind === "auth"`（登录/OAuth/密钥认证）：**永不自动代批、永不发送按键** → 生成 `remoteRequest: { kind: "external", executor, reason: "终端需要完成账号登录或认证，请在 Herdr 中处理" }`。
   - `status.kind === "permission"`（或 `status.kind === null` 且 `reported === true` 且屏幕高置信匹配权限弹窗）：调用 `hc read --lines 0 --json -- <terminal>` 读取当前可见屏幕。
     - **实测安全保证**（`hc --skill:81-84` & `hc schema` `ReadResult`）：当终端处于 `blocked` 状态时，`hc read` 不会发送任何翻页滚动按键，直接返回 `how: "screen", why: "blocked"` 的只读屏幕快照，**零输入副作用**。
   - `status.kind === "question"`（终端自由提问/多选问询）：
     - Phase 1 先降级为 `remoteRequest: { kind: "external", executor, reason: "智能体正在终端提问，请在 Herdr 中查看并回复" }`（携带屏幕摘录与「在 Herdr 打开」按钮），避免把自由文本问答误判成二元权限确认。
     - 后续阶段若某智能体弹窗具备稳定的编号单选结构，可扩展为 `remoteRequest: { kind: "question" }`。
3. **实时性升级路径（轮询 → 事件流）**：
   - Phase 1 复用 `HerdrDispatch.track()` 轮询，但在存在活跃 `open` 审批卡或刚完成 `respondRequest` 时将单次探测间隔临时收紧至 `1_000 ms`（常态维持 `OBSERVE_MS = 2_500 ms`），保证零新长驻进程复杂度即可达 ~1s 级响应。
   - Phase 4 可选引入 `HerdrEventWatcher`（单条共享 `hc events --label deepbot.started=1 --json` 订阅进程，遵循 `SubscribeResult` 的 `seq` 与 `missed` 重同步机制），将弹窗发现与「用户在 Herdr 抢先处理」的收敛延迟降至 **< 200 ms**，并在流断开时自动无缝退回轮询。

### 5.2 多 Agent 弹窗解析与按键映射适配层（`HerdrAgentApprovalAdapter`）

不同 CLI 智能体在 Herdr 中的权限确认弹窗格式与快捷键完全不同，**严禁统一盲发 `enter` 或 `y`**。我们在 `packages/agent/src/connectors/herdr-approval-adapters.ts` 中建立可扩展的按 `status.app` / `record.agent` 分发的解析器注册表：

```ts
export interface HerdrApprovalDialog {
  adapterId: string;           // "claude" | "codex" | "antigravity" | "opencode" | "pi"
  confidence: "high" | "low";
  requestKind: "command" | "file-change" | "file-read" | "tool" | "unknown";
  summary: string;             // 卡片主标题，例如 "Claude Code 请求执行命令"
  commandOrPath?: string;      // 提取出的待执行命令或文件路径（喂给策略引擎）
  rawExcerpt: string;          // 脱噪后的弹窗可见文本（最多 2000 字符）
  /** 弹窗规范化文本的 SHA-256 指纹：发送按键前必须二次比对完全一致 */
  dialogFingerprint: string;
  /** 仅映射单次批准（allow_once），严禁映射 allow_always！ */
  approveKeys: string[];
  rejectKeys: string[];
  /** 解析出的菜单选项清单，用于验证目标键确实对应 allow_once / reject */
  parsedOptions: Array<{
    label: string;
    role: "allow_once" | "allow_always" | "reject" | "other";
    keys: string[];
  }>;
}
```

#### 按键映射设计原则（4 条铁律）

1. **只绑单次授权（Single-Shot Only）**：与 `acp.ts:142` 一致，聊天卡片的「批准」**只能**映射到该弹窗明确标示的「本次允许 / Yes (once)」选项，绝不能映射到「总是允许 / Don't ask again / Session allow」。
2. **显式选项键优先于盲按 `enter`**：如果 TUI 菜单同时支持数字快捷键（如 `1`）与方向键+回车，**优先发送显式数字键/单字符键**（防止光标停在「总是允许」上被 `enter` 误触发）；若某 CLI 仅支持高亮项+回车，解析器必须从屏幕中明确匹配光标符号（`❯` / `>` / 反显选中行）确实位于 `allow_once` 选项，否则不启用 `enter`。
3. **拒绝优先用显式取消键**：优先使用菜单对应的显式拒绝键（如 `esc` 或明确编号的 `No` 选项），并校验不会误触发退出整个 Agent 进程（绝不用 `ctrl+c` 或 `ctrl+d` 作为拒绝键）。
4. **未识别即 Fail-Closed 降级 `external`**：如果 `screen === "inexact"`、找不到对应 Agent 适配器、无法从屏幕可靠识别 `allow_once` 和 `reject` 选项、或命令内容被截断且无法确认全貌：
   - 无法解析按键 → 降级 `remoteRequest: { kind: "external" }` + 展示屏幕摘录 + 「在 Herdr 打开」按钮，**不生成可盲按的批准按钮**。
   - 能可靠解析按键但命令内容截断/不明 → 可允许模式 A（由主人看屏幕摘录后人工点击批准/拒绝），但标记 `parseConfidence: "low"` + `hardBlocked: true`，**严禁模式 B 自动代批**。

#### 各主流 CLI 适配器清单（注：所有具体按键序列均标为 **待 Phase 0 原型验证**）

| Agent (`status.app` / `agent`) | 权限弹窗特征（推断 / 待原型验证） | 预期单次批准键（待验证） | 预期拒绝键（待验证） | 特别风控注意 |
| --- | --- | --- | --- | --- |
| **Claude Code (`claude`)** | 底部框选菜单：`Do you want to proceed?` + `1. Yes` / `2. Yes, and don't ask again...` / `3. No / Type here` | `["1"]`（或确认光标在 `1.` 时 `["enter"]`） | `["esc"]`（或编号 `No` 键） | 绝不可发 `["2"]`；需兼容工具名（Bash / Edit / Write / MCP）抽取 |
| **Codex (`codex`)** | 审批提示框显示 `Command:` / `Patch:` 与 `Yes, proceed (y)` / `Always allow` / `No (esc)` | `["y"]` 或 `["1"]`（按实测版本菜单决定） | `["esc"]` 或 `["n"]` | 需实测 `--no-daemon` 模式下实际按键编码与回车需求 |
| **Antigravity (`agy` / `antigravity`)** | 若在 Herdr 终端内交互运行 `agy`：捕获终端权限确认框并核对是否发 OSC 7501 | 按 Phase 0 实测确认（如 `["1"]` / `["y"]` / 光标确认 `["enter"]`） | `["esc"]` / `["n"]` | 需在 Phase 0 实测 `agy` 在 Herdr 内是否上报 OSC 7501 `blocked`；若走 `self` 模式则仍由 `AgyRuntime` ACP 原生审批通道接管 |
| **OpenCode (`opencode`)** | 权限确认条（Allow once / Allow always / Reject） | 按 Phase 0 实测确认单次允许键 | 按 Phase 0 实测确认拒绝键 | 禁止绑定 Allow always |
| **Pi (`pi`)** | 若配置审批扩展插件时弹出交互框 | 按 Phase 0 实测确认 | 按 Phase 0 实测确认 | 无审批插件时通常不进 `blocked(permission)` |

> **关键补充（Antigravity 双路径兼容）**：源码核对（`local-agents.ts:16-29`、`agy-runtime.ts:844-863, 1022-1038`）表明，Antigravity (`agy`) 既可能作为 `self` 的本地 CLI 引擎运行（走 ACP `session/request_permission`），也可能由用户配置进 `connectors.json` / Herdr 菜单在 Herdr 终端里运行。本方案的统一策略引擎 `ApprovalPolicyEngine` 同时服务于 Herdr 终端与 T3 Code，并在架构上天然可对接 `ACPConnector` / `AgyRuntime` 的 `session/request_permission`。

### 5.3 防误发按键与 7 层安全回传协议（重点攻克 `hc keys` TOCTOU 竞态）

经 `hc schema` **实测**发现，当前 `hc 0.1.23` 的 `terminal.keys` 存在两个底层特性：
1. **无原子条件参数**：无法传 `if_status=blocked` 或 `if_status_ms=...`。
2. **~3 秒静默等待**：若用户在 Herdr 窗口刚敲了键，`hc keys` 会等待 ~3 秒静默后再把按键注入 PTY。这构成了一个关键的 **TOCTOU（检查时与使用时）竞态窗口**：DeepBot 检查到 `blocked` → 发出 `hc keys` → 用户在 0.2s 后自己在 Herdr 按了回车解除弹窗 → 3s 后 `hc keys` 仍把按键注入已经开始工作的终端！

为此，本方案设计 **7 层安全回传协议**：

1. **层 1 — 串行独占锁（`KeyedSerial`）**：
   - `HerdrDispatch` 对同一 `assignmentId` 和同一 `terminal` 共享串行队列，保证 `track()`、`send()`、`respondRequest()`、`cancel()` 绝不并发交叉调用 `hc`。
2. **层 2 — 精确阻塞实例标识（`blockKey`）**：
   - 每个待审批弹窗分配唯一键：`blockKey = "${round}:${turn}:${statusMs}:${dialogFingerprint.slice(0, 12)}"`，写入 `HerdrRecord.pendingRequests`（持久化于 `DurableRecords`）。
   - `reportId` 绑定 `herdr-approval:${blockKey}`，重复点击或重试均命中同一 `reportId` 实现幂等。
3. **层 3 — 发送前 6 点即时核验（Just-In-Time Pre-Flight Check）**：
   在调用 `hc keys` 前的毫秒级瞬间，依次校验：
   1. `record.cancelled === false && !record.ended`；
   2. 执行 `hc get --json -- <terminal>`：确认 `address === record.terminal`（防终端名复用）、`state === "live"`、`!shellInForeground(info)`（**绝不向裸 Shell 注入按键**）、`startedByDeepBot(info) || config.controlExisting`；
   3. 确认 `info.status?.state === "blocked"`：若已变为 `working` / `done` / `idle`，说明用户**已在 Herdr 终端手动处理** → 不发任何按键，直接返回 `{ value: "已在 Herdr 终端处理", resolvedBy: "herdr" }`；
   4. 确认 `info.turn === pending.turn && info.status_ms === pending.statusMs`：若任一变化，说明已是另一个新弹窗 → 终止回传（`code: "stale"`），不发任何按键；
   5. 执行 `hc read --lines 0 --json -- <terminal>` 并重跑同一适配器解析：确认 `freshDialog.dialogFingerprint === pending.dialogFingerprint`；若弹窗文本或光标高亮已变动 → 终止回传（`code: "stale"`），提示用户刷新或前往 Herdr 确认；
   6. 若该操作来自模式 B 自动代批，再次复核 `activeApprovalContext`（确保用户在刚刚没有点击关闭代批开关）。
4. **层 4 — 在途竞态取消（In-Flight Race Cancellation，针对 ~3s 静默期）**：
   - 调用 `hc keys --json -- <terminal> <keys...>` 时，若当前存在 `hc events` 订阅（或并行开启一个轻量 `hc events --terminal <t> --json` 监听器，生命周期仅覆盖本次 `respondRequest` 的几秒）：
     - 一旦在 `hc keys` 尚未返回前收到 `status` 离开 `blocked`（或 `status_ms` 变更）事件，**立即 `SIGTERM/SIGKILL` 中断 `hc keys` 子进程**，阻止其在 3 秒静默期满后补发多余按键！（注：`hc keys` 进程被杀是否会在 `herdr-core` 服务端同步取消等待中的静默排队，列为 **Phase 0 必测原型项**。）
5. **层 5 — 回执与发送后收敛验证（Post-Send Confirmation）**：
   - 解析 `hc keys --json` 返回的 `KeysResult { status, turn }`（`hc schema` 实测字段）。
   - 随后在 `4_000 ms` 窗口内每 `250 ms` 轮询 `hc get --json`（或等待 `hc events`）：
     - 若观察到 `status.state !== "blocked"` 或 `status_ms !== pending.statusMs` 或再次 `hc read` 后 `dialogFingerprint` 变化 → **确认回传生效**，返回 `{ value, resolvedBy: "self" }`，清理 `pendingRequests` 并写审计 `outcome: approved/rejected`。
     - 若 `4_000 ms` 后终端仍停留在**完全相同的 `blocked + statusMs + dialogFingerprint`** → **绝不假装成功**！返回 `{ error: "按键已发送但终端未离开原审批界面，请重试或前往 Herdr 确认", code: "unconfirmed" }`，清除卡片 `replyPending` 保持卡片可重试，并写审计 `delivery_failed`。
6. **层 6 — 崩溃/断线重试幂等**：
   - `app.ts` 的 `remote-reply` effect 在收到 `respondRequest` 成功结果并提交账本前不会删除。
   - 若 Sidecar 在 `hc keys` 发出后、账本落盘前崩溃，重启后 `effectTask` 重跑 `respondRequest`：层 3 检查会发现终端已离开 `blocked`（或 `status_ms` 已推进），因此**不会重复发送按键**，而是安全收敛卡片状态。
7. **层 7 — 上游 `herdr-core` 原子 CAS 增强建议（长期彻底消除竞态）**：
   - 向 `herdr-core` 提议为 `terminal.keys` 增加可选条件参数：
     `if_status?: "blocked"`, `if_status_ms?: uint64`, `if_turn?: uint64`（在 `herdr-core` 静默等待结束、写入 PTY 前的同一把终端锁内校验，不匹配则返回错误码 `status_mismatch`）。
   - DeepBot 通过 `hello.features` 探测新能力：有则自动传参实现 **0ms 竞态窗口**，无则无缝运行上述层 1–6 防护。

### 5.4 状态机与典型异常收敛表

```mermaid
stateDiagram-v2
    [*] --> LiveWorking: 启动并发送任务
    LiveWorking --> BlockedDetected: hc get 检测到 status=blocked
    BlockedDetected --> ExternalCard: auth / 无法识别弹窗 / screen=inexact
    BlockedDetected --> PolicyEval: permission & 弹窗已识别

    PolicyEval --> AutoApproving: 模式B放行 (owner + 低风险 + 非硬拦截)
    PolicyEval --> HumanCardOpen: 模式A (manual / 中高风险 / 未知 / 访客)

    AutoApproving --> PreFlightCheck: 6点前置校验
    HumanCardOpen --> ReplyPending: 主人在桌面/手机点击批准或拒绝
    HumanCardOpen --> ResolvedExternal: 主人直接在 Herdr 终端处理
    HumanCardOpen --> StaleReplaced: 终端切到新 blockKey

    ReplyPending --> PreFlightCheck: effectTask 执行 remote-reply
    PreFlightCheck --> ResolvedExternal: 已非 blocked (用户抢先处理)
    PreFlightCheck --> StaleAborted: turn/status_ms/指纹已变 (不发按键)
    PreFlightCheck --> SendingKeys: 校验通过 -> hc keys

    SendingKeys --> PostConfirm: 等待 <=4s 状态离开原 blockKey
    PostConfirm --> ResolvedSelf: 状态推进 -> 卡片收敛 + 审计落盘
    PostConfirm --> DeliveryUnconfirmed: 仍停留原弹窗 -> 解除 pending 允许重试/开 Herdr

    StaleAborted --> HumanCardOpen: 提示失效并等待下轮新卡
    DeliveryUnconfirmed --> HumanCardOpen
    ResolvedSelf --> LiveWorking
    ResolvedExternal --> LiveWorking
    ExternalCard --> LiveWorking: 主人在 Herdr 处理完成
```

| 异常/边界场景 | 预期系统行为 | 幂等与安全保证 |
| --- | --- | --- |
| 主人在桌面和手机几乎同时点「批准」 | 第一条命令置 `replyPending = true` 并入队 effect；第二条被 `answerAttention` (`app.ts:3264`) 拒绝 `"答复正在提交"` | 单次 `hc keys`，绝不双发 |
| 主人先在 Herdr 窗口按确认，1 秒后又在手机点旧卡片 | `respondRequest` 前置检查见 `status !== "blocked"`，不发按键，返回 `resolvedBy: "herdr"`，手机卡片立即收敛为「已在 Herdr 终端处理」 | 零多余按键 |
| Agent 连续弹出两个权限确认（同 `turn`） | `status_ms` 或 `dialogFingerprint` 变化生成新 `blockKey`，旧 `pendingRequest` 自动收敛为「请求已更新」，新卡立即弹出 | 不吞第二个请求，旧卡不能误操作新弹窗 |
| 手机点批准后弱网断线 | E2EE relay 重传同 `requestId` 由账本 `l.requests` 去重；重连后 `message.history` 同步最新 `attentions` 状态 | 端到端幂等 |
| Agent 崩溃退回 `bash`/`zsh` | `shellInForeground(info)` 立即拦截，永不发按键，标记 `record.ended = true` 并关闭未决审批卡为失效 | 杜绝向裸 Shell 发送任何字符 |
| 远端 SSH 机器上的 Herdr 终端（如 `vps/t3`） | `ADDRESS` 正则（`herdr.ts:69`）已支持 `vps/t3`；超时放宽并同样走 6 点核验；`work.open-herdr` 本机跳转照常 | 兼容多机 Herdr 终端 |

---

## 6. 模式 B：Bot 分级代批、风险引擎与安全边界

### 6.1 四层防御管道（`packages/agent/src/policy/approval-policy.ts`）

所有执行器（T3 Code、Herdr、未来 ACP）的权限提案统一进入单一确定性引擎 `evaluateApprovalPolicy(proposal, ctx)`：

```
UnifiedPermissionProposal
   │
   ▼
[Layer 0: 身份、开关与熔断闸门]
   ├─ requestedBy !== "me"（含共享访客或混合来源）────▶ REQUIRE_HUMAN (hardBlocked: guest_originated)
   ├─ ctx.t3RequireApproval === true ──────────────────▶ REQUIRE_HUMAN (work_forced_manual)
   ├─ ctx.policy.mode === "manual" ────────────────────▶ REQUIRE_HUMAN (policy_manual)
   ├─ proposal.executor.kind === "herdr" && !allowHerdrAutoApprove ▶ REQUIRE_HUMAN
   ├─ autoApprovedCountInWork >= maxAutoApprovalsPerWork 或 10分钟 >= 30 ▶ REQUIRE_HUMAN (circuit_breaker_tripped)
   └─ 全局 settings.permissions 明确关闭对应总权限（如 files=false）──▶ HARD_DENY / REQUIRE_HUMAN
   │
   ▼
[Layer 1: 不可逾越的高危硬拦截底线（Hard-Block Floor）]
   以下任一命中，直接标记 hardBlocked = true ───────▶ REQUIRE_HUMAN（永不可被任何配置或 LLM 覆盖）
   ├─ proposal.fullAccessOverride === true（T3 越权请求）
   ├─ parseConfidence === "low" 或 category === "unknown"（Herdr 截断/未知弹窗）
   ├─ 命中敏感凭据/配置路径黑名单（~/.deepbot, ~/.codex, ~/.ssh, ~/.aws, ~/.gnupg, ~/.config/herdr-core, connectors.json, .env*, *secret*, id_rsa 等）
   ├─ 目标路径经 policy/gate.ts canonical() 规范化后不在 work.cwd / allowedRoots 内，或为悬空符号链接
   ├─ 命令含任何 Shell 组合/替换/重定向元字符（&&, ||, ;, |, >, <, $(, `, \n, eval, xargs, sh -c, bash -c, python -c, node -e）
   ├─ 命中高危/毁灭/发布/系统提权类别（delete_destructive, vcs_publish, system_privileged, network_external, out_of_bounds）
   └─ T3/ACP 文件变更含 delete 或 rename (oldPath)
   │
   ▼
[Layer 2: 确定性安全白名单匹配]
   ├─ category === "read_inspect"    && allowCategories.readInspect    ──▶ AUTO_APPROVE (ruleId: "builtin:read_inspect")
   ├─ category === "test_lint_build" && allowCategories.testLintBuild  ──▶ AUTO_APPROVE (ruleId: "builtin:test_lint_build")
   ├─ category === "workspace_edit"  && allowCategories.workspaceEdit
   │     && (parseConfidence === "structured" || 高置信单路径校验通过) ──▶ AUTO_APPROVE (ruleId: "builtin:workspace_edit")
   └─ mode === "custom" && 命中已校验的 customAllowCommandPrefixes ────▶ AUTO_APPROVE (ruleId: "custom:prefix:<n>")
   │
   ▼
[Layer 3: 可选 LLM 低风险辅助评估（默认关闭，仅 Phase 6 可选开启）]
   ├─ 前提：已通过 Layer 0 与 Layer 1（无硬拦截、无元字符、路径严格在工作区内、非访客）
   ├─ 使用无工具、严格 JSON 输出、防注入隔离帧的轻量评估模型，仅可输出 { allow: boolean, rationale: string }
   └─ 仅在 allow === true 且超时（<=3s）未出错时 ──▶ AUTO_APPROVE (actor: bot_llm_assist)；任何不确定/超时/异常一律 Fail-Closed ──▶ REQUIRE_HUMAN
```

### 6.2 风险分级矩阵与硬拦截规则

| 风险等级 | 类别（`ApprovalCategory`） | 典型示例 | `manual` 模式 | `low_risk_auto` 模式 | `custom` 模式 | 卡片视觉标记 |
| --- | --- | --- | --- | --- | --- | --- |
| **低 (`low`)** | `read_inspect` | `git status/diff/log/branch`、`ls`、`pwd`、`rg`、`grep`、`head/tail/wc`、`find`（禁 `-exec/-delete`） | 人工审批 | **自动代批** | 可开关（默认开） | 浅灰/绿低风险标 |
| **低 (`low`)** | `test_lint_build` | `pnpm/npm/yarn/bun test/lint/check/build/typecheck`、`cargo check/test/clippy`、`pytest`、`go test`、`tsc --noEmit`、`nsh check/test` | 人工审批 | **自动代批** | 可开关（默认开） | 浅灰/绿低风险标 |
| **中 (`medium`)** | `workspace_edit` | 当前 `work.cwd` 内修改已有源码文件（无 `oldPath`/非删/非敏感文件） | 人工审批 | 人工审批 | 可显式开启（默认关） | 琥珀色中风险标 |
| **中 (`medium`)** | `workspace_create` | 当前 `work.cwd` 内新建文件 | 人工审批 | 人工审批 | 人工审批 | 琥珀色中风险标 |
| **高 (`high`)** | `command_general` | 复合管道、任意脚本执行、`make`、`node -e` | 人工审批 | **硬拦截 → 人工** | **硬拦截 → 人工** | 橙红色高风险标 |
| **高 (`high`)** | `network_external` | `curl`/`wget`、`ssh`/`scp`、`npm/pnpm install`、`cargo add`、`gh`、`docker` | 人工审批 | **硬拦截 → 人工** | **硬拦截 → 人工** | 橙红色高风险标 |
| **高 (`high`)** | `delete_destructive` | `rm`、`git clean`、`git reset --hard`、`git checkout --`、删文件操作 | 人工审批 | **硬拦截 → 人工** | **硬拦截 → 人工** | 红色警告标 |
| **高 (`high`)** | `vcs_publish` | `git push`、`git tag`、`npm/cargo publish`、`gh release`、`gh pr merge` | 人工审批 | **硬拦截 → 人工** | **硬拦截 → 人工** | 红色警告标 |
| **极高 (`critical`)** | `out_of_bounds` / `system_privileged` / `unknown` | 越界目录、`~/.deepbot`/`~/.ssh`/`.env`、`sudo`/`chmod`/`systemctl`、`fullAccessOverride`、Herdr 未识别/截断弹窗 | 人工审批 | **硬拦截 → 人工** | **硬拦截 → 人工** | 红色醒目风险提示条 |

> **自定义白名单前缀校验（`customAllowCommandPrefixes` 边界纪律）**：保存 `bot.upsert` / `bot.approval-policy.set` 时即做严格入参校验——禁止空串、禁止通配符 `*`、禁止任何 Shell 元字符（`& | ; > < $ \` \n`）、禁止命中黑名单首词（`rm`, `sudo`, `sh`, `bash`, `zsh`, `curl`, `wget`, `git push`, `ssh`, `chmod`, `chown`, `kill`, `dd`, `mkfs`, `node -e`, `python -c`）。

### 6.3 共享访客隐私与安全红线（4 条不可违背不变量）

针对第 2.2 节发现的真实源码漏洞，设计 4 条结构化红线：

1. **红线 G1 — 访客永远不可查看、审批任何执行器权限卡**：
   - 修改 `packages/agent/src/multihost/share-access.ts:41-45` 的 `guestMayAnswer` 与 `packages/agent/src/runtime/app.ts:3534` 的 `openAttention`：
     - 新增判定 `isExecutorPermissionAttention(a)`：`a.kind === "approval" && (Boolean(a.assignmentId) || a.remoteRequest?.kind === "approval" || a.remoteRequest?.kind === "external")`。
     - 凡 `isExecutorPermissionAttention(a)` 为真：`openAttention` **强制不归属给访客**（`attributed = false`），且 `guestMayAnswer` **无条件返回 `false`**！
     - 投影效果（`share-access.ts:79-110`）：在访客端聊天流中自动降级为脱敏占位卡 `ShareAttentionPlaceholder`（`"等待主人确认 · 确认内容只对主人显示"`），隐藏命令文本、路径、终端屏摘录和风险详情；即便访客伪造 `attention.reply` 数据包，也会在 `manager.ts` / `app.ts:2681` / `app.ts:3248` 被 `403 SHARE_OWNER_ONLY` 拦截。
2. **红线 G2 — 访客触发或参与的事项强制禁绝 Bot 代批**：
   - 无论主人给该 Bot 开了什么级别的 `approvalPolicy`，只要 `work.requestedBy !== "me"`（或事项存在访客发送的 `work_send` 追问，记录 `work.guestTouched?: true`），Layer 0 直接硬拦截所有自动代批，**全部转为仅主人可见可点的审批卡**。
   - 彻底堵死「访客通过共享聊天 Prompt Injection 诱导 Bot 触发低风险代批或试探宿主文件」的攻击面。
3. **红线 G3 — 访客不可查看或修改代批配置与审计日志**：
   - `bot.approval-policy.set` 仅限所有者；`panel.ts` 对 `guest` 在 `topic === "configuration"` 中不输出代批策略、在 `topic === "approvals"` 直接抛 `ownerOnly()`、在 `topic === "work"` 中继续隐藏 `botApprovals` 与 `approvalAudit`（延续 `panel.ts:160`）。
4. **红线 G4 — Bot 自身 LLM 工具绝不可提升或修改代批授权**：
   - 前台与后台 Bot 工具集（`packages/agent/src/bot/tools.ts`）**绝不暴露**任何开启、放宽或修改 `approvalPolicy` 的工具；`answerAttentionAsBot`（`app.ts:3358`）继续禁止前台 LLM 代答 `kind === "approval"` 卡片。代批授权只能由主人本人在 DeepBot UI 显式配置。

### 6.4 审计、熔断与一键撤回机制

- **全量审计**：不论是「Bot 自动代批」「主人桌面/手机批准或拒绝」「在 Herdr/T3 终端直接处理」还是「策略硬拦截 / 熔断降级 / 按键回传失败」，均写入 `ApprovalAuditRecord`，含精确时间戳、执行器、命令/路径摘要、风险分级、命中规则 ID 与执行结果。
- **自动熔断**：
  - 单事项超过 `maxAutoApprovalsPerWork`（默认 20）或单 Bot 近 10 分钟超过 30 次自动代批，自动熔断并在聊天中发一条 `notice` 提醒主人「该 Bot 近期自动代批频次达到上限，本次及后续请求已切换为人工审批」。
- **随时一键关闭（即时生效）**：
  - 主人在桌面端 `BotConfiguration` 或审计视图（以及手机端 Bot 详情页的紧急停用开关）点击「关闭代批」→ 发送 `bot.approval-policy.set(botId, { mode: "manual" })`。
  - 因为连接器每次自动代批前都通过 `activeApprovalContext(assignmentId)` 实时读最新账本状态，关闭后 **0 延迟生效**，无需重启正在运行的 Herdr 终端或 T3 线程；已打开的审批卡不受影响，未决请求全部立即走人工审批。

---

## 7. 桌面端与移动端 UI / 交互设计

### 7.1 统一聊天审批卡片（模式 A）

#### 桌面端（`apps/desktop/ui/features/chat/AttentionCard.tsx` + `ChoiceCard.tsx`）

1. **顶部元信息行（新增轻量标签栏）**：
   - 左侧显示执行器来源胶囊：`Herdr · Claude Code` / `Herdr · Codex` / `T3 Code`（来自 `remoteRequest.executor.label`）。
   - 右侧显示风险分级徽章（来自 `remoteRequest.risk.level`）：
     - `low`：中性灰绿「低风险」
     - `medium`：琥珀色「中风险」
     - `high`：橙红「高风险」
     - `critical`：深红「高危拦截」并附简短原因（如「路径在工作区外」「含敏感目录」「未能完整解析命令」）。
2. **主体内容区**：
   - `question`：简洁标题（如「Herdr · Claude Code 请求执行命令」）。
   - `detail`：优先展示结构化命令或文件路径；对 Herdr 弹窗提供可点击展开的「终端屏幕摘录」（默认折叠两行，复用 `ChoiceCard` 展开交互）。
3. **操作区**：
   - 主按钮行：A「批准（仅本次）」、B「拒绝」（注意文案强化「仅本次」，且 `allowOther={false}`）。
   - 底部兜底操作（仅主人且 `state === "open"` 时显示）：
     - 修复 `apps/desktop/ui/state/t3-thread.ts:43-46` 的 `isT3Request(attention)`：优先依据 `attention.remoteRequest?.executor?.kind === "t3"` 判定。
     - 当 `executor.kind === "t3"`：渲染现有 `<T3ThreadButtons />`（「打开 T3 Code」）。
     - 当 `executor.kind === "herdr"`：渲染 **「在 Herdr 打开」** 按钮（直接调用现有 `openWorkHerdr(attention.workId)`，复用 `work.open-herdr` 协议！）。
4. **已决状态归因（`answerNote`）**：
   - `answeredVia.kind === "card"` → `已由你在聊天卡片确认`
   - `answeredVia.kind === "herdr"` → `已在 Herdr 终端内直接处理`
   - `answeredVia.kind === "t3"` → `已在 T3 Code 内直接处理`
   - `answeredVia.kind === "bot_policy"` → `已由 Bot 低风险规则代批`

#### 移动端（`apps/mobile/ui/AttentionCard.tsx` + `attentions.ts` + `App.tsx`）

1. **去 T3 硬编码**：
   - 提交中状态文案改为 `` `正在提交给 ${executor?.label ?? "执行器"}…` ``（替换 `AttentionCard.tsx:196`）。
   - `external` 卡片提示改为 `` `请在电脑上的 ${executor?.label ?? "执行器"} 处理` ``（替换 `AttentionCard.tsx:232`）。
2. **与桌面一致的风险标签与摘要展示**：
   - 顶部展示 `executor.label` + 风险徽章；高危/极高风险卡片加醒目红色边框/提示条，防手机单手误触（对 `critical` 风险可考虑二次确认弹窗或明确高亮「拒绝」位置，避免拇指误点批准）。
3. **补齐移动端访客隐私与归因缺口**：
   - 在 `apps/mobile/ui/attentions.ts` 中让 `buildMobileTimeline` 支持消费 `attentionPlaceholders`，并新增移动端 `MobileHeldAttentionCard`（与桌面 `HeldAttentionCard` 语义一致：「等待主人确认 · 确认内容只对主人显示」）。
   - 补齐 `attentionSourceNote()` 对 `herdr` / `t3` / `bot_policy` / `person` 的来源文案。
   - 在 `MobileAttentionCard` 的 `disabled()` 中显式纳入 `guestViewerMayAnswer` 判断，与桌面端保持双保险。

### 7.2 Bot 级「权限代批」配置界面（模式 B）

- **桌面端挂载位置**：`apps/desktop/ui/features/bot-info/BotConfiguration.tsx:76` 紧邻「规矩 (`RuleConfiguration`)」之后、「技能」之前，新增 `ActionRow`：**「权限代批」**。
  - 摘要副文案实时展示当前状态：`关闭（全部人工审批）` / `低风险自动代批` / `自定义代批 · 近 7 天代批 N 次`。
  - 行右侧提供**快捷开关**（关闭 ↔ 低风险自动代批），实现一键紧急关闭。
  - 点击整行打开 `BotConfigurationDialog("approvals")` → 新组件 `ApprovalConfiguration.tsx`：
    1. 模式选择（`SegmentedTabs` 或单选组）：`全部人工审批 (推荐默认)` / `低风险自动代批` / `自定义`。
    2. 细粒度开关（开启代批后显示）：
       - 只读排查（`git status/diff`、`rg` 等）
       - 测试、Lint 与构建（`pnpm test/lint`、`cargo test` 等）
       - 工作区内文件修改（默认关闭，标注中风险）
       - 允许对 Herdr 终端启用低风险代批（默认开启，可单独关闭仅保留 T3）
       - 单事项自动代批上限（默认 20）
    3. 不可关闭的「安全底线说明卡片」（清晰告知：删文件、推送远端、`sudo`/越界路径、未知弹窗、以及共享访客触发的事项，**始终强制人工审批**）。
    4. 底部直达按钮：**「查看审批审计记录」**。
- **移动端挂载位置**：
  - 在 `packages/agent/src/multihost/panel.ts:190-208` 的 `configuration` 只读区段（仅主人视角）新增 `权限代批` 行，展示当前档位。
  - 若当前 Bot 开启了代批，在移动端 Bot 详情顶栏/配置页提供一个醒目的 **「紧急暂停代批」** 按钮（发送 `command.fwd` → `bot.approval-policy.set(botId, { mode: "manual" })`），满足「人在外面也能随时一键关掉」的刚需。

### 7.3 审批审计视图与事项详情增强

1. **Bot 级审批审计视图**（复用 `panel.query` `topic: "approvals"`）：
   - 按时间倒序展示每条 `ApprovalAuditRecord`：时间、执行器、风险徽章、操作摘要、决策结果（自动代批 / 人工批准 / 人工拒绝 / 终端处理 / 失败拦截）、关联事项标题。
   - 支持按「全部 / 仅自动代批 / 仅高危与失败」筛选。
2. **事项详情升级**（`apps/desktop/ui/features/bot-info/WorkDetail.tsx:177-179`）：
   - 将现有纯文本拼接的 `"Bot 已代批"` `ActivityCard` 升级为结构化「审批记录」列表，同时展示该事项内的自动代批与人工审批明细（向后兼容旧 `Work.botApprovals` 字符串数组）。
3. **聊天轻量回执（防刷屏）**：
   - 模式 B 自动代批**不**在聊天里刷屏弹卡片；仅当发生以下两类事件时在聊天插入一条轻提示（`kind: "notice"`，访客不可见）：
     - 熔断触发（超过上限切换回人工审批）；
     - 事项完成汇总时（可选附带一行「本次事项共自动代批 N 项低风险操作」，点击可跳事项详情查看明细）。

---

## 8. 关键技术取舍与原型验证清单

### 8.1 核心取舍说明

| 议题 | 选定方案 | 放弃方案 | 取舍理由 |
| --- | --- | --- | --- |
| **模式 B 默认档位** | 所有 Bot 默认 `manual`（显式开启） | 默认 `low_risk_auto` 或对 T3 静默保留旧自动批 | 权限代批属于敏感委托授权；默认关闭符合最小权限与用户心理预期，避免隐式放行引发信任问题。 |
| **Herdr 权限检测信号** | 强依赖 OSC 7501 `status=blocked` + 读屏校验 | 对所有终端定时全屏正则扫字 | `hc --skill` 明确警示勿凭屏幕文本猜状态；全屏扫字在代码/测试日志含 `[y/n]` 时必出致命误判。 |
| **模式 B 决策主力** | 确定性规则引擎为主（Layer 0–2），LLM 仅作为后期可选辅助（Layer 3）且永不可破底线 | 直接让 Bot LLM 全权决定是否代批 | 确定性规则 0 幻觉、微秒级延迟、抗 Prompt Injection、可 100% 单元测试证明；LLM 无法作为高危拦截边界。 |
| **未识别的 Herdr 弹窗** | 降级 `external` 卡 + 「在 Herdr 打开」按钮 | 兜底猜发 `enter` 或 `y` | 猜键一旦落错（如命中 `allow_always` 或破坏性确认）后果不可逆；降级人工跳转是最诚实安全的兜底。 |
| **Herdr 观测方式** | Phase 1 先复用现有轮询（活跃审批时收紧至 1s），Phase 4 升级 `hc events` 推送 | Phase 1 一步到位重构为长连接 `hc connect` | 遵循 **Laziness Protocol** 与增量交付：先用最小改动打通端到端与安全回传，再按实测延迟决定是否加事件流常驻连接。 |
| **审计存储位置** | `BoardStore` 独立分页文档族 `ApprovalAuditPageDoc` + `panel.query` 按需读 | 塞进 `Snapshot` | 防止多机/手机同步载荷膨胀，同时复用 `panel.ts` 现成的跨机与访客权限隔离通道。 |

### 8.2 尚未实测证明的技术假设（Phase 0 原型必测清单）

在正式修改任何生产代码前，必须用隔离 `HC_SESSION` 跑一次 Phase 0 原型脚本（遵循 `playbooks/prototype.md`），逐项**实测**以下 5 个未验证假设：

1. **各 CLI 实机 OSC 7501 与弹窗抓屏样本（待原型验证）**：
   - 在隔离 `HC_SESSION` 中分别用 `hc run --bg` 启动本机已安装的 `claude`、`codex`、`agy`、`pi`、`opencode`，触发一次只读/命令权限弹窗。
   - 实测记录每款工具的：`hc get --json` 完整 JSON（确认 `reported`、`status.state`、`status.kind`、`status.app`、`status_ms`、`turn`），以及 `hc read --lines 0 --json` 的完整可见屏文本。
   - **重点核验**：确认 `agy`（Antigravity CLI）在 Herdr 中交互运行时是否发送 OSC 7501 `blocked` 事件；若不发送，记录其替代方案（例如由 `agy` 侧补 OSC 7501，或在 DeepBot 侧默认推荐 `agy` 走原生 ACP 通道）。
2. **各 CLI 单次允许与拒绝按键实测（待原型验证）**：
   - 对每款工具实测 `hc keys --json -- <t> <key>`：验证单次允许键确实仅放行本次而不写入持久 allowlist；验证拒绝键确实仅拒绝本次工具调用而不退出整个 Agent 进程。
3. **`hc keys` 3 秒静默期中断行为实测（待原型验证）**：
   - 模拟人在终端输入后立即启动 `hc keys`，并在 1 秒内 `SIGKILL` 该 `hc keys` 子进程，实测 `herdr-core` 是否取消排队中的按键发送，还是服务端仍会继续发射。
   - 若服务端仍会继续发射，则将 `herdr-core` 增加 `if_status_ms` CAS 提升为高优先级依赖，并在文档中记录实际行为。
4. **连续双弹窗 `turn` / `status_ms` 实测（待原型验证）**：
   - 在一次 turn 内触发连续两次权限请求，实测 `hc get --json` 的 `turn` 与 `status_ms` 变化规律，校验 `blockKey` 设计无漏判。
5. **T3 Code 新旧模式回归实测（待原型验证）**：
   - 核对 T3 Code 真实连接下的 `liveApprovals` + `ToolItem` 映射进 `UnifiedPermissionProposal` 后，所有现有 T3 审批与提问场景零回归。

---

## 9. 可独立验证的分阶段实施计划

遵循 `Sequence Work into Verifiable Units` 与 `playbooks/multi-phase-plan.md`，分为 **Phase 0 至 Phase 6** 共 7 个可独立验证与提交的阶段。

### 9.1 阶段依赖关系与并行说明

```mermaid
flowchart LR
    P0["Phase 0\nHerdr 实机弹窗与按键原型\n(无业务代码改动)"]
    P1["Phase 1\n安全底座与统一策略引擎\n(修访客漏洞 + PolicyEngine + 协议模型)"]
    P2["Phase 2\n模式A后端: Herdr 弹窗解析\n与7层安全按键回传"]
    P3["Phase 3\n模式B后端: 统一代批接入\n(T3 + Herdr) + 分页审计存储"]
    P4["Phase 4\n桌面端 UI\n(统一审批卡 + Bot代批配置 + 审计)"]
    P5["Phase 5\n移动端 UI 与多机对齐\n(去T3硬编码 + Held卡 + 紧急关闭)"]
    P6["Phase 6\n可选增强: hc events 低延迟\n+ 可选 LLM 低风险辅助"]

    P0 --> P2
    P1 --> P2
    P1 --> P3
    P2 --> P3
    P3 --> P4
    P3 --> P5
    P4 --> P6
    P5 --> P6
```

- **可并行关系**：
  - `Phase 0`（纯只读/隔离原型调研）与 `Phase 1`（安全底座与协议模型）互相独立，可并行推进。
  - `Phase 4`（桌面 UI）与 `Phase 5`（移动端 UI）均只依赖 `Phase 3` 稳定的协议与后端，两者改动文件完全不重叠，可并行实施。
- **需操作者审核的关卡**：
  - `Phase 0` 完成后：确认各 CLI 实测按键映射与 `agy` 在 Herdr 中的 OSC 7501 行为。
  - `Phase 4` / `Phase 5`（交互改动）：完成后提供原生 GTK 截图与移动端界面验证证据供操作者确认。

---

### Phase 0：Herdr 实机弹窗、按键与竞态原型验证（无业务源码改动）

- **依赖**：无
- **产出物**：隔离原型验证脚本（放临时/scratch 或 `tools/verify/` 辅助脚本）与实测样本记录（各 CLI 的 `hc get --json`、`hc read --lines 0 --json` 抓屏样本，沉淀为后续单元测试 fixture）
- **核心改动**：在独立 `HC_SESSION` 中逐项实测第 8.2 节的 5 项假设，锁定 Claude Code / Codex / Antigravity / OpenCode / Pi 的准确解析规则与单次批准/拒绝按键。
- **看得到的结果**：一份经实测确认的「Agent 弹窗与按键映射表」及对应脱敏抓屏 JSON/文本测试夹具。
- **验证方式**：
  - [ ] 单元：`n/a: 本阶段不改业务代码，仅产出实测结论与 fixture`
  - [ ] 实测：隔离 `HC_SESSION` 跑通至少 Claude Code、Codex 与本机已安装的 `agy` 弹窗捕获及单次按键响应，验证拒绝键不杀进程、批准键不触发 `allow_always`
  - [ ] 性能：记录单次 `hc get --json` + `hc read --lines 0 --json` + `hc keys --json` 的实测往返耗时（P50 / P95），作为后续轮询与收敛超时阈值依据

---

### Phase 1：安全底座、协议模型与统一风险策略引擎

- **依赖**：无（与 Phase 0 可并行）
- **可改文件**：
  - `packages/agent/src/protocol.ts`
  - `packages/agent/src/wire.ts`
  - `packages/agent/src/wire-values.ts`
  - `packages/agent/src/policy/approval-policy.ts`（新增）
  - `packages/agent/src/multihost/share-access.ts`
  - `packages/agent/src/runtime/app.ts`（`openAttention`、`answerAttention`、`bot.upsert`、`bot.approval-policy.set`、`activeApprovalContext`）
  - `packages/agent/tests/policy.test.ts`、`packages/agent/tests/boundaries.test.ts`、`packages/agent/tests/runtime.test.ts`
- **核心改动**：
  1. 定义 `ApprovalExecutorMeta`、`ApprovalRiskAssessment`、`BotApprovalPolicy`、`ApprovalAuditRecord`，扩展 `RemoteRequest` / `AttentionAnswerSource` / `Bot` / `Command` 及 `wire.ts` 校验器。
  2. 实现纯函数确定性 `ApprovalPolicyEngine`（Layer 0–2：访客硬拦截、高危硬拦截、敏感路径/元字符阻断、低风险白名单、自定义前缀校验）。
  3. **根治共享访客漏洞**：在 `share-access.ts` 与 `app.ts:3534` 封死访客查看或审批任何执行器 `approval` 卡片的通道。
- **看得到的结果**：所有协议新类型通过 `agent-types` 校验；访客尝试查看或回复执行器权限审批卡一律返回脱敏占位或 `403 SHARE_OWNER_ONLY`；策略引擎对全部风险分类给出确定性判定。
- **验证方式**：
  - [ ] 单元：`pnpm --silent verify test agent-types agent` 全绿，新增 `approval-policy` 风险矩阵全覆盖测试（含 Shell 注入、符号链接逃逸、敏感文件、自定义前缀拦截）与 `boundaries.test.ts` 访客禁止审批/代批回归测试
  - [ ] 实测：`n/a: 本阶段纯后端协议与策略内核，未暴露新界面入口（由 Phase 4/5 在真实界面验收）`
  - [ ] 性能：`evaluateApprovalPolicy` 单次评估（纯命令规则）耗时 `< 2 ms`，含 `realpath` 路径校验 `< 10 ms`（在单元测试中做 1000 次基准断言）

---

### Phase 2：模式 A 后端 — Herdr 终端权限解析与 7 层安全按键回传

- **依赖**：Phase 0、Phase 1
- **可改文件**：
  - `packages/agent/src/connectors/port.ts`
  - `packages/agent/src/connectors/herdr-approval-adapters.ts`（新增）
  - `packages/agent/src/connectors/herdr-dispatch.ts`
  - `packages/agent/src/connectors/herdr.ts`
  - `packages/agent/src/runtime/app.ts`（去 `"T3 Code"` 硬编码，支持 `resolvedBy: "herdr"` 与 `answeredVia: { kind: "herdr" }`）
  - `packages/agent/src/main.ts`（向 `HerdrConnector` 注入 `activeApprovalContext`）
  - `packages/agent/test/fixtures/herdr-core.ts`、`packages/agent/test/herdr.test.ts`、`packages/agent/tests/runtime.test.ts`
- **核心改动**：
  1. `HerdrDispatch.observe()` 补采 `status_ms`、`reported`、`screen`；构建基于 `round:turn:statusMs:fingerprint` 的 `blockKey`；开启 `capabilities().permissionRelay = true`。
  2. 实现基于 Phase 0 实测结果的 `HerdrAgentApprovalAdapter` 注册表，将 `blocked(permission)` 归一化为带 `executor`、`risk`、`screenExcerpt` 的 `Report({ kind: "permission", remoteRequest: { kind: "approval", ... } })`；未识别或 `auth` 弹窗安全降级为 `remoteRequest: { kind: "external" }`。
  3. 实现 `HerdrDispatch.respondRequest()` 与完整 7 层防误发回传协议（单飞锁、6 点前置核验、屏幕指纹比对、`hc keys --json` 回传、4s 状态收敛确认、用户在 Herdr 抢先处理自动收敛、崩溃重试幂等）。
- **看得到的结果**：Herdr 终端请求权限时，DeepBot 账本自动打开结构化 `Attention` 审批卡；收到 `attention.reply` 后安全回传按键并收敛为 `resolved`。
- **验证方式**：
  - [ ] 单元：`pnpm --silent verify test agent-types agent` 全绿；扩展 `fakeHerdr` 支持 `keys`、`status_ms` 与并发状态突变，覆盖：正常批准/拒绝、用户在 Herdr 抢先处理、弹窗指纹变化拒发、连续双弹窗、退回 Shell 拦截、发键未收敛报错、Sidecar 重启幂等
  - [ ] 实测：在隔离 `HC_SESSION` + 隔离 `DEEPBOT_DATA_DIR` 下用真实 `hc` 启动真实测试终端/CLI，验证 DeepBot 捕获弹窗并通过 `attention.reply` 成功放行且无多余按键泄漏
  - [ ] 性能：从终端进入 `blocked` 到账本打开 `Attention` 卡延迟 `<= 3.0 s`（活跃审批期间 `<= 1.5 s`）；`respondRequest` 端到端回传收敛延迟在无人工输入冲突时 `<= 2.0 s`（以 Phase 0 基线对照）

---

### Phase 3：模式 B 后端 — 统一分级代批接入（T3 + Herdr）与分页审计持久化

- **依赖**：Phase 1、Phase 2
- **可改文件**：
  - `packages/agent/src/connectors/t3-approvals.ts`
  - `packages/agent/src/connectors/t3code.ts`
  - `packages/agent/src/connectors/herdr-dispatch.ts`
  - `packages/agent/src/work/approval-audit.ts`（新增）
  - `packages/agent/src/work/board-store.ts`
  - `packages/agent/src/multihost/panel.ts`（`configuration` 显示代批策略、`topic: "approvals"` 分页审计、访客隔离）
  - `packages/agent/src/runtime/app.ts`（写入审计、熔断计数与 `notice` 提醒）
  - `packages/agent/test/connectors.test.ts`、`packages/agent/test/peer-panel.test.ts`、`packages/agent/tests/runtime.test.ts`
- **核心改动**：
  1. 拆除 `t3-approvals.ts` 旧无开关 `canAutoApprove`（遵循 **Migrate Callers Then Delete Legacy APIs**），T3 Code 与 Herdr 统一调用 `ApprovalPolicyEngine` + `activeApprovalContext`。
  2. 为 `T3CodeConnector` 补齐 `executor: { kind: "t3", ... }` 与 `risk` 评估字段；对模式 B 放行的请求自动执行单次批准并携带 `approvalAudit` 落盘，不弹人工审批卡；超熔断上限自动转人工并推送 `notice`。
  3. 在 `BoardStore` 落地 `ApprovalAuditPageDoc` 分页存储，通过 `panel.query(topic: "approvals")` 暴露给桌面与移动端（对访客严格返回 `ownerOnly()`）。
- **看得到的结果**：按 Bot 开启 `low_risk_auto` 后，T3 与 Herdr 的 `pnpm test` / `git status` 等低风险请求自动放行并记入审计日志；`rm -rf` / `git push` / 越界路径 / 访客发起任务全部强制弹出人工审批卡；一键切回 `manual` 立即生效。
- **验证方式**：
  - [ ] 单元：`pnpm --silent verify test agent-types agent` 全绿，覆盖 T3 与 Herdr 在 `manual` / `low_risk_auto` / `custom` 三档下的放行、硬拦截、熔断、实时关闭、访客禁代批、审计分页与 `BoardStore` 重启持久性
  - [ ] 实测：运行隔离实例，分别测试 Bot 开启/关闭代批时的 T3/Herdr 模拟请求，并通过 `pnpm --silent verify api snapshot` 及 `panel.query` 核验持久化与审计记录
  - [ ] 性能：`Snapshot` 体积增幅 `< 1 KB / Bot`（审计不进入 `Snapshot`）；单 Bot 500 条审计记录下 `panel.query(topic: "approvals")` 分页查询耗时 `< 20 ms`

---

### Phase 4：桌面端 UI — 统一审批卡片、Bot 代批配置与审批审计视图（需操作者审核）

- **依赖**：Phase 3
- **可改文件**：
  - `apps/desktop/ui/state/t3-thread.ts`（修复 `isT3Request` 不再误判 Herdr）
  - `apps/desktop/ui/state/runtime.ts`、`apps/desktop/ui/state/ui.ts`
  - `apps/desktop/ui/components/ChoiceCard.tsx`
  - `apps/desktop/ui/features/chat/AttentionCard.tsx`
  - `apps/desktop/ui/features/bot-info/BotConfiguration.tsx`
  - `apps/desktop/ui/features/bot-info/ApprovalConfiguration.tsx`（新增）
  - `apps/desktop/ui/features/bot-info/ApprovalAuditPanel.tsx`（新增）
  - `apps/desktop/ui/features/bot-info/WorkDetail.tsx`
  - `apps/desktop/tests/` 新增组件与状态测试
  - `tools/verify/scenarios/` 新增原生 GTK 验收场景、`tools/verify/plan.mjs` 登记 `COVERAGE`、`.agents/skills/verify-deepbot/features/` 补充文档
- **核心改动**：
  1. `AttentionCard` 展示执行器来源、风险分级徽章、Herdr 终端摘录展开、「在 Herdr 打开」兜底按钮与多来源归因文案。
  2. `BotConfiguration` 紧邻「规矩」新增「权限代批」入口与快捷关闭开关，二级弹窗支持档位、类别、Herdr 单独开关、安全底线说明与审计入口。
  3. 升级 `WorkDetail` 审批记录展示并接入 Bot 级审计列表。
- **看得到的结果**：桌面端聊天流直接一键审批 Herdr / T3 权限并显示风险等级；Bot 配置页清晰可控且可查完整审计记录。
- **验证方式**：
  - [ ] 单元：`pnpm --silent verify test desktop verify` 全绿
  - [ ] 实测：用 `verify-deepbot` 原生 GTK 实例运行新增审批场景，拍摄**改前改后原生截图**（覆盖：Herdr 低/高危审批卡片点击批准与拒绝、点击「在 Herdr 打开」、Bot 配置页开关代批、查看审计列表、访客视角 `HeldAttentionCard`），确认 `result.json` 全部通过
  - [ ] 性能：`n/a: UI 增量渲染与现有 ChoiceCard / BotConfigurationDialog 同构，审计列表已分页每次仅渲染 50 条以内`

---

### Phase 5：移动端 UI 与多机同步对齐（可与 Phase 4 并行，需操作者审核）

- **依赖**：Phase 3
- **可改文件**：
  - `apps/mobile/ui/AttentionCard.tsx`
  - `apps/mobile/ui/attentions.ts`
  - `apps/mobile/ui/client.ts`（支持 `bot.approval-policy.set` 紧急关闭与 `attentionPlaceholders` 缓存）
  - `apps/mobile/App.tsx`
  - `apps/mobile/tests/` 新增审批卡片、占位卡与紧急关闭测试
- **核心改动**：
  1. 去除移动端卡片 `"T3 Code"` 硬编码，展示执行器来源与风险分级（极高危视觉警示）。
  2. 补齐移动端 `MobileHeldAttentionCard`、`guestViewerMayAnswer` UI 禁用与完整 `attentionSourceNote`。
  3. 在移动端 Bot 配置只读页展示代批状态，并在开启状态下提供所有者专属「紧急暂停代批」按钮。
- **看得到的结果**：手机端可一键批准/拒绝 Herdr 与 T3 权限，可随时紧急关闭任意 Bot 代批；访客在手机端只看到脱敏占位卡，零信息泄露。
- **验证方式**：
  - [ ] 单元：`pnpm --silent verify test mobile` 全绿
  - [ ] 实测：运行多机/移动端 relay 集成测试验证手机点击 Herdr 审批卡经 E2EE `command.fwd` 回传宿主并双端状态同步，以及手机端紧急关闭代批即时生效
  - [ ] 性能：`n/a: 复用现有 E2EE `command.fwd` 与 `thread.delta` 增量链路，无额外轮询开销`

---

### Phase 6（可选增强）：`hc events` 实时事件流与可选 LLM 低风险辅助评估

- **依赖**：Phase 4、Phase 5
- **可改文件**：
  - `packages/agent/src/connectors/herdr-events.ts`（新增共享事件订阅管理器）
  - `packages/agent/src/connectors/herdr-dispatch.ts`
  - `packages/agent/src/policy/approval-llm-assist.ts`（新增，严格位于 Layer 3 且默认关闭）
  - `packages/agent/test/herdr.test.ts`、`packages/agent/tests/policy.test.ts`
- **核心改动**：
  1. 接入 `hc events --label deepbot.started=1 --json` 推送，降低弹窗出现与终端抢先处理的同步延迟，并在断线时自动回退轮询。
  2. （仅在用户需要时）启用 `llmAssistLowRisk` 开关：严格限制在 Layer 0–1 硬拦截之后，只对工作区内无元字符的未知低风险命令做 3s 超时只读复核，异常一律 Fail-Closed。
- **看得到的结果**：Herdr 弹窗几乎零感知延迟出现在聊天流中，用户在 Herdr 手动处理后手机/桌面卡片瞬时收敛。
- **验证方式**：
  - [ ] 单元：`pnpm --silent verify quick --all` 全绿，覆盖 `hc events` 断线重连、`missed` 快照重同步及 LLM 辅助超时/注入 Fail-Closed 测试
  - [ ] 实测：隔离 `HC_SESSION` + 原生 GTK 实测 Herdr 弹窗出现到卡片渲染端到端延迟
  - [ ] 性能：对比 Phase 2 基线（~1.5–3.0 s），开启 `hc events` 后弹窗出现到 `Attention` 入账延迟 P95 `< 400 ms`（超过 `800 ms` 判失败）

---

## 10. 总结：交接评审检查清单

- **方案文档路径**：`docs/executor-permission-approval-design.md`
- **仓库状态**：本轮未修改任何业务源码，未产生 git commit。
- **建议评审重点**：
  1. 确认 **模式 B 默认档位为 `manual`**（废弃旧版无开关静默 T3 自动代批，改为按 Bot 显式开启）的产品策略。
  2. 确认 **共享访客红线 G1–G4**（封死现有 `share-access.ts:41-45` 对执行器 `approval` 的放通，并禁止访客触发的任务走任何 Bot 自动代批）。
  3. 确认先启动 **Phase 0（Herdr 实机弹窗与 `hc keys` 3s 静默期中断原型）+ Phase 1（安全底座与统一策略引擎）** 并行推进。
