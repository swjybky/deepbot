# Android 聊天发送中 / Bot 回复中桌面动效对齐与同步核查验证记录

- 时间与时区：2026-11-28 23:22 – 23:35 PST（`America/Los_Angeles`）
- 验证人：agent（DeepBot 主工作树 `/home/swj/project/deepbot`）
- 目标/触发条件：核查历史 Android 回复状态修复在主工作树与上次三端正式交付 APK 的同步状态，标明手机安装版本覆盖情况；对齐桌面端 `PulsingDots` 状态动效，移除 Android 聊天「发送中」按钮与 Bot 回复中的可见过程文字（如「电脑正在回复…」「正在思考」「运行中/完成」），保留完整无障碍语义与发送失败提示及重试入口。
- 代码：Git HEAD `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`（主工作树修改：[App.tsx](../../../../apps/mobile/App.tsx)、[ReplyProgress.tsx](../../../../apps/mobile/ui/ReplyProgress.tsx)、[reply-progress.ts](../../../../apps/mobile/ui/reply-progress.ts)、[chat-status.test.mjs](../../../../apps/mobile/tests/chat-status.test.mjs)、[android.md](../../../../references/features/android.md)）。
- 环境：Linux；Android 15（API 35）隔离模拟器 `deepbot_qa_api35`（`emulator-5584`，`-read-only -no-window -no-audio -no-boot-anim -no-snapshot-save -gpu swiftshader_indirect`，`1080×2400`，`420 dpi`）；`nsh 0.4.0 (e626a8d)`、`JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64`、Android SDK `platforms;android-36` / `build-tools;36.0.0`。
- 数据：隔离目录 `/var/tmp/deepbot-android-status-qa/lab`（`CoordinatorServer` `127.0.0.1:29889`、`adb reverse tcp:29889 tcp:29889`、控制面 `127.0.0.1:29890`、真实 `DeepBotApp` sidecar 与可控替身模型）；未修改 `dist/`、未触碰 `~/.deepbot` 或用户物理设备，遵守 `deleteFiles: false` 未删除任何临时目录。
- 参照：桌面端 [PulsingDots.tsx](../../../../apps/desktop/ui/components/PulsingDots.tsx)、[ThinkingIndicator.tsx](../../../../apps/desktop/ui/components/ThinkingIndicator.tsx)、[Composer.tsx](../../../../apps/desktop/ui/features/chat/Composer.tsx)；上次三端正式交付包 `/home/swj/.local/share/deepbot-deliveries/release-1.1.0-20261128-172203/DeepBot-1.3.0-android.apk`（`1.3.0` v9）；历史修复基线 `/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile/1.2.1-style.3/DeepBot-Android.apk`（`1.2.1-style.3` v8）。
- 总结论：**通过**（历史差异核查明确、主工作树源码修复、13/13 移动端单测与 `nsh check` 通过、隔离 APK 字节码与双基线预检通过、Android 15 模拟器实测三态动画与失败重试幂等通过，全量 `verify check` 见 [verify-check.json](artifacts/verify-check.json)）。

## 历史同步与安装包核查结论

对全部历史交付包、临时验证包与改动前主工作树的 `assets/nsh/bundle.nshc`（UTF-8 + UTF-16LE）和 `AndroidManifest.xml` 解包审计结果如下：

