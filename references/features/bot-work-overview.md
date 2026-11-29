# Bot 运行概览

## 1. 功能说明

左侧栏的运行概览即时显示正在执行事项的 Bot。标题旁显示人数，每行显示 Bot 头像、名称和正在执行的事项数。多机情况下，远端 Bot 的名称下显示已知的所属设备。

## 2. 用户路径

点击左侧栏「＋」正左边的脉搏图标（`id:sidebar-work-overview`）展开。再次点击、点击外部或按 Esc 收起。可用 `Ctrl+Shift+O`（macOS 为 `⇧⌘O`）开合，悬停提示会显示组合键。弹层中有五行以上时可滚动。点击外部的「＋」仍会打开新建 Bot。

## 3. 前后端对应

- **覆盖** 侧栏锚定弹层，复用现有的快照和事项事件。

| 层 | 位置 |
| --- | --- |
| 弹层 | [WorkOverview.tsx](../../apps/desktop/ui/features/sidebar/WorkOverview.tsx)，`work-overview-bot-<botId>`、`work-overview-bot-count` |
| 统计口径 | [work-overview.ts](../../apps/desktop/ui/state/work-overview.ts)，以 `work.ownerBotId` 归属，每件 `state=open` 且 `phase=running` 的事项计一次 |
| 数据状态 | [runtime.ts](../../apps/desktop/ui/state/runtime.ts) 的当前连接快照，以及多机快照中的 Bot 归属、设备在线状态和 `hosts[].snapshotPending` |

## 4. 用 verify CLI 怎么驱动

[bot-work-overview.json](../../tools/control/scenarios/bot-work-overview.json) 使用本地模型替身触发真实派工，从侧栏入口检查验收和聊天时的空态、执行中 1 件，并核对「＋」和事项状态。命令 `pnpm --silent verify ui run bot-work-overview --target native --run "$R"`。

[work-overview.test.tsx](../../apps/desktop/tests/work-overview.test.tsx) 用合成协议事件核对多 Bot、同 Bot 多件、快速变动、分阶段计数、隐藏 Bot、离线以及重新连上到第一份快照之间的提示。

## 5. 注意事项

- 排队、等待回复或审批、验收和已结束事项均排除。正在聊天也不会增加件数。账号投影里可见、只在侧栏折叠隐藏的 Bot 仍参加统计。
- 主机失联或未取得本次连接的远端快照时，保留其他已知的实时行并显示「部分 Bot 状态暂不可用」。本机服务失联时显示「暂无法读取运行状态」，收到本次连接的快照后自动恢复。旧版快照允许缺省 `snapshotPending`，仍根据在线状态和已有 Bot 归属判断。字段只随快照发送，无数据迁移。
- 只使用已有 Bot 和事项投影，数据随已有事件更新。按 Bot 创建顺序和稳定 ID 排列，不按件数或聊天活动重排。设计见 [侧栏顶部操作](../../design/sidebar.md#顶部操作与运行概览)。
