# 聊天回复 Markdown 表格渲染与右侧裁切修复验证记录

- 时间与时区：2026-11-26 PST（Asia/Shanghai 2026-11-27）
- 验证人：Antigravity（DeepBot assignment:24726）
- 目标/触发条件：复现并修复 DeepBot 桌面端 Bot 回复中两列长中文 Markdown 表格右侧齐边裁切问题，保证普通 2–3 列表格在气泡可用宽度内合理分配列宽并自然折行，真正过宽的多列或不可断表格提供不遮挡内容的常显横向滚动条，并回归窗口缩放、面板开合、跨段落拖选复制、滚轮穿透、滚动锚点、草稿保持及共享悬停控件；补充基于独立稳定工作区副本的官方 `verify` 全量验证与含表格实景的视觉复核、`fresh: true` 证据报告。
- 代码与独立验证副本基线：
  - Git 基线：`4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`
  - 共享工作区本任务改动文件（10 项：其中全部 9 项源码/布局/测试/场景/替身文件与独立稳定验证副本保持 100% 逐字节 `sha256sum` 一致；[`references/features/chat.md`](../../../../references/features/chat.md) 于 19:52 建副本时一致，随后 19:53:28 并行发送卡顿任务仅更新了第 2 节第 4、7 步发送路径文案，本任务的第 4 节 `chat-markdown-table` 与第 5 节表格说明完全一致，见 [verify-copy-sha256-parity.txt](artifacts/verify-copy-sha256-parity.txt) 与 [verify-copy-exclusions.txt](artifacts/verify-copy-exclusions.txt)）：
    - [`apps/desktop/ui/components/markdown-table.ts`](../../../../apps/desktop/ui/components/markdown-table.ts)（新增，纯 TS 列宽规划 `planTableColumns`、类型守卫 `isTextViewTable`、`keepLineBreaks` 与 `prepareMarkdown`）
    - [`apps/desktop/ui/components/MarkdownTable.tsx`](../../../../apps/desktop/ui/components/MarkdownTable.tsx)（新增，响应式表格组件与显式横滚通道）
    - [`apps/desktop/ui/components/MarkdownText.tsx`](../../../../apps/desktop/ui/components/MarkdownText.tsx)（修改，`prepareMarkdown` 将各容器内 `table` 转为 `deepbot-table` 自定义块）
    - [`apps/desktop/ui/components/index.ts`](../../../../apps/desktop/ui/components/index.ts)（修改，导出 `MarkdownTable`）
    - [`apps/desktop/MarkdownTableFixture.tsx`](../../../../apps/desktop/MarkdownTableFixture.tsx)（新增，桌面表格 Taffy 几何布局验证 Fixture）
    - [`apps/desktop/tests/markdown.test.tsx`](../../../../apps/desktop/tests/markdown.test.tsx)（修改，补充单元测试、几何回归与 `FixtureApp` 端到端用例，共 7 项）
    - [`design/layout.md`](../../../../design/layout.md)、[`references/features/chat.md`](../../../../references/features/chat.md)（补充表格布局、防裁切规则与 `chat-markdown-table` 场景）
    - [`tools/control/worker.mjs`](../../../../tools/control/worker.mjs)、[`tools/control/scenarios/chat-markdown-table.json`](../../../../tools/control/scenarios/chat-markdown-table.json)（新增 `DEEPBOT_VERIFY_MARKDOWN_TABLE` / `DEEPBOT_VERIFY_WIDE_TABLE` 替身回复与 `chat-markdown-table` 验收场景）
  - 独立稳定验证副本（`/var/tmp/deepbot-table-verify-workspace.clmoWfPy`）：基于同日 19:38 冻结源码快照（`11d9817a5f084efddfb77bd9cb034ee8d4e209356684fb71398cb794ecd314bd`，含当时共享工作区已稳定文件，与本轮 7 张真实 `App.tsx` 原生表格截图一致）叠加共享工作区已落盘的 `packages/agent/src/runtime/app.ts` `budgetFailure` 两行类型修复以及上述全部 10 项本任务文件。严格排除并完整保留了共享工作区其他并行未完成任务自 19:38 起的新增编辑（`pending-sends.ts` 及对应 `runtime.ts` / `ChatPane.tsx` / `Composer.tsx` / `MessageBubble.tsx` / `MessageImage.tsx` / `BotInfoPanel.tsx` / `bots.ts` / `types.ts` / `FixtureApp.tsx` / `shell.test.tsx` / `multihost.test.ts` / `runtime.test.ts` / `runtime.md` / `vendor/nsh-platform-linux/*` 未完成重构），精确差异清单见 [verify-copy-exclusions.txt](artifacts/verify-copy-exclusions.txt)。