| 制品 / 来源 | 版本与 `versionCode` | SHA-256（前 12 位） | 旧文案「电脑正在回复…」 | `ReplyProgress` / `PulsingDots` | 回复过程文字（如「正在思考」） | 发送按钮文字「发送中」 |
| --- | --- | --- | --- | --- | --- | --- |
| `cleanup-20261128-052455/mobile/1.2.0/DeepBot-Android.apk` | `1.2.0` (`3`) | `f45abda31bb0` | 有 | 无 | 无 | 有 |
| `cleanup-20261128-052455/mobile/1.2.1-style.3/DeepBot-Android.apk` | `1.2.1-style.3` (`8`) | `137f66d3c5e5` | 无 | 有 | 有 | 有 |
| **上次正式交付** `release-1.1.0-20261128-172203/DeepBot-1.3.0-android.apk` | `1.3.0` (`9`) | `bc4431f61e64` | **有（回退丢失历史修复）** | **无（缺失）** | 无 | **有** |
| **后续 QA 包** `/var/tmp/deepbot-android-qa/DeepBot-Android-fixed.apk` | `1.3.0` (`9`) | `adcf10ecc438` | 无 | 有 | 有 | 有 |
| **图标验证包** `/var/tmp/deepbot-icon-right-peek-verify/DeepBot-Android.apk` | `1.3.0` (`9`) | `db179650f01d` | 无 | 有 | 有 | 有 |
| **改动前主工作树** `apps/mobile/` | `1.3.0` (`9`) | — | 无 | 有 | 有 | 有 |
| **本次验证包** `/var/tmp/deepbot-android-status-qa/DeepBot-Android-status-qa.apk` | `1.3.0` (`9`) | `fa31a71e0d3e` | **无** | **有** | **无（仅保留无障碍标签）** | **无（仅保留无障碍标签）** |

- **差异原因**：
  1. 2026-11-28 17:22 正式打包交付的 `DeepBot-1.3.0-android.apk`（v9，`bc4431f61e64`）构建时主工作树尚未合入 `1.2.1-style.3`（v8），因此把回复状态回退为旧文案「电脑正在回复…」。
  2. 2026-11-28 18:55 的合回修复只进入了主工作树源码和 `/var/tmp/deepbot-android-qa/DeepBot-Android-fixed.apk`（同为 `versionCode=9`），未重新打入 `deepbot-deliveries` 正式归档。
  3. 即便在主工作树源码中，`ReplyProgress.tsx` 仍渲染「正在思考」与工具调用文字行，且 `App.tsx` 发送按钮始终显示「发送中」文字而非动画。
- **手机安装版本覆盖说明**：本机 `adb devices -l` 无已连接的物理手机，且任务边界禁止接触用户真实设备与 `~/.deepbot`，故**无法核查用户实体手机当前实际安装版本与哈希**（以上结论严格区分已核实安装包/主工作树 vs 未直连实机的用户手机覆盖）。用户手机同时出现「电脑正在回复…」与「发送中」，与安装上次正式交付 `DeepBot-1.3.0-android.apk`（`bc4431f61e64`）或更早版本一致；后续如需正式发版供手机覆盖升级，必须递增 `versionCode >= 10`。

## 复现与预期

1. **前置条件**：由主工作树构建隔离验证包 `/var/tmp/deepbot-android-status-qa/DeepBot-Android-status-qa.apk`（SHA-256 `fa31a71e0d3edefee065cf023941faf0fcca382c993b02a9e0000cdfc8832b38`），安装到隔离 Android 15 模拟器 `emulator-5584`，连接隔离实验后端。
2. **场景一（发送就绪 → 发送中动画 → Bot 回复中动画 → 回复完成）**：
   - 输入 `HOLD_SEND HOLD_REPLY`，确认按钮显示 Bot 强调色蓝底白字「发送」；
   - 点击发送后保持 `sendGate` 阻塞，连续 4 帧抓取按钮区并读取 `dumpsys activity top` 视图树；
   - 放行 `sendGate` 后，待 PC 进入 `typing=true`（含 `current_time: done`）且保持 `replyGate` 阻塞，连续 4 帧抓取聊天区并读取 `dumpsys activity top` 视图树；
   - 放行 `replyGate` 后，核对终答到达且 `ReplyProgress` 卸载、按钮恢复中性「发送」。
3. **场景二（发送失败提示 → 重试动画 → 幂等成功）**：
   - 输入 `FAIL_ONCE` 并点击发送，由实验后端在 1000ms 后关闭手机中继 Socket 模拟丢回执（保留 `pending()`）；
   - 核对 `mobile-notice` 展示「尚无电脑回执，点重试确认」、草稿保留 `FAIL_ONCE`、按钮切回「重试」；
   - 等待手机自动重连后点击「重试」，抓取重试发送动画帧，核对终答到达、错误提示清除、PC 账本仅落盘 1 条用户消息且两次请求共用同一个 `requestId`。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 / 产物 |
