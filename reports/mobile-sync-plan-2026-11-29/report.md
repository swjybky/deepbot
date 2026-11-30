# 手机返回再进 Bot 重复加载：连接与增量同步优化方案（修订版 2）

- 日期：2026-11-29。执行模型：Claude Opus 5.5。
- 性质：只读分析，只出方案。只改了本文，没有改产品源码，没有打包或安装。
- 代码基线：DeepBot `main`（9aa88d8，与发布版 Desktop 1.1.1 / Android 1.3.1 的同步相关代码一致。工作区里别人未提交的语音改动没有碰）。T3 Code 本机源码 `~/project/swj/t3code`（2aa6437b6）。
- 实测来源：父事项线程 `mcp:launch:0d886573f669b911597ff765bbb64b579d6f459fdd2cce9b49e72f6ed8f78c39` 的运行记录，以及 `/var/tmp/deepbot-diag-android-lab-BYWa1x/evidence/android-reload-audit.json`（含截图 01–08）。

本版相对上一版的主要修订：

- 回填父事项实测。
- 改正一个结论：上一版说「退后台会丢窗口」，实测是旧窗口相交时会保留。
- 说明为什么全局账本序号不能直接当单会话续传游标，并改用「窗口摘要判定无变更，seq 只用于交接排序」。
- 新增「先消除每次打开都重建两份账本」的落地阶段，放在协议改动之前。
- 所有阈值都标成候选值。选图断线仍未测。

## 0. 复述与假设

**复述**：进软件时连接一次，把首屏需要的数据同步下来。之后只要连接还在，就只收增量，不再整窗重拉。连接断了、切到后台再回来，或者退出再进，都先重连，再接着同步。确认不了有没有变化的时候，才退回到重拉一个有上限的窗口。首要场景是手机退回首页后再进同一个 Bot。桌面上跨电脑看远端 Bot 也要照顾到。参考 T3。

**假设**（派工书写明范围已确认，所以没有再找用户确认）：

1. 「增量」的首要目标有三个：屏幕不清空，已经翻出来的历史不丢，没有变化时不重传，也不在归属电脑上重建账本。逐事件重放是次要目标。
2. 冷启动允许重新连接。冷启动时先显示上次内容，列为可选阶段。

## 1. 实测事实（父事项回填）

### 1.1 Android 15 模拟器，发布版 1.3.1，隔离协调服务和隔离归属 PC

数据为合成数据：Alpha 有 61 条消息，Beta 有 24 条。

| 场景 | 归属机收到 / 发出 | 归属机读取次数 | 界面结果 | 出处 |
| --- | --- | --- | --- | --- |
| 首次打开 Alpha | `message.history(limit 10)` 216 B，回 10 条 2649 B | `readLocalState 1 / readLocalThreadHistory 1` | 正常 | audit.json `A_first_open…/openOnly` |
| 点「加载更早」 | `beforeMessageId=alpha-m052`，回 10 条 2425 B | 累计 2 / 2 | 可见 Msg-42～49 | 截图 03 |
| **回首页** | 只收到 `thread.unwatch` 51 B，**0 次 `directory.sync.req`** | 0 / 0 | — | `B1…/afterBackToHome` |
| **再进同一个 Alpha** | 原样重拉最近 10 条（2649 B，首尾 id 与首次相同） | 1 / 1 | **已经翻出的 Msg-42～51 丢失**，顶部回到 Msg-52 | `B1…/afterReenterSameAlpha`，截图 04 |
| 再进，注入约 1800 ms 延迟 | 同上 | 1 / 1 | 点击后 450 ms 整屏空白，并显示「还没有消息，发一条开始吧」，1809 ms 后才重绘 | `B2…`，截图 05、06 |
| Alpha→首页→Beta→首页→Alpha | 2 次 unwatch，2 次 history（Beta 2153 B，Alpha 2649 B） | 2 / 2 | 每次进入都重拉 | `C_switch…` |
| **聊天中退后台再回前台** | 重新取票和建控制连接，然后 `directory.sync.req`，回 `directory.page` 838 B，再拉 `message.history` 2649 B | `readLocalState 5 / readLocalThreadHistory 1` | 旧窗口相交时**保留**已翻页的 Msg-42～49 和滚动位置 | `D_background…`，截图 07 |
| 留在聊天页收新消息 | 0 次 history。3 帧 `thread.delta`（1 条 630 B，0 条 325 B，1 条 788 B），另有 2 帧首页摘要 `directory.page`（672 B、843 B） | `readLocalState 2 / readLocalThreadHistory 0` | 实时追加 | `E_live…`，截图 08 |

