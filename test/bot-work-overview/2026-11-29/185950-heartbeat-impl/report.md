# Bot 运行概览 · 心跳验证记录

- 时间与时区：2026-11-29 18:48 起，PST（UTC−08:00）。
- 设计：Claude Opus 5.5；实现与验证：Pi · GPT-6.2 Sol。
- 目标/触发条件：真实派工同时产生执行中与已完成事项；结果进入视口才清未看。检查后台刷新不重建悬停行。
- 代码：Git `bef792c53bd096b62d49d03062ad3035e3607890` 加主工作树未提交改动。`sourceVersion=0518d4ce2aa242c85bb3e536c3f56466dd4547135212d5d33a17d1ca881d0461`。
- 环境：Ubuntu 26.04.1 LTS / Linux 7.0.0-43-generic，NSH 0.4.0 (e626a8d)，GTK 4.22.4，私有 Xvfb，X11/Cairo，Noto Sans CJK SC。窗口 1280×800pt，原生截图 1270×790px。悬停用 NSH 原生测试输入，按住和松开用私有 X11 的 `xdotool`。
- 数据：verify run `adfcc4cbc33684ca`；正式 App / 真实 Node sidecar / 本地模型替身及 self 执行器。原生各场景使用独立临时数据库；原生交互节点对照另用同源 Fixture，注入事项更新。
- 参照：[设计稿 §3](../184604-heartbeat-design/design.html)、[侧栏顶部操作](../../../../design/sidebar.md#顶部操作与运行概览)、[后台刷新与交互状态](../../../../design/layout.md#后台刷新与交互状态)。
- 总结论：同源码全量 16/16 通过；原生主场景及两项回归通过，已核对 18 张原生图；真实业务快照与本机未看隔离通过。

## 复现与预期

1. 严格使用 verify 隔离实例：`R=$(pnpm --silent verify env start | node -pe 'JSON.parse(require("fs").readFileSync(0)).runId')`。本机用 `DEEPBOT_VERIFY_XVFB=/var/tmp/deepbot-xvfb.txzEVm/unpacked/usr/bin/Xvfb`。
2. `pnpm --silent verify ui run bot-work-overview --target native --run "$R"`。先验证双空态及「＋」新建旁观 Bot，再给小菜发送 `DEEPBOT_VERIFY_CHAT_ACTIVITY`（启动一个较长的执行中事项）和 `DEEPBOT_VERIFY_DELIVERIES`（两个后台事项经真实验收完成），以旁观 Bot 停留在另一对话。
3. 看入口 `1/2`、检查概览两个区都有小菜、完成行有徽标 `2`。点完成行名称，核对弹层关闭、进入小菜、展示两条结果，入口回到 `1/0`，重新展开时完成总数仍是 `2`。
4. Fixture 检查远端快照 pending/旧端及本机 Agent 断连、基线、同一查看端重连、两份独立保存、模态遮挡、窗口不可见和历史滚动；不把带事项 ID 的普通文本误作结果。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `nsh test apps/desktop/tests/work-overview.test.tsx` | 0 / 5 | 通过 | [headless](logs/work-overview-headless.log) |
| `pnpm --filter @deepbot/agent exec node --test tests/peer-work-overview.test.ts` | 0 / 2 | 通过 | 包含在全量 Agent 测试 |
| `pnpm --silent verify ui run bot-work-overview --target native --run "$R"` | 0 / 1 | 通过 | [场景](logs/bot-work-overview-native.log) |
| `pnpm --silent verify ui run sidebar-switch --target native --run "$R"` | 0 / 1 | 通过 | [场景](logs/sidebar-switch-native.log) |
| `pnpm --silent verify ui run chat-send --target native --run "$R"` | 0 / 1 | 通过 | [场景](logs/chat-send-native.log) |
| `nsh test --target linux --trace apps/desktop/FixtureApp.tsx < trace.js` | 0 / 1 | 通过 | [全量 trace](logs/trace.log) |
| `nsh test --target linux apps/desktop/FixtureApp.tsx < extra.js` | 0 / 1 | 通过 | [组合键、提示、断线](logs/keyboard-tooltip-unavailable-native.log) |
| `pnpm --silent verify check`（独立检查 run `24208c1734c403e7`） | 0 / 16 项 | 全部通过；源码指纹与原生 run 相同 | [结构化结果](artifacts/check.json)、[Agent 211/211](logs/agent-test.log)、[Desktop 151/151](logs/ui-test.log) |

同实例 `verify check --run "$R"` 等待共享 Rust 构建锁 300 秒后返回 [`BUILD_CACHE_BUSY`](artifacts/check-attached-cache-busy.json)。独立执行的全量检查通过并核对了完整源码指纹，未把该检查伪记为原生实例的结果。[原生实例证据](artifacts/evidence-report.json) 因而显示 `incomplete`（仅缺 `checks:agent`、`checks:ui`；原生场景和视觉复核已记录）。

原生场景日志无 `unknown class`；工作树 `git diff --check` 无输出。

## 原生截图与实际对比

| 检查项与位置 | 参照 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 双空态 | F | [01-empty](screenshots/01-empty.png) | 入口两个弱色零，两区标题无 tag，空态各自显示 | 通过 |
| 无未看 | B | [02-running-no-unseen](screenshots/02-running-no-unseen.png) | 进行中 `1`；勾与 `0` 弱色、无底 | 通过 |
| 入口反白 | A | [03-running-and-unseen](screenshots/03-running-and-unseen.png) | 进行中 `1`；未看段 `2` 反白 | 通过 |
| 同一 Bot 两区 | D | [04-two-sections](screenshots/04-two-sections.png) | 左对齐、两区标题、同一头像、完成数及徽标齐全 | 通过 |
| 点击到结果 | D/点击 | [05-chat-seen](screenshots/05-chat-seen.png) | 标题小菜，两条实交付可见，入口 `1/0` | 通过 |
| 完成但全已看 | D/灰 tag | [06-done-no-unseen](screenshots/06-done-no-unseen.png) | 标题变为灰色 `2 件`，行徽标消失，总完成不减 | 通过 |
| 指针在行外 | D | [07-row-outside](screenshots/07-row-outside.png) | 无行背景 | 通过 |
| 指针移入 | D | [08-row-hover](screenshots/08-row-hover.png) | 整行 `bg-chip` | 通过 |
| 指针静止、后台进度及计数刷新 | D | [09-row-hover-refresh](screenshots/09-row-hover-refresh.png) | 未看 `1→2`，同一行仍为 `bg-chip` | 通过 |
| 同行内移到名字 | D | [10-row-hover-move-within](screenshots/10-row-hover-move-within.png) | 同一背景不闪 | 通过 |
| 指针越界 | D | [11-row-hover-left](screenshots/11-row-hover-left.png) | 离开才恢复透明 | 通过 |
| 指针重新移入 | D | [12-row-hover-reentered](screenshots/12-row-hover-reentered.png) | 恢复悬停背景 | 通过 |
| 按住未松手 | D | [13-row-pressed](screenshots/13-row-pressed.png) | 更深的 `bg-nav-active`；松手后完成跳转 | 通过 |
| 入口提示 | C | [14-entry-tooltip](screenshots/14-entry-tooltip.png) | 双计数与 `Ctrl+Shift+O` 同时可见；另实按快捷键与 Esc 验证开合 | 通过 |
| 本机不可用 | G | [15-unavailable](screenshots/15-unavailable.png) | 入口两处破折号；弹层只剩一个不可读空态 | 通过 |
| 原生切 Bot 回归 | sidebar-switch | [sidebar-switch-01-switched](screenshots/sidebar-switch-01-switched.png) | 新建 Bot 后可切回小菜，概览仍显示两个零 | 通过 |
| 原生文本回归 | chat-send | [chat-send-01-typed](screenshots/chat-send-01-typed.png) / [chat-send-02-replied](screenshots/chat-send-02-replied.png) | 输入、发送、收回简短回复，概览仍显示两个零 | 通过 |

已打开全部原图。两个原生验证过程使用相同尺寸、NSH 平台和测试字体；Fixture 只证明指针与渲染稳定性，不是后端完成证据。悬停期间以同一行内空白像素 `(144,221)` 复核：移入后、刷新后、同行内移和重新移入都是 `bg-chip`；只有离开、实际按下才切到相应颜色。`--trace` 中完成行节点 `776` 只创建一次，刷新不 Delete，直到松手触发弹层关闭才 Delete。见 [像素/节点摘要](artifacts/hover-comparison.json)、[截图输入脚本](artifacts/trace.js) 和 [私有 X11 调度脚本](artifacts/run-trace.sh)（复验时将 `base` 替换为当前输出目录）。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物 | 结论 |
| --- | --- | --- | --- | --- |
| 原生真实派工 | 1 执行中、2 完成未看 | 在另一个 Bot 对话中和弹层内观察到 `1/2`；进当前 Bot 看到结果变 `1/0`，完成总数仍为 2 | [原生场景结构化输出](artifacts/bot-work-overview-native.json) | 通过 |
| `verify api snapshot` 查看前后 | 两条 `ended/done`，结果的 `workId` 对应；看结果不改 Agent 数据 | 种子快照无事项；派工后 `work:tool:63`、`work:tool:79` 均为 `ended/done`，两条结果的 `workId` 分别对应。旁观 `2` → 看到结果 `0` 前后，只有 `hosts[].lastSeenAt` 随快照时间变化；其余整份快照（含 `works`、`assignments`、`messages`）完全相同 | [种子](artifacts/api-seeded.json) / [之前](artifacts/api-before-view.json) / [之后](artifacts/api-after-view.json) / [比较](artifacts/api-comparison.json) / [UI 步骤](logs/api-audit.log) | 通过 |

补充说明：原生场景的数据库是专用临时库，不能与 `verify api snapshot` 直接比较。快照对照使用同一 run 的 `verify ui serve` 浏览器 UI 和 CLI 的共同 sidecar；不是原生截图的替代。

## 失败、未验证项与复验

- 原生场景步骤不支持悬停或分离的鼠标按下/松开；未修改 verify CLI 核心，由上述原生 Fixture 补证。可另提议 `{"hover":"id:…"}` 和分离的 `pressDown` / `release` 步骤。
- 目录的 50 项上限只限制远端“未看”的可统计范围，不影响完成总数。远端历史路径保留 `workId`；不带 ID 的旧结果不猜测关联、不清未看。只做了目录/消息投影单测与 Desktop 合成快照验证，未在真实两台电脑上执行此次新功能场景。
- macOS 左侧系统按钮需要避让，窄侧栏把顶栏控件放到系统按钮下方。仅验 Linux GTK/X11；未验 macOS、Windows、Wayland、物理手机与真实在线模型。NSH 原生宿主报告后台不可见；verify 所用旧版 Web 宿主不提供 lifecycle，回退到视口和模态校验。

## 最终结论

主场景、两项原生回归、5 个桌面用例、2 个 Agent 目录用例、悬停/按压回归及 API 快照比较通过。同源码全量 `verify check` 16/16。真实双机与其它桌面平台未实测。

## 负责人复验（Claude Opus 5.5）

- 分工：设计稿与任务书由 Claude Opus 5.5 完成（[design.html](../184604-heartbeat-design/design.html)）。实现、测试与原生验证由 Pi · GPT-6.2 Sol（thinking high）在主工作树完成。验收由 Claude Opus 5.5 负责。
- 看图核对：03/02 入口在左侧并常显双计数，有未看时反白；04 两区布局，同一 Bot 同时出现在两区，完成行带未看徽标；05/06 点行进入对话，结果可见后未看归零；09/13 整行悬停与按压；14 提示含双计数与快捷键；15 不可用时显示破折号和单一空态。以上与设计稿第 1～3 节一致。
- 代码核对：`state/work-seen.ts` 按 Bot 在首次可得时建立已看基线，存储只保留仍在完成列表里的事项；`features/chat/visible-results.ts` 只测量未看的结果气泡，按帧合并处理，并排除模态和后台状态。已看只写本机 Storage，后端快照不变。
- 当前工作树 `pnpm --silent verify check`：16/16 passed（runId `bb648e4e5d85085b`，sourceVersion `0518d4ce…`）。
- 按压态 `bg-nav-active` 与悬停态 `bg-chip` 的色差很小，截图里接近，属于 token 本身的取值，未作调整。
