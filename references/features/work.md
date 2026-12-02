# 动态与事项

## 1. 功能说明

在聊天里交代的事，Bot 会开成「事项」：有目标、验收标准、派活对象、进度和产物。事项交给 Bot 自己的后台分身，或交给可以派活的连接器（如 T3 Code）去执行。

右侧信息栏的「动态」页列出：

- 进行中的事项；
- 即将进行的例行；
- 这台电脑的连接状态；
- 可展开的「已结束」事项。

点一个事项会打开事项详情，在详情里可以停止事项、改派给别的执行者、预览产物。

## 2. 用户路径

1. 点中间头部的 Bot 胶囊（`id:bot-pill`），打开右侧信息栏，默认就在「动态」页（`infoTab = "activity"`）。
2. 「事项」区（`id:works-active`）：每个进行中的事项是一张卡片（`id:work-<workId>`），执行中时会有脉冲点（`id:work-<workId>-running`）。没有事项时显示「暂无进行中的事项」。
3. 「即将进行」区：例行列表，每个都带开关；入口是「暂无例行」或「管理例行」，见 [Bot 配置、规矩与例行](bot-configuration.md)。
4. 「已结束」（`id:works-ended-toggle`）：点击展开或收起（`id:works-ended`）。
5. 点事项卡片，弹出「事项详情」（`id:work-detail-dialog`，`modal = "workDetail"`），内容包括：
   - 目标和验收标准；
   - 派活对象：未结束的事项可以在这里改派；当实际派工使用 T3 Code 时，下拉框右侧会显示仅用于桌面端的「打开 T3 会话」按钮（`id:work-open-t3-session`），未同步到会话时禁用，非 T3 派工不显示；
   - T3 Code 中需要手动处理的请求：点「打开 T3 Code」定位原派工线程。桌面不可用时会提示原因，有网页链接时可另点「在浏览器打开」；
   - 目录、进度、Bot 已代批的操作；
   - 产物：点开可只读预览，点「返回事项」回到详情。远端详情按 artifactId 列出产物，不按名称查找；查看文件独立于交付说明。
6. 未结束的事项，标题栏右侧有「停止事项」按钮（`id:cancel-work-<workId>`）。

## 3. 前后端对应

- **覆盖** 界面 `tab:activity`、`modal:workDetail`；接口 `work.cancel`、`work.reassign`

| 层 | 位置 |
| --- | --- |
| 动态页 | [BotInfoPanel.tsx](../../apps/desktop/ui/features/bot-info/BotInfoPanel.tsx) 中的 `Activity()` 和 `WorkListCard()` |
| 事项详情 | [WorkDetail.tsx](../../apps/desktop/ui/features/bot-info/WorkDetail.tsx)：`work-detail-dialog`、`work-detail-<id>`、`work-assignee`、`work-open-t3-session`、`work-progress-<id>`、`work-approvals-<id>`、`cancel-work-<id>`、`work-preview-back` |
| 前端状态 | [state/bots.ts](../../apps/desktop/ui/state/bots.ts) 的 `currentWorks`；[state/runtime.ts](../../apps/desktop/ui/state/runtime.ts) 的 `cancelWork()`、`reassignWork()`、`assigneeOptions`、`phaseLabels` |
| 后端接口 | `work.cancel` 和 `work.reassign`，由 [runtime/app.ts](../../packages/agent/src/runtime/app.ts) 的 `cancelWork()` 和 `reassign()` 处理。事项状态通过 `work.updated` 事件和快照推送 |
| 执行 | Bot 自己的后台分身见 [bot/self.ts](../../packages/agent/src/bot/self.ts)，外部执行者见 [connectors/](../../packages/agent/src/connectors/)。派活规则在 [work/ledger.ts](../../packages/agent/src/work/ledger.ts) 和 [policy/gate.ts](../../packages/agent/src/policy/gate.ts) |
| 数据 | 都在 `deepbot.ledger` 文档里：`data.works[]`（`phase` 取值为 queued、running、waiting、review、done、failed、cancelled）、`data.assignments[]`、`data.artifacts[]`。后台执行的对话记录在 pi-durable 的 `conversations`、`entries` 和 `tasks` 表中 |
| 快照字段 | `snapshot.works`、`snapshot.assignments`、`snapshot.artifacts` |