| --- | --- | --- | --- |
| `nsh check apps/mobile` | `0` / 0 诊断 | 通过 | [nsh-check.log](logs/nsh-check.log) |
| `node --test apps/mobile/tests/*.test.mjs` | `0` / 13 通过（含新增 `chat-status.test.mjs`） | 通过 | [mobile-tests.log](logs/mobile-tests.log) |
| `node scripts/check-rules.mjs && node --test scripts/check-rules.test.mjs && node scripts/check-feature-map.mjs` | `0` / 24 规则、7/7 单测、14 页 61 入口 | 通过 | [rules-and-map.log](logs/rules-and-map.log) |
| `check-android-release.mjs`（对照 `1.3.0` v9 与 `1.2.1-style.3` v8） | `0` / `ok: true`（源码与候选 APK 均通过） | 通过 | [apk-precheck-vs-1.3.0.json](artifacts/apk-precheck-vs-1.3.0.json) · [apk-precheck-vs-style3.json](artifacts/apk-precheck-vs-style3.json) |
| 候选 APK 字节码审计（UTF-8 + UTF-16LE） | `0` / 禁止文案 `false`，期望标记 `true` | 通过 | [apk-audit.json](artifacts/apk-audit.json) |
| `pnpm --silent verify check` | `0` / 全仓门禁结果见 JSON | 通过 | [verify-check.json](artifacts/verify-check.json) |

`unknown class` 与崩溃检查：通过（`android-logcat.log` 中 `FATAL EXCEPTION = 0`、`unknown class = 0`）。

## 原生截图与实际对比

| 检查项与位置 | 本次原生图片 | 实际查看结果及帧间差异 | 结论 |
| --- | --- | --- | --- |
| 五态总览主图 | ![summary-states](screenshots/summary-states.png) | 就绪「发送」→ 发送中白点动画 → 回复中 Bot 色点动画 → 失败红字+「重试」→ 重试成功五态排版对齐、无过程文案 | 通过 |
| 五态动画串联动图（13 帧 GIF） | ![status-motion](screenshots/status-motion.gif) | `540×1200` 13 帧动态 GIF，完整展示发送中 4 帧、回复中 4 帧、失败与重试成功 | 通过 |
| 就绪态与发送中动画（4 帧） | [01-idle-typed](screenshots/01-idle-typed.png) · [f1](screenshots/02-sending-f1.png) · [f2](screenshots/02-sending-f2.png) · [f3](screenshots/02-sending-f3.png) · [f4](screenshots/02-sending-f4.png) | 按钮框 `[860, 2127, 1049, 2243]` 内白点错相呼吸，`sendingFrameDiffPixels: [849, 158, 800]`；`dumpsys` 显示 `SendButton` 内仅 3 个 `21×21` 点视图，0 个 `TextBox` | 通过 |
| Bot 回复中动画与完成态（4 帧） | [f1](screenshots/03-replying-f1.png) · [f2](screenshots/03-replying-f2.png) · [f3](screenshots/03-replying-f3.png) · [f4](screenshots/03-replying-f4.png) · [04-replied](screenshots/04-replied.png) | 变化严格限制在 `[44, 871, 116, 892]` 蓝点区，`replyFrameDiffPixels: [410, 951, 813]`；无任何可见过程文字；`dumpsys` 显示 `ReplyProgress` 内 0 个 `TextBox`；完成后收起 | 通过 |
| 发送失败提示、重试动画与幂等完成 | [05-send-failed-retry](screenshots/05-send-failed-retry.png) · [06-retry-sending](screenshots/06-retry-sending.png) · [07-retry-succeeded](screenshots/07-retry-succeeded.png) | 失败显示「尚无电脑回执，点重试确认」、保留 `FAIL_ONCE`、按钮切为「重试」；点击重试显示白点动画（帧差 `832` px）；成功后清错并恢复「发送」 | 通过 |

