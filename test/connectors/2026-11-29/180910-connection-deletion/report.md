# 删除自定义执行器和连接器

- 2026-11-29 18:09–18:32 PST，主工作树以 `bef792c` 为基线，带连接删除改动。verify 实例 `1db2be3e850e65ec`，源码指纹 `4e7b5cf1ff96d01a44a58464e43475f5a189050383edc2186f08c9186db54e14`。
- Linux 7.0.0-43-generic，NSH 0.4.0（e626a8d），GTK 4.22.4，Node 26.13.1。桌面用私有 Xvfb、GTK/X11 和 Cairo，原生截图 1270 × 790。
- 使用真实桌面入口、Node sidecar 和持久 SQLite。测试模型、T3 和 MCP 服务在本轮 verify 的独立网络中。测试用户数据、凭据、Bot、事项和聊天来自合成配置。

## 确认、删除和重启

| 操作 | 观察结果 | 证据 |
| --- | --- | --- |
| 从账户打开「设置 → 连接」 | 自定义卡片底部显示「删除」和「管理」。Bot 自己、默认 T3 Code 和 Codex ACP 卡片只有原有操作。 | [执行器卡片](screenshots/02-executor-hover-refresh.png) · [连接器卡片](screenshots/05b-mcp-hover-refresh.png) |
| 分别打开删除确认，先取消，再确认 | 原生确认框显示目标名称和影响。两次取消均留在原列表，协议记录只有随后两次确认发出的删除请求，均收到 `ack`。 | [执行器确认](screenshots/04-executor-confirm.png) · [MCP 确认](screenshots/06-mcp-confirm.png) · [协议回执](artifacts/deletion-receipts.json) |
| 关闭并重新打开桌面和侧车 | 两个目标都保持移除，内置卡片可见。私有配置中的凭据和清理标记均已消失，文件模式为 `0600`。MCP 的已有 Bot 授权和新建默认授权一并清除。 | [删除后](screenshots/07-deleted.png) · [重开后](screenshots/08-reloaded.png) · [删除前读回](artifacts/native-before.json) · [重启读回](artifacts/native-after-restart.json) |
| 核对派工关联、审批与历史 | 远端执行器的派工规矩和项目绑定已移除，未答请求失效，未结束的事项停止在 DeepBot 中追踪。重启后原 Bot、两条事项和七条聊天用相同 ID 读回，已交付事项仍可读取。T3 替身仍留有两个线程，删除期间没有收到中断或答复。 | [重启断言](logs/native-restart-readback.log) · [远端计数](logs/connector-fixtures.log) |

## 原生界面复核

- 两个删除入口沿用卡片页脚和普通文字按钮，原生确认框的「删除」带破坏性操作样式。确认完成后的成功提示出现在设置页上方。对照 [卡片网格](../../../../design/components/list.md#卡片网格)、[确认](../../../../design/components/dialog.md) 和 [操作反馈](../../../../design/components/feedback.md)。
- 修复前持续收到快照时，远端卡片删除按钮节点反复重建，悬停底色丢失。最终实现让卡片按稳定 ID 保持挂载。相同设计、窗口和滚动位置下，28 次真实后台更新均获回执，执行器与 MCP 删除按钮节点在刷新段均无移除。按钮区域在静止、连续刷新、命中区内移动和移出后重新进入时像素一致，移出时底色消失。 [修复前图](screenshots/before-refresh-fix/02-executor-hover-refresh.png) · [执行器移出](screenshots/02c-executor-hover-outside.png) · [MCP 移出](screenshots/05d-mcp-hover-outside.png) · [测量和节点记录](artifacts/native-refresh-check.json) · [原生追踪日志](logs/native-delete-trace.log)
- verify 的场景步骤不含系统确认操作。补充验收使用 `nsh test --target linux --trace -v apps/desktop/App.tsx` 和 `app.onDialog`，在同一个 verify 网络中用独立测试库点击真实入口，先采集原生弹窗图，再选择 GTK 按钮。退出码为 0，删除与重开两次运行各 1/1 通过。 [删除原生脚本](artifacts/native-delete.js) · [重开脚本](artifacts/native-reload.js) · [原生执行脚本](artifacts/run-native.sh) · [测试库和协议读回脚本](artifacts/isolated-sidecar.mjs)

## 代码和回归

| 命令或场景 | 结果 | 证据 |
| --- | --- | --- |
| Agent 的执行器、MCP、文件 ACP 定向回归 | 3/3 通过。覆盖内置项保护、审批与派工解绑、旧 MCP 调用的重试阻断、旧配置和保存版本清除、文件写入后中断恢复。 | [Agent 测试](../../../../packages/agent/tests/runtime.test.ts) |
| `nsh test apps/desktop/tests/executor-layout.test.tsx --filter 'connection cards confirm deletion'` | 1/1 通过。 | [桌面测试](../../../../apps/desktop/tests/executor-layout.test.tsx) |
| `pnpm --silent verify ui run connectors --target native --run 1db2be3e850e65ec` | 退出 0。执行器设置、T3 配置保存和 MCP 授权表单回归通过，已逐张查看六张截图。 | [场景结果](artifacts/verify-connectors-ui.json) · [原生日志](logs/verify-native-connectors.log) |
| `pnpm --silent verify check --run 1db2be3e850e65ec` | 退出 0，16/16 通过。包括 Agent 209/209、桌面 148/148、移动端脚本 39/39、移动端 NSH 10/10、控制 CLI 22/22。 | [检查结果](artifacts/verify-check.json) · [Agent 日志](logs/verify-agent-test.log) · [桌面日志](logs/verify-ui-test.log) |
| `pnpm --silent verify evidence report --run 1db2be3e850e65ec` | `status: passed`，`visualStatus: passed`，`fresh: true`。 | [门禁与原生复核汇总](artifacts/verify-evidence-report.json) |

一次全量命令在汇总前终止。独立进程重跑时，并行 Android 录音用例在第 128 行断言「正在启动」时已读到「录音中」。同一用例单独复跑通过，最终用相同源码指纹执行的完整门禁也通过。 [全量失败结果](artifacts/verify-check-intermittent-mobile.json) · [断言日志](logs/mobile-timing-failure.log) · [单项复跑](logs/mobile-timing-retry.log)

测试实例已停止，隔离库和临时工作目录已经清理，截图与日志已归档。 [清理回执](artifacts/verify-delete-result.json)

实测范围为 Linux 原生与本地 T3、MCP 替身。外部服务的凭据生命周期由对应服务管理。
