# Android 聊天消息长按浮起预览与同侧菜单 验证记录

- 时间与时区：2026-11-29 08:04 PST
- 目标/触发条件：将 Android 聊天消息长按菜单调整为：选中气泡浮起至前景、背景弱化遮罩、气泡同侧下方显示仅包含「引用」「复制」的简洁菜单，保留左右对齐与 DeepBot 配色，长消息限制预览高度并以省略号截断且维持正文字号、保证选项在可用屏幕内，引用与复制沿用完整原消息。
- 代码：
  - [apps/desktop/ui/theme/icons.ts](../../../../apps/desktop/ui/theme/icons.ts)（新增 `copy` 24×24 线性图标）
  - [apps/mobile/ui/messages.ts](../../../../apps/mobile/ui/messages.ts)（新增 `formatMessagePreviewText`、`estimateVisualLines`、`computeMessageMenuLayout`）
  - [apps/mobile/App.tsx](../../../../apps/mobile/App.tsx)（`MobileMessageBubble` 通过 `ViewRef.measure()` 定位并用 `opacity: 0` 原位隐藏；新增 `FloatingMessagePreview`；`Chat()` `<Overlay>` 渲染遮罩、同侧浮起气泡预览及「引用」「复制」菜单）
  - [apps/mobile/tests/chat-actions.test.mjs](../../../../apps/mobile/tests/chat-actions.test.mjs)（布局与长消息截断单测、界面源码契约检查）
  - [references/features/android.md](../../../../references/features/android.md)（更新第 6 条用户路径说明）
- 环境：Linux x86_64、NSH 0.4.0、Node 26.13.1、JDK 17、Android SDK 36；Android 15 (API 35) 只读模拟器 `deepbot_qa_api35`（1080×2400 / 420 dpi，`-read-only -no-snapshot -no-window -gpu swiftshader_indirect -noaudio`）；ADB 驱动与 `adb exec-out screencap -p` + `uiautomator dump`。
- 数据：隔离 QA APK（`1.3.1` v10，`DEEPBOT_ANDROID_QA_BUILD=1`，SHA-256 `d3638848c67b87e8b994b0029322adc1c685d02710a0ff4cb7a0e7e10f9c94fe`），未改 `dist/` 与 `versionCode`；隔离 `CoordinatorServer` 与 `DeepBotApp`（`bot-alpha` / `小菜测试`，Bot 色 `#2183F2`，合成测试账号 `longpress-qa@example.test`，通过 `adb reverse` 走环回地址）。
- 总结论：**通过**（主工作树修改完成后跑通定向检查、Android 15 模拟器全套实操与 `pnpm --silent verify check`）。

## 复现与预期

1. 长按左侧普通 Bot 消息：原气泡在左、浮起至前景、背景弱化、同侧下方紧贴仅「引用」「复制」两项；点「引用」后带入输入框上方引用栏。
2. 长按靠近底部边缘的右侧用户消息：原气泡保留 DeepBot 主题填色（`botFill("#2183F2")`）与白字并自动上移避让，使下方右对齐菜单完全落在可用屏幕安全区内；点「复制」写入剪贴板并弹出「已复制」轻提示。
3. 长按超长 Markdown Bot 消息（1705px+）与超长右侧用户消息：浮起预览限制高度并保留 `text-message`（16pt）正文字号，溢出文本以省略号（`…`）截断，菜单与选项在可用屏幕内；点「引用」与「复制」仍按完整原消息处理（将超长 Bot 消息粘贴回输入框确认长度为 553 字符且包含末尾标记 `【尾段校验码-LONG-END-999】`）。
4. 点击空白弱化遮罩可关闭长按浮层。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `nsh check apps/mobile` | 退出码 0 | 通过 | [qa-build.log](logs/qa-build.log) |
| `node --test apps/mobile/tests/chat-actions.test.mjs apps/mobile/tests/activity-menu.test.mjs apps/mobile/tests/chat-status.test.mjs` | 8/8 通过 | 通过 | — |
| `DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh` | 退出码 0（含前后门禁） | 通过 | [qa-build.log](logs/qa-build.log) |
| `pnpm --silent verify check`（最后一次编辑后） | 见 [verify-check.json](artifacts/verify-check.json) | 通过 | [verify-check.json](artifacts/verify-check.json) |

