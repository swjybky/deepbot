# Android 聊天按住麦克风录音手势与双发送模式验证记录

- 时间与时区：2026-11-29 04:35 – 04:55 PST（`America/Los_Angeles`）
- 验证人：agent（DeepBot 主工作树 `/home/swj/project/deepbot`）
- 目标/触发条件：派工任务 `assignment:tool:41615:assignment`（用户原话：「直接发送模式的话，应该做成按住录音，松开发送的样子，，2种都做成这样吧，另一种就是说话，显示在对话框中，然后修改的这样」）。将 Android 聊天语音输入改造为两种发送模式统一在按住聊天麦克风时录音、松手结束并识别：直接发送模式识别成功后自动发给当前 Bot；确认后发送模式把识别文字填入可编辑聊天输入框，供用户修改后手动发送；并保留草稿非空/不可发保护与上滑取消、系统中断防误发语义。
- 代码：基于 Git HEAD `9aa88d86a4b394c835893b0530f285be33c9f9d1`，修改文件（均在主工作树，未改动 `dist/` 与 `versionCode`）：
  - [apps/mobile/ui/voice-config.ts](../../../../apps/mobile/ui/voice-config.ts)（新增 `VOICE_CANCEL_SLIDE_PT` 与 `isVoiceCancelSlide`）
  - [apps/mobile/ui/voice.ts](../../../../apps/mobile/ui/voice.ts)（移除 `composerMode` 切换态，改为 `holdStart`/`holdMove`/`holdRelease`/`holdTerminate` 按住手势状态机、`holding`/`cancelling` 信号与 `HoldOutcome` 权限/早松手防偷录保护）
  - [apps/mobile/App.tsx](../../../../apps/mobile/App.tsx)（保持聊天输入栏与 `mobile-voice-hold` 常驻挂载，新增录音浮层 `mobile-voice-bar` 波形/计时/释放提示/上滑取消区及识别中 `mobile-voice-cancel` 胶囊，更新设置页说明文案）
  - [apps/mobile/VoiceFixture.tsx](../../../../apps/mobile/VoiceFixture.tsx)（新增 `mic-pad` Responder 手势夹具与 `starting` 阶段抢占触发按钮）
  - [apps/mobile/tests/voice.test.tsx](../../../../apps/mobile/tests/voice.test.tsx)（9 项 `nsh test` 端到端语音手势与边界回归）
  - [apps/mobile/tests/voice-config.test.mjs](../../../../apps/mobile/tests/voice-config.test.mjs)（新增上滑取消阈值单测与 `mobile-voice-hold` 接线断言）
  - [references/features/android.md](../../../../references/features/android.md)、[apps/mobile/README.md](../../../../apps/mobile/README.md)（同步交互文档与注意事项）
- 环境：Linux；Android 15（API 35）隔离模拟器 `deepbot_qa_api35`（`emulator-5584`，`-read-only -no-snapshot-save -no-window -gpu swiftshader_indirect -allow-host-audio`，`1080×2400`，`420 dpi`）；`nsh 0.4.0 (e626a8d)`，OpenJDK 17 编译宿主，Android SDK Platform 36 / Build Tools 36.0.0。
- 数据：隔离实验台 `/var/tmp/deepbot-voice-hold/lab`，包含真实 `CoordinatorServer`（`127.0.0.1:29989`）、真实归属 `DeepBotApp` sidecar（含「小菜」「小器」及脚本模型）与本地 OpenAI 兼容替身识别服务（`127.0.0.1:29991`），手机通过 `adb reverse` 访问；隔离 QA 包 `/var/tmp/deepbot-voice-hold/DeepBot-Android-voice-hold-qa.apk`（SHA-256 `8b162ad4e681948cb98b01fe191215ba07ce40aaebff9f5a8c705e03c4946569`，见 [apk-sha256.txt](artifacts/apk-sha256.txt)）。未触碰 `~/.deepbot`、实体手机、用户凭据或 `dist/`。
- 参照：原两步切换语音实现（[013800-android-voice-input](../013800-android-voice-input/report.md)）与 [DESIGN.md](../../../../DESIGN.md)。
- 总结论：**通过（范围见「失败、未验证项与复验」）**。两种模式的按住录音、松手识别与自动发送/填入编辑发送，以及首次权限、上滑取消、短按误触、草稿保护、识别取消、退后台中断、500 服务失败均在 Android 15 模拟器实测通过且 `pnpm --silent verify check` 全量通过。

## 复现与预期

