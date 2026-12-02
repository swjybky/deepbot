# 聊天中的本机路径查看

2026-11-29 22:26–22:46（PST），在 Ubuntu 26.04.1 x86_64、NSH 0.4.0 (e626a8d)、GTK 4.22.4 的原生桌面验收。私有 X11 显示为 1440 × 900，应用窗口内容为 1270 × 790，字体为 Noto Sans CJK SC。系统应用为 Nautilus 50.2.2 和 File Roller 44.6。

## 复现与范围

基准提交为 `bef792c53bd096b62d49d03062ad3035e3607890`，主工作树含既有改动。使用发布任务给出的标题和实际绝对路径构建验收消息，将它写入独立 SQLite 并追加 40 条后续消息。打开正式 `App.tsx`，在聊天顶部点「加载更多」，由真实 Node sidecar 从归档页读回消息。交付目录以原绝对路径只读挂载。两轮的重放数据均记录了消息 ID、工作区和授权目录。 [修改前重放数据](artifacts/replay-before.json) · [修改后重放数据](artifacts/replay-after.json) · [隔离重放脚本](artifacts/replay-scripts/launch.mjs)

修改前的 verify 实例为 `f0924bddc48ba87e`，源码指纹为 `28d360a496bba898ce46bb8f7dff2cd12c6df37774b508a043a6b36e8a6d0ccd`。Bot 文件开关开启，已连接目录为空。内嵌图、文件定位均被目录策略拦下，安装包预览报 UTF-8 错误，目录预览报「只能读取普通文件」。 [修改前协议](logs/protocol-before.jsonl)

桌面系统打开和定位从历史 Bot 回复重解析真实 Markdown 目标，再用系统账号的只读文件检查交给默认应用。受支持的文件沿用内置预览，打开目录或不支持预览的常规文件由本机桌面接手。聊天正文的直接图片引用通过同一来源校验和系统读取权限。资料库产物、另一个 Markdown 文档引用的图片、Bot 工具、远端和跨账号的访问按原有策略执行。历史消息可直接从归档加载。 [后端打开入口](../../../../packages/agent/src/runtime/app.ts) · [预览来源](../../../../packages/agent/src/runtime/preview-source.ts) · [桌面预览](../../../../apps/desktop/ui/state/file-preview.ts) · [聊天功能地图](../../../../references/features/chat.md)

## 原生交互与截图

修改后的隔离回放将 Bot 文件开关关闭，已连接目录为空，使用真实发布文件和现有系统查看器。Linux 安装包采用本机同样的 Nautilus MIME 关联。直接用 GIO 打开会唤出目标目录选择器，DeepBot 的查看操作改由已安装的归档管理器完成。隔离实例内的文件类型关联前后读回一致。各个原生截图已逐张打开核对。 [GIO 直接打开对照](screenshots/before/05-nautilus-extraction-chooser.png) · [文件类型关联](artifacts/archive-association.txt) · [修改后协议](logs/protocol-after.jsonl) · [系统窗口、路径和选中项读回](artifacts/native-result.json)

