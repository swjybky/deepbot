# 聊天回复链接与代码块复制

2026-11-27，Ubuntu x86_64，NSH 0.4.0（e626a8d），GTK/X11。专项交互运行在 Xvfb，加载 `apps/desktop/App.tsx` 和真实 `MessageBubble`，私有协议替身每 500 ms 推送新的消息快照。系统剪贴板由同一显示上的独立 `xclip` 进程读取，再与输入样本的 UTF-8 字节比较。另用 verify 沙箱中的真实 Agent 和本地模型运行原生 `chat-send`。这两组证据各自保留来源。

## 滚动缺陷及修复

历史截图中第 9 条地址在滚动后残留。恢复时先复用旧窗口，以相同窄窗布局补测。向下滚动能从第 8 条切到第 9 条，再滚到文字外时地址消失。进一步在两行之间移出并重新进入，再反向滚动，指针下已经是第 9 条链接，浮层却没有回来。GTK 只在上次指针命中文字节点时保留重查坐标，导致滚动区空白处进入的指针失去后续命中更新。[旧版反向滚动截图](artifacts/resumed/scroll-before/row9-return.png)

Linux 现在为位于滚动区内的指针保留坐标，每帧绘制后复用原生字形命中。Win32 在滚动后于绘制结束时重查一次。AppKit 接入已有的滚动后重新命中逻辑。三个后端的按字形命中和进入、离开事件共用 `vendor/link_pointer.rs`。NSH `TextView` 上报原始链接目标，应用在菜单打开时捕获该目标。正文、表格与代码块都经聊天原有 Markdown 组件渲染。Cargo 根配置将 vendored `nsh-base` 和平台后端用于生成的宿主，发布脚本从该仓库运行 `nsh package apps/desktop`。本轮验证到 Linux 原生宿主，未构建或安装发行包。[应用入口](../../../../apps/desktop/ui/features/chat/MessageBubble.tsx) · [链接处理](../../../../apps/desktop/ui/components/MarkdownLinks.tsx) · [Cargo 配置](../../../../.cargo/config.toml) · [验收源码摘要](artifacts/resumed/source-sha256.json)

720 × 580 的相同私有显示、相同缩放、同一脚本在修复前失败、修复后退出 0。固定指针位置为 `(440, 482)`。第 8 行滚到第 9 行、文字外、再反向回到第 9 行，浮层区域逐像素符合重新进入该位置的画面。原位右击，菜单在当前行打开，复制得到 `https://example.invalid/history/9`。[回归脚本](artifacts/resumed/scroll-hit.py) · [反向回到第 9 行](artifacts/resumed/fixed-scroll/row9-return.png) · [离开文字](artifacts/resumed/fixed-scroll/below-row10.png) · [滚动后的菜单](artifacts/resumed/fixed-scroll/row9-menu.png) · [剪贴板原文](artifacts/resumed/fixed-scroll/row9-clipboard.txt)

## 专项交互实测

| 操作 | 观察与证据 |
| --- | --- |
| 在窄窗悬停长地址，右击复制 | 气泡内标题保持原宽，浮层在窗口内单行省略。包含中文、`%E6…`、`%2F`、`%20`、查询串和 fragment 的完整目标读回 108 字节。[悬停](screenshots/narrow-link-hover.png) · [菜单](screenshots/narrow-link-menu.png) · [地址原文](artifacts/resumed/narrow-address.txt) |
| 相邻同名链接 | 正文相邻两段分别读回 108 字节外链与 42 字节本地地址，后者带 `:12:3`。表格相邻两段分别读回 39 字节外链与 21 字节本地地址。早期第二次复制误读前值，原始失败文件保留。复测在每次复制后关闭成功提示，再点击可见目标。[原失败读回](artifacts/adjacent-second.txt) · [复测字节数与 SHA-256](artifacts/resumed/fixed-native-checks.json) |
| 其他链接入口 | 粗体引用式链接、普通 URL、尖括号自动链接、标题、列表、脚注 `#footnote-my-note` 和有链接的图片均从右击菜单读回预期目标。脚注与图片含原生悬停截图。[逐项读回](artifacts/resumed/reopen-checks.json) · [脚注](screenshots/variant-footnote.png) · [图片](screenshots/variant-linked-image.png) |
| 静止悬停、边缘移动、离开再进入 | 修复后的正文和表格各连续采样 16 帧，浮层区域逐像素一致，分别跨快照 107–113 和 132–138；区内移动各 4 次，越界时消失、重入时恢复。代码按钮另采 18 帧。修复后的原生 trace 中连续 6 次刷新每次均为 0 个 mount item。[悬停测量](artifacts/resumed/fixed-native-checks.json) · [按钮测量](artifacts/resumed/fixed-open-code-checks.json) · [原生 trace](logs/fixed-trace.log) |
| 左击与右键「打开链接」 | 两种方式均把同一完整外链交给私有桌面的 HTTPS 接收器。两次打开本地链接均发出 `message.open-file`，携带正确消息 ID 与解码、去行列号的路径 `/tmp/交付 预览/report copy.md`。覆盖系统交接与协议边界；测试接收器和模拟文件不打开外网或真实用户文件。[实测记录](artifacts/resumed/fixed-open-code-checks.json) |
| 代码块右上角复制 | 长路径横滚后首段移出、`.dmg` 后缀可见，按钮留在右上角。复制读回完整 150 字节；多行块读回 41 字节，包括前导空格、制表符、空行和末行尾随空格。[初始](screenshots/fixed-12-code-start.png) · [滚到末尾](screenshots/fixed-13-code-end.png) · [长行原文](artifacts/resumed/scrolled-dmg.txt) · [多行原文](artifacts/resumed/multiline-spaces.txt) |
| 选区、普通正文右键、整条复制 | 输入框获焦后拖选含两个同名链接的可见文字，经过后台刷新，Ctrl+C 读回所选 30 字节。右击普通正文未出现链接菜单。「更多 → 复制」读回 712 字节，与整条 Markdown 一致。[选区](screenshots/fixed-14-refreshed-selection.png) · [正文右键](screenshots/15-prose-context.png) · [整条菜单](screenshots/16-whole-reply-menu.png) · [原文](artifacts/resumed/whole-reply.txt) |

