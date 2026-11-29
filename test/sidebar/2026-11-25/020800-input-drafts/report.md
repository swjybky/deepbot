# 后台刷新时的输入草稿

- 时间为 2026-11-25，PST。基线提交为 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`，与反馈中的正式版源码一致。
- 验证于 Ubuntu 26.04.1 LTS、NSH 0.4.0 (e626a8d)、GTK 4.22.4。正式 `App.tsx` 由 NSH 原生开发宿主打开。verify 场景使用私有 Xvfb 和 GTK/X11，比较图为 1270×790。
- verify 实例 `91361a4c73e52de0`，基线指纹 `58e13abd65d853262f30dd2d7856453ba13c3ea38fc9999370d07f7cd270a920`，修复指纹 `78f324a7377ba84b7be95562c5149f805ee7e59a977d230e7cf3b4fcd916bfa4`。使用真实 Node sidecar、独立 SQLite 和 verify 的本地模型替身。

## 复现和定位

1. 从侧栏创建「隔离助手」，切回小菜发本地模型的测试文本。小菜显示「正在使用工具」时，右键「隔离助手」打开「重命名 Bot」。
2. 输入框回填「隔离助手」。键入 `ab` 并按退格，实际得到「隔离助手a」，保存可点击。
3. 小菜发出「已发起运行阶段验证事项」后，基线输入框实际恢复为「隔离助手」，保存按钮禁用，草稿值断言超时。
4. `thread.delta`、`work.updated` 和全量快照刷新 `runtime()`。由它计算的 `bots()` 更新时，旧版重命名 effect 重跑并写回 Bot 名。受控 `TextField` 将该值应用到 GTK。基线已先读到正确键入值，且保存已启用，定位到草稿的重新初始化。
5. 修复后只跟踪弹窗打开状态和目标 ID，初始化时读取一次名称，保存判断仍读取现有名称。审核了 AutoField、模型/连接编辑器、记忆、创建 Bot、配置和聊天等受控输入。重命名会随整个 Bot 投影重复回填。已有模型编辑器还出现同一 ID 的输入节点重挂载，详见后文。回归测试用另一 Bot 的 `thread.delta` 验证草稿保留，并核对取消后重开和切换目标。

## verify 原生业务与视觉对照

| 场景 | 退出码 | 原生结果 | 证据 |
| --- | --- | --- | --- |
| `ui run input-drafts --target native` 基线 | 1 | 派发事项后，草稿后缀消失 | [日志](logs/before.log)、[键入后](screenshots/before-edited.png)、[刷新后](screenshots/before-refreshed.png) |
| `ui run input-drafts --target native` 修复后 | 0 | 同一阶段草稿保留，仍可保存。回车提交刷新侧栏，编辑后取消，切换目标和再次重开均回填各自已存值 | [日志](logs/after.log)、[刷新后](screenshots/native-input-drafts-1795601356318-bfbf4751-02-refreshed.png)、[重开](screenshots/native-input-drafts-1795601356318-bfbf4751-03-reopened.png) |
| `ui run model-settings --target native` | 0 | 清空、改名、保存，列表与 sidecar 公开快照均为「验证模型」 | [日志](logs/native-model-settings.log)、[快照](artifacts/model-snapshot.json)、[保存图](screenshots/native-model-settings-1795601389446-63e3ce49-03-model-saved.png) |
| `ui run chat-composer --target native` | 0 | 中文输入、软折行、到达高度上限、发送并收到模型回复，输入恢复为空 | [日志](logs/native-chat-composer.log)、[发送图](screenshots/native-chat-composer-1795601399427-febb9971-04-sent.png) |

实际逐张打开复核。重命名对话框的标题、遮罩、输入框、光标与按钮布局稳定。修复后的刷新图同时显示后台已安排事项、草稿完整、保存可用。模型表单保持两列和长地址独占一行。聊天输入增高时两侧按钮保持底部对齐，发送后回缩。详见[截图复核](artifacts/visual-review.json)。

## 模型设置和聊天的后台刷新验证

- 在真实 sidecar 持续运行时编辑模型名称。基线确实接受了键入、退格和粘贴，之后重复创建同一模型的原生名称输入，期望草稿值超时。代码中存量模型行虽然有稳定 ID，编辑器所在普通 JSX 条件分支仍使用快照中的模型对象求值。用 NSH `<If>` 保留当前编辑器，原生名称节点在同次编辑中保持原 ID。刷新后保留 `model-a中文粘贴`。使用中的默认模型仍拒绝保存，草稿保留。随后点取消、重开，读回「默认模型」。独立空闲场景正常保存，并读到公开模型快照。 [基线挂载](logs/model-before.txt) · [草稿截图](screenshots/model-draft-after-refresh.png) · [拦截与取消复验](logs/model-cancel.txt)
- 在小菜调用工具时键入 `chat-ab`，退格后粘贴「中文粘贴」。后台派发事项时保留 `chat-a中文粘贴`，切到隔离助手写另一份草稿，切回小菜原值保留，点发送后输入清空，实际 sidecar 快照里的发送文本和线程均正确。再切到隔离助手可取回其草稿。聊天输入节点在所查更新中保持同一身份。 [截图](screenshots/chat-draft-after-refresh.png) · [协议快照](artifacts/fields-protocol.jsonl)
- 用独立 Xvfb 和 IBus libpinyin，在名字末尾输入 `nihao`。组合文字和候选框经过派发更新仍可见。选候选 1 上屏「你好」，通过 X11 系统剪贴板 Ctrl+V 追加「粘贴」，保存后读到「输入法助手你好粘贴」。 [候选初始](screenshots/ime-preedit.png) · [刷新后候选](screenshots/ime-preedit-after-refresh.png) · [上屏及粘贴](screenshots/ime-pasted.png) · [原生操作](logs/ime.log) · [读回](artifacts/ime-protocol.jsonl)
- 通过 `GDK_BACKEND=wayland` 驱动实际 GTK/Wayland 窗口。派发进行时重命名仍显示后缀，回车保存并重开可见新名字。最终代码再次启动独立数据，读到已保存的名字，实测粘贴、键入、退格、Escape 取消和重开回填。一次模拟点击「取消」未成功，补验使用原生返回动作，X11 场景已覆盖按钮取消。Wayland 的系统输入法组合使用情况未检查。 [后台刷新](screenshots/wayland-after-refresh.png) · [输入](screenshots/wayland-edit.png) · [取消后重开](screenshots/wayland-reopen.png) · [最终 Wayland 日志](logs/wayland-recheck.log)

已打开原生输入截图核对占位、光标、内容、保存状态和背景进度。正式安装与正式数据未参与本次操作。

## 最终检查

最终源码指纹为 `60d309834967ce0b6d7251203051e4c314fb84041998965aeb6fa9ace23efb49`。在同一 verify 实例重新运行 `input-drafts`、`model-settings`、`chat-composer` 和 `work-flow` 四个原生场景，退出码均为 0。检查 15 张最终原生图并保存复核。

- `pnpm --silent verify check --run 91361a4c73e52de0` 退出码 0，9/9 项通过，Agent 106/106，桌面 93/93。 [检查 JSON](artifacts/check.json) · [Agent 日志](logs/agent-test.log) · [桌面日志](logs/ui-test.log) · [CLI 日志](logs/control-test.log)
- `evidence report` 返回 `status: passed`、`visualStatus: passed`、`fresh: true`，通过后停止隔离实例。 [最终报告](artifacts/evidence-report.json) · [最终截图复核](artifacts/visual-review-final.json) · [停止结果](artifacts/env-stop.json)
