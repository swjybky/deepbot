# 侧栏 Bot 运行概览验证记录

- 2026-11-26，PST。Ubuntu 26.04，NSH 0.4.0（e626a8d），GTK 4.22.4，私有 Xvfb、GTK/X11、Cairo。Git 基线 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`，验证使用含并行改动的工作区。
- verify 轮次 `7f99d1f5ee04e62c`，源码指纹 `bf77b1bfc67d6bda797c0e4650164cb6f7c02b8685364c2570895b52b0162a27`。使用项目 Bubblewrap 隔离、正式 `App.tsx`、独立 SQLite 和本地模型替身。通过 `DEEPBOT_VERIFY_XVFB` 指向本机已有 Xvfb 文件。窄窗和真实鼠标键盘补验使用同轮的独立 Xvfb 和 `FixtureApp.tsx`，以合成协议消息驱动相同的 `AppShell`。X11 窗口是 390×740，原生抓图是 380×730。
- 预期为从「＋」左侧打开，按 Bot 稳定排列，只数处于「执行中」的事项。同步中或离线的数据有自己的提示。聊天、待验收和等待中的事项不进入计数。设计依据见 [侧栏](../../../../design/sidebar.md#顶部操作与运行概览)和[后台刷新](../../../../design/layout.md#后台刷新与交互状态)。

## 正式入口和后端读回

| 命令 | 退出码 | 观察结果 | 证据 |
| --- | --- | --- | --- |
| `pnpm --silent verify ui run bot-work-overview --target native --run 7f99d1f5ee04e62c` | 0 | 在 1270×790 原生画面上，点概览旁的「＋」立即进入创建窗口。已有事项处于「验收中」时为空态。发送新消息时仍为空态，同一弹层收到实际派发后更新为「小菜 · 1 件」 | [待验收](screenshots/01-review.png) · [正在聊天](screenshots/02-chat-only.png) · [执行中](screenshots/03-running.png) · [原生步骤](logs/native-scenario.log) |
| `verify api call message.send`、`verify api snapshot` | 0 | 同轮 CLI 后端用独立测试库复现相同派发，同一个 `work:tool:28` 从 `open/running` 变为 `open/review` | [执行](artifacts/api-running.json) · [验收](artifacts/api-review.json) |
| `verify evidence review-save` | 0 | 逐张检查三个正式入口截图，留边、文字、对齐和鼠标开合证据已复核 | [逐图摘要](artifacts/visual-review.json) |

## 窄窗、键盘和后台刷新

| 原生操作 | 观察结果 | 证据 |
| --- | --- | --- |
| 在 390pt 窗口按 Ctrl+Shift+O | 概览从图标下方打开，靠左留白，宽度足够显示头像、名称和件数。两个 Bot 行一眼可分辨 | [窄窗原图](screenshots/stationary-before.png) |
| 鼠标不动，连续推送事项变动 | 小菜的数字从 1 到 2、10 再回到 1，另一个 Bot 始终 1 件。头像与名称区域逐像素相同，图标保持悬停背景与手形 | [2 件](screenshots/stationary-two.png) · [10 件](screenshots/stationary-ten.png) · [回到 1 件](screenshots/stationary-after.png) |
| 鼠标在图标内横移、越过边缘再移回 | 图标内均为手形，越界时变箭头并消除悬停背景，移回后恢复。指针形状由 XFixes 读取 | [内缘](screenshots/inside-edge.png) · [外缘](screenshots/outside-edge.png) · [移回](screenshots/inside-again.png) |
| Esc 收起，再点击图标打开 | 弹层收起后露出原聊天，鼠标可再打开。外部点击「＋」打开创建窗口，离开后仍能输入。组合键开合前后输入草稿保留，继续键入得到 `draft-abc` | [Esc 后](screenshots/escape-closed.png) · [交互与挂载日志](logs/native-pointer-trace.log) · [节点及像素对照](artifacts/native-comparison.json) |
| 窄窗打开含 8 个 Bot 的列表并滚动 | 长名字单行省略。第一屏显示 5 行，滚动后末行可读，人数和件数的位置保持稳定 | [列表顶部](screenshots/long-names.png) · [滚动到底](screenshots/scrolled.png) · [日志](logs/native-scroll.log) |

同次打开里，触发器、弹层和两行的原生节点分别为 `16`、`808`、`822`、`842`。从悬停前到 Esc 前的 `--trace` 没有对这四个节点的 `Create`、`Delete`、`Move` 或 `Frame`，小菜数字沿用同一个文字节点。已逐张打开相应原生图。执行脚本为 [capture.py](artifacts/capture.py) 和 [steps.js](artifacts/steps.js)。verify 场景 JSON 表达不了物理鼠标移到边缘、组合键和指定窄视口。此处通过真实 X11 输入补验。

## 多机和连接边界

- 在独立网络命名空间启动一个临时 Coordinator 和两个真实 `DeepBotApp`。A 首次同步到 B 的空共享视图，然后收到 B 的共享 Bot 和实际开工状态。B 默认「小菜」的私有事项未进入 A。关闭 B 后，A 观察到 `online=false`、`snapshotPending=true`。重开 B 后 A 恢复最新共享事项。独立数据与凭据均为合成。 [复验日志](logs/peer-smoke.log) · [脚本](artifacts/peer-smoke.mjs)
- [桌面端回归测试](../../../../apps/desktop/tests/work-overview.test.tsx) 还验证了本机 sidecar 断开、重新 `ready` 到第一份新快照之间、远端待同步、远端已离线和侧栏隐藏 Bot 的展示口径。
- 额外执行 Coordinator 的整条多机迁移用例时，「B pad message」阶段超时。仅回退本功能的管理器改动后重跑，仍在同一步超时。该文件的故障恢复矩阵通过。 [当前日志](logs/multihost-e2e.log) · [对照日志](logs/multihost-e2e-baseline.log)

## 最终检查

`pnpm --silent verify check --run 7f99d1f5ee04e62c` 退出码 0，9/9 项通过。Agent 136 项、桌面 122 项、verify CLI 15 项、规则 3 项全部通过。日志中没有 `unknown class`。 [全量检查](artifacts/check.json) · [Agent](logs/agent-test.log) · [桌面](logs/ui-test.log) · [CLI](logs/control-test.log)

`verify evidence report` 返回 `status: passed`、`visualStatus: passed`、`fresh: true`，无缺项。复核后已确认隔离实例停止。 [证据报告](artifacts/evidence-report.json) · [停止结果](artifacts/env-stop.json)

## 验证边界

Linux X11 使用原生显示。macOS、Windows、Wayland、线上账号和真实外部执行器未实测。