## 项目检查取样

共享工作区在验收期间持续更新。较早的完整检查共 9 项，8 项通过，旧账本迁移在 Agent 独立测试中将缺失的集合传给 `BoardStore.saveWorkflow`。并行事项后来补上了空数组回退。本事项保留失败日志并重新冻结了包含该修复的源码。冻结时 verify 采集的源树摘要和工作区摘要逐字相同，17 个聊天实现、平台后端、配置和测试文件另外逐一比对了 SHA-256。[早期全量结果](artifacts/resumed/pre-fix-project-check.json) · [失败栈](logs/legacy-ledger-failure.log) · [最终取样摘要](artifacts/resumed/accepted-source.json) · [聊天源码清单](artifacts/resumed/source-sha256.json)

正式复验 runId 为 `cddf9736a79cd873`。为保护共享缓存，先尝试用独立挂载映射验证目录，本机限制嵌套用户命名空间。随后仅在临时验证副本内将 CLI 的 `store` 路径指向本任务私有目录，使用仓库已安装的依赖。因路径常量也计入 verify 源码摘要，运行时 sourceVersion 为 `4dc6ef571ef6034601627f35e18e4d136d0eefc214b106131efc24dc1542a1b7`。检查内容、断言和应用文件使用冻结版本。执行入口为 `pnpm --config.verify-deps-before-run=false --silent verify`，该 pnpm 选项跳过运行脚本前的依赖重装。[运行信息](artifacts/resumed/final-env.json)

`verify check --run cddf9736a79cd873` 退出 0，9/9 项通过。Agent 测试 138/138，桌面测试 124/124，控制 CLI 测试 18/18，规则测试 3/3。包括本地链接当前授权检查、历史分页与引用摘要、多机和现有聊天回归。`ui run chat-send --target native` 退出 0，显示已发送的用户消息与 `DEEPBOT_VERIFY_OK`。实际看图并保存复核后，`evidence report` 为 `passed`，`fresh: true`，`visualStatus: passed`，无缺项。该正式实例已停止。[全量检查 JSON](artifacts/resumed/verify-check.json) · [原生场景结果](artifacts/resumed/verify-native.json) · [场景截图](screenshots/native-chat-send-1795770682417-a6f69017-02-replied.png) · [Agent 快照摘要](artifacts/resumed/api-summary.json) · [验收报告 JSON](artifacts/resumed/evidence-report.json)

## 恢复现场与平台边界

上次 T3 退出记录为 `ENOSPC: no space left on device, write`。恢复首查根分区 `/dev/mapper/vgubuntu-root` 仅余 759 MiB，inode 使用率 16%。`/tmp` 另挂 tmpfs，余 9.3 GiB 和 24,876 个 inode；`/dev/shm` 余 31 GiB。项目的 `apps/desktop/target/debug` 为 39 GiB 的共享缓存，原私有宿主正从其中运行。本轮未清理缓存。根分区随后恢复到 100 GiB 以上可用。旧原生重构建日志还记录链接器 SIGBUS，旧全量命令返回 `CHECK_SOURCE_STALE`。这两项和 T3 写盘失败是分别观察到的结果。

隔离显示重建期间核对了 Xvfb PID 和归属。专项测试加载真实聊天入口，verify 场景使用自己的独立显示和数据。所有安装包、生产桌面与原有证据均保留。AppKit 的原生选区焦点与 `copy:` 行为仍走现有路径。本轮未实测 macOS、Windows 或 Wayland。Linux 上的 arm64 macOS 交叉检查在 `ring` 的 C 依赖阶段缺少可用的 Darwin SDK 头文件，未取得 macOS 编译通过证据。Windows 未安装 Rust 目标。
