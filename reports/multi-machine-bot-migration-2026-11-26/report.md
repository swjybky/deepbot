# DeepBot 多机协同与 Bot 完整迁移产品及技术方案调研报告

> **调研日期**：2026-11-26  
> **调研依据**：T3 Code 本机只读 MCP 工具实测、T3 Code 公开与内部设计文档、DeepBot 仓库现行源码与历史官方 T3 验收记录、隔离双 SQLite 实例合成实证（[`probe.mjs`](file:///home/swj/project/deepbot/reports/multi-machine-bot-migration-2026-11-26/probe.mjs)）。  
> **范围声明**：本次**仅做调研、只读实证、隔离合成实验与方案设计**；未改动任何产品代码，未部署云服务，未连接或迁移真实 Bot，未写入正式用户数据目录，未复制任何真实凭据，也未执行任何删除操作。

---

## 1. 执行摘要与核心推荐结论

### 1.1 一页决策结论

| 维度 | 推荐 MVP 方案 | 核心理由 |
| --- | --- | --- |
| **身份与发现** | **最简同账号登录 + 轻量协调服务（Coordinator）** | 满足「两台电脑登录同一个账号即可自动互相看见对话与派活」，避免 T3 式手工在每台设备重复生成/粘贴配对码；免费个人场景只需极薄的账号与设备目录表。 |
| **网络传输** | **优先私网直连（LAN / Tailscale），NAT 不通时按需走协调端加密中继（Relay）** | 借鉴 T3「控制面与数据面解耦」思想：平时设备目录与心跳走协调面，大体积消息流/图片/迁移包优先端到端加密直连；跨公网无 VPN 时自动回退到带端到端鉴权的中继转发。 |
| **权威归属** | **严格宿主权威（Host Authority）+ 本地 Sidecar 多机聚合代理** | 借鉴 T3 与 DeepBot 现有 `agent.lock` 架构：每个 Bot 在同一时刻**有且仅有唯一一台运行宿主（Home Host）**；本地 NSH 桌面端继续只与本机 Sidecar 走 JSON-lines，由本机 Sidecar 聚合多台在线主机并转发远程命令。 |
| **单主机硬约束** | **租约纪元 `ownerEpoch` + 协调层 `CAS` + 冷启归属门槛（Cold-Boot Gate）+ `Fencing`** | 绝不靠多端写合并或离线代跑掩盖并发写；**MVP 禁止离线强迁**；可迁移 Bot 冷启动必须经协调层核验归属（离线不可验证时锁为只读），冻结期间协调层未知或不可达时永不自动解冻，旧镜像重连自动 `FENCED_OUT`。 |
| **右键 Bot 迁移** | **「持久冻结（停稳）→ 打包校验 → 目标导入 → CAS 切租约 / 未知冻结裁决 → 原子确认撤销或原机封存清理」可恢复状态机** | `pi-durable` 使用全库共享的整数自增 `record_ids`（实测两台主机 100% 在低位 ID 碰撞），不能拷贝 SQLite 行，必须走逻辑 Bundle 导出并在目标库通过公共事务重映射 ID、重设 `projectedEntries` 水位并重写工作区路径。 |

### 1.2 对用户最后一句的显式语义理解（重点边界）

> **用户原话**：「……然后还有一个点事，bot迁移，右击bot，可以进行bot信息直接全部迁移到宁外一台电脑，宁外一台电脑数据封存，清空。一个bot只运行在一个主机之上，」

经结合上下文（「把 Bot 迁往另一台电脑，并且一个 Bot 只运行在一个主机之上」）语义消歧，本方案**显式按如下口径理解并设计**：

- **目标主机（迁入端）**：在收到协调层持久权威确认 `cutoverReceipt` 且确认原机已持久冻结、在途执行停稳后，成为该 Bot **唯一活跃运行宿主**，在可用区（活跃账本、侧栏本机区、对话与工作区）继续运转。
- **原主机（迁出端，「宁外一台电脑」）**：迁移切换成功后，原主机上该 Bot 的**本机活跃副本**先**完整封存（Archive）**为只读归档包并写入不可执行墓碑（Tombstone），随后将其**清出本机可用区（Eviction from Active Zone）**——即从原机本机活跃 `deepbot.ledger`、分页文档、侧栏「本机」列表与活跃 `bots/<id>/workspace/` 移除，确保原机不再执行或复活；**同时在两台电脑同账号在线时，原机侧栏仍可通过多机聚合代理看到该 Bot 位于目标机的「远端视图」并远程查看或转发操作**。迁移阶段本身不立即物理销毁归档包。

为避免实现与产品语义混淆，**封存、清出可用区、后续物理删除**三者严格区分如下：

| 阶段 / 动作 | 操作对象与位置 | 对运行态与空间的影响 | 是否可逆 / 恢复方式 | 触发时机 |
| --- | --- | --- | --- | --- |
| **1. 封存（Archive）** | 原机写入独立只读目录 `~/.deepbot/archives/migrated-out/<botId>-e<epoch>-<migrationId>/`（含 `bundle.json`、原 `workspace/` 移动目录、`tombstone.json` 与 SHA-256 清单） | **不删除任何历史字节**；仅保留完整冷备份与审计墓碑（记录新宿主 `newHomeHostId` 与新纪元 `newEpoch`） | 可逆（回滚或审计查验；但不能绕过协调层恢复为活跃主权） | 迁移状态机 `SOURCE_ARCHIVING_AND_EVICTING` 阶段，必须在目标机 `TARGET_ACTIVATED` 之后执行 |
| **2. 清出本机可用区（Eviction）** | 原机本机活跃 `deepbot.ledger`（`bots/threads/messages/works/assignments/artifacts/attentions/rules/routines/memories/reports/approvals/projectedEntries`）、`deepbot.messages` 分页文档、活跃 `bots/<id>/workspace/`（以目录 `rename` 移入封存区） | **原机本机活跃账本、本地执行权、定时例行、`history_search` 及侧栏「本机」列表彻底清零该 Bot**；但在同账号在线时，原机侧栏仍可展示目标机上的**远端只读/转发视图**；`chat-images/<sha256>` 须经跨 Bot 引用计数后决定保留或移入封存 | 在封存未过期前可由审计追溯；本机可用区已恢复干净，原机不再持有活跃执行权 | 紧接原机封存校验落盘后在同一本地迁移确认步完成 |
| **3. 后续物理删除（Physical Purge）** | 删除原机归档包、释放零引用本地图片，以及在 `session.sqlite` 清理孤立 `conversations`/`entries` 并按需 `VACUUM` | **彻底不可恢复的磁盘释放** | 不可逆 | 仅当用户在「设置 → 归档管理」显式确认永久删除，或保留窗口期（如默认 30 天）到期后由独立 GC 执行 |

---

## 2. 核心概念区分：三种极易混淆的跨机能力

在多机场景下，DeepBot 必须从产品与技术上把**「同一 Bot 跨设备交互」「单 Bot 调用远端执行器」「主管 Bot 跨主机自动派工」**三件事彻底分开，避免权限边界与所有权混乱：

```mermaid
flowchart LR
  subgraph C1["场景 A：跨设备操作同一 Bot（本次核心）"]
    direction LR
    UI_B["电脑 B 桌面界面"] -- "同账号远程查看/发消息/派工<br/>(透传用户身份 person/me)" --> Sidecar_A["电脑 A Sidecar<br/>(Bot X 唯一宿主)"]
    Sidecar_A -- "写 dm:bot-x 账本<br/>本地 self / 本地执行" --> Work_X["Work.ownerBotId = Bot X<br/>运行在电脑 A"]
  end

  subgraph C2["场景 B：单 Bot 使用远端执行器（仓库已实现）"]
    direction LR
    Bot_A["电脑 A 上的 Bot X<br/>(ownerBotId = Bot X)"] -- "t3-remote-* MCP / WSS<br/>(t3-pairing + t3-approvals)" --> T3_B["电脑 B 上的 T3 Code<br/>(environmentId 固定)"]
  end

  subgraph C3["场景 C：主管 Bot 跨所有者自动派工（未来组合）"]
    direction LR
    Sup_A["电脑 A 主管 Bot A"] -- "team_assign + 显式成员授权<br/>(不穿透私聊与模型密钥)" --> Mem_B["电脑 B 成员 Bot B<br/>(Work.ownerBotId = Bot B)"]
    Mem_B -- "终态汇报摘要" --> Sup_A
  end
```

| 对比维度 | 1. 另一设备给同一 Bot 发消息 / 派工 | 2. 单 Bot 使用远端执行器（`t3-remote-*`） | 3. 主管 Bot 跨所有者自动派工 |
| --- | --- | --- | --- |
| **操作主体** | **同一个人类用户**（在电脑 B 的界面上） | **电脑 A 上的 Bot X**（在自己单聊内决策） | **电脑 A 上的主管 Bot A**（受托管理成员） |
| **目标归属（`ownerBotId`）** | 仍是 **Bot X**（运行在电脑 A） | 仍是 **Bot X**（运行在电脑 A） | 转移为 **成员 Bot B**（运行在电脑 B） |
| **权限与隔离模型** | 全量视图：用户本人可查看 Bot X 的历史、动态、资料库并发送 `message.send`、`work.cancel` | 执行委托：Bot X 将 `Assignment` 交给电脑 B 的 T3，只读回该线程摘要与审批请求 | 最小授权隔离：沿用 [`bot-supervision-investigation-2026-11-25/report.md`](file:///home/swj/project/deepbot/reports/bot-supervision-investigation-2026-11-25/report.md)，A 不可读 B 的私聊/记忆/人设，只能在授权内 `team_assign` |
| **执行落点** | 电脑 A（Bot X 宿主机；其 workspace、本地 `self` 均在电脑 A） | 执行进程在电脑 B 的 T3 项目目录；账本与验收在电脑 A | 账本、动态页、执行与验收均在 **电脑 B（Bot B 宿主机）** |
| **现行状态** | **本次调研设计（MVP 核心）** | **已实现**（见 [`t3-remote.ts`](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-remote.ts) 与 [`remote-t3-lan` 报告](file:///home/swj/project/deepbot/test/connectors/2026-11-25/002800-remote-t3-lan/report.md)） | **仅跨机能力叠加上一层主管授权**（现状单机主管仅配置了 `supervisor/memberBotIds`，见 [`supervisor.ts`](file:///home/swj/project/deepbot/packages/agent/src/bot/supervisor.ts)） |

---

## 3. T3 Code 多机机制实证核对（严格分离事实与推断）

按照调研纪律，以下把查核到的 T3 Code 机制严格划分为四类来源，完整记录归档于 [`t3-readonly-evidence.json`](file:///home/swj/project/deepbot/reports/multi-machine-bot-migration-2026-11-26/t3-readonly-evidence.json)。

### 3.1 已观察事实（本机只读工具 + 仓库源码 + 仓库内双机测试实证）

1. **本机 T3 环境只读实测（`observed_local_tool`，2026-11-26）**：
   - 调用 `t3_environment_read` 返回本机环境指纹：`environmentId = "34627e16-86eb-46bb-87fe-b564ceb2383d"`，`label = "nxnj"`，`serverVersion = "0.1.13-nightly.20261125.5258"`，`platform = { os: "linux", arch: "x64", machine: "desktop" }`。
   - 调用 `t3_environment_links` 返回：`environmentId = "34627e16-86eb-46bb-87fe-b564ceb2383d"`，`links = []`，提示 `"Not listed: not linked yet. Call t3_environment_link with a hint from the user's words."`。可见当前对话尚未活跃连接其它电脑，但已清晰暴露了 T3 的多机路由签名。
   - 调用 `orchestrator_capabilities` 核实到：几乎所有跨线程/跨机 MCP 工具（`t3_thread_list`、`t3_thread_read`、`t3_thread_send`、`t3_thread_wait`、`t3_thread_interrupt`、`t3_project_*`、`delegate_task`、`t3_environment_link` / `unlink`）均通过显式可选的 **`environmentId`** 参数把请求路由到目标环境。

2. **DeepBot 仓库内已实现的 T3 远端对接与官方实测（`observed_repo_evidence`）**：
   - **环境身份发现与强绑定**：[`t3-pairing.ts:152-164`](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-pairing.ts#L152-L164) 通过 `GET /.well-known/t3/environment` 获取远端唯一不变的 `environmentId`（仓库 [`official-t3-descriptor.json`](file:///home/swj/project/deepbot/test/connectors/2026-11-24/234200-remote-t3/artifacts/official-t3-descriptor.json) 实测官方服务 `0.1.12-nightly.20261124.5178` 返回 `{"environmentId":"87bdc58a-de5d-44e7-8a44-d0972fa5c065","serverVersion":"0.1.12-nightly.20261124.5178"}`）。[`t3-remote.ts:49-51`](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-remote.ts#L49-L51) 与 [`t3code.ts:97-108`](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3code.ts#L97-L108) 在保存配置及每次远端调用前校验 `environmentId`，地址变更时若 `environmentId` 不一致直接拒绝。
   - **双凭证分离（派活 OAuth PKCE vs 设备审批 Token Exchange）**：
     - 派活凭证（[`t3-pairing.ts:73-112`](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-pairing.ts#L73-L112)）：把短生命周期配对码/链接通过 `/oauth/mcp/register` → `/oauth/mcp/decision`（带 S256 PKCE 与权限等级 `READ/SUPERVISED/EDITS/AUTO/FULL`）→ `/oauth/mcp/token` 兑换为持久 MCP Bearer Token；允许 HTTPS、本机回环和 RFC 1918 / IPv6 ULA 私网 HTTP，并显式设置 `redirect: "error"`（[`http.ts:16-20`](file:///home/swj/project/deepbot/packages/agent/src/runtime/http.ts#L16-L20)）。
     - 审批设备会话（[`t3-pairing.ts:115-139`](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-pairing.ts#L115-L139) 与 [`t3-approvals.ts:48-123`](file:///home/swj/project/deepbot/packages/agent/src/connectors/t3-approvals.ts#L48-L123)）：使用 `POST /oauth/token` 的 `token-exchange` 换取带 `orchestration:read orchestration:operate` scope 的设备 token，经 `/api/auth/websocket-ticket/rpc` 换短票据连 `/ws?orchestrationProtocol=2` 获取线程投影与批复；传输层**严格禁用非回环明文 HTTP**（仅允许 HTTPS/WSS 或回环）。
   - **桌面深链路由**：[`t3-thread.ts:88-89`](file:///home/swj/project/deepbot/apps/desktop/ui/state/t3-thread.ts#L88-L89) 使用 `t3code://threads/<environmentId>/<threadId>` 直接把桌面窗口定位到指定环境的线程。
   - **双机隔离验证历史**：[`234200-remote-t3`](file:///home/swj/project/deepbot/test/connectors/2026-11-24/234200-remote-t3/report.md) 与 [`002800-remote-t3-lan`](file:///home/swj/project/deepbot/test/connectors/2026-11-25/002800-remote-t3-lan/report.md) 已使用官方 T3 二进制验证过跨机项目发现、HTTPS/WSS 审批、断线重启后按原 `environmentId` 续接。

### 3.2 T3 Code 公开与内部设计机制（`public_t3_docs`）

结合 `pingdotgg/t3code` 公开文档与设计说明（`docs/user/remote-access.md`、`docs/internals/t3-connect.md`、`docs/internals/remote.md`、`docs/internals/environment-auth.md`）：

1. **宿主权威与稳定 `environmentId`**：每台运行 T3 server 的主机生成并持久化自己的 `environmentId`（如 `~/.t3/userdata/environment-id`），即使更换网络出口（LAN / Tailscale / SSH / T3 Connect）或重启服务，环境 ID 保持不变；文件、Git 仓库、执行器进程与持久数据永远归宿主所有，客户端仅是投影与控制视图。
2. **T3 Connect 同账号登录与控制/数据分离**：
   - 用户登录同一个云端账号（T3 采用 Clerk；免费版支持最多 3 台主机，手机和浏览器不计入限额）。
   - 主机侧拉起 `cloudflared`（出站 QUIC/HTTP2 端口 `7844`）建立托管隧道；中继控制面（`relay.t3.codes` Cloudflare Worker）只负责环境注册、账号配额管理、隧道分配与短凭证引导，**常规 HTTP/WebSocket 会话数据直达主机隧道域名，不经 Worker 代理**，并在长期闲置后回收隧道。
3. **设备安全审批与 DPoP 防重放**：开启 `requireConnectDeviceApproval` 后，主机不盲信云中继，而是校验客户端 DPoP（Demonstrating Proof-of-Possession）密钥指纹；未受信任的新设备挂起并生成 10 分钟有效的短码，需已授权设备或 `t3 auth connect-device approve <code>` 批准；闲置 30 天会话失效。
4. **多路由 Failover 与 Linked Environments**：同一环境可注册多条端点并按序探测故障转移；Labs 中的 Linked Environments 允许两台 T3 主机互相配对 `/mcp`（默认单向，可配双向），跨机委派时透传不可变 `linkOrigin` 以强制执行权限边界。
5. **离线处理**：客户端心跳超时（约 15 秒）显示重连横幅；主机离线或窗口关闭（未装后台服务时）即不可达，离线主机不能执行远程命令、批量修改设置时直接跳过；仅 Webhook 触发器支持开启可选离线暂存（`HookInboxObject` Durable Object）。

### 3.3 明确标注的未核实/推断边界（`inference_or_unverified`）

- **未实测项 1**：本对话仅对本机 T3 执行了只读元数据查询（`links: []`），未在真实 Linux + Mac 两台物理机间执行 `t3_environment_link` 或账号登录联调。
- **未实测项 2**：T3 客户端在远端主机离线时是否本地持久化完整历史线程正文以及具体缓存淘汰策略，公开摘录未覆盖到底层源码行，报告中**不把离线前端全量缓存当成 T3 既定事实**。
- **架构推断**：DeepBot 是个人 Bot 应用（无多租户计费、无需暴露自动化 Webhook、不依赖 Cloudflare Tunnel 商业基础设施），因此应**吸收 T3 的架构骨架，替换其云设施实现**（用最简同账号 + 轻量协调/按需中继替代 Clerk + `cloudflared`），并在此之上补充 T3 所不具备的 **「Bot 跨主机完整迁移 + 原机封存清理」** 状态机（T3 中环境与线程强绑定在原地，不迁走运行态线程）。

---

## 4. DeepBot 现状盘点、调查假设与隔离合成实证

### 4.1 与多机和 Bot 迁移强相关的现行源码盘点

| 模块 / 存储对象 | 精确源码位置 | 现状事实 | 对多机与迁移的约束影响 |
| --- | --- | --- | --- |
| **运行进程与数据目录** | [`main.ts:23-49`](file:///home/swj/project/deepbot/packages/agent/src/main.ts#L23-L49)<br>[`data-directory.ts:9-23`](file:///home/swj/project/deepbot/packages/agent/src/runtime/data-directory.ts#L9-L23)<br>[`sidecar.rs:46-141`](file:///home/swj/project/deepbot/apps/desktop/src/sidecar.rs#L46-L141) | 单桌面由 Rust 拉起一个 Node sidecar，通过 stdio JSON-lines 通信；`agent.lock` 以 PID 锁定 `dataDir` 单写者。 | 每台电脑的 Sidecar 本身就是天然的「本地主机网关」；新增远程网络监听与协调连接放进 Sidecar，NSH 桌面端无需大改传输架构。 |
| **主账本与分页归档** | [`ledger.ts:45-96`](file:///home/swj/project/deepbot/packages/agent/src/work/ledger.ts#L45-L96)<br>[`app.ts:717-799`](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L717-L799)<br>[`app.ts:857-941`](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L857-L941) | `deepbot.ledger` 每会话只保留最近 `CHAT_RECENT_WINDOW = 40` 条活跃消息，超出部分按 40 条/页拆入 `deepbot.messages` 文档族（键 `<threadId>:<chunkIndex>`），入库时已提前固化 `replyText`。 | **迁移必须同时搬运活跃消息与全部 `deepbot.messages` 分页文档**，不能只读 `snapshot.messages`（否则 40 条之前的历史全部丢失）；远程看历史也要按页拉取，避免 `sync` 全量爆包。 |
| **SQLite 与 Pi 会话表** | [`session.ts:5-11`](file:///home/swj/project/deepbot/packages/agent/src/storage/session.ts#L5-L11)<br>[`migrations.js:7-83`](file:///home/swj/project/deepbot/packages/agent/node_modules/@earendil-works/pi-durable/dist/storage/sqlite/migrations.js#L7-L83) | `session.sqlite` 含 `durable_metadata`（全局 `next_id`）、`record_ids`（5 类记录共用自增整数主键！）、`conversations`、`entries`、`tasks`、`submissions`、`documents`、`document_revisions`。 | 两台独立电脑的主键从 `2` 开始递增，**必然发生整数 ID 重叠碰撞**；`thread.conversationId`、`assignment.sessionRef.conversationId`、`entry.head`、`entry.edits[].target` 与 `ledger.projectedEntries[threadId]` 在迁移入库时必须全部重映射！ |
| **模型会话与防重投水位** | [`app.ts:1102-1116`](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L1102-L1116)<br>[`app.ts:3045-3115`](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L3045-L3115)<br>[`self.ts:149-160`](file:///home/swj/project/deepbot/packages/agent/src/bot/self.ts#L149-L160) | 每个 Bot 1 条常驻前台 `Conversation`；每个 `self` 事项独立创建/复用后台 `Conversation`；`projectForeground()` 扫描 `id > projectedEntries[threadId]` 的 `pi.assistant` 条目并写入消息。 | 导入历史 `entries` 时若漏写或错写 `projectedEntries[threadId]`，目标机首次 `tick()` 会把所有旧助手回复重新投影成重复气泡！ |
| **聊天图片附件** | [`chat-images.ts:43-117`](file:///home/swj/project/deepbot/packages/agent/src/runtime/chat-images.ts#L43-L117)<br>[`app.ts:1467-1486`](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L1467-L1486) | 图片按内容 SHA-256 存入 `<dataDir>/chat-images/<sha256>`，消息里只存 `{ id, name, mimeType }`。不同 Bot 发相同图片共用同一文件。 | 1. 迁移必须扫描**活跃+全部归档页**提取 `images[].id` 搬运文件；<br>2. 原机清理时**必须跨其余 Bot 做引用计数**，不可直接删文件；<br>3. 远程查看不能走 `file://` 本地路径，必须走 `delivery: "data"` 流回前端。 |
| **Bot 工作区与连接目录** | [`app.ts:1027-1035`](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L1027-L1035)<br>[`app.ts:1158-1190`](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L1158-L1190)<br>[`gate.ts:51-67`](file:///home/swj/project/deepbot/packages/agent/src/policy/gate.ts#L51-L67) | `workspace` 固定衍生自 `dataDir/bots/<botId>/workspace/`；`bot.folders[]` 与 `settings.connectedFolders` 是本机绝对路径，校验严格依赖 `realpath`。 | 迁移后 `bot.workspace`、`work.cwd`、`assignment.brief.cwd`、`artifact.path` 中的原工作区前缀必须重写到新机路径；本机项目 `folders[]` 无法在异机直接生效，需在目标机标为「来源主机路径（不可直访）/待重绑」。 |
| **连接器、模型与凭据** | [`model-config.ts:14-83`](file:///home/swj/project/deepbot/packages/agent/src/runtime/model-config.ts#L14-L83)<br>[`models.ts:43-50`](file:///home/swj/project/deepbot/packages/agent/src/runtime/models.ts#L43-L50)<br>[`connectors/config.ts:35-167`](file:///home/swj/project/deepbot/packages/agent/src/connectors/config.ts#L35-L167)<br>[`support.ts:35-67`](file:///home/swj/project/deepbot/packages/agent/src/connectors/support.ts#L35-L67) | API Key 存在各自 `models.json`（0600），`~/.codex/auth.json` 只读不复制；T3/MCP 密钥存在 `connectors.json`（0600）；T3/ACP 派工记录存在 `connectors/<id>/<sha256>.json`。 | **严禁跨机复制 `models.json`、Codex Auth 或 `connectors.json` 密钥**；迁移只携带 `modelConfigHint`（用于同名/同模型自动匹配或回落目标机默认模型），凭据始终由各宿主本地持有。 |
| **主管关系与现行删除逻辑** | [`supervisor.ts:6-53`](file:///home/swj/project/deepbot/packages/agent/src/bot/supervisor.ts#L6-L53)<br>[`app.ts:1587-1632`](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L1587-L1632) | `applyBotSupervisor` 与 `migrateBotSupervisors` 只校验本机 `bots[]`，非本机成员会在重启时被静默清掉；`bot.delete` 强制 `至少保留一个 Bot`，且不删磁盘工作区和 SQLite 行。 | 1. 跨主机主管关系需要把成员引用升级为 `memberRef` 并免除单机清理；<br>2. 迁出原机的最后 1 个 Bot 不能复用 `bot.delete`；<br>3. 原机清理必须有专属 `migrate_evict` 路径。 |
| **桌面 UI、未读与断线重连** | [`Sidebar.tsx:102-194`](file:///home/swj/project/deepbot/apps/desktop/ui/features/sidebar/Sidebar.tsx#L102-L194)<br>[`unread.ts:12-58`](file:///home/swj/project/deepbot/apps/desktop/ui/state/unread.ts#L12-L58)<br>[`agent.ts:33-124`](file:///home/swj/project/deepbot/apps/desktop/ui/services/agent.ts#L33-L124) | 侧栏右键菜单由 `Menu.popup` 驱动；未读状态 `readAt/marked` 存在本机 NSH Storage（`unread.ts`）；重连时发 `sync(afterSeq)` 并重放 `pending` 队列中未 ack 命令。 | 迁移或远程查看后，UI 需以 `hostId:botId`（或全局稳定 `botId`）处理未读；且不能再假设整份 `Snapshot` 永远只代表本机。 |

### 4.2 调查假设与隔离合成验证实证（`probe.mjs`）

在提出最终架构与状态机前，围绕上述高风险点设立 4 个优先核验假设，并在全新隔离的 `/tmp/deepbot-multihost-probe-*` 上以真实 `session.sqlite`、真实 `DeepBotApp`、`pi-durable`、Photon 图片处理器与确定性模型替身执行了端到端验证（完整输出见 [`synthetic-evidence.json`](file:///home/swj/project/deepbot/reports/multi-machine-bot-migration-2026-11-26/synthetic-evidence.json)）：

| 假设编号与优先级 | 待验证假设 | 实测实验设计与方法 | 实际观察结果（来自 `synthetic-evidence.json`） | 对方案的决定性约束 |
| --- | --- | --- | --- | --- |
| **H1（最高）** | 两台独立电脑的 `session.sqlite` 会在 `conversations.id` 和 `entries.id` 发生严重主键碰撞，且通过 `pi-durable` 公共事务重映射导出的会话与分页归档可在重启后 100% 还原并避免重复投影。 | Host A 创建 `bot-alpha`（含首条 PNG 图片消息、1 条 `memory_set`、1 件完成 `self` 事项含 `notes.txt` 产物，再追加 45 条消息触发归档）；Host B 预先建 3 个 Bot 并跑多轮对话；只读对比两库 `record_ids` 后将 `bot-alpha` 导出 Bundle、校验 SHA-256 并导入 Host B，关闭重启 Host B。 | • 碰撞实证：Host A 共 91 条 `record_ids`（对话 `[1,8,15,21,53]`），Host B 共 48 条（对话 `[1,8,15,21]`），**Host B 全部 48 个全局 ID 均碰撞**，含 4 个重叠对话 ID 和 9 个重叠 Entry ID。<br>• 无损重映射：前台会话 `15 -> 50`（重映射 21 条 Entry，`projectedEntries` 水位设为 `76`），`self` 后台会话 `53 -> 77`（7 条 Entry）。<br>• 重启 Host B 实证：活跃窗口 40 条 + 归档 11 条 = **51 条消息精确对齐**，**零重复气泡**；`message.image` 成功加载已归档 PNG；`executionLog` 成功读回 `write` + `record_artifact` 工具日志；新发消息后模型上下文同时命中迁移前记忆 `PRE_MIGRATION_SECRET_TOKEN_42` 与首条归档记录。 | **证实可行且必须走逻辑 Bundle 重映射**：严禁 SQLite 物理行拷贝；必须在导入事务内设置 `projectedEntries[threadId]` 水位且在写表之前完成所有读操作（规避 `ReadAfterWrite`）。 |
| **H2（高）** | `chat-images/<sha256>` 会被同机多个 Bot 去重共享，迁走一个 Bot 时若直接清删图片文件会破坏留守 Bot 的图片预览。 | 在 Host A 先后向 `bot-alpha`（随后滚出至归档页 0）和留守主管 `bot-stay` 发送同一张 1×1 PNG 图片，随后把 `bot-alpha` 封存并清出活跃账本，验证 `bot-stay` 读图。 | 两 Bot 指向完全相同的 SHA-256 `c414cd0e...7ce77`；`bot-alpha` 封存清出前跨其余 Bot 计数得 `sharedImageRemainingRefCount = 1`，保留文件后 `bot-stay` 仍正常返回 `data:image/png;base64,...`。 | **原机可用区清理必须做全 Bot（含活跃与所有分页归档）引用计数**；归档迁移包与清理逻辑均不能跳过归档页里的 `images[]`。 |
| **H3（高）** | 现行 `bot.delete` 与 `migrateBotSupervisors` 不能直接充当迁移后的「原机封存与清理」手段。 | 在 Host A 保留 `bot-stay.memberBotIds = ["bot-alpha"]` 并重启；另在独立实例 Host C 对 `temp-bot` 执行 `bot.delete` 后查磁盘与 SQLite，再尝试删除最后一个 `xiaocai`。 | • Host A 重启后 `migrateBotSupervisors` 将 `bot-alpha` 从 `bot-stay.memberBotIds` 静默抹除（`supervisorMemberStrippedOnHostAReboot = true`）。<br>• Host C 执行 `bot.delete("temp-bot")` 后，磁盘 `workspace/leftover.txt` 依然残留、SQLite `conversations` 与 `entries` 行均残留；删除 `xiaocai` 被拒绝报错 `至少保留一个 Bot`。 | **不能复用 `bot.delete` 做迁出清理**：必须新增专门的迁出摘除事务（支持迁空本机 Bot）和目录移入封存区的机制，并改造主管模型以保留跨机成员引用。 |
| **H4（最高）** | 通过持久化冻结状态、`migrationId` 原子撤销协议、目标激活凭据门槛与冷启动归属门槛，可在 CAS ACK 丢失、协调层不可达重启及旧磁盘镜像离线冷启下严格保证单主机。 | 构建磁盘持久化的 `PersistentCoordinator` + 双机 `PersistentHostRuntime`（覆盖 4A–4E）：真实复制迁前含 `session.sqlite` 的旧磁盘目录快照 `host-a-old-disk-image/`；实测 CAS 提交但 ACK 丢失（`4A`）、协调不可达且原机重启前后冻结不解冻直到原子撤销（`4B`）、未冻结/未停稳/无 `cutoverReceipt` 拒激活（`4C`）、旧镜像离线冷启阻断与重连 Fence 及对比运行态宿主瞬时断网续跑（`4D`）、原机清出本机副本后侧栏远端视图与在线转发（`4E`）。 | • `4A`：ACK 丢失期全网活跃数 `0`，原机始终报 `BOT_MIGRATING_FROZEN`；原机调撤销被拒并返回 `ALREADY_COMMITTED` 后收敛为 `ARCHIVED_AND_EVICTED_AFTER_COMMIT`；B 幂等重试拿 `cutoverReceipt` 激活，活跃数恒为 `1`。<br>• `4B`：协调不可达时原机重启前后均保持 `FROZEN_MIGRATING`（拒绝 `message.send`/`routine_tick`）；恢复后原子 `ABORTED`，迟到 `CommitCutover` 被拒 `MIGRATION_ABORTED`，A 验证 `abortReceipt` 才解冻。<br>• `4C`：`SOURCE_NOT_FROZEN`、`SOURCE_NOT_QUIESCED`、`MISSING_AUTHORITATIVE_CUTOVER_RECEIPT` 全被拦截。<br>• `4D`：旧磁盘镜像离线冷启时可迁移 `bot-alpha` 锁为 `OFFLINE_UNVERIFIED_LOCKED`（拒绝执行），非可迁移 `bot-local-only` 允许离线启动；重连立刻 `FENCED_OUT`。运行中已验证的宿主 B 瞬时断网可续跑且 `OFFLINE_FORCE_TAKEOVER_FORBIDDEN`；但 B 重启离线则同样受冷启门槛锁定。<br>• `4E`：A 的 `localActiveBots` 不再含 `bot-alpha`，在线时侧栏展示 `viewMode: "remote_online"` 且可转发至 B；B 离线时切为 `remote_offline_readonly`。 | **单主机约束机械闭环已实证**：严禁无 `abortReceipt` 的本地解冻，严禁未核验归属的旧镜像离线冷启，原机清理本机副本而不丢在线远端操作入口。 |

---

## 5. 多机协同 MVP 架构与交互方案

### 5.1 架构与连接模式取舍

针对「两台电脑登录同一个最简账号，互相查看对话、在另一台电脑的 Bot 上安排工作，并支持右键迁移」的目标，对比三种方案：

| 方案选项 | 登录与发现 | 跨网穿透能力 | 并发防脑裂与迁移协调 | 实现复杂度 | 结论 |
| --- | --- | --- | --- | --- | --- |
| **A. 纯直连（LAN / Tailscale）** | 无需账号，手工输入 IP 或 mDNS 局域网发现 | 离开同一局域网或未装 VPN 即不可用 | 无第三方仲裁者，双端断网重连时**无法安全仲裁迁移 CAS 租约** | 低 | **不推荐作为主方案**（可保留为直连传输路径） |
| **B. 仿 T3 手工双机配对** | 无账号，每台机器生成一次性配对码/链接互扫互贴（如现行 `t3-pairing.ts`） | 直连或需各自搭公网 HTTPS/反代 | 只有双端点对点互信，多设备或重装后关系难统一收敛 | 中 | **不符合「登录同一账号即可互见」诉求** |
| **C. 最简同账号 + 轻量协调 / 按需加密中继 + 直连优先（推荐）** | **两台电脑登录同一最简账号即自动纳入同一设备名录**，无需手动配对码 | 同局域网/Tailscale **自动优先直连**；跨公网无 VPN 时自动走协调服务的加密中继转发 | **轻量协调服务天然持有全局权威的 `(botId -> homeHostId, ownerEpoch)` 租约与 `CAS` 锁**，彻底解决迁移防脑裂 | 中等偏低（无复杂商业计费/Cloudflare Tunnel 运维） | **强烈推荐为 MVP 方案** |

> **为什么推荐方案 C 而不是照搬 T3 Connect 的 Cloudflare Tunnel + Clerk？**  
> T3 Connect 面向大规模 SaaS 多端（含 iOS/Web），需要 Clerk 登录、DPoP 防中继窃听及 `cloudflared` 池化回收；而 DeepBot 是**单用户自用两台电脑桌面端**，最轻量的做法是：**自建或轻量部署一个极简协调服务（Coordinator，可用单进程 Go/Node + SQLite/Postgres，甚至单二进制部署在个人小 VPS 或官方轻量托管）**。数据面始终由两端 Sidecar 携带端到端认证与 TLS 直连，协调服务仅在 NAT 穿透失败时按需透传端到端认证后的加密帧（或 WebSocket 转发），**不持久化用户的聊天明文、模型 API Key 或工作区文件**。

### 5.2 最简同账号登录与设备注册机制

1. **最简账号认证**：
   - 第一阶段只提供**单邮箱 + 一次性 6 位验证码（Magic Code）或 邮箱 + 口令**注册/登录，不引入组织、团队、OAuth 多租户与订阅计费。
   - **密钥与凭据隔离**：账号登录拿到的是**设备级凭证**（`accountId`, `deviceRefreshToken`, `shortAccessJwt`），存入本机 `~/.deepbot/account.json`（文件权限 `0600`），与 `models.json`、`connectors.json` 完全分离，**绝不进入 `Snapshot`、账本或迁移 Bundle**。
2. **永久主机身份（`hostId`）**：
   - 模仿 T3 的 `environmentId`，每台主机首次启动时在 `<dataDir>/host-identity.json`（`0600`）生成不可变 UUID `hostId` 与随机 Ed25519 设备公私钥对（`devicePubKey` / `devicePrivKey`）以及可读主机名 `label`（默认 OS hostname，可重命名，如「Linux 工作站」「MacBook Pro」）。
   - 向同一账号下的对端开放只读元数据端点 `GET /.well-known/deepbot/host`（返回 `hostId`、`label`、`platform`、`protocolVersion`、`pubKeyFingerprint`），模仿 T3 `/.well-known/t3/environment` 实现地址变更后的身份防串台校验。
3. **设备发现与多路径连接优先级**：
   - Sidecar 启动并登录账号后，向 Coordinator 保持一条长连接 WebSocket，注册本机身份与候选直连地址列表（LAN 私网 IPv4、Tailscale `100.x` 地址、可选用户配置的 HTTPS 地址），并通过每 15 秒心跳汇报在线状态与本机活跃 Bot 摘要目录（仅 `botId`、`name`、`shape`、`color`、`supervisor`、`ownerEpoch`、`lastActivityAt`，不含私聊正文）。
   - 电脑 B 的 Sidecar 从 Coordinator 拿到电脑 A 的端点清单后，按顺序并行/依次探测握手（带 Ed25519 挑战签名或同账号设备签发证书校验 `hostId` 匹配）：
     1. 本机回环（同一主机多实例调试）
     2. 局域网直连（WSS / mTLS 或内网签权 TLS）
     3. Tailscale / WireGuard 私网直连
     4. 协调端中继转发（Relay Tunnel，作为跨 NAT 兜底通道）
   - 任一路径通畅后复用长连接双向流，网络切换（如合盖再开、Wi-Fi 切热点）时无缝重探测升级回直连，期间 `hostId` 不变。

### 5.3 多机总体架构与跨机读写时序

核心原则：**保持 NSH 桌面端尽量薄，只认本机 Sidecar 为统一网关（Aggregator Proxy）**。这样既兼容 [`apps/desktop/src/sidecar.rs`](file:///home/swj/project/deepbot/apps/desktop/src/sidecar.rs) 的 stdio JSON-lines 模型与 [`DESIGN.md`](file:///home/swj/project/deepbot/DESIGN.md) 的依赖分层，又能让一个桌面窗口同时查看与操作多台在线主机上的 Bot。

```mermaid
flowchart TB
  subgraph HostA["电脑 A（示例：Linux 主机，hostId = host-a）"]
    UI_A["Desktop UI (NSH / QuickJS)"] <-- "stdio JSON-lines" --> SC_A["Sidecar A (Node + DeepBotApp)<br/>本机代理网关 + 本机主机引擎"]
    SC_A <--> DB_A["~/.deepbot/session.sqlite<br/>chat-images/ | bots/*/workspace/"]
    SC_A -- "本地 self / 本机 T3 / 本机 ACP" --> EXEC_A["电脑 A 本地执行环境"]
  end

  subgraph Coord["轻量协调与按需中继服务（Coordinator）"]
    Auth["最简同账号登录 & 设备注册<br/>(accountId -> devices[])"]
    Lease["全局 Bot 租约表 & CAS 仲裁<br/>(botId -> homeHostId, ownerEpoch)"]
    Relay["按需 WebSocket 加密中继<br/>(仅直连不通时兜底透传)"]
  end

  subgraph HostB["电脑 B（示例：macOS 主机，hostId = host-b）"]
    UI_B["Desktop UI (NSH / QuickJS)"] <-- "stdio JSON-lines" --> SC_B["Sidecar B (Node + DeepBotApp)<br/>本机代理网关 + 本机主机引擎"]
    SC_B <--> DB_B["~/.deepbot/session.sqlite<br/>chat-images/ | bots/*/workspace/"]
    SC_B -- "本地 self / 本机 T3 / 本机 ACP" --> EXEC_B["电脑 B 本地执行环境"]
  end

  SC_A <-- "账号/目录/心跳/租约CAS (WSS)" --> Coord
  SC_B <-- "账号/目录/心跳/租约CAS (WSS)" --> Coord
  SC_A <-- "优先：LAN / Tailscale 直连传输 (TLS+设备签名)<br/>兜底：经 Relay 透传" --> SC_B
```

**跨机查看对话、发消息与远程派工的关键机制**：

1. **Snapshot 增量与路由扩展**：
   - 在协议层为 `Bot` 增加只读位置元数据：`homeHostId: string`、`ownerEpoch: number`、`placement: "active" | "migrating_out" | "archived_out" | "migrating_in"`，并在顶层 `Snapshot` 增加 `account`（登录状态）与 `hosts: HostStatus[]`（各设备 `hostId`、`label`、`platform`、`online`、`transportMode`、`lastSeenAt`）。
   - **避免全量历史雪崩**：Sidecar B 启动或发现电脑 A 上线时，仅拉取电脑 A 各活跃 Bot 的 **轻量视图**（Bot 基本信息、最近 40 条窗口消息、进行中事项、开放提问卡片、`threadHistory` 摘要），合并进本机推送给 UI 的投影；**历史归档页（`message.history`）和聊天图片（`message.image`）按需点开或滚动触发时再按 `targetHostId` 懒加载透传**。
2. **远程命令转发与幂等性**：
   - 当用户在电脑 B 选中运行在电脑 A 的 Bot X 发送 `message.send`、`work.cancel`、`work.reassign`、`attention.reply` 或 `bot.upsert` 时，桌面端把目标 `targetHostId` 与期望 `expectedEpoch` 随命令发给本机 Sidecar B；
   - Sidecar B 检查到 `targetHostId !== localHostId`，直接通过直连/中继通道将命令原封转发至 Sidecar A，**完整保留客户端生成的 `requestId` 和前端的 `pending` 队列重发语义**；
   - Sidecar A 收到后走原有的 `assertBotExecutable(botId, expectedEpoch)` 与 `Ledger.requests[requestId]` 去重逻辑，入账后将 `ack` 与增量事件（`thread.delta`、`work.updated`、`attention.opened/resolved`）实时推回 Sidecar B，并由 Sidecar B 转发给电脑 B 桌面 UI。
   - 若用户发来的文本让 Bot X 在电脑 A 上干活，Bot X 按自己所在电脑 A 的上下文、A 的关联文件夹与 A 可用的执行器（含 A 本地的 `self`，或 A 上挂载的 `t3-remote-*`）真实执行；命令里明确带上 `author: { kind: "person", id: "me", deviceHostId: "host-b" }` 可供审计追溯，但业务仍视为同一个用户本人对话。
3. **本机未读状态兼容**：
   - 现行 [`unread.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/unread.ts) 仅存在本地 NSH Storage。MVP 阶段先将键维持为 `botId`（全局唯一）即可自动跟踪跨机浏览未读；若要双机同步已读水位，可在 Phase 1 末把 `lastReadAt` 作为轻量事件同步至宿主机账本或协调元数据。

### 5.4 离线行为、冷启动归属门槛、本机断网可用性取舍与权限边界

严格遵循**「MVP 禁止离线强迁、冷启动未核验归属不得放行、离线绝不代跑、本地仅提供只读缓存」**原则，彻底堵死旧磁盘镜像离线冷启双活漏洞：

#### 1) 为什么「仅靠重连 Fence」无法守住单主机？
如果允许一台电脑的旧磁盘镜像（例如 Time Machine 恢复盘、快照克隆盘或离线重装前的旧盘）在离线状态下直接冷启动并激活原本属于它的 Bot，那么在它重新连上协调服务并触发 Fence 之前的整个离线窗口期内，**目标新机与旧磁盘镜像会同时以 `active` 运行同一个 Bot（双活脑裂）**——两边的定时例行、本地工作区与自动回复都会各自发生不可逆副作用。因此，**重连 Fence 只能是兜底清理手段，绝不能替代启动前的冷启动归属门槛**。

#### 2) 分层离线行为与冷启动门槛矩阵

| 场景 | 可查看内容 | 可执行操作 | 禁止操作、冷启门槛与设计取舍 |
| --- | --- | --- | --- |
| **原宿主机在线 + 对端观察机在线** | 实时全部最近对话、分页历史、图片（`delivery: "data"` 流式拉取）、动态事项、资料库、产物文本/图片内置预览 | 全部正常交互：聊天发消息、发图、审批、派活、改派、停止事项、改配置、触发迁移 | 若产物是电脑 A 上的二进制/本地程序文件（`artifact.open` / `message.open-file`），**禁止在电脑 B 调本地 `gio/xdg-open`**，提示「该文件位于「电脑 A」，请先在「电脑 A」打开或预览文本/图片内容」。 |
| **对端宿主机离线（观察机看远端 Bot）** | 若本机开启「离线只读缓存」（`cache/remote/<hostId>/`）：可只读回看**上次同步时缓存的最近 40 条对话与事项快照**（UI 显示离线横幅：「电脑 A 已离线 · 上次同步于 HH:mm · 仅只读浏览」） | 仅可读缓存、复制文本、导出本地副本；待目标机上线后恢复操作 | **禁用发送按钮、禁用审批/停止/改派/配置编辑，且「迁移到另一台电脑…」置灰**（**MVP 严禁离线强迁**）。绝不提供离线本地排队代回！ |
| **已通过核验的运行中宿主瞬时断网（进程未重启）** | 本机完整历史与工作区完全可见 | **已在当前进程生命周期通过在线归属核验且本地未冻结（`placement === "active"`）的本机 Bot，可继续运行已有对话与在途事项** | **可用性取舍依据**：成立前提是两项硬约束同时生效——① **MVP 禁止离线强迁**（协调层绝不在原机离线时把租约签给别处）；② **任何迁出必须先本地持久化 `migrating_out` 冻结凭据**。因此运行中宿主只要不重启且未冻结，就不会被其它主机抢走主权，避免 Wi-Fi 波动中断干活。未联网期间仍**拒绝发起任何迁出/迁入**。 |
| **可迁移 Bot（`migratable=true`）离线冷启动 / 旧磁盘镜像恢复** | 可在界面只读浏览本地已持久化历史与工作区文件 | **仅限只读查看**；待联网连上 Coordinator 完成 `PENDING_LEASE_VERIFY` 后自动放行（或自动 `FENCED_OUT`） | **冷启动归属门槛（Cold-Boot Gate）**：进程重启冷启动时对所有可迁移 Bot 先标 `PENDING_LEASE_VERIFY`；若协调服务不可达，则锁为 **`OFFLINE_UNVERIFIED_LOCKED`**——**拒绝发送消息、拒绝启动 `self`/派工、拒绝触发 `routines`**。旧镜像重连瞬间查得 `homeHostId` 或 `ownerEpoch` 过期即立即 `FENCED_OUT` 并自动封存清理本机活跃副本。 |
| **未登录单机模式 / 显式锁定「仅限本机（`migratable=false`）」** | 本机完整历史与工作区完全可见 | **100% 离线冷启并正常执行一切本机能力** | **明确取舍**：若用户需要某 Bot 在完全无网环境下也能重启冷启使用，可在设置中将其显式锁定为「仅限本机（不可迁移）」，协调层永久拒绝为其签发任何迁移租约；从而用放弃跨机迁移权换取绝对离线可用性。 |
| **目标主机在查看/迁移中途突发掉线** | 已加载界面保持只读冻结态并转离线横幅 | 重试读取或取消本次 UI 草稿 | 本机未收 `ack` 的远端命令停止转发并提示「目标主机已离线，发送未确认」，防止在对方恢复后隐蔽重放过时指令。 |

> **未来演进边界（若后续版本支持「原机损坏时的离线强迁」）**：一旦未来允许在原机离线失联时由目标机单边强制接管，上述「运行中宿主瞬时断网无限续跑」前提即不再成立；届时必须同步引入**有界租约 Lease TTL 续租**（宿主超过 TTL 未向协调服务续租必须自动停摆进入只读），并要求离线强迁至少等待 `TTL + 最大时钟偏斜余量` 才能提交接管。

### 5.5 界面与交互设计（对齐 `DESIGN.md` 与 `design/sidebar.md`）

1. **未登录时的零侵入原则**：只要用户未在设置中登录账号，侧栏、Bot 列表与右键菜单保持现状，仅增加灰显提示或隐藏多机项，不影响单机用户的极简体验。
2. **左侧栏多机视图与迁移后的原机侧栏语义**：
   - 登录并连接两台以上设备后，侧栏分为**「本机活跃 Bot」**与**「其它电脑的 Bot（远端视图）」**（或支持按设备筛选切换）。非本机 Bot 展示一个极轻的宿主标签（`text-caption text-muted-foreground` 设备短名，如「MacBook」，遵循 [`design/sidebar.md`](file:///home/swj/project/deepbot/design/sidebar.md) 单行省略与弱色元信息风格，不增加彩色花哨徽章）。
   - **迁移完成后的原机侧栏表现**：迁移成功后，原机清理的是**本机活跃副本**（`bots` 活跃列表、本地执行与例行权限、`workspace` 均清零移入封存区），故 Bot 从原机「本机」列表移除；**但只要两台电脑同账号在线，原机侧栏仍通过聚合代理保留展示该 Bot 位于目标机的「远端视图」**（标明新宿主电脑名，点开仍可翻看对话、从原机远程向目标机发消息或派活）；当目标机离线时，原机侧栏该远端视图降透明度为离线只读态（不显示呼吸动画）。
3. **右键 Bot 菜单扩展（[`Sidebar.tsx:102-119`](file:///home/swj/project/deepbot/apps/desktop/ui/features/sidebar/Sidebar.tsx#L102-L119)）**：
   - 在现有菜单「复制对话 ID」下方、「隐藏/删除」上方插入：`迁移到另一台电脑…`。
   - **可用条件**：当前已登录且存在至少 1 台**在线的其他主机**、该 Bot 当前为 `placement === "active"` 且归属本机（或处于本地操作其宿主机视图）、`migratable === true`；若本机仅剩这 1 个 Bot 亦**允许迁走**（见 §6.4 边界）。当没有其他在线主机或处于迁移冻结态时，菜单项显示禁用态或子文案「无其他在线电脑 / 迁移冻结中」。
   - **迁移确认弹窗**（遵循 `design/components/dialog.md`）：选择目标在线电脑 → 检查并高亮展示迁移前告警清单：
     - 正在运行中的事项（若有，提示需等待完成或勾「先全部中止再迁移」）；
     - 将被重绑的模型配置（提示目标主机当前默认模型）；
     - 仅在原电脑存在的本地关联文件夹（`folders[]`）不会同步文件，迁移后将在目标机解绑；
     - 显式告知：「迁移完成后，该 Bot 将仅在目标电脑运行；本机活跃副本和工作区将清空并封存为只读备份（在线时仍可在侧栏远端视图访问该 Bot）」。
4. **设置页升级（「我的设置 → 电脑」）**：
   - 在 [`ComputerSettings.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/features/settings/sections/ComputerSettings.tsx) 顶部新增「账号与同步设备」分组：未登录时显示最简邮箱登录表单；已登录时显示当前账号邮箱、本机名（可编辑）、本机在线状态，以及账号下**其他已注册电脑列表**（设备名、平台、状态灯、连接路径「局域网直连 / Tailscale / 云中继 / 离线」、Bot 数量、以及「移除设备」操作）。

---

## 6. Bot 完整迁移设计：数据清单、单主机硬约束与状态机

### 6.1 全量迁移数据清单（含重映射、封存与清理处置）

下表涵盖 DeepBot 全部分层存储中的所有数据项，确保无遗漏、无凭据泄露、无路径失效：

| 层次与数据类型 | 源存储位置 | 是否迁往目标机 | 迁移时的重写 / 转换规则 | 原机封存内容 | 原机可用区清理动作 |
| --- | --- | --- | --- | --- | --- |
| **1. Bot 身份与配置** | `deepbot.ledger` → `data.bots[]` | **是** | 保留 `bot.id`, `threadId`, `name`, `shape`, `color`, `instructions`, `maxConcurrent`, `pinned`, `hidden`, `createdAt`, `supervisor`, `memberBotIds`；**重写 `workspace`** 为目标机 `workspaceOf(bot.id)`；**清空本机绝对路径 `folders = []`**（保留原路径只读备注）；**重绑 `modelConfigId`**；更新 `homeHostId = targetHostId`、`ownerEpoch++`、`placement = "active"` | 完整写入 `bundle.json` 并在 `tombstone.json` 记录 `newHomeHostId` 与 `newEpoch` | 从活跃 `data.bots[]` 移除（允许迁走本机最后 1 个 Bot） |
| **2. 常驻会话声明** | `deepbot.ledger` → `data.threads[]` | **是** | 保留 `thread.id`（`dm:<botId>`）与 `members`；**重映射 `thread.conversationId`** 为目标 SQLite 新分配的整型 `ConversationId` | 写入 `bundle.json` | 从活跃 `data.threads[]` 移除 |
| **3. 活跃窗口消息** | `deepbot.ledger` → `data.messages[]`（近 40 条） | **是** | 原样保留 `id`, `threadId`, `author`, `kind`, `text`, `createdAt`, `requestId`, `replyTo`, `replyText`, `workId`, `workTitle`, `attentionId`, `reactions`, `images` | 写入 `bundle.json` | 从活跃 `data.messages[]` 移除 |
| **4. 历史分页归档消息** | `deepbot.messages` 文档族 + `ledger.messageArchives[threadId]` | **是** | 按 `chunkIndex = 0..chunkCount-1` 逐页导出并在目标机重新写入 `MessageArchivePageDoc` 与 `messageArchives[threadId]`；重算 `threadHistory[threadId]` | 写入 `bundle.json` | 在目标确认后调用 `tx.retireDoc` 退役全部分页文档并删除 `messageArchives[threadId]` 与 `threadHistory[threadId]` |
| **5. 聊天图片附件** | `<dataDir>/chat-images/<sha256>` | **按引用迁移** | 扫描**活跃消息 + 全部分页归档消息**收集去重 `images[].id`（SHA-256）；目标机若已存在且 SHA-256 一致则跳过，否则传输并校验哈希落盘 | 仅在 `bundle.json` 记录 `imageChecksums` 清单（也可复制一份入冷备包或链接） | **跨原机其余所有 Bot（活跃+归档）做引用计数**：计数 `> 0` 则严禁删除（如实证中 `bot-stay` 共享同一图片）；计数 `== 0` 时移出至归档目录 |
| **6. 事项、派工、产物、汇报、审批、提问** | `deepbot.ledger` → `works`, `assignments`, `artifacts`, `attentions`, `reports`, `approvals` | **是** | 仅导出归属本 Bot 的集合；`work.cwd`/`scope`、`assignment.brief.cwd`/`scope`、`artifact.path` 若落在原 `bot.workspace` 前缀下，**重写为目标机新 `workspace`**；清掉旧机持久调度键 `delete assignment.taskId`；`brief.modelConfigId` 同步重绑；若保留历史外部 T3 引用，保留 `sessionRef` 但标 `originHostId` 提示 | 写入 `bundle.json` | 按 `workIds`/`assignmentIds` 全部从活跃账本清除 |
| **7. 规矩、例行与长期记忆** | `deepbot.ledger` → `rules`, `routines`, `memories` | **是** | `memories` 完整保留；`routines` 保留配置与 `nextRunAt`（冻结期跳过触发，目标激活后若已过期按重开逻辑补跑至多一次或由用户确认）；`rules` 保留结构，若 `rule.match.directory` 指向原机本地目录则置 `enabled = false` 并提示重绑目录 | 写入 `bundle.json` | 按 `botId` 全部从活跃账本清除 |
| **8. 前台模型上下文与水线** | SQLite `conversations` + `entries` + `ledger.projectedEntries[threadId]` | **是（重映射）** | 逐条按 `id` 升序导出，在目标机 `tx.createConversation` 后用 `tx.appendEntry` 插入，维护 `oldEntryId -> newEntryId` 映射并重写 `head` 与 `edits[].target`；最后**必须写入 `l.projectedEntries[threadId] = String(lastNewFrontEntryId)`**；用 `configure()` 写入目标机当前模型与指令 | 写入 `bundle.json` | 清除 `projectedEntries[threadId]`、`activeSources`、`typing`、`chatActivity`、`errors`；SQLite 行待 GC 阶段清理（见 §6.4） |
| **9. 后台 `self` 模型会话** | SQLite `conversations` + `entries`（由 `assignment.sessionRef.conversationId` 索引） | **是（重映射）** | 遍历本 Bot 所有 `assignee === "self"` 的历史 `assignments`，逐会话重映射全部 `entries` 并在 `importedAssignments` 中更新 `sessionRef.conversationId` 为目标机新 ID | 写入 `bundle.json` | 同上（已不再被原机活跃账本引用，待 GC 物理清理） |
| **10. Bot 专属工作区文件** | `<dataDir>/bots/<botId>/workspace/` | **是** | 递归打包文件（不含悬空符号链接、锁文件、临时产物），校验每个文件相对路径与 SHA-256；支持断点分片续传，落盘时校验全部哈希 | 原子 `rename` 整目录至 `<archiveDir>/workspace/` | 原路径 `<dataDir>/bots/<botId>/workspace/` 清空不复存在 |
| **11. 外部连接器派工轨迹** | `<dataDir>/connectors/<id>/<sha256(assignmentId)>.json` | **可选只读迁移** | 归属该 Bot 的历史已结束 `DurableRecords` 可作为只读审计历史搬迁至目标机同位置；若曾绑定原机 `t3code` / `acp`，加注 `originHostId` 避免误当本机连接器续调 | 随 `bundle.json` 归档 | 原机活跃索引脱离，文件移入封存目录 |
| **12. 宿主私有配置与密钥** | `models.json`、`connectors.json`、`~/.codex/auth.json`、`settings`、`shared/` | **严禁迁移** | **绝对禁止打包与跨机传输 API Key、Codex OAuth Token、MCP Bearer、T3 配对密钥**；`settings.connectedFolders`、`shared/` 属于原机全局资源不跟随单个 Bot | 不封存（仍归原机全局所有） | 原机保留不动 |
| **13. 临时态与本机 UI 未读** | `tmp/`、`inbox`、`effects`、`requests`、`unread.ts` | **不直接迁移** | 迁移前强制 **Quiesce 静默**：清空/完成或中止在途 `inbox` 与 `effects`，不把半截 RPC 副作用带去新机；`unread` 只按 `botId` 在前端保留或重置为已读 | `inbox`/`effects` 快照入 `bundle.json` 供排错 | 从活跃 `inbox`/`effects` 移除并清理空闲 `tmp/` |

### 6.2 可机械验证的单主机执行约束（Single-Host Invariants）

为从根本上杜绝「同一 Bot 同时在两台电脑活跃执行（Split-Brain）」以及「ACK 丢失 / 协调不可达 / 旧盘冷启导致双活」，在协调层与两端 Sidecar 建立 6 条可代码化、可测试断言的机械约束：

1. **协调层权威租约、原子 `CAS` 与终态互斥（`BotLeaseRegistry`）**：
   - 协调服务对账号下每个可迁移 `botId` 维护唯一持久化租约记录：`(botId, homeHostId, ownerEpoch, migratable)` 与每笔 `migrationId` 的单调状态机（`FROZEN -> COMMITTED | ABORTED`）。
   - **唯一切换入口**：必须先持久化收到原机停稳后登记的 `freezeReceipt`（`inFlightCount === 0`），再执行原子条件切换：`CAS(botId, expectedHomeHostId, expectedEpoch) -> (targetHostId, expectedEpoch + 1)`；同时持久化 `cutoverReceipt` 并把 `migrationId` 置为 `COMMITTED`。
   - **终态互斥**：一旦 `migrationId` 成为 `COMMITTED`，`AbortMigration(migrationId)` **必须原子拒绝撤销**并原样返回 `cutoverReceipt`；一旦成为 `ABORTED`，任何迟到的 `CommitCutover(migrationId)` **必须被拒绝为 `MIGRATION_ABORTED`**。
2. **本地账本写前强制守卫（`assertBotExecutable(botId, expectedEpoch?)`）**：
   - 在 Sidecar 处理 `message.send`、`message.send-images`、`work_start`、`work_send`、`work_reassign`、`attention.reply`、`routine` 触发、`tick()` 投递模型以及 `SelfWorker.start/send` 的**事务第一行**，机械校验：
     - `bot.placement === "active" && bot.homeHostId === localHostId`
     - 当前进程中 `bootStatus.get(botId) === "ACTIVE" && verifiedInProcess.has(botId)`
     - 若请求携带 `expectedEpoch`，则必须 `expectedEpoch === bot.ownerEpoch`
     - 处于 `migrating_out` 时一律返回 `BOT_MIGRATING_FROZEN`；处于 `archived_out` 时返回 `BOT_MOVED`；冷启未过核验门槛时返回 `OFFLINE_OWNERSHIP_UNVERIFIED`。
3. **先持久冻结与停稳再切换（Quiesce & Freeze-Before-Cutover），未知绝不自动解冻**：
   - 原机必须先在本地持久化 `placement = "migrating_out"`、`activeMigrationId` 并提交 SQLite 事务，待前台与 `SelfWorker` / 外部中止全部停稳（`inFlightCount === 0`）并向 Coordinator 登记 `freezeReceipt`，才进入目标提交阶段；
   - **严禁本地推测解冻**：切租约阶段一旦出现网络超时、ACK 丢失、Coordinator 不可达、或原机在冻结期间崩溃重启，原机**必须保持持久化 `migrating_out` 冻结**，只能用同一个 `migrationId` 查询或调用协调层 `AbortMigration`：**只有收到协调层原子置为 `ABORTED` 的权威 `abortReceipt` 才允许解冻回 `active`**；若查得已 `COMMITTED`，即使 ACK 曾丢失也必须直接转入原机封存并清理本机活跃副本。
4. **目标机激活三前提守卫（Target Activation Preconditions）**：
   - 目标主机严格满足以下三项后方可把 Bot 置为 `active`（否则本地写守卫拦截激活返回 `MISSING_AUTHORITATIVE_CUTOVER_RECEIPT`）：
     1. 本地 staging 与 SQLite 重映射及全部资产 SHA-256 校验通过；
     2. 协调层已持久化确认原机 `freezeReceipt`（已冻结且 `inFlightCount === 0`）；
     3. 目标机实际收到并落盘协调层提交 `CAS` 后返回的持久权威 `cutoverReceipt`（含 `homeHostId === targetHostId` 与 `ownerEpoch = k + 1`）。
5. **冷启动归属核验门槛（Cold-Boot Ownership Gate）+ 断网/重连自动 `Fencing`**：
   - **启动门槛**：`DeepBotApp.open()` 冷启动时，凡 `migratable === true` 的 Bot 均置为 `PENDING_LEASE_VERIFY`：
     - Coordinator 可达且匹配 `(homeHostId, ownerEpoch)` → 置 `ACTIVE` 放行；
     - Coordinator 可达但 `homeHostId !== localHostId` 或 `ownerEpoch` 落后（含旧磁盘镜像恢复）→ **在任何执行/定时任务唤醒前立即 `FENCED_OUT`**，自动封存并清出本机活跃副本；
     - Coordinator 不可达（离线冷启）→ 锁定为 `OFFLINE_UNVERIFIED_LOCKED`（仅只读浏览，禁止执行、发消息与例行），直到联网完成核验；
     - `placement === "migrating_out"` 在冷启动时直接进入 `FROZEN_MIGRATING`，即使 Coordinator 不可达也**绝对禁止解冻**。
   - **连接与心跳对账**：运行中每次重连或周期同步若发现 `authoritative.ownerEpoch > local.ownerEpoch` 或 `homeHostId !== localHostId`，立即触发 `FENCED_OUT`。
6. **单机进程排他锁（沿用 `agent.lock`）**：
   - 同一台电脑的同一个 `dataDir` 仍由 [`main.ts:27-49`](file:///home/swj/project/deepbot/packages/agent/src/main.ts#L27-L49) 的 `agent.lock` 独占写入，防止本机多进程并发写入损坏迁移状态机。

### 6.3 右键「迁移到另一台电脑…」完整状态机与端到端时序

#### 迁移状态机（双端与协调层持久化 `MigrationJob`）

```mermaid
stateDiagram-v2
  [*] --> PRECHECK: "用户右键 Bot -> 迁移到另一台电脑"
  PRECHECK --> ABORTED_SAFE: "目标离线 / 资源不足 / 取消 (尚未冻结)"
  PRECHECK --> QUIESCING: "分配幂等 migrationId，原机持久化 migrating_out"
  QUIESCING --> ABORT_CONFIRMING: "用户取消或超时未停稳"
  QUIESCING --> FROZEN_EXPORTING: "前台/在途已停稳 (inFlight=0)，向协调层登记 freezeReceipt"
  FROZEN_EXPORTING --> ABORT_CONFIRMING: "导出失败或用户取消"
  FROZEN_EXPORTING --> TRANSFERRING: "生成完整 Bundle + SHA-256 清单"
  TRANSFERRING --> TRANSFERRING: "断线自动重试 / 分块断点续传"
  TRANSFERRING --> ABORT_CONFIRMING: "用户取消或超时不可达"
  TRANSFERRING --> STAGING_VERIFYING: "目标机接收分块完成"
  STAGING_VERIFYING --> ABORT_CONFIRMING: "SHA-256 校验失败或 SQLite staging 写入失败"
  STAGING_VERIFYING --> CUTOVER_PENDING: "目标 staging_ready (协调层已有 freezeReceipt)"
  CUTOVER_PENDING --> CUTOVER_UNKNOWN: "网络中断 / ACK 丢失 / CAS 结果未知 (保持持久冻结)"
  CUTOVER_PENDING --> ABORT_CONFIRMING: "明确需要回滚，原机发起 AbortMigration(migrationId)"
  CUTOVER_UNKNOWN --> CUTOVER_UNKNOWN: "协调层不可达 / 原机重启后仍不可达 -> 严禁解冻"
  CUTOVER_UNKNOWN --> ABORT_CONFIRMING: "原机恢复连通，用同一 migrationId 查/撤"
  ABORT_CONFIRMING --> ABORT_CONFIRMING: "协调层不可达 -> 保持冻结待确认"
  ABORT_CONFIRMING --> ABORTED_SAFE: "协调层原子置 ABORTED 并返回 abortReceipt -> 原机安全解冻 + 目标清理 staging"
  ABORT_CONFIRMING --> SOURCE_ARCHIVING_AND_EVICTING: "协调层查得已 COMMITTED (拒绝撤销) -> 返回 cutoverReceipt，原机不得解冻"
  CUTOVER_PENDING --> TARGET_ACTIVATED: "目标收到持久 cutoverReceipt (CAS epoch+1, home=Target)"
  TARGET_ACTIVATED --> SOURCE_ARCHIVING_AND_EVICTING: "目标机置 active，通知原机"
  SOURCE_ARCHIVING_AND_EVICTING --> COMPLETED: "原机落盘 tombstone + rename workspace 至封存 + 清出本机活跃副本"
  ABORTED_SAFE --> [*]
  COMPLETED --> [*]
```

> **状态机关键安全不变量**：
> 1. **不存在任何从 `CUTOVER_PENDING` / `CUTOVER_UNKNOWN` / `QUIESCING` 直接不经协调层确认就恢复原机 `active` 的转移边**；唯一解冻路径是经 `ABORT_CONFIRMING` 取得协调层原子返回的 `abortReceipt`。
> 2. **任何状态下原机崩溃重启**：只要本地持久化 `placement === "migrating_out"`，冷启直接落回 `CUTOVER_UNKNOWN / FROZEN_MIGRATING`，必须走 `ABORT_CONFIRMING` 向协调层核对同一 `migrationId` 裁决结果。

#### 双端 + 协调服务端到端时序

```mermaid
sequenceDiagram
  autonumber
  actor User as "用户 (可在 A 或 B 操作)"
  participant HostA as "原主机 Sidecar A (home=A, epoch=1)"
  participant Coord as "协调服务 Coordinator"
  participant HostB as "目标主机 Sidecar B"

  User->>HostA: "右键 Bot -> 迁移到电脑 B (migrationId)"
  HostA->>Coord: "Precheck(botId, A->B, epoch=1)"
  Coord-->>HostA: "OK (B 在线，租约匹配)"

  rect rgb(245, 248, 252)
    Note over HostA,Coord: "QUIESCING & FROZEN_EXPORTING (前置持久冻结)"
    HostA->>HostA: "持久化 placement='migrating_out' & activeMigrationId<br/>停稳前台/在途执行 (inFlight=0)"
    HostA->>Coord: "RegisterFreeze(migrationId, botId, epoch=1, inFlight=0)"
    Coord-->>HostA: "freezeReceipt (持久登记 FROZEN)"
    HostA->>HostA: "导出 Bundle (ledger切片 + 分页归档 + entries + 图片 + workspace) + SHA-256"
  end

  HostA->>HostB: "分块流式传输 Bundle (直连优先 / 兜底加密中继)"
  HostB->>HostB: "STAGING_VERIFYING: 校验全量 SHA-256，写图片与临时 workspace"
  HostB->>HostB: "事务导入 SQLite (重映射 ID + projectedEntries + 重写 cwd)，标 staging_ready"

  rect rgb(238, 248, 242)
    Note over HostA,HostB: "CUTOVER：目标激活三前提 + ACK 丢失安全收敛"
    HostB->>Coord: "CommitCutover CAS(botId, from=A, to=B, expectedEpoch=1, migrationId)"
    Coord->>Coord: "校验 freezeReceipt(inFlight=0) + CAS -> 持久 COMMITTED (home=B, epoch=2)"
    alt 正常收到回执
      Coord-->>HostB: "返回持久 cutoverReceipt"
      HostB->>HostB: "校验 cutoverReceipt 后 TARGET_ACTIVATED (active, epoch=2)"
    else CAS 已提交但 ACK 丢失 / 超时
      Coord--xHostB: "ACK 丢失"
      HostA->>HostA: "进入 CUTOVER_UNKNOWN (保持冻结，重启亦不解冻)"
      HostB->>Coord: "用同一 migrationId 幂等重试 CommitCutover/查询"
      Coord-->>HostB: "idempotentReplay + cutoverReceipt -> TARGET_ACTIVATED"
      HostA->>Coord: "用同一 migrationId 调 AbortMigration/查询"
      Coord-->>HostA: "拒绝撤销(ALREADY_COMMITTED) + cutoverReceipt -> 仅可封存清出"
    end
  end

  Coord-->>HostA: "推送 LeaseChanged / cutoverReceipt (home=B, epoch=2)"
  HostA->>HostA: "写入 archives/migrated-out/.../tombstone.json & bundle.json"
  HostA->>HostA: "rename(workspace -> archive/workspace); 引用计数后清理零引用图片; 清出本机活跃副本"
  HostA-->>User: "COMPLETED：Bot 已迁往电脑 B，本机已封存；在线时在原机侧栏保留远端视图"
```

### 6.4 故障、断线、并发与特殊边界处理矩阵

| 异常 / 边界场景 | 具体表现 | 确定性处置策略 |
| --- | --- | --- |
| **1. 目标机离线 / 原机离线** | 任一端 `online === false` | MVP 在 `PRECHECK` **直接阻止发起迁移**。因为原机离线无法保证最新活跃账本与正在运行的后台任务一致性，目标机离线无法完成 staging 与 SHA-256 校验。严禁通过云端长期托管完整工作区与账本做「盲迁」。 |
| **2. 传输中断、切租约前取消或协调层结果未知** | 传输大体积 `workspace` 时 Wi-Fi 断开，或进入 `CUTOVER_PENDING` 时网络超时 / ACK 丢失 | • 分块传输（如 1 MiB Chunk）带 `(migrationId, chunkIndex, sha256)` 落盘在目标 `<targetDataDir>/staging/<migrationId>/`，重连自动续传；<br>• **绝不凭本地超时解冻原机**：只要原机已进入 `migrating_out`，即使网络断开或**原机崩溃重启后协调层仍不可达**，也必须持续冻结（`BOT_MIGRATING_FROZEN`）；<br>• 恢复连通后原机以同一 `migrationId` 调 `AbortMigration`：若协调层查得已 `COMMITTED`（ACK 丢失场景），拒绝撤销并返回 `cutoverReceipt`，原机直接收敛为封存清理；只有协调层原子将该 `migrationId` 置为 `ABORTED` 并签发 `abortReceipt`（阻断目标机任何迟到的 `CommitCutover`）后，原机才安全解冻回 `active`。 |
| **3. 切租约后原机突发掉线** | 协调层 `CAS` 已切给目标机（`epoch=2`），但通知原机封存清理的回执丢失 | **目标机已持有持久权威 `cutoverReceipt` 并可合法运行**；由于原机在切前已本地持久化 `migrating_out` 冻结态，且协调服务已持久化 `(home=B, epoch=2)`，原机任何时候重连或重启过冷启门槛都会查到 `COMMITTED` / 新租约并立即 `FENCED_OUT`，自动完成「本地封存 + 清出本机活跃副本」。 |
| **4. 双端同时在线实时切换** | 用户同时看着电脑 A 和电脑 B 的窗口点迁移 | `QUIESCING` 时两端侧栏均立即看到该 Bot 进入「正在迁往电脑 B…」冻结只读态；`TARGET_ACTIVATED` 后协调层广播目录变更：**电脑 A 清出本机活跃副本并从「本机」列表移除，但在线时电脑 A 侧栏立即通过远端聚合视图继续展示该 Bot（标注归属电脑 B）**，用户仍可在 A 继续翻看对话或向 B 转发消息/派活；电脑 B 侧栏则转为「本机活跃」并接管本地执行。 |
| **5. 重复提交同一迁移** | 网络卡顿用户连点两次、或前端重放 `requestId` | 以 `(botId, sourceEpoch)` 生成或绑定稳定 `migrationId`。协调服务与两端 `MigrationJob` 表按 `migrationId` 幂等：正在进行中则订阅同一作业进度；已完成则幂等返回原 `cutoverReceipt`（如实验 `4A` 中 `idempotentReplay: true`）。 |
| **6. 旧磁盘镜像离线冷启动或离线强迁尝试** | Time Machine / 磁盘快照克隆回旧状态并断网启动，或对端掉线时试图离线强迁 | • **MVP 严禁离线强迁**：目标/原机离线时协调层拒绝单边抢占（实验 `4D` 返回 `OFFLINE_FORCE_TAKEOVER_FORBIDDEN`）；<br>• **冷启动归属门槛拦截旧盘双活**：旧磁盘镜像离线冷启时，凡可迁移 Bot 一律因无法连上协调层核验租约而被锁在 `OFFLINE_UNVERIFIED_LOCKED`（拒绝发消息、派工与例行），从根本上避免离线窗双活；<br>• 一旦旧镜像联网重连协调层，立刻命中 `authoritative.ownerEpoch > local.ownerEpoch` 触发 `FENCED_OUT`，自动封存并清出该旧盘上的活跃副本。 |
| **7. 在途事项处置** | 迁移时 Bot 有 `open` 事项（`self`、`t3code`、`acp`）、待答 `attentions`、未发 `effects`、`inbox` 或即将触发的 `routines` | **推荐默认策略（安全可控）**：<br>• `PRECHECK` 扫描 `works.some(w => w.ownerBotId === botId && w.state === "open")` 与 `typing/inbox/effects`；<br>• 若有在途事项，弹窗清晰列出并给出两个显式选择：① **等待其结束后迁移**（默认）；② **「安全中止在途事项并立即迁移」**（在 `QUIESCING` 阶段自动对未决 `self` 调 `cancelWork` 等待进程组退出、对远端 `t3` 发 `t3_thread_interrupt` 并置事项为 `cancelled`、对阻塞的 `acp` 发送 `session/cancel`）。<br>• `routines` 在 `QUIESCING` 期间冻结不触发；迁至目标机激活后恢复调度。已结束（`done/failed/cancelled`）的事项随全量历史完整迁移，保留可查证据与产物记录。 |
| **8. 迁走原机最后一个 Bot** | 原机只剩 1 个 Bot（如「小菜」），用户右键将它迁往电脑 B | 现行 [`app.ts:1590`](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L1590) 的 `bot.delete` 会拒绝删除最后一个 Bot，且重启时 [`app.ts:560-567`](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts#L560-L567) 会在 `bots.length === 0` 时自动创建新「小菜」。**迁移必须绕开这两条限制**：在账本记录 `localBootstrapped: true`，允许迁出后本机活跃 `data.bots.length === 0` 且不再生幽灵「小菜」；原机侧栏「本机」为空，但同账号在线时仍通过远端视图看到并操作已迁至电脑 B 的该 Bot，亦可随时在本机新建新 Bot。 |
| **9. 主管与成员跨主机关系** | 迁走主管或成员后，主管与成员分处 A/B 两台电脑 | **问题根因**：现行 [`migrateBotSupervisors`](file:///home/swj/project/deepbot/packages/agent/src/bot/supervisor.ts#L41-L53) 会在重启时把不在本机 `data.bots[]` 中的成员从 `memberBotIds` 静默删除（实验 3 已实证）。<br>**方案**：<br>1. 升级 `memberBotIds` 为账号级成员关系（或保留全局 `botId` 引用并在加载校验时查账号下所有已知存活 `botId` 而非仅本机数组）；<br>2. **禁止在迁移清理中调用 `removeBotFromSupervisorLists`**；<br>3. 若启用了跨主机主管派活，必须继续沿用 [`bot-supervision-investigation-2026-11-25/report.md`](file:///home/swj/project/deepbot/reports/bot-supervision-investigation-2026-11-25/report.md) 的隔离边界——主管 Bot A 发 `team_assign` 到电脑 B 的成员 Bot B 时，工作流通过账号直连/中继调用成员所在主机创建归属 `ownerBotId = B` 的正式事项，**不穿透读取 B 的私聊与长期记忆**。 |
| **10. 配置、关联目录与密钥归属** | 两台电脑路径结构、可用模型、本地 CLI（Codex/T3）不同 | • **`models.json` 与 `~/.codex/auth.json`**：永不跨机复制密钥。迁移元数据携带源模型的 `{ provider, model, api }` 作为匹配线索（`modelHint`）：目标机优先匹配相同 `provider+model` 配置，匹配不到则回落目标机 `defaultModelConfigId`，并在迁移完成卡片提示用户确认。<br>• **`bot.folders[]`**：原电脑的 `/home/swj/code/foo` 在 Mac 上通常不存在，清出活跃可用区目录校验白名单，迁移后存为 `detachedFolders` 只读历史提示，引导用户在目标机重新关联本地目录。<br>• **MCP 授权 (`mcpPolicies`)**：普通 HTTP/stdio MCP 属于宿主机，迁移默认不把原机 MCP 凭据带去目标机；若目标机存在同名/同 ID 托管 MCP 且 `allowNewBots: true`，按目标机策略授权。 |
| **11. 原机封存路径与物理删除** | 原机磁盘空间长期回收 | • 迁移成功即立刻完成封存（`~/.deepbot/archives/migrated-out/<botId>-e<epoch>-<migrationId>/`）与可用区摘除（**`bots/<botId>/workspace` 移入封存区、`deepbot.ledger` 与 `deepbot.messages` 清除**）；<br>• 此时 `session.sqlite` 中旧 `conversations`/`entries` 的闲置字节尚未立刻从磁盘物理截断（因共享单库，且实验 3 验证原 `bot.delete` 亦未清除这些 SQLite 行）；<br>• 后续提供独立后台任务或设置页「封存备份管理」：**用户确认永久清除（或超期自动 GC）时**，才删除对应封存目录、复查 `chat-images` 零引用并清理、执行 `DELETE FROM entries/conversations WHERE id IN (...)` 并在停机或独占锁窗口运行 `PRAGMA incremental_vacuum` / `VACUUM` 归还磁盘空间。 |

---

## 7. 关键决策与待拍板项

| 序号 | 决策项 | 推荐默认方案 | 备选方案 | 对实施与体验的影响 |
| --- | --- | --- | --- | --- |
| **D1** | **协调服务（Coordinator）的部署形态** | 轻量自部署/官方极简无状态+SQLite 协调服务（支持个人小 VPS 自托管，自带按需 WSS 中继） | 仿 T3 依赖第三方托管（Clerk + Cloudflare Tunnel） | 推荐方案零供应商锁定、个人双机最简可控；且无中继大流量瓶颈（局域网直连优先）。 |
| **D2** | **在途事项遇到迁移时的默认行为** | 安全默认：**存在 `open` 事项时先拦截并提示「等待结束」或一键「中止在途事项后迁移」** | 强行带走运行中 `self` 状态试图断点续跑 | 后台 `self` 在运行中正操作宿主机特定本地目录和进程组，强行半途切机极易破坏本地代码仓库与触发重复副作用，停稳后迁移最稳妥。 |
| **D3** | **离线查看另一台电脑的对话** | 开启**轻量只读离线缓存**（仅缓存每 Bot 最近 40 条窗口及事项摘要，明示离线只读状态，禁止发送） | 离线时彻底隐藏或完全空白无法点开 | 保留离线时翻查刚才对话的实用价值，同时严禁离线排队发送从根本上防止双端脑裂。 |
| **D4** | **原机封存包的默认保留策略** | **默认永久封存（用户可在「设置 → 归档管理」一键彻底删除）**，或默认保留 30 天后提示确认删除 | 迁移成功瞬间直接物理 `rm` 原机数据 | 符合「封存并清出可用区」语义，留足排错、审计与防误迁兜底窗口，同时可用区干净清爽。 |
| **D5** | **目标主机模型不匹配策略** | 按 `(provider, model)` 自动匹配目标机已有配置，匹配不到时回落目标机 `defaultModelConfigId` 并弹提示条 | 迁移时强迫用户先在目标机创建好对应模型否则拒绝迁移 | 自动回落默认模型最符合「最简零阻塞」交互原则，用户迁过去就能立刻继续聊天。 |
| **D6** | **跨机时本机 `bot-stay` 的未读状态** | MVP 先以全局唯一 `botId` 存在本机 `unread.ts`；Phase 2 再将 `readAt` 水位纳入宿主机/协调元数据同步 | 启动期就立刻改造全量双机实时未读同步协议 | 先保证两台电脑各自阅读不乱跳、不引入额外同步并发写入风险，后续平滑升级。 |

---

## 8. 分阶段实施路线图与验证计划

### 8.1 分阶段落地路径（Phase 0 ~ Phase 4）

| 阶段 | 核心目标 | 关键交付与改动范围 | 前置依赖 |
| --- | --- | --- | --- |
| **Phase 0：宿主身份与单机基础加固** | 让每台 DeepBot 拥有稳定身份，打通跨机/迁移所需的数据层基础能力（不影响现有单机体验） | • 生成 `<dataDir>/host-identity.json`（`hostId` + Ed25519 设备密钥）与 `/.well-known/deepbot/host`；<br>• 给 `Bot` 补 `homeHostId`、`ownerEpoch`、`placement`、`migratable` 字段（未登录单机模式不受阻，登录后默认 `migratable=true`，支持锁定为「仅限本机」）；<br>• 实现 `assertBotExecutable` 写前守卫与 `Cold-Boot Ownership Gate` 冷启动核验门槛；升级 `migrateBotSupervisors` 支持未知 `homeHostId` 成员保留；增加 `localBootstrapped` 支持本机 0 Bot 空态；<br>• 抽出通用可测的 `exportBotBundle()`、`importBotBundle()`、`archiveAndEvictBot()` 原语。 | 无 |
| **Phase 1：最简同账号登录 + 轻量协调 & 远端查看/远程派工** | 达成「两台电脑登录同账号即可互相看对话、安排干活」 | • 实现轻量 Coordinator（邮箱验证码/口令登录、设备注册表、多端点地址广告、全局租约表、按需中继）；<br>• Sidecar 接入 Coordinator 与直连优先传输层（LAN/Tailscale TLS → Relay）；<br>• Sidecar 充当多机代理，聚合多在线主机 Bot 至本地 `Snapshot`，按需透传 `message.send`、`message.history`、`message.image(delivery:"data")`、`work.*`、`attention.reply`；<br>• 桌面 UI 落地设置页「账号与电脑」与侧栏跨机标签/离线只读横幅。 | Phase 0 |
| **Phase 2：右键「迁移到另一台电脑…」全链路** | 达成「右键一键将 Bot 完整迁移，原机封存并清出本机活跃副本」 | • 在 Coordinator 落地 `RegisterFreeze`、`CAS(botId, expectedHome, expectedEpoch)`、原子 `AbortMigration`（终态互斥）与 `Fencing` 广播，禁止离线强迁；<br>• 实现分块续传通道与迁移可恢复状态机 `MigrationJob`（含 `CUTOVER_UNKNOWN` / `ABORT_CONFIRMING`、`cutoverReceipt` 与 `abortReceipt` 门槛校验、原机封存清出及在线保留远端视图）；<br>• `Sidebar.tsx` 右键菜单接入「迁移到另一台电脑…」，落地迁移向导弹窗与实时进度展示；<br>• 落地设置页「已封存归档管理」（支持手动彻底物理删除与 SQLite `VACUUM`）。 | Phase 1 |
| **Phase 3：离线缓存与主管跨主机自动派工联调** | 补全远端离线只读回看与跨机团队协作 | • 本机只读缓存最近 40 条远端对话；<br>• 结合 [`bot-supervision-investigation-2026-11-25/report.md`](file:///home/swj/project/deepbot/reports/bot-supervision-investigation-2026-11-25/report.md)，打通主管 `team_list`/`team_works`/`team_assign` 经 Coordinator/Sidecar 跨主机路由器调用远端成员所在主机。 | Phase 2 |

### 8.2 可执行验证计划（实现阶段必跑验收清单）

1. **双隔离 Sidecar + Coordinator 自动化集成测试（在 `packages/agent/tests/` 新增）**：
   - 使用两套独立临时 `DEEPBOT_DATA_DIR`（真实 `session.sqlite`）+ 持久化本地回环 Coordinator 替身：
     - **跨机互访回归**：A 上 Bot X 产生 55 条图文消息（触发分页归档）与 1 件运行中事项，B 登录后查看到 Bot X 的近 40 条窗口、分页拉取第 0 页归档 PNG（`delivery: "data"`）、经 B 给 Bot X 发消息并审批通过，`ownerBotId` 与文件落点均在 A；
     - **完整迁移 + 碰撞重映射 + 重启回读**：将 Bot X 从 A 迁往 B，注入预碰撞 `ConversationId`/`EntryId`，迁移后重启 A 和 B，验证 B 历史总条数精确一致、零重复投影、`work_log` 完整、继续对话带原记忆、`shared` 图片在原机有其它 Bot 引用时未删而在无引用时移入封存；**原机 A 本机活跃副本清零（含迁走 A 唯一 Bot 的情况），而在线时 A 的聚合视图仍可展示 B 上 Bot X 的远端视图并转发操作**；
     - **单主机故障与冷启动门槛注入矩阵**：
       - `CAS` 已提交但 ACK 丢失 → 原机维持 `BOT_MIGRATING_FROZEN` 且调撤销返回 `ALREADY_COMMITTED` 后收敛为封存清出，B 幂等拿到 `cutoverReceipt` 才激活；
       - Coordinator 不可达 + 原机崩溃重启 → 重启前后均保持 `FROZEN_MIGRATING` 永不自动解冻，直到恢复在线并获原子 `abortReceipt` 才解冻，且迟到 `CommitCutover` 被拒 `MIGRATION_ABORTED`；
       - 未收到 `freezeReceipt` / `inFlight > 0` / 无 `cutoverReceipt` 时均阻止目标机激活；
       - 克隆迁前真实 `session.sqlite` 旧磁盘镜像并断网冷启 → 可迁移 Bot 锁死在 `OFFLINE_UNVERIFIED_LOCKED` 拒执行，重连立刻 `FENCED_OUT`；对比运行态已核验宿主瞬时断网续跑与离线重启动作。
2. **仓库标准检查与原生 UI 截图验收**：
   - 任何代码改动完成后遵循 [`verify` 技能](file:///home/swj/project/deepbot/skills/verify/SKILL.md)：补齐 UI `testID` 与 `tools/control/scenarios/` 场景，同步更新 [`references/features/`](file:///home/swj/project/deepbot/references/features/README.md) 对应文档；
   - 运行 `pnpm --silent verify ui run <新场景> --target native --run "$R"` 取原生窗口截图（覆盖：账号登录与双机设备列表、侧栏多机与离线态、右键「迁移到另一台电脑…」弹窗、迁后原机本机清零同时保留目标机远端视图、目标机回读）并通过 `evidence review-save` 看图复核；
   - 最后一次代码修改后必须全量通过 `pnpm --silent verify check`（退出码 `0`、`ok: true`）。

---

## 9. 证据索引与未验证边界

### 9.1 本次调研生成产物（全部位于本报告目录）

| 文件 | 用途 | 核心实证内容 |
| --- | --- | --- |
| [`report.md`](file:///home/swj/project/deepbot/reports/multi-machine-bot-migration-2026-11-26/report.md) | 中文完整产品与技术方案报告 | 概念区分、T3 实证对比、DeepBot 盘点、MVP 架构、离线冷启门槛、迁移数据清单/状态机/单主机约束、原机远端视图、决策与实施路线图 |
| [`t3-readonly-evidence.json`](file:///home/swj/project/deepbot/reports/multi-machine-bot-migration-2026-11-26/t3-readonly-evidence.json) | T3 多机机制只读核对归档 | 区分 `observed_local_tool`（`34627e16...`）、`observed_repo_evidence`、`public_t3_docs`、`inference_or_unverified` |
| [`probe.mjs`](file:///home/swj/project/deepbot/reports/multi-machine-bot-migration-2026-11-26/probe.mjs) | 隔离双 SQLite 实例 + 持久状态机合成探针 | 零产品源码修改、零 `rm/unlink`、真实 `DeepBotApp` + `openSessionStorage` + 磁盘克隆旧镜像验证 1–3 与 4A–4E |
| [`synthetic-evidence.json`](file:///home/swj/project/deepbot/reports/multi-machine-bot-migration-2026-11-26/synthetic-evidence.json) | 合成探针实跑 JSON 结果 | `"status": "passed"`；实测 `collidingRecordIdCount: 48`、`paginatedHistoryTotalCount: 51`、`duplicateProjectionObserved: false`、`sharedImageRetainedForBotStay: true`、`deletingLastBotRejectedWith: "至少保留一个 Bot"`，以及 `exp4A–exp4E` 覆盖 CAS ACK 丢失、不可达重启冻结、三前提门禁、旧磁盘镜像 `OFFLINE_UNVERIFIED_LOCKED`→`FENCED_OUT`、原机侧栏 `remote_online`/`remote_offline_readonly` 全通过 |

### 9.2 参考外部与仓库文档

- T3 Code 仓库与远程访问文档：[pingdotgg/t3code `remote-access.md`](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md)、[`outside-agents.md`](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md)
- DeepBot 主管 Bot 调研报告：[`reports/bot-supervision-investigation-2026-11-25/report.md`](file:///home/swj/project/deepbot/reports/bot-supervision-investigation-2026-11-25/report.md)
- DeepBot 远端 T3 验收报告：[`test/connectors/2026-11-24/234200-remote-t3/report.md`](file:///home/swj/project/deepbot/test/connectors/2026-11-24/234200-remote-t3/report.md)、[`test/connectors/2026-11-25/002800-remote-t3-lan/report.md`](file:///home/swj/project/deepbot/test/connectors/2026-11-25/002800-remote-t3-lan/report.md)
- DeepBot 设计与功能规范：[`DESIGN.md`](file:///home/swj/project/deepbot/DESIGN.md)、[`design/sidebar.md`](file:///home/swj/project/deepbot/design/sidebar.md)、[`references/features/README.md`](file:///home/swj/project/deepbot/references/features/README.md)

### 9.3 未验证边界

- **未在真实 Linux + macOS 双物理机上实测 T3 `t3_environment_link` 或跨机网络穿透**（T3 本机只读工具仅核实本机 `environmentId` 与能力声明）。
- **未构建或运行真实多机 Coordinator 服务、NAT 穿透中继与桌面 UI 界面修改**（本次严格限定在只读调研与 `/tmp` 隔离合成验证范围内）。
- **未读取用户真实 `~/.deepbot` 数据、未操作真实 Bot、未触碰任何真实凭据**。
