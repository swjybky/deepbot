# Android 首页置顶区验收

- 2026-11-29 PST，主工作树 `bef792c53bd0` 加本轮改动。置顶区沿用 88 dp 头像，名称使用 13 sp 并限制为一行。未读圆点按本次 App 运行期间收到的 Bot 回复记录，首次目录同步作为已读基线。[首页源码](../../../../apps/mobile/App.tsx) · [未读状态](../../../../apps/mobile/ui/client.ts)
- Android 15 / API 35 隔离只读模拟器 `emulator-5588`，1080×2400 px，420 dpi，字体缩放 1.0。归属端和协调服务运行于隔离目录，使用 3 个置顶、3 个普通 Bot 的测试数据。先安装存档的 1.3.2，再在同一设备和账号上覆盖安装主工作树构建的 QA APK。两包均为 1.3.2（v11）。[APK 摘要](artifacts/apk-sha256.txt) · [构建日志](logs/qa-build.log)

## 原生显示与交互

| 项目 | 修改前 | 修改后 |
| --- | --- | --- |
| 置顶卡片 | 高 451 px，名称 18 sp，下方有摘要 | 高 312 px，头像下只显示 13 sp 名称，长名称以省略号截断 |
| 置顶卡片底边至首条普通列表点击区 | 42 px | 10 px，首条普通行从 y=821 px 上移到 y=639 px |
| 普通列表 | 有消息时显示最近消息和时间，空会话显示「暂无消息」 | 三条普通行的文字内容与对照一致。归属端发出新消息后，普通行在首页更新摘要和时间 |

已查看 ADB 截取的原生画面，并用同一场景的 Android UI 树测量。刷新目录后置顶卡片的点击区域保持稳定。实点置顶「小菜」与普通「文档整理」均进入对应会话，系统返回键回到首页。收到「小菜」的新回复后，头像右上显示圆点，按钮读屏标签追加「有未读消息」。点原卡片看到新回复，返回首页后圆点及读屏提示消失。[修改前](screenshots/before-home.png) · [修改后](screenshots/after-home.png) · [收到回复](screenshots/unread-home.png) · [已读](screenshots/read-home.png) · [UI 树测量](artifacts/bounds-comparison.json) · [操作日志](logs/home-validation.log)

## 代码检查

- `pnpm --silent verify check run --run b39415d6c636d53a` 退出码 0，18/18 通过，源码指纹 `3435ac89f863`。[检查结果](artifacts/verify-check.json)
- `node --test apps/mobile/tests/*.test.mjs` 41/41 通过。覆盖首次同步、只更新消息摘要、进入会话清除，以及目录在历史或推送之后到达时的已读行为。[移动端测试日志](logs/mobile-tests.log)
- `nsh test apps/mobile` 10/10 通过。[NSH 测试日志](logs/mobile-nsh-tests.log)
- QA APK 的移动端类型检查、Android 开发模式预检、签名和同源性校验均通过。最终 APK 的应用日志中四类错误标记均为 0。[构建日志](logs/qa-build.log) · [应用日志检查](logs/android-errors.txt)

Verify 汇总为 `incomplete`、`fresh=true`，缺项是桌面原生场景 `ui:native` 和图像复核 `visual-review`。本轮 Android 的原生画面和复核记录见上节。[Verify 汇总](artifacts/verify-evidence.json)

本轮原生覆盖 Android 15 模拟器，交付物为主工作树源码及验收材料。
