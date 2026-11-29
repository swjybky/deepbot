# Android 聊天长按引用复制、全屏无接缝与置顶 Bot 放大验证记录

- 时间与时区：2026-11-28 07:35 PST
- 验证人：agent (gemini-pro-orchestrator-neon)
- 目标/触发条件：验证 Android 聊天双侧消息气泡长按菜单（仅「引用」「复制」）、全页面背景延伸至系统状态栏/导航栏且无可见接缝与遮挡、以及首页「置顶」Bot 卡片与头像适度放大三项改动。
- 代码：Git SHA `4a5ac0b`（主工作树未提交改动：`apps/mobile/App.tsx`、`apps/mobile/nsh.json`、`apps/mobile/ui/messages.ts`、`apps/mobile/ui/attentions.ts`、`apps/mobile/ui/storage.ts`、`apps/mobile/ui/drafts.ts`、`apps/mobile/ui/client.ts`、`apps/mobile/android-host/java/app/deepbot/mobile/MainActivity.java`、`apps/mobile/android-host/java/app/deepbot/mobile/Vault.java`、`apps/mobile/tests/chat-actions.test.mjs`、`references/features/android.md`；不改 `apps/desktop/`，不交付 APK 到 `dist/`）。
- 环境：OS `Linux 7.0.0-43-generic`，`nsh 0.4.0 (e626a8d)`；Android 15 (API 35) 模拟器 `deepbot_qa_api35`（`pixel_6`，`1080×2400`，`420dpi`，SwiftShader，`adb` 序列号 `emulator-5564`）；Java 17、`platforms;android-36`、`build-tools;36.0.0`、`minSdkVersion 28`、`targetSdkVersion 35`。
- 数据：隔离目录与模拟服务（`qa-backend.mjs`，Coordinator `127.0.0.1:29389`，无真实用户数据或密钥，`artifacts/owner-state.json` 中测试口令已脱敏）。
- 参照：DeepBot [android.md](../../../references/features/android.md)、[chat.md](../../../references/features/chat.md)、[DESIGN.md](../../../DESIGN.md)（背景 `#FBFBFA`）与用户三项确认需求。
- 总结论：Android 端代码检查、单测与中继集成、Android 15 模拟器实测全部通过（仅遗留共享主工作树并发 `preview.*`/`markdown.test.tsx` 导致的 `verify check` 3 项作用域外失败，见「失败、未验证项与复验」）。

## 复现与预期

1. 前置条件：以主工作树 `apps/mobile` 编译临时测试包 `/tmp/deepbot-android-qa/test.apk`，仅安装到隔离模拟器 `emulator-5564`，连接隔离 `qa-backend.mjs`。
2. 从真实入口执行的操作：
   - 登录连接进入首页，检查顶栏按钮与状态栏间距，检查「置顶」区 `小菜`、`研发助手` 卡片与下方普通 Bot 行（`文档整理`、`写作助手`）布局。
   - 点击 `小菜` 进入聊天页，检查顶部状态栏与底部导航栏区域是否无缝延伸 `#FBFBFA`；长按 Bot 气泡验证弹窗菜单项并测试 Android 返回键关闭；重新长按点击「复制」，在输入框执行系统粘贴校验剪贴板。
   - 长按用户自身气泡验证弹窗菜单项并点击「复制」，在输入框粘贴校验剪贴板。
   - 输入草稿 `DraftKeep_`（隐藏键盘）后长按 Bot 气泡点击「引用」，验证引用条出现、草稿保留且未自动发送；点击「取消引用」确认草稿仍保留；再次引用并打开软键盘输入 `ReplyBot` 点击「发送」，再引用用户气泡发送 `ReplySelf`；返回首页重进聊天验证历史重加载。
   - 进入「Bot 详情」页检查状态栏无缝延伸；在系统开启 `com.android.internal.display.cutout.emulation.hole` 刘海覆盖后，分别检查首页和聊天页顶栏安全避让与无接缝渲染。
