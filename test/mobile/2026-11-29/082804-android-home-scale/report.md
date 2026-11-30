# Android 首页 Bot 头像、名称、摘要与间距放大 验证记录

- 时间与时区：2026-11-29 08:28 PST
- 验证人：AI 执行与核验（DeepBot 主工作树 `/home/swj/project/deepbot`）
- 目标/触发条件：按照 `/ccs-mode` 小改动流程放大 Android 首页置顶和普通 Bot 的头像、名称、摘要与时间字号一档，并微调行高与间距使首页布局更舒展；仅调整 Android 首页，保留聊天长按浮起菜单与图片气泡内渲染等并行改动与其余无关修改。
- 代码：Git HEAD `9aa88d8` + 主树改动：
  - [apps/mobile/nsh.json](../../../../apps/mobile/nsh.json)：在 `tailwind.fontSize` 的 `nav`（17）与 `heading`（20）之间新增 `"subhead": [18, 1.4]`，保持其余字号、版本（`1.3.1` v10）与权限配置不变。
  - [apps/mobile/App.tsx](../../../../apps/mobile/App.tsx)：仅调整 `Home()` 内的置顶区（`pt-3 pb-4`，每格 `gap-1.5 py-2.5`、头像 `76 -> 88`、名称 `text-title -> text-subhead`、摘要 `text-caption -> text-body`）与普通 Bot 行（`min-h-[84px] gap-3.5 px-1.5 py-3`、头像 `48 -> 56`、字区 `gap-1`、名称 `text-title -> text-subhead`、时间 `text-caption -> text-meta`、摘要 `text-body -> text-message`），保持无横线、无置顶白底描边、Edge-to-Edge `#FBFBFA` 与顶栏按钮不变。
  - [apps/mobile/tests/activity-menu.test.mjs](../../../../apps/mobile/tests/activity-menu.test.mjs)：补充 `subhead` token、置顶/普通 Bot 头像尺寸（`>= 88` / `>= 56`）、行高（`min-h-[84px]`）与对应字号 token 回归断言。
- 环境：Linux x86_64、NSH `0.4.0 (e626a8d)`、Node `v26.13.1`、JDK 17、Android SDK 36；无界面只读 Android 15 (API 35) 模拟器 `deepbot_qa_api35`（`emulator-5584`，`1080x2400`，`420 dpi`，`-read-only -no-snapshot -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect`）。
- 数据：隔离临时目录 `/var/tmp/deepbot-home-qa-082444.OoATcN`（`CoordinatorServer` `127.0.0.1` 随机端口 + `adb reverse tcp:29389` + 真实 `DeepBotApp` 宿主与确定性测试模型），使用合成测试账号 `home-scale@example.test` 注入 3 个置顶 Bot（`小菜`、`研发助手`、`设计助手` 无历史显示「暂无消息」）与 3 个普通 Bot（`文档整理` 当日时间 `08:24`、`回归测试助手` 隔日日期 `11/28`、`空白助手` 无历史显示「暂无消息」）；未触碰用户真实数据、未修改 `dist/`。
- 参照：修改前同套源码与同一 6 个 Bot 数据集构建的 `before.apk`（SHA-256 `2a94fd99ef0d16fdfb135bd3efc78d9ffc140176c7b892a2a5f5fa4d9446cbbd`）。
- 总结论：通过（Android 15 模拟器前后同数据集实拍对比、UI 树像素测量、点击进会话/返回回归、logcat 零报错、移动端检查与测试、QA 发包门禁以及全仓 `pnpm --silent verify check` 均见下文及同目录产物）。

## 复现与预期

1. 前置条件：分别以修改前、后主工作树源码运行 `DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh` 构建隔离 QA APK（`before.apk`、`after.apk`），由隔离 `home-lab.mjs` 提供 3 置顶 + 3 普通共 6 个 Bot。
2. 从真实入口执行的操作：
   - 在 `emulator-5584` 安装 `before.apk`、清空测试包本地态并登录 `http://127.0.0.1:29389`，等待首页 6 个 Bot 就绪后截取 `before-home.png` 与 `before-home.xml`。
   - 原地覆盖安装 `after.apk`（`adb install -r`，不清空数据，免重登恢复会话），等待同一 6 个 Bot 首页就绪后截取 `after-home.png` 与 `after-home.xml`。
   - 分别点击置顶 Bot `小菜` 与普通 Bot `文档整理` 进入聊天页核对消息加载，再按系统返回键回到首页。
3. 可观察的预期结果：
   - 置顶与普通 Bot 的头像、名称、摘要及普通行时间均明显放大一档，三列置顶不拥挤裁切，普通行高与间距更舒展。
   - 置顶区仍无分隔横线与卡片白底描边，顶部 `D` 与 `+` 及 `#FBFBFA` 全面屏背景不变；点击置顶和普通 Bot 均正常进入会话，logcat `FATAL EXCEPTION=0` 且 `unknown class=0`。
