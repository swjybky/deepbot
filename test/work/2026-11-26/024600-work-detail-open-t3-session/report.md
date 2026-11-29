# 事项详情「打开 T3 会话」桌面直达入口验证

- 时间与时区：2026-11-26 02:46 PST
- 验证人：Antigravity（Execution Agent）
- 目标/触发条件：在「事项详情 → 执行 → 派活对象」一行的改派下拉框右侧新增桌面端专用「打开 T3 会话」按钮（`testID="work-open-t3-session"`），点击复用现有桌面导航机制直接在本机 T3 Code 桌面端定位该事项实际绑定的环境与线程，覆盖运行中/已结束、排队未拿到会话、非 T3 执行器、下拉未提交改派、远端 T3 绑定与桌面启动失败，且不自动拉起浏览器或跳回 T3 首页。
- 代码：基准提交 `4a5ac0b` + 工作区改动（`sourceVersion: eabe5fb93ce5f9ead97f7083782cdc1e35816e2e50854cb9adccc66d95622cdd`）。本次改动文件：`apps/desktop/ui/state/runtime.ts`、`apps/desktop/ui/state/t3-thread.ts`、`apps/desktop/ui/features/bot-info/WorkDetail.tsx`、`apps/desktop/FixtureApp.tsx`、`apps/desktop/tests/t3-thread-link.test.tsx`、`references/features/work.md`、`design/components/list.md`。
- 环境：Linux、`nsh 0.4.0 (e626a8d)`、Node `v26.13.1`、私有 Xvfb X11 显示（`DEEPBOT_VERIFY_XVFB=/var/tmp/deepbot-xvfb.QQmuTl/usr/bin/Xvfb`、`GDK_BACKEND=x11`、`GSK_RENDERER=cairo`）、`1280×800` / `500×800` / `380×800`、真实安装的 `T3 Code (Nightly) 0.1.13-nightly.20261125.5258`（隔离启动于 `127.0.0.1:13895`）。
- 数据：verify 隔离实例 `8d17a103b68050a7`（Bubblewrap 沙箱 + 真实 sidecar + 本地模型替身）；隔离原生与桌面协议联调目录 `/var/tmp/deepbot-t3-session-verify/`（独立 `DEEPBOT_DATA_DIR`、`XDG_DATA_HOME`、`XDG_CONFIG_HOME`、`T3CODE_HOME`、`dbus-daemon` 与私有 Xvfb），未触及用户真实桌面或数据目录。
- 参照：[design/components/button.md](../../../../design/components/button.md)、[design/components/select.md](../../../../design/components/select.md)、[design/components/list.md](../../../../design/components/list.md)、[design/components/feedback.md](../../../../design/components/feedback.md)、[design/layout.md](../../../../design/layout.md)、[references/features/work.md](../../../../references/features/work.md) 与 [上轮 T3 桌面跳转报告](../../2026-11-25/182600-t3-desktop-thread/report.md)。
- 总结论：通过（全量 `verify check` 9/9 通过、`evidence report` `status: passed` / `visualStatus: passed`、隔离 GTK4 宽/窄屏截图与 `--trace` 零重建验证通过、真实 `App.tsx` + Rust `t3_link.rs` + `gio open` + 隔离实装 T3 Nightly 桌面导航实测通过；macOS、Windows、Wayland 与已连接远端 T3 的实机桌面定位未在本次验证）。

## 复现与预期

1. 前置条件：
   - 原 `WorkDetail.tsx` 仅在收到 `external` 待回复请求时通过 `ChoiceCard` 渲染 `T3ThreadButtons`，在「执行 → 派活对象」行只有 `work-assignee` 下拉改派，无直达 T3 会话入口。
   - 复用 `apps/desktop/ui/state/t3-thread.ts` 的目标解析与 `apps/desktop/src/t3_link.rs` 的 Linux `gio open` 启动器，新增桌面专用 `openWorkT3Session(workId)` 与 `isT3Assignee` / `workAssignment`。