3. 可观察的预期结果：
   - 用户与 Bot 双侧气泡长按菜单严格仅含「引用」「复制」两项；复制写入系统剪贴板与原文一致；引用保留既有草稿、不自动发送，取消引用保留草稿，主动发送后同步至归属电脑并可在重进聊天后还原引用摘要。
   - 首页、聊天页、详情页及刘海模拟下状态栏像素与 `#FBFBFA` 无可见接缝，系统深色图标清晰可读，顶栏按钮/标题/输入框/引用条均避开状态栏、刘海及软键盘。
   - 首页置顶 Bot 卡片（`w-[112px]`、`Avatar size={78}`、`text-[16px]`）明显大于普通行（`Avatar size={44}`），普通列表与操作保持原样。
4. 其它同类入口与边界：登录页、账号页、新建 Bot 页、文件预览浮层（并发改动复用 `HeaderBar`/`safeArea`）；未覆盖 iOS、真机及 Android 9–14 实机多版本回归。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `nsh check apps/mobile` | `0` | 通过 | [nsh-check.log](logs/nsh-check.log) |
| `node --test apps/mobile/tests/*.test.mjs` | `0` / `6 pass, 0 fail` | 通过 | [mobile-tests.log](logs/mobile-tests.log) |
| `node scripts/check-rules.mjs` | `0` / 24 条规则通过 | 通过 | [source-rules.log](logs/source-rules.log) |
| `node scripts/check-source-copies.mjs` | `0` / 无工作树副本 | 通过 | [source-copies.log](logs/source-copies.log) |
| `pnpm --silent verify check`（`runId: e71d62b4750f15dc`） | `1` / `7 passed, 3 failed` | 部分通过（3 项失败均属作用域外并发改动） | [verify-check.log](logs/verify-check.log) |

- `verify check` 中 `source-rules`、`source-copies`、`rules-tests`（5/5）、`agent-types`（0 诊断）、`agent-tests`（185/185）、`desktop-clippy`（0 错误）、`desktop-types`（0 诊断）全部通过；仅 `feature-map`（`packages/agent/src/protocol.ts` 并发新增 `preview.resolve`/`preview.release` 未入图，见 [map-check.log](logs/map-check.log)）、`control-tests`（20/21，`cli.test.mjs:419` 因 `map-check` 返回 1 联动失败，见 [control-test.log](logs/control-test.log)）与 `desktop-tests`（134/136，`markdown.test.tsx:249,298` `"report copy.md"` 未通过，见 [ui-test.log](logs/ui-test.log)）失败。
- `unknown class` 与崩溃检查：通过，`android-logcat.log` 中 `unknownClassCount = 0`、`fatalExceptionCount = 0`（见 [android-logcat.log](logs/android-logcat.log) 与 [qa-results.json](artifacts/qa-results.json)）。

## 原生截图与实际对比