1. 前置条件：手机登录隔离实验台账号，归属电脑在线，进入「我的设置 → 语音输入 → 语音识别」配置识别服务并测试连接保存。
2. 直接发送模式：进入「小菜」聊天页，按住输入框右侧麦克风 `mobile-voice-hold` 2.2 秒并松手，预期按住时出现 Bot 色波形/计时/「松开发送 · 上滑取消」浮层，松手后出现「正在识别」浮层，识别完成后自动将识别文字发给「小菜」并收到回复、输入框清空。
3. 确认后发送模式：切换到「确认后发送」，回到聊天页按住麦克风 2.2 秒并松手，预期按住时提示「松开填入输入框 · 上滑取消」，松手识别后文字填入可编辑输入框而不发送，点击输入框修改后再点「发送」才发出修改后的正文。
4. 边界：未配置提示、首次麦克风权限弹窗中断与授权后不偷录、上滑进入红底「松开取消录音」后松手取消、短按误触提示「说话时间太短，请按住麦克风」、直接发送下草稿非空自动回退填入输入框、识别中点 `×` 取消并丢弃迟到结果、按住中 `HOME` 退后台中断不误发、识别返回 500 错误时保留已有草稿不发送。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 / 产物 |
| --- | --- | --- | --- |
| `nsh check apps/mobile` | `0` / 0 诊断 | 通过 | 包含于 `verify check` |
| `node --test apps/mobile/tests/*.test.mjs` | `0` / 25 通过（含 `voice-config.test.mjs` 6 项） | 通过 | 包含于 `verify check` |
| `cd apps/mobile && nsh test tests/voice.test.tsx` | `0` / 9 通过 | 通过 | 包含于 `verify check` |
| `DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh` | `0` / 前后同源与 `dev` 预检通过 | 通过 | [apk-sha256.txt](artifacts/apk-sha256.txt) |
| `pnpm --silent verify check`（最终修改后） | `0` / `ok: true`，全量门禁通过 | 通过 | [verify-check.json](artifacts/verify-check.json) |

`android-logcat.log` 检查：`FATAL EXCEPTION = 0`、`unknown class = 0`、API Key（`qa-key`）命中 `0` 次。

## 原生截图与实际对比

| 检查项与位置 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- |
| 新版输入栏与未配置提示 | [02-chat-idle](screenshots/02-chat-idle.png) · [03-unconfigured](screenshots/03-unconfigured.png) | 输入框与右侧 `mobile-voice-hold` 位于同一圆角胶囊内无多余下划线或裁切；未配置时点击提示「请先在「我的设置」配置语音识别」 | 通过 |
| 设置页双模式说明与连接测试 | [04-settings-confirm](screenshots/04-settings-confirm.png) · [05-settings-direct](screenshots/05-settings-direct.png) · [06-voice-test-passed](screenshots/06-voice-test-passed.png) | 两种模式说明均明确写明「按住聊天麦克风录音，松开识别后…」；小米 MiMo 测试连接通过并保存 | 通过 |
| 首次权限弹窗（修复前问题及修复后复验） | [07-permission-prompt](screenshots/07-permission-prompt.png) · [08-permission-granted-idle](screenshots/08-permission-granted-idle.png) | 初版在权限弹窗背后曾露出 `0:00 / 1:00` 浮层并提示过短；改为仅在 `recording` 显示 `holding` 且 `>=400ms` 区分权限提示后，弹窗背后无假录音条，授权后立即停止录音、0 次识别调用与 0 条消息 | 通过 |
| 直接发送：按住录音 → 识别中 → 自动发送与回复 | [09-direct-holding](screenshots/09-direct-holding.png) · [10-direct-recognizing](screenshots/10-direct-recognizing.png) · [11-direct-sent-replied](screenshots/11-direct-sent-replied.png) | 按住时弹出 Bot 蓝色波形、`0:01 / 1:00` 与「松开发送 · 上滑取消」，麦克风变蓝圆；松手出现三点动画「正在识别」与右侧 `×`；完成后「帮我整理今天会议纪要」自动发送并收到 Bot 回复，输入框保持清空 | 通过 |
| 确认后发送：按住录音 → 填入输入框 → 编辑后手动发送 | [12-confirm-holding](screenshots/12-confirm-holding.png) · [13-confirm-filled](screenshots/13-confirm-filled.png) · [14-confirm-edited](screenshots/14-confirm-edited.png) · [15-confirm-manual-sent](screenshots/15-confirm-manual-sent.png) | 按住时提示「松开填入输入框 · 上滑取消」；松手后「明天上午十点评审」填入输入框且未发送；点击追加 ` OK` 后点发送，发出「明天上午十点评审 OK」并收到回复 | 通过 |
| 上滑取消与短按防误触 | [16-slide-cancel-active](screenshots/16-slide-cancel-active.png) · [17-slide-cancel-done](screenshots/17-slide-cancel-done.png) · [18-short-tap](screenshots/18-short-tap.png) | 上滑超过 `64pt` 后浮层切为红底红框红字「松开取消录音」、麦克风按钮变红底 `×`；松手提示「已取消」且未调 ASR/未发送；轻点麦克风提示「说话时间太短，请按住麦克风」 | 通过 |
| 直接发送草稿保护、识别取消、退后台中断与 500 失败 | [19-direct-draft-fallback](screenshots/19-direct-draft-fallback.png) · [20-recognizing-cancelled](screenshots/20-recognizing-cancelled.png) · [21-background-interrupted](screenshots/21-background-interrupted.png) · [22-asr-500-error](screenshots/22-asr-500-error.png) | 直接发送下输入框已有 `Draft:` 时自动回退填入 `Draft:补充说明` 而不误发；识别中点 `×` 提示「已取消」且 8s 迟到结果被丢弃（注：前一次脚本调试因 `uiautomator dump` 等待 `PulsingDots` 动画超时曾发过一条历史气泡，本轮重跑验证 8→8 消息未增）；`HOME` 退后台回到前台立即中止不发 ASR；HTTP 500 显示红字并保留 `KeepDraft` 草稿 | 通过 |