| 操作 | 修改前 | 修改后可观察结果 |
| --- | --- | --- |
| 点击聊天里的 Linux 安装包 | UTF-8 预览失败。 [原生图](screenshots/before/03-archive-preview-error.png) | File Roller 显示 `DeepBot-1.3.3-linux-x64.tar.gz [read only]`，可看到压缩包内容。 [原生图](screenshots/after/08-archive-in-system-app.png) |
| 左键点击交付目录 | 预览报「只能读取普通文件」。 [原生图](screenshots/before/04-directory-preview-error.png) | Nautilus 地址栏和 D-Bus `OpenLocations` 均指向实际发布目录。 [原生图](screenshots/after/09-directory-in-nautilus.png) |
| 右键安装包并定位 | 顶部显示目录权限错误。 [原生图](screenshots/before/02-reveal-blocked.png) | 保留「打开链接」「复制链接地址」「在文件管理器中显示」的菜单顺序。Nautilus 选中 Linux 包，剪贴板读回同一绝对路径。 [菜单](screenshots/after/10-reveal-menu.png) · [选中状态](screenshots/after/11-selected-in-nautilus.png) |
| 打开 README |  | 预览中出现原文件标题和安装表，协议返回完整 4127 字节的 Markdown。 [原生图](screenshots/after/04-readme.png) |
| 查看聊天内嵌图并放大 | 图片位置显示目录权限错误和重试。 [原生图](screenshots/before/01-inline-image-blocked.png) | `evidence/screenshots/android-after-home.png` 在原位显示，点开大图后放大到 150%。 [聊天内嵌图](screenshots/after/01-inline-image.png) · [大图预览](screenshots/after/05-image-preview.png) |
| 点击系统禁止读取或不存在的路径 |  | `chmod 000` 样本显示「没有权限读取文件」，缺失路径显示「找不到文件」。两次均停在内置预览错误态。 [系统权限](screenshots/after/06-os-permission.png) · [缺失路径](screenshots/after/07-missing-file.png) |

README 和图片弹窗使用原有标题、关闭入口和居中内容。状态反馈出现在当前查看位置，系统打开成功后预览收起并回到原聊天。悬停地址和 README 预览分别收到三次 sidecar 快照，刷新前后图像逐字节一致。 [聊天布局](../../../../design/layout.md#对话区) · [弹窗](../../../../design/components/dialog.md) · [统一反馈](../../../../design/components/feedback.md) · [悬停刷新前](screenshots/after/02-hover-before.png) · [悬停刷新后](screenshots/after/03-hover-after.png) · [弹窗刷新后](screenshots/after/04b-readme-after-refresh.png) · [后台刷新记录](logs/refresh.jsonl) · [原生 trace](logs/native-after.log)

## 权限回归与检查

| 检查 | 完成标准与证据 |
| --- | --- |
| 原回复核验 | 归档消息的空格、编码和行列号链接可打开。回复中只出现在代码示例里的路径及非 Bot 回复均被拒绝。重复请求只交接一次。 [Agent 日志](logs/agent-test.log) |
| 后台工具与资料库 | 按既有规则校验写入、编辑、产物登记和读取。目录外产物及 Markdown 文档中的目录外图像回归通过。 [Agent 日志](logs/agent-test.log) |
| 同账号远端与跨账号共享 | 真实两个 sidecar 验证远端目录外文件和图片被拒，共享账号仍可预览原授权文件。远端和受邀者无法调用桌面系统打开或定位。 [Coordinator 日志](logs/coordinator-test.log) |
| 发布产物完整性 | 原交付目录只读挂载，原清单 7 项 SHA-256 全通过，README 与 Android 截图前后摘要一致。 [交付校验](artifacts/release-integrity.txt) |

## 检查结论

最终实例为 `99b8d20abb440236`，源码指纹为 `4316c9a7071454b67c3b46a6f6a9d4de9d357fe1960d9c0182eba0ac669a92c2`。归档消息回放及 `verify ui run chat-send --target native` 均退出 0。 `pnpm --silent verify check --run 99b8d20abb440236` 退出 0，18/18 项通过，包括 Agent 218/218、桌面 160/160、Coordinator 20/20。桌面日志无 `unknown class`。 `evidence report` 返回 `status: passed`、`fresh: true` 和 `visualStatus: passed`。 [实例](artifacts/final-env.json) · [归档回放退出码](artifacts/replay.exit) · [原生发送场景](artifacts/native-chat.json) · [全量检查](artifacts/final-check.json) · [证据报告](artifacts/evidence-report.json)

补充的 Web 冒烟在独立对照轮次未通过。现有的 `visible-results.ts` 使用了 NSH Web 宿主缺少的 `lifecycle` 导出，页面在载入时失败。系统窗口实测平台为 Linux GTK/X11，macOS 和 Windows 的系统窗口未实测。 [Web 截图](screenshots/web-smoke-failed.png) · [Web 日志](logs/web-smoke.log)
