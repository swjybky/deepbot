# Android 聊天输入区验收

- 验证时间为 2026-11-29 17:42–17:53 PST（Android 原生操作），18:05 PST 完成全仓检查。
- 源码基线为 `bef792c53bd096b62d49d03062ad3035e3607890`，在主工作树构建当前 Android 改动。[聊天输入区](../../../../apps/mobile/App.tsx) · [录音控制](../../../../apps/mobile/ui/voice.ts) · [Android 宿主](../../../../apps/mobile/android-host/java/app/deepbot/mobile/MainActivity.java)
- 设备为隔离只读 AVD `deepbot_qa_api35`（`emulator-5586`），Android 15 / API 35，1080×2400 px，420 dpi，字体缩放 1.0。使用 NSH 0.4.0（`e626a8d`）、JDK 17 和 Android Build Tools 36.0.0。
- 在已签名的 1.3.2 (v11) 旧包选「确认后发送」并保存识别服务，通过 `adb install -r` 覆盖安装本轮 QA APK。新旧包版本号及签名相同，SHA-256 各自记录。截图直接来自 `adb exec-out screencap -p`，操作由 Android 系统输入、权限流程和选图器执行。[覆盖安装日志](logs/upgrade.log) · [APK 摘要](artifacts/apk-sha256.txt)
- 本轮账号、Bot 和图片为合成测试数据。归属端运行真实 `DeepBotApp` 和协调服务器，通过 `adb reverse` 连接。识别服务以环回地址接收 Android `AudioRecord` 采集的 16 kHz 单声道 PCM WAV，并返回确定的文字或错误。对话推送与消息入账通过项目中继验证。[归属端账本和录音请求](artifacts/pc-ledger.json)

## 原生交互

| 场景 | 实际结果 | 原生证据 |
| --- | --- | --- |
| 默认文字模式和模式切换 | 首次打开显示左侧语音图标、框内小麦克风和右侧加号，无表情按钮。键盘展开时点左侧图标会收起键盘，中间显示「按住说话」。点键盘图标恢复文字框。 | [默认文字](screenshots/01-text-mode.png) · [语音模式](screenshots/02-voice-mode.png) |
| 发送按钮和多行正文 | 有正文时右侧显示「发送」。一、二、七、八行时输入框分别高 118、183、508、573 px，底边保持在 y=1465。第九、十行输入后仍为 573 px。光标在末尾时显示第 3–10 行，在框内向下滑能回到第 1–8 行。清空回缩为 118 px，恢复右侧加号。 | [有文字](screenshots/03-typed-one-line.png) · [八行](screenshots/04-eight-lines.png) · [十行末尾](screenshots/05-ten-lines.png) · [滑回开头](screenshots/06-ten-lines-scrolled.png) · [清空](screenshots/07-cleared-text.png) · [输入框边界](artifacts/composer-bounds.json) |
| 设置迁移 | 旧包保存「确认后发送」和小米 MiMo 配置。覆盖安装后「语音输入」只保留语音识别行。识别服务页仍显示已存 Key 状态、模型和服务地址，能实际调用「测试连接」。 | [旧设置](screenshots/00-legacy-voice-preference.png) · [新设置](screenshots/08-settings-no-send-mode.png) · [识别配置](screenshots/09-recognition-model-settings.png) |
| 点按录音转文字 | 点小麦克风后接受 Android 麦克风权限，出现计时、取消按钮和输入框内停止键。再次点击后，识别结果进入输入框，账本无新增。输入 `PassEdit` 后点击发送，账本只出现一条带修改内容的消息。 | [录音中](screenshots/11-tap-recording.png) · [填入草稿](screenshots/13-tap-transcript-in-draft.png) · [编辑后](screenshots/14-tap-transcript-edited.png) |
| 按住说话直接发 | 按住期间出现计时、波形和上滑取消提示。松手后识别，归属电脑只收到一条语音转写消息，无需右侧按钮操作。 | [按住录音](screenshots/15-hold-recording.png) · [直接发送](screenshots/17-hold-direct-sent.png) |
| 草稿保护 | 在已有 `KeepDraft` 时按住说话，识别结果追加为 `KeepDraft voice fallback test`，打开文字框，账本无新增。进入另一 Bot 再返回，原草稿仍可编辑。 | [回填原草稿](screenshots/19-hold-protected-existing-draft.png) · [返回后](screenshots/22-reopened-original-draft.png) |
| 取消和失败 | 上滑松手与点按录音浮层取消均未提交识别。模拟识别服务返回 HTTP 503 时展示错误，既有草稿保留。录音时按 Home 离开，返回时录音结束，未提交识别。 | [上滑取消](screenshots/18-hold-slide-cancel.png) · [识别失败](screenshots/20-recognition-failure-keeps-draft.png) · [点按取消](screenshots/21-tap-cancel-keeps-draft.png) · [交互日志](logs/voice-ui.log) |
| 图片附件 | 通过系统相册选图，预览可移除，移除时账本无新增。输入行的加号在纯图草稿下仍存在，可从缩略图旁发送。归属端收到一次纯图和一次含两张图及 `Image caption QA` 的图文。 | [纯图草稿](screenshots/25-image-draft.png) · [图文草稿](screenshots/26-image-and-text-draft.png) · [对话中的图片](screenshots/27-images-delivered.png) · [入账](artifacts/pc-ledger.json) |
| 编辑期间后台推送 | 键入 `DraftBeforePush` 时由电脑发来一条新消息。输入框保持原边界及焦点，接着键入得到 `DraftBeforePushAfterPush`，长文本自然折行。 | [推送前](screenshots/23-live-before.png) · [推送后](screenshots/24-live-after.png) · [操作日志](logs/refresh.log) |
| 识别期间切换 Bot | 按住说话后等识别请求发出，再切到另一个 Bot。识别结果返回后，目标 Bot 的草稿仍空，发送数无变化。打开原 Bot，识别文字已保存在可编辑的草稿。 | [原 Bot 的识别内容](screenshots/28-late-transcript-original-chat.png) · [交互日志](logs/late.log) |