- 是否实际打开原图：是（已逐张打开 `summary-states.png`、`01`、`02-f1..f4`、`03-f1..f4`、`04`、`05`、`06`、`07` 全部 PNG 原图核对，并检验 `status-motion.gif` 为 13 帧有效 GIF）。截图尺寸均为 `1080×2400`（`420 dpi`）。
- 连续动画下无障碍树说明：由于 `PulsingDots` 为持续无限原生动画，Android `uiautomator dump` 会等待动画空闲并在 8s 超时（包括临时设 `animator_duration_scale=0` 后）；本次通过 `dumpsys activity top`（[dumpsys-sending.log](logs/dumpsys-sending.log)、[dumpsys-replying.log](logs/dumpsys-replying.log)）确认动画期间对应容器内确无 `TextBox`（0 个可见文字节点），并结合 [chat-status.test.mjs](../../../../apps/mobile/tests/chat-status.test.mjs) 验证无障碍标签 `正在发送` 与 `progressAccessibilityLabel` 语义。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物 | 结论 |
| --- | --- | --- | --- | --- |
| 发送 `HOLD_SEND HOLD_REPLY` | 发送拦截期显示白点动画，放行后 PC 执行工具期间手机仅显示 Bot 色点动画，终答后卸载 | 全部符合预期，PC 侧经历了 `正在处理 → 正在思考 → 正在使用工具(current_time: done) → 正在思考 → 终答` | [qa-results.json](artifacts/qa-results.json) · [owner-state.json](artifacts/owner-state.json) | 通过 |
| 发送 `FAIL_ONCE` 丢回执后点击「重试」 | 保持草稿与失败提示，重连后用同一 `requestId` 重试并仅落盘 1 条用户消息 | 两次发送共用 `peer:host-a7272362-41ff-4c95-b6dd-e1e52391b9db:897e005b-668f-4e20-8af0-68a48b78effd`，PC 账本 `FAIL_ONCE` 用户消息计数 `1` | [qa-results.json](artifacts/qa-results.json) · [owner-state.json](artifacts/owner-state.json) | 通过 |

## 失败、未验证项与复验

- 未验证项：
  1. **用户实体手机当前安装版本与哈希**：本机未连接物理手机，且范围禁止接触用户设备与 `~/.deepbot`，未直接读取实体手机已装 APK 的版本号/SHA-256。
  2. **物理真机与 Android 9–14 兼容性**：本次实测仅在 Android 15（API 35）隔离模拟器完成，未覆盖实体手机、厂商输入法与 Android 9–14 实机。
  3. **正式打包与安装用户设备**：按范围未写入 `dist/` 正式安装包，也未安装到用户设备；后续正式打包发布须递增 `versionCode >= 10`。
- 关联功能地图：[android.md](../../../../references/features/android.md)。

## 最终结论

- 代码检查：通过（`nsh check apps/mobile` 0 诊断、13/13 移动端单测、24 条规则与 7/7 规则单测、14 页功能地图、双基线 `check-android-release.mjs`、全仓 `verify check`）。
- 原生显示：通过（发送中、回复中均以桌面 `PulsingDots` 动效呈现且无任何可见过程文字，失败提示与重试按钮排版清晰）。
- 实际交互：通过（点击发送/重试防连点且实时播放动画、失败保留草稿、点击重试恢复并清除提示）。
- 真实业务：通过（隔离协调服 + 真实 PC sidecar 验证完整工具轮次与同 `requestId` 幂等重试）。

对话中展示的最终结果图片：
- 五态总览对比主图：`test/mobile/2026-11-28/233300-android-chat-status-motion/screenshots/summary-states.png`
- 三态动效串联 GIF：`test/mobile/2026-11-28/233300-android-chat-status-motion/screenshots/status-motion.gif`
