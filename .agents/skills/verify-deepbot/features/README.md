# DeepBot 验证地图

这里是验证 DeepBot 用户可见行为的维护源。先读本索引，再按对应功能文件操作。命令都在仓库根目录执行，格式见 [../SKILL.md](../SKILL.md)。

## 基线前提

- 用 `pnpm --silent verify env start` 建一个新实例，记下返回的 `run`，下文写作 `<run>`。
- 运行 `pnpm --silent verify env doctor --run <run>`，要求全部 `ok`。
- 全新实例的状态：只有一个置顶 Bot「小菜」（id `xiaocai`，线程 `dm:xiaocai`），没有消息和事项；默认模型是假模型 `verify-model`（提供方 OpenAI，接口 `openai-completions`）；账号名显示 `deepbot`；「电脑」里是本机主机名。
- 只驱动本次 `env start` 建的实例。

## 驱动约定

- 每个功能文件的步骤都从基线状态开始，除非它的 Preconditions 另有说明。同一实例里先跑过别的场景没关系：场景用 `{{token}}` 区分本次输入。
- 优先用 `id:<testID>`。要匹配文字时，`text:` 是整段精确匹配，`waitText` 是子串匹配，所以子串要带 token。
- 命令照抄，引号里的名字和参数不改。
- 场景里可用的占位符：`{{token}}`（每次驱动一个新值）、`{{data}}`（实例数据目录）、`{{modelUrl}}`（假模型地址）、`{{repo}}`（仓库根目录，用来引用样例文件）。
- 一次跑完所有场景用 `pnpm --silent verify ui suite --run <run>`，结果写在证据目录的 `suite-<时间>.json`。只跑部分用 `--feature a,b`，`--jobs n` 分到 n 个实例并行。日常只跑改动相关的场景用 `pnpm --silent verify quick`，选法见 [../SKILL.md](../SKILL.md)「日常快速验证」。
- 新增功能时，除了加场景和功能文件，还要把它的源码路径登记进 `tools/verify/plan.mjs` 的 `COVERAGE`，`quick` 才会在改到它时选中这些场景。
- 场景按 `order` 排序。并行时每个实例从基线状态开始，所以下面的顺序只约束同一实例里的场景。顺序依赖：`chat-attachments`（10/11）要在 `chat-image`（12）与 `chat-image-gallery`（13）之前，因为后两者会把默认模型改成「文本和图片」；`chat-image` 和 `chat-image-gallery` 要在事项场景（60）之前，因为待验收的事项会锁住模型配置。单独跑某个场景时也要遵守这个顺序。
- 界面操作走 `pnpm --silent verify ui run <场景> --run <run>` 或 `ui steps`；协议读写走 `api snapshot`、`api call`。
- 修改类旅程完成后不用恢复数据，实例用完就 `env stop`。证据不会被删。

## 证明与跳过的写法

- 同时记录用户操作和结果状态，不只记最终画面：场景里的截图要成对出现（操作前、操作后）。
- 界面证明包括证据目录里的截图和 `texts.json`。
- 修改类证明要再从另一个用户可见的视图读一次存下的值（重新打开面板，或 `api snapshot --pick …` 读持久化结果）。
- 每份证据都写明功能 ID、使用的入口、run、token 和 `result.json` 里的 `source`。
- 走不到的入口写明尝试的命令和缺的前提。
- 跳过的入口不能报成已经通过另一个入口验证。

## 功能文件格式

每个功能文件以 H1 标题开头，再用一段话描述用户可见的行为，然后按顺序写四个 H2：

1. `Sub-features`：短 ID 列表，每个一行说明一种行为。
2. `How to get to it (user POV)`：用户能进入该功能的全部入口。
3. `Driving it with verify CLI`：先写 `Preconditions:`，再用带标签的条目把每个用户操作和确切命令、可观察的结果配对。
4. `Gotchas`：会浪费一次验证或让验证结论失效的坑。

地图里不写实现细节，只写用户路径、稳定的控件 ID、需要的状态、命令和可观察的证明。

## 功能

- [聊天](./chat.md)：给 Bot 发消息、看到回复，草稿清空，模型确实收到了原话。
- [创建 Bot](./create-bot.md)：从侧栏「+」新建 Bot，以及未覆盖的导入入口。
- [Bot 配置](./bot-configuration.md)：在信息面板「配置」里改名字、人设、并发上限等，重开后仍保留。
- [事项](./work.md)：Bot 开后台事项，回执进聊天，事项出现在信息面板「动态」。
- [模型设置](./model-settings.md)：「我的设置 → 模型」查看、添加、编辑、删除模型配置和输入能力。
- [我的设置](./settings.md)：通用、智能体、执行器、工具、连接、权限各分区；MCP 保存和账号登录无法在隔离实例里覆盖。
- [技能管理与加载](./skills.md)：「我的设置 → 技能」导入/管理/删除共享技能，在 Bot 配置独立开关并在对话层按启用状态加载读取。
- [Herdr 右侧工作区](./herdr-dock.md)：切换面板、固定、全宽、本地文件管理、Git 审查、交付物与子智能体。
- [侧栏](./sidebar.md)：右键菜单重命名、隐藏与恢复、置顶、删除 Bot。
- [Bot 团队与协作](./team.md)：组建/管理独立团队、侧栏团队模式分组视图、同团队 Bot 双向互发消息协作。
- [资料库](./library.md)：添加、预览、删除记忆；事项资料的做法。
- [提问卡片](./attention.md)：Bot 用 `ask` 发问，用户点选项作答，答案回到 Bot。
- [桌面宠物与语音识别](./desktop-pet.md)：「我的设置 → 通用」的专注免打扰、桌面宠物开关与降级提示、全屏隐藏与云端语音识别配置。

## 场景与功能对照

| 场景 | 功能文件 |
| --- | --- |
| `chat-send`、`chat-attachments`、`chat-image`、`chat-image-gallery`、`chat-file-link-download`、`chat-header-activity` | chat.md |
| `create-bot`、`create-bot-import` | create-bot.md |
| `bot-configuration`、`bot-rules`、`bot-routines`、`routine-work-relay`、`bot-folders` | bot-configuration.md |
| `work-start`、`work-review`、`work-cancel`、`work-supplement` | work.md |
| `model-settings`、`model-add` | model-settings.md |
| `settings-permissions`、`settings-pages`、`settings-executors`、`settings-notifications` | settings.md |
| `skills-manage`、`skills-chat` | skills.md |
| `herdr-dock`、`herdr-dock-files`、`herdr-code-viewer`、`herdr-workspace-preview`、`herdr-dock-terminal`、`herdr-dock-changes`、`herdr-diff-review`、`herdr-browser`、`herdr-outputs` | herdr-dock.md |
| `sidebar-menu`、`sidebar-mute`、`sidebar-unread-badges`、`sidebar-dual-badges`、`herdr-surface`、`herdr-new-chat-menu` | sidebar.md |
| `team-collaboration` | team.md |
| `library-memory` | library.md |
| `attention-ask` | attention.md |
| `desktop-pet`、`desktop-pet-avatar.sh`（独立 Xwayland） | desktop-pet.md |
