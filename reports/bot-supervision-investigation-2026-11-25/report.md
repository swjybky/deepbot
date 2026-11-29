# DeepBot 主管 Bot 调查与首版方案

用户希望指定一个 Bot，知道其他 Bot 各自负责什么，可以安排工作、看进度并收到完成汇报。本报告暂把语音里的「设定一个报道」理解为用户可配置的管理与汇报关系；「汇报」首版指事项结果通知。若原意还包括定时周报或日报，可在同一授权关系下增加汇总频率。

## 现有能力

**当前 DeepBot 的前台 Bot 原生工具无法管理其他已配置 Bot。** 已实现的链路是一个 Bot 对自己事项的管理。该 Bot 选用自己的后台分身 `self` 或派活连接器执行，执行结果回到原事项负责人验收。

| 要做的事 | 当前行为与依据 |
| --- | --- |
| 发现其他 Bot、了解职责 | 前台的系统指令拼接当前 Bot 的名称与 `instructions`。动态上下文带自身记忆、文件夹、规矩和可用执行器。模型工具表无 Bot 名录，`work_projects` 查的是 T3 项目。现有人设与工作要求是 `Bot.instructions`，数据里没有独立的团队职责或管理关系字段。 [前台注册](../../packages/agent/src/runtime/app.ts#L742) · [动态上下文](../../packages/agent/src/bot/tools.ts#L41) · [Bot 数据](../../packages/agent/src/protocol.ts#L4) |
| 直接给其他 Bot 发消息 | `say({text, workId?})` 从会话反查发言 Bot，固定写入自己的 `threadId`，带事项时还须通过 owner 校验。最终文本也发给本 Bot 的用户。用另一 Bot 的消息 ID 反应会被本会话过滤。`work_send` 向自己事项的当前 Assignment 补充说明，已结束时可以重开同一件事。 [工具与会话身份](../../packages/agent/src/bot/tools.ts#L21) · [事项补充](../../packages/agent/src/bot/tools.ts#L206) · [补充投递](../../packages/agent/src/runtime/app.ts#L2577) |
| 创建由 B 负责的正式事项 | `work_start` 用调用会话反查出的 Bot ID 调用 `createWork`。`Work.ownerBotId` 与 `threadId` 由这个 Bot 决定，`Assignment.assignee` 只选 `self` 或已注册且可用的派活连接器。实际路由顺序是用户点名、最新匹配的已确认规矩、工具参数、`self`。规则的 assignee 也必须已注册。改派保留 Work 的负责人，子事项只允许一层且要求同一 owner。来源消息必须是当前 Bot 单聊里的人或 Bot 发言。 [工作创建工具](../../packages/agent/src/bot/tools.ts#L137) · [路由和派工](../../packages/agent/src/runtime/app.ts#L1662) · [来源、父项和 owner](../../packages/agent/src/runtime/app.ts#L1745) · [规矩校验](../../packages/agent/src/runtime/app.ts#L1389) |
| 查 B 的事项状态、结果及证据 | 前台唤醒只附同 thread 的看板和近期结束事项。`history_search` 按 thread 查消息、按 owner 查事项。`work_detail`、`work_log`、`work_send`、`work_reassign`、`work_cancel`、`work_review` 均先检查 `ownerBotId`。知道 B 的事项 ID、对话 ID 或项目路径，仍没有这些工具上的访问权。 [看板](../../packages/agent/src/runtime/app.ts#L2425) · [历史检索](../../packages/agent/src/bot/tools.ts#L488) · [关键校验](../../packages/agent/src/bot/tools.ts#L23) |
| 收到 B 的完成汇报 | 后台汇报用 `assignmentId → workId → threadId` 定位，按 `report.id` 去重，旧派工的迟到汇报只留审计。普通进度和产物更新事项；`ready` 进入待验收并唤醒该事项负责 Bot。负责人 `work_review` 通过后写 `ended/done`，以 owner 的身份在原 thread 交付。失败也按该事项原有归属处理。例行属于单个 Bot，当前没有主管订阅入口。 [接受汇报](../../packages/agent/src/runtime/app.ts#L2086) · [待验收唤醒](../../packages/agent/src/runtime/app.ts#L2171) · [正式交付](../../packages/agent/src/runtime/app.ts#L2346) · [例行工具](../../packages/agent/src/bot/tools.ts#L458) |

### 三个容易混淆的入口

- **后台 `self`** 是执行器标识。派工单带 owner 的 Bot ID、人设、模型与上下文，执行发生在派工专用的后台会话，同一事项重开可复用。后台装载编码与汇报工具，`report_progress`、`report_question` 和产物登记均绑定当前派工。`explore` 建的是临时子会话。B 作为一个已配置 Bot 则有自己的常驻前台、人设、工作区和账本归属。 [派工单](../../packages/agent/src/runtime/app.ts#L1850) · [后台会话](../../packages/agent/src/bot/self.ts#L122) · [后台模型配置](../../packages/agent/src/runtime/app.ts#L2757) · [后台工具](../../packages/agent/src/bot/tools.ts#L602)
- **桌面与开发协议** 运行在用户宿主边界。宿主 `sync` 收到整份快照，侧栏切换当前 Bot，UI 按 thread 投影消息和事项。`message.send` 可以合法选中任一现有 Bot，校验 Bot、thread、引用消息和事项后，以 `person/me` 入账。宿主的 `work.cancel`、`work.reassign` 用事项 ID 操作。前台模型身份来自它自己的 `conversationId`，工具注册表没有这些 JSON-lines 命令。复制对话 ID 和桌面能跳到 T3 线程属于用户操作。 [宿主协议](../../packages/agent/src/protocol.ts#L304) · [消息校验](../../packages/agent/src/runtime/app.ts#L1073) · [消息身份](../../packages/agent/src/runtime/app.ts#L1127) · [桌面选择和过滤](../../apps/desktop/ui/state/bots.ts#L47) · [T3 跳转设计](../../references/features/work.md#L73)
- **外部执行器和 MCP**。内置本地 T3 可把服务查询经 `codemode` 暴露给模型；适配器明确过滤并拒绝直接调用 `t3_thread_launch`、`t3_thread_send`、`t3_thread_interrupt` 及 pending-request 工具。实际 T3 补发由 DeepBot 派工的 `sessionRef` 定位到已绑定的外部线程。远端 T3 适配器不进模型的工具目录，项目查询走专用入口。ACP 同样是执行器会话。普通 MCP 以带命名空间的工具注册，按前台 Bot 或后台派工所属 Bot 的名单与配置版本复核调用。若第三方服务恰好提供同名工具，其资源与权限由该服务实现；当前 DeepBot 未把本机 Bot 管理协议作为这种服务暴露。 [T3 工具过滤](../../packages/agent/src/connectors/t3code.ts#L181) · [T3 补发](../../packages/agent/src/connectors/t3code.ts#L262) · [MCP 工具注册](../../packages/agent/src/connectors/mcp-tools.ts#L60) · [授权复核](../../packages/agent/src/runtime/app.ts#L652) · [ACP 适配器](../../packages/agent/src/connectors/acp.ts)

**隔离边界。** 私有对话、记忆、事项可见性由上述业务入口约束。前台文件工具同时受当前文件权限与真实路径范围约束，公共工作区和用户所连的目录可共享。后台 `self` 的 Bash 目前以本机用户身份运行，普通 MCP 使用服务凭据。若新功能承诺后台也无法跨读本地私有数据，必须给自动团队事项使用有硬隔离的执行环境，并按事项收窄文件、网络和连接器能力。现有逻辑隔离只支持这里核实的模型工具结论。 [文件范围](../../packages/agent/src/runtime/app.ts#L814) · [权限说明](../../README.md#L125)

### 设计与 Git 历史

- `4a5ac0b` 收录的早期架构把单聊、事项账本和执行器列为 M0–M3；第 9 节在后续 G1 设想 `bot:B` 作为执行端口、派工链防环，并约定普通 Bot 消息默认不唤醒其他 Bot。源码实际只有 `self` 与连接器派工注册。本次方案选 B 持有它真正执行的事项，让 B 的动态页和验收链路原样可用，A 通过授权关系观察 B 的事项。这覆盖用户要求可以「安排他们去干活」且「盯着他们的事项」。 [历史架构 §9](../../reports/bot-architecture-2026-11-09/03-deepbot-bots-architecture-zh.html#L424) · [实际执行器注册](../../packages/agent/src/runtime/app.ts#L529)
- 本次检查以工作区快照为准，同时核对本地 `main` 的 `4a5ac0b` 和本地已有的 `origin/main` 引用 `0adb443`。对比派工、工具与协议变化，并查 `bot:B` 相关历史。发布提交涉及前台工具轮次、产物与 T3 桌面跳转，以上边界在两版中一致。已有 T3 路由变更也展示了为何应从实际 Assignment 判断由谁执行。 [T3 路由回归报告](../../test/dispatch/2026-11-19/000906-t3-rule-precedence/report.md)

## 首版产品方案

在「Bot 信息 → 配置」增加「管理与汇报」。用户选 A 为主管，逐个勾选可管理的 B，并保存每条授权。新增可分享的短「团队职责」，与各 Bot 完整人设分开填写。角色配置由桌面宿主写入，模型身份仍由会话或派工确定。

| 能力 | 首版入口和授权 |
| --- | --- |
| 查职责 | A 的 `team_list` 只返回授权名单里的 Bot ID、显示名、团队职责与可用状态。新增关系默认关闭，旧 Bot 均无关系。 |
| 看事项和状态 | `team_works` 支持按成员、状态和游标查询，也能凭 Work ID 读允许的结果摘要。按 `Work.ownerBotId` 和当前关系校验。默认范围是 A 派出的事项；用户可显式扩大到 B 全部事项的索引与状态。可见字段包括标题、阶段、更新时间、是否待验收或已结束。共享结果单独授权，返回已批准共享的摘要和产物引用；文件打开仍检查单项权限。 |
| 发消息 | `team_send` 可向授权成员发内部留言，持久入 B 的「团队收件箱」，显示真实发件 Bot 和可选的已授权事项引用。B 可从收件箱显式回复原留言；回复权限定该消息链。首版留言静默入箱，B 从收件箱或自己的前台工具主动查看。需要执行的请求走正式派活入口。 |
| 正式派活 | `team_assign` 要求成员、标题、目标、验收标准、范围、允许传给 B 的背景和稳定请求键。后端创建唯一一件 Work，`ownerBotId=B`，归 B 的动态页，由 B 当前派工负责执行并由 B 的前台验收。A 得到真实 Work ID。首版默认在 B 生成待用户确认的事项，用户可选择为某条关系开放低风险自动启动，且仅在执行器能落实该事项的权限范围时开放。外部发布、删除、发送等沿用用户的审批边界。 |
| 主动回报与订阅 | A 派出的事项默认开启终态回报。用户可另行订阅 B 的可见范围内、订阅生效后的终态。触发条件是账本进入 `done`、`failed` 或 `cancelled`；`ready` 只表示待验收，排队、进度与等待状态供查询。报告附成员、事项标题、终态、时间、受权摘要与跳转引用。B 可以显式向有回报权限的主管发送一次与自己 Work 绑定的状态说明，界面标记为说明，终态仍以账本为准。 |

### 最小实现路径

1. **先做关系和受限查询。** 在账本记录 A→B 的关系与可用能力，持久化用户确认与版本。新建前台入口统一通过关系检查和字段投影。避免复用整份快照或原版 `work_detail`，后者带原始 Brief、执行日志和汇报。保留用户原有事项和私聊的所有权。
2. **创建 B 的事项。** 在 `createWork` 提取可复用的校验和入账部分，为团队事项提供显式的来源类型及 B 的授权目录。事务里同时写 Work、派活来源（A、B、授权版本、原请求、根请求 ID）及待确认或待派工记录。用 `(A, requestKey)` 去重，重试返回同一 Work ID，同键不同内容报冲突。关联通过明确的派活来源记录实现，现有同 owner 的 `parentWorkId` 语义继续用于单 Bot 子项。团队输入不使用 B 最近的用户消息作为兜底，也不自动命中基于那些消息的派工规矩。底层继续用 Assignment、容量调度、产物和 owner 验收。
3. **从真实状态生成汇报。** 在终态提交时写持久通知记录，同一事务记录状态与通知。以 `(workId, executionGeneration, terminalOutcome, recipientBotId)` 唯一化，重试沿用原键，重开分配新代次，旧 Attempt 迟到的 `ready` 不能覆盖当前 Work。主管的派出回报与订阅命中同一次终态时合并。用现有 `queueInput` 与幂等提交机制唤醒 A，另带清晰的团队事件类型；事件只带获准摘要。撤权后复核查询、排队投递、产物打开与尚未启动的团队作业，抑制失效授权下的交付与启动，已运行的事项仍由 B 和用户管理。
4. **限制传播和权限。** 首版只允许单层关系，拒绝自管、反向与多级关系，团队派入事项禁止再向其他 Bot 派活。模型收到留言、回报或转发结果时，内容按数据处理。新的正式派活须关联主管会话的明确用户指令或桌面批准，单靠这些事件无法获得派工授权。用户确认与权限闸仍按真实动作、执行器和路径判断；主管不能通过团队工具代替 B 验收、替用户审批或读取完整私聊、人设、记忆和后台日志。

**实施优先级。** 优先用「关系授权 → 创建 B 的唯一事项 → B 验收 → A 收到一次终态」验证端到端。若用户愿意让 A 持有主事项，则也可在后续增加旧设计的 Bot 执行器端口，通过显式关联将 B 的工作回报桥接到 A 的 Assignment。通过 T3 或普通 MCP 代转消息，既无法天然保证 Work 的归属，也无法获得 B 本地账本的授权终态，因此不作为首版主链路。

**首版验收目标。** 用户给 A 只授权 B 时，A 能查 B 的职责，给 B 留言，在 B 的动态里看到唯一新事项，看到从排队到待验收的状态，并在 B 验收通过后收到一次通知。重试、重启、重复汇报和订阅重叠各验证一次；再检查 B 私聊不可跨查、反向派活被拒、撤权后未投递的通知失效，且失败和取消各收到正确状态。

## 证据与边界

- 假设一是已有代码实现了历史 `bot:B` 端口。由于它是唯一可能打通完整产品链路的入口，优先核对了工具注册、运行时身份和执行器注册，再把 B 的原始 ID 与 `bot:` ID 交给实际 `work_start`。两次都被拒为找不到连接器。
- 假设二是 `say`、`work_send` 或宿主 `message.send` 为同一能力。核对实际工具参数、消息 author 和 thread；隔离运行查到桌面宿主以用户身份发给选中的 Bot，前台 `say` 固定发给当前 Bot 的用户，`work_send` 按 owner 校验。
- 假设三是现有后台 `ready` 或 T3 线程能充当跨 Bot 汇报。当前 `ready` 只唤醒原事项的 B，T3 的线程是绑定到派工的外部资源。跨 Bot 管理需要用户授权和新的事件路由。

- CLI 运行 `af248c11f8e0f5bc`，源码指纹 `78559cb8b0a091835591e26447bbeb85cc0800036a6083ecccd41c68ba1c78b0`。真实 JSON-lines sidecar、本地模型替身、独立 SQLite。B 的两个 `self` 事项均为 `ended/done`，交付只在 B。三种 Bot、thread 和引用错配命令均返回明确错误。 [宿主证据](host-evidence.json)
- 另用同一份 verify 源码快照，只读挂载至独立 Bubblewrap 实例。运行真实 `DeepBotApp` 与 Pi Durable，模型脚本记录实际声明的工具与调用结果，使用内存账本和临时文件系统，无外部模型或连接器。两名前台各收到相同的 24 个工具，B 的后台收到独立工具组。A 的 9 次越权调用均被拒，历史检索返回空，A 自己的 `say` 成功，B 的事项与消息未变化。 [模型证据](model-evidence.json) · [探针源码](probe.mjs)
- 两轮只用合成数据，未读取用户现有 Bot 的聊天或触发其任务。桌面切换按源码核对，未做原生截图验收；T3/ACP 的调用与权限依据源码，未连线上执行器。本报告仅交付调查和方案。
