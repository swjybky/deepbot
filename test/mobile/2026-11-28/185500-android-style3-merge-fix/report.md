# Android 1.2.1-style.3 行为恢复与打包防回退 验证记录

- 时间与时区：2026-11-28（`Asia/Shanghai` / PST 运行日志时间戳 `2026-11-28 19:xx PST` / `2026-11-29T03:xxZ`）
- 验证人：AI 执行与核验（DeepBot 主工作树 `/home/swj/project/deepbot`）
- 目标/触发条件：按照 `/ccs-mode` 修复上轮 1.3.0 打包覆盖 1.2.1-style.3（v8）造成的 Android 界面与入口回退；保留 1.3.0 新增能力（长按引用/复制、Edge-to-Edge 状态栏/刘海适配、固定 `D` 头像、`AttentionCard`、内置只读文件预览 `FileViewer`）；并落地 `--patches` 冲突核销机制与 `check-android-release.mjs` 上一交付 APK 基线预检。
- 代码：Git HEAD `4a5ac0b`，修改涉及：
  - 协议与 Agent 运行时：[protocol.ts](../../../packages/agent/src/protocol.ts)、[wire.ts](../../../packages/agent/src/wire.ts)、[chat-tools.ts](../../../packages/agent/src/runtime/chat-tools.ts)、[app.ts](../../../packages/agent/src/runtime/app.ts)、[manager.ts](../../../packages/agent/src/multihost/manager.ts)、[multihost-models.ts](../../../packages/agent/test/multihost-models.ts)、[runtime.test.ts](../../../packages/agent/tests/runtime.test.ts)
  - Desktop 共用组件与测试：[ChatPane.tsx](../../../apps/desktop/ui/features/chat/ChatPane.tsx)、[PeerPanel.tsx](../../../apps/desktop/ui/components/PeerPanel.tsx)、[PeerPanelFixture.tsx](../../../apps/desktop/PeerPanelFixture.tsx)、[peer-panel.test.tsx](../../../apps/desktop/tests/peer-panel.test.tsx)
  - Android 前端与宿主：[App.tsx](../../../apps/mobile/App.tsx)、[client.ts](../../../apps/mobile/ui/client.ts)、[activity-menu.ts](../../../apps/mobile/ui/activity-menu.ts)、[ReplyProgress.tsx](../../../apps/mobile/ui/ReplyProgress.tsx)、[reply-progress.ts](../../../apps/mobile/ui/reply-progress.ts)、[text.ts](../../../apps/mobile/ui/text.ts)、[nsh.json](../../../apps/mobile/nsh.json)、[MainActivity.java](../../../apps/mobile/android-host/java/app/deepbot/mobile/MainActivity.java)、[relay.test.mjs](../../../apps/mobile/tests/relay.test.mjs)、[activity-menu.test.mjs](../../../apps/mobile/tests/activity-menu.test.mjs)、[text.test.mjs](../../../apps/mobile/tests/text.test.mjs)
  - 预检脚本、防错规则与文档：[check-source-copies.mjs](../../../scripts/check-source-copies.mjs)、[check-android-release.mjs](../../../scripts/check-android-release.mjs)、[check-rules.mjs](../../../scripts/check-rules.mjs)、[check-rules.test.mjs](../../../scripts/check-rules.test.mjs)、[isolation.mjs](../../../tools/control/isolation.mjs)、[rules/README.md](../../../rules/README.md)、[package.md](../../../.agents/skills/playbooks/package.md)、[android.md](../../../references/features/android.md)、[apps/mobile/README.md](../../../apps/mobile/README.md)、[test/patches-resolution.json](../../patches-resolution.json)
- 环境：Linux；Android 无界面隔离模拟器 AVD `deepbot_qa_api35`（`emulator-5596`，`-read-only -no-window -no-audio -no-boot-anim -no-snapshot-save -gpu swiftshader_indirect`，Android 15 / API 35，分辨率 `1080x2400`，`420 dpi`）；NSH Android + `JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64`。
- 数据与隔离约束：
  - 隔离协调服 + PC Sidecar 测试实验室：`/var/tmp/deepbot-android-qa/lab`（`CoordinatorServer` `127.0.0.1:29789` + `adb reverse tcp:29789 tcp:29789` + 控制面 `127.0.0.1:29790`，deterministic test models）。
  - 隔离测试构建 APK：`/var/tmp/deepbot-android-qa/DeepBot-Android-fixed.apk`（`versionCode=9`、`versionName=1.3.0`，SHA-256：`adcf10ecc438ee8425bf806839ea7f01419291c093871b55a0dbd42a6249ece3`）；未在 `dist/` 做正式打包、未发布、未改动用户设备与 `~/.deepbot`，严格遵守 `deleteFiles: false` 不删除临时 QA 隔离目录。
