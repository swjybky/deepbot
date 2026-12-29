# 资料库

Bot 信息面板的「资料库」页签顶部提供本地实时搜索与分类筛选（全部 / 记忆 / 产物），下方分为「长期记忆」富卡片区与「工作产物」富信息列表。用户可点「记一条」打开多行录入弹层新增记忆，或在记忆卡片上预览、快捷编辑、快捷删除；也可按类型图标与来源事项识别并预览工作产物。

## Sub-features

- `library-search-filter` 在「资料库」输入关键词实时过滤记忆与产物，并按「全部 / 记忆 / 产物」切换视图。
- `library-memory-add` 点「记一条」打开多行录入弹层新增一条记忆，列表出现富卡片。
- `library-memory-preview` 点开记忆，弹出预览窗口。
- `library-memory-delete` 在预览里点「删除」或点记忆卡快捷删除，记忆从列表和快照里消失。
- `library-memory-edit` 在卡片点快捷编辑或在预览里点「编辑」，于多行弹层修改后「保存」。
- `library-artifact` 事项登记的资料以类型图标、来源事项标签与时间展示在资料库里，点开后预览。

## How to get to it (user POV)

- 聊天顶部的 Bot 名片（`id:bot-pill`）→ 信息面板「资料库」页签（`id:bot-info-tab-library`）。
- 顶部搜索框 `id:library-search-input`、清空按钮 `id:library-search-clear`，以及分类筛选 `id:library-filter-all` / `id:library-filter-memory` / `id:library-filter-artifact`。
- 「长期记忆」右上角「记一条」按钮 `id:memory-create`，点开后出现多行录入弹层（`id:library-preview`），内含多行输入框 `id:memory-input` 和保存按钮 `id:memory-add`。
- 每条记忆卡片的主区域无障碍标签为 `预览记忆 <文字>`（`id:library-memory-<id>`），点开后出现 `id:library-preview`；卡片右下提供快捷编辑 `id:library-memory-edit-<id>` 与快捷删除 `id:library-memory-delete-<id>`。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。
- 当前选中的是「小菜」。

- **添加、搜索筛选、预览、删除记忆。** 运行 `pnpm --silent verify ui run library-memory --run <run>`。点 `id:memory-create` 打开多行录入弹层（`memory-create-modal.png`），保存 `记住<token>` 后列表出现富卡片（`memory-added.png`），随后完成关键词搜索与分类筛选；点 `label:预览记忆 记住<token>` 打开预览（`memory-preview.png`），点「删除」后预览关闭、列表里没有它（`memory-deleted.png`）。
- **持久化。** 添加后运行 `pnpm --silent verify api snapshot --run <run> --pick memories`，应能看到 `text` 为 `记住<token>`、`botId` 为 `xiaocai` 的记忆；删除后再跑一次，它已不在。只想证明添加时，用 `ui steps` 只做前半段。
- **协议直接写入（准备数据用）。** 运行 `echo '{"memory":{"id":"m-<token>","botId":"xiaocai","text":"…","sourceMessageIds":[],"revision":1}}' | pnpm --silent verify api call memory.upsert --run <run>`，返回 `ack`。这只用来给别的旅程准备记忆，不能代替用户添加记忆这条路径。
- **资料。** 在事项目标里写 `VERIFY_TOOL record_artifact {"path":"…"}` 或 `{"url":"https://example.com/<token>"}`（见 [事项](./work.md)），让分身登记资料，然后在「资料库」等 `id:artifact-<id>` 出现，点开后应出现 `id:library-preview`。打开链接或文件预览可能会访问网络，所以先用 `path`，指向分身 workspace 里存在的文件。

## Gotchas

- 记忆的 id 由界面生成（`memory-<requestId>`），不能写死。用无障碍标签 `label:预览记忆 <文字>` 定位。
- 预览里的「删除」按钮是 `id:memory-delete-<id>`，没有固定 id 时用 `id:library-preview >> text:删除`。
- 「资料库」和「配置」页签只对本机的、非共享的 Bot 显示。
