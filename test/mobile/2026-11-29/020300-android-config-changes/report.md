# Android 配置变化处理恢复与生命周期回调安全验证报告

- **时间与时区**：2026-11-29 01:44–02:03 PST（-0800）
- **验证人**：DeepBot 开发与 QA 自动验证；实际执行模型：**Antigravity · Gemini 4 Neon**（`antigravity/gemini-4-neon`）
- **目标/触发条件**：恢复 `1.2.1-style.1/2/3` 完整 10 项 `android:configChanges` 配置变化就地处理能力，消除修改显示密度/字体缩放/屏幕尺寸/方向/深浅色等配置时 `MainActivity` 被销毁重建、返回首页及丢失未发送草稿和会话订阅的回退；同时加固 `MainActivity`、`PreviewFiles`、`VoiceRecorder` 在 `onConfigurationChanged` 与 `onDestroy()` / 销毁态下的生命周期与宿主回调安全；在主工作树保留并行语音输入、FileViewer、relay 与门禁改动，不做正式打包与物理设备安装。
- **代码**：HEAD `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`（未提交主工作树改动；保留并行事项改动）
  - [AndroidManifest.xml](../../../apps/mobile/android-host/AndroidManifest.xml#L8)：恢复完整 10 项 `android:configChanges="keyboard|keyboardHidden|navigation|orientation|screenSize|smallestScreenSize|screenLayout|density|fontScale|uiMode"`（`0x40001ff0`），保持 `versionCode="9"`、`versionName="1.3.0"` 与 `RECORD_AUDIO` 不变
  - [MainActivity.java](../../../apps/mobile/android-host/java/app/deepbot/mobile/MainActivity.java)：`previews.bind(this, view, this::background)` 统一走受保护后台执行器；`onConfigurationChanged` 调用 `applyEdgeToEdge()` 与 `if (view != null) view.requestApplyInsets()`；`composer.pasteText` 校验 `isDestroyed() || isFinishing() || view == null`；`background()` 拦截 `isDestroyed() || storage.isShutdown()` 与 `RejectedExecutionException`；`onBackPressed()` 与 `onDestroy()` 有序调用 `voice.onDestroy()`、`previews.foreground(false)`、`view.destroy()`、`storage.shutdown()`
  - [PreviewFiles.java](../../../apps/mobile/android-host/java/app/deepbot/mobile/PreviewFiles.java)：`bind(Activity, NshView, BiConsumer<NshHostReply, Runnable>)` 改用 `io.accept(reply, ...)`，移除裸 `.execute(...)`
  - [VoiceRecorder.java](../../../apps/mobile/android-host/java/app/deepbot/mobile/VoiceRecorder.java)：增加 `volatile boolean destroyed`、`isUnavailable()`，在 `start`、`onPermissionResult`、`voice.settings`、`read()` 加销毁态保护，并在 `onDestroy()` 以 `"idle"` 拒绝挂起 `waiting` 后执行 `halt()`
  - [android-host-config.test.mjs](../../../apps/mobile/tests/android-host-config.test.mjs)：新增回归测试锁定 10 项 `configChanges` 与宿主/生命周期防护契约
  - [android.md](../../../references/features/android.md#L36-L53)：第 4、5 节补录验证入口与设计约束（保留并行语音与其它段落）
- **环境**：
  - 隔离验证构建：`/var/tmp/deepbot-configchanges-qa.GFZD4D/before.apk`（`0x000006a0`）与 `after.apk`（`0x40001ff0`），均通过 `apps/mobile/android-host/build.sh` 在独立临时副本构建，未写入 `dist/`
  - 模拟器：独立 `emulator-5592`（Android 15 / API 35、`deepbot_qa_api35`、`-read-only -no-snapshot-save`），420dpi 1080x2400 默认形态；配合 `adb reverse tcp:29389 tcp:29489` 与独立节点实验室 [lab2]
  - 代码验证工具：`nsh check apps/mobile`、`node --test`、`nsh test`、独立 JVM 单测（`logs/jvm-lifecycle-safety.log`）、`pnpm --silent verify check`（`runId=20f66b34172368d6`）
- **数据**：隔离实验室预置账号及会话 `小菜`，两条初始消息 `msg-seed-1`（`"请确认当前会话状态和预览链接"`）与 `msg-seed-2`（含 `[note.md]` / `[sample.png]` 链接），测试草稿 `"density-keep-draft"`；真实用户 `~/.deepbot` 与物理设备未触碰。
- **参照**：修改前基线包 `before.apk`（复现问题）与 `1.2.1-style.3` 完整 10 项 `configChanges` 设计规范。

## 总结论

**通过核心修复与回归目标（阻塞或失败仅来自并行事项尚未合拢的共享门禁检查，与本次改动无关）。**

- 修改前 `before.apk`（`android:configChanges=0x000006a0`，缺失 `keyboard|navigation|smallestScreenSize|screenLayout|density|fontScale`）：执行 `wm density 480` 后，`WindowManager` 触发 `finishDrawing of relaunch`（43ms），`MainActivity` `Local Activity` 实例由 `369b69d` 变为 `a5c1e54`，聊天页退回首页且草稿 `"density-keep-draft"` 丢失。
- 修改后 `after.apk`（`android:configChanges=0x40001ff0`，含全部 10 项标志）：升级覆盖安装后保留登录态，从 420dpi 依次切换 `wm density 480`、`font_scale=1.3`、`720x1280 @ 320dpi`、横屏+夜间模式并恢复 420dpi，整个过程中 **`ActivityRecord 9f580da`、`Local Activity 369b69d`、`pid 3579` 均未改变**，零重建（`relaunchFinishDrawing=0`），页面尺寸与文字按比例就地重排，亮色 `#FBFBFA` 保持稳定，草稿 `"density-keep-draft"` 全程保留且恢复后直接点击发送成功到达后端（`msg-e4713296-2394-476e-a894-a39a55b639e9`）并实时收到 Bot 回复（`msg-c1534a52-6881-4a6b-9e6b-4ba3a9a9fb13`: `"已收到：当前事项看板：[]"`）。
- 生命周期退出/恢复压测与 JVM 单测验证 `onDestroy()` / `HOME` 暂停恢复 / 连续 `BACK` 退出后重拉起全程无 `FATAL EXCEPTION`、`RejectedExecutionException` 或 `unknown class`。

## 复现与预期

| 序号 | 场景 | 前置 / 操作 | 预期 | 实测结果 | 证据 |
| --- | --- | --- | --- | --- | --- |
| 1 | 修复前基线复现 (`before.apk`, `0x6a0`) | 打开 `小菜` 输入 `"density-keep-draft"` (`01`) 后执行 `wm density 480` (`02`) | （历史预期）不重建、保留草稿；（故障预期）触发重建并返回首页 | `Local Activity` 从 `369b69d` 变为 `a5c1e54`（`pid 3135`），logcat 记录 `finishDrawing of relaunch ... 43ms`，界面退回首页，草稿丢失 | [01](screenshots/01-before-fix-chat-420dpi.png)、[02](screenshots/02-before-fix-after-density480.png)、[aapt2 before](logs/before-aapt2-manifest.txt)、[logcat](logs/before-fix-logcat.txt) |
| 2 | 修复后升级进入聊天 (`after.apk`, `0x40001ff0`) | 覆盖安装 `after.apk` 进入 `小菜`，重输 `"density-keep-draft"` | 正常进入聊天页，保留原会话历史与输入框草稿 | `ActivityRecord 9f580da` / `Local Activity 369b69d` / `pid 3579`，草稿就绪（`composerRow` `[32,2120,1049,2243]`） | [03](screenshots/03-after-fix-chat-420dpi.png)、[aapt2 after](logs/after-aapt2-manifest.txt) |
| 3 | 显示密度切换 `wm density 480` | 保持聊天页执行 `wm density 480` | `MainActivity` 不重建，控件等比放大，保留草稿 | `Local Activity 369b69d` / `pid 3579` 不变，`relaunch=0`；`composerRow` 调至 `[36,2080,1044,2220]`，`seed1Msg` `[264,344,1032,478]`，草稿 `"density-keep-draft"` 保留 | [04](screenshots/04-after-fix-chat-480dpi.png)、[dumpsys](logs/04-after-fix-chat-480dpi-dumpsys.txt) |
| 4 | 字体缩放 `font_scale=1.3` | 恢复密度后设置 `settings put system font_scale 1.3` | 不重建，文本放大并自动换行不溢出，保留草稿 | `Local Activity 369b69d` / `pid 3579` 不变；`seed1Msg` 高度随换行扩至 `[239,317,1038,540]`，草稿保留 | [05](screenshots/05-after-fix-chat-fontscale13.png)、[dumpsys](logs/05-after-fix-chat-fontscale13-dumpsys.txt) |
| 5 | 小屏尺寸与低密度 `720x1280 @ 320dpi` (`sw360dp`) | 执行 `wm size 720x1280` 与 `wm density 320` | 不重建，按 360dp 宽重排无遮挡溢出，保留草稿 | `Local Activity 369b69d` / `pid 3579` 不变；`chatHeader` `[0,68,720,212]`、`composerRow` `[24,1066,696,1160]`，草稿保留 | [06](screenshots/06-after-fix-chat-small360dp.png)、[dumpsys](logs/06-after-fix-chat-small360dp-dumpsys.txt) |
| 6 | 横屏 + 系统深色模式 | `user_rotation=1`、`accelerometer_rotation=0`、`cmd uimode night yes` | 不重建，横屏安全区与顶栏/输入栏贴合，`#FBFBFA` 浅色主题不变，保留草稿 | `Local Activity 369b69d` / `pid 3579` 不变；`chatHeader` `[128,63,2274,252]`、`composerRow` `[160,926,2243,1049]`，文字可读、草稿保留 | [07](screenshots/07-after-fix-chat-landscape-night.png)、[dumpsys](logs/07-after-fix-chat-landscape-night-dumpsys.txt) |
| 7 | 恢复竖屏与 420dpi 后直接发送 | 复位显示与夜间设置 (`08`)，不重开会话直接点发送 (`09`) | 复位正常布局，直接发送 `"density-keep-draft"` 到达后端并收到 Bot 实时回复 | `08` 与 `09` 保持 `Local Activity 369b69d` / `pid 3579`；发送清空输入框，后端收到 `"density-keep-draft"` 并实时推送 `"已收到：当前事项看板：[]"` | [08](screenshots/08-after-fix-chat-restored-420dpi.png)、[09](screenshots/09-after-fix-chat-sent-after-config.png)、[qa-summary.json](artifacts/qa-summary.json) |
| 8 | 实时弹层 + HOME 暂停/恢复 + BACK 退出销毁 + 再启动 | 点击右上「⋯」打开「事项与例行」实时订阅弹层 (`10`)，按 `HOME` 挂起再切回，连续按 `BACK` 退出触发 `onDestroy()`，再 `am start` 启动 | 暂停恢复保活同一 `MainActivity`；退出销毁清理订阅与录音/预览回调；重启动正常回首页，无崩溃或拒收异常 | 弹层正常展示；HOME→恢复维持 `9f580da` / `pid 3579`；4 次 `BACK` 后活动栈清空；重启动新建 `c492be9` 到 `mobile-home-header`；logcat 中 `FATAL EXCEPTION=0`、`RejectedExecutionException=0`、`unknown class=0` | [10](screenshots/10-after-fix-activity-popover.png)、[teardown logcat](logs/after-fix-teardown-logcat.txt) |
| 9 | JVM 宿主销毁与权限回调安全单测 | 编译真实 `PreviewFiles.java`、`PrivatePlayer.java`、`VoiceRecorder.java` 并模拟 `destroyed`/已关闭线程池 | `PreviewFiles` 与 `VoiceRecorder` 在销毁态与关闭线程池时不抛出异常 | `JVM_LIFECYCLE_SAFETY_TESTS_PASSED=true` | [jvm-lifecycle-safety.log](logs/jvm-lifecycle-safety.log) |

## 代码检查

| 检查命令 | 范围 | 结果 | 日志 |
| --- | --- | --- | --- |
| `nsh check apps/mobile` | Mobile NSH 类型与界面检查 | 通过（exit 0） | [nsh-check-mobile.log](logs/nsh-check-mobile.log) |
| `node --test apps/mobile/tests/android-host-config.test.mjs` | 本次新增宿主与配置变化回归测试 | 通过（2/2 passed） | [android-host-config-test.log](logs/android-host-config-test.log) |
| `(cd apps/mobile && nsh test tests/voice.test.tsx)` | 语音状态机 NSH 回归 | 通过（7/7 passed） | [voice-nsh-test.log](logs/voice-nsh-test.log) |
| `node --test apps/mobile/tests/*.test.mjs` | Mobile 全量 Node 单测 | 24/25 passed（唯一失败 `file-preview.test.mjs:366` 为兄弟 FileViewer 线程待合入 `App.tsx` 的 `<FileViewer markdownImageSource=...>` 检查） | [mobile-tests.log](logs/mobile-tests.log) |
| `node scripts/check-feature-map.mjs` | 功能地图覆盖 | 失败（报门禁线程新增的 12 项 `mobile-host:*` 能力待其同步到 `references/features/android.md` 覆盖行） | [feature-map-check.log](logs/feature-map-check.log) |
| `pnpm --silent verify check` (`runId=20f66b34172368d6`) | 全仓门禁检查（`total: 16`） | 12 passed（含 `source-rules`、`source-copies`、`rules-tests`、`agent-types`、`agent-tests`、`desktop-clippy`、`desktop-types`、`desktop-tests`、`mobile-types`、`mobile-nsh-tests`、`source-copies-host`、`source-patches`）；4 failed 均来自并行事项（`feature-map`、`control-tests:451`、`mobile-tests`、`android-release-precheck` 中 `FileViewer` 未传 `markdownImageSource`），**零项来自本次 `configChanges` / 生命周期防护改动** | [verify-check.json](artifacts/verify-check.json)、[stderr](logs/verify-check.stderr.log) |

## unknown class 检查

- 全量 10 个阶段 XML 树（`01`–`10`、`10-relaunch-home`）统计：`unknownClassCount = 0`。
- 全量模拟器 logcat（`before-fix-logcat.txt`、`03`–`09` logcat、`after-fix-teardown-logcat.txt`）：`unknown class` 命中 0 次、`FATAL EXCEPTION` 0 次、`RejectedExecutionException` 0 次。

## 原生截图与实际对比

- 修复前基线：`01`（420dpi 聊天与草稿 `density-keep-draft`）→ `02`（执行 `wm density 480` 后退回首页、草稿消失）。
- 修复后 420dpi (`03`) → 480dpi (`04`)：气泡文字与输入框清晰等比放大，无重叠裁切，`density-keep-draft` 仍在输入框。
- `font_scale=1.3` (`05`)：消息正文自动折行且输入文字不截断，保留发送按钮可点击区域。
- `360dp` 小屏 (`06`) 与横屏+夜间模式 (`07`)：顶栏三键与底部输入框完整贴合安全区，无深色反转刺眼背景，恢复 420dpi (`08`) 后像素坐标完全回正，直接发送并显示实时 Bot 回复 (`09`)，实时「⋯」事项与例行弹层 (`10`) 可正常展示并通过 `BACK` 逐层关闭。

## 真实业务与产物

- `aapt2` 清单对比确认 `before.apk` 为 `0x000006a0`，`after.apk` 为 `0x40001ff0` 且保持 `versionCode=9`、`versionName="1.3.0"` 与 `RECORD_AUDIO` 权限不变。
- 隔离实验室 `/state` 终态记录完整 4 条消息：`msg-seed-1`、`msg-seed-2`、配置变更后实测发送的 `msg-e4713296-2394-476e-a894-a39a55b639e9`（`"density-keep-draft"`）以及确定性回复 `msg-c1534a52-6881-4a6b-9e6b-4ba3a9a9fb13`（`"已收到：当前事项看板：[]"`）。
- `dist/` 目录保持空目录，未生成正式发布 APK 或更改版本号。

## 失败、未验证项与复验

- **外部并发导致的全仓门禁 4 项非本事项失败**：运行 `pnpm --silent verify check` 时，并发 FileViewer 线程尚未编辑共享文件 `App.tsx`（`file-preview.test.mjs:366` 与 `android-release-precheck` 报 `<FileViewer>` 缺 `markdownImageSource`），并发门禁线程刚向 `scripts/check-feature-map.mjs` 加入 `mobile-host:*` 检查但尚未补全 `references/features/android.md` 覆盖行（致 `feature-map` 与 `control-tests` 失败）。按并行协调原则保留上述并发线程文件由其各自合拢，四项全部合拢后需由门禁复跑 `pnpm --silent verify check` 确认 `16/16` 全绿。
- **物理设备与旧系统版本**：仅在 Android 15 (API 35) `-read-only` 模拟器实测，未触碰实体手机及 Android 9–14；正式打包与实体机安装待用户之后统一发起。
- **点击内嵌 `note.md` 链接打开文件预览页**：`09` 状态下对 `(585, 615)` 执行 `input tap` 未唤醒 `mobile-file-view`，改以 `mobile-chat-activity` 实时弹层实测前台订阅与 `onDestroy` 退订路径，并在 JVM 测试中覆盖 `PreviewFiles` 销毁态释放保护。

## 最终结论

本次修复已在隔离构建与 Android 15 模拟器完成修复前复现与修复后全矩阵实测：`android:configChanges` 完整恢复至 10 项（`0x40001ff0`），显示密度/字体/尺寸/横竖屏及夜间模式切换均就地生效，无 `MainActivity` 重建与状态丢失，宿主与生命周期销毁态回调安全已由实机压测与回归单测锁定；未修改共享禁区及 `dist/`。
