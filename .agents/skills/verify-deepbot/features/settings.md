# 我的设置

侧栏左下角的账号打开「我的设置」模态框，左侧导航有八个分区：通用、模型、智能体、执行器、工具、技能、连接、权限。模型分区见 [模型设置](./model-settings.md)，技能分区见 [技能管理与加载](./skills.md)。本文件覆盖其余六个分区：
- 通用：前台最大轮数、打开对话时是否展开 Bot 信息、通知与免打扰（含专注免打扰）、软件更新、桌面宠物与语音识别（后两项详见 [桌面宠物与语音识别](./desktop-pet.md)）。
- 智能体：本机已安装的 CLI 智能体。
- 执行器：一键接入本机的 T3 Code、OpenCode Dev 和 Herdr，用一条配对链接接入任意一台 T3 Code，以及 Bot 自己执行时的配置。
- 工具：MCP 工具的添加与管理。
- 连接：账号登录、设备列表、公共关联文件夹。
- 权限：文件、浏览器、发布前确认、删除文件四个开关，以及执行器权限审批的「允许 Bot 自主代审执行器权限」开关（默认关闭，对本机 Herdr 与 T3 Code 生效）。

## Sub-features

- `settings-general-turns` 在「通用」修改「前台最大轮数」并保存。
- `settings-general-notifications` 在「通用」切换「桌面通知」（关闭即免打扰，联动禁用子开关）与「仅在窗口未聚焦时提醒」。
- `settings-general-update` 在「通用 → 软件更新」检查 GitHub Release、安装并提示重启。
- `settings-permissions-toggle` 在「权限」切换开关，例如「允许删除文件」与「允许 Bot 自主代审执行器权限」（均默认关闭）。
- `settings-agents-list` 「智能体」列出本机检测到的 CLI 智能体。
- `settings-executors-connect` 「执行器」的「一键接入」（`id:connect-all`）和每行的「接入」（`id:connect-t3code`、`id:connect-opencode`）。
- `settings-executors-link` 「执行器」里粘贴 T3 Code 配对链接（`id:t3-link`、`id:t3-link-submit`）。
- `settings-executors-manage` 接入后的「管理」页（`id:manage-<id>` → `id:t3-manage`），改名称和新派工权限，断开和重连。需要真实 T3 Code，见 Gotchas。
- `settings-executors-self` 「执行器」里 Bot 自己执行时的配置（`id:connector-self`）。
- `settings-tools-editor` 「工具」里「添加」打开 MCP 编辑器，可以填写后取消。
- `settings-tools-save` 保存一个 MCP 工具（无法在隔离实例里覆盖，见 Gotchas）。
- `settings-computer-folder` 「连接」里添加一个公共关联文件夹。
- `settings-account-login` 「连接」里登录账号（无法在隔离实例里覆盖）。

## How to get to it (user POV)

- 侧栏左下角的账号行（`id:sidebar-account`）打开 `id:settings`，左侧导航项是 `id:settings-general`、`id:settings-models`、`id:settings-agents`、`id:settings-executors`、`id:settings-tools`、`id:settings-skills`、`id:settings-computer`（导航里显示「连接」，页面标题是「电脑」）、`id:settings-permissions`。
- 右上角的「关闭设置」（`label:关闭设置`）。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。

