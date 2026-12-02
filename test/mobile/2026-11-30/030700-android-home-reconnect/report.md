# Android 首页启动重连

2026-11-30 03:07–03:10 PST，在 DeepBot 主工作树修复并用 Android 15 模拟器实测。主树基线为 `bef792c53bd096b62d49d03062ad3035e3607890`，含已归档的共享 Bot 与桌面全屏改动。验收源码指纹为 `bc8c3cbaa2387e7e909e2c1d3b166b30e42142bebca86e83c4f0dd101207a269`，verify 实例 `b6d9fd0309f602d1`。 [源码与实例](artifacts/verify-start.json)

Android 15 / API 35、x86_64、1080 × 2400、420 dpi、字体缩放 1.0。用独立 AVD 和 ADB 触摸、键入、强停与启动。真实 DeepBot 归属端运行在独立数据目录，协调服务监听环回地址，模拟器通过 `adb reverse` 接入。Bot、历史消息和账号均为合成测试数据。 [设备与工具版本](artifacts/environment.txt)

## 修复内容

中继断开会清除手机上的电脑可用状态，首页曾将这个暂态当成「电脑离线」。现在顶栏统一显示一条「正在连接」，各行继续显示最后可用摘要和时间。协调服务确认离线时，归属该电脑的普通行显示「电脑离线」。

同账号电脑的首页显示数据通过 Android Keystore 按服务地址和账号保存，升级后首次成功同步时生成。恢复的条目在电脑目录同步前仅供查看。共享 Bot 始终按协调服务的当前授权加载。 [首页](../../../../apps/mobile/App.tsx#L125) · [刷新与缓存](../../../../apps/mobile/ui/client.ts#L425) · [功能地图](../../../../references/features/android.md)

## 原生实测

| 步骤 | 实际观察 | 原图 |
| --- | --- | --- |
| 正常登录并同步 | Alpha 显示 `Before Sync A`，Beta 显示 `Keep Sync B`，Empty Demo 显示「暂无消息」 | [上次显示](screenshots/01-last-visible.png) |
| 强停手机应用，移除中继转发，在归属端新增消息后冷启动 | PID 由 3251 变为 3444，协调服务仍读到手机离线。顶栏只出现一处「正在连接」，两条摘要、时间和「暂无消息」仍可见 | [冷启动](screenshots/02-cold-reconnecting.png) |
| 恢复中继转发，暂缓电脑目录回包 | 协调服务确认两端均在线。归属端暂缓正式目录响应 2357 ms，截图采集时响应仍未发出。旧摘要和顶栏状态与冷启动一致 | [等待电脑目录](screenshots/03-waiting-for-directory.png) |
| 放行同一目录响应 | 提示收起，Alpha 更新为 `Fresh Sync A`，时间更新并沿用原顺序规则上移。Beta 行逐像素一致，Empty Demo 继续显示「暂无消息」。点击 Alpha 的原生列表行，读到前后两条会话消息 | [同步后首页](screenshots/04-fresh-previews.png) · [点击进入会话](screenshots/05-open-synced-bot.png) |
| 实际停止隔离归属端 | 手机上行控制通道仍连通，协调服务确认归属端离线。三条普通行显示「电脑离线」，顶栏连接提示已收起 | [确认电脑离线](screenshots/06-confirmed-offline.png) |

已打开六张原图，对照顶栏、摘要单行排版和刷新前后的列表位置。强停前与等待期间的列表区域逐像素一致。左侧账号与右侧新建按钮的点击区域始终相同。点击同步后的 Alpha 成功进入原会话。 [ADB 断言与坐标](artifacts/native-states.json) · [中继及归属端记录](artifacts/wire.jsonl) · [原图复核](artifacts/visual-review.json)

## 检查和复现

| 命令 | 实测 | 记录 |
| --- | --- | --- |
| `DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh <临时 APK>` | 退出 0。开发模式前后预检、签名、同源性及安装读回的 SHA-256 一致。版本 1.3.3（v12） | [构建](logs/qa-build.log) · [安装](logs/adb-install.log) · [设备读回](artifacts/installed-sha256.txt) |
| `node --test apps/mobile/tests/*.test.mjs` | 退出 0，45/45。覆盖冷启动缓存、不同账号、正式目录替换、已知离线以及共享授权清理 | [移动端回归](logs/mobile-tests.log) |
| `python3 native-verify.py <临时目录> emulator-5596` | 退出 0。两个应用进程的 `FATAL EXCEPTION`、`unknown class`、`ReferenceError`、`TypeError` 计数均为 0 | [操作日志](logs/native.log) · [错误计数](logs/android-error-counts.txt) |
| `pnpm --silent verify check run --run b6d9fd0309f602d1` | 退出 0，18/18，源码指纹与 QA 构建时的主工作树一致 | [全量结果](artifacts/verify-check.json) · [退出码](artifacts/verify-check.exit) |

`verify evidence report` 为 `incomplete`，`fresh=true`，没有失败项。CLI 的 `ui:native` 与 `visual-review` 对应桌面原生场景，本次 Android 场景用 ADB 实测并保存独立的图像复核。 [CLI 报告](artifacts/verify-evidence.json)

复现时在主工作树构建 QA APK 并装入独立模拟器。新建 `mktemp -d /var/tmp/deepbot-home-reconnect.XXXXXX` 临时目录，从仓库根目录运行 `node <报告目录>/artifacts/lab.mjs <临时目录>`。待服务写出 `ready.json`，用 `python3 <报告目录>/artifacts/native-verify.py <临时目录> <模拟器序列号>` 操作新安装的 app。 [归属端与协调服务脚本](artifacts/lab.mjs) · [ADB 操作脚本](artifacts/native-verify.py)

本轮原生范围为 Android 15 模拟器与本机隔离中继。实体手机和生产中继未验证。模拟器、临时 QA 包、归属端数据及 verify 实例已清理。 [Android 环境收尾](logs/android-cleanup.log) · [verify 数据清理](artifacts/verify-cleanup.json)