| 检查项与位置 | 参照/修改前图片 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 首页无接缝与放大置顶 Bot | 无状态栏适配旧版（无同屏基准图） | [01-home.png](screenshots/01-home.png) | `maxBgDiff=0`、`darkIconPixels=439`；`Q`/`+` 顶界 `y=160 > 63px`；置顶卡片 `小菜`/`研发助手`（`294×359px`）清晰大于下方普通列表行 | 通过 |
| 聊天页无缝状态栏与输入区 | — | [02-chat-seamless.png](screenshots/02-chat-seamless.png) | `maxBgDiff=0`、`darkIconPixels=439`；底栏与状态栏均为 `#FBFBFA`，无存储告警红条 | 通过 |
| Bot 气泡长按菜单（仅引用/复制） | — | [03-bot-longpress-menu.png](screenshots/03-bot-longpress-menu.png) | `mobile-message-menu` 内文本严格为 `["引用", "复制"]`，无多余选项 | 通过 |
| 用户气泡长按菜单（仅引用/复制） | — | [04-user-longpress-menu.png](screenshots/04-user-longpress-menu.png) | `mobile-message-menu` 内文本严格为 `["引用", "复制"]`，无多余选项 | 通过 |
| 引用 Bot 保留既有草稿 | — | [05-quote-draft-preserved.png](screenshots/05-quote-draft-preserved.png) | 顶部 `回复：**进度总结** 已完成核心接口联调，待补充回...` 与取消按钮完整显示，输入框保留 `DraftKeep_`，未自动发送 | 通过 |
| 软键盘展开下引用条与输入框布局 | — | [05b-quote-keyboard.png](screenshots/05b-quote-keyboard.png) | 软键盘顶起后引用条与输入行 `DraftKeep_ReplyBot` +「发送」位于键盘上方且未重叠 | 通过 |
| 发送引用回复与摘要展示 | — | [06-quoted-sent-bot.png](screenshots/06-quoted-sent-bot.png) | 己方气泡上方展示引用摘要胶囊，归属电脑收到带 `replyTo` 消息并回显 | 通过 |
| 返回首页并重进聊天历史重载 | — | [07-quoted-reloaded.png](screenshots/07-quoted-reloaded.png) | 重进后 `DraftKeep_ReplyBot`（引用 Bot）及 `ReplySelf`（引用用户自身）引用摘要完整恢复 | 通过 |
| Bot 详情页无接缝状态栏 | — | [08-detail-seamless.png](screenshots/08-detail-seamless.png) | `maxBgDiff=0`、`darkIconPixels=448`，返回键 `y >= 63px` 避开状态栏，动态/资料库/配置标签清晰 | 通过 |
| 开启刘海覆盖下首页安全区 | 无刘海基准 [01-home.png](screenshots/01-home.png) | [09-home-cutout.png](screenshots/09-home-cutout.png) | `hole` 刘海下 `maxBgDiff=0`、`darkIconPixels=276`，顶栏控件 `y >= 63px` 无遮挡 | 通过 |
| 开启刘海覆盖下聊天页安全区 | 无刘海基准 [02-chat-seamless.png](screenshots/02-chat-seamless.png) | [10-chat-cutout.png](screenshots/10-chat-cutout.png) | `hole` 刘海下 `maxBgDiff=0`、`darkIconPixels=276`，顶栏返回/胶囊/详情按钮清晰无遮挡 | 通过 |

- 是否实际打开原图：是（已逐张打开全部 11 张原图核对）。截图尺寸均为 `1080×2400`，环境一致。
- 实际入口点击、输入、保存和持久化结果：已实测长按双侧消息、系统返回键关菜单、复制粘贴读取系统剪贴板、草稿保留+取消引用+再次引用发送，以及返回重进页面后的数据重加载（首轮 QA 发现并修复了 `Vault.java` 未放行 `draft.reply:`、`nsh.json`/`MainActivity.java` 缺失 `"clipboard": true` 以及 toast `<Overlay>` 短暂拦截触摸三个实机缺陷）。
- Fixture 覆盖范围与真实业务覆盖范围：`qa_android.py` 使用完整打包 APK 与模拟归属 PC 实跑，单测 `chat-actions.test.mjs` 额外覆盖纯图片消息默认 `"图片"` 摘要与多机中继转发。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| 长按 Bot 气泡 → 点击「复制」 | 系统剪贴板写入 Markdown 原文 | 粘贴回输入框完全一致 | `botCopiedText == "**进度总结**\n已完成核心接口联调，待补充回归验证。"`（[qa-results.json](artifacts/qa-results.json)） | 通过 |
| 长按用户气泡 → 点击「复制」 | 系统剪贴板写入用户原文 | 粘贴回输入框完全一致 | `userCopiedText == "请帮我总结一下今天的进度"`（[qa-results.json](artifacts/qa-results.json)） | 通过 |
| 先输入 `DraftKeep_` 再引用 Bot 气泡 | 保留草稿且不触发发送 | 输入框保持 `DraftKeep_`，消息总数不变，取消引用仍保留 | `draftPreservedAfterQuote == "DraftKeep_"`（[qa-results.json](artifacts/qa-results.json)） | 通过 |
| 引用 Bot 气泡输入 `ReplyBot` 并手动发送 | 归属电脑持久化 `replyTo` 与单行 `replyText` | 持久化成功并收到回执 | `id: msg-812a45a5-f618-4db9-82e5-1c1fe02ae6ba`, `replyTo: "qa-bot-1"`, `replyText: "**进度总结** 已完成核心接口联调，待补充回归验证。"`（[owner-state.json](artifacts/owner-state.json)） | 通过 |
| 引用用户气泡输入 `ReplySelf` 并手动发送 | 归属电脑持久化 `replyTo` 用户消息 | 持久化成功并可在重进聊天后完整渲染 | `id: msg-301a565c-aa2e-4382-ae73-6305de697b80`, `replyTo: "qa-user-1"`, `replyText: "请帮我总结一下今天的进度"`（[owner-state.json](artifacts/owner-state.json)） | 通过 |

