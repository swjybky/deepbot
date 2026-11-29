# 已发送引用回复聊天气泡展示验证

- 时间与时区：2026-11-26 01:23–01:30 PST
- 验证人：Antigravity（Execution Agent）
- 目标/触发条件：已发送引用回复在深色回复气泡上方另起一行显示独立、右对齐的浅色单行引用摘要；长内容单行省略，短内容随文字收缩，窄栏正确截断，普通回复与既有引用创建/取消交互保持不变，历史重启读回一致。
- 代码：基准提交 `4a5ac0b` + 工作区改动（`sourceVersion: 63de797722845eda05f2eceff44c5173a191485ba76570bc3ceea4ebe8cd55df`）。本次改动文件：`apps/desktop/ui/state/types.ts`、`apps/desktop/ui/state/bots.ts`、`apps/desktop/ui/features/chat/MessageBubble.tsx`、`apps/desktop/FixtureApp.tsx`、`apps/desktop/MessageWidthFixture.tsx`、`apps/desktop/tests/shell.test.tsx`、`apps/desktop/tests/message-width.test.tsx`、`design/layout.md`、`references/features/chat.md`。
- 环境：Linux、`nsh 0.4.0 (e626a8d)`、Node `v26.13.1`、私有 Xvfb X11 显示（`GDK_BACKEND=x11`、`GSK_RENDERER=cairo`）、1280×800（截图 1270×790）与 900×800（截图 890×790）、字体 `Noto Sans CJK SC`。
- 数据：隔离 `/var/tmp/deepbot-quote-native-*`（正式 `App.tsx` + 真实 Node sidecar + 本地模拟 OpenAI 服务）与 verify 实例 `8d25588a28a05933`（Bubblewrap 沙箱 + 真实 sidecar + 本地模型替身），合成测试对话，未触及用户桌面或真实数据目录。
- 参照：用户需求描述与截图层级、[design/layout.md](../../../../design/layout.md)、[design/tokens.md](../../../../design/tokens.md)、[references/features/chat.md](../../../../references/features/chat.md)。
- 总结论：通过（隔离原生界面、历史读回、悬停刷新轨迹与全量 `verify check` 均通过；未在 macOS/Windows/Wayland 或真实在线模型上实测）。

## 复现与预期

1. 前置条件：
   - `packages/agent` 已有 `replyTo` 发送校验与 `session.sqlite`（`deepbot.ledger`）持久化与快照广播；桌面端 `bots.ts` 仅传了 `replyTo`，`MessageBubble.tsx` 未渲染引用摘要。
   - 经代码与文档核对（`apps/desktop/ui/`、`design/`、`references/features/chat.md`），DeepBot 此前无「点击引用摘要跳转到原消息」交互；按既有约束将摘要渲染为非可点击 `<View>`。
2. 从真实入口执行的操作：
   - 悬停 Bot 回复，点「回复」在输入框上方生成引用预览，截屏后点「取消引用」确认撤回。
   - 再次点「回复」引用多行长英文申诉文本并发送「谢谢」；引用短句「好的」并发送「收到」；再发送普通消息「普通回复样式不变」。
   - 打开右侧信息栏并将窗口缩窄至 900×800 验证窄栏截断。
   - 关闭原生窗口与 sidecar 后，沿用同一 SQLite 文件（校验 inode 不变）冷重启 `App.tsx` 并再次打开窄栏对比。
   - 在隔离原生 `FixtureApp.tsx --trace` 中构造带引用消息，在输入框键入草稿「草稿稳定检查」，悬停引用消息并连续推送 3 次 `refresh-snapshot`，测试鼠标移入回复按钮、移出至输入框、再移回气泡。
3. 可观察的预期结果：
   - 深色回复气泡上方另起一行显示右对齐浅色摘要（`bg-secondary`、`border-edge`、`rounded-card`、`text-label`、`text-muted-foreground`、`gap-1` 紧凑间距）。
   - 多行引用换行压成空格单行并尾部省略，短引用按内容收缩，窄栏在 900×800 + 右栏下仍保持单行省略且右边缘对齐、无溢出。
   - 普通消息无多余引用块；冷重启后画面与发送时完全一致；刷新期间草稿与悬停按钮保持稳定，文本节点无重建。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `pnpm --silent verify check --run 8d25588a28a05933`（仓库根目录） | 0（9/9 项通过） | passed | [verify-check.json](artifacts/verify-check.json) |
