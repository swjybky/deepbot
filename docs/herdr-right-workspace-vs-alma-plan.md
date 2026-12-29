# DeepBot Herdr 右侧工作区全面对标 Alma 升级方案

> 文档性质：只读排查与分阶段架构实施计划（不涉及任何业务代码改动）
> 核实基准：DeepBot 主工作树 `main`（`fd9eebc`，2026-12-28）与本机 Alma 源码仓库 `/home/swj/project/alama`
> 视觉原则：功能和底层技术性能全面对标 Alma，视觉样式延续 DeepBot 自身极简浅色体系（[theme.json](file:///home/swj/project/deepbot/apps/desktop/theme.json)、[nsh.json](file:///home/swj/project/deepbot/apps/desktop/nsh.json)）

---

## 1. 目标、核心架构发现与设计原则

### 1.1 目标

将 DeepBot 中 Herdr 页面右侧工作区（容器层 + 文件、终端、变更、浏览器及其他高频右侧面板）从当前的“基础雏形”系统升级为功能完整度与底层性能全面对标 Alma 的生产级工作区，并拆分为可独立验证、可串/并行派单、与正在进行的「Herdr 对标 Alma 优化 Phase 2」零冲突的分阶段实施清单。

### 1.2 四个决定成败的底层实测发现

本次源码排查发现，DeepBot 仓库里已经埋着四块极高价值的现成底座，直接决定了升级路线应当**借力原生 Rust 组件与已有引擎，而非盲目堆砌 WebView 或手工 JSX 列表**：

1. **NSH 0.4.0 原生内置虚拟化代码编辑器、Diff 视图、文件树与可调分栏（实测）**
   - 核实 [Cargo.lock](file:///home/swj/project/deepbot/apps/desktop/Cargo.lock) 与 [base.d.ts](file:///home/swj/project/deepbot/apps/desktop/.nsh/types/nsh/base.d.ts)，DeepBot 桌面端已编译集成 `nsh-base 0.4.0` 及其依赖 `ropey`、`syntect`、`two-face`、`imara-diff`。
   - `nsh/base` 已导出四个 Rust 原生虚拟化组件（[nsh-base.d.ts](file:///home/swj/project/deepbot/apps/desktop/types/nsh-base.d.ts) 通过 `export *` 直接可用）：
     - **`Editor`**（`nsh-base/src/editor/`）：基于 `ropey::Rope` 与视口行虚拟化，使用 `syntect` + `two-face` 在独立阻塞线程按 `SLICE = 25ms` 时间片异步增量高亮，支持 `LOOKAHEAD = 1000` 行预解析、`GUESS_DISTANCE = 500` 行远距离跳转猜测高亮、内置 55+ 主流语言、行号、折行、代码折叠、内置查找（大小写/全词/正则/计数）、`onSelectionChange`、`selectedText()`、`rangeBounds(range)`（直接返回选区在 root view 的屏幕坐标以精准锚定浮层菜单）、`onLineNumberPress` 与 `onContextMenu`。
     - **`DiffView`**（`nsh-base/src/diff/`）：基于 `imara-diff` 的视口虚拟化 Diff 引擎，原生支持 Unified / Split 双模式切换、行内词级差异高亮、语法高亮、折叠未变更上下文及按需展开（`expand(gap, dir, 20)`）、多文件 `patch`、Hunk 导航与操作（`renderHunkActions` / `revertHunk`）、行号选择 `onLineSelectionChange` 与 `renderAddAnnotation`。
     - **`Tree`**（`nsh-base/src/tree.rs`）：视口虚拟化树组件（折叠子树永不构造节点），原生支持 WAI-ARIA 完整键盘导航（上下左右、Home/End、Enter/Space、字母 typeahead）与 `revealItem(id)` 自动展开祖先并滚动定位。
     - **`ResizablePanelGroup` / `ResizablePanel`**：核心层逐帧拖拽分栏，零 JS 往返。
   - **结论**：Files 和 Changes 面板**绝对不需要**在 WebView 里搬运 Monaco/CodeMirror，也不应继续用 `<Scroll><Each>` 拼几千个 `<Text>` 节点；直接采用 `Tree` + `ResizablePanelGroup` + `Editor` + `DiffView`，性能直接跨代超越纯 JSX 方案，内存零膨胀，视觉 100% 契合 DeepBot 原生风格。

2. **DeepBot 当前终端卡顿/掉帧/无真 Scrollback 的根因是错用了手机轮询协议（实测）**
   - DeepBot 当前主终端（[HerdrTerminalView.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/herdr/HerdrTerminalView.tsx)）与侧边终端（[HerdrDockTerminal.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/herdr/dock/HerdrDockTerminal.tsx)）共用 [xterm-client.ts](file:///home/swj/project/deepbot/packages/herdr-bridge/src/xterm-client.ts)，连接的是 `/ws/herdr/screen`。
   - 核实 [screen.ts](file:///home/swj/project/deepbot/packages/herdr-bridge/src/alma/electron/herdr/screen.ts) L1-6：`/ws/herdr/screen` 原本是 Alma **为手机远程看屏设计的 280ms 轮询快照流**（`SCREEN_POLL_MS = 280`，每次调 `pane.read(source:"visible")` 抓全屏文本，客户端每次收到帧都用 `\x1b[H` 覆写整屏），且每次敲键盘都经 HTTP `POST /api/herdr/rpc` 在 [core-client.ts](file:///home/swj/project/deepbot/packages/herdr-bridge/src/alma/electron/herdr/core-client.ts) L347-409 的 `type()` 里**新建一条 Unix Socket 连接 → `hello` → `terminal.attach` → 写字节 → `FRAME_CLOSE` → 销毁连接**。
   - 事实上，`herdr-core` 本身已原生支持**二进制帧全双工 PTY 字节流 + Credit 背压流控 + `history` Scrollback 回放 + `FRAME_RESIZE`**（`core-client.ts` L124-153、L421-529 甚至已经实现了 `encodeFrame` / `decodeFrames` 与 `terminal.attach`，只是 `hold()` 把收到的 `FRAME_DATA` 直接丢弃了）。
   - **结论**：无需引入会破坏跨平台单文件打包的 `node-pty`（C++ addon），只需在 `packages/herdr-bridge` 新增全双工 `/ws/herdr/pty` 直连 `herdr-core` 的 `terminal.attach` 长连接通道，即可同时将侧边终端与主界面终端升级为亚毫秒级真实 PTY 字节流（旧版非 `herdr-core` 会话自动回退现有 `/ws/herdr/screen`）。

3. **仓库内已有完整 `gitService.ts` 与远程机器文件能力，但仅暴露了冰山一角（实测）**
   - [gitService.ts](file:///home/swj/project/deepbot/packages/herdr-bridge/src/alma/electron/gitService.ts)（1463 行）已同步进仓库，内置 `getStatus`、`getDiff`、`getDiffStats`、`stage*`、`unstage*`、`discard*`、`commit`、`getLog`、`getCommitDetail`、`getBranches`、`checkout`、`createBranch`、`deleteBranch`、`push`/`pull`/`fetch`、`getStashes`/`stash*`、`getWorktrees`/`*Worktree`、`rebase`/`getConflictedFiles`/`resolveConflict`/`continueRebase`/`abortRebase`、`initRepo` 等全部能力。
   - 但 [workspace-routes.ts](file:///home/swj/project/deepbot/packages/herdr-bridge/src/workspace-routes.ts) 只暴露了 8 个接口，前端 [HerdrDockChanges.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/herdr/dock/HerdrDockChanges.tsx) 连已暴露的 `discard` 都没接上。
   - [index.ts](file:///home/swj/project/deepbot/packages/herdr-bridge/src/alma/electron/herdr/index.ts) L6681-6707 与 [machine-files.ts](file:///home/swj/project/deepbot/packages/herdr-bridge/src/alma/electron/herdr/machine-files.ts) 也已经就绪 `/api/herdr/machine/list` 与 `/api/herdr/machine/read`，可直接支撑远端 Herdr 机器文件浏览。

4. **NSH `<WebView>` 原生具备双向消息桥，可支撑浏览器拾取与终端交互（实测）**
   - 核实 [types.d.ts](file:///home/swj/project/deepbot/apps/desktop/.nsh/types/nsh/types.d.ts) L1127-1153、L1378-1393：`WebView` 原生提供 `injectedJavaScript`、`injectedJavaScriptBeforeContentLoaded`、`onMessage`（页面调 `window.nsh.postMessage(data)`）、`ref.injectJavaScript()`、`ref.postMessage()`、`onDownload`，足以支撑终端点击链接/选区回传聊天与浏览器划词/DOM 元素拾取。

### 1.3 指导本次设计的 CCS 原则

- **Foundational Thinking（地基思维）**：先在 Stage 0 统一 Dock 保活模型、`DockIntent` 跨区跳转契约和「引用 / 参考」数据结构，再推进各面板，避免四个面板各自为政反复返工。
- **Redesign from First Principles（从第一性原理重设计）**：抛弃把手机 280ms 抓屏当桌面终端、把 `<Each>` 节点表当代码编辑器的过渡设计，直接基于 `herdr-core` 原生 PTY 帧流与 NSH 原生 Rust 控件重设计。
- **Laziness Protocol（偷懒协议）**：零新增 Rust crate、零新增 C++ native addon，优先释放已编入二进制的 `nsh-base` 控件和已同步的 `gitService.ts` / `machine-files.ts` / `core-client.ts`。
- **Experience First（体验优先）**：保留选区浮层定位、切换 Tab 不杀终端/不重载网页、点击聊天文件链接直达右侧并跳行等真实高频体验；不为了填表盲目照搬 Alma 专属生态面板（如 Boards / Legion / Mentions / Plugin Panels）。
- **Separate Before Serializing Shared State（先拆分再串行化共享状态）**：明确划清与正在并行执行的「Herdr Phase 2」的文件边界，独占目录独立推进，共享文件在 Phase 2 合入后串行接入。
- **Sequence Work into Verifiable Units（拆成可验证单元）**：按 `容器地基(W0) → 文件(W1-W2) → 终端(W3) → 变更(W4) → 浏览器(W5) → 交付物/子智能体(W6)` 拆成 7 个可独立验证、独立提交的阶段。

---

## 2. DeepBot vs Alma 全量差距与性能瓶颈排查

### 2.1 右侧 Dock 容器层

| 维度 | DeepBot 现状（实测） | Alma 标杆（实测） | 差距与根因 |
| --- | --- | --- | --- |
| **Tab 切换保活** | [HerdrDockPanel.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/herdr/dock/HerdrDockPanel.tsx) L168-176 使用条件分支 `if (tab.kind === ...)` 切换组件：**切走 Terminal 或 Browser 立即卸载 `<WebView>`**，切回重建连接/重载网页 | [artifacts_dock.go](file:///home/swj/project/alama/desktop-native/internal/app/artifacts_dock.go) L360-383 对 Terminal 与 Browser 使用 `.Hidden(...)` 保持挂载；收起 Dock 也不销毁 PTY/WebView 状态 | **致命体验缺口**：切去查个文件，终端进程或网页页面全部重载丢失状态 |
| **Tab 类型与结构** | 仅 4 种动态实例标签（Changes / Browser / Files / Terminal），无固定面板栏，无未读/改动角标 | 固定核心 Tab 栏（Files / Changes / Commit / Terminal / Browser / Outputs / Subagents 等），窄宽自适应纯图标 + `…` 溢出折叠，带未提交/AI 改动角标与 Dev Server 运行绿点 | 缺角标提醒、缺窄宽自适应、缺 Focus/最大化全宽模式 |
| **宽度控制与记忆** | [ResizableColumns.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/components/ResizableColumns.tsx) 仅内存态 `trailingWidth = 460`，重启重置；无双击复位 | 默认 420 / 最小 300，拖拽持久化至 `artifactPanelWidth`，双击复位，拖过 80% 吸附最大化，关闭 Dock 恢复窗口宽（`c1_art_session.go`） | 宽度不持久化，缺乏最大化阅读模式 |
| **会话/工作区随动** | [herdr-dock.ts](file:///home/swj/project/deepbot/apps/desktop/ui/state/herdr-dock.ts) 全局单例 `herdrDockTabs`，切换不同工作区会话时所有标签混用同一套状态；关闭最后一个文件或网页不自动收起 | 按 `owner = hd:<host>:<pane>` / `wsID` 隔离工作态（`alma:artifact-dock-sessions` 记住上次 Tab/文件/网页），支持按会话 Pin，关闭空预览/最后一个浏览器 Tab 时自动收起（`dock_autoclose.go`） | 跨工作区切换时状态串台，关闭最后一个 Tab 留空 Launcher |
| **聊天 → 右侧联动** | [HerdrChatView.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/herdr/HerdrChatView.tsx) 中文件链接与 URL 仅走 `openExternal` 或静态展示，**完全未打通右侧 Dock** | 点击聊天中文件路径自动开 Files 折叠树并跳行，`.html` 自动开 Browser，URL 按设置进 Browser，支持越界相对路径归一化（`c1_art_dockpath.go`） | 聊天与右侧工作区割裂，用户需手动切去右侧找文件 |
| **快捷键** | [AppShell.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/AppShell.tsx) L52-55：`mod+shift+d/b/f` + `ctrl+\`` | `⌘⌥B` 开关 Dock、`⌘⌥F` 最大化、`⌘P` 聚焦文件搜索、`⌘⇧G` 开分支选择、`⌘J` 终端、`⌘D` 变更、`⌘⇧J` 浏览器、`F6` 切焦点 | 缺少 Dock 总开关、最大化、快速搜文件与切分支快捷键 |

### 2.2 文件面板（Files）

| 维度 | DeepBot 现状（实测：[HerdrDockFiles.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/herdr/dock/HerdrDockFiles.tsx)、[workspace-routes.ts](file:///home/swj/project/deepbot/packages/herdr-bridge/src/workspace-routes.ts)） | Alma 标杆（实测：`artifacts_files*.go`、`ts_fileref*.go`、`tk_quote.go`、`hd_quote.go`、`ap_preview*.go`） | 差距与性能瓶颈 |
| --- | --- | --- | --- |
| **布局架构** | 文件树与文件预览互斥切换（看文件必须退回树才能选下一个） | **左右可拖拽分栏**（Explorer 216–400px 持久化 + Preview），支持一键折叠/展开文件树；聊天链接打开自动折树，切回 Files 自动展开；记忆每个文件滚动位置 | 频繁切文件效率极低；无法对照树浏览代码 |
| **文件树工具栏** | 仅本地已加载节点过滤输入、隐藏文件开关（文字按钮）、全量重载刷新 | 完整图标工具栏：多词模糊过滤（高亮匹配、最多 500 条、`Enter` 打开最浅匹配、`⌘P` 聚焦）、**全部展开 / 全部收起**、**定位当前文件（Locate in tree）**、隐藏文件切换（持久化）、刷新、折叠树 | 缺全展开/全收起、缺定位当前文件、过滤只搜已展开目录而非整棵工作区树、刷新会清空所有展开态 |
| **文件树交互与管理** | 仅左键展开/打开，无右键菜单、无 CRUD、无外部拖入上传、无键盘导航 | 右键菜单：Mention in chat、加入参考、Copy/Cut/Paste、新建文件/文件夹、重命名、在系统文件管理器显示、复制相对/绝对路径、删除（二次确认）；支持外部拖入文件/文件夹上传（上限 2000 文件 / 100MB） | 无法在面板内新建/重命名/删除/复制相对路径或拖入文件 |
| **大目录性能** | `<Scroll>` + `<Each>` 全量渲染所有可见行；`listWorkspaceDir` 同步 `fs.readdirSync` | `artTreeWindow` >400 行视口虚拟滚动；后端上限 `20,000` 节点、15s 超时预算、SWR 缓存、跳过忽略目录 | 展开大目录时 QuickJS + GTK 创建数千 Widget 卡顿 |
| **代码高亮与大文件性能** | **无语法高亮**；`preview.content.split("\n")` 用 `<Each>` 渲染全量 `<View><Text>`；上限写死 256KB 截断；无折行切换、无文件内查找 | 逐行有状态 Tokenizer + 主题配色（`>4000B` 长行降级纯文本）；视口虚拟滚动（固定行高 + 吸顶行号 + 跨屏全选补齐）；2MB 提示 + 5MB 强看上限；折行开关 `⌥Z` 持久化 | **严重性能瓶颈**：打开 3000 行代码文件直接创建 6000+ `<Text>` 节点，滚动掉帧且无高亮、无搜索、无跳行 |
| **选中代码行浮层（「引用选中内容」「加入参考」）** | **完全缺失**（仅预览区包了一层 `<View selectable>`，无法拿选区行号，无法一键带回对话） | 拖选/三击选区松手弹出浮层：`Quote selection`（在 Composer 上方生成带 `filePath` + `L10-L20` 徽章的引用卡，Herdr 发送格式化为 `> ...\n>\n> — path:10-20`）、`Add as reference`（Herdr 直接挂 `basename L10-L20` 附件芯片 `path:10-20`）、末尾展示 `L10-L20` | **用户最核心点名缺口**，必须优先高标准落地（并额外借助 NSH `Editor.onLineNumberPress` 支持点击/Shift 点击行号选行） |
| **全项目搜索** | **缺失** | `⌘⇧F` Project Search（大小写/全词/正则，150ms 防抖，跳过 >1MB 与二进制，上限 2000 条，点击跳行并 1.5s 高亮闪烁） | 跨文件搜代码必须切去终端或外部 IDE |
| **多格式预览与编辑** | 仅纯文本，二进制一律显示“暂不支持”；Markdown 不排版、图片不渲染、无编辑 | Markdown 排版/源码切换 + Outline 大纲 + 就地编辑保存（`⌘S`）；CSV/TSV 表格预览与编辑；HTML 一键进内置 Browser；图片缩放平移；音视频；PDF（pdf.js 懒渲染）；DOCX/XLSX/PPTX/ZIP 预览 | 常用 Markdown、图片、HTML、CSV、PDF 均无法直接查看 |
| **实时监听与远端目录** | **无文件监听**（Agent 改完文件需手动点刷新）；**无远端 Herdr 机器文件支持** | `/ws/workspace/:id`（`fswatch` 100ms 防抖 + 1000ms 树哈希去重 + 400ms unlink 二次核验防原子写误报）；远端机器走 `hd_machine_files`（`/api/herdr/machine/list|read` 8MB 只读预览） | Agent 写完文件右侧不自动刷新；远端会话无法看文件 |

### 2.3 终端面板（Terminal）

| 维度 | DeepBot 现状（实测：[HerdrDockTerminal.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/herdr/dock/HerdrDockTerminal.tsx)、[HerdrTerminalView.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/herdr/HerdrTerminalView.tsx)、[xterm-client.ts](file:///home/swj/project/deepbot/packages/herdr-bridge/src/xterm-client.ts)） | Alma 标杆（实测：`artifacts_term*.go`、`hd_term.go`、`w1_term_links.go`、`ux60_term_close.go`、`server-go/internal/terminal/`） | 差距与性能瓶颈 |
| --- | --- | --- | --- |
| **底层通信协议** | 走手机抓屏通道 `/ws/herdr/screen`（**280ms 定时轮询 `pane.read` 全屏快照**）；每次敲键盘走串行 HTTP `POST /api/herdr/rpc`，在 `core-client.ts` 里**每键建一次 socket → attach → write → close** | 普通侧边终端直连 `/ws/terminal/:id` 全双工 PTY 原始字节流（亚毫秒延迟 + 100k scrollback 重连回放）；Herdr Agent 终端支持 20/70/160ms nudge + 按需拉取最多 20,000 行历史 | **核心架构瓶颈**：打字回显慢（数十至数百 ms）、高输出（`pnpm test` / `cargo build`）狂丢帧且撕裂、无法连续上翻历史输出 |
| **渲染与高输出性能** | `xterm.js 5.5` 默认 DOM 渲染器（无 Canvas/WebGL addon）；每帧收到全屏文本 `\x1b[H` 覆写全部 `term.rows` 行，**破坏 xterm 原生 scrollback 缓冲区**；无 rAF 批处理/背压；`scrollback: 1000` 实际失效 | 原生 GPU 渲染 + 脏行 `vtLine.Ver` 增量重塑（未变行零分配）+ Socket→UI 帧合并批处理 + 64KB 读缓冲 + 独立写队列背压 + DPR 整数行高防 125% 缩放条纹（PM-338） | **严重性能瓶颈**：DOM 渲染器在高输出下 CPU 飙升；全屏覆写导致无法流畅滚动历史 |
| **多标签与生命周期** | 每次在 Dock 新建一个 Terminal Tab，在 Dock 顶栏占一个顶级标签，且**切到 Files 再切回会卸载重建 `<WebView>`**；关 Tab 时**不清理后台 `herdr` tab/pane**，造成孤儿 shell 进程泄漏；没有把当前 Herdr Agent 终端置顶集成 | Terminal 面板内部拥有独立子标签栏（`+` 新建、名称本地化、Herdr Agent 终端置顶不可关）；切 Tab/收起 Dock 保持挂载不掉线；关标签检查前台进程（`TIOCGPGRP`）并二次确认，确认后 `SIGHUP` 清理进程；切会话保活并在重连时回放 scrollback | **进程泄漏 + 切标签失活 + 无关闭保护** |
| **交互体验** | 仅基本键盘映射（缺少 F1–F12、Alt+组合键、Shift+方向、鼠标事件转发、Bracketed Paste 显式优化）；无右键菜单；无选区「引用到对话」；无 URL/文件路径点击；无搜索；无对比度保护；无清屏快捷键防护 | 完整复制粘贴语义（Linux/Win `Ctrl+C` 有选区复制/无选区发 `^C`、`Ctrl+Shift+C/V`、Bracketed Paste 2004）；双/三击选词；右键「Quote in Chat」最多 200 行带回对话；URL 悬停点击（远端 localhost 自动进 Dock Browser）；`Ctrl+L` 内层优先拦截；WCAG ≥ 3.0 对比度保护；字号调节；IME 预编辑兼容；Alt-screen 滚轮转方向键 | 与主力开发终端体验差距明显，尤其缺少选区引用、链接点击、终端内搜索（可比 Alma 进一步补齐 `SearchAddon`）和按键完整性 |

### 2.4 变更面板（Changes / Git）

| 维度 | DeepBot 现状（实测：[HerdrDockChanges.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/herdr/dock/HerdrDockChanges.tsx)、[workspace-routes.ts](file:///home/swj/project/deepbot/packages/herdr-bridge/src/workspace-routes.ts)） | Alma 标杆（实测：`artifacts_git*.go`、`artifacts_diff*.go`、`dq_diffquote.go`、`hdc_changed.go`、`ux62_change_kinds.go`） | 差距与性能瓶颈 |
| --- | --- | --- | --- |
| **信息架构** | 仅有极简 Git 工作区列表 + 点击覆盖看文本 diff；未区分「AI 对话文件变更」与「Git 版本控制」 | 区分 **Changes（AI 编辑文件变更 + 分类统计）** 与 **Commit（完整 Git 工作流：分支栏 + Commit 框 + Conflicts/Staged/Changes + Stash + History + Rebase 冲突）** | 仅覆盖基础暂存/提交，缺少完整日常 Git 闭环 |
| **变更列表能力** | 显示 Staged / Unstaged 两栏（忽略 `conflicted` 渲染！）；无 Discard 按钮（后端已有路由前端未接）；无分组复选框；无树/平铺或文件路径拆分显示；无打开原文件；无复制路径 | 三态分组复选框、单文件勾选、Discard 撤销、状态字母着色、文件名+淡色目录拆分、右键复制相对/绝对路径、非 Git 目录一键 `Initialize Repository` | 无法撤销改动、不展示冲突文件、无法直接从变更项跳去 Files 打开原文件 |
| **Diff 查看器与性能** | `parseDiffLines` 用 `<Scroll><Each>` 渲染所有行（无虚拟滚动、无语法高亮、无行号、无词级 diff、无 Split、无大 Diff 截断、无 Hunk 折叠/导航） | Unified 语法高亮（缓存 4096 chunk）+ 超长行 1000B 截断与安全字符清洗 + `>500` 行/单文件或 `>2000` 行/Commit 折叠按需加载 + Hunk Header 吸顶 | **大 Diff 直接卡死界面**；可读性差（无高亮、无行号、无行内词级 diff）— 采用 NSH `DiffView` 后可一次性在虚拟滚动、高亮、词级 diff、Split/Unified 与折叠上下文上**全面追平并超越 Alma** |
| **Diff 互动回填对话** | **缺失** | 拖选/三击 Diff 行弹出浮层「Quote selection」「Add as reference」（纯新增/上下文去前缀取新行号，含删除行保留 `+/-` 符号），支持带行号直接回填对话 | 审查 Agent 代码改动时无法直接框选某几行让 Agent 修改 |
| **Git 完整工作流** | 仅有 `status` / `diff` / `stage` / `unstage` / `commit`；**无分支切换/新建/删除、无 Fetch/Pull/Push、无 Stash、无 Commit 历史与 Commit Diff、无 Rebase 冲突解决、无自动监听刷新** | 顶栏分支搜索切换/新建/删除 + Fetch/Pull/Push + Ahead/Behind；Stash 列表/创建/Pop/Drop；Commit 历史分页 + Commit Detail（Stat 跳转 + 分文件 Diff）；Worktree PR 卡片 & CI 修复 & Rebase AI 冲突解决；500ms 文件监听防抖 + 5s 轮询 | `gitService.ts` 已在仓库内自带 90% 后端能力，完全白白闲置 |

### 2.5 浏览器面板（Browser）

| 维度 | DeepBot 现状（实测：[HerdrDockBrowser.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/herdr/dock/HerdrDockBrowser.tsx)） | Alma 标杆（实测：`artifacts_browser.go`、`bp_*.go`、`bz_browser.go`、`x3_inspect.go`、`rc_loopback.go`） | 差距与性能瓶颈 |
| --- | --- | --- | --- |
| **多标签与内存管理** | 每个网页占一个顶级 Dock Tab，**切 Tab 卸载重建**；无 Pin；无 `⌘⇧T` 恢复关闭页；**无后台休眠回收**（多开网页内存直线暴涨）；无渲染进程崩溃恢复 | 面板内多标签 + Pin（最多 16 个）+ `⌘⇧T` 恢复；**三层内存回收**：每 5s 扫描、仅保活最近 3 个隐藏 Tab / 20 分钟超时自动休眠（绿叶图标）销毁 WebContent 进程释放内存、音频播放豁免、崩溃防循环保护 | 多开预览内存失控，切换标签反复白屏重载 |
| **导航、历史与开发预览** | 3 个硬编码 `QUICK_URLS`（3000/5173/8080）；无地址栏历史补全；无 SPA 路由同步监听细节；无工作区 HTML 入口发现；无从对话日志提取本地端口 | 本地历史 300 条地址栏补全下拉；支持直接打开工作区 `.html` 静态页；从对话/工具日志扫描 `localhost:<port>` 入口；支持 Dev Server 状态联动与启动报错「Fix with AI」 | 开发预览仍需手工复制粘贴端口 URL |
| **DevTools 与页面联动对话** | 无 DevTools 入口；无法把页面文本/整页/DOM 元素或区域截图带回对话 | 右键菜单 Inspect 打开 DevTools；划词浮条「Add as reference」/整页抓取（≤50k 字符）；**AI 元素拾取（Inspect Mode）**点选 DOM 抓取 HTML + 匹配 CSS 规则 + 视口坐标 + 框选区域截图直接送入 Composer | 前端/UI 调试无法在面板内“指着页面让 Agent 改” |
| **远程访问** | 不支持远端机器 localhost 隧道 | 远端机器 `localhost:<port>` 自动本机回环转发（`rc_loopback.go`）+ 远程网络代理 | 远端 Herdr 会话预览开发服受限 |

### 2.6 其他右侧面板全景盘点与取舍决策

基于 Alma `artifacts_dock.go` 全部 11 种内置 Tab 与独立 `apPanel` 逐项核查，结合 DeepBot 产品定位作出明确取舍（遵循 **Experience First** 与 **Laziness Protocol**）：

| Alma 右侧面板 | 核心能力 | 与 Herdr 关系 | DeepBot 升级决策 | 理由 |
| --- | --- | --- | --- | --- |
| **Outputs（交付物）** | 汇总当前对话及子智能体写入/产出的非源码交付物（Markdown 文档、HTML 报告、图片、图表等），支持直接预览与引用 | Alma 与 Herdr 通用 | **纳入 Stage 6（核心对齐）** | 过滤繁杂代码文件，直接呈现最终成品，极大提升非编码/汇报类任务体验 |
| **Subagents（子智能体）** | 集中列出当前对话派生的子智能体运行态、耗时、点击跳转工具日志或跳转其 Outputs | Alma 与 Herdr 通用 | **纳入 Stage 6（核心对齐）** | 与 Herdr Phase 2 的“查看子智能体详情”无缝承接，多子任务时一目了然 |
| **`ap_preview`（富媒体内联预览）** | 嵌在 Files 面板内的 PDF / 音视频 / Office / ZIP 预览 | 通用能力 | **纳入 Stage 2（融入 Files）** | 属于 Files 面板完整性核心部分，不另起面板 |
| **Changes（AI 改动）vs Commit（Git）** | 拆分对话内 AI 改动与完整 Git 状态 | 通用能力 | **纳入 Stage 4（Changes 面板内双子视图或独立入口）** | 既能看本轮 AI 改了什么，又能做完整 Git 提交/分支/历史 |
| **Side chat（旁聊）** | 类似 `/btw` 的侧边临时追问并带回主对话 | Alma 独占（Herdr 隐藏） | **二期可选（暂不纳入本轮）** | 依赖独立线程分叉裁剪协议，Herdr 原生本身已隐藏 |
| **Mentions（`@` 检查器）** | 检查 Alma `alma://` URI 引用与教程 | Alma 独占（Herdr 隐藏） | **不做** | 强绑定 Alma 私有 URI 体系，DeepBot Herdr 走直接文件路径与行号引用更简洁 |
| **Boards（看板）** | 任务看板列与卡片拖拽 | 强绑定 Alma 看板后端 | **不做** | DeepBot 已有独立的 Bot 事项体系，避免两套任务模型割裂 |
| **Legion（军团作战）** | Alma 多智能体军团简报与指令 | Alma 专属编排 | **不做** | 体系强耦合，DeepBot 走自有团队/主管体系 |
| **Plugin Panels / Browser Guide / 独立 `apPanel`** | 第三方插件面板、Chrome Relay 引导、旧版双右侧栏 | 生态/历史遗留 | **不做** | 避免引入双右侧栏挤压布局复杂度；浏览器扩展引导无对应宿主 |

---

## 3. 总体架构设计与共享数据形状

### 3.1 Dock 容器状态与保活模型（[herdr-dock.ts](file:///home/swj/project/deepbot/apps/desktop/ui/state/herdr-dock.ts)）

#### 核心架构转型：从“临时动态 Tab 数组”升级为“固定工作区面板 + 子标签 + 隐藏保活”

为同时兼顾 DeepBot 极简风格和 Alma 的效率，右侧 Dock 顶栏改为 **紧凑型面板切换条（Files / Changes / Terminal / Browser，外加条件显示的 Outputs / Subagents）** + 右侧动作区（Pin、全宽切换 Focus、收起）：
- **Panel 级挂载保活**：`HerdrDockPanel` 对已激活过的 `terminal`、`browser`（以及 `files` 树状态）采用**常驻挂载 + 隐藏切换**（`display: "none"` 或 `visibility: "hidden"` + `pointerEvents: "none"` + 零占位，确保 NSH GTK 下 `<WebView>` 不被销毁重建；Stage 0 先用实测确认哪种隐藏方式在 GTK4 下保持 WebView 存活且不吃输入）。
- **多终端 & 多网页下沉到各自面板内子标签栏**：不再把 5 个终端和 4 个网页塞满 Dock 顶栏；顶栏始终干净稳定（4–6 个固定入口 + 角标点），`Terminal` 和 `Browser` 各自拥有清爽的轻量内部标签栏（支持 `+` 新建、重命名/Pin、中键或 `×` 关闭）。
- **工作区/会话级状态隔离（`HerdrDockWorkspaceState`）**：

```ts
export type HerdrDockSection =
  | "files"
  | "changes"
  | "terminal"
  | "browser"
  | "outputs"
  | "subagents";

export interface HerdrDockWorkspaceState {
  /** 作用域键：优先 pane.workspace_id || cwd，保证同工作区共享或按会话隔离 */
  scopeKey: string;
  activeSection: HerdrDockSection;
  /** Files 面板工作态 */
  files: {
    explorerOpen: boolean;
    explorerWidth: number;
    selectedPath: string | null;
    isExternalPath: boolean;
    showHidden: boolean;
    expandedDirs: string[];
    scrollByPath: Record<string, { x: number; y: number }>;
  };
  /** Terminal 内部子标签列表（首个为当前 Herdr Agent 终端，不可关闭） */
  terminals: {
    activeId: string;
    items: HerdrTerminalTabItem[];
  };
  /** Browser 内部子标签列表 */
  browsers: {
    activeId: string;
    items: HerdrBrowserTabItem[];
    closedStack: { url: string; title: string }[];
  };
  /** Changes 面板模式 */
  changes: {
    subView: "git" | "ai";
    diffLayout: "unified" | "split";
  };
}

/** 跨区联动意图：聊天文件链接、终端链接、Changes 跳转打开原文件统一走此入口 */
export type HerdrDockIntent =
  | { kind: "openFile"; path: string; line?: number; endLine?: number; collapseTree?: boolean; external?: boolean }
  | { kind: "revealInTree"; path: string }
  | { kind: "openBrowser"; url: string; newTab?: boolean; label?: string }
  | { kind: "openChanges"; filePath?: string; staged?: boolean; subView?: "git" | "ai" }
  | { kind: "openTerminal"; focusAgent?: boolean }
  | { kind: "focusFileSearch" }
  | { kind: "openBranchPicker" };
```

- **持久化（写入本地 UI 偏好存储，绝不碰 `~/.deepbot` 凭据）**：
  - `dockWidth`（默认 480，最小 320，双击恢复默认）
  - `explorerWidth`（默认 220，范围 180–400）
  - `wordWrap`、`diffLayout`、`showHidden`
  - `pinnedScopes`（按会话/工作区记住是否自动保持打开）
  - `browserPinnedTabs`（最多 16 个）、`browserHistory`（最多 300 条）

### 3.2 统一代码/Diff/终端/网页回填对话协议（「引用选中内容」与「加入参考」）

对应用户明确要求的“选中代码行后弹出「引用选中内容」「加入参考」（带行号）直接带回对话”，在 `apps/desktop/ui/state/herdr.ts`（Phase 2 合入后接入，先在 `herdr-dock.ts` 定义纯类型与格式化器）升级引用与参考模型：

```ts
/** 1) 「引用选中内容」：展示在 Composer 顶部的带行号代码引用卡片 */
export interface HerdrReplyQuote {
  text: string;
  source?: "chat" | "file" | "diff" | "terminal" | "browser";
  /** 相对于工作区的路径，或 "Terminal · <name>" / 页面标题 */
  filePath?: string;
  /** 1-based 起始行号 */
  startLine?: number;
  /** 1-based 结束行号 */
  endLine?: number;
  /** Diff 选区包含删除行时为 true，保留 +/- 前缀 */
  isDiff?: boolean;
  /** 预览语言（用于卡片徽章） */
  language?: string;
}

/** 2) 「加入参考」：以轻量芯片挂载在 Composer 附件栏，不塞满正文预览 */
export interface HerdrFileReference {
  id: string;
  /** 工作区相对路径（外部文件为绝对路径） */
  path: string;
  /** 芯片展示名，如 "HerdrDockFiles.tsx L42-L68" */
  label: string;
  startLine?: number;
  endLine?: number;
  /** 可选附带截断片段或浏览器拾取元素摘要 */
  snippet?: string;
  kind: "file" | "codeRange" | "diffRange" | "webPage" | "webElement";
}
```

**发送给 Herdr Agent 时的序列化规则**（对标 Alma `hd_quote.go`，确保 Claude Code / Codex / Antigravity / Pi / OpenCode 全智能体均能精准理解）：
1. **「引用选中内容」**：
   ```markdown
   > <选中行源码或带 +/- 的 Diff 文本>
   >
   > — apps/desktop/ui/features/herdr/dock/HerdrDockFiles.tsx:42-68

   <用户输入的提问>
   ```
   - Composer 上方卡片紧凑预览最多 4 行 + `… 另有 N 行`，带文件名与 `L42-L68` 徽章及 `×` 清除按钮。
2. **「加入参考」**：
   - 挂载在 Composer 芯片区（样式与现有附件芯片一致，带代码/文件图标 + `HerdrDockFiles.tsx:42-68` + `×`），可连续添加多段不同文件/行号参考；发送时按 `@apps/desktop/ui/features/herdr/dock/HerdrDockFiles.tsx#L42-L68`（或无行号时 `@path`）随消息附上，若附带 `webElement` 摘要则输出结构化 `<picked-element>` 块。
   - **体验差异清晰**：
     - 点**「引用选中内容」** → 适合“针对这段具体代码提问/改写”，卡片直显代码片段并立刻聚焦输入框；
     - 点**「加入参考」** → 适合“连续挑 2–3 个文件/行号作为上下文背景”，轻轻 Toast 提示已加入芯片栏而不打断阅读流。

### 3.3 后端路由与 WebSocket 协议设计（`packages/herdr-bridge`）

全部新增路由挂载在 loopback `packages/herdr-bridge`（严格带 Bearer token 校验 + `realPathWithin` 防路径穿越）：

| 模块 | 协议与端点 | 能力说明 |
| --- | --- | --- |
| **Files** | `GET /api/herdr/workspace/tree?cwd&hidden&maxEntries` | 全树或按层扫描（支持过滤搜索、跳过忽略目录、20,000 节点上限与 SWR 短缓存） |
| **Files** | `GET /api/herdr/workspace/file?cwd&path&maxBytes&external` | 文本预览默认 2MB 门限（`tooLarge: true`），强制加载上限 5MB；支持二进制元数据、图片/音视频/PDF 原字节流 `GET /api/herdr/workspace/file-raw` |
| **Files** | `POST /api/herdr/workspace/file/{save,create,mkdir,rename,copy,move,delete,upload}` | 完整文件 CRUD（`save` 支持 Markdown/CSV 就地保存；`upload` 支持外部拖入，单文件上限 100MB、单次上限 2000 文件） |
| **Files** | `GET /api/herdr/workspace/search?cwd&q&case&word&regex&limit` | 全项目内容搜索（跳过 >1MB/二进制/忽略目录，上限 2000 命中，带行号与列偏移） |
| **Files / Git** | `WS /ws/herdr/workspace?cwd&hidden` | 基于 `fs.watch`（Linux 递归目录监控带上限降级与 flood mode）100ms 防抖推送 `file_change`、`tree_dirty`、`git_dirty`，驱动 Files 树与 Changes 面板自动刷新 |
| **Terminal** | `WS /ws/herdr/pty?pane&cols&rows&history` | **核心升级**：直连 `herdr-core` `terminal.attach` 二进制帧长连接（`FRAME_DATA` 双向透传 + `FRAME_CREDIT` 背压 + `FRAME_RESIZE` + 初始 `history` 回放）；非 `herdr-core` 后端自动透明降级 `/ws/herdr/screen` |
| **Terminal** | `GET /api/herdr/terminal/fg?pane`、`POST /api/herdr/terminal/close` | 查询终端前台进程名（用于关闭前二次确认）并彻底终止 PTY，防止孤儿进程 |
| **Git** | `GET /api/herdr/workspace/git/{status,diff,diff-stats,log,commit-detail,branches,stashes,worktrees,conflicts}` | 直接暴露仓库内已有 [gitService.ts](file:///home/swj/project/deepbot/packages/herdr-bridge/src/alma/electron/gitService.ts) 全部查询能力 |
| **Git** | `POST /api/herdr/workspace/git/{stage,unstage,stage-all,unstage-all,discard,discard-all,commit,init,checkout,branch-create,branch-delete,fetch,pull,push,stash-push,stash-pop,stash-drop,rebase,rebase-continue,rebase-abort,conflict-resolve}` | 暴露已有 `gitService.ts` 全部变更操作 |
| **Browser** | `GET /api/herdr/workspace/preview-html/*` | 安全静态托管工作区内 `.html` 文件及相对资源（避免 `file://` 跨域限制） |

### 3.4 视觉风格延续 DeepBot 规范

严格遵守用户要求「视觉样式延续 DeepBot 自身风格」：
- **色彩 Token**：主画布 `#FBFBFA`（`bg-background`）、卡片/编辑器底 `#FFFFFF`（`bg-card`）、侧栏/树次级底 `#F4F4F3`（`bg-sidebar`）、悬停/激活 `#F1F1EF` / `#EDEDEB`（`bg-chip` / `bg-nav-active`）、细边框 `#E6E6E3`（`border-edge`）、语义反馈绿 `#18733B` / 蓝 `#245EAD` / 琥珀 `#965A08` / 红 `#B42318`。
- **圆角与层级**：`rounded-control` (8px)、`rounded-field` (10px)、`rounded-row` (12px)、`rounded-card` (14px)、浮层 `shadow-popover`；图标沿用 [icons.ts](file:///home/swj/project/deepbot/apps/desktop/ui/theme/icons.ts) 单色线性风格（`strokeWidth={1.7}`）。
- **WebView 内页同步风格**：终端页面（`xterm-client.ts`）和 PDF/预览内页的配色、背景、边框与滚动条全部注入与 DeepBot `theme.json` 一致的暖白浅色主题变量，避免出现突兀黑框或高饱和色块（同时保证终端前景/背景 WCAG 对比度 ≥ 3.0）。

---

## 4. 与 Herdr 现有优化（Phase 1 / 2 / 3）的衔接与文件边界

当前状态核实：
- **Phase 1（性能根治）**：已合入 `main`（`fd9eebc`），包含聊天 WS 防重连风暴、delta/since 增量同步、LRU 缓存与 pi-live 流式恢复。
- **Phase 2（正在主工作树并行执行）**：「释放现成能力与数据渲染」，主要改动集中在 `apps/desktop/ui/state/herdr.ts`、`apps/desktop/ui/features/herdr/HerdrChatView.tsx`、`apps/desktop/ui/features/herdr/HerdrSidebar.tsx`、`apps/desktop/ui/features/herdr/HerdrComposer.tsx`（队列消息、命令内容、工具图片、置顶、全文搜索、删除会话、回退检查点、子智能体详情、PR 合并）。

为严格执行仓库 `AGENTS.md`「涉及同一功能模块或共享文件的事项排队串行，互不重叠的独立功能模块允许并行」的规则，划定如下边界：

| 文件 / 目录 | 归属 | 与 Phase 2 关系 | 实施调度规则 |
| --- | --- | --- | --- |
| `apps/desktop/ui/features/herdr/dock/**` | 右侧工作区独占 | 零重叠 | 可独立演进 |
| `apps/desktop/ui/state/herdr-dock.ts`（及新增 `herdr-dock-*.ts`） | 右侧工作区独占 | 零重叠 | 可独立演进 |
| `packages/herdr-bridge/src/workspace-routes.ts`、新增 `workspace-watch.ts` / `terminal-pty.ts` / `xterm-client.ts` | 右侧工作区独占 | 零重叠 | 可独立演进（`server.ts` 仅加 2–3 行路由挂载） |
| `apps/desktop/ui/state/herdr.ts`、`HerdrComposer.tsx`、`HerdrChatView.tsx`、`HerdrPane.tsx` | **共享胶水边界** | **与 Phase 2 重叠** | **必须等 Phase 2 验收提交完成后再开始 Stage 0 / Stage 1 的共享文件接入**；或在 Phase 2 进行期间仅实施完全隔离的纯后端/纯 `dock/` 内部模块（建议等 Phase 2 落地后再按 Stage 0 → W1 顺畅推进，避免多次合并冲突） |
| `apps/desktop/ui/components/ResizableColumns.tsx`、`AppShell.tsx`、`icons.ts` | 轻度共享 | 极低重叠 | 集中在 Stage 0 一次性完成最小改动，后续阶段不再碰 |

---

## 5. 分阶段实施路线图（可直接按阶段派单）

### 5.1 阶段依赖拓扑与提交顺序

```mermaid
flowchart LR
  P2["并行中: Herdr Phase 2 验收合入"] --> W0["Stage 0 (W0): Dock 容器地基与保活"]
  W0 --> W1["Stage 1 (W1): 文件面板核心 (Tree + Editor + 引用/参考)"]
  W1 --> W2["Stage 2 (W2): 文件进阶 (项目搜索 + 富媒体 + 远端 + 聊天跳转)"]
  W0 --> W3["Stage 3 (W3): 终端重构 (PTY 直连流 + GPU 渲染 + 多标签)"]
  W1 --> W4["Stage 4 (W4): 变更与 Git (DiffView + 完整 Git + Diff 引用)"]
  W0 --> W5["Stage 5 (W5): 浏览器升级 (多标签休眠 + 历史 + 元素拾取)"]
  W2 --> W6["Stage 6 (W6): 交付物 Outputs & 子智能体 Subagents"]
  W4 --> W6
```

- **推荐串行交付顺序（按用户要求 `文件 → 终端 → 变更/其他`）**：`W0 → W1 → W2 → W3 → W4 → W5 → W6`。
- **允许局部并行的组合**（W0 落地后，若需提速）：`W3（终端）` 与 `W2（文件进阶）` 文件完全不重叠可并行；`W5（浏览器）` 与 `W4（变更）` 文件完全不重叠可并行。
- **人审交互卡点**：每个改动用户可见交互的阶段（`W0`、`W1`、`W2`、`W3`、`W4`、`W5`、`W6`）完成后均附改前/改后原生 GTK 截图，经操作者确认后再进入下一阶段。

---

### Stage 0（W0）：Dock 容器地基、保活架构与跨区跳转契约

**定位**：不改任何单一面板的业务重逻辑，先把容器地基、保活机制、宽度记忆、会话随动与 `DockIntent` 契约打牢，彻底解决“切 Tab 卸载终端/浏览器”与“跨会话串台”两大结构性硬伤。

- [ ] **依赖**：建议在「Herdr Phase 2」提交后启动（需触碰 `AppShell.tsx`、`HerdrPane.tsx`）。
- [ ] **改动文件范围**：
  - `apps/desktop/ui/state/herdr-dock.ts`（重构为按 `scopeKey` 管理 `HerdrDockWorkspaceState` + `dispatchHerdrDockIntent` + 偏好持久化）
  - `apps/desktop/ui/features/herdr/dock/HerdrDockPanel.tsx`（固定顶栏面板切换 + 角标 + Pin + Focus 最大化 + Terminal/Browser 隐藏保活挂载）
  - `apps/desktop/ui/components/ResizableColumns.tsx`（支持外部持久化 `trailingWidth` 回调、双击分割线复位、Focus 全宽模式）
  - `apps/desktop/ui/AppShell.tsx`（对齐快捷键：`mod+alt+b` 开关 Dock、`mod+alt+f` 最大化、`mod+p` 搜文件、`mod+shift+g` 分支、`mod+j` / `ctrl+\`` 终端、`mod+shift+d` 变更、`mod+shift+b` 浏览器）
  - `apps/desktop/ui/features/herdr/HerdrPane.tsx`（与 Dock 开关/Focus 状态联动）
  - `apps/desktop/ui/theme/icons.ts`（补充少量必要图标，如 `pin`、`maximize`、`minimize`、`locate`、`wrap` 等）
  - `apps/desktop/tests/herdr-surface.test.tsx` & `tools/verify/scenarios/herdr-surface.json`（同步更新既有 dock `testID` 断言）
  - `apps/desktop/tests/herdr-dock-container.test.tsx`（新单测）
  - `tools/verify/plan.mjs`（登记 `apps/desktop/ui/features/herdr/dock/` 覆盖场景）、`tools/verify/scenarios/herdr-dock.json`、`.agents/skills/verify-deepbot/features/herdr-dock.md`
- [ ] **核心改动**：
  1. Dock 顶栏改为稳定分区入口（Files / Changes / Terminal / Browser）+ 窄宽图标自适应 + Changes 变更数角标；点击收起或切换分区时对 Terminal/Browser 保持挂载（隐藏不卸载）。
  2. 实现 `scopeKey` 隔离（切工作区自动恢复该工作区上次活跃面板与文件选中态）、Pin 按钮（按会话记忆是否自动展开）与 Focus 最大化按钮（`Esc` 退出）。
  3. 持久化拖拽宽度并支持双击分割线恢复默认（480px）。
  4. 定义并导出 `HerdrDockIntent`、`HerdrReplyQuote`（扩展字段）与 `HerdrFileReference` 类型，供 W1–W6 消费。
- [ ] **可见结果**：右侧 Dock 切换 Files ↔ Terminal ↔ Browser 不再白屏重载；拖拽宽度重启后保持；支持最大化阅读与双击复位；视觉完全延续 DeepBot 浅色细边框体系。
- [ ] **验证 — 单元**：`herdr-dock-container.test.tsx` 覆盖状态隔离、Pin 持久化、快捷键触发、自动收起与 `DockIntent` 分发；更新并跑绿 `herdr-surface.test.tsx`；`pnpm --silent verify quick` 全绿。
- [ ] **验证 — 实测（原生 GTK）**：运行 `verify ui run herdr-dock`，在隔离实例中打开 Browser 加载本地页面 → 切至 Files → 切回 Browser 验证 WebView 未重建；拖拽宽度与切换 Focus 模式；产出改前/改后原生 GTK 截图。
- [ ] **验证 — 性能**：
  - 指标：Tab 切换延迟（Files ↔ Browser/Terminal）与 Dock 开关帧耗时。
  - 基线（改动前先实测）：切换回 Browser/Terminal 需重新触发完整 `onLoad` / WS 重连（通常 >150ms–800ms 且丢失页面状态）。
  - 通过标准：保活切换 P95 `< 16ms`（零 `onLoad` 重复触发）；失败阈值：切 Tab 触发 WebView 销毁或切换延迟 `> 50ms`。
- [ ] **交互审核卡点**：展示 Dock 新顶栏、Focus 模式与窄宽折叠截图，获操作者确认后进入 W1。

---

### Stage 1（W1）：文件面板核心重构 — 高性能文件树、代码高亮与「引用/加入参考」回填对话

**定位**：用户最高优先级核心交付。用 NSH 原生 `Tree` + `ResizablePanelGroup` + `Editor` 重构整个 Files 面板，补齐完整文件树操作、Rust 异步语法高亮与大文件 60fps 流畅滚动，并打通**选中代码行弹出「引用选中内容」「加入参考」（带行号）直接回填对话**的端到端闭环。

- [ ] **依赖**：`W0`（及 Phase 2 完成对 `HerdrComposer.tsx` / `herdr.ts` 的合入）。
- [ ] **改动文件范围**：
  - **后端（`packages/herdr-bridge`）**：
    - `packages/herdr-bridge/src/workspace-routes.ts`（新增全树扫描 `/tree`、文件 CRUD `/file/{save,create,mkdir,rename,copy,move,delete,upload}`、2MB 门限/5MB 强看上限）
    - `packages/herdr-bridge/src/workspace-watch.ts`（新建：基于 `fs.watch` 的目录监听 + 100ms 防抖 + >500 路径 flood mode + 400ms unlink 二次核验 + WS `/ws/herdr/workspace`）
    - `packages/herdr-bridge/src/server.ts`（挂载 `/ws/herdr/workspace`）
    - `packages/herdr-bridge/tests/workspace-files.test.ts`（新建后端单测：路径穿越防护、大文件阈值、CRUD、watcher 防抖）
  - **前端（`apps/desktop`）**：
    - `apps/desktop/types/nsh-base.d.ts`（按需为 `Editor`、`Tree`、`ResizablePanelGroup` 转发 `testID`）
    - `apps/desktop/ui/features/herdr/dock/HerdrDockFiles.tsx`（重构为 `ResizablePanelGroup` 左右分栏：左侧 `HerdrFileTree` + 右侧 `HerdrFilePreview`）
    - `apps/desktop/ui/features/herdr/dock/HerdrFileTree.tsx`（新建：基于 NSH 原生 `Tree`，含搜索过滤高亮、全部展开/收起、隐藏文件切换、刷新、折叠树、右键完整操作菜单、外部文件拖入上传）
    - `apps/desktop/ui/features/herdr/dock/HerdrCodeViewer.tsx`（新建：基于 NSH 原生 `Editor`（`readOnly`、语言自动识别、`softWrap` 切换、文件内查找 `⌘F`、跳行、行号点选/Shift 多选）+ 选区浮层 `HerdrSelectionPopover`）
    - `apps/desktop/ui/features/herdr/dock/HerdrSelectionPopover.tsx`（新建：通过 `editorRef.rangeBounds()` 锚定 `<Overlay>`，提供「引用选中内容」「加入参考」「复制」及 `L10-L20` 行号徽章）
    - `apps/desktop/ui/features/herdr/dock/herdr-file-ref.ts`（新建纯函数模块：选区→1-based 行号转换、引用卡片格式化、发送 Markdown 引用块与 `@path#L10-L20` 序列化）
    - `apps/desktop/ui/state/herdr.ts` & `apps/desktop/ui/features/herdr/HerdrComposer.tsx`（最小接入：支持带 `filePath + Lstart-Lend` 徽章的引用预览卡片最多 4 行展示 + `herdrFileRefs` 参考芯片栏与发送序列化）
    - `apps/desktop/tests/herdr-dock-files.test.tsx`（新建）
- [ ] **核心改动**：
  1. **左右可拖拽分栏**：左侧文件树（默认 220px，180–400px 可调且持久化，支持一键折叠；关闭预览时若树折叠则自动展开或收起 Dock）+ 右侧预览区（标题栏含路径、定位到树 `Locate`、折行开关 `⌥Z`、复制相对/绝对路径、系统文件管理器显示、文件内查找、关闭 `×`）。
  2. **完整文件树能力**：
     - 工具栏：搜索过滤输入框（多词匹配、整棵树过滤、高亮命中片段、`Enter` 打开最浅匹配、`⌘P` 聚焦）、全部展开/全部收起、隐藏文件切换、刷新（保留当前展开态而非全部重置！）、折叠树。
     - 右键菜单：Mention 到对话（插入 `@path`）、加入参考、复制/剪切/粘贴、新建文件、新建文件夹、重命名、在文件管理器中显示、复制相对路径、复制绝对路径、删除（带二次确认）。
     - 外部文件/文件夹拖入上传（单文件 ≤100MB、单次 ≤2000 文件）。
  3. **高性能代码查看与高亮**：
     - 接入 NSH 原生 `Editor`（`ropey` + `syntect`/`two-face` 后台异步 25ms 时间片高亮 + 虚拟滚动），支持 55+ 语言自动识别；保留 `places` 滚动位置记忆；`>2MB` 弹出“大文件预览确认”卡片，强看截断至 5MB 并提示。
     - 支持 `⌘F` 文件内查找（大小写/全词/正则 + 上一个/下一个 + 计数）与 `⌥Z` 折行开关。
  4. **选中代码行浮层（「引用选中内容」与「加入参考」）**：
     - 拖选文本或点击/Shift+点击行号松手后，用 `editorRef.rangeBounds()` 获取选区末尾屏幕坐标，弹出 DeepBot 风格悬浮操作条：
       - **「引用选中内容」**：写入 `herdrReplyQuote`（含 `filePath`、`startLine`、`endLine`、完整选中代码行），Composer 顶部立刻出现带 `文件名 L10-L20` 徽章的引用预览卡并聚焦输入框。
       - **「加入参考」**：加入 `herdrFileRefs`（芯片显示 `文件名 L10-L20`），不抢焦点，轻提示已加入参考，支持多段叠加。
       - 浮层右侧显示 `L10-L20`（单行显示 `L10`）行号指示。
  5. **实时文件监听**：连入 `/ws/herdr/workspace`，Agent 写入/新建/删除文件后 1s 内自动刷新树与当前未编辑的预览文件；删除走 400ms 二次核验避免编辑器原子保存误报。
- [ ] **可见结果**：右侧文件面板具备与 Alma 同级的操作完整性；打开大源码文件瞬间呈现语法高亮且 60fps 滚动；选中任意代码行立刻弹出「引用选中内容」「加入参考」带行号浮层，点击后准确出现在对话输入框并可随消息发出。
- [ ] **验证 — 单元**：`herdr-dock-files.test.tsx` 与 `workspace-files.test.ts` 覆盖文件树过滤/展开收起/Locate/隐藏切换/CRUD 安全边界、选区行号换算、引用与参考发送序列化、watcher 防抖。
- [ ] **验证 — 实测（原生 GTK）**：隔离实例场景 `herdr-dock-files`：
  1. 展示左右分栏文件树 + 代码语法高亮；
  2. 测试搜索过滤、`全部收起/展开`、`Locate` 定位当前文件、隐藏文件切换、新建/重命名/删除文件；
  3. 选中第 10–18 行代码 → 验证弹出带 `L10-L18` 的浮层 → 分别点击「加入参考」与「引用选中内容」→ 验证 Composer 出现芯片与引用卡并成功发送；
  4. 外部修改工作区文件 → 验证无需手动刷新即自动更新。
  附改前（无高亮纯文本列表）与改后多张原生 GTK 截图。
- [ ] **验证 — 性能（Explain the Number）**：
  - 准备隔离夹具：4000 节点工作区树 + 400KB（~12,000 行）TypeScript/Go 源码文件。
  - **改动前基线（W1 开工前实测记录）**：记录当前 `HerdrDockFiles.tsx` 打开 256KB 文件首帧渲染耗时（ms）、连续滚轮滚动 120 步 P90 帧耗时、以及 4000 节点树展开滚动耗时。
  - **目标与失败阈值**：
    - 400KB 文件打开到首屏高亮可见 `< 150ms`（失败阈值 `> 400ms`）；
    - 12,000 行代码连续滚动 P90 帧耗时 `< 16.7ms`（失败阈值 `> 30ms`）；
    - 4000 节点全展开树滚动 P90 帧耗时 `< 16.7ms`（失败阈值 `> 30ms`）。
- [ ] **交互审核卡点**：由操作者实机体验文件树分栏、代码高亮和选区「引用/加入参考」浮层后再进入 W2。

---

### Stage 2（W2）：文件面板进阶 — 全项目搜索、多格式富预览、远端机器目录与聊天文件链接联动

**定位**：补齐文件面板剩余长尾但高频的生产力能力：跨文件搜索、非代码文件预览（Markdown/CSV/图片/视频/PDF/HTML/ZIP）、远端 Herdr 机器文件浏览，以及从聊天消息一键点击文件链接/HTML 链接打开右侧工作区并精准跳行。

- [ ] **依赖**：`W1`。
- [ ] **改动文件范围**：
  - `packages/herdr-bridge/src/workspace-routes.ts`（新增 `/search`、`/file-raw`、`/zip-list`、`/zip-entry`）
  - `apps/desktop/ui/features/herdr/dock/HerdrProjectSearchDialog.tsx`（新建：`⌘⇧F` 全项目搜索弹窗，支持大小写/全词/正则、150ms 防抖、点击跳文件行并 1.5s 高亮闪烁）
  - `apps/desktop/ui/features/herdr/dock/HerdrRichPreview.tsx`（新建：Markdown `Preview | Code` + `Edit/Save (⌘S)` + Outline 大纲；CSV/TSV 表格与编辑；复用 [FileViewer.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/components/FileViewer.tsx) 渲染图片缩放/音视频；HTML 标题栏一键在内置 Browser 打开；ZIP 内部目录与二级预览；PDF 通过 WebView + 轻量化本地 PDF 预览页懒渲染）
  - `apps/desktop/ui/features/herdr/dock/HerdrDockFiles.tsx`（接入远端机器分支：当 `pane.machine_id` 非本机时，自动切走已同步的 `/api/herdr/machine/list` 与 `/api/herdr/machine/read` 懒加载只读预览）
  - `apps/desktop/ui/features/herdr/HerdrChatView.tsx` & `apps/desktop/ui/components/MarkdownLinks.tsx`（点击消息中工作区文件路径/带 `#L10` 或 `:10` 行号链接/外部路径 → 触发 `dispatchHerdrDockIntent({ kind: "openFile", ... })` 折叠树预览并跳行；`.html` 自动走 `openBrowser`）
  - `apps/desktop/tests/herdr-dock-files-advanced.test.tsx`（新建）
- [ ] **核心改动**：
  1. `⌘⇧F` 全项目内容搜索（上限 2000 命中，跳过 >1MB/二进制/忽略目录），结果按文件分组，点击直达目标文件与行号并闪烁高亮 1.5s。
  2. 多格式预览：Markdown 复用 NSH `TextView`（排版/源码/就地编辑保存 + 大纲导航）；图片/视频直接复用现有 `FileViewer`；CSV/TSV 原生表格；HTML 一键交 Browser 渲染；ZIP 列出包内树并可点开代码/图片；PDF 懒渲染分页与页码记忆。
  3. 远端 Herdr 机器文件浏览（释放仓库已有的 `machine-files.ts`）。
  4. 打通聊天消息 → 右侧工作区：规范化越界 `..` 路径（对标 Alma `c1_art_dockpath.go`，支持 `External` 外部文件徽章），点击文件链接自动展开 Dock、折叠树并跳至指定行号。
- [ ] **可见结果**：聊天里 Agent 提到 `src/foo.ts:128` 或生成了 `report.md` / `chart.png` / `demo.html`，点击即可在右侧直接渲染或精准跳行；`⌘⇧F` 可秒搜整个仓库。
- [ ] **验证 — 单元**：覆盖路径解析（`#L10-L20`、`:10`、`~/`、`../` 越界归一化）、搜索结果过滤/截断、Markdown/CSV 编辑保存、远端机器分支路由。
- [ ] **验证 — 实测（原生 GTK）**：在隔离实例中：点击聊天中的 `code.ts:50` 链接跳右侧并高亮行 → 打开 `README.md` 切换排版/编辑并 `⌘S` 保存 → 打开 `.png` 缩放 → 按 `⌘⇧F` 搜关键词跳转；附原生 GTK 截图。
- [ ] **验证 — 性能**：
  - 指标：中型仓库（~3000 源码文件）全项目搜索响应耗时 & 200KB Markdown 预览滚动帧耗时。
  - 基线：改动前无此功能（记录后端单次全仓扫描耗时基线）。
  - 通过标准：关键词搜索首结果返回 `< 250ms`（失败阈值 `> 800ms`）；200KB Markdown 滚动 P90 `< 16.7ms`（失败阈值 `> 30ms`）。
- [ ] **交互审核卡点**：确认 Markdown/图片/搜索与聊天点击联动体验后进入 W3。

---

### Stage 3（W3）：终端面板底层重构 — 实时 PTY 字节流、高性能渲染与多标签交互

**定位**：彻底根治 DeepBot 终端（含侧边终端与主区终端）的高延迟、高输出卡顿、无真 scrollback 和关标签泄漏进程问题，在底层性能与日常交互上全面达到 Alma 标杆（并补齐 Alma 未实现的终端内搜索 `Ctrl+F`）。

- [ ] **依赖**：`W0`（可与 `W2` 并行；共享 `HerdrTerminalView.tsx` 与 `HerdrDockTerminal.tsx`）。
- [ ] **改动文件范围**：
  - **后端（`packages/herdr-bridge`）**：
    - `packages/herdr-bridge/package.json`（新增纯 JS 零 C++ 依赖：`@xterm/addon-canvas`、`@xterm/addon-webgl`、`@xterm/addon-web-links`、`@xterm/addon-search`、`@xterm/addon-unicode11`）
    - `packages/herdr-bridge/src/terminal-pty.ts`（新建：在 `HerdrCoreClient` 之上封装 `attachPtyStream(terminal, { cols, rows, history })` 全双工二进制帧流，含 `FRAME_DATA` 双向直传、`FRAME_CREDIT` 滑动窗口背压、`FRAME_RESIZE`、异常重连与非 `herdr-core` 回退适配器）
    - `packages/herdr-bridge/src/server.ts`（新增 `WS /ws/herdr/pty` 路由 + `GET /api/herdr/terminal/fg` 前台进程查询 + `POST /api/herdr/terminal/close` 彻底关闭清理）
    - `packages/herdr-bridge/src/xterm-client.ts`（重写：双协议支持 `/ws/herdr/pty` 原始流与 `/ws/herdr/screen` 降级；加载 WebGL→Canvas→DOM 自动降级渲染器 + `Unicode11Addon` + `WebLinksAddon` + `SearchAddon`；rAF 帧合并写入与背压 pause/resume；DPR 整数行高对齐防条纹；WCAG ≥ 3.0 对比度保护；完整按键与 Bracketed Paste；通过 `window.nsh.postMessage` 向宿主上报链接点击、选区「引用到对话」、标题变化与搜索状态）
    - `packages/herdr-bridge/build.mjs`（构建更新 `generated-terminal-assets.ts`）
    - `packages/herdr-bridge/tests/terminal-pty.test.ts`（新建：二进制帧编解码、credit 背压流控、高吞吐压测、关闭清理测试）
  - **前端（`apps/desktop`）**：
    - `apps/desktop/ui/features/herdr/dock/HerdrDockTerminal.tsx`（重构：内部多标签栏——当前 Herdr Agent 终端置顶不可关闭 + `+` 新建多个本地/同工作区 shell 标签 + 标签重命名 + 前台进程检查关闭二次确认 + 切换隐藏保活 + 顶部轻量工具栏：搜索、清屏、字号 `+/-`、引用选区到对话、快捷按键）
    - `apps/desktop/ui/features/herdr/HerdrTerminalView.tsx`（主区终端同步接入同一增强版终端内核与 `onMessage` 桥接，避免两套终端体验割裂）
    - `apps/desktop/ui/state/herdr-dock.ts`（终端子标签状态、关闭时发 `terminal/close` 回收进程、跟随 pane 关闭清理孤儿 shell）
    - `apps/desktop/tests/herdr-dock-terminal.test.tsx`（新建）
- [ ] **核心改动**：
  1. **全双工 PTY 字节流协议（`/ws/herdr/pty`）**：
     - 建连时一次 `terminal.attach(cols, rows, history: 5000, observe: false)`，拿到 `channel` 后保持长连接；
     - 下行：`herdr-core` 吐出的 `FRAME_DATA` 原始 PTY 字节经 16ms/64KB 批处理合并为二进制 WS 帧直写 `term.write(chunk, cb)`，仅在 xterm 消化完成回调触发后才回发 `FRAME_CREDIT`，实现端到端反压（绝不卡死 WebView 主线程，也不丢字节）；
     - 上行：终端按键/粘贴字节直接经同一条 WS 发送 `FRAME_DATA`（不再每次敲键新建 HTTP + Unix Socket！），窗口尺寸变化经 60ms 防抖发 `FRAME_RESIZE`（Dock 开关动画期间暂停发 resize 防 SIGWINCH 风暴）。
     - 兼容降级：若连接的是不支持二进制帧流的旧版 herdr，自动回退 `/ws/herdr/screen`。
  2. **渲染与视觉性能**：
     - 渲染器优先尝试 `WebglAddon`（失败或 context lost 时无缝降级 `CanvasAddon`，再降级 DOM），启用 `Unicode11Addon`（准确计算中文/Emoji 双宽字符），`scrollback: 10000` 真正生效；
     - 落实 Alma PM-338 教训：行高按 `window.devicePixelRatio` 取整至设备整数像素，杜绝 125%/150% 缩放行间条纹；
     - 落实 Alma `term_contrast.go`：浅色 DeepBot 主题下自动校验 ANSI 前景/背景对比度 ≥ 3.0（修正亮色模式下黄/青/白字看不清的问题）。
  3. **多标签与生命周期**：
     - 侧边 Terminal 面板自带紧凑子标签栏：Herdr 聊天会话下首标签固定为当前 Agent 终端（只读/可交互，不可误关），点击 `+` 继承当前 `cwd` 新建独立 shell；
     - 切其他面板或收起 Dock 全部保活；关闭标签前查前台进程，空闲 shell 直接关并 `kill` 回收进程，正在运行命令（如 `vim`/`cargo`/`pnpm`）弹出确认框告知进程名；
     - 对应 Herdr pane 被关闭后，后台自动清理孤儿侧边 shell。
  4. **开发级交互补齐**：
     - `Ctrl+C`（Linux/Win 有选区复制、无选区发 `^C`）、`Ctrl+Shift+C/V`、Bracketed Paste；
     - URL 与 `path:line` 文件路径悬停下划线点击（URL 若为本地端口/远端回环可进内置 Browser，文件路径直接 `openFile` 进右侧 Files 并跳行！）；
     - 选区右键/按钮「引用到对话」（无选区时截取当前可见屏最多 200 行）直接填充 `herdrReplyQuote`；
     - 内置终端搜索栏（`Ctrl+Shift+F` / 工具栏搜索图标，基于 `SearchAddon`）；
     - `Ctrl+L` 内层优先拦截清屏；Alt-screen 下鼠标滚轮转方向键；IME 中文输入法防重复提交。
- [ ] **可见结果**：在侧边或主终端输入命令回显接近原生终端手感；跑 `pnpm test` / `seq 1 50000` 大量输出时帧率丝滑不卡顿且可自由上翻 10,000 行历史；多标签秒切不掉线；点击报错路径直接跳右侧代码行；选区一键引用到对话。
- [ ] **验证 — 单元**：`terminal-pty.test.ts` 与 `herdr-dock-terminal.test.tsx` 覆盖帧编解码、credit 背压、高吞吐写入、多标签生命周期、前台进程关闭确认、链接/引用桥接消息。
- [ ] **验证 — 实测（原生 GTK）**：在隔离实例中：
  1. 新建 2 个侧边终端标签，在标签 1 跑 `seq 1 20000`，验证流畅滚完且能上滑看历史，切换去 Files 再切回终端进程与输出完整保留；
  2. 在标签 2 跑 `sleep 60`，点关闭验证弹出前台进程确认框，确认后核实进程已回收；
  3. 输出一段带文件路径和普通日志，点路径跳 Files，选区点「引用到对话」进 Composer；
  附改前/改后原生 GTK 截图。
- [ ] **验证 — 性能（Explain the Number）**：
  - 指标 1：**单键输入到回显端到端延迟（P50 / P95）**（注入测试脚本向终端发送 50 次单字符并记录 `onData` 到终端首字节回显时间）。
    - 基线（改动前先实测）：受 280ms 轮询 + 20ms nudge + 每键重连 socket 限制，预期 P50 ~40–120ms、P95 >200ms。
    - 目标：P50 `< 15ms`，P95 `< 30ms`（失败阈值：P95 `> 60ms`）。
  - 指标 2：**高输出吞吐压测**（执行 `yes | head -n 50000` 或输出 5MB ANSI 彩色日志）。
    - 基线（改动前先实测）：记录耗时、丢帧情况与结束时 scrollback 可回溯行数（预期仅 ~30 行可见屏）。
    - 目标：全量消化不阻塞 UI 主线程（WebView rAF 间隔 P95 `< 33ms`）、无 OOM、结束后保留完整 10,000 行 scrollback（失败阈值：UI 冻结 `> 500ms` 或 scrollback 丢失）。
- [ ] **交互审核卡点**：由操作者实机敲命令、跑大输出并确认多标签与关闭交互后进入 W4。

---

### Stage 4（W4）：变更与 Git 面板升级 — 原生虚拟化 DiffView、完整工作流与 Diff 引用

**定位**：彻底释放仓库里已同步的 `gitService.ts` 与 NSH 原生 `DiffView` 的威力，将极简的 Changes 面板升级为包含「Git 工作流（分支/暂存/撤销/提交/远程同步/Stash/历史/冲突）+ AI 本轮变更视图 + 高性能 Unified/Split 词级高亮 Diff + 选行引用回对话」的完整代码审查工作台。

- [ ] **依赖**：`W1`（复用选区「引用选中内容 / 加入参考」回填对话通道）。
- [ ] **改动文件范围**：
  - **后端（`packages/herdr-bridge`）**：
    - `packages/herdr-bridge/src/workspace-routes.ts`（补齐 `gitService.ts` 路由：`diff-stats`、`log`、`commit-detail`、`branches`、`checkout`、`branch-create`、`branch-delete`、`fetch`、`pull`、`push`、`stash*`、`discard-all`、`init`、`conflicts`、`rebase*`；新增 `/api/herdr/workspace/git/file-versions` 返回单文件 `oldValue`/`newValue` 供 `DiffView` 启用完整上下文展开与词级 diff）
    - `packages/herdr-bridge/tests/workspace-git.test.ts`（新建）
  - **前端（`apps/desktop`）**：
    - `apps/desktop/types/nsh-base.d.ts`（转发 `DiffView` 的 `testID`）
    - `apps/desktop/ui/features/herdr/dock/HerdrDockChanges.tsx`（重构为顶部分支同步栏 + 子模式切换 `工作区 Git | 本轮 AI 改动` + 文件列表 / Diff 详情视图）
    - `apps/desktop/ui/features/herdr/dock/HerdrDiffViewer.tsx`（新建：基于 NSH 原生 `DiffView`，支持 Unified/Split 切换、语法高亮、行内词级差异、未变更上下文按需展开、Hunk 上下跳转、`>2000` 行大 Diff 折叠保护、选行 `onLineSelectionChange` + `renderAddAnnotation` 挂载「引用选中内容」「加入参考」回填对话）
    - `apps/desktop/ui/features/herdr/dock/HerdrGitBranchPopover.tsx`（新建：`⌘⇧G` 可直达的本地/远端分支搜索、切换、新建、删除 Popover）
    - `apps/desktop/ui/features/herdr/dock/HerdrGitSections.tsx`（新建：Commit 输入框 + `⌘↵` 提交、Conflicts/Staged/Unstaged 三态复选框分组、单文件 Discard 二次确认、点击跳原文件、Stash 折叠区、Commit 历史分页与 Commit Detail 视图、Rebase 冲突处理区）
    - `apps/desktop/ui/features/herdr/dock/HerdrAiChangesView.tsx`（新建：从当前 `herdrChat().items` 聚合本轮 AI `Edit`/`Write` 修改的文件、操作计数、`+add/-del` 与按 Code/Tests/Docs/Generated 分类统计，对标 Alma `artifacts_diff.go` & `ux62_change_kinds.go`）
    - `apps/desktop/tests/herdr-dock-changes.test.tsx`（新建）
- [ ] **核心改动**：
  1. **原生 `DiffView` 全面接管差异渲染**：
     - 文本文件拉取 `oldValue`/`newValue`（超过 2MB 或二进制降级 `patch` / 提示），直接获得 Rust `imara-diff` 虚拟滚动、语法高亮、行内词级 diff、Unified/Split 一键切换、折叠上下文展开（`expand(gap, dir, 20)`）和 `上一处/下一处 Hunk` 跳转。
     - **Diff 选行回填对话**：利用 `onLineSelectionChange` + `renderAddAnnotation`，选中单行/多行 Diff 后弹出「引用选中内容」「加入参考」（纯新增/上下文去前缀取新行号，含删除行保留 `+/-` 标记，精确对齐 Alma `dq_diffquote.go`）。
  2. **完整 Git 工作流（零重复造轮子，直连 `gitService.ts`）**：
     - 顶栏：分支选择 Popover（搜索过滤/切换/新建/删除）+ `↑Ahead ↓Behind` + Fetch / Pull / Push；非 Git 目录提供一键 `初始化 Git 仓库`（自动补齐 `.gitignore`）。
     - 变更列表：Conflicts / Staged / Unstaged 分组 + 三态分组复选框 + 文件名与淡色目录拆分 + 单文件暂存/撤回/Discard（带确认弹窗，支持删除 untracked）+ 右键菜单（打开原文件到 Files、复制相对/绝对路径）。
     - 折叠区：Stashes（新建/Pop/Drop）+ Commit 历史（初始 10 条 + 加载更多，点击看 Commit Detail 与按文件跳转 Diff）+ Rebase 进行中冲突解决条（选择保留己方/对方/继续/中止）。
  3. **AI 本轮变更子视图**：按文件聚合当前对话 AI 工具修改，展示分类变更统计（Code/Tests/Docs/Generated）并支持直接点开 Diff 或跳原文件。
  4. **自动刷新**：订阅 `/ws/herdr/workspace` 的变更事件做 500ms 防抖刷新（Changes 面板打开时 5s 兜底轮询，关闭时不空轮询）。
- [ ] **可见结果**：审查 Agent 代码改动支持 Split/Unified 语法高亮词级 Diff，拖选几行 Diff 一键引用回对话让 Agent 修正；无需切终端即可完成切分支、暂存、撤销、提交、Stash、看历史和 Pull/Push。
- [ ] **验证 — 单元**：`workspace-git.test.ts` 与 `herdr-dock-changes.test.tsx` 覆盖新增全部 Git 路由、Diff 引用的纯新增 vs 含删除行格式化、AI 变更分类统计、三态勾选逻辑。
- [ ] **验证 — 实测（原生 GTK）**：隔离临时 Git 仓库内：
  1. 修改/新建/冲突文件 → 验证分组、三态全选、Discard 确认、切换 Unified/Split、展开上下文、选行引用回对话；
  2. 提交 Commit → 在 History 列表点开该 Commit 查看 Detail Diff；
  3. 测试 Stash Push/Pop 与新建/切换分支；
  附改前/改后原生 GTK 截图。
- [ ] **验证 — 性能（Explain the Number）**：
  - 构造包含 3,000 行改动的单文件 Diff 与 50 个文件的 Commit Diff。
  - 基线（改动前先实测）：记录现有 `HerdrDockChanges.tsx` 打开 3,000 行 Diff 的渲染耗时与滚动帧耗时。
  - 通过标准：3,000 行 Diff 打开首屏 `< 120ms`，滚动 P90 `< 16.7ms`（失败阈值：打开 `> 400ms` 或滚动 P90 `> 30ms`）。
- [ ] **交互审核卡点**：由操作者确认 Changes/Git 布局、Split/Unified Diff 与选行引用后进入 W5。

---

### Stage 5（W5）：浏览器面板升级 — 多标签后台休眠、历史补全、开发预览与 AI 元素拾取

**定位**：将单页简易 `<WebView>` 升级为“低内存、多标签、会预览、能指着页面跟 AI 对话”的开发辅助内嵌浏览器。

- [ ] **依赖**：`W0`（`W1` 完成后可复用引用/参考芯片；可与 `W4` 并行）。
- [ ] **改动文件范围**：
  - `packages/herdr-bridge/src/workspace-routes.ts`（新增 `/api/herdr/workspace/preview-html/*` 静态安全托管工作区 `.html` 及其相对静态资源；新增 `/api/herdr/workspace/detect-ports` 或前端从对话工具输出提取本机监听 `localhost:<port>`）
  - `apps/desktop/ui/features/herdr/dock/HerdrDockBrowser.tsx`（重构：内置子标签栏 + Pin 最多 16 个 + `⌘⇧T` 恢复关闭页 + 后台休眠管理；地址栏历史补全 300 条；开发端口自动发现推荐；Inspect 元素拾取开关；引用整页/选中文本）
  - `apps/desktop/ui/features/herdr/dock/browser-sleep.ts`（新建纯逻辑模块：后台 Tab 休眠策略——最多保活 3 个隐藏 Tab、20 分钟 TTL、音频/当前页豁免、崩溃防循环）
  - `apps/desktop/ui/features/herdr/dock/browser-inspect-script.ts`（新建注入脚本：通过 `WebView.injectJavaScript` + `window.nsh.postMessage` 实现页面选区监控、整页文本提取 ≤50k 字符、以及 Inspect Mode DOM 悬停高亮框 + 点选抓取 tag/id/class/outerHTML/匹配 CSS 规则/视口坐标）
  - `apps/desktop/tests/herdr-dock-browser.test.tsx`（新建）
- [ ] **核心改动**：
  1. **多标签与内存治理**：面板内多标签 + Pin（最多 16 个、不可误关）+ `⌘⇧T` 恢复关闭标签；实现与 Alma `bp_sleep.go` 同标准的后台休眠（每 5s 检查，最多保活 3 个隐藏 Tab 且 TTL 20 分钟，超出自动销毁 WebView 仅保留 URL/标题并在标签显示休眠图标，切回自动重载）。
  2. **智能地址栏与开发预览**：智能补全 `http://`（`localhost`/IP/非 443 端口）与 `https://`；本地 300 条访问历史下拉补全；空白页除了常用端口外，自动列出当前工作区检测到的 `.html` 入口文件与当前对话 Bash 日志里捕获的 `localhost:<port>` 服务。
  3. **页面 → 对话深度联动**：
     - **引用整页 / 选中文本**：通过 `onMessage` 获取选区或整页正文（≤50,000 字符），一键「加入参考」或「引用选中内容」回填 Composer。
     - **AI 元素拾取（Inspect Mode）**：开启后在网页上悬停高亮 DOM 元素，点击即可把元素标签、选择器、精简 `outerHTML`、计算样式与视口位置作为 `webElement` 芯片送入 Composer，让 Agent 精准改样式/修前端 Bug（注：受限 WebKitGTK 无原生区域裁图 API 时，先落地 DOM + 样式结构化拾取，区域截图作为后续 Rust 原生增强项）。
  4. **快捷键与鲁棒性**：`⌘L` 聚焦地址栏、`⌘R` 刷新、`⌘⇧T` 恢复标签；加载错误友好提示与重试；保留外部系统浏览器打开按钮。
- [ ] **可见结果**：可同时开多个开发预览标签且内存可控；聊天或文件面板点 `.html` 秒开预览；开启元素拾取点一下网页按钮即可让 Agent 精准修改对应组件。
- [ ] **验证 — 单元**：`herdr-dock-browser.test.tsx` 覆盖 URL 规范化、300 条历史去重裁剪、3-Tab/20min 休眠淘汰算法、静态 HTML 路径安全校验、Inspect payload 解析。
- [ ] **验证 — 实测（原生 GTK）**：隔离实例连本地测试 HTTP 页面：开 5 个标签切来切去验证休眠回收（最多 3 个隐藏存活）与切回恢复 → 开启 Inspect Mode 点击按钮验证 `webElement` 芯片进入 Composer → 从 Files 点 `index.html` 验证在 Browser 正常渲染；附改前/改后原生 GTK 截图。
- [ ] **验证 — 性能（Explain the Number）**：
  - 指标：连续打开 6 个不同本地测试页后，后台 WebContent 进程数与总 RSS 内存对比。
  - 基线（改动前先实测）：记录 6 个页面全部挂载时的总 RSS。
  - 通过标准：休眠生效后隐藏活 WebView 数量严格 `≤ 3`，RSS 较全挂载降低 `≥ 40%`（失败阈值：出现休眠未释放或超过 4 个常驻 WebView 实例）。
- [ ] **交互审核卡点**：确认多标签浏览器、休眠表现与元素拾取体验后进入 W6。

---

### Stage 6（W6，收官增强）：高频右侧面板补齐 — Outputs（交付物）与 Subagents（子智能体）

**定位**：补齐 Alma 右侧工作区中最具通用价值的另外两个面板，与 Herdr Phase 2 的子智能体能力形成完整闭环。

- [ ] **依赖**：`W2`（文件预览与跳转）、`W4`（变更聚合逻辑）以及 Herdr Phase 2（子智能体数据通道）。
- [ ] **改动文件范围**：
  - `apps/desktop/ui/features/herdr/dock/HerdrDockOutputs.tsx`（新建：按时间倒序汇总当前对话/子智能体产出的可读交付物——文档、网页、图片、图表、数据文件，过滤纯源码/配置文件，点击直开 Files/Browser 预览或加入参考）
  - `apps/desktop/ui/features/herdr/dock/HerdrDockSubagents.tsx`（新建：动态显隐——仅当当前对话存在子智能体调用时在 Dock 顶栏出现；展示子智能体状态/耗时/模型，点击查看详情或跳转对应 Outputs）
  - `apps/desktop/ui/features/herdr/dock/HerdrDockPanel.tsx`（挂载条件入口）
  - `apps/desktop/tests/herdr-dock-extras.test.tsx`（新建）
- [ ] **核心改动**：
  1. `Outputs` 面板：从当前对话工具调用中识别写入/生成的可读产物文件，支持类型筛选、点击直开预览、一键复制路径与加入参考。
  2. `Subagents` 面板：条件显隐（零打扰无子任务的普通会话），集中跟踪并发子智能体状态与产出。
- [ ] **可见结果**：跑多步/多智能体调研或文档生成任务时，右侧一目了然看到所有子任务进度与最终产物清单。
- [ ] **验证 — 单元**：覆盖交付物文件过滤规则（区分源码 vs 文档/媒体成品）、子智能体状态聚合与条件显隐逻辑。
- [ ] **验证 — 实测（原生 GTK）**：隔离实例构造含子智能体与 Markdown/HTML 产物的会话，验证 Subagents Tab 自动出现、点击产物直达预览；附原生 GTK 截图。
- [ ] **验证 — 性能**：`n/a: 纯轻量元数据列表（<200 项），复用现有会话内存状态，无额外 I/O 或高频轮询`。
- [ ] **交互审核卡点**：最终整体回归 `pnpm --silent verify quick --all`，请操作者整体审阅后结束全系列改造。

---

## 6. 尚未被证明的技术前提与开工前 5 分钟核验清单

为防止实施阶段撞墙，以下 5 个关键底层前提在只读阶段属于**基于类型定义与源码的推断**，**必须在对应阶段开工前先跑一次性最小验证（按 `ccs-mode/playbooks/prototype.md`）确认**：

1. **NSH `Editor.rangeBounds()` 在 Linux GTK4 下的坐标基准与选区拖拽回调时机（影响 W1）**
   - 核实内容：`Editor` 在 GTK4 上拖选文本时，`onSelectionChange` 是拖拽过程中持续触发还是松手触发，以及 `rangeBounds()` 返回的 `EditorBounds` 是否直接对齐 `<Overlay anchor={...} />` 的窗口坐标（需防拖拽中提前弹窗遮挡选区，可用 120ms 防抖或指针抬起配合）。
2. **NSH GTK4 `<WebView>` 隐藏保活方式（影响 W0 / W3 / W5）**
   - 核实内容：在 NSH GTK4 中，使用 `visibility: "hidden"` + 绝对定位零交互 vs `display: "none"` 隐藏 `<WebView>` 时，底层 `WebKitWebView` 是否保持存活不重载、且不会在隐藏态拦截鼠标滚轮或键盘焦点。
3. **WebKitGTK 中 `@xterm/addon-webgl` 与 `@xterm/addon-canvas` 的实际可用性（影响 W3）**
   - 核实内容：本机 Linux WebKitGTK 在软件/硬件合成下启用 `WebglAddon` 是否有上下文限制或字体模糊；验证 `WebglAddon → CanvasAddon → DOM` 自动回退链路与高输出吞吐真实帧率。
4. **`herdr-core` `terminal.attach` 对多客户端同时 attach 时的尺寸协商与 `history` 上限（影响 W3）**
   - 核实内容：验证 `packages/herdr-bridge` 长连接 `terminal.attach` 与同时打开外部 `hc attach` 时的 `FRAME_RESIZE` 互操作，以及 `history: 5000` 在大历史终端的首屏耗时和 `FRAME_CREDIT` 窗口大小（建议 64KB–256KB）。
5. **NSH `DiffView` 的 `renderAddAnnotation` 与 `onLineSelectionChange` 在 Linux GTK4 下的选区交互（影响 W4）**
   - 核实内容：确认 `DiffView` 是仅支持行号列拖选还是也支持代码区文本拖选，以及 Unified 与 Split 模式下 `selectedText()` 返回格式是否含行前缀，据此决定 Diff 引用浮层的精确锚点。

---

## 7. 总结：关键路径速查表

| 阶段 | 聚焦模块 | 核心底座升级 | 预计改动量级 | 与 Phase 2 关系 |
| --- | --- | --- | --- | --- |
| **W0** | Dock 容器地基 | 固定分区顶栏 + WebView 隐藏保活 + 宽度持久化 + Focus + `DockIntent` | 小（~5 文件） | 等 Phase 2 合入后启动 |
| **W1** | **文件面板核心** | NSH 原生 `Tree` + `ResizablePanelGroup` + `Editor`(Rust `syntect`/`ropey`) + 选区浮层「引用/加入参考」带行号 + `fs.watch` WS | 大（~11 文件） | 紧跟 W0 |
| **W2** | 文件面板进阶 | `⌘⇧F` 全项目搜索 + Markdown/CSV/图片/视频/PDF/ZIP 富预览 + 远端机器目录 + 聊天文件链接跳行 | 中（~7 文件） | 依赖 W1 |
| **W3** | **终端面板重构** | 直连 `herdr-core` `terminal.attach` 全双工 `/ws/herdr/pty` + credit 背压 + xterm WebGL/Canvas + 多标签保活与进程清理 + 链接/引用/搜索 | 大（~8 文件） | 依赖 W0（可与 W2 并行） |
| **W4** | **变更与 Git 面板** | NSH 原生 `DiffView`(Unified/Split/词级/虚拟化) + 选行引用 + 释放已有 `gitService.ts` 全套能力 + AI 本轮变更视图 | 中大（~8 文件） | 依赖 W1 |
| **W5** | **浏览器面板** | 多标签 + Pin + 3-Tab/20min 自动休眠 + 300 条历史 + HTML/端口预览 + `onMessage` AI DOM 元素拾取 | 中（~5 文件） | 依赖 W0（可与 W4 并行） |
| **W6** | Outputs & Subagents | 交付物成品面板 + 条件显示子智能体面板 | 小（~4 文件） | 依赖 W2 & W4 & Phase 2 |
