# 长聊天回到底部

2026-11-27，在 Ubuntu x86_64 的私有 Xvfb 显示上验证。NSH 0.4.0（e626a8d），GTK/X11，Cairo，窗口 1280 × 800，截图 1270 × 790。正式入口使用 Bubblewrap、独立 SQLite 和本地模型替身。滚动专项使用 `FixtureApp.tsx`，为小菜准备 120 条合成消息，初始载入最近 40 条，另一个 Bot 只有一条消息。小菜最初的图片样例在该副本中换成文字。专项副本给 `onScroll` 添加只记录原生偏移、内容高度和视口高度的日志。

## 改动

聊天面板用原生消息 `Scroll` 的剩余滚动距离控制按钮。处于底部时保留现有重排跟随逻辑；阅读历史时保留滚动位置，直至手动到底或点击按钮。点击会清除未完成的前插滚动锚点并调用当前消息区的 `scrollToEnd`。按钮使用现有 `IconButton` 和 `chevronDown`，无障碍名和悬停提示均为「回到底部」。36 pt 圆形控件绝对定位在消息视口底部，只在自己的范围内接收点击。[实现](../../../../apps/desktop/ui/features/chat/ChatPane.tsx) · [功能地图](../../../../references/features/chat.md)

已核对并行的远端历史打开、关闭及「加载更多」路径，以及 Linux 拖选和 macOS 复制的改动范围。本次产品代码只改 `ChatPane.tsx`，分页协议、消息链接、原生文本选择和输入框组件由各自的既有实现处理。[多机历史](../../../../references/features/multi-machine.md) · [拖选修复](../../2026-11-25/223500-selection-scroll/report.md) · [macOS 复制修复](../000100-macos-copy/report.md)

## 原生实测

表中的数值单位为 pt。专项复用生产聊天面板，鼠标动作、键入及读取系统剪贴板均限制在专用 X11 显示；连续滚动通过 NSH Linux 测试宿主逐帧发送触控板平滑滚动事件。[逐步状态与像素](artifacts/native-observations.json) · [滚动事件](logs/positions.log) · [NSH 输入实现](../../../../vendor/nsh-platform-linux/src/agent.rs)

| 操作 | 观察结果 |
| --- | --- |
| 在长会话末尾向上滚动五格 | 原偏移 1614，内容高 2328，视口高 714。滚到 1214.57 后出现居中箭头，输入框保持原位。[初始](screenshots/01-bottom.png) · [上滚](screenshots/02-up.png) |
| 阅读历史时收到回复 1 | 偏移保持 1214.57。正文中央 944 × 594 px 区域逐像素相同。[收到消息时](screenshots/07-history.png) |
| 在真实指针下点击一次 | 新内容高 2382，偏移 1668，恰为 `2382 − 714`。最新回复 1 出现在底部，按钮隐藏。[回底](screenshots/08-return.png) |
| 底部收到回复 2 | 消息区再增高 54，自动跟到 `2436 − 714 = 1722`。[新回复](screenshots/09-follow.png) |
| 平滑上移、手动滚到底 | 上移 70 后箭头可见，滚轮回到 1722 后隐藏。[平滑滚动](screenshots/11-smooth.png) · [手动到底](screenshots/12-manual.png) |
| 点击顶部「加载更多」 | 插入历史后内容高度和偏移都增加 2360。相同历史消息保持原来的屏幕位置，回底按钮仍可用。[加载前](screenshots/13-top.png) · [加载后](screenshots/14-loaded.png) |
| 输入焦点、选区和切换会话 | 在 `keep draft` 中选中 `draft`，上滚、刷新、回底后直接按 `X`，得到 `keep X`。短会话中按钮隐藏，草稿为空；在该会话输入独立草稿后切回小菜，输入框恢复 `keep X`，消息区回到底部。[替换选区](screenshots/10-focus.png) · [短会话](screenshots/15-short.png) · [切回](screenshots/16-switched.png) |
| 在消息中拖选、刷新并移到边缘 | 在正文内按住时偏移稳定在 1244。刷新后松开复制，X11 剪贴板读回 `iaocai 第 106 条消`。第二次拖至顶部边缘时原生逐帧向上滚动直到 0。[选中](screenshots/18-held.png) · [刷新后](screenshots/19-selected-refresh.png) · [边缘](screenshots/20-edge.png) · [剪贴板](logs/selection-pointer.log) |

## 悬停与命中

按钮静止底色为 `(255,255,255)`。进入按钮、后台快照刷新和在命中区内移动时，取样点均为 `(246,246,245)`；越过边界后恢复白色。另一轮持续悬停期间推送 12 次完整快照，原生 trace 中对应 12 次提交、每次 0 个挂载操作。固定位置的 203 次 X11 屏幕取样均为 `(246,246,245)`。逐帧检查和节点统计见附件。[悬停取样](logs/hover-samples.log) · [节点记录](logs/hover-trace.log.gz) · [主流程 trace](logs/chat-trace.log.gz)

## 正式入口与检查范围

正式入口的 `chat-send --target native` 已通过。从空会话输入「你好，验证一下」，发送后显示 `DEEPBOT_VERIFY_OK`，两张原生图中都没有回底按钮。隔离实例 `e71c04c71f2c8fea` 的源码指纹为 `2734af2dbdae422b9d24536626afee63b1fc5eb1a842f14f24f82afd3763ebcb`，与当时的共享工作区快照相同。产品文件 `ChatPane.tsx` 的 SHA-256 为 `8ba5ba3de3f9e8f91a63a63aa31c294c0dfc6fce7d35d603dbae69ed10e3e165`。原生专项另在同一源码的私有显示副本执行。[正式入口结果](artifacts/acceptance-chat.json) · [两张原生图的复核](artifacts/review-saved.json) · [场景日志](logs/entry.log) · [实例快照](artifacts/snapshot.json)

同一源码首轮全量检查为 8/9。桌面 123/123、Agent 138/138，失败项为控制 CLI 的隔离服务关闭用例，`env stop` 未返回断言所需的 `result.stopped`。单独重跑控制 CLI 后 16/16 通过。[首轮全量结果](artifacts/acceptance-check.json) · [失败日志](logs/control-first.log) · [独立复测](artifacts/control-retry.json)

最终在同一固定源码上运行 `pnpm --silent verify check --run e71c04c71f2c8fea`，退出码 0，9/9 项通过。桌面 123/123、Agent 138/138、控制 CLI 16/16、规则 3/3。验收汇总为 `passed`，`fresh: true`，视觉复核为 `passed`，隔离实例已停止。[完整检查](artifacts/check-final.json) · [验收汇总](artifacts/evidence-report.json) · [停止记录](artifacts/stopped.json)

实测覆盖 Linux GTK/X11 原生窗口、X11 滚轮和 NSH 平滑事件。实体触控板、Wayland、macOS、Windows 和实际跨机器网络本轮未实测。全部图形操作均在私有显示中进行。
