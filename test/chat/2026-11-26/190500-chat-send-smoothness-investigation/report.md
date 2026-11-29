# DeepBot 消息发送卡顿专项排查证据与索引

- **排查性质**：只读根因调查与隔离原生实测归档（未修改任何产品源码，未操作现用 `~/.deepbot` 与在线窗口；原始临时运行目录位于 `/var/tmp/deepbot-send-perf-20261126-183004`）。
- **证据归档根目录（绝对路径）**：`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation`
- **环境对照**：
  - 安装版：`/home/swj/.local/opt/DeepBot/1.0.0-20261126.053619/native/DeepBot` + `agent/src/main.ts`（NSH `0.4.0 e626a8d`，Node `v26.13.1`）
  - 工作区：`/home/swj/project/deepbot/packages/agent`（含当前 `multihost` / 回执并行修改）及 `/home/swj/project/deepbot/apps/desktop`（在独立拷贝下通过 `nsh test --trace` 于同版本 QuickJS 引擎拆解）
  - 显示与注入：隔离 `Xvfb`（`1280×800×24`）+ `GDK_BACKEND=x11` + `GSK_RENDERER=cairo`（并设 `gl` 对照）+ 本地 `mock-openai.mjs`（默认 `MOCK_DELAY_MS=450`）+ `XTest` 键鼠注入 + ~200 Hz `XGetImage` ROI 像素采集 + 透明 stdio 协议与后端阶段探针（统一对齐 `CLOCK_MONOTONIC`）。

---

## 一、计时起点与口径说明（重要）

不同指标采用**不同零点**，阅读下列 JSON 与报告数值时务必区分：

| 指标字段 | 计时起点（`t = 0`） | 计时终点 | 物理含义 |
| --- | --- | --- | --- |
| `t_input_clear` / `t_btn_reset` | **`t_trigger`**（发送操作触发时刻：Enter 为 `KeyPress`；Click 为 `ButtonRelease`） | 输入框恢复空白占位符 / 发送按钮变灰 | 用户按下回车或松开鼠标到输入框视觉清空耗时 |
| `t_proto_in_send` / `t_mutate_commit` / `t_proto_out_msg_snap` | **`t_trigger`** | Node 收到 / SQLite 提交 / 含用户消息的首份全量 `snapshot` 发出 | 发送触发到后端完成入库与回流时刻 |
| `t_bubble_first_paint` | **`t_trigger`** | 聊天气泡首次出现在底部右侧气泡区（像素检测） | **从触发发送到用户气泡首次可见的总耗时** |
| `t_typing_first_paint` / `t_user_phase_settle` | **`t_trigger`** | `pumpTask` 二次快照触发 `ThinkingIndicator`（`... 正在处理`）上屏并完成上栏列表二次布局滚动稳定 | **从触发发送到列表完成二次跳动并稳定的总耗时**（剔除 `PulsingDots` 透明度渐变帧，以 `ROI_CHAT_UPPER` 停止滚动位移为准） |
| `gap_clear_to_bubble` | **`t_input_clear`**（输入框清空时刻） | `t_bubble_first_paint` | 输入框先变空但气泡尚未出现的“死白空窗期” |
| `gap_snap_to_bubble` | **`t_proto_out_msg_snap`**（首份 `snapshot` 出站） | `t_bubble_first_paint` | 前端从管道读入快照、QuickJS 解析校验与布局绘制耗时 |
| `gap_msg_to_typing_snap` | **`t_proto_out_msg_snap`**（首份消息快照出站） | `t_proto_out_typing_snap`（`typing: true` 快照出站） | 后端两次快照之间的空窗（等待 `pumpTask` `350 ms` 轮询触发） |
| `gap_bubble_to_typing_paint` | **`t_bubble_first_paint`**（用户气泡首次上屏时刻） | `t_typing_first_paint`（`ThinkingIndicator` 首次上屏引发二次跳动） | **气泡已经出现之后，间隔多久发生第二次列表上跳** |

> **起点差异示例对照**（均取暖态 Enter `p50`）：
> - `short-normal`：`t_bubble_first_paint = 30.11 ms`，`t_typing_first_paint`（起点 `t_trigger`）`= 228.17 ms`；而以气泡首绘为起点的 `gap_bubble_to_typing_paint = 200.89 ms`（min `140.25` – max `221.88 ms`）。
> - `heavy-2mb`：`t_bubble_first_paint = 127.97 ms`，`t_typing_first_paint`（起点 `t_trigger`）`= 274.34 ms`；而以气泡首绘为起点的 `gap_bubble_to_typing_paint = 147.87 ms`（min `108.51` – max `171.88 ms`）。由于重账本把气泡首绘本身向后推迟了约 `98 ms`，吞掉了部分 `pumpTask`（`350 ms`）等待期，因此“气泡出现后到二次跳动”的间隔看似更短，但“从发送触发到列表稳定”的总时长实际更慢（`274.34 ms` vs `228.17 ms`）。