- 是否实际打开原图：是，上述 22 张关键截图均逐张通过 `read_file` 查看，分辨率均为 `1080×2400`。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物 | 结论 |
| --- | --- | --- | --- | --- |
| 直接发送（`帮我整理今天会议纪要`） | 传 16kHz 单声道 WAV 到 `/v1/chat/completions`（`api-key` 头），自动经 `message.send` 写入账本 | ASR 收到 `70444 B`（`2200ms`、16kHz、单声道、16-bit）WAV；账本写入用户消息与 Bot 回复 | [lab-state.json](artifacts/lab-state.json) | 通过 |
| 确认后发送（`明天上午十点评审` → 编辑为 `明天上午十点评审 OK`） | 识别后不写账本；编辑后手动点发送才写入修改后文本 | ASR 识别后账本数不变；手动点击发送后账本写入 `明天上午十点评审 OK` | [lab-state.json](artifacts/lab-state.json) | 通过 |
| 首次权限、上滑取消、短按、退后台中断 | 不触发 ASR 识别请求，不写账本 | 对应操作期间 `asrCalls` 与 `messages` 计数均零增长 | [lab-state.json](artifacts/lab-state.json) | 通过 |
| 草稿非空回退、识别中取消、ASR 500 失败 | 即使在直接发送模式下也绝不写入账本并保留原草稿 | `Draft:补充说明` 留框不发；识别取消后等待 `8.2s` 消息数 `8 -> 8` 不变；500 失败消息数不变且保留 `KeepDraft` | [lab-state.json](artifacts/lab-state.json) | 通过 |

## 失败、未验证项与复验

- **模拟器真实语音与有效云端 Key**：Android 模拟器 `pa` 音频驱动在本机无法采集真实人声，上传 WAV 内容为静音帧（`rms=0`）；且本轮使用本地 OpenAI 兼容替身识别服务（`127.0.0.1:29991`），未使用有效真机小米/百炼 API Key 在实体手机联网录音识别。复验方法：在实体 Android 手机安装正式打包 APK，填写有效 API Key 并分别在两种模式下按住麦克风说话验证真实人声转写。
- **其它未覆盖**：`60` 秒自动上限在无界面 `voice.test.tsx` 已验证，模拟器未长按满 `60` 秒；未执行正式版本发包（未修改 `versionCode` 或写入 `dist/`）。
- 关联功能地图：[android.md](../../../../references/features/android.md)。

## 最终结论

- 代码检查：通过（`nsh check apps/mobile`、`apps/mobile/tests/*.test.mjs` 25/25、`tests/voice.test.tsx` 9/9、隔离 QA APK 构建预检/复检及全量 `pnpm --silent verify check` 全项通过）。
- 原生显示：通过（输入栏布局、Bot 色按住录音浮层、识别中胶囊、红底上滑取消态及错误/提示均实机看图核对无遮挡与裁切）。
- 实际交互：通过（两种模式按住-松手及全部取消/中断/失败保护均在 Android 15 模拟器实测通过）。
- 真实业务：隔离真实 `CoordinatorServer` + `DeepBotApp` 账本与本地 ASR 替身通过；实体手机人声与真实有效云端 API Key 未验证（已注明）。

对话中展示的最终结果图片：`screenshots/09-direct-holding.png`、`screenshots/10-direct-recognizing.png`、`screenshots/11-direct-sent-replied.png`、`screenshots/12-confirm-holding.png`、`screenshots/13-confirm-filled.png`、`screenshots/15-confirm-manual-sent.png`、`screenshots/16-slide-cancel-active.png`。
