# Android 与电脑共用账号和中继

Android 1.1.0 已在 Android 15 模拟器上从旧配对版覆盖升级。手机用账号口令登录，发现两台同账号电脑，在指定电脑创建 Bot 并收发消息。第三个 Linux 原生桌面能在设备列表看到这部手机，也能打开同一个会话。全量检查 9/9，原生截图复核及 `evidence report` 均为 `passed`。[安装包](../../../../dist/mobile/DeepBot-Android.apk) · [配套源码](../../../../dist/mobile/DeepBot-Android-source.zip) · [检查结果](artifacts/verify-report.json)

![旧版覆盖升级后的手机登录页，以及 Linux 桌面同账号设备列表中的在线手机](screenshots/login-and-devices.png)

## 环境

- 2026-11-27，America/Los_Angeles。Git 基线为 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`，使用本次工作区的 Android、桌面、Agent 和协调服务源码。APK 与源文件归档的 SHA-256 在包清单中。[包清单](artifacts/package.json)
- 运行编号为 `f04af78c2a2c232d`。桌面校验源码指纹为 `6dca95c6ce79aee846a75d98e0d5ad267d11ffb8578b2fe91c5c7897f1e8be8d`。Linux x86_64，NSH 0.4.0，X11/Xvfb，桌面原图 1270×790。项目 CLI 的浏览器场景使用本地固定回复模型。[环境](artifacts/verify-env.json) · [协议快照](artifacts/verify-snapshot.json)
- 同一轮独立的 Android 验收使用 x86_64 Android 15、1080×2400 像素、ADB 点击和系统输入法。协调服务、本地模型和三套电脑数据均为隔离实例。手机通过 ADB 端口转发连接同一个中继。真实对话使用 Bonsai 27B 模型及其图片投影，Bot 的账本位于归属电脑。[归属电脑账本与实测记录](artifacts/android-acceptance.json)

## 复现与结果

| 操作 | 观察结果与证据 |
| --- | --- |
| 在已经配对的安装上执行 `adb install -r`，用原账号登录 | 登录表单自动带入服务地址和邮箱。错误口令会在原表单提示，修正后出现两台电脑的 Bot。设备目录只有一个 Android 身份，退出后复登沿用同一编号。[升级登录](screenshots/login.png) · [错误口令](screenshots/login-error.png) · [手机设备列表](screenshots/devices.png) |
| 手机点「＋」，在「旅行电脑」创建 Relay Atlas 后发送问题 | 归属电脑创建 Bot 并运行模型。手机端收到 323，电脑主动发送另一题后，手机自动收到题目和回复 143。第三台电脑也显示同一段历史。最终 APK 复测的两个方向分别收到 84 和 96。[手机首次发送](screenshots/phone-to-pc.png) · [最终 APK 双向回复](screenshots/final-apk-chat.png) · [桌面会话](screenshots/desktop-conversation.png) |
| 打开远端 Bot 配置，在聊天里点「查看图片」 | 配置从同一归属电脑读取。图片通过控制通道获取元数据，bulk 通道传输分块。手机实际渲染了 1,086,802 字节的 PNG，文件摘要与账本中的图片标识一致。[配置](screenshots/details.png) · [图片](screenshots/bulk-image.png) · [中继路径与帧类型](artifacts/relay-traffic.json) |
| 正在看会话时停止归属电脑，然后重启 | 手机留在当前会话，显示「归属电脑离线」。电脑重新确认 Bot 归属后，原会话恢复可写。强停手机应用并重开后，原账号、Bot 和历史仍可读取。[离线时的会话](screenshots/offline.png) |
| 丢弃一次电脑发给手机的发送回执，强停并重新打开手机，点「查看待确认操作 → 重试」 | 手机在超时后保留原消息。重试后待确认提示消失，按原请求编号查询，归属电脑只有一条用户消息。另用旧配对版请求编号模拟已经完成的 Bot 创建，重新确认得到原 Bot。[待确认操作](screenshots/pending.png) · [账本结果](artifacts/android-acceptance.json) · [旧版请求回归](logs/android-peer-test.log) |
| 在会话底部接收实时推送，再翻到第一条消息并让电脑发送新问题 | 底部会自动显示新回复。上翻后新消息到达，旧内容位置保持不动，两张原图摘要相同。主动滑到底部可看到新回复 108。[推送前](screenshots/reading-before.png) · [推送后](screenshots/reading-after.png) |
| 电脑撤销手机设备 | 手机立即回到登录页。服务端回归还验证注销关闭该会话的控制和 bulk 连接，并使其未用票据失效。[撤销后的手机](screenshots/revoked.png) · [协调服务回归](logs/coordinator-test.log) |

协调服务实测记录中有 Android→Linux、Linux→Android 和 Linux→Linux 三种方向。三者均出现 `directory.sync.req/page`，业务操作使用相同的 `command.fwd/res` 和 `image.req/meta`。Android 会话订阅收到 `event.push`。设备挑战、登录、票据、控制和 bulk 的实际路径及各方向的帧数均已归档。[中继流量](artifacts/relay-traffic.json)

## 代码与原生验收

| 命令或场景 | 结果 |
| --- | --- |
| `pnpm --silent verify check --run f04af78c2a2c232d` | 9 项通过，包含 170 个 Agent 用例和 125 个桌面 UI 用例。[完整检查](artifacts/verify-check.json) |
| `pnpm --filter @deepbot/coordinator test` | 10/10。覆盖 Android 作为普通设备登录和双向转发，也覆盖电脑间目录、图片、迁移和恢复。[日志](logs/coordinator-test.log) |
| `node --test apps/mobile/tests/relay.test.mjs` | 2/2。覆盖手机先注册和复登、电脑随后上线、请求去重、订阅推送、大正文分块、图片校验与撤销。[日志](logs/android-peer-test.log) |
| 两个包的 `typecheck`、`nsh check apps/mobile`、Android 构建 | 全部退出 0，未出现未知样式类。APK 通过 v3 签名和 16 KiB 对齐检查，实装包回读 SHA-256 与交付文件一致。[包清单](artifacts/package.json) · [构建](logs/build-release.log) · [签名](logs/apk-signature.log) |
| `peer-directory`、`account-form-refresh`、`chat-send` | 已打开并复核原图。电脑的在线状态、Bot 显示开关和远程历史分页均随操作更新。后台刷新后设备名草稿完整保留。Linux 原生桌面的同账号设备行展示手机图标和在线状态。[逐图复核](artifacts/visual-review.json) · [实际账号桌面](screenshots/desktop-devices-online.png) |
| 本机 TLS 网关 | 网关探针核对健康、挑战、票据和双通道握手。用移动端的传输代码在 Node 中完成 HTTPS 登录，带有效票据打开两条 WSS 连接。[网关日志](logs/gateway.log) |

## 升级与验收边界

手机可使用支持桌面账号挑战和双 WebSocket 的现有中继。归属电脑更新后会声明远端创建 Bot 的能力。协调服务升级后停用旧配对接口，已有账号、电脑身份和归属账本继续使用。旧手机升级后需输入一次原账号口令，原来尚待确认的操作按同一服务和账号隔离，用户点重试时沿用原来的请求编号。[使用说明](../../../../apps/mobile/README.md)

验收使用真实 APK、Linux 原生桌面和隔离协调服务。实体手机、移动运营商网络和生产域名尚未验收。交付使用本机 Android 调试签名，支持 arm64-v8a 与 x86_64。当前项目 CLI 覆盖 Linux 和浏览器，Android 生命周期、撤销和丢回执通过 ADB 驱动实测。可将这一流程补为 Android 原生场景。