### 1.2 双桌面加手机，协议遥测（隔离 Node，父事项运行记录 §五.2）

- 桌面：远端 Alpha 切到本机 Bot 再切回远端 Alpha，会重拉 10 条（3105 B）。切走期间 `peerViews` 暂时还留着这 10 条，但前端 `olderMessages` 被清空。
- 桌面：远端 Alpha 切到**同一台电脑**的远端 Beta 再切回，切去 Beta 后 `alphaMsgsAfterSwitchToBeta = 0`。切回时会推一份 7.2 KiB 的整份合并快照，加 4.3 KiB 的历史事件。
- 桌面：中继断线重连时，收到目录的那一刻连发 **2 份 `msgCount: 0` 快照**，把界面清空，然后再拉回 10 条。

### 1.3 归属 PC 每次历史请求的放大（父事项 §四.3、§五.3）

- 一次 `message.history` 先在 [manager.ts:1761-1765](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:1761) 走 `readLocalState()`（这里只有 `message.send` 走轻量的 `findLocalBot`）。随后 [manager.ts:1809](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:1809) 调 `readLocalThreadHistory`，它又在 [app.ts:1120](/home/swj/project/deepbot/packages/agent/src/runtime/app.ts:1120) 调一次 `ledgerSnapshot()`。
- 在默认的 BoardStore 上，`ledgerSnapshot()` 每次都要在 `root.commit` 里执行 `BoardStore.view()`，把 works、assignments、requests 和全部 workflow 集合重建一遍（[app.ts:809-812](/home/swj/project/deepbot/packages/agent/src/runtime/app.ts:809)，[board-store.ts:388-407](/home/swj/project/deepbot/packages/agent/src/work/board-store.ts:388)）。
- 合成基准（7 个 Bot、240 条 live 消息、235 个事项）：单份账本视图约 **207 474 B**，而响应只有约 **2816 B**。单次本地耗时 18.7–39.1 ms，并且占用串行的 commit 通道。
- 摘要推送也有同样的问题：只要有手机在线，每条新消息都会触发 `pushPeerViewToOnlinePeers(true)`，进而 `buildLocalPeerView()`，再调 `readLocalState()`（[manager.ts:2760](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:2760)）。实测 E 场景中 `readLocalState` 为 2 次。

### 1.4 未实测或仅为推测

- **打开系统选图或权限弹窗是否会断线：未实测。** 代码上 `lifecycle() !== "active"` 会触发 `relay.stop()`（[App.tsx:700](/home/swj/project/deepbot/apps/mobile/App.tsx:700)），但没有确认选图时 NSH 的 `lifecycle()` 是否真的离开 `active`。
- 没有用实体手机、蜂窝网络或生产协调服务抓包。桌面没有原生窗口录屏。
- `computeSnapshotDeltas` 整批回推 10 条的路径，目前只做了代码核对，没有实测。

## 2. 根因（代码定位，与实测一一对应）