已打开归档的原生截图，对照 DeepBot 的输入、按钮、图标和后台刷新约束复核。多行首次验证发现 NSH 外框与 Android 原生编辑器的行距不同。对齐 Android 原生行距后复测，有效可见行数为八行。

## 构建和检查

| 命令 | 结果 | 证据 |
| --- | --- | --- |
| `DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh <临时 APK>` | 退出 0，构建、签名、对齐和 Android 双门禁通过 | [构建日志](logs/build.log) |
| `nsh check apps/mobile` 与 `nsh test tests/voice.test.tsx`（后者在 `apps/mobile` 下） | 检查退出 0，语音控制测试 10/10 | [移动端检查日志](logs/mobile-nsh-tests.log) |
| `pnpm --silent verify check --run ef09dc7315756317` | 退出 0，16/16 通过 | [全量检查](artifacts/verify-check.json) |
| `pnpm --silent verify evidence report --run ef09dc7315756317` | `incomplete`，缺 CLI 桌面截图与视觉复核，源码状态为 `fresh` | [CLI 场景报告](artifacts/verify-report.json) |
| Android 应用 logcat | 应用 PID 的 `FATAL EXCEPTION` 和 `unknown class` 均为 0 | [错误计数](logs/android-error-counts.txt) |

全仓检查 runId 为 `ef09dc7315756317`，源码指纹为 `94b989451c4740d3e68276a2b0105f826ec27f5a75f10244e9b915c60b6c3386`。首轮进程退出 143，随后一次复跑等待共享构建锁超时。锁释放后执行的复跑为最终结果。[首轮日志](logs/verify-interrupted.log) · [锁等待结果](artifacts/verify-cache-wait.json)

CLI 的原生界面场景面向桌面宿主。Android 验收以上面的模拟器实操、录音请求和归属端账本为准。识别请求使用模拟器静音 WAV 和本地识别替身。实体手机、其它 Android 版本和真实云端识别效果未验证。

[隔离会话清理](logs/cleanup.log) · [Android 源码摘要](artifacts/source-files-sha256.txt) · [Android 功能地图](../../../../references/features/android.md)
