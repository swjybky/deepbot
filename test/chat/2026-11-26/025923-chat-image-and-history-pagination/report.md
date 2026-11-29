# 聊天本地图片加载优化、按 Bot 历史分页与长会话性能验证记录

- 时间与时区：2026-11-26 02:59 (-08:00)
- 验证人：Antigravity Agent
- 目标/触发条件：
  1. 排查并修复 DeepBot `1.0.0-20261126.003529` 聊天本地图片新发与历史读回加载慢或长期停在「正在加载图片」占位的问题（500 条合成会话 + 正常 `173 KB` 与接近上限 `5.04 MB` 本地图片）。
  2. 实现按 Bot 历史分页（`CHAT_RECENT_WINDOW = 40`、`CHAT_HISTORY_PAGE_SIZE = 40`）、顶部「加载更多」按需前插、跨页引用摘要后端预解析，并在短对话（20 条）、500 条与 3,000+ 条同会话持续聊天场景下确认处理/传输/渲染保持 `O(1)` 量级。
- 代码：Git SHA `4a5ac0b`，相关核心改动文件：
  - 后端/协议：[protocol.ts](../../../../packages/agent/src/protocol.ts)、[wire.ts](../../../../packages/agent/src/wire.ts)、[main.ts](../../../../packages/agent/src/main.ts)、[ledger.ts](../../../../packages/agent/src/work/ledger.ts)、[chat-images.ts](../../../../packages/agent/src/runtime/chat-images.ts)、[app.ts](../../../../packages/agent/src/runtime/app.ts)、[tools.ts](../../../../packages/agent/src/bot/tools.ts)、[api-policy.mjs](../../../../tools/control/api-policy.mjs)、[runtime.test.ts](../../../../packages/agent/tests/runtime.test.ts)
  - 桌面端/原生宿主：[sidecar.rs](../../../../apps/desktop/src/sidecar.rs)、[App.tsx](../../../../apps/desktop/App.tsx)、[agent.ts](../../../../apps/desktop/ui/services/agent.ts)、[types.ts](../../../../apps/desktop/ui/state/types.ts)、[chat-images.ts](../../../../apps/desktop/ui/state/chat-images.ts)、[history.ts](../../../../apps/desktop/ui/state/history.ts)、[bots.ts](../../../../apps/desktop/ui/state/bots.ts)、[runtime.ts](../../../../apps/desktop/ui/state/runtime.ts)、[MessageImage.tsx](../../../../apps/desktop/ui/features/chat/MessageImage.tsx)、[Composer.tsx](../../../../apps/desktop/ui/features/chat/Composer.tsx)、[ChatPane.tsx](../../../../apps/desktop/ui/features/chat/ChatPane.tsx)、[FixtureApp.tsx](../../../../apps/desktop/FixtureApp.tsx)、[shell.test.tsx](../../../../apps/desktop/tests/shell.test.tsx)
  - 规则与文档：[chat.md](../../../../references/features/chat.md)、[runtime.md](../../../../references/features/runtime.md)、[layout.md](../../../../design/layout.md)
- 环境：Linux x86_64，NSH 开发宿主（GTK4、`GDK_BACKEND=x11`、`GSK_RENDERER=cairo`、`GSETTINGS_BACKEND=memory`），私有 Xvfb `1440x900x24`，DeepBot 窗口 `1280x800`，X11 模拟工具 `xclip` + `xdotool`。
- 数据：全部运行于隔离 `/var/tmp` 目录（未触碰 `~/.deepbot` 或真实桌面）：
  - 修改前 500 条×2 Bot 合成库（`/var/tmp/deepbot-probe-madHjw`）；
  - 多规模对比隔离库（`artifacts/scale-bench.json`：`short-20`、`medium-500`、`large-3000`）+ 本机 Mock OpenAI 流式服务；
  - `verify` 官方隔离运行 `667f3ab3e3fb8503`（`artifacts/evidence-report.json`）；
  - `FixtureApp` 80 条消息拖拽选区/悬停/后台刷新 trace 用例。
