# DeepBot 1.3.3 本地打包验收

2026-11-29 PST 从 `/home/swj/project/deepbot` 主工作树构建。HEAD 为 `bef792c53bd096b62d49d03062ad3035e3607890`。交付包含当前工作树的跨账号分享、桌面运行概览双圆计数和 Android 置顶布局。 [安装及部署说明](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/README.md) · [SHA256SUMS](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/SHA256SUMS)

## 成品和隔离升级

| 成品 | 验证结果 | 证据 |
| --- | --- | --- |
| Linux x86_64 | 同一隔离 HOME 用包内安装器从 1.3.2 升级，确认两个版本的窗口均启动和正常退出，1.3.3 启动器指向新版。原 Bot、设置及 SQLite inode 保留，`quick_check = ok`。原生窗口显示双圆计数。 | [安装升级](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/linux-upgrade.json) · [新版窗口](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/screenshots/linux-after-desktop.png) |
| macOS arm64 | 交叉构建 macOS 14+ DMG，应用 ad hoc 验签和 13,669 个 App 条目回读通过，Node 保留上游签名。 | [验证日志](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/logs/macos-dmg.log) |
| Android | 使用 1.3.2 同一证书，`versionCode` 11 → 12。严格发包检查及四维同源性通过。Android 15 隔离模拟器覆盖安装后自动恢复会话、历史、图片和草稿。实际操作普通与置顶 Bot、发送、语音模式切换、引用和图片预览。两个打包 Agent 的账号完成分享、导入和发送，所有者手机显示受邀账号署名。 | [发包门禁](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/android-release-check.json) · [覆盖升级](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/android-upgrade.json) · [参与者署名](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/screenshots/android-after-shared-author.png) |
| Docker 中继 amd64 | QEMU 隔离 VM 在 Docker 26.0.1 上从 `0.1.1-r20261127143500` 升级，配置摘要、SQLite inode、2 个账号和设备、1 条租约以及原绑定端口保持一致。两账号完成邀请兑换、控制与 bulk 转发、重启后读回授权、撤销。程序回退后原租约和撤销记录仍可读取。 | [Docker 实机命令记录](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/logs/relay-docker-vm.log) |
| 原生中继 | x64 包隔离重装前后配置逐字节相同，原库和 2 个账号保留。arm64 包通过归档架构检查和源码回读。 | [原生 x64 升级](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/logs/native-relay.log) · [产物回读](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/package-readback.json) |

Android 首屏已对照原图。在 1080×2400、420 dpi 下，小菜置顶点击区从 451 px 收紧到 312 px，普通第一行与置顶区相隔 19 px。普通行保留头像、摘要和时间。聊天前后截图显示同一段历史、原图和恢复的草稿。 [升级前首页](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/screenshots/android-before-home.png) · [升级后首页](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/screenshots/android-after-home.png) · [升级前聊天](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/screenshots/android-before-chat.png) · [升级后聊天](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/screenshots/android-after-chat.png)

Android 本地可信基线登记为 `1.3.3` / `12`，APK SHA-256 为 `bbbd71f9c71fe8badc4f0bbd608895401a7e5b05b51c77e447656f48132a7b84`。 [构建回读](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/package-readback.json) · [全仓检查](/home/swj/.local/share/deepbot-deliveries/release-1.3.3-20261129-220350/evidence/verify-check.json)

macOS 真实机器安装启动、Android 实体手机、arm64 原生中继运行及生产 HTTPS/WSS 网关均未覆盖。Android 的回复来自隔离模型替身。原有生产客户端与服务未参与。
