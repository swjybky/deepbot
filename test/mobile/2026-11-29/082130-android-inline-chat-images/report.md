# Android 聊天图片附件气泡内自动渲染 验证记录

- 时间与时区：2026-11-29 08:21 PST
- 目标/触发条件：移除原有的黑色「查看图片」按钮，改为在 Android 聊天气泡内自动拉取并渲染图片附件（纯图片消息无底框直接展示圆角图片，图文消息将图片置于文字上方，加载中显示占位与呼吸圆点，加载失败支持原位重试，点击图片仍可进入 `FileViewer` 放大查看，并完整保留长按「引用」「复制」浮起菜单）。
- 串行协调：先通过 `t3_thread_wait` 等待并行任务 `mcp:launch:c62cd63e3a10b6f4246ecec27e34f2d24e79700f26ce9181e540f86f8c22a479`（调整 Android 聊天消息长按菜单）完全结束后再读取最新 `App.tsx`、`chat-actions.test.mjs` 与 `references/features/android.md`，串行修改共享文件并保留两项全部功能。
- 代码：
  - [apps/mobile/ui/chat-images.ts](../../../../apps/mobile/ui/chat-images.ts)（新增纯 JS Base64 PNG/JPEG/WebP 头部分辨率解析、`fitChatImageBox`/`inlineImageMaxWidth` 等比尺寸适配与 `createChatImageStore` 3 并发优先队列 + 64 张/16 MiB LRU 缓存）
  - [apps/mobile/ui/client.ts](../../../../apps/mobile/ui/client.ts)（接入 `getCachedChatImage`、`loadChatImageInline`、`evictChatImage`、`updateChatImageDimensions`，退出会话取消队列中任务、切/退账号按代次清空，`viewFile` 优先复用内存缓存并在旧电脑无 `previewVersion` 时回退至 `image.req`）
  - [apps/mobile/App.tsx](../../../../apps/mobile/App.tsx)（重写 `Attachment` 移除「查看图片」按钮并支持自动加载、失败重试、点击放大与长按转发；调整 `MobileMessageBubble` 纯图与图文气泡布局、`Chat()` `listWidth` 测量、`FileViewer` 传入文件名，保留完整长按菜单）
  - [apps/mobile/tests/chat-images.test.mjs](../../../../apps/mobile/tests/chat-images.test.mjs)（头部分辨率解析、宽高适配、LRU/优先级/取消/隔离、真实 `CoordinatorServer` + `DeepBotApp` + `DeviceRelay` 集成与源码契约测试）
  - [references/features/android.md](../../../../references/features/android.md)、[apps/mobile/README.md](../../../../apps/mobile/README.md)（同步功能地图与中继说明）
- 环境：Linux x86_64、NSH 0.4.0、Node 26.13.1、JDK 17、Android SDK 36；Android 15 (API 35) 只读模拟器 `deepbot_qa_api35`（1080×2400 / 420 dpi，`-read-only -no-snapshot -no-window -gpu swiftshader_indirect -noaudio`）；ADB 驱动与 `adb exec-out screencap -p` + `uiautomator dump`。
- 数据：隔离 QA APK（`1.3.1` v10，`DEEPBOT_ANDROID_QA_BUILD=1`，SHA-256 `412d128827612fe7508013341da66eb02a1c0fe5c27eee9a9ee400021a91e264`，[构建日志](logs/qa-build.log)），未改 `dist/` 与 `versionCode`；隔离 `CoordinatorServer` + `DeepBotApp`（`xiaocai` / `小菜`，合成测试账号 `inline-img-qa@example.test`，通过 `adb reverse` 环回连接），写入 Bot 纯图（480×320）、User 纯图（540×360）与 User 图文（360×440 + `"图文消息验证：图片在文字上方，点图可放大"`，见 [seeded-messages.json](artifacts/seeded-messages.json)）。
- 总结论：**通过**（单测/集成/界面契约、QA APK 双段门禁、Android 15 模拟器实操截图及主工作树最后一次编辑后的 `pnpm --silent verify check` 全部通过）。

## 复现与预期