2. 从真实入口执行的操作：
   - 标准 `verify` `work-flow` 场景（Browser 与 Native）：从聊天发起合成事项，打开「动态 → 事项详情」，确认 `self` 派工行不显示 `打开 T3 会话`，关闭并多次重开弹窗。
   - 隔离 GTK4 原生界面（Suite 1，`FixtureApp.tsx --trace`）：检查 1280×800、500×800、380×800 下的按钮布局与文字完整性；悬停「打开 T3 会话」并推送 4 次后台快照刷新检验节点稳定性；依次验证排队无会话（禁用）、`self` 选定未提交远端 T3 下拉（不显示）、远端 T3 绑定点击（顶部红色错误提示且无浏览器回退）。
   - 真实 `App.tsx` + Rust `DesktopLinks.openT3Thread` + `gio open` + 隔离 sidecar（Suite 2A/2B/2C）：
     - 2A：派发真实 `t3code` 事项至本地测试 MCP 服务，点击「打开 T3 会话」核对 `.desktop` 协议处理器收到的精确 URI 与零浏览器调用；
     - 2B：沿用持久化 `session.sqlite` 在无 `x-scheme-handler/t3code` 的隔离 XDG 环境中点击「打开 T3 会话」，核对顶部错误提示且无浏览器回退；
     - 2C：使用 OAuth MCP 配对将真实 DeepBot `App.tsx` 连到隔离启动的实装 `T3 Code (Nightly)`（`127.0.0.1:13895`），发起派工后点击「打开 T3 会话」，核对 T3 Nightly 桌面窗口直接切换到目标线程路由。
3. 可观察的预期结果：
   - 按钮仅在实为 T3 Code 派工时显示于 `work-assignee` 右侧（已结束且已有会话时仍显示），排队无会话时禁用。
   - 始终读取当前实际派工绑定的环境与线程，忽略下拉框尚未提交的改派草稿。
   - 仅走桌面协议打开，远端/未同步/不匹配/首页 URL 或启动失败均弹出顶部错误提示，不自动打开浏览器，也不渲染「在浏览器打开」。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `pnpm --silent verify check --run 8d17a103b68050a7`（仓库根目录） | 0（9/9 项通过） | passed | [verify-check.json](artifacts/verify-check.json) |
| ├ `feature-map`（`node scripts/check-feature-map.mjs`） | 0（11 页覆盖 47 入口） | passed | [map-check.log](logs/map-check.log) |
| ├ `source-rules`（`node scripts/check-rules.mjs`） | 0（24 条规则通过） | passed | [source-rules.log](logs/source-rules.log) |
| ├ `rules-tests`（`node --test scripts/check-rules.test.mjs`） | 0（3/3，0 skipped） | passed | [rules-test.log](logs/rules-test.log) |
| ├ `agent-types`（`tsc --noEmit`） | 0（0 diagnostics） | passed | [agent-types.log](logs/agent-types.log) |
| ├ `agent-tests`（`node --test`） | 0（122/122，0 skipped） | passed | [agent-test.log](logs/agent-test.log) |
| ├ `desktop-clippy`（`cargo clippy -D warnings`） | 0 | passed | [ui-clippy.log](logs/ui-clippy.log) |
| ├ `desktop-types`（`nsh check apps/desktop`） | 0（0 diagnostics） | passed | [ui-types.log](logs/ui-types.log) |
| ├ `desktop-tests`（`nsh test apps/desktop`） | 0（110/110，0 skipped，含 `t3-thread-link.test.tsx` 10/10 与 `work-list.test.tsx` 6/6） | passed | [ui-test.log](logs/ui-test.log) |
| └ `control-tests`（`tools/control/cli.test.mjs`） | 0（15/15，0 skipped） | passed | [control-test.log](logs/control-test.log) |

unknown class 检查：`nsh check` 与 `nsh test` 均无未知 class 诊断。

## 原生截图与实际对比