---

## 二、已证实结果摘要（均源自归档 JSON 与日志）

- **短会话暖态（`short-normal`，`n=10`）**：
  - Enter：`t_input_clear` p50 `7.19 ms`，`t_bubble_first_paint` p50 `30.11 ms`（max `38.62 ms`），存在 `gap_clear_to_bubble` p50 `17.81 ms`（max `26.80 ms`）空白期；随后在 `t_user_phase_settle` p50 `228.17 ms`（max `247.14 ms`）因 `pumpTask` 二次快照（`gap_bubble_to_typing_paint` p50 `200.89 ms`）发生列表二次跳动。
  - Click：`t_input_clear` p50 `22.20 ms`，`t_bubble_first_paint` p50 `20.42 ms`（max `41.96 ms`），`t_user_phase_settle` p50 `215.08 ms`（max `228.37 ms`），`gap_bubble_to_typing_paint` p50 `192.23 ms`。
- **历史消息 vs 重事项非消息账本**：
  - `long-history-3000`（3000 条消息，已启用分页裁剪）：快照仅 `15.5 KB`（Enter p50），`t_bubble_first_paint` p50 `29.25 ms`（Enter）/ `22.42 ms`（Click），未退化。
  - 随 `works` / `assignments` / `attentions` / `artifacts` 增长：`heavy-200k`（50 works，`277 KB`）-> `heavy-800k`（200 works，`1.04 MB`）-> `heavy-2mb`（500 works，`2.55 MB`），安装版 Enter 气泡首绘从 `38.64 ms` -> `63.93 ms` -> **`127.97 ms`（max `151.13 ms`）**，`gap_clear_to_bubble` 扩至 **`119.81 ms`（max `122.55 ms`）**，`t_user_phase_settle` 扩至 **`274.34 ms`（max `299.85 ms`）**。
  - 工作区后端在 `heavy-2mb` 下另因 `resolveCommandOwner` 前置读取与全量过滤（含 `O(N²)` `artifacts`/`works` 检查）多耗 `4.3–6.8 ms` 路由及出现 SQLite 尾延迟（`sqliteCommitMs` max `155.80 ms`），Click `t_bubble_first_paint` p50 达 **`146.52 ms`（max `336.61 ms`）**，`gap_clear_to_bubble` p50 **`129.74 ms`（max `313.15 ms`）**。
- **连续输入（清空丢失竞态 `text_input.rs` `count < input.count.get()`）**：
  - `short-normal` Click+`0 ms` 复现旧草稿未清空，残留拼成 `"base msg delay 0NEXT"`；`heavy-2mb` 下 10 轮中 4 轮失败（Enter+`25 ms` / Enter+`50 ms` / Click+`0 ms` / Click+`10 ms`），且 Click+`10 ms` 把下一条首字 `'N'` 混入上一条消息发出（`"base msg delay 10N"`），叠加键入把 `t_bubble_first_paint` 推至 `207.2–246.8 ms`。
- **发图（`2.5 MB` PNG，`4.33 MB` base64 IPC）**：`t_proto_in_send` `18.85–25.65 ms`，`saveImgMs` `106.49–161.56 ms`，`t_mutate_commit` `144.60–203.74 ms`，气泡白框出现于 `151.48–242.27 ms`，但输入框与缩略图因 `isBusy` 持续锁死直至 `t_composer_unlock = 178.00–272.93 ms` 才清空塌缩。
- **QuickJS 与无头提交拆解**：`heavy-2mb` 下单次快照仅纯 QuickJS `JSON.parse`（`7.054 ms`）+ `isAgentMessage`（`12.418 ms`，其中 `assignments` 占 `5.718 ms`、`works` `3.399 ms`）+ 信号/未读序列化（`0.624 ms`）就消耗 **`20.096 ms`**；`nsh test --trace` 同时观察到每次全量快照均触发 `BotInfoPanel` 空态节点重建（`85–103` items）与 `ChatPane` 重复 `ScrollTo`。

---

## 三、已测出的对照/优化收益 vs 待实现建议

