# Android 首页置顶区间距验收

2026-11-29 20:46 PST，在主工作树 `bef792c53bd0` 上将首页置顶容器的底部内边距从 `pb-1`（4 dp）调为 `pb-[7.5px]`（7.5 dp）。按 420 dpi 换算，7.5 dp 对应约 19.7 px。[源码](../../../../apps/mobile/App.tsx)

在上轮同一个只读 AVD `deepbot_qa_api35`（`emulator-5588`）上覆盖安装基线和修改版测试包。系统为 Android 15 / API 35 x86_64，1080×2400 px，420 dpi，字体缩放 1.0，NSH 0.4.0（`e626a8d`）。两包均为 1.3.2（v11）。隔离协调服务和归属端提供三个置顶、三个普通 Bot。首次启动读到旧测试会话，清理只读模拟器的应用临时数据后使用本轮测试账号验收。[设备参数](artifacts/device-config.txt) · [测试包摘要](artifacts/apk-sha256.txt)

## 原生实测

沿用上轮口径，用 `adb shell uiautomator dump` 取得 UI 树。从首条普通行点击区的顶边减去最下方置顶卡片点击区的底边，得到间距。[上轮记录](../203250-android-compact-pinned/report.md)

| 状态 | 置顶卡片底边 y | 普通首行顶边 y | 间距 |
| --- | ---: | ---: | ---: |
| 修改前 | 629 px | 639 px | 10 px |
| 修改后 | 629 px | 648 px | 19 px |
| 收到新回复后 | 629 px | 648 px | 19 px |

原图已逐张查看。置顶没有未读时，三个卡片范围内的像素在修改前后相同，仍为 88 dp 头像和 13 sp 单行名字，长名以省略号收尾。三个普通行随间距下移 9 px，行高、摘要和时间与基线一致。[修改前](screenshots/before-home.png) · [主截图](screenshots/after-home.png) · [UI 树测量](artifacts/bounds-comparison.json)

点击置顶「小菜」和首条普通行「文档整理」均能打开对应对话。归属端发出新回复后，普通行更新摘要和时间，置顶头像出现未读圆点和读屏提示，卡片坐标和间距与刷新前相同。点击原位置进入对话并返回后，圆点与读屏提示清除。[未读](screenshots/unread-home.png) · [已读](screenshots/read-home.png) · [操作日志](logs/home-validation.log)

## 代码检查

两次 `DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh` 均退出 0，移动端类型检查、Android 开发预检、签名与构建同源性通过。候选应用日志的 `unknown class`、`FATAL EXCEPTION`、`ReferenceError`、`TypeError` 均为 0。[基线构建](logs/qa-build-before.log) · [修改版构建](logs/qa-build-after.log) · [应用日志检查](logs/android-errors.txt)

`pnpm --silent verify check run --run b472ac97764a273f` 退出 0，18/18 项通过，源码指纹为 `397e1f2a2b45`。其中移动端 JS 41/41、NSH 10/10 通过。[检查结果](artifacts/verify-check.json) · [移动端 JS](logs/mobile-tests.log) · [移动端 NSH](logs/mobile-nsh-tests.log)

`verify evidence report` 状态为 `incomplete`（`fresh=true`），缺项为桌面原生场景 `ui:native` 和图像复核 `visual-review`。本次 Android 原生验收采用上面的 ADB 截图和位置记录。[Verify 汇总](artifacts/verify-evidence.json)