1. 打开「小菜」会话后无需点击按钮，Bot 纯图、User 纯图与 User 图文自动拉取并在气泡内直接渲染；界面中不存在任何「查看图片」按钮。
2. 纯图片消息保持各自左右对齐和圆角外形，无外层纯色气泡底框；图文消息将竖图置于白色正文上方，整体包裹在用户气泡内。
3. 点击纯图片气泡内图片，瞬开只读 `FileViewer` 并支持放大至 `150%`；返回聊天页后图片仍立即保持显示，再点击图文气泡内图片同样可进入 `FileViewer` 放大预览。
4. 在聊天页对图文气泡内图片长按，正确弹出并发任务实现的浮起气泡预览及下方「引用」「复制」双项菜单；点击「引用」可将目标带入输入框上方引用栏。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `nsh check apps/mobile` | 退出码 0 | 通过 | [qa-build.log](logs/qa-build.log) |
| `node scripts/check-rules.mjs` | 24/24 条规则通过 | 通过 | — |
| `node --test apps/mobile/tests/*.test.mjs` | 39/39 通过（含 `chat-images.test.mjs` 5/5） | 通过 | — |
| `(cd apps/mobile && nsh test)` | 9/9 通过 | 通过 | — |
| `DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh` | 退出码 0（前后门禁均过） | 通过 | [qa-build.log](logs/qa-build.log) |
| `pnpm --silent verify check`（最后一次编辑后） | 见 [verify-check.json](artifacts/verify-check.json) | 通过 | [verify-check.stderr.log](logs/verify-check.stderr.log) |

`logcat` 异常计数：`FATAL EXCEPTION: 0`、`unknown class: 0`（见 [android-error-counts.txt](logs/android-error-counts.txt)）。

## 原生截图与实操记录

以下 6 张均为 Android 15 模拟器 `adb exec-out screencap -p` 原图，均已逐张打开核对像素与 UI 树：

| 场景 | 截图 | UI 树 | 观察结果 | 结论 |
| --- | --- | --- | --- | --- |
| 自动行内渲染总览 | [01-chat-inline-images.png](screenshots/01-chat-inline-images.png) | [01-chat-inline-images.xml](artifacts/01-chat-inline-images.xml) | Bot 横图 `[42,189,704,630]`、User 横图 `[377,662,1038,1103]` 无底框圆角直出；User 竖图 `[219,1155,820,1890]` 严格位于图文正文 `[240,1911,996,2041]` 上方；无「查看图片」按钮 | 通过 |
| 纯图点击放大预览 | [02-pure-image-zoom.png](screenshots/02-pure-image-zoom.png) | [02-pure-image-zoom.xml](artifacts/02-pure-image-zoom.xml) | 点击 User 纯图进入 `mobile-file-view`（`user-landscape.png`），初始 `100%` 缩放控件可用 | 通过 |
| 纯图放大至 150% | [03-pure-image-zoomed-in.png](screenshots/03-pure-image-zoomed-in.png) | [03-pure-image-zoomed-in.xml](artifacts/03-pure-image-zoomed-in.xml) | 点击放大按钮后缩放读数为 `150%`，图片放大清晰无失真 | 通过 |
| 图文消息图片点击放大 | [04-mixed-image-zoom.png](screenshots/04-mixed-image-zoom.png) | [04-mixed-image-zoom.xml](artifacts/04-mixed-image-zoom.xml) | 返回后聊天图片立即保持显示；点击图文内竖图进入 `mobile-file-view`（`user-portrait.png`） | 通过 |
| 长按图片保留浮起菜单 | [05-long-press-preserved.png](screenshots/05-long-press-preserved.png) | [05-long-press-preserved.xml](artifacts/05-long-press-preserved.xml) | 长按图文气泡内图片正确弹出弱化遮罩、同侧浮起预览与「引用」「复制」双项菜单 | 通过 |
| 长按菜单点击「引用」 | [06-long-press-quoted.png](screenshots/06-long-press-quoted.png) | [06-long-press-quoted.xml](artifacts/06-long-press-quoted.xml) | 输入框上方显示 `mobile-draft-reply` 引用栏 | 通过 |

## 未验证项

- 未在实体 Android 手机、Android 9–14 系统版本或生产公网中继上验证；
- 未针对已禁用 `previewVersion` 的旧版电脑端做 Android 实机点图回退实测（代码已覆盖对应回退路径）；
- 未改动 `dist/` 或正式发包版本号（`versionCode` 保持 `10`）；`verify ui --target native` 为桌面宿主命令，不适用于 Android 界面（已由 Android 15 模拟器实测覆盖）。