- 参照：
  - 已交付旧版 APK：`/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile/1.2.1-style.3/DeepBot-Android.apk`（`versionCode=8`，`versionName=1.2.1-style.3`）
  - 上一错版 APK：`/home/swj/.local/share/deepbot-deliveries/release-1.1.0-20261128-172203/DeepBot-1.3.0-android.apk`（`versionCode=9`，`versionName=1.3.0`）
  - 归档源码（只读取证）：`/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile-style2/source`
- 总结论：通过（功能恢复、1.3.0 增量保留、真机/模拟器界面对照、两大入口交互与预检拦截全部实测通过；全仓终检记录见 `artifacts/verify-check.json`）。

## 复现与预期

1. **前置条件**：模拟器上全新安装已交付旧包 `1.2.1-style.3`（v8）并登录隔离实验室，包含置顶 Bot（`小菜`、`研发助手`）、普通 Bot（`文档整理`、`空白助手` 空历史）、工作区 Markdown 文档 `sample-doc.md`、1 件进行中事项（`修复 Android 悬浮顶栏`）与 2 项例行（`每日早报` 启用、`每周巡检` 已暂停）。
2. **从真实入口执行的操作**：
   - 使用 `adb install -r` 覆盖升级到修复版 `DeepBot-Android-fixed.apk`（v9）并冷启动。
   - 首页检查无缝 `#FBFBFA` 状态栏/导航栏、左上 `D` 与右上 `+` 尺寸及风格、置顶区去横线与去白底描边、空历史 Bot「暂无消息」摘要；点击进入 `小菜` 聊天页并上滚让长消息滚动到悬浮渐隐顶栏下。
   - 点击顶部中间 Bot 胶囊（`mobile-chat-config`）进入 Bot 详情「配置」页并切「资料库」查看空状态卡片。
   - 返回聊天页后点击右上角「⋯」（`mobile-chat-activity`）原地弹出菜单，核对同时显示 `事项 1 件` 与 `例行 2 项`，在打开期间通过实验室新增事项 `核对置顶无白底` 验证实时刷新到 `事项 2 件`，按 Android Back 键仅收起浮层停留在聊天页，再通过菜单底部「查看全部动态」进入 Bot `动态`页。
   - 在聊天页继续验证 1.3.0 增量：点击 `[sample-doc.md]` 打开内置 `FileViewer`；长按用户/Bot 气泡弹出 `引用`/`复制` 菜单；点击 `复制` 验证提示及系统剪贴板精确文本；保留输入框草稿 `DraftKeep_` 后点 `引用` 发送，核对 PC 收到带 `replyTo="qa-b2"` 的消息；发送 `progress-qa` 验证工具进度（`正在思考` + `✓ current_time 完成`）与最终回复；开启孔洞刘海覆盖验证状态栏/刘海适配。
3. **预检对照验证**：
   - `check-source-copies.mjs --patches` 在未核销前拦截 3 个移动端历史补丁冲突与未合入差异（`artifacts/patches-conflict-before-resolution.json`）；在 `test/patches-resolution.json` 明确登记 `superseded` 归属、依据与文件清单后，3 个移动端补丁核销状态转为 `resolved: true`（`artifacts/patches-after-mobile-resolution.json`）。
   - `check-android-release.mjs` 对错版 `1.3.0` APK 以 `1.2.1-style.3` 为基线执行检查退出码 1 并准确报出 10 个丢失 testID 与 6 项回退特性；对修复后 APK 分别以 `1.2.1-style.3`（允许 `mobile-pinned` -> `mobile-pinned-bots` 迁移说明）与 `1.3.0` 为基线执行检查均退出码 0（`ok: true`）。

## 代码与预检运行记录

