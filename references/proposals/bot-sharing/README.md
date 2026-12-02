# 跨账号共享 Bot 方案（提案）

> 状态：已确认，实现中（2026-11-29 修订：受邀者可审批自己发起的事项，见 §3.5）。本文不改变现有行为，现有行为以[功能地图](../../features/README.md)为准。
> 设计稿：[design.html](design.html)（浏览器直接打开；`?s=<画面>` 单独查看一张）。截图在 [screenshots/](screenshots/)。

## 1. 已确认的产品范围

- 所有者在侧栏右键 Bot →「分享 Bot…」，由中继生成 **5 分钟有效、只能成功兑换一次** 的邀请链接。
- 另一账号在「＋ → 导入 Bot」Tab 粘贴链接并导入。
- 导入后双方使用 **同一个 Bot、同一条对话**：受邀者能看到分享前的历史和之后的消息，可以发消息并看到回复。Bot 仍在归属电脑上运行。
- 分享一直有效，直到所有者撤销。Bot 设置、执行器配置、规矩、例行、记忆和其他连接始终由所有者管理。
- **审批**：受邀者可以确认**自己在该共享对话里发起的事项**产生的提问和审批；所有者仍能确认全部事项。其余确认请求对受邀者只显示占位（§3.5）。

## 2. 现状与差距（读代码得出）

| 现有能力 | 位置 | 对共享的意义 |
| --- | --- | --- |
| 协调服务默认是单账号模式，建第二个账号会被拒绝 | `coordinator/src/cli.ts` `--single-account`（默认 `1`）、`auth.ts` `SINGLE_ACCOUNT_MODE` | 跨账号共享要求服务以 `--single-account 0` 运行，两个账号注册在同一协调服务上。跨服务联邦不在本期范围 |
| 中继只在同一账号内转发：`getDevice(conn.accountId, toHostId)`，目录也只按账号广播 | `coordinator/src/server.ts` | 需要新增「授权」层，允许特定跨账号流量 |
| 同账号对端被整体信任：`authorizedSyncPeer` 只核对 `accountId` 一致，转发来的 `bot.upsert / rule / memory / attention.reply / work.cancel` 等都能执行 | `agent/src/multihost/manager.ts` `handleForwardedCommand` | 受邀者不能走这条路径，需要单独的**白名单**主体 |
| 远端 Bot 的会话窗口、增量订阅、图片和文件预览通道、断线重连和 epoch 核验都已具备 | `manager.ts`、`panel.ts`、`file-previews.ts` | 受邀者侧直接复用远端 Bot 的显示和同步，增加的主要是鉴权和过滤 |
| 消息作者只有 `{ kind: "person", id: "me" }` | `protocol.ts` `Message.author`，`runtime/app.ts` | 共享对话需要区分是谁发的消息 |

## 3. 数据与授权模型

### 3.1 协调服务新增两张表

```sql
bot_share_invites (
  invite_id TEXT PRIMARY KEY,          -- 链接中的公开部分
  secret_hash TEXT NOT NULL,           -- 链接 #片段 里密钥的 SHA-256，服务端不存明文
  owner_account_id TEXT NOT NULL, bot_id TEXT NOT NULL,
  home_host_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
  bot_card_json TEXT NOT NULL,         -- 名字、形状、颜色、电脑名：预览用，由归属端签名
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,   -- created_at + 5 分钟
  redeemed_at INTEGER, redeemed_by_account_id TEXT, cancelled_at INTEGER
);
bot_share_grants (
  grant_id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL, bot_id TEXT NOT NULL, guest_account_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'chat',  -- 本期唯一取值
  invite_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  revoked_at INTEGER, revoked_by TEXT, -- 'owner' | 'guest' | 'bot_deleted'
  UNIQUE (owner_account_id, bot_id, guest_account_id)
);
```

