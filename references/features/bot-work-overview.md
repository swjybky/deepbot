# Bot 运行概览

## 1. 功能说明

左侧栏顶部并排两个圆形计数，左圆为正在执行、右圆为已完成未看，数字在圆内，两圆样式一致。展开后分「正在执行」「已完成」两区，同一个 Bot 可以在两区同时出现。远端和跨账号共享 Bot 同时显示所属电脑。已完成行显示完成总数，另用普通计数色的「N 未看」徽标显示未看数。

## 2. 用户路径

点侧栏左上任一圆形计数（`id:work-overview-running-total`、`id:work-overview-unseen-total`，同属 `id:sidebar-work-overview`）展开同一概览。悬停提示和无障碍标签报两个件数，以及 `Ctrl+Shift+O`（macOS 为 `⇧⌘O`）。再点任一圆、按快捷键或 Esc、点外部或打开弹窗会收起概览。右侧「＋」仍然打开新建 Bot。每区超过五行时在区内滚动。

点任一行（头像、名字或留白）关闭概览并进入对应对话。共享 Bot 同时在右栏打开该区的事项列表，点标题进详情。某条结果气泡在当前对话内露出至少半高或 48pt（取较小者），且窗口可见、没有模态遮挡时记为已看。翻到历史结果同样有效。共享 Bot 在右栏读到完成详情也会记为已看。

## 3. 前后端对应

- **覆盖** 侧栏锚定弹层、聊天可见区域、本机 Storage，以及快照和多机目录中的可选完成摘要字段；无新命令。

| 层 | 位置 |
| --- | --- |
| 入口与弹层 | [WorkOverview.tsx](../../apps/desktop/ui/features/sidebar/WorkOverview.tsx)：`work-overview-running-total`、`work-overview-unseen-total`、`work-overview-running`、`work-overview-done`、`work-overview-running-bot-<id>`、`work-overview-done-bot-<id>`、`work-overview-done-unseen-<id>` |
| 统计 | [work-overview.ts](../../apps/desktop/ui/state/work-overview.ts)：本机事项按 `ownerBotId` 归属，进行中为 `state=open && phase=running`，已完成为 `state=ended && outcome=done` |
| 已看 | [work-seen.ts](../../apps/desktop/ui/state/work-seen.ts) 保存本机 NSH Storage；[visible-results.ts](../../apps/desktop/ui/features/chat/visible-results.ts) 随聊天滚动及布局批量测量 `chat-scroll` 内的未看结果气泡，仅匹配 `kind=result` 且带 `workId` 的消息 |
| 远端目录 | [manager.ts](../../packages/agent/src/multihost/manager.ts) 与 [peer-directory.ts](../../packages/agent/src/multihost/peer-directory.ts)：`runningWorkCount`、`doneWorkCount`、`recentDoneWorkIds`（最多 50 条 `{id, at}`）；最近结果与目录使用所属端的相同事项 ID |
| 跨账号共享 | [BotInfoPanel.tsx](../../apps/desktop/ui/features/bot-info/BotInfoPanel.tsx) 从对应列表进入详情，共享目录按 grant 推送摘要，完成 ID 与对话的交付消息一致 |

## 4. 用 verify CLI 怎么驱动

[bot-work-overview.json](../../tools/control/scenarios/bot-work-overview.json) 用本地模型替身触发真实派工和验收，通过侧栏检查双空态、进行中、同一 Bot 两区出现、未看徽标，点结果行后检查导航及未看清零。命令 `pnpm --silent verify ui run bot-work-overview --target native --run "$R"`。悬停和按住期间截图需要补充原生指针操作。

[work-overview.test.tsx](../../apps/desktop/tests/work-overview.test.tsx) 覆盖事项状态、历史基线、未显示的结果、模态及窗口可见性、查看端独立、旧对端与断线恢复。[peer-work-overview.test.ts](../../packages/agent/tests/peer-work-overview.test.ts) 覆盖目录投影、字段上限及接收。

共享 Bot 的计数、列表跳转及详情已看由 [bot-share-guest](../../tools/control/scenarios/bot-share-guest.json) 在两个隔离账号中验证。

## 5. 注意事项

- 排队、等待、验收不是正在执行；失败和取消不是已完成。已完成总数不随看过结果而下降。两区按 Bot 创建时间和 ID 排列，不按件数或聊天活动重排。账号投影内可见但仅在侧栏折叠的 Bot 仍参与；用户隐藏某台设备则不显示该设备的 Bot。
- 第一次拿到某 Bot 的真实完成列表时把已有项目设为历史基线；之后只在当前窗看到结果时记已看。删除的 Bot、已不在权威完成列表里的事项从本机存储清理。已看不写后端，不影响其它查看端，也不同于侧栏消息未读。
- 远端只有最近 50 件参与未看，完成总数不截断。旧端缺字段时仍统计正在执行，但不显示完成区的该 Bot。断线重连用新目录快照，本机已看记录不会因暂时离线被清空。目录字段无持久化迁移。
- 本机服务或本次连接的快照不可用时，入口两数显示「–」，弹层只显示「暂无法读取运行状态」。设备失联或未取得远端快照时仍显示其它实时结果，并补充「部分 Bot 状态暂不可用」。样式见[侧栏顶部操作](../../design/sidebar.md#顶部操作与运行概览)。