| # | 根因 | 代码 | 对应实测 |
| --- | --- | --- | --- |
| R1 | 回首页时退订，并卸载 `<Chat/>` | `back()` 调 `unwatch()`，并清空 `selected/attentions`（[client.ts:63-71](/home/swj/project/deepbot/apps/mobile/ui/client.ts:63)） | B1：发 unwatch，0 次目录请求 |
| R2 | 进入 Bot 时无条件清空，再整窗重拉，没有按 Bot 的缓存 | `chat()` 里执行 `messages.set([])`、`cursor.set("")`、`olderLoaded=false`，然后 `history()`（[client.ts:288-296](/home/swj/project/deepbot/apps/mobile/ui/client.ts:288)） | B1：Msg-42～51 丢失 |
| R3 | 空态判断没有「加载中」分支 | 只按 `!timeline().length && !cursor() && !typing` 判断（[App.tsx:441](/home/swj/project/deepbot/apps/mobile/App.tsx:441)） | B2：误显示空态 |
| R4 | 进后台就断开整条连接 | `setActive(false)` 调 `relay.stop()`（[client.ts:80-84](/home/swj/project/deepbot/apps/mobile/ui/client.ts:80)） | D：重连，加拉目录和 10 条 |
| R5 | 协议里没有「无变更」判定 | `message.history` 只有 `beforeMessageId`（[protocol.ts:543](/home/swj/project/deepbot/packages/agent/src/protocol.ts:543)）。`directory.sync.req.sinceSeq` 已定义但没用（[types.ts:257](/home/swj/project/deepbot/packages/agent/src/multihost/types.ts:257)，[manager.ts:1642-1655](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:1642)） | B1、C、D：内容相同也照样重传 |
| R6 | 归属机每次请求两次重建全账本视图 | 见 §1.3 | 207 KB 对 2.8 KB |
| R7 | 桌面每台远端电脑只有一个会话槽，重连时清空 | 切到同机另一个 Bot 时 `view.messages = []`（[manager.ts:1361-1363](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:1361)）。重连收到目录时，因为 `activePeerThreads` 已被 `remote_offline` 清掉，所以没有保留 `previous.messages`（[manager.ts:1581-1589](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:1581)）。前端 `loadRecentRemoteHistory` 会重置 `olderMessages`（[history.ts](/home/swj/project/deepbot/apps/desktop/ui/state/history.ts)） | §1.2 三项 |
| R8 | 手机交接时没有按 seq 过滤 | 加载期间缓冲的 `watch.newer` 不记录 seq，响应到达后整体执行 `merge(page, newer)`（[client.ts:226-231, 276](/home/swj/project/deepbot/apps/mobile/ui/client.ts:226)）。如果一条旧增量（seq ≤ 窗口 seq）带着旧文本，会覆盖窗口里更新的版本。桌面查看端已经按 `m.seq > res.seq` 过滤（[manager.ts:1412](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:1412)） | 代码推导，未实测 |

已经做得好、应该保留的部分：

- 首屏窗口只有 10 条。
- 留在聊天页时，推送是真正的增量（实测每帧 0–1 条）。
- 退后台重连时，旧窗口相交就保留翻页。这个相交规则可以复用。
- 草稿按 `[服务地址, 账号, hostId, botId, threadId, epoch]` 持久化。
- outbox 按原 requestId 幂等重试。
- 归属机复核租约、epoch 和授权。

## 3. T3 对照（可复核）

