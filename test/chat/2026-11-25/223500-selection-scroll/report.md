# 聊天回复拖选时视口跳顶

- 时间与时区：2026-11-25 PST
- 目标：拖选聊天回复文字时视口不再滚到最上面，选区连续、复制正确，正常滚动和刷新规则不变
- 代码：基线 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa` 加共享工作树中的并行改动。本次只改 [scroll.rs](../../../../vendor/nsh-platform-linux/src/scroll.rs)、[MessageBubble.tsx](../../../../apps/desktop/ui/features/chat/MessageBubble.tsx) 和文档
- 环境：Ubuntu 26.04.1、NSH 0.4.0 (e626a8d)、GTK 4.22.4、X11/Cairo。私有 Xvfb 1440×900，窗口 1280×800，截图 1270×790。真实 X11 指针和键盘（xdotool）只作用于私有显示
- 数据：`FixtureApp.tsx` 加合成历史（12 轮问答和一条五段长回复，含加粗与链接），右侧信息栏打开。正式入口用 verify 实例 `1281af022b1f56a4`，源码指纹 `84abab8b…2b82`
- 总结论：通过

## 触发路径与根因

两个原因叠加，都已用修复前后同一脚本对照。

1. **焦点「滚入视野」把整段对话拉到顶部（跳顶）**。聊天列表是一个 `<View selectable>`，整段对话共用一个选区。拖选或双击产生选区时，NSH Linux 后端的 `selectable_view::apply` 会对这个选区视图 `grab_focus()`，让它接收 Ctrl+C。窗口的焦点变化又触发 `scroll::reveal`，它把新焦点视图滚进视野，放不下时让顶端优先显示。这个视图有整段对话那么高，于是动画滚到对话开头。指针仍按着，选区随之延伸到旧消息里。焦点离开选区（例如点过输入框）后，下一次拖选又会触发。修复：[`reveals_on_focus`](../../../../vendor/nsh-platform-linux/src/scroll.rs) 在获得焦点的正是选区视图时跳过滚入视野。其它聚焦（包括选区里的输入控件）照常滚入视野，边缘自动滚动不受影响。补丁说明见 [DEEPBOT-PATCH.md](../../../../vendor/nsh-platform-linux/DEEPBOT-PATCH.md#selection-focus-does-not-scroll)。
2. **后台刷新重建气泡文字（选区丢失）**。每个快照都会给气泡传入新的消息对象。`MessageBubble` 在读取消息对象的 JSX 三元表达式里构造 `MarkdownText`，因此任何刷新（事项进度 `work.updated`、其它消息更新、思考状态）都会删除并重建所有 Bot 气泡的文字节点。修复前，一次 `work.updated` 有 117 个 Create 和 117 个 Delete，按住的选区随之消失。修复按 [后台刷新与交互状态](../../../../design/layout.md#后台刷新与交互状态) 改用 `computed` 布尔值加 `<If>`，修复后同一刷新只有 6 个 Create 和 6 个 Delete，来自信息栏的事项行。 [节点变动统计](artifacts/split-node-churn.txt)

排除项：滚动锚定（`ChatPane` 的 `followBottom`）在拖选过程中没有触发跳动，新增思考状态时仍按原规则贴底。悬停按钮是按行挂载的，不是跳顶的原因。修复后刷新时也不再重建「更多」按钮。

## 原生对照

| 场景 | 修复前 | 修复后 |
| --- | --- | --- |
| 底部长回复，从第二段拖到第三段（经过加粗和链接）并按住 | 拖动中视口跳到对话开头，选区为第 3 轮到长回复第一段 [截图](screenshots/before-drag-02-mid-drag.png) · [剪贴板](artifacts/before-drag-drag-clipboard.txt) | 视口不动，选区为第二、三段 [截图](screenshots/after-drag-03-holding.png) · [剪贴板](artifacts/after-drag-drag-clipboard.txt) |
| 按住时依次推送事项进度、改写历史消息、思考状态 | 第一次刷新后选区高亮像素从 2680 降为 0，复制为空 [截图](screenshots/before-split-03-after-work-update.png) | 七张截图的高亮像素均为 5233，松开后复制出原两段 [截图](screenshots/after-split-05-after-typing.png) · [剪贴板](artifacts/after-split-hold-clipboard.txt) |
| 先在输入框打草稿，再双击长回复中的一个字 | 跳到对话开头，选中「第」 [截图](screenshots/before-regression-05-dblclicked.png) | 视口不动，选中「一」 [截图](screenshots/after-regression-05-dblclicked.png) · [主选区](artifacts/after-regression-e-primary.txt) |

左列为修复前，右列为修复后。从上到下依次为拖选中、事项刷新后和双击后。 [对照拼图](screenshots/compare-before-after.png)

## 回归

全部来自 [after-regression](logs/after-regression-trace.log)，使用真实指针操作。

- 输入框草稿：拖选和刷新期间及流程结束时均为 `draft keep 123`。
- 边缘连续滚动：从第四段拖到顶部边缘并停留时，视口连续上移，选区从第 10 轮连续覆盖到第四段。拖回列表内部后停止滚动。 [滚动中](screenshots/after-regression-07a-autoscrolling.png) · [停止后](screenshots/after-regression-07b-after-autoscroll.png)
- 手动滚动：点空白处清除选区，滚轮到底部后再向上滚动。 [到底](screenshots/after-regression-09-wheel-end.png) · [上滚](screenshots/after-regression-10-wheel-up.png)
- 新消息跟随：阅读历史时到达的 NEW-1 不改变视口。回到底部后，NEW-2 自动跟随显示。 [阅读中](screenshots/after-regression-11-new-while-reading.png) · [跟随](screenshots/after-regression-12-new-follows.png)
- 悬停：刷新期间指针所在气泡的「回复」和「更多」始终显示。 [截图](screenshots/after-split-05-after-typing.png)
- 正式入口 `chat-send --target native`：发送并收到回复，自己的气泡和 Bot 的 Markdown 气泡显示正常。 [已输入](screenshots/native-chat-send-1795679022074-6a620675-01-typed.png) · [已回复](screenshots/native-chat-send-1795679022074-6a620675-02-replied.png)

## 代码检查

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml scroll::tests`（私有 Xvfb） | 0 | 2/2。新用例在去掉判断后失败，断言为「the selection area's focus moved its scroll view」 |
| `pnpm --silent verify ui run chat-send --target native --run 1281af022b1f56a4` | 0 | 通过 [JSON](artifacts/chat-send-native.json) |
| `pnpm --silent verify check --run 1281af022b1f56a4` | 0 | 9/9 passed [JSON](artifacts/check.json) |
| `pnpm --silent verify check`（文档和报告写完后再次全量） | 0 | 9/9 passed [JSON](artifacts/check-final.json) |
| `pnpm --silent verify evidence report --run 1281af022b1f56a4` | 0 | `status: passed`，`visualStatus: passed` [JSON](artifacts/evidence-report.json) · [复核](artifacts/review-save-input.json) |

