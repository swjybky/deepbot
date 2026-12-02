# Android 聊天输入模式切换

- 2026-11-30 01:02–01:03 PST，在只读 AVD `deepbot_qa_api35`（`emulator-5594`）实测。Android 15 / API 35，x86_64，1080 × 2400，420 dpi，系统 LatinIME。两包均从 DeepBot 主工作树构建，版本为 1.3.3（v12）。[环境](artifacts/environment.txt) · [读回版本](artifacts/installed-version.txt)
- 源码基线为 `bef792c53bd096b62d49d03062ad3035e3607890` 加本轮开始前的工作区改动。切回文字分支时原实现向新挂载的编辑框传入 `autoFocus`。本轮移除这条焦点路径，进入语音时仍由现有切换处理收起键盘。草稿随文字编辑框重新显示。[源码](../../../../apps/mobile/App.tsx#L600) · [修改前源码摘要](artifacts/before-source.txt) · [修改后源码摘要](artifacts/after-source.txt)
- 同一模拟器依次覆盖安装两份 QA APK，通过本机隔离协调服务进入真实 Android 聊天页。测试账号、Bot、草稿和推送内容为合成数据，后台推送由归属端 `DeepBotApp` 通过项目中继发出。操作使用 ADB 触摸和键入，`uiautomator` 读取原生 `EditText` 的焦点和文字，`dumpsys input_method` 读取 `mInputShown`。

## 同机原生对照

| 操作 | 修改前 | 修改后 |
| --- | --- | --- |
| 输入草稿，键盘打开时切到语音 | 收起键盘，出现「按住说话」 [截图](screenshots/before-02-voice-keyboard-closed.png) | 收起键盘，出现「按住说话」 [截图](screenshots/after-02-voice-keyboard-closed.png) |
| 点左侧模式按钮切回文字 | 键盘弹出，编辑框自动聚焦 [截图](screenshots/before-03-switch-opened-keyboard.png) | 键盘保持关闭，编辑框未聚焦，显示 `KeepDraft123` [截图](screenshots/after-03-text-keyboard-stays-closed.png) |
| 手动点文字框 | — | 编辑框聚焦，键盘显示，草稿仍为 `KeepDraft123` [截图](screenshots/after-04-manual-tap-opens-keyboard.png) |
| 编辑中收到后台推送，随后继续键入 | — | 推送气泡出现，编辑框焦点、边界和内容保持，继续键入得到 `KeepDraft123More` [推送后](screenshots/after-05-push-keeps-focus-and-draft.png) · [继续键入](screenshots/after-06-continued-editing.png) |

已打开原生截图核对文字框、光标、键盘与推送前后位置。修改后交互脚本退出码为 0，应用日志中 `FATAL EXCEPTION` 与 `unknown class` 均为 0。[修改前状态](artifacts/baseline-native-states.json) · [修改后状态](artifacts/candidate-native-states.json) · [截图摘要](artifacts/screenshot-sha256.txt) · [应用日志计数](logs/android-errors.txt)

## 构建与安装

- 两次 `DEEPBOT_ANDROID_QA_BUILD=1 JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 apps/mobile/android-host/build.sh <临时 APK>` 退出码均为 0。通过 Android 开发预检、签名与构建同源校验。[修改前构建](logs/build-before.log) · [修改后构建](logs/build-after.log)
- 两次 `adb install -r --no-streaming` 均成功。通过 ADB 读取已安装 `base.apk` 的 SHA-256，两份均与相应构建输出一致。[修改前安装](logs/install-before.log) · [修改后安装](logs/install-after.log) · [修改前摘要](artifacts/installed-before.txt) · [修改后摘要](artifacts/installed-after.txt)
- 验证结束后停止隔离模拟器和协调服务，清理两份临时 QA APK。[清理记录](logs/android-cleanup.log)

## 移动端回归

- `node --test apps/mobile/tests/*.test.mjs` 退出 0，41/41 项通过。[移动端日志](logs/mobile-test.log)
- `nsh test apps/mobile` 退出 0，10/10 项通过。[NSH 语音交互日志](logs/mobile-nsh-test.log)
- `pnpm --silent verify check run --run f66109463004bc1d` 退出 0，18/18 项通过。源码指纹为 `769a2b459c45f0d616335a1dff2b1d30ce1aa939c35eb7a1c2475881d1892d38`。[项目检查](artifacts/verify-check.json)
- CLI 场景报告为 `incomplete`，源码为 `fresh`。该报告缺桌面原生场景和 CLI 视觉复核，Android 原生证据见上表。[CLI 场景报告](artifacts/verify-report.json)

本次实测范围为 Android 15 模拟器中的输入模式、原生软键盘和草稿。实体手机及语音识别未纳入实测。