## 4. 用 verify CLI 怎么驱动

```bash
R=$(pnpm --silent verify env start | node -pe 'JSON.parse(require("fs").readFileSync(0)).runId')

# 从对话发送合成关键词，完成场景并截图
pnpm --silent verify ui run work-flow --run "$R"
pnpm --silent verify ui run work-flow --target native --run "$R"

# 两件后台事项交付相同正文，核对各自的标题
pnpm --silent verify ui run work-deliveries --run "$R"
pnpm --silent verify ui run work-deliveries --target native --run "$R"

# 后端：用不存在的事项验证预演和错误提示
printf '%s' '{"workId":"work-missing"}' | pnpm --silent verify api call work.cancel --run "$R"          # 只预演
printf '%s' '{"workId":"work-missing"}' | pnpm --silent verify api call work.cancel --apply --run "$R"  # 「事项不存在」，退出码 1
printf '%s' '{"workId":"work-missing","assignee":"self"}' | pnpm --silent verify api call work.reassign --run "$R"

# 事项的真实流程由回归测试覆盖：后端 runtime.test.ts，前端 shell.test.tsx、work-list.test.tsx
pnpm --silent verify check run --scope all --run "$R"

pnpm --silent verify env stop --run "$R"   # 用完停止实例。不再需要数据时，按验证技能「收尾」一步删除
```

[work-flow.json](../../tools/control/scenarios/work-flow.json) 发送 `DEEPBOT_VERIFY_WORK`，从动态打开事项详情、展开目标、关闭并连续重开，检查每次重开恢复默认摘要。

## 5. 注意事项

- **派单正文边界**：新开事项发给执行者（T3 Code、远端 T3、ACP、`self`）的正文统一由 [connectors/port.ts](../../packages/agent/src/connectors/port.ts) 的 `formatDispatchBrief()` 生成，只包含机器人名字（`Bot：<botName>`）和机器人安排的任务信息（`目标`、`验收标准`，以及显式提供的 `范围` 与 `背景`）；已结束后通过 `work_send` 重开的事项只发机器人名字、最新确认的目标，以及最多一个最近的真实相关产物（有才发，自动过滤 T3/ACP 完成汇报占位文本）。禁止自动附带用户原话、聊天人设（`bot.instructions`）、旧目标与限制、历史汇报、长期记忆或内部元数据；`sourceMessageIds` 仅用于路由与拒派校验，权限、连接目录与 `cwd` 继续由系统层传递。回归入口见 [connectors.test.ts](../../packages/agent/test/connectors.test.ts) 与 [runtime.test.ts](../../packages/agent/tests/runtime.test.ts)。
- **派活对象的决定顺序**（`route()`）：用户原话点名 > 匹配的已确认规矩（关键词 `*` 匹配全部；派活对象已不在的规矩跳过）> Bot 传的 `assignee` > `self`。Herdr 参数与 ACP 名字撞车时的例外和报错写法见[连接](connectors.md)的 Herdr 注意事项。
- **远端 T3 Code**：使用所选执行器 ID 调用 `work_projects`，将项目 ID 和同一执行器 ID 传给 `work_start` 或 `work_reassign`。项目 ID 可跨电脑路径差异，派工时在该实例的项目列表查验。事项详情改派到远端 T3 Code 时，从所选实例读取项目，选中项目后提交改派。配置修改、断线、重启后的进度、补发、停止和审批都按原派工的实例 ID 路由。
- **聊天附件**：创建事项时按 `sourceMessageIds`（省略时按本轮消息）、同会话引用关联附件。追加和重新打开事项也会关联本轮附件。执行器收到派单文本的「附件路径」段。远端 T3 Code 由同账号在线 DeepBot 按配对的 T3 环境 ID 确认归属电脑，将文件原样保存在该电脑上为来源 Bot 保留的工作区，确认后才启动或补发派单。归属电脑不可用时在事项中记录原因。改派时按新执行器重新准备路径。
- **T3 派活模型覆盖**：`work_start` 的可选 `t3ModelSelection` 仅在用户明确要求覆盖本次 T3 线程模型时使用；省略时沿用目标 T3 项目的完整默认模型（包括 `options`），不会传入 Bot 自身模型。该覆盖绑定在所选 T3 执行器上，跨执行器改派时不会带到新执行器。
- **打开原 T3 线程与「打开 T3 会话」**：事项详情和聊天共享 [T3 跳转按钮](../../apps/desktop/ui/components/T3ThreadButtons.tsx)，同时事项详情「执行 → 派活对象」行内对 T3 Code 派工提供桌面专用入口「打开 T3 会话」（`id:work-open-t3-session`）。两者共用 [路由逻辑](../../apps/desktop/ui/state/t3-thread.ts) 按实际派工读取执行器、`sessionRef` 与线程 ID，生成 `t3code://threads/<environmentId>/<threadId>` 并通过 Linux [原生启动器](../../apps/desktop/src/t3_link.rs)（GIO）交接给已注册协议处理器，避免弹出应用选择器。区别在于：「打开 T3 会话」始终只定位当前实际派工绑定的环境与线程（忽略下拉框尚未提交的改派草稿），运行中和已拿到会话的已结束事项均可用，排队尚未拿到会话时禁用；仅走桌面协议启动，缺失本机桌面确认（包括未确认本机连接的远端 T3 绑定）、链接与线程不匹配或桌面启动失败时仅用顶部错误浮层提示，不自动拉起浏览器也不显示浏览器回退按钮。连接快照的 `t3.desktopLocal` 只标记内置回环连接。共用跳转回归见 [T3 跳转测试](../../apps/desktop/tests/t3-thread-link.test.tsx)，系统协议和窗口定位须用隔离 T3 桌面补验。