| 机制 | T3 做法 | 出处 | 对 DeepBot 的取舍 |
| --- | --- | --- | --- |
| 续传游标是**单会话的**序号 | 服务端用 `latestAgentSequence(threadId)` 取这个会话的 highWater，再用 `getAgentReplayStats({threadId, afterSequence, throughSequence})` 统计这个会话自己的事件 | `apps/server/src/ws.ts:944-990` | DeepBot 只有全局 `l.seq`，没有按会话的事件日志。所以不能照搬，见 §4 |
| 先订阅，再读，按 seq 去重 | 「Subscribe before reading persisted events…; clients dedupe overlap by sequence」 | `ws.ts:944` 注释，`client-runtime/src/state/threads.ts:479-500` | **复用**，作为交接规则（§4.3） |
| 补发有上限，超出就给快照 | 最多 128 个事件、1 MiB；`afterSequence > highWater` 时给快照 | `orchestration-v2/ThreadStream.ts:18-21, 99-118` | 复用「判定不了就给有上限的快照」这个原则。DeepBot 的快照就是 10 条窗口 |
| 同步完成标记 | 补发结束后发 `{kind:"synchronized"}`，状态从 synchronizing 变成 live | `contracts/src/orchestrationV2.ts:3880-3884`，`threads.ts:604-612` | 复用：响应到达，就等于同步完成 |
| 离开页面后缓存还留着 | 实时订阅在离开时立刻释放（`setIdleTTL(0)`）。`resumeFamily` 再把快照和 seq 保留 5 分钟，再进入时先显示缓存，再续传 | `threads.ts:1095-1124`，`state/threadRetention.ts:1` | **复用**（阶段 1） |
| 持久缓存 | 冷启动时用磁盘缓存里的 `snapshotSequence` 作为游标。等这一轮结束才写盘 | `threads.ts:209-232, 429-440` | 可选（阶段 6） |
| 回前台先探测，不重建连接 | 回前台、手动重试、网络变化时，都先探测现有会话。0.5 秒后检查 socket 是否沉默，远程线路容忍 2.5 秒 | `client-runtime/src/connection/supervisor.ts:53-59, 630-705` | 复用（阶段 4） |
| 回前台后重新订阅，并重置退避 | `application-active` 类唤醒触发重新订阅，并重置重试退避 | `connection/wakeups.ts:16-26` | 复用 |
| 可选键协商 | 订阅参数是可选的 `accept*` 键。不认识的事件跳过，但游标照样前进 | `orchestrationV2.ts:3769-3779, 3860-3880` | 沿用，加 `syncVersion` |

## 4. 关键问题：全局账本序号能不能当游标

### 4.1 结论：不能直接用全局 `l.seq` 做「单会话重放完整」的判断

`l.seq` 是持久并且单调的（[app.ts:1138](/home/swj/project/deepbot/packages/agent/src/runtime/app.ts:1138)），但它没法证明「这个会话在 `(afterSeq, now]` 之间的变化已经全部拿到」。原因有四个：

1. **快照差分只算被订阅的会话。** `computeSnapshotDeltas(prev, next, new Set(this.peerSubscriptions.values()))` 在没有订阅时直接返回 `[]`，循环里也会 `continue` 掉未订阅的会话（[manager.ts:2784](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:2784)，[manager.ts:3215-3220](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:3215)）。手机回首页、发了 unwatch 之后，那段时间里走快照路径的变化（提问卡答复、事项汇报等）根本不会生成增量。拿广播流去填重放缓冲，必然会缺。
2. **快照差分的变化检测是启发式的。** 只看条数、最后一条的 id 和最后一条的文本（[manager.ts:3233-3236](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:3233)）。中间消息的 reactions、`workTitle` 或提问卡关联，可能只改了这些字段，而不产生增量。
3. **写入路径不止一条。** 有 `mutateState`、`editLedger`，还有直接调 `board.progress/syncLive` 的提交（[app.ts:1272-1300](/home/swj/project/deepbot/packages/agent/src/runtime/app.ts:1272)，[app.ts:3256](/home/swj/project/deepbot/packages/agent/src/runtime/app.ts:3256)，[app.ts:3413](/home/swj/project/deepbot/packages/agent/src/runtime/app.ts:3413)）。目前没有一个统一的「这次提交改了哪些会话」的钩子。手工维护单会话修订号，漏掉一条路径就会误判「无变更」。
4. **重启和回滚。** 内存里的重放缓冲在进程重启后会丢。`<dataDir>` 被单独回滚时（[multi-machine.md](/home/swj/project/deepbot/references/features/multi-machine.md) 的 R4），`l.seq` 会回退，之后又可能涨回同一个数值，但内容已经不同。这时只比较「`afterSeq` ≥ 当前 seq」会把它判成无变更。

### 4.2 方案：「无变更」靠内容摘要判断，seq 只负责交接排序

