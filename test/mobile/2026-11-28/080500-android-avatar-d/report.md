# Android 首页左上用户头像固定显示 D 并与右侧同尺寸 验证记录

- 时间与时区：2026-11-28 08:00–08:10，America/Los_Angeles
- 验证人：Antigravity（T3 Code 独立事项 `mcp:launch:6a672490...`）
- 目标/触发条件：修改 Android 首页左上角用户头像，使外框尺寸与同一行右侧「＋」按钮一致，头像内固定显示大写 `D`（不再取账号邮箱首字母或 `我`）。
- 代码：基线提交 `4a5ac0b`（主工作树 `/home/swj/project/deepbot`），改动文件：
  - [apps/mobile/ui/client.ts](../../../../apps/mobile/ui/client.ts#L41)：`accountInitial()` 改为固定返回 `"D"`。
  - [apps/mobile/App.tsx](../../../../apps/mobile/App.tsx#L36-L38)：`Circle` 支持可选 `testID`，首页顶栏左头像按钮（`testID="mobile-account"`）与右侧「＋」（`testID="mobile-create-bot"`）共用 `round`（`h-11 w-11 shrink-0 items-center justify-center rounded-full border border-edge bg-card`，即 `44×44 dp`）。
  - [references/features/android.md](../../../../references/features/android.md#L12)：更新第 2 节第 4 条用户路径说明。
- 环境：Linux x86_64，NSH `0.4.0 (e626a8d)`，JDK 17 构建临时 QA APK（`/tmp/deepbot-avatar-qa/test.apk`，验收后已删除，`dist/` 为空、未安装到用户设备）。Android 15 API 35 x86_64 模拟器（`deepbot_qa_api35`，端口 `emulator-5568`），默认 `1080×2400 / 420 dpi`（并追加 `320 dpi` 整数倍率对照）。
- 数据：隔离回环 `CoordinatorServer`（`127.0.0.1:29489`，`adb reverse`）与隔离 `DeepBotApp`（`test-model` 确定性模型），预置账号邮箱 `qa-avatar@example.test`（首字母为 `q`，非 `d`，密钥已脱敏不写入记录），预置 2 个置顶 Bot（`小菜`、`研发助手`）和 1 个普通 Bot（`写作助手`）。
- 参照：
  - 用户反馈现象对应历史归档包 `1.2.1-style.2` / `1.2.1-style.3`（曾将 `AccountButton` 设为 `52×52 dp`，而同行右侧 `+` 为 `44×44 dp`；且 `accountInitial()` 取邮箱首字母）。
  - 本次主工作树中首页顶栏左右两个按钮均使用 `round`（`44×44 dp`），且不再读取邮箱首字母。
- 总结论：通过（代码检查、Android 15 模拟器原生显示与实际交互、隔离全量 `verify check run` 全部通过；实体真机与 iOS 未在本轮验证）。

## 复现与预期

1. 前置条件：以非 `D` 开头邮箱 `qa-avatar@example.test` 登录隔离协调服务并同步归属电脑 Bot 目录。
2. 从真实入口执行的操作：冷启动登录后观察首页顶栏；记录 UIAutomator 节点边界与真实截图渲染像素；点击左上「我的账号」头像核对账号邮箱为 `qa-avatar@example.test`；点左上「返回」回到首页再次核对。
3. 可观察的预期结果：首页左上圆形头像固定显示大写 `D`（不显示 `Q` 或 `我`），外框尺寸和垂直对齐位置与同一行右侧「＋」圆形按钮一致；进入「我的账号」再返回首页后仍保持固定 `D`。
4. 其它同类入口与边界：登录页、账号页与桌面端 `UserAvatar` 不在本次范围，均未改动。

## 代码检查

所有检查均在最后一次源码与功能地图、`test/README.md` 修改后执行：

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `nsh check apps/mobile` | 0，0 诊断 | 通过 | [nsh-check.log](logs/nsh-check.log) |
| `node --test apps/mobile/tests/*.test.mjs` | 0，6/6 | 通过 | [mobile-tests.log](logs/mobile-tests.log) |
| `pnpm --silent verify check run --run bfe223643fd683d8` | 0，10/10（`feature-map`、`source-rules`、`source-copies`、`rules-tests` 5/5、`agent-types`、`agent-tests` 189/189、`desktop-clippy`、`desktop-types`、`desktop-tests` 136/136、`control-tests` 22/22） | 通过（`sourceVersion: 7be34bde...`） | [verify-check-run.json](artifacts/verify-check-run.json) · [ui-test.log](logs/ui-test.log) · [agent-test.log](logs/agent-test.log) · [control-test.log](logs/control-test.log) |

unknown class 检查：`nsh check apps/mobile` 无未知样式类诊断；`ui-types.log` 与 `ui-test.log` 全部通过（0 skipped）。

## 原生截图与实际对比

已逐张打开原图查看核对，未发现文字裁切、对不齐或遮挡：

| 检查项与位置 | 参照/修改前图片 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| Android 15 首页顶栏（1080×2400 @ 420 dpi） | 历史 `1.2.1-style.2` 曾为 52 dp 圆形 + 邮箱首字母 `S`/`Q` | ![首页固定显示 D](screenshots/01-home-avatar-D.png) | 左上圆形内清晰居中显示大写 `D`，外框为 `53..167 × 160..274`（`115×115 px`）；右侧「＋」外框为 `912..1027 × 160..274`（`116×115 px`，因 `44 dp × 2.625 = 115.5 px` 对称整数取整差 1 px），同一行垂直边界 `[160, 274]` 完全一致 | 通过 |
| Android 15 首页顶栏 2.0x 整数倍率对照（320 dpi） | — | ![320 dpi 首页](screenshots/home-320dpi.png) | 左上 `D` 头像 `[40,152][128,240]`（渲染 `88×88 px`）与右侧「＋」`[952,152][1040,240]`（渲染 `88×88 px`）像素尺寸与垂直位置 100% 相等 | 通过 |
| 我的账号页（点击左上 `D` 进入） | — | ![我的账号页](screenshots/02-account-page.png) | 显示当前登录邮箱为 `qa-avatar@example.test`（首字母 `q`）、服务地址及在线设备；点返回后首页仍显示 `D` | 通过 |

是否实际打开原图：是（已读取并核对 3 张 PNG 原图）。截图尺寸/环境是否一致：是（均出自 `emulator-5568` 同一次 QA 实例）。
实际入口点击、输入、保存和持久化结果：已完成登录输入、提交、首页检查、点击左上头像跳转账号页及返回首页。
Fixture 覆盖范围与真实业务覆盖范围：覆盖 Android 原生宿主真实登录、目录同步与首页渲染；未覆盖实体手机硬件与生产中继。
动画关键帧/录屏（如适用）：不适用（静态尺寸与文案核对）。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| 使用 `qa-avatar@example.test` 登录隔离环境 | 首页不取 `Q`，固定显示 `D`；左右按钮等大对齐 | 节点 `mobile-account` 子文本 `["D"]`，420 dpi 下 `115×115 px` vs `116×115 px`（`y=160..275`）；320 dpi 下 `88×88 px` vs `88×88 px` | [qa-results.json](artifacts/qa-results.json) · [qa-avatar.log](logs/qa-avatar.log) | 通过 |
| 点击 `mobile-account` 进入「我的账号」并返回 | 显示 `qa-avatar@example.test`，返回后仍显示 `D` | 页面显示 `qa-avatar@example.test`，返回后 `mobile-account` 子文本仍为 `["D"]` | [02-account-page.png](screenshots/02-account-page.png) | 通过 |

## 失败、未验证项与复验

- 缺失环境/失败步骤：未在实体 Android 手机、Android 9–14 旧系统或 iOS 设备上实测；未生成可分发 APK（`dist/` 为空）且未安装到用户设备。
- 影响范围：仅针对实际运行载体（实体机/旧版 ROM/iOS）显示细节的最终签发需后续在真实发布流水线验证。
- 下一轮具体复验命令与人工操作：如需分发正式版 APK，可按 `apps/mobile/README.md` 构建并在目标机型执行登录与首页目视复核。
- 关联功能地图或检查规则（如适用）：已更新 [references/features/android.md](../../../../references/features/android.md)。

## 最终结论

- **代码检查**：通过（`nsh check apps/mobile` 退出码 0；`node --test apps/mobile/tests/*.test.mjs` 6/6 通过；`pnpm --silent verify check run --run bfe223643fd683d8` 10/10 通过）。
- **原生显示**：通过（Android 15 模拟器 420 dpi 与 320 dpi 实测，左上 `D` 头像与右侧「＋」同为 `44×44 dp` 圆形外框且居中对齐）。
- **实际交互**：通过（真实登录 `qa-avatar@example.test`、点进「我的账号」核对邮箱、返回首页复核均正常）。
- **真实业务**：通过（连接隔离真实 `CoordinatorServer` 与 `DeepBotApp` sidecar 完成鉴权与目录同步；实体机/生产环境未测）。

对话中展示的最终结果图片：[01-home-avatar-D.png](screenshots/01-home-avatar-D.png)（Android 15 `1080×2400 @ 420 dpi` 首页，登录账号为 `qa-avatar@example.test`，左上头像固定显示大写 `D` 且与同行右侧「＋」圆形外框尺寸一致）。