- **派工额度**按事项所属 Bot 的 `maxConcurrent` 执行，未设置时为 10。持久任务在等待时约每 300 毫秒重试本地准入，待处理的聊天批次及同一事项旧派工的取消仍可暂缓启动。等待回复或验收的事项只要派工记录仍为 `running` 就继续占用额度。执行器接单后的执行与排队由执行器处理。
- **验证关键词 `DEEPBOT_VERIFY_WORK`** 让本地模型调用 `work_start`，真实 sidecar 记录合成事项和后台分配。场景覆盖动态列表和详情，外部执行和产物使用对应的回归用例核对。
- **补发给 T3 Code**：`work_send` 先把补充存进待投递队列，工具回执和聊天回执都说明仍在 DeepBot 排队（不宣称已送达）。后台调用 `t3_thread_send(mode: "auto")`，用线程 ID 和本地补发 ID 生成稳定的请求 ID。事项进度根据 T3 回执更新；`self` 补发成功后 `processEffect` 会将事项进度更新为「补充已送达后台分身」。T3 若排队，后续按消息 ID 确认补充进入哪一轮。排队用的 run 被取消时，仍按事项关联的实际执行判断完成或失败。排查时对照连接器记录里的 `inputs`、T3 的 `activeRunId` 和 `recentRuns`。回归入口见 [runtime.test.ts](../../packages/agent/tests/runtime.test.ts) 和 [connectors.test.ts](../../packages/agent/test/connectors.test.ts)。
- **T3 子智能体运行态与唤醒轮接管**：`T3CodeConnector` 轮询与 `isSettled` 综合检查 `thread.blockedOnThreadWait`、`pendingBackgroundTasks`、无待答复请求时的 `status: "waiting"`，以及 `t3_thread_wait(timeoutMs: 1, untilDelegatedWorkSettled: true)`（旧服务端无此工具时自动退化）；子智能体执行与唤醒间隙不提前回报 `ready`，保持事项 `phase: "running"`，并通过记录中的 `adoptedRuns` / `settledRuns` 接管 T3 自动唤醒的续跑轮（不误收无关人工消息，续跑轮内的真实提问与审批仍正常转入 `waiting`）。`BoardStore.progress` 与 `acceptReport` 在收到 `progress` 且无关联未决提问/审批时会将瞬态 `waiting` 恢复为 `running`。回归入口见 [connectors.test.ts](../../packages/agent/test/connectors.test.ts) 与 [t3-subagent-runtime.test.ts](../../packages/agent/test/t3-subagent-runtime.test.ts)。
- **事项操作聊天回执**：用户消息或提问答复触发 `work_send`（重开已结束事项或向运行中事项追加）、`work_reassign` 或用户确认后的 `work_cancel` 时，工具会在同一账本事务内幂等写入一条带 `workId` 与 `workTitle` 的聊天回执（渲染「事项 · 标题」），即使模型同轮输出文本并随后调用 `pass` 或返回空文本也能稳定送达且最多一条。若用户要求停止的事项此前已结束，回执显示它已有的状态。可选 `reply` 经 `formatWorkReceipt` 校准，禁止在执行器/停止确认前宣称「已送达」「已收到」或「已停止」。后台 `report:` 触发不填 `reply` 保持静默；`work_start`（`work-ack:`）仍为普通气泡，`work_review`（`delivery:`）保持原有交付标题行为。排查重放或重复气泡时核对 `assignment:reopen:<taskId>`、`tool-send:<taskId>` 及 `l.requests` 里的 `work-send-ack:<taskId>` / `work-reassign-ack:<taskId>` / `work-cancel-ack:<taskId>`。
- **`work.cancel` 默认只预演**，要加 `--apply`。停止 self 后，事项进度先显示「正在停止后台执行…」，实际会话退出后显示「后台执行已停止」。超时或错误会在进度中显示，停止请求保留并重试。重复取消复用原请求。排查时分别核对 `assignment.taskId`（跟踪任务）、`sessionRef.conversationId`（实际执行）、该会话的 `pi.live`、取消 effect 与其确认回执。跟踪任务终止并不能证明执行已停止。
- **self 停止与恢复**：已取消派工不能创建会话或补发输入。重启时，旧账本里已取消但仍有任务或提交的 self 会话会先撤回 queued 输入并标记实际任务，再恢复调度。正在执行的 bash 随实际工具任务收到中止信号，由 Pi 的 Node 执行环境清理该命令的进程组。进程组之外独立运行的服务不由该回执确认。
- **改派**：只有 `state === "open"` 的事项会显示改派下拉框。新执行者会接手原事项的身份和产物；旧执行者如果不支持取消，要等它结束才会启动新的。
- **派活对象不可用时，下拉框里的选项是禁用的**，比如测试实例里的 T3 Code。
- **「已结束」默认收起**，每次切换 Bot 或重新打开信息栏都会收起。
- **聊天中的事项标题**：事项详情在动态页。Bot 调用 `work_review` 完成交付或调用 `say` 带 `workId` 汇报时，消息保存事项标题并在正文上方显示。历史交付与关联汇报可通过原有 `workId` 查回标题。排查时核对 `snapshot.messages[].workTitle`、`state/bots.ts` 的 `messageWorkTitle()` 和 `MessageBubble.tsx`。普通聊天和开工回执使用普通气泡。
- **视觉上**：卡片、状态和脉冲点的规则见[事项列表](../../design/components/list.md)，停止和返回按钮见[按钮](../../design/components/button.md)。事项详情的弹窗宽度为 `min(760, 窗口宽 - 32)`。
- **详情开合**：NSH 的 `Dialog` 淡入会一起改变遮罩和卡片的不透明度，聊天气泡会从已出现的卡片透出。事项详情使用 `animation="none"`。检查首帧用原生录屏，场景截图用于核对稳定后的界面。
- **进度刷新与悬停**：事项快照更新时，详情弹窗、摘要/进度卡和动态列表内的同一事项行应保持原生节点。用 [后台刷新与交互状态](../../design/layout.md#后台刷新与交互状态) 的原生对照检查颜色与挂载记录，同时确认展开状态和改派菜单保留。