| ├ `feature-map`（`node scripts/check-feature-map.mjs`） | 0（11 页覆盖 46 入口） | passed | [map-check.log](logs/map-check.log) |
| ├ `source-rules`（`node scripts/check-rules.mjs`） | 0（24 条规则通过） | passed | [source-rules.log](logs/source-rules.log) |
| ├ `rules-tests`（`node --test scripts/check-rules.test.mjs`） | 0（3/3，0 skipped） | passed | [rules-test.log](logs/rules-test.log) |
| ├ `agent-types`（`tsc --noEmit`） | 0（0 diagnostics） | passed | [agent-types.log](logs/agent-types.log) |
| ├ `agent-tests`（`node --test`） | 0（120/120，0 skipped） | passed | [agent-test.log](logs/agent-test.log) |
| ├ `desktop-clippy`（`cargo clippy -D warnings`） | 0 | passed | [ui-clippy.log](logs/ui-clippy.log) |
| ├ `desktop-types`（`nsh check apps/desktop`） | 0（0 diagnostics） | passed | [ui-types.log](logs/ui-types.log) |
| ├ `desktop-tests`（`nsh test apps/desktop`） | 0（103/103，0 skipped） | passed | [ui-test.log](logs/ui-test.log) |
| └ `control-tests`（`tools/control/cli.test.mjs`） | 0（15/15，0 skipped） | passed | [control-test.log](logs/control-test.log) |

unknown class 检查：`nsh check` 与 `nsh test` 均无未知 class 诊断，`.lint/verify.json` 规则通过。

## 原生截图与实际对比

| 检查项与位置 | 参照/说明 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 引用入口与输入预览 | 悬停 Bot 气泡点回复 | [01-quote-composer](screenshots/01-quote-composer.png) | 输入框上方显示单行 `回复：下面这段可以直接用来申诉： I am very upset ...` 与 `取消引用` | 通过 |
| 宽窗已发送引用与普通消息（1270×790） | 真实 `App.tsx` + sidecar | [02-quoted-wide-1280](screenshots/02-quoted-wide-1280.png) | 右侧「谢谢」上方紧贴右对齐浅色单行摘要（尾部省略），「收到」上方「好的」按内容收缩；普通回复无多余块 | 通过 |
| 窄栏截断（890×790 + 右侧信息栏） | 窄栏宽度约束 | [03-quoted-narrow-panel-900](screenshots/03-quoted-narrow-panel-900.png) | 长引用缩至 `下面这段可以直接用来申诉： I a…` 单行省略，右边缘与「谢谢」气泡对齐、无溢出 | 通过 |
| 冷重启历史读回（宽窗 + 窄栏） | 同一 `session.sqlite` inode `10777930` | [04-history-reload-1280](screenshots/04-history-reload-1280.png) · [05-history-reload-narrow-900](screenshots/05-history-reload-narrow-900.png) | 画面与重启前完全一致，所有引用摘要及省略行为准确还原 | 通过 |
| 悬停与后台刷新稳定性（--trace） | `refresh-snapshot` × 3 | [06-hover-before-refresh](screenshots/06-hover-before-refresh.png) · [07-hover-after-refresh](screenshots/07-hover-after-refresh.png) | 刷新前后悬停「回复」按钮位置稳定、草稿「草稿稳定检查」保留；轨迹日志确认气泡与引用文本 0 重建 | 通过 |
| 官方 `verify ui run chat-send --target native` | 标准普通消息回归 | [01-typed](screenshots/native-chat-send-1795685128862-9d39f412-01-typed.png) · [02-replied](screenshots/native-chat-send-1795685128862-9d39f412-02-replied.png) | 普通发送与 `DEEPBOT_VERIFY_OK` 气泡显示正常，无错误浮层 | 通过 |