- 参照：
  - 修改前测量数据：500 条×2 Bot 合成会话冷启动 `12.65–23.09 s`（`3,885` 节点 / `12,166` mount ops）、`52` 次 `message.image`（`33.90 MB` base64 JSON）、切换耗时 `1,109–1,239 ms`、6 字符输入退化至 `>6,000 ms`；
  - 并行需求 [优化聊天引用回复的显示样式](t3-thread://v2/34627e16-86eb-46bb-87fe-b564ceb2383d/mcp:launch:23d77f67727e2d59e5dbf5ac4318229ca17ab96275ac0ff152a99557002d9720) 保留既有右对齐浅色引用摘要与单行省略视觉行为，不新增点击跳转。
- 总结论：**通过（全部 9/9 代码与规则检查、2 个官方隔离原生 UI 场景、多规模后端/原生 GTK 实测及 18 张原生截图人工逐张复核均通过）**。

---

## 复现与根因结论

### 问题一：本地聊天图片显示慢 / 卡在「正在加载图片」

1. **全量历史携带 base64 + 无本地 `file://` 通道**：`message.image` 原先固定返回大体积 base64 `data:` URI；500 条×2 Bot 初始与往返切换共发送 **52 次请求、33.90 MB JSON**，且 NSH 在 JS 线程对 `ImageSource::inline()` 做 base64 解码与 SHA-256（实测单张 `1.6 MB` 图耗时 `57–64 ms`）。
2. **无前端有界缓存且切换清队列 + FIFO**：切到其他 Bot 再切回时重新发起全部 26 张历史图片请求（`863 ms` 消息 + `1,239 ms` 图片）；且发送中与历史图共享 FIFO 队列。
3. **损坏文件或坏图片无前置校验与回退/重试**：直接把无效字节传给 NSH 会污染内部失败缓存；且缺少「正在加载图片」→ 失败按钮「重试加载」→ `file://` 转 `data:` 回退闭环。
4. **sidecar 串行写队列阻塞图片读回**：`main.ts` 单一串行队列与 `app.ts` 在 `this.mutate` 提交锁内执行 `saveChatImages()`，导致 `5.04 MB` 上传（431–760 ms）与历史图片风暴阻塞后续读请求，同时 `sidecar.rs` UI 线程持有 stdin 锁。

**修复要点**：桌面原生启用 `delivery: "file"` + `resolveChatImageFile()`（SHA-256 校验、`stat` 与 32 字节魔数头检查），`main.ts` 将 `message.image`/`message.history` 拆至并发 6 的读通道，`saveChatImages` 先于 `mutate` 事务锁执行，`sidecar.rs` 改用独立 `deepbot-agent-stdin` 异步写线程；前端引入 `256 条 / 24 MiB` LRU 缓存、新发预览接管、最新优先队列（`MAX_CONCURRENT = 4`）、`<Image onError>` 的 `file:// -> data:` 自动回退以及「重试加载」。

### 问题二：按 Bot 历史分页与同会话持续聊多规模（短 / 500 / 3,000+）

1. **全量账本单文档读取/推送/挂载**：修改前 500 条×2 Bot 将 `1,002` 条消息全部存在单一 `deepbot.ledger`（`282,901 B`）；启动连续推送 `3` 份全量 `snapshot`（`847,290 B`）；GTK 启动一次性创建 **`3,885` 节点 / `12,166` mount ops**，阻塞 **`12.65–23.09 s`**；6 字符输入因整树 diff 退化到 **`>6,000 ms`**。
2. **数千条会话元数据与后台刷新膨胀**：`Ledger.requests` 若无界保留会在 3,000 条消息后残存 `3,001` 个键；同时全量重推会导致非当前字段引用变化并触发展示列表重 Diff。

**修复要点**：每会话 `deepbot.ledger` 仅保留最近 **`40`** 条活跃消息，旧历史启动自动迁移并按 **`40 条/页`** 拆分至 `deepbot.messages` 文档族（迁移前预回填跨页引用的 `replyText`）；`pruneLedgerRequests()` 保留 `review:*`、存活消息引用及最近 `512` 条 `requestId`；`publish()` 序号去重；前端维护按 Bot 分离的 `threadPages`（并捕获向上滚动阅读期间实时滚出的旧消息）、切换 Bot 取消待发图片队列并释放非当前未锁分页、`bots.ts` 对消息数组/衍生状态结构共享、`ChatPane` 在外层固定高度锚点还原滚动偏移。

---

## 修改前后实测对比

### 1. 本地图片链路对比（500 条×2 Bot 与多规模同会话内）

| 指标 | 修改前（500 条×2 Bot） | 修改后实测 |
| --- | --- | --- |
| 启动 + 往返切换图片请求数与体积 | `52` 次 / `33.90 MB` (`data:`) | **`2` 次 / `500 B`**（`file:///`，`-96.2%` 请求数；热切回 `xiaocai` **`0` 次重拉**） |
| 历史单张图片读回响应耗时/大小 | `~10 ms` / `2.04 MB` base64 JSON | **`0–1 ms`** / **`239–254 B`**（`file:///` 路径与鉴权校验） |
| 近上限 (`5.04 MB`) 上传并发图片读取 | 排队在写锁/串行队列后 | **并发读 `34–49 ms` 完成，早于上传 (`431–632 ms`) 返回** |
| 原生 GTK 新发本地图发送→上屏渲染 | 受全量重绘与编解码阻塞 | 常规 `173 KB` **`765 ms`**；接近上限 `5.04 MB`（真实 `xclip+Ctrl+V`）**`815 ms`** |
| 原生 GTK 冷重启后 4 张活跃图读回 | 全量重载易卡占位 | **`82 ms`** 内全部经 `file:///` 渲染就绪，`placeholdersRemaining: 0` |
| 损坏文件头错误态与点击恢复 | 可能卡占位或污染错误缓存 | 先拒绝并展示「重试加载」；修复文件后点击立即恢复原图（`retriesRemaining: 0`） |

### 2. SQLite、协议与同会话持续聊天（短 20 / 500 / 3,000+）

| 规模 | SQLite `deepbot.ledger` 变化 | 启动稳态 (`readyMs` / `snapshotBytes` / 活跃条数) | 原生 GTK 启动 | 原生输入 `输入响应测试` | 原生连发 2 轮（上屏 / Bot 回复） | 同会话 5 轮 backend 发送→快照 & 分页读取 |
| --- | --- | --- | --- | --- | --- | --- |
| **修改前 500×2 Bot** | `282,901 B` (1,002 msgs, 0 chunks) | 启动推 3× `282,427 B` (`847,290 B`) | `12.65–23.09 s` (`3,885` 节点) | `>6,000 ms` | — | `sendToSnapshotMs`: `64 / 501 / 760 ms` |
| **短对话 20 条** | `6,489 B` (20 live msgs) | `302 ms` / `6,165 B` / `20` | **`81 ms`** (`456` 节点, `firstFrame 42.8 ms`) | **`391 ms`** | `732·717 ms` / `1129·1070 ms` | `2–10 ms`；`pi-durable` entries growth 独立 |
| **中等 500×2 Bot** | **`282,901 -> 25,380 B (-91.0%)`** + `24` chunks (`258,534 B`) | `211 ms` / `24,724 B` / `80` (`40/Bot`) | **`83 ms`** (`591` 节点, `firstFrame 33.4 ms`) | **`391 ms`** | `725·721 ms` / `1470·1420 ms` | `3–6 ms`；12 页共 516 条，`0` 重复，平均 `0.42 ms/页` (`max 1 ms`) |
| **超长 3,000+ 条** | **`751,697 B (3,001 reqs) -> 29,576 B (-96.1%, 553 reqs)`** + `74` chunks (`642,717 B`, 最大块 `8,825 B`) | `197 ms` / `10,488 B` / `40` | **`81 ms`** (`575` 节点, `firstFrame 35.0 ms`) | **`392 ms`** | `727·714 ms` / `1152·1408 ms` | `3–6 ms`（4 轮快照共 ~`41.8 KB`）；75 页共 3,014 条，`0` 重复，平均 `0.33 ms/页` (`max 3 ms`) |

- **加载更多与多页挂载输入**：`e2e-loadmore` 在 500 条会话上连续点击 3 次顶部「加载更多」（`pageTimes: [341, 5269, 4990] ms`，含 `nsh test` 滚屏等待；trace 内核每次 `perf commit` 为 `16.3–18.8 ms`），`anchorVisibleAfterLoadMore: true`、`anchorCount0462: 1`（`0` 重复），在约 160 条消息挂载状态下打字耗时仍为 **`392 ms`**。
- **跨页引用摘要回归**：`medium-500` 的 `msg-xiaocai-0498`、以及 `large-3000` 的 `msg-xiaocai-2998` 引用第 6 条（`msg-xiaocai-0005`，含换行与中英文混排）均在未加载第 0 页时随近期快照/本页直接显示完整摘要，`MessageBubble.tsx` 视觉样式与行内引用外观保持原样。
- **后台刷新与拖拽选区稳定性（`FixtureApp` 80 条）**：X11 真实跨段拖选后先后注入 `work.updated`（revision 2/3）与完整 80 条 `snapshot` 重推：剪切板读出完整跨段选中文本（`对话稳定验证第一段：...\n长对话稳定验证第二段：...`），输入框草稿「草稿稳定检查」、跨页引用摘要「第 6 条历史原话 带换行摘要」与悬停回复/更多按钮全程保持不丢失；`traceSections` 显示 4 次后台事件仅更新了 `work` 进度（`creates: 2, deletes: 2`，`0` 条消息节点重建）。

### 3. 其它独立瓶颈记录（诚实列明）

1. 模型上下文存储 `entries`（500 条测末 `18` 行 / `3.99 MB`，3,000 条测末 `15` 行 / `2.29 MB`）刻意与 UI 历史分页解耦以保持模型上下文语义不变，不随 UI 分页裁剪。
2. 发送接近上限（`5.04 MB`）图片本身在 `saveChatImages` 内的缩放/编码与磁盘写入约耗时 `430–630 ms`；`nsh test` 自带的 `app.paste({ files: [5MB] })` 测试注入接口对 >4 MB 单次测试 RPC 帧会触发 `the host left`，真实 X11 `xclip + Ctrl+V` 路径无此问题。
3. 连续手动点击多页「加载更多」时为严格保住 X11 选中区与滚动锚点，已展开的旧页保持在 `ScrollView` 上方挂载；切走其他 Bot 时会自动卸载释放未锁定的历史分页，回到默认 40 条窗口。

---

## 代码检查

来自 `verify check --run 667f3ab3e3fb8503`（`artifacts/verify-check.json`）：

| 命令 / 范围 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `feature-map` (`shared`) | `0` / 11 页 47 入口 (`21 ms`) | passed | [map-check.log](logs/map-check.log) |
| `source-rules` (`shared`) | `0` / 24 条规则 (`580 ms`) | passed | [source-rules.log](logs/source-rules.log) |
| `rules-tests` (`shared`) | `0` / 3/3 (`1,220 ms`, 0 skipped) | passed | [rules-test.log](logs/rules-test.log) |
| `agent-types` (`agent`) | `0` / 0 diagnostics (`1,779 ms`) | passed | [agent-types.log](logs/agent-types.log) |
| `agent-tests` (`agent`) | `0` / 122/122 (`17,451 ms`, 0 skipped) | passed | [agent-test.log](logs/agent-test.log) |
| `desktop-clippy` (`ui`) | `0` / 0 warnings (`170 ms`) | passed | [ui-clippy.log](logs/ui-clippy.log) |
| `desktop-types` (`ui`) | `0` / 0 diagnostics (`955 ms`) | passed | [ui-types.log](logs/ui-types.log) |
| `desktop-tests` (`ui`) | `0` / 110/110 (`164,097 ms`, 0 skipped) | passed | [ui-test.log](logs/ui-test.log) |
| `control-tests` (`control`) | `0` / 15/15 (`14,389 ms`, 0 skipped) | passed | [control-test.log](logs/control-test.log) |

unknown class 检查：`verify` 全量样式/组件校验随 `ui-test` 通过。

---

## 原生截图与人工复核

全部 **18** 张原生 GTK 截图（12 张专项端到端及压测截图 + 6 张 `verify ui run --target native` 截图）均已逐张用图像工具打开核对，并保存了官方视觉复核结果（`status: "passed"`、`visualStatus: "passed"`、`fresh: true`）：

| 检查项 | 截图文件 | 实看结果 | 结论 |
| --- | --- | --- | --- |
| 500 条冷启动分页 + 图片 + 跨页引用 | [01-startup-paginated-500.png](screenshots/01-startup-paginated-500.png) | 仅展示最近窗口至第 500 条、`near limit test` 图清晰、右对齐引用框正常 | passed |
| 3,000+ 条冷启动分页 + 跨页引用 | [02-startup-paginated-3000.png](screenshots/02-startup-paginated-3000.png) | 首屏流畅定位至第 3000 条，`msg-xiaocai-2998` 上方「第 6 条历史原话」摘要完好 | passed |
| 冷切换 `另一个助手` 与热切回 `小菜` | [03-switch-other.png](screenshots/03-switch-other.png) · [04-return-xiaocai-hot.png](screenshots/04-return-xiaocai-hot.png) | 独立分页不串页，切回 `小菜` 命中前端 LRU 缓存且 0 次重复图片 IPC | passed |
| 顶部「加载更多」触发与前插锚点 | [05-load-more-before.png](screenshots/05-load-more-before.png) · [06-load-more-after.png](screenshots/06-load-more-after.png) | `05` 顶部按钮位于第 463 条之上；`06` 连续加载后滚动条上缩、锚定在第 382–388 条且无跳底/重复 | passed |
| X11 粘贴/发送常规及近上限本地图与重启读回 | [07-image-sent-and-replied.png](screenshots/07-image-sent-and-replied.png) · [08-image-restart-readback.png](screenshots/08-image-restart-readback.png) | 发送与冷重启读回后两张实图均完整渲染、Bot 已回复，0 占位残留 | passed |
| 坏图「重试加载」错误态与修复后恢复 | [09-image-error-retry-before.png](screenshots/09-image-error-retry-before.png) · [10-image-error-retry-recovered.png](screenshots/10-image-error-retry-recovered.png) | `09` 清晰显示白色降级卡片及「重试加载」；`10` 点击后就地恢复实图显示 | passed |
| 长对话跨段拖选、悬停与后台刷新定格 | [11a-before-drag.png](screenshots/11a-before-drag.png) · [11-selection-hover-refresh.png](screenshots/11-selection-hover-refresh.png) | `work.updated` 与 80 条快照重推期间蓝色跨段高亮、悬停操作图标、「草稿稳定检查」与引用摘要完全保真 | passed |
| 官方原生 `chat-send` / `chat-composer` 场景 | `native-chat-send-*.png`、`native-chat-composer-*.png` | 布局、换行、限高、发送清空与回复气泡均符合规范 | passed |

是否实际打开原图：是（全部 18 张均已打开核对）。截图尺寸与环境是否一致：是（均在私有 Xvfb 下的原生 GTK `1280x800` 窗口生成）。