| 命令 | 退出码 / 用例数 | 结果 | 产物/日志 |
| --- | --- | --- | --- |
| `node packages/agent/node_modules/typescript/bin/tsc -p packages/agent/tsconfig.json --noEmit --pretty false && node --test packages/agent/tests/runtime.test.ts` | 0 / 109 通过 | 通过 | — |
| `nsh check apps/mobile` | 0 / 0 诊断 | 通过 | — |
| `node --test apps/mobile/tests/*.test.mjs` | 0 / 11 通过 | 通过 | — |
| `node scripts/check-rules.mjs && node --test scripts/check-rules.test.mjs && node scripts/check-feature-map.mjs` | 0 / 24 规则、7 规则单测、14 页 61 入口 | 通过 | — |
| `JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 apps/mobile/android-host/build.sh /var/tmp/deepbot-android-qa/DeepBot-Android-fixed.apk` | 0 | 通过（隔离测试 APK） | sha256 `adcf10ec...` |
| `node scripts/check-source-copies.mjs --patches --json`（核销前） | 1 | 拦截 3 个移动端补丁冲突与 `icons.ts` pending | [patches-conflict-before-resolution.json](artifacts/patches-conflict-before-resolution.json) / [patches-conflict-before-resolution.stderr.log](logs/patches-conflict-before-resolution.stderr.log) |
| `node scripts/check-android-release.mjs`（`1.2.1-style.3` -> 错版 `1.3.0`） | 1 | 拦截 10 项丢失 testID 与 6 项特性标记 | [release-precheck-1.3.0-regression.json](artifacts/release-precheck-1.3.0-regression.json) / [release-precheck-1.3.0-regression.stderr.log](logs/release-precheck-1.3.0-regression.stderr.log) |
| `node scripts/check-android-release.mjs`（`1.2.1-style.3` -> 修复后 APK） | 0 | `ok: true`，`missingTestIds: []`，`missingFeatures: []` | [release-precheck-fixed-vs-style3.json](artifacts/release-precheck-fixed-vs-style3.json) |
| `node scripts/check-android-release.mjs`（`1.3.0` -> 修复后 APK） | 0 | `ok: true`，`missingTestIds: []`，`missingFeatures: []` | [release-precheck-fixed-vs-1.3.0.json](artifacts/release-precheck-fixed-vs-1.3.0.json) |
| `node scripts/check-source-copies.mjs --patches --json`（核销后） | 待记录（存在其它非本轮历史补丁时整体按实际返回） | 3 个移动端补丁 `resolved: true` | [patches-after-mobile-resolution.json](artifacts/patches-after-mobile-resolution.json) |
| `pnpm --silent verify check` | — | 全仓隔离验证结果见产物 | [verify-check.json](artifacts/verify-check.json) |

unknown class 检查：`qa-results.json` 中 `logcatFatalCount: 0`、`logcatUnknownClassCount: 0`（完整 logcat 见 [android-logcat.log](logs/android-logcat.log)）。

## 原生截图与实际对比

| 检查项与位置 | 参照（`1.2.1-style.3` v8） | 修复后（`1.3.0` v9） | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 首页与置顶 Bot | ![old-01-home](screenshots/old-01-home.png) | ![new-01-home](screenshots/new-01-home.png) | 置顶区保留放大头像、去掉横线与白底描边（四角 RGB `[251,251,250]`，`pureWhiteCount: 0`）；保留 1.3.0 `#FBFBFA` 状态栏适配（`maxBgDiffFromFBFBFA: 0`）与 `D` 头像匹配 `+`；`空白助手` 显示「暂无消息」 | 通过 |
| 聊天悬浮渐隐顶栏 | ![old-02-chat-floating](screenshots/old-02-chat-floating.png) | ![new-02-chat-floating](screenshots/new-02-chat-floating.png) | 顶部 `←`、中间 Bot 胶囊、`⋯` 为 `shadow-float` 白底悬浮按钮，长消息滚入顶栏下方渐变隐去，无实底标题栏遮挡；保留 `#FBFBFA` 状态栏适配 | 通过 |
| 入口一：中间 Bot 胶囊进配置 | ![old-03-center-config](screenshots/old-03-center-config.png) | ![new-03-center-config](screenshots/new-03-center-config.png) | 点击顶部中间 `小菜` 胶囊直接进入「配置」页（模型配置、人设、并发、规矩、文件夹）；切到 [资料库空状态](screenshots/new-03b-library-empty-cards.png) 单卡展示「暂无」 | 通过 |
| 入口二：右上「⋯」事项与例行 | ![old-04-more-popover](screenshots/old-04-more-popover.png) | ![new-04-more-works-routines](screenshots/new-04-more-works-routines.png) | 旧版仅列「正在做 1 件」；修复版原地浮层同屏显示「事项 1 件」（`修复 Android 悬浮顶栏 · 待检查`）与「例行 2 项」（`每日早报`、`每周巡检 · 已暂停`） | 通过 |
| 「⋯」实时刷新与全部动态 | — | ![new-04b-more-live-update](screenshots/new-04b-more-live-update.png) | 浮层打开态实时新增事项 `核对置顶无白底` 自动升为 `事项 2 件`；按 Back 仅关浮层留在聊天；点「查看全部动态」进 [动态详情](screenshots/new-04c-more-all-activity.png) | 通过 |
| 1.3.0 长按菜单与复制 | — | ![new-05-longpress-menu](screenshots/new-05-longpress-menu.png) | Bot 气泡与 [用户气泡](screenshots/new-05c-user-longpress-menu.png) 长按均弹出 `引用`/`复制`；点击复制见 [已复制提示](screenshots/new-05b-copy-toast.png)，剪贴板精准还原原文 | 通过 |
| 1.3.0 引用保留草稿与文件预览 | — | ![new-06-quote-draft-preserved](screenshots/new-06-quote-draft-preserved.png) | 保留输入草稿 `DraftKeep_` 发送带 `replyTo="qa-b2"` 引用并持久化；点 `[sample-doc.md]` 打开内置只读 [Markdown 预览](screenshots/new-07-file-preview.png) | 通过 |
| 1.2.1-style.3 回复进度 | — | ![new-08-reply-progress](screenshots/new-08-reply-progress.png) | 工具运行期显示 `••• 正在思考` 与 `✓ current_time 完成`，完成后在 [最终回复](screenshots/new-09-reply-done.png) 自动收敛为答案 | 通过 |
| 1.3.0 打孔刘海覆盖适配 | — | ![new-10-home-cutout](screenshots/new-10-home-cutout.png) | 启用 `cutout.emulation.hole`（`DisplayCutout{insets=Rect(0, 136 - 0, 0)}`）后，[首页](screenshots/new-10-home-cutout.png) 与 [聊天页](screenshots/new-11-chat-cutout.png) 顶栏均避让且保持 `#FBFBFA` 无偏差 | 通过 |