4. 其它同类入口与边界：登录页、我的设置、新建 Bot、聊天页、详情页与文件预览均未修改。

## 代码检查

| 命令 / 工作目录 | 退出码 / 结果 | 产物 / 日志 |
| --- | --- | --- |
| `DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh .../after.apk` | `0`（通过前后双段门禁，SHA-256 `3da81cacdb6b414e2fb9918014e6c10c4678d99b10c333b63c9dc64a944923a7`） | [qa-build-after.log](logs/qa-build-after.log) |
| `nsh check apps/mobile` | `0`（0 诊断） | [verify-check.json](artifacts/verify-check.json) |
| `node --test apps/mobile/tests/*.test.mjs` | `0`（全量移动端单测通过） | [mobile-checks.log](logs/mobile-checks.log) |
| `(cd apps/mobile && nsh test)` | `0`（NSH 界面测试通过） | [mobile-checks.log](logs/mobile-checks.log) |
| `node scripts/check-android-release.mjs --mode dev` | `0`（`ok: true`） | [mobile-checks.log](logs/mobile-checks.log) |
| `pnpm --silent verify check`（最后一次修改后运行） | `0`（`ok: true`） | [verify-check.json](artifacts/verify-check.json) · [stderr](logs/verify-check.stderr.log) · [exit](logs/verify-check.exit.txt) |

unknown class 检查：`FATAL_EXCEPTION=0`、`UNKNOWN_CLASS=0`（见 [android-error-counts.txt](logs/android-error-counts.txt) 与 [android-logcat.log](logs/android-logcat.log)）。

## 原生截图与实际对比

| 检查项与位置 | 修改前（`before-home.png`） | 修改后（`after-home.png`） | 实际查看结果及 UI 树像素测量（`1080×2400 @ 420dpi`） | 结论 |
| --- | --- | --- | --- | --- |
| Android 首页（3 置顶 + 3 普通 Bot） | ![before-home](screenshots/before-home.png) | ![after-home](screenshots/after-home.png) | 置顶区（`小菜` / `研发助手` / `设计助手`）：每格宽 `332 px` 不变，高度 `376 px → 451 px`（`+75 px`），头像 `76 → 88`，Bot 名高度 `59 px → 66 px`（`16 → 18`），摘要高度 `44 px → 55 px`（`12 → 14`），三列间距自然、无白底框与横线；普通 Bot 行（`文档整理` / `回归测试助手` / `空白助手`）：行高 `189 px → 220–221 px`（`+31–32 px`），头像 `48 → 56`，Bot 名高度 `59 px → 66 px`（`16 → 18`），时间高度 `44 px → 49 px`（`12 → 13`），摘要高度 `55 px → 65 px`（`14 → 16`）；全文字无上下裁切，单行省略清晰，层次明确、布局舒展；顶部 `D` 与 `+` 及 `#FBFBFA` 无变化 | 通过 |

- 是否实际打开原图：是（已逐张打开 `before-home.png` 与 `after-home.png` 并比对 `before-home.xml` / `after-home.xml` 节点 bounds，见 [bounds-comparison.json](artifacts/bounds-comparison.json)）。
- 截图尺寸/环境是否一致：是（均来自同一台 `emulator-5584` `1080×2400` `420dpi` 设备、同一份 6 Bot 隔离数据，SHA-256 见 [checksums.txt](artifacts/checksums.txt)）。
- 实际入口点击回归：`SMOKE_OK 小菜`（置顶 Bot 点进聊天验证 `已完成今日进度汇总` 并返回首页）、`SMOKE_OK 文档整理`（普通 Bot 点进聊天验证 `功能地图与接口说明` 并返回首页）。

## 失败、未验证项与复验

- 未验证项：
  - 真实实体手机与 Android 9–14 其它系统版本、其它屏幕密度/系统字体缩放倍数未在本轮实机验证。
  - 按任务范围与权限约束，本轮未递增 `versionCode`、未写入 `dist/`、未正式发包或发布安装到用户设备。

## 最终结论

- 代码检查：`nsh check apps/mobile`、移动端全部单测、`nsh test`、QA 发包门禁及主树 `pnpm --silent verify check` 均在最后一次修改后运行并通过。
- 原生显示：Android 15 模拟器修改前后同数据对比截图显示置顶与普通 Bot 的头像、名称、摘要及时间均放大一档，行高与间距舒展，无裁切或溢出，`logcat` 零崩溃且 `unknown class=0`。
- 实际交互：置顶 Bot 与普通 Bot 均能正常点击进入对话并返回首页，会话在覆盖升级后自动恢复。
- 真实业务：隔离真实 `CoordinatorServer` 与 `DeepBotApp` 宿主端到端连接与目录同步正常。
