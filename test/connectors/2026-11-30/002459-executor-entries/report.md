# 连接页执行器入口验证

2026-11-30 00:25 PST。基线 `bef792c`，验收使用主工作树源码。隔离实例 `d2c9efe9718d0c11` 的 `sourceVersion` 为 `108537ce38ea0372e537b5e82e8db2b0f7d9199b1b88dbefe743eeb36e12c919`。

原生场景在 Ubuntu 26.04、NSH 0.4.0（`e626a8d`）、GTK/X11 私有 Xvfb 显示中运行，应用截图为 1270 × 790。正式应用入口使用隔离 Node sidecar 和临时数据。原生刷新对照使用相同窗口尺寸和 GTK/X11 下的 UI Fixture，预置可用的 Codex ACP、自定义 ACP 和普通 MCP。

## 入口与操作

| 操作 | 实测结果 | 证据 |
| --- | --- | --- |
| 从账户打开「我的设置 → 连接」 | 「执行器」首行是等宽的 T3 Code 和 Herdr。下方添加卡仅用于远端 T3 Code。界面断言 Codex ACP 卡片及执行器网格内的 Bot 自己卡片已消失。 | [原生截图](screenshots/01-connectors.png) · [场景结果](artifacts/ui-results.json) · [原生日志](logs/native-connectors-1796027104347-3c6df532.log) |
| 展开、取消，再打开 T3 Code 配置并保存「逐次审批」 | 编辑器占满一行，保存后收起，卡片读回「逐次审批」。 | [展开](screenshots/02-t3-editor.png) · [保存](screenshots/03-t3-mode-saved.png) |
| 展开「执行偏好」并调整思考等级，再打开 MCP 添加表单 | Bot 自己的思考等级更新为「高」。MCP 表单可勾选小菜和「新建 Bot 默认可用」，取消后回到列表。 | [执行偏好](screenshots/04-self.png) · [MCP 表单](screenshots/05-mcp-editor.png) · [授权](screenshots/06-mcp-access.png) |
| 在包含 ACP 的快照中打开连接页 | 可用的 Codex ACP 卡片仍隐藏。已有自定义 ACP 与普通 MCP 并列显示，桌面测试分别验证自定义 ACP、远端 T3 Code 和 MCP 的删除命令。 | [夹具原生截图](screenshots/fixture-hover-after.png) · [桌面回归](../../../../apps/desktop/tests/executor-layout.test.tsx) |

## 后台刷新对照

在原生窗口悬停「配置连接」，连续推送六个快照。刷新后、控件内移以及移出再进入时，按钮区域相对首帧的变化均为 0 像素，移出时变化 2436 像素。打开编辑器键入测试草稿，又推送六个快照。输入内容保持并可继续键入，取消重开后草稿清空。`nsh test --target linux --trace` 退出 0，两个刷新阶段均无目标节点的移除或重建。 [悬停](screenshots/fixture-hover-after.png) · [移出](screenshots/fixture-hover-outside.png) · [测量记录](artifacts/fixture-refresh.json) · [原生追踪](logs/fixture-refresh-trace.log)

## 验收边界

验收覆盖连接页显示、隔离设置操作及存量连接器快照。T3 Code 和 Herdr 的联机派活未实测，隔离场景显示两者的未连接状态。正式配置、聊天和派工历史沿用现有数据。

## 检查结果

| 命令 | 结果 | 证据 |
| --- | --- | --- |
| `pnpm --silent verify ui run connectors --target native --run d2c9efe9718d0c11` | 退出 0，场景 1/1 通过，六张原生截图已逐张复核。 | [原生日志](logs/native-connectors-1796027104347-3c6df532.log) · [视觉复核](artifacts/visual-review.json) |
| `pnpm --silent verify check run --run d2c9efe9718d0c11` | 退出 0，18/18 通过，其中桌面回归 161/161。 | [检查结果](artifacts/verify-check.json) · [桌面日志](logs/ui-test.log) |
| `pnpm --silent verify evidence report --run d2c9efe9718d0c11` | `status: passed`，`visualStatus: passed`，`fresh: true`。 | [汇总](artifacts/evidence-report.json) |

本轮隔离实例已停止，测试数据和临时工作目录已清理。 [停止回执](artifacts/env-stop.json) · [清理回执](artifacts/data-delete.json)