| 检查项与位置 | 参照/说明 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 宽窗运行中 T3 派工（1280×800） | `design/components/button.md`、`select.md` | [01-wide-1280-running-t3](screenshots/01-wide-1280-running-t3.png) | `派活对象 / T3 Code` 在左，小号胶囊「打开 T3 会话」位于 `T3 Code v` 下拉框右侧、间距协调，无浏览器按钮 | 通过 |
| 悬停 + 4 次快照刷新前后对照 | `design/layout.md#后台刷新与交互状态` | [02-hover-before](screenshots/02-hover-before-refresh.png) · [03-hover-after](screenshots/03-hover-after-refresh.png) | 刷新第 5 次文案更新，按钮悬停浅底保留，`--trace` 确认 `work-assignee`(774) 与 `work-open-t3-session`(782) 移除次数为 0 | 通过 |
| 500×800 窄窗布局 | 窄窗换行约束 | [04-narrow-500-running-t3](screenshots/04-narrow-500-running-t3.png) | `派活对象` 与两个右侧控件同排正常展示，无截断或溢出 | 通过 |
| 380×800 极窄窗布局 | `max-w-[68%]` 换行修复后 | [05-narrow-380-running-t3](screenshots/05-narrow-380-running-t3.png) | `派活对象 / T3 Code` 完整无省略，`T3 Code v` 与「打开 T3 会话」右对齐折成两行 | 通过 |
| 排队未同步会话 | 排队禁用语义 | [06-queued-disabled](screenshots/06-queued-disabled.png) | 卡片右上显示「排队」，「打开 T3 会话」保留位置并呈禁用淡化态 | 通过 |
| `self` 派工选未提交远端 T3 下拉 | 未提交草稿隔离 | [07-self-uncommitted-remote](screenshots/07-self-uncommitted-remote.png) | 下拉临时选为「测试办公机」并展开远端项目选择，实派仍为 `Bot 自己`，不显示「打开 T3 会话」 | 通过 |
| 远端 T3 绑定点击提示 | `design/components/feedback.md` | [08-remote-t3-error-toast](screenshots/08-remote-t3-error-toast.png) | 顶部红色浮层提示「错误：无法确认本机 T3 Code 桌面版已连接原执行器」，无「在浏览器打开」，`openedUrls` 为空 | 通过 |
| 真实 `App.tsx` 运行中派工 | 真实 sidecar + 本地 T3 MCP | [09-real-app-running-t3](screenshots/09-real-app-running-t3.png) | 运行中事项「T3 真实派工」显示 `T3 Code v` 与可用「打开 T3 会话」，点击成功调用桌面处理器 | 通过 |
| 真实 `App.tsx` 无协议处理器 | 隔离 XDG（无 `t3code` 处理器） | [10-real-app-no-handler-error](screenshots/10-real-app-no-handler-error.png) | 冷重启后读回同一事项，点击弹出红色错误提示「无法打开 T3 Code 桌面版，请检查是否已安装并注册打开协议」，无浏览器回退 | 通过 |
| 真实 `App.tsx` → 实装 T3 Nightly | 隔离 `T3 Code (Nightly)` `0.1.13-nightly.20261125.5258` | [11-deepbot-before](screenshots/11-real-t3-deepbot-before-click.png) · [12-t3-nightly-after](screenshots/12-real-t3-nightly-after-click.png) | 因隔离环境无 Codex 登录，T3 线程以失败结束并仍保留「打开 T3 会话」；点击后 T3 Nightly 窗口直接切换到 `DeepBot Isolated / [小菜] 验证实装 T3 桌面端线程直达` | 通过 |
| 官方 `verify ui run work-flow` | 标准 `self` 事项回归 | [01-activity](screenshots/native-work-flow-1795689697434-b2e95ce4-01-activity.png) · [02-detail](screenshots/native-work-flow-1795689697434-b2e95ce4-02-work-detail.png) | 标准 `Bot 自己` 事项仅显示下拉改派与停止按钮，关闭及两次重开均恢复摘要 | 通过 |