是否实际打开原图：是（已逐张打开并核对 `old-01..04`、`new-01..11` 全部截图）。截图尺寸/环境是否一致：是（均为 `deepbot_qa_api35` `1080x2400` 420dpi 同一模拟器顺序安装覆盖升级取得）。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物 | 结论 |
| --- | --- | --- | --- | --- |
| `v8 -> v9` 覆盖安装免重登 | 本地会话直接恢复到首页 | `Performing Streamed Install\nSuccess`，自动显示首页 `小菜` 等 Bot | [qa-results.json](artifacts/qa-results.json)（`sessionRestoredWithoutRelogin: true`） | 通过 |
| 浮层打开期 `POST /add-work` | PC 创建新事项并实时同步到悬浮卡片 | PC 侧 `works` 增加 `核对置顶无白底`，UI 从 `1 件` 刷成 `2 件` | [qa-results.json](artifacts/qa-results.json) `ownerState.works` | 通过 |
| 长按复制粘贴与带引用发消息 | 原文一致；`replyTo`/`replyText` 落库 | `pastedExactMatch: true`；`DraftKeep_` 发出并附带 `replyTo: "qa-b2"` | [qa-results.json](artifacts/qa-results.json) `ownerState.messages` | 通过 |
| 工具执行回复进度 | `timelineTail` 先出 `current_time done`，后出终答 | UI 显示 `正在思考` + `✓ current_time 完成`，放行后收敛为答案 | [qa-results.json](artifacts/qa-results.json) `timelineTail` | 通过 |

## 最终结论

- 代码检查：已通过 Agent TS 类型与运行时单测（109/109）、Android `nsh check`、移动端单测（11/11）、防错规则检查与测试（24 条规则 / 7/7 单测）、功能地图覆盖（14 页 / 61 入口）；全仓 `verify check` 与 `--patches` 核销后快照见对应产物。
- 原生显示：首页无横线无白底描边、置顶头像放大、`D` 头像、`暂无消息`、聊天悬浮渐隐、孔洞刘海与 Edge-to-Edge `#FBFBFA` 全部肉眼及像素采样通过。
- 实际交互：顶中 Bot 胶囊进配置、右上 `⋯` 原地展示事项与例行并支持实时更新/Back 收起、长按引用保留草稿/复制、内置只读文件预览、`ReplyProgress` 全链条实测通过。
- 真实业务：隔离协调服 + PC Sidecar 全链路同步、免重登覆盖升级、`0` 崩溃 / `0` unknown class，且不碰用户设备、不写入 `dist/`。
