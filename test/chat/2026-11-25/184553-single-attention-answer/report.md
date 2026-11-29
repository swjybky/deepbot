# 输入框答复提问重复入库验证

- 时间：2026-11-25，PST。
- 代码：基线 Git SHA 为 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa` 加当时工作树改动。基线 verify 实例 `aca50cfb1efc2fab`，源码指纹 `2eb584c678c0e75a3178ee8b01040d92a59d06f5d3037b1748062b1b780e66f9`。
- 复验实例：`e4fe1d9cd64c0a42`，源码指纹 `47013bb39b4cf8dca2e05ac3ce03c518ac4bcc4e6f5d8b60bcc4fe7959983596`。 [启动结果](artifacts/env-start.json)
- 环境：Ubuntu 26.04.1，NSH 0.4.0 (e626a8d)，Cairo，GTK/X11 私有 Xvfb。X11 截图为 1280×800，NSH 导出的内容截图为 1270×790。
- 数据：Bubblewrap 隔离网络和数据目录，正式桌面入口、真实 Node sidecar、verify 本地模型替身。事项接收次数由隔离执行器替身在接收入口记录。

## 复现与修复

先用本地模型关键词 `DEEPBOT_VERIFY_ASK` 打开待答内部提问，再输入 `DECISIONREPLY1` 并按一次回车。第二个提问输入 `DECISIONREPLY2` 后点一次发送。修改前，两次操作各发出一个 `message.send`，各产生两条持久用户消息，提交给提问处理的次数各为一。 [基线账本计数](logs/before-driver.jsonl) · [基线协议日志](logs/before-wire.jsonl)

`message.send` 保存输入框消息后，`answerAttention()` 又按 `attention-answer:<请求 ID>` 保存一条。现在匹配到待答提问后，输入框保存原请求的消息，同时带上事项关联。直接点击卡片继续使用原答复入口。回归覆盖消息身份、确认、转交次数、拒绝后的再次提交和请求重放。 [入库与匹配](../../../../packages/agent/src/runtime/app.ts#L1061) · [运行时回归](../../../../packages/agent/tests/runtime.test.ts#L655)

## 项目检查

| 命令 | 退出码 / 结果 | 证据 |
| --- | --- | --- |
| `pnpm --silent verify check --run e4fe1d9cd64c0a42` | 0，9 项全部通过。Agent 108、桌面 99、CLI 15、规则 3 个用例通过 | [检查 JSON](artifacts/verify-check.json) · [Agent 日志](logs/agent-test.log) · [桌面日志](logs/ui-test.log) · [CLI 日志](logs/control-test.log) |
| `pnpm --silent verify ui run attention-flow --target native --run e4fe1d9cd64c0a42` | 0，原生卡片点选后收起其它选项，右侧出现一条答复 | [场景 JSON](artifacts/attention-flow-native.json) · [点选后截图](screenshots/attention-flow-02-answered.png) |
| `pnpm --silent verify ui run chat-send --target native --run e4fe1d9cd64c0a42` | 0，普通发送及模型回复通过 | [场景 JSON](artifacts/chat-send-native.json) · [回复截图](screenshots/chat-send-02-replied.png) |
| `pnpm --silent verify api call message.send`，同一个请求执行两次，再跑 `api snapshot` | 0，两次收到相同 ID 的确认，快照只有一条用户消息，提问已答 | [首次确认](artifacts/api-send-ack.json) · [重放确认](artifacts/api-replay-ack.json) · [快照摘录](artifacts/api-snapshot.json) |
| `pnpm --silent verify evidence report --run e4fe1d9cd64c0a42` | 0，`status: passed`，原生场景截图已逐张打开复核 | [报告 JSON](artifacts/verify-report.json) · [看图复核](artifacts/visual-review.json) |

## 原生专项复验

沿用前序调查的 verify 隔离 worker、X11 输入驱动与 JSON-lines 观察器。输入和点击使用 X11 事件，卡片点选及重连使用 NSH 原生操作。专项脚本只给隔离副本加入执行器替身和合成待答提问，入库、协议和转交由项目运行时代码处理。测试从隔离 SQLite 账本读回消息，在执行器的接收入口计数。 [复验脚本](scripts/run-native.sh) · [专项结果](artifacts/supplementary-native.json) · [账本断言](logs/after-driver.jsonl) · [协议时序](logs/send-wire.jsonl) · [事项接收日志](logs/work-relay.jsonl)

| 操作 | 复验结果 |
| --- | --- |
| 底部输入框按一次回车 | 原生右侧一条答复气泡。处理一次，账本只有原请求的一条用户消息。改前截图有两条。 [修改前](screenshots/before-enter.png) · [修改后](screenshots/after-enter.png) |
| 底部输入框点一次发送 | 原生右侧一条本次答复气泡。处理一次，账本只有原请求的一条用户消息。改前账本有两条。 [修改后](screenshots/after-button.png) |
| 回车、按钮答复关联事项的待答提问 | 各写一条用户消息，均携带原请求 ID、原事项 ID。各向对应的原执行条目转交一次。普通聊天批次均为零。 |
| 直接点击事项提问卡片 | 发送一次 `attention.reply`，保存一条用户消息，原事项收到一次。 |
| 普通聊天主动发送两次相同内容 | 两个请求 ID、两条不同消息 ID，均成功入库。 |
| 首次答复被拒后重新输入再提交 | 首次返回一次错误，提问仍待答，答复入库为零。重新提交后保存一条，原事项收到一次。 |
| 丢失首次确认后点重连 | 传输层共三次送出同一请求 ID。保留同一条消息及原事项关联，原执行条目收到一次。 |

已打开前后 1280×800 原图逐张对照。已答选项留在左侧提问卡里，右侧 Bot 色气泡从两条收为一条。输入框完成提交后清空。 [原生布局](../../../../design/layout.md#对话区) · [卡片规则](../../../../design/components/list.md#选择卡片choicecard)

## 结论与边界

代码检查、隔离 GTK/X11 原生交互、持久消息计数和原事项转交计数均通过。正式 T3 连接器与当前已安装的用户窗口未参与本轮复验。验证实例已停止，交付内容为源码、回归测试和证据。 [停止状态](artifacts/env-stopped.json)
