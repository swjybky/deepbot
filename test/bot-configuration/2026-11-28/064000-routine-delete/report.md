# 逐条删除例行 · 验证记录

- 时间：2026-11-28 06:34–06:47（本机 PST）
- 代码：主工作树 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa` 加本轮未提交改动。桌面入口为 `RoutineContextMenu.tsx`、`BotInfoPanel.tsx`、`RoutineConfiguration.tsx`；后端为 `protocol.ts`、`wire.ts`、`runtime/app.ts` 和 `bot/tools.ts`。
- 环境：Linux 7.0.0-43-generic、NSH 0.4.0 (e626a8d)、GTK/X11。正式 `App.tsx`、真实 Node sidecar、回环地址确定性模型替身、独立 SQLite 路径。没有访问生产例行、打包或安装。
- verify CLI：隔离 run `e991825dc0428ff0`，sourceVersion `096464bc3a0a4bb2a292048076bb532da6643acc82fdf62c24f4d13b687b8f7f`。系统菜单和确认框另用私有 Xvfb 整屏抓图（NSH 默认窗口截图不包含系统弹出层），并在正式入口完成实际确认与列表回读；两路使用独立的合成数据。

## 原生操作与界面核对

| 操作 | 观察与断言 | 证据 |
| --- | --- | --- |
| 「即将进行」右击第一条 → 「删除」→ 取消 | 系统确认框指名目标、说明不可恢复、不再触发和保留的数据；取消保留条目，不发删除命令 | [原生菜单](screenshots/upcoming-x11.png)、[确认框](screenshots/confirmation-x11.png)、[交互日志](logs/native-interaction.log) |
| 对同一条再次选择并确认 | 对应 ID 删除，其他行不移动到错误目标；打开「管理例行」，被删条目也不在 | [协议摘要](artifacts/native-protocol-summary.json)（序号 7→8） |
| 「管理例行」右击第二条 → 确认 | 仍留在管理窗口；删除那一条，关闭后右侧列表同步 | [原生菜单](screenshots/manage-x11.png)、[协议摘要](artifacts/native-protocol-summary.json)（序号 8→9） |
| 在对话里请 Bot 删除自己的指定例行 | 本地模型实际调用 `routine_list` 再调用 `routine_delete`。卡片只有「删除 / 取消」，目标在确认前继续显示；点「删除」后记录回执，右边只剩保留项 | [工具调用](logs/native-model.log)、[确认前](screenshots/bot-approval.png)、[确认后](screenshots/after-deletion.png)、[协议摘要](artifacts/native-protocol-summary.json)（序号 14→20） |

已逐张打开原生图。行结构和开关保持原样；两个菜单均只有「删除」，贴近右击行；确认框红色按钮与取消分开；审批卡显示目标和任务正文、不能输入「其他」。私有 Xvfb 没有桌面合成器，整屏菜单截图的系统阴影四周显示黑边，不用于判断生产桌面的阴影。

## 调度、持久化和保护

- [后端集成测试](logs/focused-agent.log)：先让一条例行真实触发并生成事项，再在它的下次触发前删除；SQLite 重启并跨过到点时间后，被删例行没有再次触发，原事项和历史消息保留，对照例行按时触发。重复请求幂等、归属不符拒绝、迟到的桌面编辑不重建被删记录。
- Bot 集成测试还验证：只列出自己的例行；尝试删除其他 Bot 的例行被拒绝；取消、聊天文字「确认」、Bot 代答均不能删除；卡片发出后若目标任务已变更则不删除；同名的第二条和其他 Bot 的例行保留。
- 同一 verify 实例的协议读回：[删除前](artifacts/before.json)、[预演](artifacts/dry-run.json)、[归属不符被拒](artifacts/wrong-owner.json)、[成功 ACK](artifacts/delete-ack.json)、[重启后的快照](artifacts/after.json)、[调度断言](artifacts/api-assertions.json)。目标在到点后仍不存在；同时间的本 Bot 对照例行写入 `lastRunAt`，另一 Bot 的例行保持原样。
- 旧持久化记录不需要迁移。删除成功由同一后端快照驱动两处列表，重连获得已经删除的状态。

## 检查与复验

- `pnpm --silent verify ui run bot-routine-delete --target native --apply --run e991825dc0428ff0`：0，1/1 通过，核对两处原生菜单与取消（[场景日志](logs/verify-native.log)）。
- 在私有 Xvfb 执行 `nsh test --target linux App.tsx`：原生菜单、确认框、Bot 卡片，1/1 通过。
- `nsh test --trace --target linux FixtureApp.tsx`：1/1。管理编辑草稿与打开的菜单分别经过三次快照刷新，目标原生节点未移除或重建，草稿和菜单目标保留（[trace 摘要](logs/native-refresh-summary.log)）。
- `node --test --test-name-pattern='routine deletion' tests/runtime.test.ts`（`packages/agent/`）：2/2 通过。
- `pnpm --silent verify check --run e991825dc0428ff0`：退出码 0，10/10；后端 182/182、桌面 132/132、控制 21/21。[检查 JSON](artifacts/check.json)。
- `evidence report`：`passed`、`fresh: true`、`visualStatus: passed`；隔离实例已停止。[验收 JSON](artifacts/evidence-report.json)。
- 现有场景不能指定系统确认框的按钮；本次用原生测试的 `app.onDialog` 补齐确认分支。若未来要把该步骤纳入 verify 场景，可考虑增加按标题限定的 `answerDialog` 步骤；本次未改 CLI 场景执行器。
- 未验证：macOS / Windows 原生系统菜单和在线模型选工具表现；未打包、未安装、未操作生产中的两条例行。

主截图：[原生删除确认](screenshots/confirmation-x11.png)。