## 失败、未验证项与复验

- 缺失环境/失败步骤：
  1. `pnpm --silent verify check` 整体返回退出码 `1`（10 项中 7 项通过、3 项失败），3 项失败均由共享主工作树中其它并行任务遗留的改动引发（`packages/agent/src/protocol.ts` 中 `preview.resolve`/`preview.release` 未写入功能地图，导致 `feature-map` 失败及 `control-tests` 联动失败 `cli.test.mjs:419`；桌面 `apps/desktop/tests/markdown.test.tsx:249,298` 未通过），按不扩大任务范围与不改桌面原则未去修改上述文件。
  2. 未在物理真机（不同品牌挖孔/水滴屏、手势导航栏）、iOS 设备及 Android 9–14 真机上进行人工手测；按约定未交付正式安装包（`dist/` 为空）。
- 影响范围：仅代表共享主工作树当前全局 `verify check` 门禁需在并行 `preview.*` 与桌面链接测试合入补齐后才能整体返绿；本次 Android 自身构建、类型检查、单测与 Android 15 模拟器交互验证已全部通过。
- 下一轮具体复验命令与人工操作：待共享主工作树补齐 `preview.*` 功能地图及修复 `markdown.test.tsx` 后重跑 `pnpm --silent verify check`；真机验收可另在目标手机按本报告步骤验证长按手势、系统剪贴板、手势导航条与物理刘海适配。
- 关联功能地图或检查规则：[android.md](../../../references/features/android.md)、[chat.md](../../../references/features/chat.md)。

## 最终结论

- 代码检查：`nsh check apps/mobile`、6/6 `apps/mobile/tests/*.test.mjs`、`check-rules.mjs`、`check-source-copies.mjs` 全部通过（`verify check` 7/10 通过，3 项失败为共享主树作用域外并发问题）。
- 原生显示：通过（11/11 截图人工复核，状态栏与底部导航栏 `#FBFBFA` 无接缝、`maxBgDiff=0`、深色系统图标可读、刘海与软键盘无遮挡、置顶 Bot 卡片显著放大）。
- 实际交互：通过（双侧气泡长按菜单严格仅「引用」「复制」，返回键关闭、复制读取系统剪贴板、草稿保留与取消引用均符合预期）。
- 真实业务：通过（引用 Bot/用户消息手动发送后均由模拟归属电脑持久化 `replyTo`/`replyText` 并在退出重进聊天后恢复）。

对话中展示的最终结果图片：
- 主截图（聊天消息长按菜单）：`test/mobile/2026-11-28/073500-android-chat-actions-edge/screenshots/03-bot-longpress-menu.png`
- 引用保留草稿截图：`test/mobile/2026-11-28/073500-android-chat-actions-edge/screenshots/05-quote-draft-preserved.png`
- 首页置顶放大与无缝状态栏截图：`test/mobile/2026-11-28/073500-android-chat-actions-edge/screenshots/01-home.png`
- 聊天页无缝状态栏截图：`test/mobile/2026-11-28/073500-android-chat-actions-edge/screenshots/02-chat-seamless.png`
- 详情页无缝状态栏截图：`test/mobile/2026-11-28/073500-android-chat-actions-edge/screenshots/08-detail-seamless.png`
