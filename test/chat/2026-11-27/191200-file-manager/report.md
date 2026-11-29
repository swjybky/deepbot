# 聊天本地链接在文件管理器中显示

Linux 原生实测覆盖了文件、目录和网页。右击 Bot 历史回复中的文件链接，第三项「在文件管理器中显示」位于「复制链接地址」下面。点选后，Nautilus 在父目录中选中了「交付 报告.md」。下图是同一私有桌面上的两个窗口，左边重新展开了菜单，右边保留了实际选区。

![聊天链接的右键菜单和 Nautilus 选中的文件](screenshots/menu-and-selection.png)

## 实际交互

| 操作 | 观察结果 | 证据 |
| --- | --- | --- |
| 在正文右击带 `%20` 和 `:12:3` 的文件链接，选第三项 | Nautilus 打开「验收样例」，状态栏显示已选中「交付 报告.md」。在该窗口按 Ctrl+C，系统剪贴板的 `text/uri-list` 解码后等于目标的绝对路径。相邻的「对照文件.md」也在同一父目录中。 | [菜单](screenshots/file-menu.png) · [选中状态](screenshots/file-selected.png) · [剪贴板与窗口读回](artifacts/interaction.json) |
| 在表格单元格右击尖括号包住的中文、空格和 `:8` 链接 | 第三项显示同一文件。两次请求都带原消息 ID，后台收到的路径相同，选区 URI 也相同。 | [表格菜单](screenshots/table-menu.png) · [请求与回包](logs/native-actions.jsonl) |
| 在「资料目录」的右键菜单选第三项 | 文件管理器进入「交付 目录」，里面显示「目录已打开.txt」。Nautilus 的 `OpenLocations` 同时返回了该目录的 URI。 | [目录菜单](screenshots/directory-menu.png) · [目录内容](screenshots/directory-open.png) |
| 在「验收网页」上右击，依次测试复制和打开 | 菜单只有「打开链接」「复制链接地址」。剪贴板和浏览器收到的地址都保留了查询串、`%20` 和 `#result`。Chrome 打开隔离网络里的验收页。 | [网页菜单](screenshots/web-menu.png) · [实际页面](screenshots/web-open.png) · [HTTP 请求](logs/http.log) |
| 复制文件链接，再用左击和右键「打开链接」打开文件 | 复制保留了原文中的 `%20` 和 `:12:3`。两种普通打开方式均向后台发送 `message.open-file`，由系统默认编辑器 gedit 显示报告正文。 | [编辑器](screenshots/file-open.png) · [七次请求与七个对应回包](logs/native-actions.jsonl) |
| 显示缺失的文件和工作区外的目录 | 两次请求均返回错误，聊天顶部依次显示「找不到文件」和当前目录授权范围。双机隔离测试还验证了远端消息的打开和显示请求都会被拒绝。 | [缺失文件](screenshots/missing-file.png) · [越权目录](screenshots/permission-denied.png) · [双机测试](logs/remote-guard.log) |

悬停文件链接时向真实后台连续请求五次完整快照，每次返回后地址提示区域逐像素一致，五次更新的原生 trace 均为零个挂载项。指针在链接内移动、离开、重新进入后，提示随命中状态变化。右键菜单打开后再收三次快照，菜单区域逐像素一致，随后点第三项仍选中了该文件。[刷新前](screenshots/hover-before-refresh.png) · [刷新后](screenshots/hover-after-refresh.png) · [刷新后的菜单](screenshots/file-menu-refreshed.png) · [快照记录](logs/refresh-snapshots.jsonl) · [原生 trace](logs/hover-refresh-trace.log)

## 代码和运行环境

正文和表格共用 Markdown 链接菜单。普通打开和新操作共用本地链接识别、行列号处理与路径解码，复制直接使用原始地址。新命令 `message.reveal-file` 与 `message.open-file` 按同一条消息查找所属 Bot，校验当前文件权限、目录和文件身份，再调用本机打开器。旧后台会明确拒绝新命令，文件打开请求不会在重连时自动重放。历史消息可直接使用。[菜单实现](../../../../apps/desktop/ui/components/MarkdownLinks.tsx) · [路径解析](../../../../apps/desktop/ui/state/runtime.ts) · [桌面后台](../../../../packages/agent/src/runtime/app.ts) · [系统打开器](../../../../packages/agent/src/runtime/artifact-files.ts) · [功能地图](../../../../references/features/chat.md)

本轮于 2026-11-27（PST）在 Ubuntu 26.04.1 x86_64、NSH 0.4.0（e626a8d）、GTK/X11、Nautilus 50.2.2 下执行。专项显示为 1280 × 800，1 倍缩放，中文字体为 Noto Sans CJK SC。工作区基于 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`，包含既有未提交改动。正式 verify 实例为 `c969c9f8571c7089`，最终源码指纹为 `16f5c643529fd848eeb7e49ea302e75ba3c1ebb92689dcaa9e837fdc99ec0fef`。[实例信息](artifacts/final-env.json) · [16 个工作区文件与验证副本的逐文件摘要](artifacts/source-files.json)

专项操作使用该轮次的源码、正式 App.tsx 和真实 Node sidecar，在独立 Bubblewrap、Xvfb、会话总线和临时用户目录内运行。测试历史和样本文件由种子脚本写入小菜的工作区，已连接目录列表为空。真实指针选菜单，真实文件管理器、编辑器和浏览器接收交接。常规 `chat-send` 场景使用 verify 自带的本地模型。CLI 现有场景能选菜单项，专项脚本额外读取文件管理器的选区和当前位置。后续可在原生场景中增加同样的选区断言。[历史消息快照](artifacts/native-snapshot.json) · [种子](artifacts/native-seed.mjs) · [协议观察器](artifacts/native-observer.mjs) · [专项操作](artifacts/native-interaction.py) · [常规场景后端快照](artifacts/api-snapshot.json)

## 检查与平台边界

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| `pnpm --silent verify check --run c969c9f8571c7089` | 9/9。规则测试 3/3，Agent 测试 170/170，桌面测试 127/127，控制 CLI 测试 20/20。覆盖功能地图、源码规则、Rust Clippy、类型与界面样式检查。 | [全量结果](artifacts/final-check.json) · [命令退出码](artifacts/check-exit.json) |
| `ui run chat-send` 的原生与浏览器场景 | 两次均退出 0。原生图显示发送前的输入内容、发送后的左右气泡及清空的输入条。视觉复核与 `evidence report` 均为 `passed`。 | [原生场景](artifacts/native-chat.json) · [浏览器场景](artifacts/browser-chat.json) · [视觉复核](artifacts/review.json) · [证据报告](artifacts/evidence-report.json) |
| Linux / macOS 平台菜单回归 | 两个平台配置均核对文件、目录和网页的菜单文案、顺序与请求。首次全量检查发现测试定位器同时匹配表格单元格和链接。调整测试文本后，两组测试单独和全量运行均通过。 | [首次结果](artifacts/initial-check.json) · [专项回归](logs/menu-tests.log) |

macOS 的「在访达中显示」菜单与请求分派通过 NSH 无头平台测试。系统调用分别是文件的 `/usr/bin/open -R` 与目录的 `/usr/bin/open -a Finder`。本轮机器运行 Linux，Finder 的真实窗口、选中与目录打开效果仍待 Mac 真机验证。Linux 的原生范围是 GTK/X11。

准备验证时，查询宿主命令行参数曾短暂启动本机开发宿主，随后已关闭。上表的全部操作和截图都来自隔离实例。