### 1. 已测出的对照/优化收益（有实测对照数据）
1. **消息历史分页（已上线基线）**：`long-history-3000`（3000 条消息）实测快照仅 `14.8–15.5 KB`（vs 无分页全量传递），`t_mutate_commit` p50 维持在 `6.07–7.40 ms`、`t_bubble_first_paint` p50 `22.42–29.25 ms`，说明消息体量本身已通过既有分页优化解决。
2. **增量 `thread.delta` 替代全量 `snapshot` 的已测收益**：
   - 在 `nsh test` 同版本 QuickJS 引擎微基准（`artifacts/qjs-breakdown-summary.json`）中，仅消息部分在 `isAgentMessage` 中只占 `0.602 ms`（相比整份 `2.55 MB` 快照的 `12.418 ms` 校验 + `7.054 ms` `JSON.parse` + `0.624 ms` 信号重算合计 **`20.096 ms`**，仅纯 JS 解析校验端单次即可省去 **`~19.5 ms`**）。
   - 在无头 `FixtureApp` 端到端提交对比（`headlessAppCommit`）中，同等 `heavy-2mb` 数据下推送 `thread.delta` 相比 `short` 的增量耗时仅为 **`+10.96 ms`**（`101.43 ms -> 112.39 ms`），而推送全量 `snapshot` 的增量耗时为 **`+66.74 ms`**（`101.60 ms -> 168.34 ms`），**实测单次节省约 `55.8 ms` 前端提交开销**。
3. **无跨机前置路由开销（安装版 vs 工作区实测对比）**：在 `heavy-2mb` 下，安装版未经过 `multihost.resolveCommandOwner` 的本地 `t_send_enter` 保持在 `~0.9–1.1 ms`，而工作区每次发送前置全量读取与过滤增加 `4.3–6.8 ms` 稳定开销。
4. **`Xvfb` 下 `gl` vs `cairo` 渲染器对照**：在无 DRI3 的隔离 `Xvfb` 中开启 `GSK_RENDERER=gl`（`step4-gl-heavy2mb.json`）相对 `cairo` 未测出显著收益（`gap_snap_to_bubble` p50 `58.13 ms` vs `61.09 ms`）。

### 2. 待实现建议（尚未改源码，端到端收益待实现后实测）
1. **P0 — `sendMessageCommand` 同事务置位 `typing`/`chatActivity`**：不再等待 `pumpTask` 350 ms 轮询二发全量快照，预计直接消除发消息后约 `130–220 ms`（`p50` `148–201 ms`）的列表二次跳动。
2. **P0 — 发送回流切到 `thread.delta` + 精简后端 `mutate()` 4 遍序列化 + 工作区 `botId -> hostId` 内存索引**：避免每条普通聊天消息对数百条历史 `works/assignments/attentions/artifacts` 反复做全量 `JSON.stringify`/`parse`、SQLite 整文档重写及 QuickJS 全量校验（实际端到端节省量待改后验证）。
3. **P1 — 文本乐观气泡 + 修复 `text_input.rs` 清空竞态**：发送时以 `requestId` 在前端先插入乐观气泡使 `gap_clear_to_bubble -> 0`，并调整 `text_input.rs:1338-1350` 在提交瞬间追加键入时仅清除已发送前缀或立即触发清空，避免保留旧草稿。
4. **P2 — 大图发送去 `isBusy` 整段锁定 + 清理前端伴随重渲染**：图片发送即时将缩略图转入乐观气泡并解锁输入框，同时消除 `ChatPane` 同帧重复 `scrollToEnd` 与 `BotInfoPanel` 空态节点重建。

---

## 四、归档文件索引（均含绝对路径）

### 1. 结构化数据产物（`artifacts/`）