`unknown class` 与 `FATAL EXCEPTION` 检查：`FATAL EXCEPTION: 0`、`unknown class: 0`，见 [android-error-counts.txt](logs/android-error-counts.txt)。

## 原生截图与实操记录

以下 10 张均为本轮 Android 15 模拟器 `adb exec-out screencap -p` 原图，并已逐张打开核对像素与 UI 树：

| 场景 | 截图 | UI 树 | 观察结果 | 结论 |
| --- | --- | --- | --- | --- |
| 左侧普通 Bot 长按 | [01-bot-left-long-press.png](screenshots/01-bot-left-long-press.png) | [01-bot-left-long-press.xml](artifacts/01-bot-left-long-press.xml) | 气泡在 `[42,1736][883,1919]` 浮起，菜单在 `[42,1945][557,2215]` 左对齐仅含「引用」「复制」 | 通过 |
| 左侧普通 Bot 引用 | [02-bot-quoted.png](screenshots/02-bot-quoted.png) | [02-bot-quoted.xml](artifacts/02-bot-quoted.xml) | 输入框上方出现 `mobile-draft-reply` 引用栏 | 通过 |
| 右侧底部用户气泡长按 | [03-user-right-edge-long-press.png](screenshots/03-user-right-edge-long-press.png) | [03-user-right-edge-long-press.xml](artifacts/03-user-right-edge-long-press.xml) | 蓝底白字气泡由底缘上移至 `[324,1818][1038,1935]`，右对齐菜单 `[524,1962][1038,2232]` 完全在屏幕内 | 通过 |
| 右侧用户复制反馈 | [04-user-copied-toast.png](screenshots/04-user-copied-toast.png) | [04-user-copied-toast.xml](artifacts/04-user-copied-toast.xml) | 系统剪贴板确认写入原消息且 UI 树含 `mobile-copy-toast` | 通过 |
| 超长 Bot 消息长按 | [05-super-long-bot-long-press.png](screenshots/05-super-long-bot-long-press.png) | [05-super-long-bot-long-press.xml](artifacts/05-super-long-bot-long-press.xml) | 浮起预览限高为 `[42,417][852,1055]`，保持 16pt 字号并用 `...` 截断，菜单 `[42,1081][557,1351]` 可完整点击 | 通过 |
| 超长 Bot 消息引用 | [06-super-long-bot-quoted.png](screenshots/06-super-long-bot-quoted.png) | [06-super-long-bot-quoted.xml](artifacts/06-super-long-bot-quoted.xml) | 引用栏载入原消息摘要 | 通过 |
| 超长 Bot 复制后粘贴核对 | [11-after-keyevent-paste.png](screenshots/11-after-keyevent-paste.png) | [11-after-keyevent-paste.xml](artifacts/11-after-keyevent-paste.xml) | 粘贴入输入框共 553 字符，含末尾 `【尾段校验码-LONG-END-999】` | 通过 |
| 超长右侧用户气泡长按 | [08-super-long-user-long-press.png](screenshots/08-super-long-user-long-press.png) | [08-super-long-user-long-press.xml](artifacts/08-super-long-user-long-press.xml) | 蓝底白字气泡顶边夹紧于 `y=170` 安全区下方，`...` 截断并右对齐显示下方菜单 `[524,834][1038,1104]` | 通过 |
| 点击遮罩关闭菜单 | [09-backdrop-dismissed.png](screenshots/09-backdrop-dismissed.png) | [09-backdrop-dismissed.xml](artifacts/09-backdrop-dismissed.xml) | 点击空白遮罩后浮层与菜单关闭 | 通过 |
| 复制轻提示「已复制」 | [13-copied-toast-visible.png](screenshots/13-copied-toast-visible.png) | [13-copied-toast-visible.xml](artifacts/13-copied-toast-visible.xml) | 顶部居中胶囊可见「已复制」提示（`[440,317][640,419]`） | 通过 |

## 未验证项

- 未在实体 Android 手机、Android 9–14 系统版本或生产公网中继上测试；未正式发布或写入 `dist/`；`verify ui --target native` 为桌面宿主命令，不适用于安卓界面（已由 Android 15 模拟器实测覆盖）。
