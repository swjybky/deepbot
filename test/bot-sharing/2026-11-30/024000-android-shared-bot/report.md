# Android 打开桌面已导入的共享 Bot

- 本轮从 2026-11-30 02:40 PST 开始。主工作树基线为 `bef792c53bd096b62d49d03062ad3035e3607890`，含本轮和已有工作区改动。verify 实例为 `4bf8460b7be45b64`，最终源码指纹为 `cb31cb7ec45e31197ca801b0804eab6c5bf71dc3871db18c43f1465b9eff872e`。
- Linux x86_64，NSH 0.4.0（`e626a8d`），桌面使用私有 Xvfb / GTK X11。Android 15 / API 35，x86_64，1080×2400，420 dpi，新建独立 AVD。前后 QA 包的应用版本均为 1.3.3（v12），用 `adb install -r` 保留设备登录，安装后读回 APK 校验值。 [环境与读回](artifacts/environment.txt)
- 主链路使用真实协调服务、所有者与受邀者 sidecar、受邀者 GTK 原生窗口、Android 原生包。服务监听环回地址，模拟器经 `adb reverse` 接入。账号、会话和图片为合成数据，回复来自隔离模型替身。

## 复现与修复

1. 所有者在归属端准备共享 Bot `Share QA Bot`、一条历史图文和另一只私人 Bot。受邀者桌面通过「＋ → 导入 Bot」粘贴分享链接并完成导入，读到了原历史。协调服务当时已经记录有效授权和在线 Android 设备，设备声明 `shareVersion: 1`。 [桌面导入](screenshots/desktop-imported.png) · [修改前授权](artifacts/authorization-before.json)
2. 修改前，同账号 Android 首页只显示自己的 Bot。Android 接收器只处理同账号的 `directory.state`，未消费协调服务为该账号发送的 `share.directory`，也缺少将已有 grant 绑定到归属端控制帧和会话请求的路径。 [修改前首页](screenshots/before-home.png)
3. Android 按已有 grant 投影 Bot 首页行，使用授权对应的归属端账号、设备公钥、Bot 及 epoch 读会话。控制和附件帧沿用现有加密信封和中继。协调服务、归属端和本地会话分别按原授权边界处理和清理。

## Android 原生复验

| 场景 | 实际观察 | 证据 |
| --- | --- | --- |
| 使用桌面已有授权 | 覆盖安装后直接进入原账号首页，`Share QA Bot` 行显示分享者，原有 Bot 也可打开。点共享行读到桌面同一段历史，附件可行内显示并放大 | [首页](screenshots/after-home.png) · [打开聊天](screenshots/after-chat.png) · [图片预览](screenshots/shared-image-preview.png) |
| 同一会话收发 | 手机发送 `Android Share QA Receipt`，归属端在原 `dm:android-shared-qa` 写入一次，授权和作者匹配受邀账号。手机收到归属端回复，受邀桌面读到同一条消息，手机能打开已有只读配置 | [归属端账本](artifacts/authorization-active.json) · [桌面回读](screenshots/desktop-roundtrip.png) · [只读配置](screenshots/shared-configuration.png) |
| 手机已在线时桌面导入 | 桌面导入第二只 Bot，手机同一原生输入框保持焦点和原草稿。返回首页出现两条共享行，点第二只只读取自己的原会话 | [输入前](screenshots/draft-before-directory.png) · [刷新后](screenshots/draft-after-directory.png) · [双授权首页](screenshots/live-share-home.png) · [第二只的原会话](screenshots/live-share-chat.png) |
| 账号隔离 | 两笔授权有效时，模拟器退出受邀账号并登录第三账号，首页只显示第三账号电脑上的 Bot。受邀账号首页只显示自身和获得授权的 Bot | [第三账号首页](screenshots/other-home.png) · [账号与授权状态](artifacts/authorization-other-account.json) |
| 在线撤销 | 手机正在查看第一只共享 Bot 的图片时，所有者调用原有 `share.revoke`。Android 关闭预览与会话，回到首页并提示分享已停止。第二只共享 Bot 仍可打开 | [撤销前](screenshots/before-active-revoke.png) · [撤销后](screenshots/after-active-revoke.png) · [授权读回](artifacts/authorization-after-active-revoke.json) |
| 离线撤销 | 停止模拟器内应用，协调服务读回设备离线。所有者撤销第二只后，重启应用自动重连，首页只保留受邀账号自己的 Bot，并可进入自己的对话 | [离线设备](artifacts/authorization-offline-before-revoke.json) · [重连首页](screenshots/after-offline-revoke.png) · [普通 Bot 会话](screenshots/own-chat-after-revoke.png) · [授权读回](artifacts/authorization-after-offline-revoke.json) |

