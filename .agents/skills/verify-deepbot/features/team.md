# Bot 团队与协作

支持独立命名的 Bot 团队：用户可创建、重命名、增删成员及解散团队（同一 Bot 可加入多个团队）；侧栏顶部「+」左侧图标可切换团队分组视图（展示各团队成员与「未分组 Bot」，再点切回常规列表）；同团队内的 Bot 可通过 `bot_message` 平等双向互发消息协作，并与现有主管机制并存。

## Sub-features

- `team-manage` 右键任意非共享 Bot 选「组建/管理团队」打开管理弹窗，支持新建、重命名、增删成员及解散团队。
- `team-sidebar-mode` 点击侧栏顶部「+」左侧的团队模式图标按钮，按团队分组展示成员与「未分组 Bot」，再点切回常规列表。
- `team-collab-messaging` 同团队 Bot 之间双向调用 `bot_message` 协作，对方单聊展示来源标签（`<发送Bot> · <团队名>`）并触发回复。

## How to get to it (user POV)

- 右键侧栏任意非共享 Bot，选择「组建/管理团队」，打开团队管理弹窗（`id:team-dialog`）。
- 点击侧栏顶部「+」（`id:sidebar-create`）左侧的团队模式按钮（`id:sidebar-team-mode`），进入团队分组视图（`id:sidebar-team-zone`）；在团队视图中可点击顶部「新建团队」（`id:sidebar-team-create`）或团队标题右侧管理按钮（`id:team-group-manage-<teamId>`）打开管理弹窗。
- 同团队成员在对话中调用 `bot_message` 向队友发消息，对方会话直接展示带团队来源标记的消息气泡。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。
- 场景会自行新建 `甲<token>` 与 `乙<token>` 并组建 `研发组<token>`，默认置顶 Bot「小菜」保留在「未分组 Bot」中。

- **组建团队、切换团队模式与双向协作。** 运行 `pnpm --silent verify ui run team-collaboration --run <run>`。场景依次执行：
  1. 创建 `甲<token>` 与 `乙<token>`。
  2. 右键 `甲<token>` 选「组建/管理团队」，确认已预选 `甲<token>`，输入团队名 `研发组<token>` 并勾选 `乙<token>`（`team-create-dialog.png`），点击保存。
  3. 点击 `id:sidebar-team-mode` 进入团队模式，确认 `研发组<token>` 与「未分组 Bot」中的「小菜」可见（`sidebar-team-mode.png`）。
  4. 在 `甲<token>` 中用 `VERIFY_TOOL bot_message` 向 `$BOT_ID(乙<token>)` 发消息，切到 `乙<token>` 确认收到来源标签 `甲<token> · 研发组<token>`、正文与 `VERIFY_REPLY` 回复（`team-collab-b-received.png`）。
  5. 在 `乙<token>` 中反向调用 `bot_message` 发给 `$BOT_ID(甲<token>)`，切回 `甲<token>` 确认收到来源标签 `乙<token> · 研发组<token>`、正文与 `VERIFY_REPLY` 回复（`team-collab-a-received.png`）。
  6. 再次点击 `id:sidebar-team-mode` 切回常规列表（`sidebar-back-to-list.png`）。
- **持久化。** 运行 `pnpm --silent verify api snapshot --run <run> --pick teams`，确认 `研发组<token>` 及其两位成员已持久化。

## Gotchas

- 团队模式中同一 Bot 可能归属多个团队，每条团队内 Bot 行的 `testID` 为 `team-bot-<teamId>-<botId>`，未分组为 `team-ungrouped-bot-<botId>`；按名字点击单团成员时限定在 `id:sidebar-team-zone >> text:<名字>`。
- 假模型通过 `$BOT_ID(<Bot名>)` 从系统动态状态 `可协作 Bot` 中解析目标 Bot ID；非同团队且非主管的目标不会出现在该列表中，且后端会在事务内实时拒绝越权调用。
- 解散团队会弹出原生确认框「解散团队」，测试脚本需提前注册 `answerDialog: ["解散团队", "解散"]`。
