# Herdr 单终端关闭验证

- 时间为 2026-12-01 00:35–00:50，America/Los_Angeles（PST）。
- 主工作树基线为 `bef792c53bd096b62d49d03062ad3035e3607890`。实测和全量复验的源码指纹为 `fbe0786ce9cf63e8c9a45a552a2bebe15d48c600c45affd6f76ed396ac0acf3c`。
- 环境为 Ubuntu 26.04.1、Node 26.14.0、NSH 0.4.0（e626a8d）、Herdr Core 0.1.22、Herdr App 0.1.18。
- 实测使用独立 Herdr Core socket、临时 HOME 和 XDG 目录、真实 DeepBot sidecar 及回环模型替身。所有终端均由验证脚本创建。项目 verify 实例为 `39fc9786ba556095`。

## 实际对话和终端状态

通过 `message.send` 向 `dm:xiaocai` 发送「清理当前测试 Herdr 里没在跑的线程，告诉我实际关闭和跳过的数量。」模型替身调用实际的 code mode 连接器目录，逐个处理符合状态条件的终端，再从工具返回计算回复。通过 `thread.delta` 收到同一对话的回复「已关闭 1 个，跳过 8 个，0 个待确认。其中 1 个完成本轮且仍在线，已保留。」`sync` 快照中的事项数为 0。 [对话及工具结果](artifacts/real-chat.json) · [协议及快照](artifacts/real-snapshot.json)

| 测试终端 | Herdr 初始状态 | 结果 |
| --- | --- | --- |
| `t1` | 正常退出，退出码 0，带 DeepBot 标签 | `closed`，从 Core 清单消失并返回 `not_found` |
| `t2` | 正常退出，退出码 0，无 DeepBot 标签 | `not_authorized`，记录仍在 |
| `t3` | 退出码 1 | `not_completed`，记录仍在 |
| `t4` | `working` | 保持在线 |
| `t5` | `blocked` | 保持在线 |
| `t6` | `idle` | 保持在线 |
| `t7` | 仍在线且本轮 `done` | `live_done`，保持在线 |
| `t8` | `error` | 保持在线 |
| `t9` | 在线，状态未上报 | `unknown_state`，保持在线 |

在同一独立 Core 上尝试 `hc rm --json -- t7`，Core 返回 `live`。`t2` 至 `t9` 的前后记录一致。 [清理前](artifacts/core-before.json) · [Core 拒绝移除在线终端](artifacts/core-live-guard.json) · [清理后](artifacts/core-after.json)

此轮只验收对话工具、协议读回和 Core 变更。模型替身验证调用和计数链路，实际模型选工具和桌面原生显示没有参加本轮验证。

## 代码检查

| 命令 | 结果 | 证据 |
| --- | --- | --- |
| `node --test --test-name-pattern='Herdr\|herdr' packages/agent/test/herdr.test.ts packages/agent/test/herdr-path.test.ts packages/agent/tests/runtime.test.ts` | 20/20 | [定向日志](logs/targeted-tests.txt) |
| `pnpm --filter @deepbot/agent typecheck` | 退出 0 | [类型检查](logs/agent-typecheck.txt) |
| `node scripts/check-feature-map.mjs` | 15 个功能页覆盖 80 个入口和协议命令 | [连接功能地图](../../../../references/features/connectors.md) |
| `pnpm --silent verify check --run 39fc9786ba556095` | 退出 0，18/18，全量 Agent 233/233、协调服务 20/20、桌面 161/161 | [检查 JSON](artifacts/verify-check.json) · [Herdr 回归日志](logs/verify-agent-herdr.txt) |
| `pnpm --silent verify evidence report --run 39fc9786ba556095` | 源码匹配，`incomplete` 仅缺原生场景及视觉复核 | [证据汇总](artifacts/verify-evidence.json) |

本机实际验收可在仓库根目录运行 `node test/connectors/2026-12-01/003529-herdr-terminal-close/artifacts/real-core-chat.mjs`，使用归档中的 verify 启动回执关联 run ID。脚本以临时 socket 启动 Core，结束时停止该测试 Core 并清理其数据。verify 实例也已停止，测试数据已清理。 [验收脚本](artifacts/real-core-chat.mjs) · [执行日志](logs/real-core-chat.stdout) · [测试 Core 停止回执](artifacts/isolated-core-stop.json) · [verify 数据清理](artifacts/verify-data-delete.json)

## 事项汇报与 Herdr Core 依赖

当前实现使用 `hc get` 复查确切地址、正常退出及授权，再调用 `hc rm`。Core 在同一状态锁里判断是否仍在线并执行移除。Herdr Core 0.1.22 的 `terminal.kill` 只有终端地址和 caller，Herdr App 的 `pane.close` 和 `terminal.kill` 也没有状态条件。先查询再调用这些接口会留下状态变化窗口，桌面 `terminal.kill` 还可能关闭子智能体。 [本机 Core schema](artifacts/core-close-api.json) · [本机桌面命令清单](artifacts/desktop-close-commands.json) · [Core API](https://github.com/herdrdev/herdr-core/blob/v0.1.22/crates/herdr-core/src/api.rs#L320-L355) · [桌面命令](https://github.com/herdrdev/herdr-app/blob/v0.1.18/src/commands.rs#L34-L49)

仍在线的 `done` 终端需要在独立 `herdrdev/herdr-core` 提供一个条件关闭方法，例如 `terminal.close_completed`，并通过 `hc` 暴露。Core 按确切地址和所查轮次，在开始终止的同一临界区校验当前仍是 `done`，核对排队输入和会被连带终止的活动子终端。状态变化、输入已排队或有受影响的活动子终端时返回可计数的跳过结果。Core 确认目标已结束才返回关闭。远程调用由实际持有终端的 Core 执行校验。建议用回归覆盖新一轮插入、运行中/等待处理/仅空闲/未知状态、活动子终端，以及重复关闭。DeepBot 在 Core 提供该接口后接入在线 `done` 分支。

交付范围为 DeepBot 主工作树源码和本地验证证据。