- **兑换只能成功一次**：`UPDATE bot_share_invites SET redeemed_at=?, redeemed_by_account_id=? WHERE invite_id=? AND secret_hash=? AND redeemed_at IS NULL AND cancelled_at IS NULL AND expires_at > ?`，影响行数为 1 才在同一事务里写入 grant。
- 同一个受邀账号已有有效 grant 时，兑换返回已有 grant，不重复建立。所有者账号兑换自己的链接会被拒绝。
- 预览（`/v1/shares/inspect`）只校验密钥并返回 `bot_card_json` 与剩余秒数，**不消耗**邀请。按账号和来源地址限流，同一 invite 连续失败 5 次就作废。
- 一个 Bot 同时最多有 1 条未兑换的邀请，新生成会作废旧的。

### 3.2 链接

`deepbot://share/<inviteId>#<secret>.<hostKeyFp>`

- `secret` 为 32 字节随机数，只在 `#` 片段里，不进服务端日志。
- `hostKeyFp` 是归属电脑 box 公钥的指纹。受邀端拿到中继下发的公钥后先核对指纹，再建立端到端加密，这样即使协调服务被冒充也无法插入中间人。
- 链接只能在同一协调服务内兑换。受邀端会先比对自己登录的服务，不一致时提示「这个链接来自另一个协调服务」。

### 3.3 中继路由

- 每帧继续按现有同账号规则检查。不满足时再查 grant：`(源账号, 目标主机)` 必须对应一条未撤销的 grant，并且目标主机等于该 Bot 当前租约的 `home_host_id`（所有者 → 受邀者方向则是受邀账号的任意已登记设备）。
- 中继在转发的信封里加上 `fromAccountId` 和 `grantId`，归属端不信任包体里自带的身份。
- 跨账号目录 `share.directory`：受邀者只收到被共享 Bot 的卡片和归属主机的公钥；所有者只收到受邀账号的设备公钥，没有对方的其它 Bot 和设备名。
- 撤销后立即从路由缓存删除该 grant，在途帧一律丢弃。

### 3.4 归属端鉴权（核心安全边界）

新增主体类型 `guest`：`{ grantId, guestAccountId, botId }`，由 `principalFor(fromHostId, envelope)` 得出，与现有的同账号 `peer` 分开处理。

| 受邀者请求 | 处理 |
| --- | --- |
| `directory.sync.req` | 只返回被共享的这一个 Bot，`panelVersion` 能力置空 |
| `message.history`（含订阅） | `threadId` 必须等于该 Bot 的 `dm:` 线程。返回前经过 §4 的可见性过滤 |
| `message.send` / `message.send-images` | `botId`、`threadId` 必须匹配。作者写成受邀账号（§5），与本机消息共用同一条队列 |
| `image.req`、文件预览 | 引用的消息必须在该线程中，并且通过 §4 的附件规则 |
| `attention.reply` | 仅限 §3.5 的「受邀者可答」卡片；其余返回「此操作仅限所有者」 |
| 其余全部类型（`bot.upsert/delete`、`rule/routine/memory.*`、`work.cancel/reassign`、`artifact.*`、面板读取、迁移等） | **默认拒绝**：返回「此操作仅限所有者」 |

