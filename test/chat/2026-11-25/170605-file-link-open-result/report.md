# 聊天文件链接打开结果

验证环境为 Ubuntu 26.04.1 LTS、NSH 0.4.0 (e626a8d)、Node 26.13.1 和私有 GTK/X11 显示。验证实例 `0af1c8de8b2ce936`，基线 Git 为 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`，基线源码指纹 `60d309834967ce0b6d7251203051e4c314fb84041998965aeb6fa9ace23efb49`。原生补充场景用同一 verify 实例的分阶段源码，在独立的 Bubblewrap 命名空间运行正式 `App.tsx`、真实 Node sidecar 和合成 SQLite 聊天历史。[最终源码指纹](artifacts/env-after.json)

## 链接定位与复现

- SQLite 只读查找「查看日报记录」的 Markdown 目标和拥有 Bot，命中一条。拥有 Bot 为小菜，目标是该 Bot 工作区内的 `deepwrite-feedback-report-2026-11-25.md:79`。只用路径和文件类型元数据确认文件存在、在授权范围内，且本地文件权限已启用。交互和文件内容均使用隔离替身。
- 原生 `TextView` 点击把绝对路径交给桌面处理，去掉行号后用历史消息 ID 发送 `message.open-file`。sidecar 按消息所属 Bot 校验当前权限、目录、实际路径和普通文件类型。用私有空应用关联复现时，旧版收到正确路径，却在 `xdg-open` 刚启动时发出 `ack`。随后打开器退出 4，窗口无提示。[基线截图](screenshots/link-before.png) · [打开器日志](logs/link-before2-opener.log) · [协议](artifacts/link-before2-wire.jsonl)
- Linux 使用 GTK 同一应用关联机制的 GIO 交接文件，等待成功退出再确认。GIO 缺失时尝试 `xdg-open`。非零退出、缺少打开器及超时通过既有文件请求、错误回包和顶部反馈呈现。[实现](../../../../packages/agent/src/runtime/artifact-files.ts) · [回归用例](../../../../packages/agent/tests/boundaries.test.ts)
- 同类历史链接复验关闭默认应用关联，实际 GIO 返回 2，sidecar 针对相同请求 ID 回传 `error`。顶部提示「无法打开文件：系统打开文件失败，请检查默认应用」。原生点击前键入的草稿仍在，消息悬停的「回复」「更多」可见，离开气泡后隐藏。[截图](screenshots/link-after-error.png) · [原生操作](logs/link-final-fail-native.log) · [打开器日志](logs/link-final-fail-opener.log) · [协议](artifacts/link-final-fail-wire.jsonl)

## 隔离原生复验

| 入口 | 实际结果 | 证据 |
| --- | --- | --- |
| 历史「查看日报记录」形态 | 点击带 `:79` 的绝对路径，gedit 显示样例日报内容。系统只收到解析后的文件路径 | [窗口](screenshots/link-ready-allow-history.png) |
| 常规文本和含空格 Markdown | gedit 载入 `regular.txt` 和 `交付 报告.md`。尖括号和 `%20` 两种链接都向系统传入同一个完整路径参数 | [常规文本](screenshots/link-ready-allow-regular.png) · [空格路径](screenshots/link-ready-allow-space.png) · [参数和退出码](logs/link-ready-allow-opener.log) |
| 缺失和越权文件 | 顶部分别显示找不到文件、路径不在允许的目录内。后台未调用系统打开器 | [缺失](screenshots/link-after-missing.png) · [拒绝](screenshots/link-after-denied.png) |
| 相对路径 `./regular.txt` | 即使工作区里同名文件存在，仍提示相对地址缺少基址，无本地打开请求 | [反馈](screenshots/link-after-relative.png) |
| 远端形态 `/remote/t3/delivery.md` | 作为隔离的越界输入被已有目录校验拦住，无系统打开调用 | [反馈](screenshots/link-after-remote.png) |

两组最终原生聊天用例均退出 0。已打开原图检查 gedit 的文件名和内容标记、对话顶部的错误浮层、悬停入口及输入草稿。[原生操作](logs/link-ready-allow-native.log) · [应用窗口名](logs/link-ready-allow-window.log) · [协议](artifacts/link-ready-allow-wire.jsonl)

从资料库打开预览被截断的登记产物，点击「使用系统应用打开」后，真实 `artifact.open` 收到 `ack`，gedit 显示完整文件。原生用例退出 0。[登记产物窗口](screenshots/link-artifact-allow-artifact.png) · [协议](artifacts/link-artifact-allow-wire.jsonl)

## 全量检查与覆盖范围

- `pnpm --silent verify check --run 0af1c8de8b2ce936` 退出 0，9/9 项通过。Agent 107/107，桌面 93/93，控制 CLI 15/15。[全量检查](artifacts/check.json) · [Agent](logs/agent-test.log) · [桌面](logs/ui-test.log) · [控制 CLI](logs/control-test.log)
- `verify evidence report` 为 `passed`，视觉复核为 `passed`，缺项和失败项均为空。链接点击补充场景的原图和协议见上表。隔离实例归档后停止。[证据汇总](artifacts/evidence-report.json) · [停止结果](artifacts/env-stop.json)
- `verify ui run chat-send`、`chat-composer`、`input-drafts` 均以 `--target native` 执行并退出 0。逐张查看 9 张原图，核对发送、换行和回缩，以及后台派发刷新时保留重命名草稿、保存和重开。[发送](artifacts/native-chat-send.json) · [输入](artifacts/native-chat-composer.json) · [草稿](artifacts/native-input-drafts.json) · [原图复核](artifacts/visual-review.json)
- 模拟打开器不返回时，后台在约 8 秒后返回超时原因。[超时检查](logs/opener-timeout.log)
- 原生覆盖范围为 Linux GTK/X11。正式安装窗口和其对应日报的系统打开结果未操作，因此原点击时系统失败的具体原因无法从隔离结果确定。真实远端 T3 文件的传输、Wayland、macOS、Windows 也未参与本轮复验。
