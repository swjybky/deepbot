# 聊天消息发送卡顿、竞态与大图阻塞修复验证报告

- **任务目标**：对照前置排查报告 [190500-chat-send-smoothness-investigation](../190500-chat-send-smoothness-investigation/report.md)，修复已定位的四个消息发送卡顿与竞态问题，并在隔离原生 X11 基准与官方 `verify` 原生回归套下复测验证。
- **日期 / 提交基准**：`2026-11-26` / 基于提交 `4a5ac0b` 的当前工作区改动；官方检查与原生 UI 验收均锁定在 `sourceVersion = bf77b1bfc67d6bda797c0e4650164cb6f7c02b8685364c2570895b52b0162a27`（runId：`2cbb7e67a2bdb3f9`）。
- **验证边界声明**：本机具备隔离 X11（`Xvfb` + `GDK_BACKEND=x11` + `GSK_RENDERER=cairo` + `XTest`）运行环境，上述基准与官方原生验收均在隔离 X11 上完成；本机缺少隔离 Wayland 合成器（未安装 `weston` / `cage` / `sway` / `labwc` / `mutter` / `kwin_wayland`）与注入工具 `ydotool`，未实际验证真 Wayland 桌面；中文 IME 预编辑与边界清理仅通过 Linux 原生输入单元测试（`text_input::` 13 项，含 `committed_ranges_track_insert_delete_and_cjk_unicode`）验证逻辑，未注入真实 `fcitx5` / `ibus` 桌面输入法链路。真实 `~/.deepbot` 状态与现用窗口全程未触碰。

---

## 一、修复范围与关键实现