- 归属机每次返回首页窗口时，附上 **`windowDigest`**：对 `{hostId, botId, threadId, ownerEpoch, messages(完整 Message 对象), attentions(本页返回的那组), hasMore, nextCursor}` 做规范化 JSON，再取 SHA-256。运行状态（typing、activity、tools、error）**不计入摘要**，每次都现取现发。
- 客户端只保存服务器给的摘要，自己不计算，避免规范化方式不一致。保存的是最后一次权威窗口的摘要。**之后只要应用过任何增量，就把这个摘要标成作废，下次不再发送**（因为客户端看到的已经是「窗口 + 增量」）。可选增强：在给已订阅会话推送的增量里附上应用后的窗口摘要，客户端就一直持有当前摘要（阶段 3b）。
- 再进入同一个 Bot 时，发 `message.history{ known: { digest } }`。归属机在一致的读取点算出当前窗口的摘要：
  - **相等**：回 `{mode:"unchanged", seq, run}`，不带消息体。
  - **不相等，或没带摘要**：回 `{mode:"window", …最近 10 条, windowDigest}`，和现在一样。
- 这样判断「无变更」的依据是**当前内容本身**，和 seq 的历史无关。
  - 进程重启：摘要照样能比，内容没变就真的没变。
  - 缓冲丢失：根本不依赖缓冲。
  - `<dataDir>` 回滚：摘要只有在归属机此刻提供的窗口和客户端持有的逐字节相同时才相等。这时显示缓存，与「重新拉一次」的结果完全一样，不会误判。只要有任何不同，就回 `window`。
- 账号相关的误判，由缓存键和每次复核兜住：
  - 缓存键是 `[coordinatorUrl, accountId, hostId, botId, threadId, ownerEpoch]`，摘要里也包含 hostId 和 ownerEpoch。
  - 退出登录、被吊销、凭证换发或账号切换时，清空整份缓存。
  - 协调服务回滚导致租约 epoch 回退或换了归属机时，hostId 或 epoch 不一致，键就失效。即使 epoch 数值碰巧被复用，也要内容逐字节相同才会判成无变更。
  - 授权、租约 `active` 和 `expectedEpoch` 仍由归属机每次复核，跟现在一样。
- 已知局限，是有意接受的：摘要只覆盖最近 10 条窗口。缓存里更早的翻页，和现在退后台时按相交规则保留的一样，可能带着旧的 reactions 等字段。缓存 TTL（候选 5 分钟）限制了这种陈旧的时长。

### 4.3 快照和实时流怎么交接（seq 的正确用法）

1. 归属机**先登记订阅**（重置 `outboundStreams` 的 ordinal，并写入 `peerSubscriptions`），**再读取窗口或计算摘要**。现有顺序已经是这样（[manager.ts:1804-1809](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:1804)），要保留。
2. 响应里的 `seq` 必须是**这次读取所在的那次提交的 seq**，和窗口内容出自同一个一致视图。增量的 seq 是产生它的那次提交的 seq：直接路径是 `commitResult.seq`（[app.ts:1772](/home/swj/project/deepbot/packages/agent/src/runtime/app.ts:1772)），快照路径是快照的 seq（[manager.ts:2784-2787](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:2784)）。
3. 客户端在请求进行中，把收到的增量**连同 seq** 一起缓冲。响应到达后：
   - seq ≤ 响应 seq 的增量丢弃，因为已经包含在读取里。
   - seq > 响应 seq 的增量按 ordinal 顺序应用。
   - 这一步修复 R8。
4. 之后只要 ordinal 不连续，或者 epoch 不一致，就带着当前已知的摘要重新发 `message.history`（大多会得到 `window`），**不再**改去拉目录。
5. 在这里，seq 只用于**同一个订阅内部**的排序和去重，不拿来跨断线证明完整性。

### 4.4 以后要做真正的逐事件重放（`afterSeq`），先满足这些前提

只有当实测表明「再进入时变化超过 10 条、窗口不相交」很常见，才值得做逐事件重放。到时必须先具备：

- (a) 在 BoardStore 和 LedgerDoc 的写入层，对每次提交记录被改动的 threadId，并写成单会话修订号 `threadRev`。改动集合无法判定时（整表替换、`base` 检查点、迁移），把所有会话都记为已变。
- (b) 一个属性测试：在随机命令序列下，`threadRev` 前进，当且仅当这个会话的投影摘要发生了变化。
- (c) 用每次进程启动生成的 `bootId` 加 `threadRev` 组成游标，`bootId` 不一致就退回 `window`。

