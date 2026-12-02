# 资料库

Bot 信息面板的「资料库」页签里有两部分：Bot 记住的事（记忆），以及事项登记的资料。用户可以手动添加一条记忆，点开它预览、编辑或删除；也可以点开资料，在文件预览里查看。

## Sub-features

- `library-memory-add` 在「资料库」输入一条记忆并添加，列表出现它。
- `library-memory-preview` 点开记忆，弹出预览窗口。
- `library-memory-delete` 在预览里点「删除」，记忆从列表和快照里消失。
- `library-memory-edit` 在预览里点「编辑」修改后「保存」（未写成场景）。
- `library-artifact` 事项登记的资料出现在资料库里，点开后预览（未写成场景）。

## How to get to it (user POV)

- 聊天顶部的 Bot 名片（`id:bot-pill`）→ 信息面板「资料库」页签（`id:bot-info-tab-library`）。
- 记忆输入框 `id:memory-input`（占位文字「希望 Bot 长期记住的事实」）和「记住」按钮 `id:memory-add`。
- 每条记忆的无障碍标签是 `预览记忆 <文字>`，点开后出现 `id:library-preview`。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。
- 当前选中的是「小菜」。

- **添加、预览、删除记忆。** 运行 `pnpm --silent verify ui run library-memory --run <run>`。添加 `记住<token>` 后列表出现它（`memory-added.png`）。点 `label:预览记忆 记住<token>` 打开预览（`memory-preview.png`），点「删除」后预览关闭、列表里没有它（`memory-deleted.png`）。
- **持久化。** 添加后运行 `pnpm --silent verify api snapshot --run <run> --pick memories`，应能看到 `text` 为 `记住<token>`、`botId` 为 `xiaocai` 的记忆；删除后再跑一次，它已不在。只想证明添加时，用 `ui steps` 只做前半段。
- **协议直接写入（准备数据用）。** 运行 `echo '{"memory":{"id":"m-<token>","botId":"xiaocai","text":"…","sourceMessageIds":[],"revision":1}}' | pnpm --silent verify api call memory.upsert --run <run>`，返回 `ack`。这只用来给别的旅程准备记忆，不能代替用户添加记忆这条路径。
- **资料。** 尚未写成场景。做法是在事项目标里写 `VERIFY_TOOL record_artifact {"url":"https://example.com/<token>"}`（见 [事项](./work.md)），让分身登记一条资料，然后在「资料库」等 `id:artifact-<id>` 出现，点开后应出现 `id:library-preview`。打开链接或文件预览可能会访问网络，所以先用 `path`，指向分身 workspace 里存在的文件。

## Gotchas

- 记忆的 id 由界面生成（`memory-<requestId>`），不能写死。用无障碍标签 `label:预览记忆 <文字>` 定位。
- 预览里的「删除」按钮是 `id:memory-delete-<id>`，没有固定 id 时用 `text:删除`。前提是此时屏幕上没有别的「删除」文字，所以要在预览窗口打开后再按。
- 「资料库」和「配置」页签只对本机的、非共享的 Bot 显示。