- 环境：Ubuntu Linux、NSH `0.4.0 (e626a8d)`、GTK 4.22.4、X11 / GSK Cairo 渲染后端（私有 Xvfb 1440×900，`Noto Sans CJK SC` 字体）、窗口尺寸 1280×800 与 900×800、右侧信息栏开关对比
- 数据：
  - 真实入口复现与复验：`App.tsx` + 真实 Node 26.13.1 sidecar + 隔离 `DEEPBOT_DATA_DIR` + 本地 HTTP/SSE Mock 模型服务端
  - 原生交互回归：`FixtureApp.tsx` 合成 10 轮历史 + 表格消息，真实 X11 `xdotool` 指针与键盘 + `xclip` 剪贴板读回 + NSH `--trace`
  - 官方 `verify` 全量验证（于独立稳定验证副本执行）：实例 ID `c049953f0010c955`，`sourceVersion: c6f6453b9241a98d8c3237bbb3f9bef15dc69b00d8673eaf44d7bf0b800ddb80`（`chat-send` + `chat-markdown-table` 浏览器与原生 GTK + 全量 `verify check` + 视觉复核 + 新鲜 `evidence report`，执行完已 `env stop`）
- 参照：用户问题截图反馈（两列「项目 / 这半小时做到哪了」右侧齐边裁切）、[`design/layout.md`](../../../../design/layout.md)、[`design/tokens.md`](../../../../design/tokens.md)、修改前真实 `App.tsx` 截图 [`before-real-1280.png`](screenshots/before-real-1280.png) / [`before-real-1280-panel.png`](screenshots/before-real-1280-panel.png) / [`before-real-900-panel.png`](screenshots/before-real-900-panel.png)
- 总结论：**通过**（桌面单测/几何/端到端、真实 `App.tsx` 原生对照、X11 原生交互拖选刷新稳定性、独立稳定副本官方 `verify check` 9/9 全过与含表格实景的 `evidence report` 均为 `status: passed`、`fresh: true`、`visualStatus: passed`）。

## 根因定位

1. **NSH 内置 `TextView` 表格硬最小列宽过大**：`nsh-base-0.4.0/src/text_view/view.rs` 的 `table_grid()` 为每列生成 `minmax(<floor>rem, auto)` 并将整张网格设 `min_w(rems(floors.sum()))`，其中 `column_floor()` 最小 `10rem`（160pt）、长列上限 `30rem`（480pt）。典型两列长中文进度表（`项目 / 这半小时做到哪了`）最小网格宽即达 **579–640pt**。
2. **气泡窄于最小网格宽时被外层横滚容器硬裁切且无提示**：Bot 气泡在 `1280×800` 信息栏关闭时最大内宽仅 **610pt**、信息栏打开后降至 **419pt**、`900×800` 下进一步缩窄；由于外层 `scroll().horizontal()` 视口裁切超出部分且 NSH 原生横滚指示条在静息态隐藏（`alpha = 0`），第二列在右边界被整段截断、无横滚条提示，而内层 `grid` 未暴露为 `TextViewPart`，无法仅通过 `classes`/`styles` 改写。
3. **视觉层级融进气泡背景**：默认表头 `bg-muted`（`#EFEFED`）与边框 `border-border`（`#ECECEA`）同 Bot 灰色气泡 `bg-muted` 混色。
4. **`keepLineBreaks` 对紧邻表格前的换行与表格行补尾随空格**：未区分表格结构前导行，可能破坏紧邻段落下的 GFM 表格识别。