## 复验

在仓库根目录设置 `DEEPBOT_VERIFY_XVFB` 指向 Xvfb，再运行 `bash <本目录>/scripts/run-native.sh <阶段> <步骤脚本> <指针脚本>`。三组参数如下：

- `drag.js` 和 `drag-driver.sh`：拖选复现
- `refresh-split.js` 和 `hold-driver.sh`：按住期间逐项刷新
- `regression.js` 和 `regression-driver.sh`：草稿、双击、边缘滚动、滚轮和新消息

历史数据在 [history.js](scripts/history.js)。高亮像素用 [count-highlight.py](scripts/count-highlight.py) 统计。修复前数据通过在原位临时恢复两个源文件的 HEAD 版本运行，运行后已还原，并用 `git diff --stat` 确认。

## 未验证项

- Wayland、macOS 和 Windows 宿主未测。补丁只改 Linux GTK 后端，`MessageBubble` 的改动适用于所有平台。
- 流式回复正在更新的那条消息，其正文确实改变时，选区按 NSH 文字节点的更新规则处理。本次未覆盖。
- 原生对照的最后一轮运行之后，scroll.rs 只新增了 Rust 测试并执行了 rustfmt，生产逻辑没有变化。verify 实例在这些修改之后启动。
- 未在用户正在使用的桌面窗口上操作，也未安装或发布。