已打开原始 PNG 和 `uiautomator` 快照核对，Android 前后采用同一模拟器尺寸。首页保留列表及整行点击样式，顶部胶囊、气泡与附件对齐。所有者名字在左侧内容上方，受邀者本人发送内容靠右。后台目录更新前后，输入框坐标、焦点和文本一致。 [Android 日志计数](logs/android-log-summary.txt)

## 运行方式

- 桌面使用 `nsh test --target linux App.tsx` 走导入控件，再从同一工作树用 `nsh run --target linux` 打开隔离的受邀者数据目录。所有者调用真实 Agent 的 `share.create` 与 `share.revoke`，审批和越权回归使用已有的协调服务测试。 [桌面导入日志](logs/desktop-ui-import.log)
- 两次要对照的 APK 均用 `DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh <输出路径>` 构建并验签。模拟器用 ADB 点按、键入、切换账号与强制停止应用，用 `uiautomator dump` 和 `screencap -p` 获取原生证据。 [旧 QA 包构建](logs/build-before.log) · [最终 QA 包构建](logs/build-after.log) · [撤销实测日志](logs/revocation.log)
- 验收范围为本机隔离环境和 Android 15 模拟器。交付为主工作树源码和验证证据，构建模式为 QA。

## 回归检查

| 命令 | 退出码与结果 | 证据 |
| --- | --- | --- |
| `node --test apps/mobile/tests/*.test.mjs` | 0，43 / 43 | [移动端测试日志](logs/mobile-all.mjs.log) |
| `node --test packages/coordinator/tests/bot-sharing.test.ts packages/coordinator/tests/bot-sharing-e2e.test.ts` | 0，4 / 4。覆盖越权读取、远端命令和控制与附件通道撤销 | [协调服务日志](logs/coordinator-share.log) |
| `pnpm --silent verify ui run bot-share-guest --target native --apply --run 4bf8460b7be45b64` | 0，复跑桌面导入、原历史、只读三栏和撤销。复核了全部 20 张原生截图 | [场景步骤](logs/verify-native-steps.log) · [导入快照](artifacts/verify-guest-imported.json) · [撤销快照](artifacts/verify-guest-after.json) |
| `pnpm --silent verify check --run 4bf8460b7be45b64` | 0，18 / 18，全部为 `passed` | [原始 JSON](artifacts/verify-check.json) · [退出码](artifacts/verify-check.exit) |
| `pnpm --silent verify evidence report --run 4bf8460b7be45b64` | 0，`status: passed`，`fresh: true`，视觉复核 `passed` | [证据报告](artifacts/verify-report.json) · [视觉复核](artifacts/verify-visual-review.json) |

首次全量检查返回 18 / 18 后，外层命令结束时未写下退出码。上表记录同一源码指纹独立复跑的结果。模拟器前后两个 QA 包的签名、版本及安装后 SHA-256 已核对。

已停止本轮桌面、协调服务、模拟器和 verify 实例，并清理隔离数据及 QA 构建临时产物。截图、日志和结构化结果保留在本报告目录。 [verify 数据清理](artifacts/verify-cleanup.json)