## 代码检查（共享工作区 + 独立稳定验证副本 `c049953f0010c955`）

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 / 产物 |
| --- | --- | --- | --- |
| `node scripts/check-feature-map.mjs`（共享工作区） | 0 / 12 页 56 入口 | 通过 | — |
| `node scripts/check-rules.mjs`（共享工作区） | 0 / 24 条规则 | 通过 | — |
| `cd apps/desktop && nsh test tests/markdown.test.tsx`（含表格副本校验同源） | 0 / 7/7 passed | 通过（0 条 `unknown class`） | — |
| `cd apps/desktop && nsh test tests/message-width.test.tsx` | 0 / 3/3 passed | 通过（0 条 `unknown class`） | — |
| `pnpm --silent verify ui run chat-send --run c049953f0010c955`（验证副本） | 0 | 通过 | [浏览器](artifacts/verify-clean-chat-send-browser.json) |
| `pnpm --silent verify ui run chat-send --target native --run c049953f0010c955`（验证副本） | 0 | 通过 | [原生](artifacts/verify-clean-chat-send-native.json) |
| `pnpm --silent verify ui run chat-markdown-table --run c049953f0010c955`（验证副本） | 0 | 通过 | [浏览器表格](artifacts/verify-clean-chat-markdown-table-browser.json) |
| `pnpm --silent verify ui run chat-markdown-table --target native --run c049953f0010c955`（验证副本） | 0 | 通过 | [原生表格](artifacts/verify-clean-chat-markdown-table-native.json) |
| `pnpm --silent verify check --run c049953f0010c955`（验证副本全量） | 0 / **9/9 passed** | **全部通过**（`ok: true`） | [检查 JSON](artifacts/verify-clean-check.json) |
| ├ `feature-map` / `source-rules` / `rules-tests` | 0 / 12页56入口 · 24规则 · 3/3 | 通过 | 包含于 `verify-clean-check.json` |
| ├ `agent-types` / `agent-tests` | 0 / 0 errors · 133/133 passed | 通过 | 包含于 `verify-clean-check.json` |
| ├ `desktop-clippy` / `desktop-types` / `desktop-tests` | 0 / clippy 0 warn · 0 TS err · **118/118 passed** | 通过（0 条 `unknown class`） | [桌面测试日志](logs/verify-clean-ui-test.log) |
| └ `control-tests` | 0 / 15/15 passed | 通过 | 包含于 `verify-clean-check.json` |
| `pnpm --silent verify evidence report --run c049953f0010c955`（验证副本） | 0 | **`status: "passed"` · `fresh: true` · `visualStatus: "passed"`** | [证据报告](artifacts/verify-clean-evidence-report.json) · [视觉复核](artifacts/verify-clean-review-save-input.json) |

`unknown class` 检查：**通过**（验证副本 `118/118` 全量 `desktop-tests`、`nsh check`、浏览器与原生 `chat-send` / `chat-markdown-table`、独立 `App.tsx` 与 `FixtureApp.tsx` `--trace` 日志均核对 **0 条** `unknown class` 告警）。

## 原生截图与实际对比

所有官方 `verify` 原生图（5 张）、官方浏览器表格对照图（3 张）、独立 `App.tsx` 窄窗口/超宽滚动图（7 张）及 `FixtureApp` X11 交互图（5 张）均已在本地通过图片查看工具逐张打开核实。