- **权限与通用。** 运行 `pnpm --silent verify ui run settings-permissions --run <run>`。在「权限」依次按 `label:允许删除文件` 与 `label:允许 Bot 自主代审执行器权限`（`permissions-before.png` / `permissions-after.png`）；在「通用」把 `id:settings-foreground-max-turns` 改成 `7` 并提交（`general-after.png`）。
- **系统通知开关。** 运行 `pnpm --silent verify ui run settings-notifications --run <run>`。在「通用」验证 `id:settings-notifications-enabled` 与 `id:settings-notifications-inactive-only` 默认可用（`general-notifications-after.png`），切换仅在窗口未聚焦时提醒（`general-notifications-inactive-only.png`），关闭桌面通知后验证子开关被禁用（`general-notifications-muted.png`），再恢复默认状态。
- **软件更新。** 运行 `pnpm --silent verify ui run settings-update --run <run>`。实例把自己当成已安装的 1.0.0，`tools/verify/release.mjs` 在本机提供假的 1.1.0 Release。依次截图当前版本（`update-idle.png`）、发现新版本（`update-available.png`）、装好后提示重启（`update-installed.png`）。假安装包只在实例的 HOME 里写一个标记文件。
- **各分区与 MCP 编辑器、公共文件夹。** 运行 `pnpm --silent verify ui run settings-pages --run <run>`。依次截图「智能体」（`agents.png`）、「执行器」（`executors.png`）、「工具」（`tools.png`）。在「工具」里按 `id:mcp-add` 打开 `id:mcp-editor`，填名称后按 `id:mcp-cancel` 关闭（`mcp-editor.png`）。在「连接」里把实例数据目录添加为公共关联文件夹（`computer.png`）。
- **执行器接入。** 运行 `pnpm --silent verify ui run settings-executors --run <run>`。依次截图未接入的列表（`executors.png`）、没有打开 T3 Code 时点「接入」的提示（`connect-not-running.png`）、错误链接的报错且草稿还在（`link-invalid.png`）、上下文窗口改成 1M（`self-context.png`）。
- **持久化。** 运行 `pnpm --silent verify api snapshot --run <run> --pick settings`，核对四项：
  - `permissions.deleteFiles` 为 `true`（默认是 `false`）。
  - `permissions.herdrBotApproval` 为 `true`（默认是 `false`）。
  - `foregroundMaxTurns` 为 `7`。
  - `connectedFolders` 包含实例的数据目录。
- **MCP 保存、账号登录。** 无法覆盖：
  - 保存 MCP 工具（`id:mcp-save`，按钮文字「添加并连接」）之前，后台会先探测服务器，10 秒超时；连不上就报「连接失败，请检查 MCP 地址、凭据及服务状态」，什么都不保存。
  - 账号登录需要协调服务。
  
  报告写「未验证：缺可达的 MCP 服务 / 协调服务」。

## Gotchas

- 「打开对话时展开 Bot 信息」开关只存在界面本地，不进快照，不能拿快照当它的证据。要证明它，只能重新启动界面后观察信息面板是否自动展开。
- 场景不按「立即重启」，它会关掉界面。真实安装包的「安装 → 重启 → 新版本启动」要在独立 HOME 里用打包产物演练，verify CLI 不覆盖。真实 GitHub 下载也不在隔离范围内。
- 「前台最大轮数」是 `AutoField`，用 `submit` 提交；超出范围的值会被恢复。
- 权限开关没有 testID，用标题文字的无障碍标签定位：「读取和保存本地文件」「使用浏览器」「发布或发送前先问我」「允许删除文件」「允许 Bot 自主代审执行器权限」。前三个默认开，后两个默认关。
- 「智能体」显示的是本机真实安装的 CLI（`agy`、`claude`、`codex`），所以截图内容因机器而异；「刷新」和「测试」会调用真实的 CLI 和网络，不在隔离范围内。
- 场景只覆盖没有 T3 Code 时的接入。要证明能接入成功，起一个一次性的 T3 Code 服务：`T3CODE_HOME=<临时目录> t3 serve --base-dir <临时目录> --host 127.0.0.1 --port <空闲端口> --no-browser`，再把 `<实例目录>/home/.t3` 链接到这个临时目录，然后按「一键接入」。用完停掉服务。不要对用户自己的 `~/.t3` 签发配对码。
- Herdr 一行显示的是本机真实安装的智能体，截图内容因机器而异。
- 左侧导航只能在原生 GTK 上按，无头引擎会报 `no pressable view`。
- 删除工具的确认框标题是「删除工具」，按钮是「取消」「删除」。
