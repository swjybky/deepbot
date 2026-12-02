# 提问与审批卡片

Bot 需要用户做决定时，会在聊天里发一张提问卡片：卡片上有问题和若干选项（按 A/B/C 编号），也可以在「其他」输入框里自己写答复。用户点一个选项后卡片显示答案，答案作为用户消息进入对话，Bot 接着处理。外部执行器（T3 Code）请求批准时用同样的卡片，选项是「批准」和「拒绝」。

## Sub-features

- `ask-card` Bot 用 `ask` 发出带选项的提问卡片。
- `ask-answer-option` 点一个选项作答，卡片显示答案，Bot 收到回答。
- `ask-answer-other` 在「其他」输入框（`label:其他答复`）写答复，按「答复」发送（未写成场景）。
- `approval-card` T3 Code 执行器的审批请求显示「批准/拒绝」（需要真实 T3 服务，无法在隔离实例里覆盖）。

## How to get to it (user POV)

- 提问卡片出现在聊天里，`id:attention-<attentionId>`。
- 每个选项的 id 是 `id:attention-<attentionId>-option-<选项文字>`，无障碍标签就是选项文字本身。「其他」输入框是 `id:attention-<attentionId>-input`，输入后出现 `-submit` 按钮。作答后出现 `id:attention-<attentionId>-answer`。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。
- 当前选中的是「小菜」。

- **提问并点选项作答。** 运行 `pnpm --silent verify ui run attention-ask --run <run>`。场景发 `VERIFY_TOOL ask {"question":"选哪个 <token>","options":["甲<token>","乙<token>","丙<token>"]}`，卡片出现（`ask-card.png`）；点 `label:乙<token>` 后，答案进入对话（`answered.png`）。
- **持久化。** 运行 `pnpm --silent verify api snapshot --run <run> --pick attentions`。问题为 `选哪个 <token>` 的那一项：`id` 以 `ask-tool:` 开头，`state` 为 `resolved`，`value` 为 `乙<token>`，`answeredVia.kind` 为 `card`。
- **Bot 收到回答。** 运行 `pnpm --silent verify model requests --run <run> --tail 2`。最新一条的回复是 `VERIFY_REPLY 用户回答提问 选哪个 <token>：乙<token>`，界面上也能看到这条回复。

## Gotchas

- 选项不要用单个字母（`A`、`B`、`C`）：`text:A` 会同时匹配到选项的编号徽标。选项也要带 token，否则会匹配到之前驱动留下的卡片。
- `attentionId` 是运行时生成的（形如 `ask-tool:169`），不能写死。用选项的无障碍标签定位。
- 作答后，选项文字会作为用户消息再出现一次，所以 `text:乙<token>` 会命中多处。持久化以快照为准。