| 类别 | 文件 | 绝对路径 |
| --- | --- | --- |
| 短会话暖态（安装版） | [artifacts/step2-installed-short-warm.json](artifacts/step2-installed-short-warm.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step2-installed-short-warm.json` |
| 短会话冷态（安装版） | [artifacts/step2-installed-short-cold.json](artifacts/step2-installed-short-cold.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step2-installed-short-cold.json` |
| 短会话对照（工作区后端） | [artifacts/step4-ws-short.json](artifacts/step4-ws-short.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step4-ws-short.json` |
| 长历史 3000 条分页验证 | [artifacts/step3-long-3000.json](artifacts/step3-long-3000.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step3-long-3000.json` |
| 重事项梯度 200 KB（50 works） | [artifacts/step3-heavy-200k.json](artifacts/step3-heavy-200k.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step3-heavy-200k.json` |
| 重事项梯度 800 KB（200 works） | [artifacts/step3-heavy-800k.json](artifacts/step3-heavy-800k.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step3-heavy-800k.json` |
| 重事项梯度 2 MB（500 works，安装版） | [artifacts/step3-heavy-2mb.json](artifacts/step3-heavy-2mb.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step3-heavy-2mb.json` |
| 重事项 2 MB 对照（工作区后端） | [artifacts/step4-ws-heavy2mb.json](artifacts/step4-ws-heavy2mb.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step4-ws-heavy2mb.json` |
| 后台并发冲突（`heavy-2mb`） | [artifacts/step3-contention-v2.json](artifacts/step3-contention-v2.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step3-contention-v2.json` |
| 渲染器 `GSK_RENDERER=gl` 对照 | [artifacts/step4-gl-heavy2mb.json](artifacts/step4-gl-heavy2mb.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step4-gl-heavy2mb.json` |
| 发送后立即键入（短会话） | [artifacts/step3-imm-short.json](artifacts/step3-imm-short.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step3-imm-short.json` |
| 发送后立即键入（重事项 2 MB） | [artifacts/step3-imm-heavy2mb.json](artifacts/step3-imm-heavy2mb.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step3-imm-heavy2mb.json` |
| 尾字后立刻 Click 防抖对照 | [artifacts/step3-click-debounce.json](artifacts/step3-click-debounce.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step3-click-debounce.json` |
| 多行文本对照 | [artifacts/step3-multiline.json](artifacts/step3-multiline.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step3-multiline.json` |
| 引用回复 & `200KB`/`2.5MB` 发图 | [artifacts/step3-edge-controls.json](artifacts/step3-edge-controls.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/step3-edge-controls.json` |
| QuickJS 拆解与无头提交对比汇总 | [artifacts/qjs-breakdown-summary.json](artifacts/qjs-breakdown-summary.json) | `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/artifacts/qjs-breakdown-summary.json` |

### 2. QuickJS `--trace` 摘要日志（`logs/`）

- [logs/qjs-trace-summary.log](logs/qjs-trace-summary.log) — `/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/logs/qjs-trace-summary.log`

### 3. 代表性逐帧截图（`screenshots/`）

| 场景序列 | 说明 | 文件及绝对路径 |
| --- | --- | --- |
| 短会话暖态 Enter（5 帧） | 展示发送前、`02-bubble` 用户气泡首绘，以及 `+198 ms` 后 `02b-typing` 插入 `... 正在处理` 导致顶部历史再被顶出视口的二次跳动 | `short-warm-enter-01-before.png`, `02-bubble.png`, `02b-typing.png`, `03-reply.png`, `04-settled.png`<br>`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/screenshots/short-warm-enter-02-bubble.png`<br>`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/screenshots/short-warm-enter-02b-typing.png` |
| 短会话暖态 Click（4 帧） | 同上对照点击发送 | `short-warm-click-01-before.png`, `02-bubble.png`, `02b-typing.png`, `04-settled.png`<br>`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/screenshots/short-warm-click-02-bubble.png`<br>`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/screenshots/short-warm-click-02b-typing.png` |
| 重事项 `heavy-2mb` Enter（4 帧） | 展示 500 事项卡片压境下 `~128 ms` 首绘与 `~274 ms` 二次跳动 | `heavy-2mb-enter-01-before.png`, `02-bubble.png`, `02b-typing.png`, `04-settled.png`<br>`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/screenshots/heavy-2mb-enter-02-bubble.png`<br>`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/screenshots/heavy-2mb-enter-02b-typing.png` |
| 短会话连续输入竞态（2 帧） | Click+`0 ms` 立即输入 `"NEXT"` 后残留 `"base msg delay 0NEXT"` | `imm-short-click-0ms-01-before.png`, `04-settled.png`<br>`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/screenshots/imm-short-click-0ms-04-settled.png` |
| 重事项 `heavy-2mb` 连续输入竞态（6 帧） | 含 Enter+`25 ms`（残留 `"base msg delay 25NEXT"`）、Click+`0 ms` 与 Click+`10 ms`（首字 `'N'` 混入且残留） | `imm-heavy2mb-enter-25ms-{01-before,02-bubble,02b-typing,04-settled}.png`, `imm-heavy2mb-click-0ms-04-settled.png`, `imm-heavy2mb-click-10ms-04-settled.png`<br>`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/screenshots/imm-heavy2mb-enter-25ms-04-settled.png`<br>`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/screenshots/imm-heavy2mb-click-10ms-04-settled.png` |
| `2.5 MB` 图片发送 Enter & Click（6 帧） | `02-bubble` 显示上方已先出现空白图框占位，而底部输入框仍因 `isBusy` 锁死并残留缩略图与文案，直到 `04-settled` 才收缩清空 | `img-2.5mb-enter-{00-pasted,02-bubble,04-settled}.png`, `img-2.5mb-click-{00-pasted,02-bubble,04-settled}.png`<br>`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/screenshots/img-2.5mb-enter-02-bubble.png`<br>`/home/swj/project/deepbot/test/chat/2026-11-26/190500-chat-send-smoothness-investigation/screenshots/img-2.5mb-enter-04-settled.png` |
