# 共享 Bot 的只读信息与运行概览

- 本机验收日期 2026-11-30，PST（UTC−08:00）。隔离实例 `a4242b03b4a4346a`。
- 主工作树基础提交 `bef792c53bd096b62d49d03062ad3035e3607890`，验收源码指纹 `1994f539096010b80c8dbb77336f5e666f31324c79e9d147c91dbaca4038b1bc`。 [环境记录](artifacts/environment.json)
- Linux x86_64，NSH 0.4.0（`e626a8d`），Bubblewrap 私有 Xvfb、GTK/X11、Noto Sans CJK SC。场景窗口请求 1280×800，窗口截图实测 1270×790。
- 所有者「林夏」和受邀者「周屿」各有独立账号和数据目录。两端连接隔离协调服务，使用真实 Agent runtime、账本和加密中继。本地模型与 ACP 执行进程使用合成登记任务。
- 三个原生场景及 18 项全量检查通过。逐张复核 35 张截图，归档 22 张。验收汇总为 `passed`，源码指纹一致。

## 验收步骤与实测

| 操作 | 可观察结果 | 实测证据 |
| --- | --- | --- |
| 周屿导入小器并打开顶部 Bot 胶囊 | 右栏显示动态、资料库、配置和分享者信息。动态可进入事项列表，导入前聊天与图片可读 | [三栏](screenshots/guest-info.png) · [导入快照](artifacts/guest-imported.json) |
| 林夏开始「汇总展会登记」，周屿留在阿团 | 左上运行数为 1，展开显示小器和工作室电脑。点小器进入「正在执行」列表，再点事项查看详情 | [运行概览](screenshots/guest-running-overview.png) · [操作日志](logs/guest-steps.log) |
| 停在运行详情，林夏更新事项进展 | 进展从「ACP 连接器已接收派工」变为「已核对前两条登记」。两个 PNG 的像素变化只在进展正文所在区域。返回按钮节点 ID 为 1266，刷新期间保留 | [刷新前](screenshots/guest-work-before-progress.png) · [刷新后](screenshots/guest-work-progress.png) · [原生 trace 摘录](logs/progress-refresh.log) |
| 周屿切回阿团，林夏完成并验收同一事项 | 运行数变为 0，完成未看变为 1。点完成行进入「已完成」列表时未看仍为 1，点开事项读到首屏结果后变为 0。所有者事项与受邀端摘要使用同一事项 ID | [完成未看](screenshots/guest-done-unseen.png) · [结果与清零](screenshots/guest-work-result.png) · [双账号完成快照](artifacts/guest-completed.json) |
| 打开资料库与配置 | 记忆和文字产物可读。配置显示名称、人设、模型显示名、并发上限和规矩名。右栏返回箭头和关闭叉号分别验证 | [资料库](screenshots/guest-library.png) · [产物](screenshots/guest-library-result.png) · [配置](screenshots/guest-configuration.png) · [查询与响应](artifacts/panel-and-share-protocol.jsonl) |
| 两端处理审批，然后撤销 | 所有者审批在周屿端以占位展示，周屿能批准自己发起的事项。撤销后共享 Bot、详情、概览条目和草稿移除，界面回到阿团 | [所有者审批占位](screenshots/guest-owner-placeholder.png) · [受邀者审批署名](screenshots/guest-approved.png) · [撤销后](screenshots/revoked.png) · [撤销快照](artifacts/guest-revoked.json) |
| 回归本机运行概览 | 小菜在正在执行、已完成两区同时出现。打开聊天读到两条交付，未看从 2 变为 0，完成仍为 2 件 | [两区](screenshots/local-overview-04-two-sections.png) · [看过后](screenshots/local-overview-06-done-no-unseen.png) |

## 权限与持久化

- 归属端对读取检查活动授权、Bot 与 epoch。跨 Bot、错 epoch、直接配置写入、直接操作事项和非本人审批均在双账号回归中校验。面板展示按 Bot 的只读投影，文件读取仍经过已有聊天附件权限。回归同时验证可访问的已授权附件、目录外附件拒绝、撤销期间读取失败、重连恢复摘要和详情，以及离线撤销。 [协调服务回归日志](logs/coordinator-test.log) · [回归源码](../../../../packages/coordinator/tests/bot-sharing-e2e.test.ts)
- 完成未看沿用 NSH 本机存储，按受邀者的共享授权记录，首次同步的已有完成项作为历史基线。共享授权及账本沿用已有格式，新增只读面板能力通过共享目录协商。 [功能说明](../../../../references/features/bot-sharing.md) · [概览说明](../../../../references/features/bot-work-overview.md)

## 验证命令与结果

| 命令（均在 DeepBot 主工作树） | 退出码 | 证据 |
| --- | --- | --- |
| `pnpm --silent verify ui run bot-share-guest --target native --apply --run a4242b03b4a4346a` | 0 | [原生场景结果](artifacts/guest-native.json) · [操作日志](logs/guest-steps.log) |
| `pnpm --silent verify ui run bot-share-owner --target native --apply --run a4242b03b4a4346a` | 0 | [原生场景结果](artifacts/owner-native.json) · [操作日志](logs/owner-steps.log) |
| `pnpm --silent verify ui run bot-work-overview --target native --run a4242b03b4a4346a` | 0 | [原生场景结果](artifacts/local-overview-native.json) · [操作日志](logs/local-overview-steps.log) |
| `pnpm --silent verify api snapshot --scenario bot-share-guest --checkpoint imported` 和 `--checkpoint after`（同一实例） | 0 | [导入后](artifacts/guest-imported.json) · [撤销后](artifacts/guest-revoked.json) |
| `pnpm --silent verify api snapshot --scenario bot-share-owner --checkpoint imported` 和 `--checkpoint after`（同一实例） | 0 | [导入后](artifacts/owner-imported.json) · [撤销后](artifacts/owner-revoked.json) |
| `pnpm --silent verify check --run a4242b03b4a4346a` | 0，18/18 | [全量检查](artifacts/check.json) · [桌面 161/161](logs/ui-test.log) · [Agent 223/223](logs/agent-test.log) · [协调服务 20/20](logs/coordinator-test.log) |
| `pnpm --silent verify evidence report --run a4242b03b4a4346a` | 0，`passed` | [验收汇总](artifacts/evidence.json) · [视觉复核](artifacts/review-payload.json) |

原生场景覆盖 Linux X11。其他原生桌面平台的运行由各自环境复验。日志和截图来自合成账号，归档选择与本次行为直接相关的截图，协议日志中的邀请片段已经脱敏。