| 问题 | 修复方案与主要改动入口 |
| --- | --- |
| **1. 首绘后「正在处理」再把列表顶起** | <li>[packages/agent/src/runtime/app.ts](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts)：在 `sendMessageCommand` 与 `projectForeground` 内使用 `isBotExecutableQuiet` 判断可立即开始执行的本地 Bot，将 `typing[threadId]` 与 `chatActivity = "processing"` 连同用户消息在同一次 ledger submit 内提交并随同一批 `thread.delta` 推送；非空闲（排队）、不可运行（`FROZEN_MIGRATING` / `FENCED_OUT` / `OFFLINE_UNVERIFIED_LOCKED` 等非可执行态）、远程与结束/失败回落逻辑保持真实运行语义；`tick` 中在 `chatActivity` 为空时才兜底 `"processing"`。</li><li>[packages/agent/tests/runtime.test.ts](file:///home/swj/project/deepbot/packages/agent/tests/runtime.test.ts)：补充同批提交、排队不提前亮起、不可运行与注意力决定边界单测。</li> |
| **2. 重账本写入与整快照回传拖慢发送热路径** | <li>[packages/agent/src/work/ledger.ts](file:///home/swj/project/deepbot/packages/agent/src/work/ledger.ts)：`LedgerDoc` 的 `checkpointWhen` 调整为累计满 32 条增量或根结构/`data` 重建时再写完整快照检查点，降低常规消息提交时的 SQLite 整文档重写频率。</li><li>[packages/agent/src/protocol.ts](file:///home/swj/project/deepbot/packages/agent/src/protocol.ts)、[packages/agent/src/wire.ts](file:///home/swj/project/deepbot/packages/agent/src/wire.ts)、[packages/agent/src/runtime/app.ts](file:///home/swj/project/deepbot/packages/agent/src/runtime/app.ts)：`thread.delta` 增加可选 `threadHistory`（`ThreadHistorySummary`）；发送与前景同步改为直接写入 Chord 草稿增量并经 `recordDeltaCommit` / `archiveOverflowForThread` 走增量广播与滑窗溢出归档，避免整份账本序列化。</li><li>[packages/agent/src/multihost/manager.ts](file:///home/swj/project/deepbot/packages/agent/src/multihost/manager.ts)：`AppMultihostBridge` 增加零拷贝只读接口 `readLocalSeq`、`hasLocalBot`、`hasLocalMessage`、`findLocalBot`；修复 `buildLocalPeerView` 的 `artifacts` 过滤复杂度，并通过 `applyThreadDeltaToTarget` 将 `thread.delta` 增量同步到 `prevLocalSnapshot` 与 `peerViews`。</li><li>[apps/desktop/ui/state/bots.ts](file:///home/swj/project/deepbot/apps/desktop/ui/state/bots.ts)、[apps/desktop/ui/features/bot-info/BotInfoPanel.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/bot-info/BotInfoPanel.tsx)、[apps/desktop/ui/features/chat/ChatPane.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/chat/ChatPane.tsx)：缓存 `workById`、`routinesByBot`、`libraryByBot` 并简化非底部滚动锁定（`nearBottom`），减少大事项列表下的重复过滤与重排开销。</li> |
| **3. GTK 快速连打与提交边界清空竞态** | <li>[vendor/nsh-platform-linux/src/surface.rs](file:///home/swj/project/deepbot/vendor/nsh-platform-linux/src/surface.rs)、[native.rs](file:///home/swj/project/deepbot/vendor/nsh-platform-linux/src/native.rs)、[system.rs](file:///home/swj/project/deepbot/vendor/nsh-platform-linux/src/system.rs)、[input.rs](file:///home/swj/project/deepbot/vendor/nsh-platform-linux/src/input.rs)、[text_input.rs](file:///home/swj/project/deepbot/vendor/nsh-platform-linux/src/text_input.rs)：`EventSender` 串行加锁投递；引入 `CommitBoundary` 与 `CommittedRanges` 记录提交边界，在指针按下时通过 `press_out` 执行 `flush_focused` 与 `mark_focused_boundary`；`text_input.rs` 保留单调 `count` 旧值防御的同时在边界清理时剥离已提交前缀并重放活动输入障碍后新键入与 IME 暂存字符（`held`）。</li><li>补丁同步记录至 [vendor/nsh-platform-linux/DEEPBOT-PATCH.md](file:///home/swj/project/deepbot/vendor/nsh-platform-linux/DEEPBOT-PATCH.md)。</li> |
| **4. 大图发送锁输入与二次塌缩** | <li>[apps/desktop/ui/state/pending-sends.ts](file:///home/swj/project/deepbot/apps/desktop/ui/state/pending-sends.ts)、[runtime.ts](file:///home/swj/project/deepbot/apps/desktop/ui/state/runtime.ts)、[types.ts](file:///home/swj/project/deepbot/apps/desktop/ui/state/types.ts)、[chat-images.ts](file:///home/swj/project/deepbot/apps/desktop/ui/state/chat-images.ts)：新增 `stageImageSend`、`reconcilePendingSends`、`pendingSendsForThread`、`retryPendingSend`、`discardPendingSend` 与 `setImageSizeReader` / `readImageSize`；含图发送立刻清空/解锁输入栏并在聊天列表展示带真实尺寸占位与本地解码图源（`registerPendingImagePreviews`）的暂存气泡，借助 `requestId` 在增量持久化到达时通过 `rowKeyForMessage` 保持稳定行键、不闪烁、不重复；失败后支持就地重试/丢弃并保留用户后续输入或跨 Bot 切换状态。</li><li>[apps/desktop/ui/features/chat/Composer.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/chat/Composer.tsx)、[MessageImage.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/chat/MessageImage.tsx)、[MessageBubble.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/chat/MessageBubble.tsx)、[apps/desktop/FixtureApp.tsx](file:///home/swj/project/deepbot/apps/desktop/FixtureApp.tsx)、[apps/desktop/tests/shell.test.tsx](file:///home/swj/project/deepbot/apps/desktop/tests/shell.test.tsx)：取消图片异步落盘期间对输入栏和发送按钮的锁定，并补充发送中续打、失败重试、丢弃与切 Bot 恢复的单测。</li> |
| **功能与组件文档更新** | <li>[references/features/chat.md](file:///home/swj/project/deepbot/references/features/chat.md)、[references/features/runtime.md](file:///home/swj/project/deepbot/references/features/runtime.md)、[design/components/input.md](file:///home/swj/project/deepbot/design/components/input.md)。</li> |

---

## 二、隔离原生 X11 基准对比（修复前 vs 修复后）

隔离原生二进制通过 `nsh package apps/desktop --target linux --app-version 1.0.0-fixtest` 输出至工作区外独立目录执行，沿用前置排查脚本与合成数据库对照（所有时间单位 `ms`，均为各自 `artifacts/*.json` 直接汇总值）。

### 1. 常规、冷启与 3,000 条分页长历史场景

| 场景 | 触发 | 气泡首绘 p50 (max) | 气泡 -> 处理态间距 p50 (max) | 用户相稳态 p50 (max) | 清空 -> 气泡 p50 | 下行负载 p50 |
| --- | --- | --- | --- | --- | --- | --- |
| 短会话暖态（旧安装版, n=10 -> 新, n=5） | Enter | `30.11 (38.62)` -> **`20.22 (34.67)`** | `200.89 (221.88)` -> **`0.00 (0.00)`** | `228.17 (247.14)` -> **`31.76 (34.67)`** | `17.81` -> `13.40` | `6,441 B` -> **`334 B`** (`thread.delta`) |
| 短会话暖态（旧安装版, n=10 -> 新, n=5） | Click | `20.42 (41.96)` -> **`16.32 (26.14)`** | `192.23 (215.97)` -> **`0.00 (0.00)`** | `215.08 (228.37)` -> **`16.32 (26.14)`** | `0.00` -> `0.00` | `10,409 B` -> **`334 B`** |
| 短会话暖态（旧同构建对比 `step4-ws-short`, n=5） | Enter | `28.25 (33.29)` -> **`20.22 (34.67)`** | `186.36 (227.15)` -> **`0.00 (0.00)`** | `230.00 (249.66)` -> **`31.76 (34.67)`** | `21.64` -> `13.40` | `6,059 B` -> **`334 B`** |
| 短会话冷启（旧 -> 新, n=3） | Enter | `24.56 (34.53)` -> `21.84 (25.92)` | `133.71 (157.90)` -> **`0.00 (0.00)`** | `158.28 (192.43)` -> **`25.92 (32.02)`** | `0.00` -> `14.43` | `4,752 B` -> **`335 B`** |
| 短会话冷启（旧 -> 新, n=3） | Click | `24.00 (33.51)` -> `18.18 (28.98)` | `136.11 (170.57)` -> **`0.00 (0.00)`** | `169.62 (182.78)` -> **`28.98 (30.11)`** | `0.00` -> `0.00` | `4,752 B` -> **`335 B`** |
| 3,000 条历史消息（旧 -> 新, n=5） | Enter | `29.25 (31.36)` -> `31.33 (31.57)` | `199.76 (208.92)` -> **`0.00 (0.00)`** | `231.12 (235.60)` -> **`31.33 (31.57)`** | `22.19` -> `24.51` | `15,522 B` -> **`425 B`** |
| 3,000 条历史消息（旧 -> 新, n=5） | Click | `22.42 (26.81)` -> `16.84 (25.96)` | `191.63 (219.56)` -> **`0.00 (0.00)`** | `214.05 (231.91)` -> **`16.84 (25.96)`** | `0.00` -> `0.00` | `14,772 B` -> **`425 B`** |

### 2. 重事项账本扩展阶梯与 Stage 分段耗时（50 -> 200 -> 500 事项）

| 账本规模 | 触发 | 清空 -> 气泡 p50 | 发出 -> 气泡首绘 p50 (max) | 气泡 -> 处理态间距 p50 (max) | 用户相稳态 p50 (max) | 下行推送 p50 (max) |
| --- | --- | --- | --- | --- | --- | --- |
| `heavy-200k`（50 事项, n=5） | Enter | `24.65` -> **`15.08`** | `38.64 (44.16)` -> **`24.10 (31.73)`** | `185.63 (198.78)` -> **`0.00 (0.00)`** | `224.27 (242.94)` -> **`24.10 (31.73)`** | `277,420 B` -> **`424 B`** |
| `heavy-200k`（50 事项, n=5） | Click | `21.78` -> **`0.00`** | `36.53 (55.09)` -> **`16.84 (25.73)`** | `191.78 (200.72)` -> **`0.00 (0.00)`** | `225.14 (232.67)` -> **`16.84 (25.73)`** | `276,755 B` -> **`424 B`** |
| `heavy-800k`（200 事项, n=5） | Enter | `57.31` -> **`12.35`** | `63.93 (67.38)` -> **`31.44 (43.90)`** | `176.97 (199.90)` -> **`0.00 (0.00)`** | `244.08 (250.48)` -> **`31.44 (43.90)`** | `1,035,475 B` -> **`424 B`** |
| `heavy-800k`（200 事项, n=5） | Click | `50.34` -> **`12.10`** | `69.87 (77.06)` -> **`35.19 (43.13)`** | `171.15 (200.77)` -> **`0.00 (0.00)`** | `246.99 (257.66)` -> **`35.19 (43.13)`** | `1,034,810 B` -> **`424 B`** |
| `heavy-2mb` 安装版基线（500 事项, n=5） | Enter | `119.81 (max 122.55)` | `127.97 (151.13)` | `147.87 (171.88)` | `274.34 (299.85)` | `2,551,974 B` |
| `heavy-2mb` 同工作区基线（n=5） | Enter | `120.66 (max 258.15)` | `139.37 (277.71)` | `126.69 (158.62)` | `285.40 (298.77)` | `2,552,897 B` |
| **`heavy-2mb` 修复后（`heavy-2mb-ws`, n=5）** | Enter | **`24.29 (max 37.96)`** | **`46.98 (57.12)`** | **`0.00 (0.00)`** | **`46.98 (57.12)`** | **`424 B`** |
| `heavy-2mb` 安装版基线（n=5） | Click | `100.69 (max 118.10)` | `123.87 (138.23)` | `155.67 (163.52)` | `283.20 (299.45)` | `2,551,319 B` |
| `heavy-2mb` 同工作区基线（n=5） | Click | `129.74 (max 313.15)` | `146.52 (336.61)` | `118.23 (140.87)` | `282.29 (368.76)` | `2,552,242 B` |
| **`heavy-2mb` 修复后（`heavy-2mb-ws`, n=5）** | Click | **`0.00 (max 25.80)`** | **`32.28 (44.92)`** | **`0.00 (0.00)`** | **`32.28 (44.92)`** | **`424 B`** |

500 事项（`heavy-2mb`）阶段拆解与 35 轮连续压测及**剩余尾延迟**解释：
- 修复前安装版 / 工作区基线 Enter 阶段：`t_mutate_commit` p50 `65.81 ms` / `73.32 ms`，`sqliteCommitMs` p50 `14.92 ms` / `20.32 ms`（工作区 Click 曾达 `155.80 ms`），`t_proto_out_msg_snap` p50 `68.09 ms` / `75.86 ms`，UI `gap_snap_to_bubble` p50 `61.09 ms` / `65.85 ms`。
- 修复后 Stage 探针（`heavy-2mb-stage`, Enter/Click n=5）：`t_mutate_commit` p50 降至 **`3.20 ms`** / **`3.76 ms`**，`sqliteCommitMs` p50 降至 **`0.83 ms`** / **`0.81 ms`**，`t_proto_out_msg_snap` p50 降至 **`3.36 ms`** / **`3.88 ms`**，负载从 `~2.55 MB` 降至 **`424 B`**；UI 渲染段 `gap_snap_to_bubble` 从 `61–66 ms` 降至 **`34.58 ms`** / **`43.65 ms`**。
- 35 轮连续发送（`heavy-2mb-35rounds`, Enter n=35）：`t_mutate_commit` p50 **`3.50 ms`**（max `14.75 ms`），`sqliteCommitMs` p50 **`0.87 ms`**（max `11.90 ms`），`t_proto_out_msg_snap` p50 **`3.60 ms`**（max `14.98 ms`），`t_bubble_first_paint` p50 **`43.49 ms`**（max `68.23 ms`），`gap_clear_to_bubble` p50 **`24.74 ms`**（max `60.86 ms`），`gap_bubble_to_typing_paint` 全程 **`0.00 ms`**。
- **剩余尾延迟来源**：
  1. `LedgerDoc` 每累计 32 个增量触发一次快照 checkpoint 重写：35 轮压测中仅第 1 轮（`seqAfter=15`，`sqliteCommitMs=11.90 ms`，气泡 `68.23 ms`）与第 26 轮（`seqAfter=165`，`sqliteCommitMs=11.51 ms`，气泡 `44.02 ms`）出现持久化尖峰，其余轮次 SQLite 提交均稳定在 `~0.87 ms`。
  2. QuickJS + GTK/X11 首帧布局重绘（`gap_snap_to_bubble`）：虽然服务端下发 `~424 B` 仅需 `3–4 ms`，但 `heavy-2mb` 页面内存在 500 条事项/注意力卡片，前端收到增量后的界面帧重绘仍需 p50 **`37.99 ms`**（max `53.96 ms`，短会话仅为 `13.92–18.51 ms`）。

### 3. 并发、快速连打、尾字防丢、引用、多行、滚动与 2.5 MB 大图

| 专项验证 | 指标 / 观测结果 |
| --- | --- |
| **发送后立即连打（`imm-short` + `imm-heavy2mb`）** | 覆盖 `0 / 5 / 10 / 25 / 50 / 100 ms` 间隔，短会话 12 轮 + 500 事项 12 轮合计 **24/24 全部准确**：发送 `"base msg delay <d>"`，随后完整保留并发出 `"NEXT"`；旧稿残留 **`0/24`**，字序混入 **`0/24`**，`gap_bubble_to_typing_paint` **`0.00 ms`**。（基线重负载 `heavy-2mb` 10 次中有 4 次保留旧稿并混入下一条，且 Click 10 ms 将 `'N'` 混入上一条 `"base msg delay 10N"`；`imm-short` Click 0 ms 亦出现 `"base msg delay 0NEXT"`） |
| **尾字后紧接提交（`click-debounce-heavy2mb`）** | 500 事项下末字符 `'Z'` 后 `0 / 2 / 5 / 8 / 25 ms` 执行 Click 或 Enter 共 **10/10 全部准确**：发出 `"debounce <d> Z"` 无吞字、无旧稿残留，`gap_bubble_to_typing_paint` **`0.00 ms`**。 |
| **2.5 MB PNG 发送与途中续打（`step3-edge-controls.json`）** | IPC 入参 `4,329,145 B`：输入栏解锁 `t_composer_unlock` 从基线 **`178.00–272.93 ms`** 降至 **`42.19–63.40 ms`**，暂存气泡首绘同步完成（基线空框延迟 `151.48–242.27 ms`）；后台落盘（`saveImgMs 332.92–518.29 ms`、`t_mutate_commit 372.61–558.83 ms`、`thread.delta 456–457 B`）完成前，用户在 **`272.09 ms`**（Enter）与 **`345.37 ms`**（Click）发出的 `"mid enter 1"` / `"mid click 1"` 成功上屏，图片气泡无二次高度塌缩、无重复。<br>200 KB PNG 同路径 `t_composer_unlock` `15.95–30.76 ms`（基线 `33.76–83.70 ms`），发送中续打于 `232.89–245.07 ms` 顺利送出。 |
| **生成期并发发送（`step3-contention-v2.json`, `heavy-2mb`）** | 322 ms 与 1,726 ms 并发发送第 2 条：`t2_mutate_commit` 从基线 **`109.42 ms` / `63.78 ms`** 降至 **`3.89 ms` / `2.36 ms`**，`t2_bubble_first_paint` 从 **`178.94 ms` / `126.54 ms`** 降至 **`36.80 ms` / `37.29 ms`**。 |
| **多行 / 引用 / 滚动锁位置** | <li>`multiline-short`：Enter 首绘 `7.99 ms` / 稳态 `34.60 ms`，Click `0.87 ms` / `25.97 ms`，`gap_b2t = 0.00 ms`，下发 `388 B`。</li><li>`quoteRecent`：`findReplyMs` `0.022–0.157 ms`，下发 `409–421 B`，`gap_msg_to_typing_snap` **6/6 为 `0.00 ms`**；第 3 轮 Enter 在 `6.55 ms` 采到引用条收起位移差并紧随 `30.20 ms` 首帧稳定，其余 5/6 轮 `gap_b2t = 0.00 ms`；`quoteArchivedBackend` 跨页定位首轮 `9.964 ms` / ack `13.88 ms`，后续 `0.045–0.078 ms` / ack `3.57–3.88 ms`。</li><li>`scrolled-up-long3000`：向上停留在 `#2974–#2986` 发送时列表锚定不强制回底，服务端 `thread.delta` 耗时 `8.18 ms`（Enter）/ `5.23 ms`（Click），负载 `425–426 B`。</li> |

---

## 三、隔离原生截图证据

以下截图均采自隔离原生 X11 实测会话（`screenshots/` 目录）：

![短会话 Enter 发送首绘同批呈现正在处理](screenshots/02-short-warm-enter-same-batch-bubble.png)
*图 1：短会话暖态 Enter 发送，用户气泡 `warm enter msg 1` 与 `... 正在处理` 同批出现（Click 同见 [03-short-warm-click-same-batch-bubble.png](screenshots/03-short-warm-click-same-batch-bubble.png)）。*

![500 事项 Enter 发送首绘同批呈现正在处理](screenshots/04-heavy2mb-enter-same-batch-bubble.png)
*图 2：`heavy-2mb`（500 事项）Enter 发送，`warm enter msg 1` 与 `... 正在处理` 同步呈现（3,000 条历史同见 [05-long3000-enter-same-batch-bubble.png](screenshots/05-long3000-enter-same-batch-bubble.png)）。*

![heavy-2mb 快速连打后气泡与输入草稿准确分离](screenshots/06-imm-heavy2mb-enter-25ms-settled.png)
*图 3：`heavy-2mb` 下发送后 `0 / 5 / 10 / 25 ms` 连续键入 `"NEXT"`，`base msg delay *` 与后续 `"NEXT"` 均无吞字、串行或旧稿回弹。*

![2.5 MB PNG 发送后立即进入暂存态且输入栏解锁](screenshots/09-img2_5mb-enter-staged-unlocked.png)
*图 4：发送 2.5 MB PNG 后输入栏在 42–63 ms 清空解锁，聊天区以带尺寸暂存容器与「正在发送…」即时占位。*

![2.5 MB PNG 后台落盘途中续打 mid enter 1](screenshots/10-img2_5mb-enter-mid-upload-typing.png)
*图 5：图片后台落盘仍在进行中（气泡仍带「正在发送…」且缩略图已解码呈现），用户正常输入 `mid enter 1` 并点亮发送按钮。*

![2.5 MB PNG 落盘完成后稳态且无重复气泡](screenshots/11-img2_5mb-enter-settled-no-dup.png)
*图 6：图片持久化完成与 `mid enter 1` 均稳定呈现，容器无二次塌缩且未生成重复图片气泡。*

![3,000 条向上滚动状态下发送保持视口停留](screenshots/14-scrolled-up-settled.png)
*图 7：3,000 条会话上滚浏览 `#2974–#2986` 时发送消息，视口保持原地不被强行拉回底部。*

![quote-recent 同批呈现](screenshots/12-quote-recent-enter-same-batch.png)
*图 8：带引用回复发送，`quote msg 1` 气泡与 `... 正在处理` 同步完成首绘。*

---

## 四、自动化检查、单测与官方原生验收结果

1. **`verify check` 全量检查（runId：`2cbb7e67a2bdb3f9`，[verify-check.json](artifacts/verify-check.json)）—— 9/9 passed，0 failed，0 blocked**：
   - `feature-map`：passed (21 ms)
   - `source-rules`：passed (677 ms)
   - `rules-tests`：passed (**3/3 passed, 0 failed, 0 skipped**)
   - `agent-types`：passed (`diagnostics: 0`, 2,364 ms)
   - `agent-tests`：passed (**136/136 passed, 0 failed, 0 skipped**，覆盖 [runtime.test.ts](file:///home/swj/project/deepbot/packages/agent/tests/runtime.test.ts) 同批/排队/不可运行语义与 [multihost.test.ts](file:///home/swj/project/deepbot/packages/agent/tests/multihost.test.ts) 零拷贝跨机行为)
   - `desktop-clippy`：passed (635 ms；检查 `nsh-app-deepbot`)
   - `desktop-types`：passed (`diagnostics: 0`, 1,044 ms)
   - `desktop-tests`：passed (**122/122 passed, 0 failed, 0 skipped**，覆盖 [shell.test.tsx](file:///home/swj/project/deepbot/apps/desktop/tests/shell.test.tsx) 大图发送中续打、失败重试/丢弃不丢后续输入、切换 Bot 保持及 `thread.delta` 溢出滑窗)
   - `control-tests`：passed (**15/15 passed, 0 failed, 0 skipped**)
2. **Rust Linux 文本输入边界单元测试**：
   - 执行 `cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml text_input::` -> **13 passed, 0 failed**（76 filtered out，含 `committed_ranges_track_insert_delete_and_cjk_unicode` 与 `boundary_clear_reconciles_gtk_input_and_preserves_stale_guard`）。
3. **官方 `verify ui run --target native`（runId：`2cbb7e67a2bdb3f9`，[verify-evidence-report.json](artifacts/verify-evidence-report.json)）**：
   - 场景：`chat-send`、`chat-composer`、`chat-activity`、`input-drafts`、`multi-machine` 全部 **5/5 passed**；
   - 19 张官方原生截图已人工目视审查并保存；`evidence report` 输出 `status: "passed", fresh: true, failed: [], missing: []`。

![verify 原生 chat-send 截图](screenshots/15-verify-native-chat-send-replied.png)
![verify 原生 chat-activity 截图](screenshots/16-verify-native-chat-activity-dispatch.png)
*图 9–10：官方 `verify ui run --target native` 的 `chat-send` 与 `chat-activity` 验收截图。*