是否实际打开原图：是（以上 9 张原生 PNG 均已逐张打开核对）。截图尺寸/环境是否一致：是（1270×790 与 890×790 窄栏对照）。
实际入口点击、输入、保存和持久化结果：真实 `App.tsx` 悬停点「回复」→「取消引用」→ 重新引用发送 → SQLite 落库 → 冷重启读回一致；`verify api` 重启前后快照逐字节一致。
Fixture 覆盖范围与真实业务覆盖范围：`FixtureApp.tsx` 额外覆盖纯图片目标显示「图片」、缺失 `replyTo` 原消息不渲染、以及 `refresh-snapshot` 下悬停与草稿稳定；`MessageWidthFixture.tsx` 覆盖 360/660/1100/1500pt 视口下长/短引用高度同为单行。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| `verify api call message.send` 发送带 `replyTo` 消息「谢谢」 | 落库并经 `env restart --scope all` 保持不变 | 重启前后快照消息列表完全一致，`replyTo` 为 `msg-6d999a0b-035d-45d5-8a9c-fe255f036a4d` | [重启前快照](artifacts/api-snapshot-before-restart.json) · [重启后快照](artifacts/api-snapshot-after-restart.json) | 通过 |
| 原生 `App.tsx` 完整会话写入 `session.sqlite` | 保留 `replyTo` 并正常停机清理 `agent.lock` | 10 条消息完整写入，冷重启前后 inode 均为 `10777930` | [SQLite 消息读回](artifacts/native-sqlite-messages.json) · [Pass 1 日志](logs/native-pass1.log) · [Pass 2 日志](logs/native-pass2-reload.log) | 通过 |
| `verify ui run chat-send`（Browser + Native）与 `evidence report` | 均通过且证据新鲜 | `evidence report` 返回 `status: passed`、`visualStatus: passed`、`fresh: true` | [浏览器结果](artifacts/ui-browser-chat-send.json) · [原生结果](artifacts/ui-native-chat-send.json) · [视觉复核](artifacts/review-save.json) · [证据报告](artifacts/evidence-report.json) | 通过 |
| 原生 `--trace` 悬停刷新与边界移入移出 | 刷新期间节点不重建，移入按钮保留、移出消失 | `refresh-snapshot` 期间引用消息节点 0 Create / 0 Delete，草稿保持「草稿稳定检查」 | [轨迹日志](logs/hover-refresh-trace.log) | 通过 |

## 失败、未验证项与复验

- 未验证项：macOS、Windows、Wayland 原生宿主画面与指针样式（本次环境为 Linux Xvfb + GTK4 X11/Cairo）；真实在线大模型（测试使用隔离本地模型替身）；用户正在运行的桌面窗口未操作。
- 权限说明：遵循 `deleteFiles: false`，未删除仓库或临时目录文件（含早期空试跑目录 `012133-quoted-reply-display` 及未清理 `/var/tmp` 实例目录）。
- CLI 能力建议：`tools/control/scenario.mjs` 尚不支持 `hover` 步骤，故带悬停触发的「点引用回复并发送」原生验收通过独立隔离 `nsh test --target linux` 脚本完成；按 `skills/verify/SKILL.md` 在最终回复中向用户提议增加 `{"hover": "<locator>"}` 步骤。

## 最终结论

- 代码检查：通过（`verify check` 9/9 项全绿，`agent` 120/120、`desktop` 103/103、`control` 15/15、`rules` 3/3，类型检查与 Clippy 0 错误，0 跳过）。
- 原生显示：通过（已逐张打开并核对全部 9 张隔离原生截图，视觉层级、单行省略、按内容收缩、窄栏截断与普通消息样式均符合要求）。
- 实际交互：通过（悬停入口、引用创建与取消、按钮移入移出及刷新草稿稳定均在隔离 GTK4 原生环境实操验证）。
- 真实业务：通过（隔离真 sidecar + SQLite 冷重启读回一致，`evidence report` `status: passed`、`visualStatus: passed`）。

对话中展示的最终结果图片：`test/chat/2026-11-26/012301-quoted-reply-display/screenshots/02-quoted-wide-1280.png`、`03-quoted-narrow-panel-900.png`、`04-history-reload-1280.png`（覆盖宽窗、窄栏与冷重启历史读回）。