这一步相当于 T3 的单会话 highWater，在本方案中列为阶段 7，可选。

## 5. 生命周期

```
账号会话（登录 → 退出/吊销/换凭证：清空一切缓存）
 └─ 中继连接（前台持有；后台宽限后释放；断线退避重连，回前台重置退避）
     ├─ 目录（每台在线电脑一份；重连时带已知签名）
     └─ 会话订阅（只有当前打开的 Bot，一条）
 会话缓存（与连接无关；进程内按 Bot 的 LRU；可选落盘）
```

- 导航不影响连接和目录（实测确认，回首页时已经是 0 次目录请求）。
- 离开聊天时照旧发 `thread.unwatch`，但把窗口、摘要、翻页游标、`olderLoaded`、提问卡、滚动锚点和 `ChatDraft` 实例留在缓存里。这样再进入时不必再从 Keystore 解密 3 个草稿文件。
- 进入聊天时，有缓存就先显示缓存，并标为「同步中」。需要提示时用顶栏的轻提示，**不显示空态文案**。然后发起同步。
- 断线时保留屏幕和缓存。重连后对当前会话做一次 §4.2 的同步。

## 6. 落地顺序

每一步都能单独交付。顺序的约束是：**阶段 2 必须在阶段 3 之前**，否则「无变更」的判断本身仍然要重建两份账本。

1. **手机客户端缓存，加上加载态和交接修复（只改手机，旧电脑也受益）。**
   - 新建 `ThreadCache`：按最近使用，**候选**容量 8 个 Bot、TTL 5 分钟。
   - `chat()` 命中缓存时不清空屏幕。
   - [App.tsx:441](/home/swj/project/deepbot/apps/mobile/App.tsx:441) 增加「首屏加载中」分支，只有加载完成并且确实为空时，才显示「还没有消息…」。
   - `watch.newer` 记录 seq，按 §4.3 过滤。
   - 复用现有的相交规则，保留翻页和滚动。
   - 预期：B1 和 B2 不再丢页、不再闪空态。流量不变，仍是约 2649 B 的整窗。
2. **归属机去掉每次打开时的双份账本重建（只改电脑，协议不变）。**
   - `message.history` 首页改走轻量查找 Bot：在 [manager.ts:1756](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:1756) 把 `message.history` 也纳入 `findLocalBot` 类的路径，按 threadId 查。
   - 窗口改由已发布的内存投影 `prevLocalSnapshot`（随 `onLocalAgentEvent` 保持最新，带 seq）提供，或者给 BoardStore 增加一个只读单会话的定向读取。两种都不调 `readLocalState()` 和 `ledgerSnapshot()`。
   - 「加载更早」仍按归档游标读，但只读一次。
   - 同时把 `pushPeerViewToOnlinePeers` 的摘要也改成从 `prevLocalSnapshot` 生成（[manager.ts:2760](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:2760)）。
   - 需要一个一致性测试：在同一个 seq 下，定向窗口与 `readThreadHistory()` 的结果逐字段相同，`hasMore` 和 `nextCursor` 也一致。
   - 目标：再进入时，归属机 `readLocalState` 为 0、`ledgerSnapshot` 为 0。
3. **协议「无变更」（改电脑和客户端，带协商）。**
   - `directory.sync.req` 带上 `syncVersion: 1`。新电脑回 `syncVersion: 1`。旧电脑忽略这个字段，客户端就留在阶段 1 的行为。
   - `message.history` 增加可选的 `known.digest`。响应增加 `mode` 和 `windowDigest`（§4.2）。旧客户端不带这个字段，行为不变。
   - 目录也照这个思路做：复用归属机已有的目录签名（[manager.ts:2809-2811](/home/swj/project/deepbot/packages/agent/src/multihost/manager.ts:2809)），重连时带上已知签名，相同就回 `unchanged`。**不用**目录 seq 做判断，理由同 §4.1-4。
   - 3b（可选）：给已订阅会话的增量附上窗口摘要。
