# 侧栏

侧栏左边列出用户的 Bot：置顶区显示大头像，普通列表按活跃度排序，隐藏的 Bot 收在「已隐藏的 Bot」里。右键一个 Bot 弹出系统菜单，可以置顶、标为未读、重命名、设为主管、复制对话 ID、隐藏或删除；删除前有系统确认框。

## Sub-features

- `sidebar-switch` 点某个 Bot 切换到它的聊天。
- `sidebar-rename` 右键「重命名 Bot」打开改名弹窗，保存后侧栏显示新名字。
- `sidebar-hide` 右键「从侧边栏隐藏」后，它从列表消失，出现「已隐藏的 Bot」；展开后可以右键「在侧边栏显示」恢复。
- `sidebar-pin` 右键「置顶」后，它移到置顶区。
- `sidebar-delete` 右键「删除」，在确认框「删除 Bot」里点「删除」后，它从侧栏和快照里消失。
- `sidebar-mute` 右键「消息免打扰」/「取消消息免打扰」，持久化该 Bot 的免打扰状态并显示/隐藏静默图标，开启后抑制该 Bot 的消息回复与事项完成系统通知。
- `sidebar-dual-badges` 头像左上角显示进行中事项数柔方圆角标（0 隐藏、1–9 显示数字、超 9 显示 `9+`，待审批/受阻计入总数并由绿切琥珀橙，静音行右上未读变灰点且左上绿灯柔化），与右上未读角标共存不遮挡头像。
- `herdr-surface` 侧栏顶部左侧椭圆标签在 `Bot` 与 `Herdr` 视图间切换，Herdr 顶部保留更多菜单（搜索/刷新/管理工作区）与「新建」大按钮（`+`，点击弹出「新建对话」菜单）；左侧按工作区树状分组展示旗下对话与历史对话，工作区行默认隐藏右侧图标、鼠标悬停后显示管理与快捷新建对话按钮，中间顶栏去除冗余 Dock 快捷图标。
- `herdr-new-chat-menu` 点击 Herdr 顶部「新建」大按钮弹出「新建对话」菜单：顶部显示当前空间名称，主体列出带品牌图标的终端与各智能体、安装更多智能体入口与 Worktree 开关，下方分区展示「在其他工作区」快捷切换新建列表，底部保留「+ 新建空间…」与「管理空间…」入口。
- `sidebar-unread` 右键「标为未读」/「标为已读」（未写成场景）。
- `sidebar-supervisor` 右键「设为主管」后打开它的配置面板；主管的菜单项变成「管理成员」（未写成场景）。
- `sidebar-drag` 把 Bot 拖进或拖出置顶区（未写成场景）。

## How to get to it (user POV)

- 侧栏的 Bot 行或置顶头像（`id:bot-<botId>`），在侧栏 `id:sidebar-column` 里，分为置顶区 `id:sidebar-pinned-zone` 和列表区 `id:sidebar-list-zone`。
- 右键 Bot 弹出系统菜单。普通 Bot 的菜单项依次是：「置顶」/「取消置顶」、「标为未读」/「标为已读」、「消息免打扰」/「取消消息免打扰」、「重命名 Bot」、「设为主管」或「管理成员」、「分享 Bot…」（只在登录后出现）、「组建/管理团队」、「复制对话 ID」、「从侧边栏隐藏」/「在侧边栏显示」、「删除」。
- 「已隐藏的 Bot」开关（`id:sidebar-hidden-toggle`）只在至少有一个 Bot 被隐藏时出现。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。
- 场景会自己创建要操作的 Bot（`菜单<token>`），不碰「小菜」。

- **重命名、隐藏与恢复、置顶、删除。** 运行 `pnpm --silent verify ui run sidebar-menu --run <run>`。场景依次做这些事：
  1. 创建 `菜单<token>`。
  2. 右键它选「重命名 Bot」，确认 `id:rename-bot-name` 预填了原名，改成 `改名<token>`，按 `id:rename-bot-submit`（`rename-dialog.png`）。
  3. 右键选「从侧边栏隐藏」，确认它消失并出现 `id:sidebar-hidden-toggle`（`hidden.png`）。
  4. 展开隐藏列表，右键选「在侧边栏显示」，确认开关消失、Bot 回到列表。
  5. 右键选「置顶」（`pinned.png`）。
  6. 预先回答确认框 `["删除 Bot", "删除"]`，再右键选「删除」，确认它从侧栏消失（`deleted.png`）。
- **按 Bot 消息免打扰。** 运行 `pnpm --silent verify ui run sidebar-mute --run <run>`。创建临时 Bot 后分别对普通列表 Bot 与置顶「小菜」右键开启「消息免打扰」（`before-mute.png` / `after-mute.png`），验证静默图标出现与取消后消失。
- **头像双角标。** 运行 `pnpm --silent verify ui run sidebar-dual-badges --run <run>`。分别验证列表 42px 与置顶 64px 头像上的仅进行中绿角标（`list-running-only.png`）、进行中+未读并存（`running-and-unread.png`）、静音柔绿+灰点（`muted-dual-badges.png`）、有待审批/卡住事项切琥珀橙（`blocked-attention-orange.png`）。
- **顶部 Bot/Herdr 切换与内嵌 Herdr 视图。** 运行 `pnpm --silent verify ui run herdr-surface --run <run>`。确认旧事项计数图标已移除、团队按钮在右侧，切换到 Herdr 后新建终端会话并验证终端视图与对话视图切换。
- **持久化。** 运行 `pnpm --silent verify api snapshot --run <run> --pick bots`。数组里没有 `改名<token>`，也没有 `菜单<token>`。

## Gotchas

- 新建的 Bot 会被选中，它的名字同时出现在侧栏和聊天顶部的名片上。所有 `text:` 选择器都要限定在侧栏里：`id:sidebar-column >> text:<名字>`。
- 菜单是系统菜单，用 `rightClick` 加 `chooseMenuItem "<菜单项文字>"` 驱动。菜单项文字要逐字一致，包括「分享 Bot…」里的省略号。
- 确认框必须在触发**之前**用 `answerDialog [标题, 按钮]` 注册。其他标题的对话框会被回答为空（相当于直接关闭）。
- 隐藏会同时取消置顶，置顶会同时取消隐藏。
- 拖动只能在置顶区和列表区之间移动（即置顶或取消置顶），不能在区内调整顺序。
- 已经是某个主管成员的 Bot，菜单里的「设为主管」是灰的。
- 「分享 Bot…」需要登录账号和协调服务，隔离实例里不会出现这一项。
