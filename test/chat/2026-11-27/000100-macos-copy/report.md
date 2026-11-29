# Mac 助手回复选区复制

2026-11-27，Ubuntu x86_64，NSH 0.4.0，macOS 15.5 SDK，交叉目标 `aarch64-apple-darwin`，最低 macOS 14。候选版本取本地发出的 `1.0.0-20261126.221609`。用户实际安装版本未经设备核对。T3 环境列表为空，本次未连接用户桌面，也未安装、发布或发送产物。

## 断点与改动

候选包的 `ChatPane` 将各条消息放在同一个可选择的 View 里；`MarkdownText` 渲染为 TextView，NSH 用 `SelectionModel` 保存跨文字节点的选区。AppKit 默认 Edit 菜单含 Copy、Cut、Paste。Copy 以空 target 发送 `copy:`，由窗口当前第一响应者接收。[聊天入口](../../../../apps/desktop/ui/features/chat/ChatPane.tsx) · [Edit 菜单](../../../../vendor/nsh-platform-macos/src/app.rs#L830)

`ViewObj::accepts_first_responder` 在输入框编辑期间拒绝鼠标按下引起的焦点转移。选中回复能更新 `area_range` 并画出高亮，但旧 `input::finish` 在选择完成时只取消气泡点击。上一次编辑的 `NSTextView` 仍可能接收 ⌘C，复制自己的选区或保留旧剪贴板。选区实际属于根视图持有的 Surface；其 `copy:` 原已能从选区生成可见字符串并写入 `NSPasteboardTypeString`。[焦点判断及 Copy action](../../../../vendor/nsh-platform-macos/src/view.rs#L537) · [选区转文字及写系统剪贴板](../../../../vendor/nsh-platform-macos/src/text.rs#L2031)

修复在完成拖选、双击或 Shift 扩选时检查非空选区。手势已取消、空选区、单击或根已持有焦点时沿用原路径。其余情况复用原生 `to_root`，释放编辑器并让根视图接收 Edit 命令。单文本和容器选区共用此入口。点击输入框后仍由编辑器处理拷贝、剪切和粘贴。[手势结束](../../../../vendor/nsh-platform-macos/src/input.rs#L1522) · [选区判定](../../../../vendor/nsh-platform-macos/src/text.rs#L1842) · [焦点交接](../../../../vendor/nsh-platform-macos/src/text_input.rs#L2113)

`work:tool:16809` 的实时状态无法从 T3 按事项号检出。仓内对应复盘列出 `vendor/nsh-platform-linux/src/scroll.rs`、`MessageBubble.tsx` 和文档；工作树里前两项均有现存改动。本次只增补 macOS 后端、Cargo 补丁配置、隔离构建的源码清单和验证资料。未改聊天 TSX 或 Linux 后端。[拖选跳顶部复盘](../../2026-11-25/223500-selection-scroll/report.md) · [Cargo 配置](../../../../.cargo/config.toml) · [隔离构建清单](../../../../tools/control/isolation.mjs#L90)

## 本地修复包

使用候选包冻结源码、生产 Agent 和 Darwin arm64 Node，在独立目录校验原源码清单，加入上述 Cargo 配置和 vendored crate，用 `nsh package apps/desktop --target macos --app-version 1.0.0-20261127.000100 --build 20261127` 交叉构建，再用仓内 `package-local-macos.py` 组装、签名并读回镜像。新旧两包 `bundle.nshc` 的 SHA-256 均为 `29667105f2ffefa94d4a1fe5e3861227b0e2350d9c0b5c364285b68ce9c18a88`。

从两份 DMG 分别提取 `Contents/MacOS/DeepBot` 并检查 Mach-O。旧锁文件指向 crates.io 的 NSH macOS 0.4.0；新 runner 的 rustc dep-info 指向本地补丁，成品反汇编在 `input::finish` 中包含 `bl text_input::to_root`。校验通过 13,749 个主程序代码页、12,403 项资源封印及 Node 原始签名和字节。DMG SHA-256 为 `b753c228780967d1d7eeb1b3cd555284c1d678fcf0c37ec02e7b7070915f1bfd`。[本地 DMG](../../../../dist/macos-copy-20261127.000100/DeepBot-1.0.0-20261127.000100-macos-arm64.dmg) · [新旧镜像读回与指令](artifacts/runner.txt) · [构建](artifacts/nsh-package.log) · [打包验证](artifacts/dmg.log)

## 复制闭环

Linux 私有 Xvfb 中加载实际 `MessageBubble`、Markdown 和输入框，用受控协议注入两段合成 Bot 回复。每次先选中输入框内的 `draft` 并用真实 Ctrl+C 将其放入系统剪贴板，再拖选回复、Ctrl+C、回到输入框、Ctrl+V。`xclip` 独立读取 X11 CLIPBOARD，并与输入框值逐字对照。[脚本](native-copy.js) · [私有显示键盘驱动](linux-copy.py) · [逐项实测](artifacts/linux-native.log)

| 场景 | 实际值或结果 |
| --- | --- |
| 第一段选后半 | 剪贴板和粘贴值均为 `春夏秋冬`。 |
| 跨段选至第二段末尾，经过加粗文字 | 两行分别为 `春夏秋冬` 和 `春夏秋冬甲乙丙丁`，中间恰有一个换行。[选区高亮](artifacts/linux-cross-selection.png) |
| 输入框 Ctrl+A/X/V | 剪切后为空，粘贴还原两行。 |
| 输入框 Ctrl+C/V | 清空后粘贴还原 `editor copy`。 |
| 现有「更多 → 复制」 | 使用同基线 Linux 发行 runner、独立测试数据和合成协议 peer 实点 GTK 系统菜单，再粘贴进输入框并全选剪切读回。两次均为整条 Markdown 原文，含空行及 `**秋冬**`。[系统剪贴板读回](artifacts/linux-menu.log) · [输入框粘贴](artifacts/linux-menu-paste.png) |

Linux NSH 测试宿主对 `app.keyboard.press` 只模拟部分按键，`Clipboard.writeText` 也使用测试剪贴板。以上 Linux 选区和输入框使用 X11 真按键，按钮的系统读回另用普通发行 runner。首次正式 `chat-send` 在模型回复的 12 秒等待处超时；重载实例后原场景通过，出现 Bot 回复 `DEEPBOT_VERIFY_OK`。[场景 JSON](artifacts/chat-send.json) · [场景日志](artifacts/chat-send.log)

## 项目检查与设备边界

共享工作树实例 `50ca224d5f5100c2` 的源码指纹为 `64b30c6872a6f5cbe52a758034de267e5f18135d44c29c20c31b2a8dc87944b8`。`verify check` 退出 1，8/9 通过，桌面测试 122/122 通过。失败项为并行 T3 夹具 `FixtureApp.tsx:401` 向可选 `localPort` 显式传入 `undefined`，触发 TS2375；此行和协议变更未进入修复包。检查期间共享树另有 Agent 源码更新，这轮报告状态为 `stale`。[共享树检查](artifacts/check.json) · [类型诊断](artifacts/workspace-ui-types.log) · [共享树汇总](artifacts/workspace-evidence.json)

修复包的冻结源码另起 verify 实例 `ef0781fbc6ac260f`，`pnpm --silent verify check --run ef0781fbc6ac260f` 退出 0，9/9 项通过，其中 Agent 136/136、桌面 122/122。Linux 原生 `chat-send` 和截图复核通过，`evidence report` 为 `passed`、`fresh: true`，两个隔离 verify 实例均已停止。验证工具使用共享树中的隔离清单，打包时的 Agent 和桌面源码经原清单核对。Linux 复制专项使用私有 Xvfb，系统菜单专项使用同基线 Linux 发行 runner。[冻结源码实例](artifacts/frozen-env.json) · [冻结源码场景](artifacts/frozen-chat-send.json) · [冻结源码检查](artifacts/frozen-check.json) · [冻结源码验收汇总](artifacts/evidence-report.json)

macOS 原生鼠标、第一响应者的运行时变化、⌘C/⌘X/⌘V、系统剪贴板及 Gatekeeper 均未实机验证，Windows 与 Wayland 未重跑。具备独立图形会话的 Mac 可在修复前后 checkout 的 `apps/desktop` 下分别执行 `nsh test --target macos FixtureApp.tsx < /path/to/native-copy.js`，核对同一组选区和粘贴断言。测试中会使用该隔离会话的剪贴板。