4. **手机后台宽限加回前台探测。**
   - `setActive(false)` 先等一段**候选 60 秒**的宽限，再 `stop()`。回前台时先 ping 探测，**候选**超时 3 秒（环回）/ 6 秒（远端）。探测通过就只做一次 §4.2 的同步。
   - 回前台和网络变化时重置退避。
   - 这些候选值都要等阶段 8 的实测再定，包括选图是否会断线。
5. **桌面远端 Bot。**
   - 查看端 `peerViews` 改成按 threadId 的有界缓存（**候选**每台电脑 8 个会话、5 分钟）。
   - 重连收到目录时，最近活跃的会话即使已经从 `activePeerThreads` 里被清掉，也保留旧的 `messages`，**不再发 `msgCount:0` 快照**。
   - `history.ts` 在窗口相交时保留 `olderMessages`。
   - 复用阶段 3 的摘要协议。
6. **可选：冷启动持久缓存。** 每个 Bot 保存最近窗口和它的摘要，用 Keystore 加密存进 vault，**候选**最多 8 个 Bot。只在一轮回复结束后才写入。退出登录或被吊销时清除。
7. **可选：逐事件重放**，前提见 §4.4。
8. **每个阶段都要做：** 更新 [android.md](/home/swj/project/deepbot/references/features/android.md)、[multi-machine.md](/home/swj/project/deepbot/references/features/multi-machine.md) 和 [runtime.md](/home/swj/project/deepbot/references/features/runtime.md) 中关于重连的描述，然后跑 `pnpm --silent verify check`。

## 7. 场景策略

| 场景 | 连接 | 目录 | 会话 | 首屏 | 什么情况下整窗 |
| --- | --- | --- | --- | --- | --- |
| 首次登录或冷启动 | 新建 | 全量 | 进入时取最近 10 条 | 加载态，不显示空态 | 总是整窗（有阶段 6 时先显示缓存，再带摘要同步） |
| 回首页再进同一个 Bot（在 TTL 内） | 不动 | 不动 | 带摘要，回 `unchanged` 或 `window` | 立即显示缓存 | 摘要不同，或缓存里的摘要已作废 |
| 超过 TTL 或被 LRU 淘汰 | 不动 | 不动 | 整窗 | 加载态 | 总是整窗 |
| 切到另一个 Bot 再切回来 | 同上两行 | 同上两行 | 同上两行 | 同上两行 | 同上两行 |
| 短暂后台（宽限内） | 保持，回前台探测 | 不动 | 探测通过后做一次摘要同步 | 不变 | 摘要不同 |
| 长时间后台，或 socket 被杀 | 重连 | 带签名，回 `unchanged` 或全量 | 摘要同步 | 保留旧画面 | 同上 |
| 同进程断网后重连 | 退避重连 | 同上 | 同上 | 保留旧画面 | 同上 |
| 归属机重启 | 不动 | 签名比对 | 摘要比对 | 保留旧画面 | 内容有变化时（**不会**因为重启本身就判成无变更或有变更） |
| `<dataDir>` 回滚 | — | 签名比对 | 摘要比对 | — | 内容只要有任何不同就整窗 |
| epoch 变化、迁移、租约不是 active | 不动 | 正常 | 缓存键失效 | 加载态 | 总是整窗 |
| 旧电脑 | — | 现在的行为 | 整窗，但客户端保留缓存、不清空屏幕 | 缓存 | 总是整窗 |
| 旧手机 | — | 现在的行为 | 现在的行为 | — | — |
| 退出登录、吊销、换凭证、切账号 | 断开 | 清空 | 清空缓存 | 登录页 | — |

## 8. 验证方式

### 8.1 自动回归