是否实际打开原图：是（以上全部 17 张原生/隔离截图均已逐张用 `read_file` 查看）。截图尺寸/环境是否一致：是（均在私有 Xvfb GTK4/X11 下采集，覆盖 1280×800、500×800、380×800）。
实际入口点击、输入、保存和持久化结果：真实 `App.tsx` 对话派发至 T3、SQLite 持久化并在冷重启（Suite 2B）读回 `sessionRef` 后点击均已验证。
Fixture 覆盖范围与真实业务覆盖范围：`t3-thread-link.test.tsx`（10/10）覆盖本地直链、hosted 链接、已结束保留/无会话隐藏、排队转运行、非 T3 隐藏、未提交下拉草稿忽略、改派回 `self` 移除、远端/非本机/缺字段/线程不匹配/T3 首页 URL 拒绝、启动器返回 `false`/抛错、后台刷新；真实业务由 Suite 2A/2B/2C 验证。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| Suite 2A 真实 `App.tsx` 点击「打开 T3 会话」 | `gio open` 收到精确 `t3code://` URI，浏览器未调用 | 处理器收到 `t3code://threads/env-real-123/mcp%3Areal-t3-thread-789`，`browser-spy.log` 未创建 | [桌面处理器日志](logs/suite2a-t3-desktop-launched.log) · [运行日志](logs/suite2a-app.log) · [汇总 JSON](artifacts/suite2-launcher-summary.json) | 通过 |
| Suite 2B 无 `t3code` 协议处理器环境点击 | 提示检查安装及协议，无浏览器调用 | `gio mime` 返回无默认应用；`exitCode: 0`，`browserCalls: []` | [gio mime 输出](logs/suite2b-gio-mime.log) · [运行日志](logs/suite2b-app.log) | 通过 |
| Suite 2C 真实 `App.tsx` → 隔离 `T3 Code (Nightly)` | T3 桌面端切到精确会话路由 | 启动参数为 `t3code://threads/3abe6812-b7c5-4fab-9732-5d1d4bc400f9/mcp%3Alaunch%3Ad993283a53df9ea8bccb64f15ff501ad4d158f7365262e126396f85366a9fc03`，T3 CDP 切到对应路由，`browserCalls: []` | [包装器 URI 日志](logs/suite2c-t3-wrapper.log) · [DeepBot 日志](logs/suite2c-deepbot.log) · [汇总 JSON](artifacts/suite2-launcher-summary.json) | 通过 |
| Suite 1 `--trace` 4 次快照刷新 | `work-assignee` 与 `work-open-t3-session` 原生节点不重建 | 节点 `774`、`782`、`784` 在刷新段内 `Removed: []` | [原生 Trace 日志](logs/suite1-native-trace.log) | 通过 |
| `verify` 全量标准流（`runId=8d17a103b68050a7`） | `work-flow`（Browser/Native）、`api snapshot`、9/9 check、视觉复核全通过 | `status: "passed"`、`fresh: true`、`visualStatus: "passed"` | [verify-check.json](artifacts/verify-check.json) · [evidence-report.json](artifacts/verify-evidence-report.json) · [snapshot.json](artifacts/verify-api-snapshot.json) | 通过 |

## 失败、未验证项与复验

- 未验证项：
  - macOS、Windows 与 Linux Wayland 宿主的实际桌面端 URI 拉起与手形指针渲染未实测（本次环境为 Linux Xvfb + GTK4 X11/Cairo）。
  - 远端 T3 绑定在「本机 T3 桌面已通过 Linked environments 配对同一远端环境」时的直接跳转尚未支持或实测（当前按 `t3.desktopLocal` 逻辑仅允许本机回环执行器直达，远端 T3 显示明确错误提示）。
  - 鼠标在按钮文字上的指针外形无法由 headless 断言读取，需在有真实光栅指针的桌面窗口目视确认。
- 权限说明：遵循 `deleteFiles: false`，未删除仓库或 `/var/tmp` 下验证临时目录。

## 最终结论

- 代码检查：通过（`verify check` 9/9 全通过，`agent` 122/122、`desktop` 110/110、`control` 15/15、`rules` 3/3，Clippy 与双端类型检查 0 诊断）。
- 原生显示：通过（已逐张打开并核对全部 17 张原生/隔离截图，1280/500/380 宽窄屏、禁用态、错误浮层与真实 T3 Nightly 窗口均正常）。
- 实际交互：通过（按钮点击、下拉未提交草稿隔离、改派切换、`--trace` 刷新悬停不重建均已实测）。
- 真实业务：通过（真实 `App.tsx` + Rust `t3_link.rs` + `gio open` + 隔离实装 T3 Nightly 桌面导航通过，`verify evidence report` 返回 `status: "passed"`、`visualStatus: "passed"`）。

对话中展示的最终结果图片：
- `/home/swj/project/deepbot/test/work/2026-11-26/024600-work-detail-open-t3-session/screenshots/01-wide-1280-running-t3.png`
- `/home/swj/project/deepbot/test/work/2026-11-26/024600-work-detail-open-t3-session/screenshots/05-narrow-380-running-t3.png`
- `/home/swj/project/deepbot/test/work/2026-11-26/024600-work-detail-open-t3-session/screenshots/10-real-app-no-handler-error.png`
- `/home/swj/project/deepbot/test/work/2026-11-26/024600-work-detail-open-t3-session/screenshots/12-real-t3-nightly-after-click.png`
