# 事项

用户把一件事交给 Bot 时，Bot 会开一件后台事项：聊天里出现 Bot 的回执，后台分身执行，事项出现在信息面板「动态」的「事项」列表里。分身做完后事项进入待验收，Bot 验收后事项结束，移到「已结束」。用户可以打开事项详情，也可以停止运行中的事项；侧栏左上角的计数打开事项总览。

## Sub-features

- `work-start` Bot 在聊天里开事项并回执。
- `work-supplement` 在原聊天里要求排队补充或立即发送，Bot 将所选模式交给执行器。
- `work-listed` 事项出现在信息面板「动态 → 事项」。
- `work-progress` 后台分身执行完毕，写入进度，事项进入待验收（`review`）。
- `work-review-done` Bot 用 `work_review` 验收通过，聊天里出现交付回复，事项进「已结束」，阶段变为 `done`。
- `work-detail` 点事项打开详情弹窗。
- `work-cancel` 在详情里按「停止事项」，事项阶段变为 `cancelled`，移到「已结束」。
- `work-overview` 侧栏左上角的计数打开事项总览。
- `work-artifact` 分身用 `record_artifact` 登记资料（未写成场景）。

## How to get to it (user POV)

- 在聊天里交代一件事，由 Bot 决定开事项。
- 在原聊天里引用进行中的 Herdr Antigravity 事项，说「把这条排在当前任务后面」或「把这条立即发给 Antigravity」。普通补充默认排队。
- 信息面板「动态」页签的「事项」列表；「已结束」默认折叠（`id:works-ended-toggle`）。
- 点事项卡片打开详情（`id:work-detail-dialog`），里面有「停止事项」（`label:停止事项`）。
- 侧栏左上角的两个计数（`id:sidebar-work-overview`）：第一个是进行中的事项，第二个是已完成但还没看过的事项。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。
- 当前选中的是「小菜」。

- **开事项并在面板里看到。** 运行 `pnpm --silent verify ui run work-start --run <run>`。聊天里出现回执 `已开事项 <token>`（`chat-receipt.png`），「动态」里出现精确文字 `验证事项<token>`（`work-listed.png`）。
- **提交两种补充。** 运行 `pnpm --silent verify ui run work-supplement --run <run>`，核对同一事项的两次聊天回执（`queue-receipt.png`、`immediate-receipt.png`）。隔离场景用 self 验证聊天和工具入口。终端行为需在正在工作的 Antigravity 中核对待发消息与按键结果。
- **待验收到结束，打开详情。** 运行 `pnpm --silent verify ui run work-review --run <run>`。场景的顺序是：
  1. 开事项 `验收事项<token>`。
  2. 等分身的汇报经前台转述出现（`目标：整理清单<token>`，`self-reported.png`）。
  3. 发 `VERIFY_TOOL work_review {"workId":"$WORK_ID(验收事项<token>)",…}`，聊天里出现 `已交付 <token>`（`reviewed.png`）。
  4. 在「已结束」里找到该事项（`ended-list.png`），点开详情（`detail.png`）。
- **停止运行中的事项。** 运行 `pnpm --silent verify ui run work-cancel --run <run>`。分身的目标里写了 `VERIFY_TOOL bash {"command":"sleep 120"}`，所以事项会一直运行。打开详情按「停止事项」后该按钮消失（`cancelled.png`），事项出现在「已结束」里（`in-ended.png`）。
- **事项总览。** 运行 `pnpm --silent verify ui run work-overview --run <run>`。出现 `id:work-overview`（`overview.png`）。
- **持久化。** 运行 `pnpm --silent verify api snapshot --run <run> --pick works`，核对这几项：
  - `验证事项<token>` 的 `phase` 是 `review`，`progress` 非空，`cwd` 在实例的 `data/bots/xiaocai/workspace` 下。
  - `验收事项<token>` 的 `phase` 和 `outcome` 都是 `done`。
  - `长事项<token>` 的 `phase` 和 `outcome` 都是 `cancelled`，`state` 是 `ended`。
  - 运行 `pgrep -af "sleep 120"` 应当没有输出，说明停止事项也结束了分身启动的命令。
- **模型调用链。** 运行 `pnpm --silent verify model requests --run <run> --tail 8`。依次能看到：
  1. 前台调用 `work_start`，随后回复 `VERIFY_DONE work_start`。
  2. 分身的请求，`lastUser` 以 `Bot：小菜\n\n目标：` 开头。
  3. 前台收到汇报后的转述。
  4. 前台调用 `work_review`，参数里的 `workId` 已经换成真实 id。

## Gotchas

- Antigravity 的立即发送快捷键会提升整批待发消息。已有其他消息排队时，DeepBot 保留队列顺序。旧会话的默认发送设置无法确认时，排队补充可在 DeepBot 等到本轮结束。
- `work_send` 未传 `delivery` 时使用 `queue`。重启后，已登记的补充继续沿用原模式，升级前保存的补充按排队处理。若终端已经收到正文、立即发送结果无法确认，原聊天会显示原因，系统会停止重发这条补充。
- 事项 ID 是运行时生成的（形如 `work:tool:73`），不能写死在场景里。界面里用精确文字 `text:验证事项<token>` 定位，必要时限定区域，例如 `id:works-ended >> text:…`。要在参数里引用事项，写 `$WORK_ID(<标题>)`：假模型会在提示词的事项看板里按标题查出真实 id；查不到时回复 `VERIFY_NO_WORK <工具名>`，不会调用工具。
- 分身收到的最后一条用户消息就是派单正文，里面原样包含目标，所以把 `VERIFY_TOOL <工具> {…}` 写进 `goal` 就能让分身调用工具（`bash`、`record_artifact`、`report_progress` 等）。分身没有「交付」工具：它不调用工具、直接回复一句话时就算完成，事项进入 `review`。要让事项到 `done`，只能由前台调用 `work_review`，而且 `checks` 的条数不能少于验收标准的条数，`reply` 不能为空。
- 用户的 `VERIFY_TOOL …` 气泡里包含了所有参数文字。等回执和交付回复要用 `text:` 精确匹配，不要用 `waitText`。
- 停在 `review` 的事项会占用模型，之后修改该模型配置会被拒绝（见 [聊天](./chat.md) 的 `chat-image`）。
- 侧栏的第二个计数是「已完成未看」，不是全部已完成的事项。