- 手机，新增 `apps/mobile/tests/sync.test.mjs`，用模拟中继：
  1. `back()` 再 `chat()` 同一个 Bot 时，`messages` 任何时刻都不为空，`cursor` 和 `olderLoaded` 保留。
  2. 加载中不渲染空态文案。
  3. 交接：在请求进行中，注入一条 seq ≤ 响应 seq、带旧文本的增量，最终显示的是窗口里的新文本。注入 seq > 响应 seq 的增量，会被应用。
  4. 应用过增量后，不再发送摘要。
  5. epoch 变化、`clearAccount`、换凭证时，缓存失效。
  6. 宽限期内 `setActive(false→true)` 不调用 `relay.stop`。
- 电脑，multihost 测试：
  1. 定向窗口与 `readThreadHistory` 在同一个 seq 下一致（阶段 2）。
  2. 再进入时 `readLocalState` 和 `ledgerSnapshot` 的调用次数为 0。
  3. 摘要相同回 `unchanged`。改动窗口里**中间一条**消息的 reactions 后，回 `window`。改动一个**未订阅**会话的提问卡后，回 `window`（覆盖 §4.1-1、§4.1-2）。
  4. 归属机重启、缓冲为空时，内容相同回 `unchanged`，内容不同回 `window`。
  5. 回滚：用旧 `<dataDir>` 重启，并让 seq 涨回原来的值，摘要不同就回 `window`。
  6. 不带 `known` 的旧请求，行为逐字节不变。
  7. 未授权或已吊销的设备拿不到 `unchanged`。
- 桌面：在重连测试里断言，重连过程中没有 `msgCount:0` 的快照。
- 最后跑全量 `pnpm --silent verify check`。

### 8.2 真实交互与流量（复用父事项实验台）

使用 `android-reload-audit` 同一套计数：rx/tx 的 `kind`、`jsonBytes`、`readLocalState`、`readLocalThreadHistory`、截图和 UI 树。按 verify 记录到 `test/mobile/<日期>/…`，与 §1 的基线逐项对比。

| 场景 | 基线（实测） | 目标 |
| --- | --- | --- |
| B1：回首页再进同一个 Alpha | 10 条 2649 B，读取 1/1，Msg-42～51 丢失 | `unchanged`，消息体为 0，读取 0/0，Msg-42～49 仍然可见 |
| B2：1800 ms 延迟下再进 | 450 ms 时出现空态 | 每一帧都显示缓存，没有空态文案（录屏逐帧核对） |
| C：Alpha→Beta→Alpha | 2 次整窗 | 在 TTL 内两次都是 `unchanged` |
| D：退后台 10 秒再回来 | 重连，目录 838 B，历史 2649 B，读取 5/1 | 宽限内 0 次重连，0 次目录，0 次整窗 |
| D'：退后台超过宽限 | — | 重连 1 次，目录 `unchanged`，会话 `unchanged` |
| **新增：选图或权限弹窗** | **未测** | 先测出现状，再决定宽限的候选值 |
| E：留在聊天页收新消息 | 0 次 history，每帧 0–1 条，摘要推送触发 readLocalState 2 次 | 不变，并且 `readLocalState` 为 0（阶段 2） |
| 新增：离开期间收到 3 条再进入 | — | `window`，3 条齐全，不重复 |
| 新增：重启归属机后再进入 | — | 无变化时 `unchanged`，有变化时 `window` |
| 桌面：远端 Alpha↔Beta、断线重连 | 清空，`msgCount:0` 快照 | 不清空，不出现 0 条快照 |

## 9. 风险

- **摘要规范化必须稳定。** 由服务器单方面计算，客户端只回传。给规范化函数写快照测试，字段变化时整体升级 `syncVersion`。
- **阶段 2 的定向窗口必须与 `readThreadHistory` 一致。** 这一点由一致性测试保证。不一致时退回旧路径，宁可慢，也不能错。
- **后台保活受 Doze 和厂商策略影响。** 宽限只是尽量保持连接，正确性完全由 §4.2 的摘要同步保证。
- **缓存显示期间的短暂陈旧。** 界面标为「同步中」，并且发送前必须 `connected()` 且 epoch 校验通过（现有逻辑），所以不会写到错误的 epoch。
