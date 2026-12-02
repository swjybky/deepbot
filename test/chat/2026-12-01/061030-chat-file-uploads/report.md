# DeepBot 聊天普通文件上传和派单验收

- 日期为 2026-12-01，时区 America/Los_Angeles。基于 [Git HEAD](artifacts/source-head.txt) 和本轮含未提交改动的[源码指纹](artifacts/source-fingerprint.txt)。
- Linux 原生界面使用 NSH 0.4.0、GTK 4.22.4 和私有 Xvfb/Openbox，同一轮启动 Node sidecar、协调中继和隔离 T3 Code Nightly。两台逻辑主机有独立 DeepBot 数据目录、设备身份和主机锁，目标 DeepBot 与 T3 运行于独立挂载命名空间。桌面进程访问不到目标侧派单路径。
- 使用自建 HTML、ZIP、空 TXT 和 PNG，配合隔离 DeepBot 账号。前台和本地执行器使用脚本化模型响应，T3 通过真实连接器启动并持久化事项。T3 的模型传输使用测试适配器，在目标执行器进程内验证收到的路径。证据文件只包含测试数据。

## 业务验收

| 入口与操作 | 实际结果 | 证据 |
| --- | --- | --- |
| 本机 Bot 的同一条消息发送 HTML 和 PNG，再发起本机事项 | HTML 原样保存于本机 Bot `workspace/chat-attachments`。本机执行器收到本机绝对路径。前台模型输入含文件名和一张 PNG，测试 HTML 的内容标记未出现 | [接口、派单正文和哈希](artifacts/attachment-destinations.json) |
| 从本机发 ZIP 和空 TXT 到同账号的远端 Bot，再由远端 Bot 派单 | 中继转发给 Bot 归属设备，该设备落盘后确认收件。空文件保留 0 字节。归属电脑执行器收到两个目标电脑绝对路径 | [远端收件和执行器输入](artifacts/attachment-destinations.json) |
| 从本机 Bot 将 ZIP 派给远端 T3 | 配对环境匹配目标 DeepBot，目标确认落盘后 T3 启动。真实 T3 会话记录含目标绝对路径。目标执行器启动时校验 ZIP 为 536118 字节，SHA-256 为 `d1ec54f2b1e91852697e5ef96341650c855477cb8e017a023b488a5a99931143` | [T3 会话和文件路径](artifacts/attachment-destinations.json)、[目标执行器记录](logs/target-executor.jsonl) |
| 重新发送同一个 `requestId`、目标设备离线、来宾权限及 Android 中继 | 同请求只产生一条消息。在线目标收到分片后确认完整文件。目标离线时派单记录为失败，T3 启动次数为 0。受邀者可在获准会话发附件，派单存储接口只对同账号电脑开放。Android 同账号经中继发送普通文件和图片均到达归属端 | [自动回归 7/7](logs/attachment-regressions.log) |

本轮读取 SHA-256 属于验收脚本和执行器的明确操作。聊天上传按字节保存，前台 Bot 只有文件元数据，派单才添加执行端路径。一般附件每条最多 5 个、合计 20 MiB。远端 T3 需要目标电脑的 DeepBot 同账号在线，且配对至对应的 T3 环境。

第一次 T3 启动时，隔离项目缺少默认模型。给隔离项目补齐模型引用后复跑，实际事项进入 T3 时间线，目标执行器成功读取同一 SHA-256 的文件。[首次接口日志](logs/api-upload.log)、[复跑日志](logs/api-t3-retry.log)

## Linux 原生交互

真实入口由 `nsh test --target linux` 打开桌面 `App.tsx`。在隔离 X11 会话通过键鼠选择自建样本，GTK 使用原生对话框。该会话设置 `GDK_DEBUG=no-portals`，因为私有会话的 portal 未提供 FileChooser 接口。原生验证 1/1 通过，三次带「原生」标记的发送关联实际 `desktop-*` 请求、Bot 记录、执行器正文和落盘校验。远端 Bot 的会话回读保留了名称、大小和校验摘要，目标挂载中的原字节与上传样本一致。[原生点测日志](logs/native-upload.log)、[选文件记录](logs/native-selections.log)、[三次原生发送证据](artifacts/native-attachment-destinations.json)

| 操作 | 原生观察 | 截图 |
| --- | --- | --- |
| 添加 HTML 和临时 TXT，再移除 TXT | 拟发送的附件只剩 HTML 文件名，后续消息和派单都只有保留的文件 | [移除后草稿](screenshots/00-file-draft.png) |
| 添加 PNG、输入文字并发送给本机 Bot | PNG 正常预览及发送，HTML 同条消息显示为文件名，未生成内容预览 | [图文混发草稿](screenshots/01-local-draft.png)、[本机已发送](screenshots/02-local-sent.png) |
| 在本机 Bot 对话发送 ZIP，派给隔离 T3 | 聊天显示 ZIP 文件名和远端 T3 派单回执 | [远端 T3 聊天回执](screenshots/03-remote-executor.png) |
| 切换到远端 Bot，提交 ZIP 和空 TXT | 两个文件均出现在远端记录，收到「已发起『远端 Bot 派单』」 | [远端草稿](screenshots/04-remote-draft.png)、[主截图](screenshots/05-main.png) |

在同一窗口里保留文字和 HTML 草稿，鼠标悬停于移除按钮，同时用真实 sidecar 推送四个新快照。输入和附件保留，刷新前后两张图一致。`--trace` 在该区间显示无节点挂载，切到远端再切回仍能恢复草稿和移除文件。相关截图已人工打开复核。[刷新前](screenshots/refresh-before.png)、[刷新后](screenshots/refresh-after.png)、[快照记录](artifacts/native-refresh-snapshots.jsonl)、[原生 trace](logs/native-refresh-trace.log)

![Linux 原生窗口中远端 Bot 收到 ZIP 和空文件并发起派单](screenshots/05-main.png)

## 全仓检查

`pnpm --silent verify check` 的最终共享轮次 `6dc656353c0f8f69` 退出 0，18/18 通过。核对了原始结果中的源码指纹与当前主工作树一致。桌面 162/162 通过。[最终原始 JSON](artifacts/verify-check.json)、[最终退出码](artifacts/verify-check.exit)

首轮 `c8a966f157efca4f` 为 17/18，失败在旧图片回归用例。用例更新为通过「添加图片」打开图片选择器后，聚焦回归和全仓复跑都通过。[首轮原始 JSON](artifacts/verify-check-first.json)、[聚焦用例](logs/legacy-image-regression.log)

同源的 `verify ui run chat-composer --target native` 通过，四张原生图显示输入框从单行换行并增长到上限，发送后复位，操作按钮全程可见。`evidence report` 的 `status` 和 `visualStatus` 均为 `passed`，`fresh` 为 `true`。[输入框截图](screenshots/standard-composer/)、[聚合报告 JSON](artifacts/verify-evidence-report.json)

## 验证边界

Android 的中继场景和 Java 宿主编译已通过。原生系统选文件交互覆盖 Linux，Android、macOS、Windows 的原生选择器和第二台物理主机尚未实测。[Android 宿主编译日志](logs/android-host-javac.log)