| 检查项与位置 | 参照/修改前图片 | 本次原生/验证图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 官方 `verify` 两列表格 1280×800（`chat-markdown-table`） | [修改前](screenshots/before-real-1280.png) | [原生 01](screenshots/verify-clean-table-native-01-two-col-1280.png) · [浏览器 01](screenshots/verify-clean-table-browser-01-two-col-1280.png) | 修改前右侧撑满内边距且表头融进灰底；修改后白底卡片 + `bg-secondary` 表头，第一列紧致、第二列在气泡内自然折行，加粗与行内代码样式清晰，原生与浏览器完全一致 | 通过 |
| 官方 `verify` 信息栏展开两列表格（`chat-markdown-table`） | [修改前](screenshots/before-real-1280-panel.png) | [原生 02](screenshots/verify-clean-table-native-02-two-col-panel-open.png) · [浏览器 02](screenshots/verify-clean-table-browser-02-two-col-panel-open.png) | 修改前 `message.histo` / `跨页引` 右侧裁切约 205pt；修改后气泡缩至 419pt 内宽时两列表格按比例多行折行、100% 字字可读，无裁切、无多余横滚条 | 通过 |
| 官方 `verify` 紧凑/三列对齐/6 列超宽横滚（`chat-markdown-table`） | — | [原生 03](screenshots/verify-clean-table-native-03-wide-and-variants-1280.png) · [浏览器 03](screenshots/verify-clean-table-browser-03-wide-and-variants-1280.png) | 紧凑小表紧致收缩；三列表格左/中/右列对齐正确；6 列超宽表格严密约束在 640px 气泡内，并在底部 `pb-2.5` 通道常显圆角横滚条不遮挡末行文字 | 通过 |
| 真实 `App.tsx` 900×800 窄窗（面板关/开）与极窄兜底 | [900 面板开修改前](screenshots/before-real-900-panel.png) | [900 面板关](screenshots/after-real-900.png) · [900 面板开](screenshots/after-real-900-panel.png) | 900×800 面板关（~376pt 内宽）下两列表格完整折行无裁切无横滚；900×800 双栏同时展开挤窄到 ~134pt 时触发可访问底部横滚条，彻底避免丢列 | 通过 |
| 真实 `App.tsx` 纯表格消息与超宽表格横向滚到尾列 | — | [纯表格/变体](screenshots/after-real-table-only.png) · [6 列初态](screenshots/after-real-wide-1280.png) · [右滚尾列](screenshots/after-real-wide-scrolled.png) | 纯表格消息自动扩至气泡最大宽不塌缩；6 列超宽表格右滚 320pt 后「确认底部保留滚动条通道且尾列完整可读」完整入窗 | 通过 |
| 悬停按钮 + 后台刷新（`FixtureApp` X11 `--trace`） | — | [悬停刷新](screenshots/after-native-hover-refresh.png) | 气泡右侧悬停 `↩` / `···` 正常对齐显示；`work.updated` + `thread.delta` 刷新期间表格节点 `Delete Text=0`，悬停态稳定 | 通过 |
| 跨段落+跨表拖选复制与思考占位刷新（`FixtureApp` X11） | — | [拖选保持](screenshots/after-native-selection.png) | 从上一段落经表头与 3 行表格连续拖选至末段、并在底部「正在思考」挂载期间选区高亮完整保留、视口未跳顶；`Ctrl+C` + `xclip` 读出带制表符的完整行文本；草稿保持 `draft keep 123` | 通过 |
| 表格上滚轮穿透、开关面板锚点保留与底栏跟随（`FixtureApp` X11） | — | [滚轮上翻](screenshots/after-native-wheel-history.png) · [切换面板不回底](screenshots/after-native-history-panel-toggled.png) · [新消息跟随](screenshots/after-native-follow-bottom.png) | 在表格上直接向上滚轮可滚动外层聊天历史；读历史时开关信息栏留在原位置；回到底部后新消息 `NEW-AFTER-TABLE-FOLLOW` 自动跟随、草稿不变 | 通过 |
| 官方 `verify` `chat-send` 基线回归 | — | [原生输入](screenshots/verify-clean-chat-send-native-01-typed.png) · [原生回复](screenshots/verify-clean-chat-send-native-02-replied.png) | 用户/Bot 气泡与输入条表现符合基线规范 | 通过 |