鉴权采用白名单。以后新增的命令默认不对受邀者开放，必须显式加入名单。按 [错误变规则](../../../.agents/skills/ccs-mode/SKILL.md#错误变规则) 第 1 条，用类型 `GuestCommand = Extract<HostMessage, { type: "message.send" | … }>` 限定处理函数，让越权分支在类型上写不出来；再补一条测试，给受邀者逐个发送全部 `HostMessage` 类型并断言被拒绝。

### 3.5 受邀者审批（最小权限）

**归属记录**（持久化，旧数据缺省视为所有者）：

- `Work.requestedBy?: string`：创建事项时取触发它的用户消息作者（`"me"` 或 `"acct:<accountId>"`）。同一批触发消息作者不一致时记为 `"me"`。子事项、改派、复审继承父事项。
- `Attention.requestedBy?: string`：来自事项的卡片取 `Work.requestedBy`；前台对话中直接提问取本轮触发消息的作者；规矩确认、例行删除、`external` 类不记录（始终仅所有者）。

**受邀者可答**当且仅当同时满足：

1. 主体是 §3.4 的 `guest`，其 grant 在协调服务和归属端都未撤销；
2. 卡片 `botId`、`threadId` 等于该 grant 的 Bot 及其 `dm:` 线程；
3. `requestedBy === "acct:<guestAccountId>"`；
4. `kind` 为 `decision` 或 `approval`（含 T3 审批与 T3 提问），且没有 `rule`、`routineDeletion`；
5. 现有 `answerAttention()` 校验全部照常（`state: "open"`、非空、`replyPending`、一卡一答等）。

**两端校验**：

- 归属端：按中继信封的 `fromAccountId`、`grantId` 得出主体，不信任包体身份；在 `attention.reply` 和 `message.send` 的聊天拦截、Bot 代答 `question_answer` 的来源绑定三处都使用同一个判定函数 `guestMayAnswer(principal, attention)`。
- 受邀端：只在归属端下发的卡片带 `viewerMayAnswer: true` 且 `requestedBy` 等于自己账号时渲染可点的选择卡片；否则渲染占位。中继对 `attention.reply` 帧照常核对 grant。
- 聊天拦截：受邀者发「同意 / 拒绝」等文字时，只能命中**受邀者可答**的唯一未决卡片；不满足时按普通消息处理，不会消耗所有者的卡片。
- Bot 代答：`sourceMessageIds` 中受邀者的消息只能绑定受邀者可答的卡片。

**下发与显示**：受邀者可答的卡片下发完整内容（问题、动作说明、选项），其余卡片只下发占位（`id`、`kind`、`state`、发起人名字，处理后的「已确认 / 已拒绝」）。答复写入 `answeredVia: { kind: "person", id: "acct:<guestAccountId>" }`，两端显示「由 周屿 批准」。

**不变的边界**：受邀者答复只解除既有的审批闸门，不改变 `policy/gate.ts` 哪些动作需要审批，也不给事项新增权限；事项仍在所有者电脑上按所有者的权限执行。受邀者不能停止或改派事项、不能确认规矩、不能管理 Bot、执行器和其他连接。撤销后，受邀者发起的未决卡片仍可由所有者处理，受邀者的答复两端都拒绝。

## 4. 可见边界

| 内容 | 受邀者 | 说明 |
| --- | --- | --- |
| 双方与 Bot 的文字消息，**包括分享前的历史** | 可见 | 同一条线程，按现有 10 条一页的窗口加载更多 |
| 消息里的图片附件 | 可见 | 沿用加密 image 通道，仅限本线程的消息 |
| 消息里引用的文件（用 previewVersion:1 预览） | 可预览，不能打开或定位 | 已有「远端不支持直接打开本机文件」的限制继续生效 |
| 事项交付消息（`事项 · 标题` + 正文） | 可见 | 只显示消息本身，不能打开事项详情、产物和工作目录 |
| 受邀者自己发起的事项产生的提问、批准、T3 提问卡片 | 完整可见并可作答 | 见 §3.5；所有者同样可答 |
| 其他提问、批准、规矩确认、T3 提问卡片（`attentionId`） | 只显示占位「等待 林夏 确认」 | 问题、动作内容、目的地、命令都不下发，处理后变成「林夏 已确认」或「已拒绝」 |
| `notice` 类系统消息（执行器错误、配置变更等） | 不可见 | 在服务端过滤，不是在受邀端隐藏 |
| 信息栏「动态 / 资料库 / 配置」、规矩、例行、记忆、主管成员、模型配置、文件夹 | 不可见 | 信息栏只显示头像、名字、分享者和所属电脑，以及「设置由 林夏 管理」 |
| 运行状态（正在输入、进行中件数） | 可见 | 运行件数只用于等待动画，不列出事项名称 |

过滤在归属端的 `readLocalPeerHistory` 与增量推送里**按主体**进行。窗口摘要（`windowDigest`）对过滤后的结果计算，所以同账号设备和受邀者的摘要不会互相混用。

## 5. 作者与 Bot 上下文

- `Message.author` 扩展为 `{ kind: "person", id: "me" | "acct:<accountId>", name?: string }`。旧消息缺省视为所有者。旧客户端不认识 `name` 时忽略，仍显示为自己的消息。这是已知的降级，在 §8 的版本门槛中处理。
- 显示：当前查看者自己的消息在右侧用 Bot 色气泡；另一个人的消息在左侧，用白底描边气泡并在上方标出名字；Bot 消息不变（见设计稿 `guest-chat`）。
- 线程有受邀者后，送给模型的用户消息带上说话人前缀（`[周屿]`），让 Bot 能分辨是谁在说话。所有者的人设和规矩仍然适用。
- 受邀者发来的消息触发事项时，事项照常在所有者的电脑上、按所有者的权限执行。命中审批的动作由受邀者或所有者确认（§3.5）。

> **已知风险（已接受）**：受邀者的消息可以让 Bot 在所有者电脑上按现有权限做事，并确认自己发起的审批。分享弹窗写明「对方可以确认自己发起的事项」。本期不加「受邀者派出的事项都要我批准」开关。

## 6. 撤销与生命周期

| 事件 | 所有者 | 受邀者 |
| --- | --- | --- |
| 所有者点「停止分享」（系统确认框） | grant `revoked_by=owner`，归属端立即取消该主体的订阅和在途请求 | 中继推送 `share.revoked`：侧栏移除该 Bot，清空内存里的会话窗口、图片缓存和草稿，顶部信息浮层提示「林夏 已停止分享「小器」」 |
| 受邀者右键「退出共享」 | 名单中移除对方 | 与上一行相同，但不显示浮层 |
| 所有者删除 Bot | 所有 grant 置为 `bot_deleted` | 同撤销 |
| Bot 迁移到所有者的另一台电脑 | grant 不变（按账号加 botId 记录），中继按新租约路由，epoch 照常核验 | 与归属电脑离线、上线的表现相同，然后继续使用 |
| 归属电脑离线，或所有者退出登录 | — | 会话只读，与现有 `remote_offline` 一致 |
| 受邀账号新增一台设备 | — | grant 属于账号，新设备登录后自动出现该 Bot（同账号同步） |

撤销**不能收回**受邀者已经看到的内容。受邀端本来就不把远端会话写入磁盘（[同账号设备](../../features/multi-machine.md)：「协议未增加磁盘缓存」），所以撤销后本机不会留下可恢复的数据。受邀者之前发的消息保留在所有者的线程里，仍标注作者。

## 7. 界面（设计稿）

| 画面 | 要点 |
| --- | --- |
| `import-ready`（主图） | 弹窗页眉用分段 Tab 代替标题：「创建新 Bot」｜「导入 Bot」。粘贴后显示头像、名字、「林夏 分享 · 工作室电脑在线」，下面三行说明能做什么、不能做什么，页脚左侧显示邀请倒计时 |
| `import-empty` | 头像位置用默认形状的虚线轮廓占位。输入框与创建页的名字框在同一位置，自动获得焦点 |
| `create` | 原有内容不变，只把标题换成 Tab |
| `import-error` | 失效、已被使用、已撤销、来自其他服务、自己的 Bot，都走弹窗内的顶部错误浮层。保留输入，「导入」保持禁用 |
| `share-menu` / `share` | 右键菜单「设为主管」后面新增「分享 Bot…」，只对本机归属的 Bot 显示。弹窗里是链接（复制、倒计时）和已分享名单（「停止分享」） |
| `guest-chat` | 侧栏名字后和顶部胶囊里显示 16pt 弱色「两人」图标，悬停提示「林夏 分享」。他人消息带名字。受邀者自己发起的卡片按选择卡片完整显示并可作答，底部注明「你发起的事项 · 你和林夏都可以确认」；所有者发起的只显示占位 |
| `owner-guest-approval` | 所有者侧：受邀者消息带名字；受邀者发起的卡片作答后注明「由 周屿 批准 · 周屿发起的事项」；所有者发起的卡片只有所有者能答 |
| `revoked` | 该 Bot 已从侧栏移除，顶部显示信息浮层 |

设计取舍（偏离现有规格的地方，实现时同步写进设计文档）：

1. **Tab 放在页眉、标签超过 4 个字**：`tabs.md` 要求每个标签 2–4 个字并居中。这里按要求保留「创建新 Bot」原词，靠左放在标题位置，所以需要在 `tabs.md` 增加「弹窗页眉 Tab」的变体。
2. **两个 Tab 的弹窗高度固定为创建页的自然高度（约 706pt）**。否则切换时弹窗重新居中，Tab 会从鼠标下方跳走。导入页下方多出的留白是这个取舍的代价。
3. 导入页三行说明属于「缺少就无法正确判断的风险说明」，符合 `feedback.md` 允许静态说明的条件。
4. 新增两个图标 `users`、`link`，按 `icon.md` 加进 `theme/icons.ts`。
5. 未登录账号时，「导入 Bot」页显示带管理入口的空状态「登录账号后可以导入别人分享的 Bot」和「去登录」，跳转到设置里的电脑分区。这个状态未出图。

## 8. 兼容、迁移与重连

- **持久化**：协调服务只新增表，不改旧表。Agent 账本里的 Bot 增加可选字段 `share?: { role: "owner"; guests: number }`；受邀方的共享 Bot 不写入本地账本，只存在于内存投影。旧数据不需要迁移。
- **能力协商**：归属端在目录中声明 `shareVersion: 1`。只有声明了这个能力的电脑才显示「分享 Bot…」；协调服务对未声明的主机拒绝生成邀请。受邀端版本太旧时无法兑换，服务返回「请更新 DeepBot 后导入」。
- **旧客户端（已定：先升级再开放分享）**：协调服务记录每台设备上报的 `shareVersion`。所有者账号下任一已登记设备（含 Android）未声明 `shareVersion: 1` 时，拒绝生成邀请，返回「请先把这些设备更新到最新版：<设备名>」。桌面端在分享弹窗里用错误浮层显示。
- **断线重连**：grant 是服务端状态。重连后 `share.directory` 随目录一起全量下发，受邀端按现有流程重新订阅已选会话、校验窗口摘要。撤销发生在离线期间时，重连后的目录里没有该 grant，受邀端按撤销处理。

## 9. 实现分步（待确认后进行）

1. 协调服务：两张表、`/v1/shares` 的 create、inspect、redeem、revoke、list 接口、跨账号路由与 `share.directory`，加上单元测试和双账号端到端测试。
2. Agent：`guest` 主体、白名单、可见性过滤、作者字段，加上越权测试（遍历全部命令类型）。
3. 桌面端：创建弹窗加 Tab 和导入页，右键「分享 Bot…」和分享弹窗，共享标记、他人消息样式、确认卡片占位。
4. verify：新增原生场景 `bot-share`，用双账号环回协调服务完成分享 → 导入 → 收发 → 撤销；同时更新功能地图（新建 `bot-sharing.md`、覆盖行、新的 `modal:` 和协议命令）以及 Android 端的后续评估。

## 10. 已定事项（2026-11-29）

1. 受邀者可以审批自己在共享对话里发起的事项（§3.5）；不加「受邀者派出的事项都要我批准」开关。
2. 所有者账号的旧版设备先升级，才能开放分享（§8）。
3. 分享前对话里的图片可见、引用文件可预览（§4）。
