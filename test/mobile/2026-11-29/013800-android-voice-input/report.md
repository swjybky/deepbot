# Android 聊天语音输入验证记录

- 时间与时区：2026-11-29 01:05 – 01:45 PST（`America/Los_Angeles`）
- 验证人：agent（DeepBot 主工作树 `/home/swj/project/deepbot`）
- 目标/触发条件：用户要求 Android 聊天页支持语音输入，文字和录音两种模式自然切换，录音结束后自动识别。配置入口放在手机首页左上角头像打开的「我的设置」，支持小米和阿里云两家识别服务及模型配置。发送方式分「直接发送」和「确认后发送」两种。权限、取消和识别失败都要有反馈，不能误发、丢草稿、重复发送或串到别的 Bot。
- 代码：Git HEAD `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`，以下改动均未提交：
  - 新增：[voice.ts](../../../../apps/mobile/ui/voice.ts)、[voice-config.ts](../../../../apps/mobile/ui/voice-config.ts)、[VoiceRecorder.java](../../../../apps/mobile/android-host/java/app/deepbot/mobile/VoiceRecorder.java)、[VoiceFixture.tsx](../../../../apps/mobile/VoiceFixture.tsx)、[voice.test.tsx](../../../../apps/mobile/tests/voice.test.tsx)、[voice-config.test.mjs](../../../../apps/mobile/tests/voice-config.test.mjs)
  - 修改：[App.tsx](../../../../apps/mobile/App.tsx)、[client.ts](../../../../apps/mobile/ui/client.ts)、[storage.ts](../../../../apps/mobile/ui/storage.ts)、[MainActivity.java](../../../../apps/mobile/android-host/java/app/deepbot/mobile/MainActivity.java)、[Vault.java](../../../../apps/mobile/android-host/java/app/deepbot/mobile/Vault.java)、[AndroidManifest.xml](../../../../apps/mobile/android-host/AndroidManifest.xml)、[nsh.json](../../../../apps/mobile/nsh.json)、[icons.ts](../../../../apps/desktop/ui/theme/icons.ts)（新增 `keyboard`）、[android.md](../../../../references/features/android.md)、[README.md](../../../../apps/mobile/README.md)
  - 版本号 `1.3.0`/`9` 未改。