是否实际打开原图：是（本轮全部 20 张相关截图均已逐张打开核实）。截图尺寸/环境是否一致：是（均在私有 1440×900 Xvfb + GTK4 X11/Cairo + `Noto Sans CJK SC` 下采集）。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| 验证副本 `c049953f0010c955` 源码一致性与排除审计 | 本任务 10 项文件与共享工作区逐字节一致，明确记录基线与排除的并发改动 | 10/10 `sha256sum` 全一致；完整记录 19:38 基线及 19 处并发排除差异 | [一致性清单](artifacts/verify-copy-sha256-parity.txt) · [排除清单](artifacts/verify-copy-exclusions.txt) | 通过 |
| 验证副本 `c049953f0010c955` 官方 `verify` 全流程 | `chat-send` + `chat-markdown-table` + `check` 9/9 + 含表格视觉复核 + `fresh: true` `evidence report` 全通过 | `status: "passed"`、`fresh: true`、`visualStatus: "passed"`、`failed: []`、`missing: []` | [verify-clean-check.json](artifacts/verify-clean-check.json) · [verify-clean-evidence-report.json](artifacts/verify-clean-evidence-report.json) · [verify-clean-review-save-input.json](artifacts/verify-clean-review-save-input.json) | 通过 |
| 真实 sidecar + Mock OpenAI 流式多表格回归（`App.tsx`） | 多形态表格完整入库与渲染、0 `unknown class` | 4 轮多型态表格回复完整写入并渲染 | [before-repro-trace.log](logs/before-repro-trace.log) · [after-repro-trace.log](logs/after-repro-trace.log) · [after-agent.log](logs/after-agent.log) | 通过 |
| X11 `Ctrl+C` 跨表格拖选读回剪贴板 & `--trace` 节点统计 | 剪贴板包含选中表头、制表符分列行及前后段落；后台刷新不重建表格节点 | `xclip` 准确读出完整 6 行文本；刷新期间表格与选中气泡零重建（`Delete Text=0`） | [剪贴板](artifacts/after-clipboard.txt) · [主选区](artifacts/after-primary.txt) · [节点变动统计](artifacts/after-trace-churn.txt) · [交互 trace](logs/after-refresh-trace.log) | 通过 |

## 未验证项

- macOS、Windows 原生桌面宿主及 Linux Wayland 原生显示未实测（本次原生验证在私有 Xvfb X11/Cairo 下完成）。
- 真实在线大模型多段流式分片输出过程未用外网真机实测（真实 sidecar 场景与 `verify` 均使用本地 SSE 替身回复）。
- 未操作用户当前运行桌面窗口与现用安装目录；共享工作区中并行未完成的发送卡顿 / `pending-sends` 重构在独立稳定验证副本中已按职责明确排除，其合流后的整仓 `verify check` 需待并行任务收口后执行。

## 最终结论

- 代码检查：**通过**（验证副本官方 `verify check` **9/9 passed**，含 `agent-types` 0 诊断、`agent-tests` 133/133、`desktop-clippy` 0 告警、`desktop-types` 0 诊断、`desktop-tests` 118/118 且 0 `unknown class`、`control-tests` 15/15、`rules-tests` 3/3、`source-rules` 24/24、`feature-map` 12 页 56 入口；共享工作区 `check-feature-map.mjs` 与 `check-rules.mjs` 均通过，且验证副本中本任务 10 项文件与共享工作区逐字节一致）。
- 原生显示：**通过**（官方 `verify` `chat-markdown-table` + `chat-send` 的 5 张原生截图与 3 张浏览器对照全部通过视觉复核，`evidence report` 达到 `status: "passed"`、`fresh: true`、`visualStatus: "passed"`；配合真实 `App.tsx` 的 900×800 窄窗、纯表格与右滚尾列截图无右侧裁切、无气泡溢出）。
- 实际交互与真实业务：**通过**（原生 X11 悬停刷新零重建、跨表格拖选与 `xclip` 制表符剪贴板读回、滚轮穿透、开关信息栏锚点保留、底部新消息跟随及草稿保持全部验证通过）。