- 环境：Linux；Android 15（API 35）隔离模拟器 `deepbot_qa_api35`，序列号 `emulator-5584`，启动参数 `-read-only -no-snapshot-save -no-window -gpu swiftshader_indirect -allow-host-audio`，屏幕 `1080×2400`、`420 dpi`；`nsh 0.4.0 (e626a8d)`，JDK 17，Android SDK 36。与并行的 Android 迁移审计约定了模拟器分工并已通知对方；对方只读，没有共用实例。
- 数据：隔离目录 `/var/tmp/deepbot-voice/lab`。其中协调服务为 `CoordinatorServer`，地址 `127.0.0.1:29989`；归属电脑是真实的 `DeepBotApp` sidecar，模型用脚本替身；识别服务替身在 `127.0.0.1:29991`，按两家的 OpenAI 兼容格式应答，会检查上传的 WAV 文件头和音量。手机通过 `adb reverse` 访问它们。未写入 `dist/`，未触碰 `~/.deepbot`、实体手机和用户凭据。验证用 APK 为 `/var/tmp/deepbot-voice/DeepBot-Android-voice.apk`，SHA-256 见 [apk-sha256.txt](artifacts/apk-sha256.txt)。
- 参照：小米 MiMo 语音识别[官方文档](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/audio/Speech-Recognition)；阿里云百炼 Qwen-ASR [API 参考](https://help.aliyun.com/zh/model-studio/qwen-asr-api-reference)。
- 总结论：**通过，范围见「失败、未验证项」**。功能、两种发送方式、主要失败和取消路径都已在 Android 模拟器上实际操作。两家云服务只用无效 Key 实测了接口可达和鉴权失败处理，带有效 Key 的真实识别未验证，因为没有 DeepBot 可用的凭据。

## 复现与预期

1. 前置条件：手机登录隔离账号，归属电脑在线，有「小菜」「小器」两个 Bot。
2. 入口：首页左上角 `D` 头像（无障碍名「我的设置」）→「我的设置」→「语音输入」分组 →「语音识别」行进入识别服务页，再选择服务、填写 Key/模型/地址/语言。保存后，「发送方式」分段即时生效。
3. 聊天页：输入框右侧有麦克风，点击后切到「点击说话」；录音时显示波形、计时、取消和完成按钮，点完成后自动识别。识别结果按发送方式直接发送，或者填进输入框等用户修改后再发。
4. 边界：未配置服务、拒绝麦克风权限、录音过短、取消录音、识别中取消、识别中切换 Bot、草稿已有内容时选了直接发送、录音中退到后台、服务返回 401/500、网络失败。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `nsh check apps/mobile` | `0` / 0 诊断 | 通过 | [nsh-check.log](logs/nsh-check.log) |
| `node --test apps/mobile/tests/*.test.mjs` | `0` / 19 通过（新增 `voice-config.test.mjs` 6 项） | 通过 | [mobile-tests.log](logs/mobile-tests.log) |
| `cd apps/mobile && nsh test tests/voice.test.tsx` | `0` / 7 通过 | 通过 | [voice-nsh-test.log](logs/voice-nsh-test.log) |
| `apps/mobile/android-host/build.sh /var/tmp/deepbot-voice/DeepBot-Android-voice.apk` | `0` | 通过 | [apk-build.log](logs/apk-build.log) |
| `pnpm --silent verify check`（最后一次改动后，run `10efcb67a6d94f26`） | `0` / `ok: true`，16/16 passed，含 `mobile-types`、`mobile-tests`（25 项）、`mobile-nsh-tests`（其中 `voice.test.tsx` 7 项）、`android-release-precheck` | 通过 | [verify-check.json](artifacts/verify-check.json) |

前面三行手机端检查是开发过程中单独执行的。收尾时并行任务已把这几项并入 `verify check`，最后一次全量检查也覆盖了它们。收尾期间有三次全量检查没有通过：一次是 `agent-types`，一次是 `rules-tests`，一次是功能地图和 `FileViewer` 契约。三次失败都出在其它线程当时正在修改的文件上（`packages/agent/src/multihost`、`scripts/check-*`、`App.tsx` 的 `markdownImageSource`），不涉及语音相关代码；另有一次是共享 Rust 构建锁超时。等那些改动落定后，全量检查通过。logcat 检查：`FATAL EXCEPTION = 0`；搜索 Key 字样（`qa-key`、`sk-invalid`）命中 0 次。logcat 在最后一次覆盖安装时清空过，只覆盖确认模式、后台中断和编辑发送这几段，见 [android-logcat.log](logs/android-logcat.log)。

## 原生截图与实际对比

主图：

![语音输入主图](screenshots/summary-voice-input.png)

动图（12 帧：文字 → 语音 → 权限 → 录音 → 识别 → 直接发送 → 取消 → 识别中切到小器 → 结果回到小菜草稿 → 确认填入 → 修改 → 手动发送）：[voice-input-flow.gif](screenshots/voice-input-flow.gif)

| 检查项 | 本次原生图片 | 实际查看结果 | 结论 |
| --- | --- | --- | --- |
| 我的设置入口与语音分组 | [00](screenshots/00-settings-before-config.png) · [07](screenshots/07-settings-configured-direct.png) | 标题为「我的设置」；「语音输入」分组位于账号头部和「设备」之间，未配置时显示「未配置」，保存后显示「小米 MiMo」；发送方式分段的选中态和说明文字随选项变化 | 通过 |
| 识别服务页 | [03](screenshots/03-voice-page-default.png) · [05](screenshots/05-aliyun-real-endpoint-invalid-key.png) · [33](screenshots/33-aliyun-saved-state.png) | 两家服务切换后，各自的默认模型和预置地址都正确。Key 输入框遮蔽显示；已保存的 Key 不回填，占位符为「已保存，留空保持不变」 | 通过 |
| 测试连接 | [04](screenshots/04-xiaomi-real-endpoint-invalid-key.png) · [06](screenshots/06-xiaomi-test-passed.png) | 真实官方地址配无效 Key，显示红字「语音识别 API Key 无效或无权使用该模型」；替身地址显示绿色「连接成功」（该截图在把文案改成带空格的「小米 MiMo 连接成功」之前拍摄） | 通过 |
| 文字与语音模式切换 | [20](screenshots/20-chat-text-mode-with-mic.png) · [21](screenshots/21-voice-mode-no-keyboard.png) | 麦克风在输入框内右侧，切换后同一位置变为键盘图标，输入框原位变为「点击说话」，加号和发送按钮不移动，键盘自动收起 | 通过 |
| 未配置时点麦克风 | [02](screenshots/02-voice-unconfigured.png) | 停留在文字模式，并提示「请先在「我的设置」配置语音识别」 | 通过 |
| 权限请求与拒绝 | [11](screenshots/11-permission-prompt.png) · [12](screenshots/12-permission-denied.png) | 弹出系统权限框；拒绝后提示「需要麦克风权限才能语音输入」，再次点击会重新请求，允许后开始录音 | 通过 |
| 录音中 | [35](screenshots/35-recording-xiaoqi.png) | 整行切换为录音栏：取消按钮、Bot 色波形、`0:03 / 1:00` 计时、Bot 色完成按钮；系统栏显示麦克风指示 | 通过 |
| 识别中 | [22](screenshots/22-recognizing.png) | Bot 色三点动画加「正在识别」，完成按钮置灰，取消按钮可用 | 通过 |
| 直接发送 | [16](screenshots/16-direct-replied.png) | 识别结果作为用户消息发出，Bot 随后回复；输入区回到「点击说话」 | 通过 |
| 确认后发送 | [36](screenshots/36-confirm-filled.png) · [39](screenshots/39-confirm-edited-draft.png) · [40](screenshots/40-confirm-edited-sent.png) | 识别文字填入输入框后自动切回文字模式，不会发出；修改后手动点发送，发出的是修改后的文字 | 通过 |
| 取消 | [23](screenshots/23-cancel-recording-toast.png) · [24a](screenshots/24a-recognizing-before-cancel.png) · [24](screenshots/24-cancel-recognizing.png) | 录音中或识别中都可以取消，取消后提示「已取消」，迟到的识别结果被丢弃 | 通过 |
| 录音过短 | [26](screenshots/26-too-short.png) | 提示「说话时间太短」，不调用识别服务 | 通过 |
| 服务失败 | [25](screenshots/25-service-error.png) | 显示红字「识别服务暂时不可用（500）」，草稿不变 | 通过 |
| 识别中切换 Bot | [27](screenshots/27-switched-to-xiaoqi.png) · [28](screenshots/28-xiaocai-draft-restored.png) | 切到小器后小器的输入框为空；识别结果写回小菜的草稿，回到小菜时以文字模式显示，两个 Bot 都没有收到消息 | 通过 |
| 直接发送但草稿已有内容 | [29](screenshots/29-direct-with-draft-filled.png) | 结果接在已有草稿后面，提示「已填入输入框，确认草稿后再发送」，不自动发送 | 通过 |
| 录音中退到后台 | [38](screenshots/38-background-interrupted.png) | 回到前台时已回到「点击说话」，没有发起识别请求，麦克风指示消失 | 通过 |

- 是否实际打开原图：是，上表中的截图都逐张打开核对过，尺寸均为 `1080×2400`。
- 第一版 APK 的问题与修复：录音开始后旧的权限提示仍然显示，见 [13-f2](screenshots/13-recording-f2.png)，已改为开始录音时清除；点麦克风会顺带弹出键盘，见 [02](screenshots/02-voice-unconfigured.png)，已改为切换和开始录音时收起键盘；回到草稿非空的会话时，语音模式会把草稿文字遮住，已改为这种情况下切回文字模式。上表其余截图均来自修复后的构建。[13-f1](screenshots/13-recording-f1.png)、[14](screenshots/14-recognizing.png)、[15](screenshots/15-direct-sent.png) 是修复前构建的过程图。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- |
| 小米，直接发送，录音后点完成 | 上传 WAV 到 `/v1/chat/completions`，使用 `api-key` 头，模型 `mimo-v2.5-asr`，`asr_options.language=auto`；识别后经原发送链路写入小菜账本 | 替身收到合法的 16 kHz、单声道、16 bit WAV（例如 `durationMs` 10900、1500），认证方式为 `api-key`，Key 长度 13；账本新增「今天下午三点提醒我开会」「帮我整理本周的会议纪要」，`requestId` 为 `peer:` 前缀 | [lab-state.json](artifacts/lab-state.json) | 通过 |
| 阿里云，确认后发送 | 请求发往 `/compatible-mode/v1/chat/completions`，使用 `Bearer`，模型 `qwen3-asr-flash`，语言为自动时不带 `asr_options`；识别后不写账本 | 请求与预期一致；账本只有用户手动发送的「明天上午十点和产品评审」和修改后的「周五前提交周报 OK」 | [lab-state.json](artifacts/lab-state.json) | 通过 |
| 识别中取消、识别中切换 Bot、草稿非空时直接发送 | 已调用识别，但不写入任何账本 | 每次都有对应的识别调用，账本消息数不变（9→10 次调用时消息仍为 4 条，依此类推） | [lab-state.json](artifacts/lab-state.json) | 通过 |
| 真实官方接口可达性（无效 Key） | 四个官方地址都返回鉴权失败 | 小米按量付费、Token Plan、百炼北京、新加坡均返回 `401`；手机端「测试连接」对小米和百炼均显示「API Key 无效」 | [live-endpoint-probes.jsonl](artifacts/live-endpoint-probes.jsonl)、截图 04 和 05 | 通过 |

## 云服务实测覆盖

| 服务 | 真实官方接口 | 替身 |
| --- | --- | --- |
| 小米 MiMo `mimo-v2.5-asr` | 地址、路径、`api-key` 头与无效 Key 的 401 错误格式均已从主机和手机实测。**有效 Key 下的真实识别未验证**：KeePassXC 中没有小米 MiMo 凭据 | 请求格式、WAV 上传、直接发送、填入草稿、401/500/断网等错误路径（无界面测试和模拟器） |
| 阿里云百炼 `qwen3-asr-flash` | 北京和新加坡兼容地址、`Bearer` 头与无效 Key 的 401（`invalid_api_key`）已实测。**有效 Key 下的真实识别未验证**：KeePassXC 中的百炼 Key 都属于其它项目（`qwen-business`、`aqua-local-aqua-agent-qwen-token`、`muti-agents-local-qwen-token`），未经授权不挪用 | 请求格式、确认后发送、修改后发送（模拟器）；Bearer 和省略 `asr_options`（无界面测试） |

## 失败、未验证项与复验

- **真实语音内容**：模拟器的 `pa` 音频驱动初始化失败（[emulator.log](logs/emulator.log) 中有 `Could not init 'pa' audio driver`），录到的 WAV 文件头和时长正确，但内容全为 0（`rms=0`），所以录音波形的起伏和真实语音识别都没有验证。复验方法：在实体手机安装验证包，用有效 Key 说一句话。
- **有效 Key 下的云识别**：缺少可用于 DeepBot 的凭据，原因见上一节。复验方法：在「我的设置 → 语音识别」填入有效 Key，先点「测试连接」，再在聊天里说话。
- **已有问题（本次没有引入）**：Android 多行输入框不会自动增高，长草稿的第二行会被裁掉。安装改动前的 QA 包对比可复现同样现象，见 [32 改动前](screenshots/32-baseline-before-voice-multiline.png) 和 [31 改动后](screenshots/31-multiline-draft.png)。语音填入草稿后更容易碰到这个问题，建议另开任务修复。
- **其它未覆盖**：录满 60 秒自动结束只有无界面测试覆盖，模拟器未实测；Android 9–14、实体手机和厂商权限弹窗未覆盖；没有正式打包，也没有安装到用户设备。
- 关联功能地图：[android.md](../../../../references/features/android.md)。

## 最终结论

- 代码检查：通过（`nsh check`；全量 `verify check` 16/16，其中 mobile 测试 25/25，`voice.test.tsx` 7/7）。
- 原生显示：通过（设置入口、识别服务页、文字/语音切换、录音、识别、成功和失败反馈均已在模拟器上逐张看图核对）。
- 实际交互：通过（直接发送、确认后发送并修改、取消、过短、权限拒绝、识别中切换 Bot、后台中断）。
- 真实业务：替身完整通过；真实官方接口只验证到可达和鉴权失败，有效 Key 下的真实识别未验证。

对话中展示的最终结果图片：`screenshots/summary-voice-input.png`（主图）、`screenshots/voice-input-flow.gif`（流程动图）。
