# DeepBot 持续写盘：存储边界、调度与迁移方案

**架构决策：在现有 `session.sqlite` 内，以事项、派工、单条报告和待执行意图为写入单位。** 每条报告有唯一地址，派工只保存消费位置，事项只更新当前状态和引用。桌面与其他主机从已提交的变更构建视图。全局调度器从持久记录重建内存队列，按截止时间或提交通知唤醒。一次普通进度的工作量随本次输入、受影响的记录及 SQLite 索引页变化；历史报告正文不进入这次写入。

先用现有格式止住“一条进度两次全量 base”，再交付分区存储、投影和截止时间调度。即使短跑达标，第二步仍是发布目标。原 32 条 checkpoint 策略保留作对照。以下区分安装版实测、依赖机制实验和候选发布门槛。

## 已复核的基准

| 证据 | 结论与边界 |
| --- | --- |
| 45 秒生产历史采样 | 535 次可见 WAL 提交，其中 475 次各 7 页，26 次大事务约各 14.7 MiB，成对出现。可见 WAL 帧至少 396.07 MiB，占比约 96.3% 来自大事务。Node `write_bytes` 同窗为 838.25 MiB，`wchar` 为 820.70 MiB。另一个 40 秒窗记录 19 对相邻且等长的 `base`。证据支持写入归到账本 base，生产的逐笔汇报、执行器和 JS 调用仍待归因。 [WAL](live-wal.json) · [已 checkpoint 的账本元数据](live-checkpointed-ledger.json) |
| 安装版同路径复现 | 真正空闲 5 秒，28 次 pump 状态提交，WAL syscall 写入 807,520 B。一个事项无新事件时 5 秒，40 次应用提交，其中新增 6 轮事项 poll，WAL 写入 1,182,440 B。四条进度阶段有 8 次账本 base，WAL 124,625,128 B，主库 122,355,712 B，合计约 **58.89 MiB/条**，包含小调度事务。 [提交记录](installed-repro.json) · [syscall 汇总](installed-repro-syscalls.json) |
| 隔离 verify 复现 | 空实例 15.011 秒为 86 次 WAL 提交，每次 7 帧，共 2,480,240 B。合成事项通过真实 sidecar 达到 `review`。这组 Agent 检查 5/5，原调查的 `evidence report` 为 `incomplete`。 [空闲采样](verify-idle-wal.json) · [API 快照](verify-snapshot.json) · [证据状态](verify-evidence.json) |

安装基准 `1.0.0-20261126.221609` 对应 Git `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`，包源码指纹 `bf77b1bfc67d6bda797c0e4650164cb6f7c02b8685364c2570895b52b0162a27`。重开本事项后重算工作树七个文件，均匹配归档的安装散列。本轮探针使用仓库依赖；上一轮对照记录为 Chord 1.5.0 和 pi-durable 1.5.0 的分发 JS 一致。Git HEAD 之外有工作树改动，验收须保存测试源码指纹并同时跑同源码基线与候选。 [原调查](report.md) · [安装信息](running-build.json)

计量统一使用字节和 MiB（1 MiB = 1,048,576 B）。WAL 帧负载是 `帧数 × (page_size + 24)`，文件会重用。应用统计报告修订类型、序号和 JSON 字节，SQLite 按 WAL、主库、SHM 汇总成功写 syscall 字节及同步次数。进程 `/proc/<pid>/io` 的 `wchar` 包含协议输出等写入，`write_bytes` 是内核给进程归账的存储写入量，物理介质写入仍未知。账本 checkpoint 生成 `base`，SQLite checkpoint 才把 WAL 脏页回写主库。基准 `wal_autocheckpoint=1000`，单个大 base 已超过该页数。保持 SQLite 页大小、WAL、`synchronous=NORMAL` 和自动 checkpoint 配置用于同口径比较。 [WAL 采样脚本](sample-wal.py) · [SQLite syscall 汇总脚本](summarize-trace.py) · [安装版 SQLite 驱动](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/chord/dist/sqlite/node.js#L124)

## 1. 原子提交汇报和游标

### 事务落点

`assignmentTask.poll` 先做 `reattach` 和 `events(ref, cursor)`。现状每个事件调用一次 `acceptReport`，接着单独 `mutate` 游标。`mutate` 对整个文档序列化、克隆、比较，再把 `data` 整体赋回草稿，两次都触发 `LedgerDoc.checkpointWhen`。将 `acceptReport` 改成一次默认立即持久的 `root.commit`，用同一个 `tx.doc(LedgerDoc, root.id)` 写汇报和游标。保留现有直接调用入口，worker、手动产物、`start-failed`、`poll-error` 调用时无需携带 poll 游标。借用现有 helper 处理领域分支。发布、清理临时目录等提交后操作放在事务返回后。 [poll](../../packages/agent/src/runtime/app.ts#L377) · [mutate](../../packages/agent/src/runtime/app.ts#L1131) · [acceptReport](../../packages/agent/src/runtime/app.ts#L2781) · [worker 工具](../../packages/agent/src/bot/tools.ts#L795) · [LedgerDoc](../../packages/agent/src/work/ledger.ts#L79)

| 范围 | 事务约束 |
| --- | --- |
| 真正的当前派工汇报 | 事务内重新获取 assignment 与 work，校验 `report.assignmentId`、poll 的 assignment、tracker `taskId` 和实际 `sessionRef` 绑定。按现有全局 report ID 去重，遇跨 assignment 的 ID 冲突视为来源错误，游标留在最后成功位置。新增审计行与 `work.progress/revision/phase`、产物和 `artifactIds`、卡片及 ask 消息、权限作废/远端答复结算、待处理 `report:<id>` inbox、受影响的 effect、可见 `seq` 和游标同批提交。`ready` 进入 `review`，交付仍经 `work_review`。创建 ask 消息时，在同一 `tx` 归档该会话滚出的消息，沿用 `archiveOverflowForThread`。 |
| 取消/改派后迟到 | 对同一旧派工绑定已返回的事件，保留原始汇报审计。可按同一条件推进旧派工自己的游标。work 已结束或当前 `work.assignmentId` 已换时不得更新当前事项、产物、卡片、inbox 或新游标。兼容现有有限批次的迟到审计，遇关闭停止读取下一项，重启后继续消费仍可重放的事件。assignment 已被合法归档驱逐时沿用无目标处理，打合成诊断并终止旧消费。只写审计/游标时维持原有可见序号语义。 |
| 重复与游标回放 | cursor 是不透明 report ID。每轮串行送入事件，并传本轮预期的前一持久 cursor。事务内 CAS 校验同一 assignment 和绑定仍匹配，冲突就停用这一批，按新游标重新拉取。`id === cursor` 为零写；已入账的同源 ID 不再触发派生动作。旧库可能出现「report 已存在而 cursor 落后」，只在可证明向前时补游标，例如相同来源的有序后缀，或两个 ID 同派工、已提交审计顺序明确且符合连接器顺序。未知 cursor 重播历史时跳过未证明向前的重复项，遇首个未消费的新项再推进。用 T3/ACP 的 `DurableRecords.after` 与 self 忽略 cursor 的行为分别测试，避免字符串比较、清空游标或重复生成审批。 |
| 失败与重启 | 本地回调校验失败让事务抛出，停止处理该游标后的事件。格式不合法的报告也留在可重试位置，并记录 report ID 与失败原因，避免默默跳过其后缀。可恢复的连接器错误仍生成按分钟去重的 `poll-error:*`，这类合成报告不推进 feed 游标。SQLite 出错导致 Session 失败时，停止消费和 timer 重试，把 `storage_failed` 传到 sidecar 的 fatal/退出路径，使用最近已知序号输出故障，避免再次查询失败的 Session。当前 `onReport` 只记日志，恢复演练要确认界面可重连。重开后读回持久 cursor/reports 再拉取。对「SQL 已提交但进程未收到结果」也用相同的持久事实判定，勿在失败的 Session 上继续推进。 |
| 外部边界 | 拉取、远端应答、发送、取消与连接器 JSON 属于各自的持久域。保留 outbox 持久 intent、`effect.id`/`inputId`、approval/report ID 与同派工串行；实际远端发送先于本地确认时，恢复依靠已有稳定请求 ID/连接器查询，保证本地结果幂等。文件证据可在进事务前做异步准备，事务内重新检查当前派工和路径策略上下文，变化时退出后重做；首版可沿用已有 `checkArtifactFile` 的事务内校验并测长尾，文件内容仍由验收时核对。事务回调的持久读取只用 `tx`。 |

`runtime.commit((tx, current) => …)` 也能让 Ledger 与 task checkpoint 处于同一逻辑批次，且返回 `undefined` 时允许只写 Doc。它还会拒绝带 abort mark 的 run invocation，直接用它包裹所有事件会丢取消后的审计机会。首改选 `root.commit` 及上表的来源和当前派工护栏，task 的 `running → sleeping/terminal` 保持原生命周期。cursor 已在 Ledger，无需同步到 task checkpoint。可单独评估把启动时两次 `sessionRef` 写合并到一次绑定/阶段提交，须同时保住启动中取消时记录 ref 与 `late-cancel` 的路径。 [连接器契约](../../packages/agent/src/connectors/port.ts#L3) · [游标重播](../../packages/agent/src/connectors/support.ts#L61) · [审批、产物](../../packages/agent/src/runtime/app.ts#L2255) · [验收处理](../../packages/agent/src/runtime/app.ts#L3023) · [effect](../../packages/agent/src/runtime/app.ts#L3268) · [TaskRuntime.commit 与门控](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/pi-durable/dist/harness/scheduler.js#L2486)

pi-durable `Conversation.commit` 与 task runtime 共用 Session 提交线。校验失败会丢弃候选，存储层在同一 SQL 事务按 batch 写任务、提交记录及文档修订，COMMIT 后采用草稿并通知观察者。多个逻辑批次可能被合入一次 SQL 提交，部分前缀批次在后续校验拒绝时可以成立，故原子边界必须在**一个回调与一个 batch**内。立即持久模式覆盖此边界，`deferred` 可在写盘前返回，禁止用于游标、审计和投递意图。 [Session 提交](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/pi-durable/dist/session/session.js#L795) · [SQLite 提交](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/pi-durable/dist/storage/sqlite/storage.js#L130)

### Patch 与派生写入

- `reports.push`、路径内字段赋值、`effects` 倒序 `splice`、消息局部归档。避免 `reports = reports.filter(...)`、大 `effects`/`messages`/`attentions` 整表重设，以及 `Object.assign(draft, copy(next))`。Chord 对插入值复制，写入后若还要修改，应重新从草稿取值，避免修改原局部对象。记录增量的操作类型、路径、每 op 的序列化字节与最大值。`reports` 内历史正文和 `Snapshot` 大分支都进入测试数据。
- `assignmentTask.poll` 改用 `ledgerSnapshot()` 或只读局部上下文，避免每次空轮 `ledger()` 克隆 14.54 MiB。`SelfWorker.events` 当前即使零个 `yield` 也可调用 `syncLiveProgress`，其中的全账本读取和 `mutate` 会在真实状态变化时另写 base。优先随首改将它变成只读预检加一次局部草稿写，并在事务内重取最新手动进度与派工状态。`selfSeen` 的短字段追加也应走局部草稿，同一输入 ID 的自动续答语义保留。混合流量按提交来源记录，重点看 `work_review`、`processEffect`、例行触发和 effect 调度等仍走 `mutate` 的路径，下一轮先改实测仍频繁触发 base 的派生写入。
- `tick()` 的 inbox 提交和 `projectForeground` 已使用草稿，后者有只读预检。保留单次 `c.submit(tx)` 与 inbox 出列、聊天状态和分页归档的原子性。`LedgerDoc` watch 在可见 `seq` 变化时可能调用 `publish(copy(l.data))`，随后 `MultiHostManager` 比较全快照并发送。`reports` 在 `Ledger` 顶层，14.54 MiB 合成填充不会随快照广播，实际大型 `works`、`artifacts`、`attentions`、近期消息会。同步记录快照输出字节、快照构建与序列化时间、堆和事件循环延迟。目标架构使用 `work.updated` 等既有事件和按需快照回读，须验证 `seq`、重连及同一事件中的卡片、产物、消息联动。 [归档](../../packages/agent/src/runtime/app.ts#L859) · [self 投影](../../packages/agent/src/bot/self.ts#L221) · [前台投影](../../packages/agent/src/runtime/app.ts#L3405) · [watch 与 publish](../../packages/agent/src/runtime/app.ts#L652) · [多机快照](../../packages/agent/src/multihost/manager.ts#L2572)

安装依赖合成探针使用相同 380 条 × 40,000 字节历史填充及真实 `LedgerDoc`。任务测试用 `runtime.commit`，第一个汇报 patch 为 254 B，普通 delta 最大 258 B，包含 report 追加、cursor 与 work 字段更新。第 33、66 次更新分别写了 15,245,128 B 和 15,248,560 B 的 base。同一大数组经 `filter` 替换产生带 `s [reports]` 的 **15,247,703 B delta**，单条 `splice` 为 28 B。应用回调抛错后报告、游标及新 task 都没有落库。SQLite 触发器拒绝 `document_revisions` 插入时，直接读合成库确认修订与已持久游标保持基线、排在文档写前的 task 也回滚，原 Harness 的读取随后被拒。探针证明库语义，业务流程、进程崩溃回放及 syscall 性能见下文待跑矩阵。 [探针脚本](probe-report-transaction.mjs) · [实测 JSON](probe-report-transaction.json)

## 2. 分区存储与回放成本

`checkpointWhen` 看到的是**提交前**的 `deltasSinceBase`。干净 base 后先写 32 个 delta，第 33 次账本修订生成 base，混合流量中所有 `LedgerDoc` 修订共享计数。`history: latest` 生成 base 时删除该文档旧修订并插入全量值。冷读从最近 base 解析一次，按 seq 用 `apply` 就地回放尾部；没有每条 tail JSON 都复制 14.54 MiB 的读路径，但大 `s` 值仍需读取、解析及替换。写时跟踪器仍要处理被改容器，报告去重和 self 进度查找也会随条数增长。 [阈值计算](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/pi-durable/dist/session/transaction.js#L765) · [冷读回放](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/pi-durable/dist/storage/sqlite/storage.js#L489) · [base 替换](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/pi-durable/dist/storage/sqlite/storage.js#L703)

先以原 32 阈值验证分支与四条进度收益，再把长期持续负载作为发布门槛。按安装版 `WAL + 主库` 平均 **29.44 MiB/base** 粗算，每 33 条一次的摊销下限约 **0.89 MiB/账本修订**，另加小事务。在历史采样形态的约 0.29 条汇报/秒假设下，仅这部分仍约 0.26 MiB/s。若多个活跃事项或每条汇报跟一到多次投影，按所有修订率重新乘算。短跑四条即使零 base，也不足以判定持续负载通过。

### 存储选型

| 方案 | 进度写入、查询与迁移代价 | 决定 |
| --- | --- | --- |
| 单账本局部 delta，延长 checkpoint 周期 | 能立即消掉连续两次强制 base。每次周期 base 的峰值仍等于全账本大小，冷读仍需解码整份历史。 | 仅保留局部写作为第一个兼容切片。 |
| 按键寻址的小 DocFamily | 同一 root 的多个成员、Pi task 和 submission 可在一个公开 Tx 内提交。每个成员独立 checkpoint，地址索引按 kind/scope/key 查。代价是每条报告增加文档元数据、修订和索引，列表、范围查询需设计目录。仓库已有消息分页先例。 | **选用**。普通报告做一次不可变写，页内只追加短引用，热字段单独成文档。 |
| SQLite 普通表 | 可用 report 主键、(assignment_id, ordinal) 唯一索引、按 state/due 的部分索引、逐行 UPDATE，查询和空间效率更好。现有公开 Tx 只有内置表操作和 Doc API，openSessionStorage 返回 Storage。第二条连接或在 storage.commit 前后另开事务都会留下半提交窗口。 | 留作有证据的优化。若索引页/元数据成为主要成本，需扩展 batch 写类型、冲突检查及驱动 applyBatch，让领域 SQL 与 Pi 内置写使用**同一 transaction executor**；增加迁移、恢复、观察通知和版本维护测试后才能替换后端。 |

依据见 [存储入口](../../packages/agent/src/storage/session.ts)、[已有分页成员](../../packages/agent/src/work/ledger.ts#L44)、[公开 Tx](../../packages/agent/node_modules/@earendil-works/pi-durable/dist/types.d.ts#L893)、[applyBatch 与 SQL COMMIT](../../packages/agent/node_modules/@earendil-works/pi-durable/dist/storage/sqlite/storage.js#L130)。以下成员名称均为拟议设计。

### 持久事实与读取方式

| 数据 | 唯一写入位置及边界 | 读取与恢复 |
| --- | --- | --- |
| 事项和派工 | WorkState(workId) 存 phase/state/outcome/revision、当前 assignmentId、latestProgressRef、latestReadyRef；AssignmentState(id) 存 attempt、sessionRef/taskId、cursor、源绑定代次、报告尾页和计数。把不常改的大 brief/context、正文、sourceMessageIds、artifactIds、历史 inputIds 分成不可变内容、分页关系或按 ID 的成员。每次更新有界的状态头，不把这些数组嵌回热文档。 | 更新状态时校验当前派工；原 Work/Assignment DTO 在查询边界组合，包含完整 progress、brief 和原 ID 列表。运行、休眠、终态的 task 继续以 Pi tasks 为准。 |
| 报告和审计 | 每个已接收的 Report（包括人工/工具 progress、question、permission、artifact、ready、blocked、failed，以及取消/改派后的迟到报告）保存一次。沿用全局 report.id 唯一性，以其摘要寻址并核对完整 ID/归属。保存当前规则产出的正文、证据、稳定次序和关联；迟到报告保留原始输入。过大的单条正文或 evidence 以序号分块，建议每块 ≤64 KiB，manifest 记字节数、块数、摘要，UTF-8 字节可逆重组。大对象本身的写量按本次 payload 记账。 | 按派工建顺序页，仅放固定长度地址与接收序号，每页先取 32 项或序列化后 8 KiB，先到即封页；热头只记尾页号/计数，页号可直接寻址。全局接收序号是独立小计数，同批多条另记 ordinal，晚到也有序。跨派工历史按此序而非远端时间合并。迁移期间保留旧数组顺序。 |
| 工作流 | inbox、effect、审批凭证、attention、artifact、已发送输入和已处理请求按稳定 ID 存；按 owner 维护分页关系与只含未完成项的就绪目录。report 引发的 inbox 指向 report.id，提交给 Pi 时组装原提示。卡片保存原问题、选项和决议或其不可变引用。大文本引用同一内容，保持交付时核验路径/哈希。 | 由同一个事务维护成员与目录，空队列移出目录，可按键核对；按 workId/assignmentId 找未结项以取消或核销。例行保留 enabled/nextRunAt，聊天消息沿用原近期窗口与归档，Pi entries/submissions 继续负责会话历史及输入幂等。 |
| 可见序号与投影 | 一个小的可见 seq 和本次变更描述指针（对象 ID、revision、类别；多项用有界页）与业务事实同批。审计独有变化沿用旧的不可见语义。最新手动进度引用与 self 的 live 状态分开；typing、工具运行秒数、短时进度、lastPollAt、调度堆都是可重建内存。 | 重启以 seq 加当前权威成员构造首快照；最近变更内存环只加速在线交付。掉序/缺环时走 sync。手动汇报全部可查，视觉变化可合并；self 正在执行时重新订阅 LiveDoc，已结束状态从持久事实恢复。 |

为枚举 Bot 下的事项、事项下的历次派工建按创建序的定长 ID 页；冷查询只读所需页。启动只读活跃目录、待处理 intent 和最近消息，按需组装协议首屏。对有成千上万已结束事项的旧协议完整 snapshot，要单列其 DTO 物化成本。存储热路径禁止调用 ledger()/copy(l.data)、拼装所有报告或按全派工过滤。迁移后仍然直接读写 l.data.works/l.reports 的路径会破坏单一事实，切换前逐一改走同一套访问函数，包括 bot 删除、升级谱系、导入、迁出清理。

work_detail 仍按当前契约取最近 25 条非 progress，按派工保留非进度引用页；改派 handoff 取原顺序最后 8 条。work_review 由当前派工最新 ready 引用取正文及证据，仍须显式验收。runTrigger/requireCurrentReport 按 report 地址查归属；self 用最后手动进度和已见输入标记；取消通过派工下未结 inbox/effect 目录核销。历史导出遍历指定 Bot 的页，按原 manifest 顺序组装 schemaVersion 1，固定冻结版本后流式计算校验；旧端若需完整 bundle，只在显式迁移时物化。 [工具读取](../../packages/agent/src/bot/tools.ts#L281) · [交接与取消](../../packages/agent/src/runtime/app.ts#L2535) · [验收](../../packages/agent/src/runtime/app.ts#L3023) · [迁移进出](../../packages/agent/src/runtime/app.ts#L3750)

### 每条报告的提交契约

首切片抽出同一入口，参数为 report、可选的绑定标识和 expectedCursor，返回 duplicate/audited/applied 及提交后的变更引用。在目标后端，一次立即持久的 root.commit 内重读来源、派工和事项，检查租约/代次、游标及全局 ID，按上节矩阵决定接受或只审计。写不可变报告、顺序页、派工游标、事项引用和应有的产物/卡片/消息归档/inbox/effect，最后增加可见版本。需要新建 effect task 的分支用同一 tx.createTask 绑定；延后调度则同批写可发现的 outbox 意图，恢复再原子绑定 task。插入后从 tx.doc 重新取得草稿引用。重复且无待修游标时零业务写。只有已确认 COMMIT 才触发 UI、定时器或远端发送。版本不符则重新从持久位置拉取。

一次新进度只写一份新正文、一个有界索引页、固定数量的热头和数据库 B-tree 页。封页后的旧报告/旧索引页在后续进度中触碰次数目标为零。SQLite 索引深度、分裂、WAL 自动回写会造成离散峰值，不能承诺每次固定字节数。报告文本特别大时用同批多块，或先写不可见不可变块，验齐摘要后在同一发布事务写 manifest、游标和各派生；断在发布前只能有未引用的暂存块，恢复复用或清扫，读端绝不能解引用半条报告。

### 桌面、多机与 T3 的旁路

- 单一提交后发布器按可见 seq 串行读取受影响 ID，更新内存视图。纯进度发送现有 work.updated，只组装该 Work。cursor 属消费元数据，sync 返回已提交的精确值；必须让在线订阅者看到 assignment、artifact 等当前事件格式无法表达的字段变化时，用一致版本的完整 snapshot 作兼容刷新。复合变更先组装一致视图再发布，避免分事件遗漏或同 seq 被客户端去重。仅 ready/sync、状态缺口、宽变更等才走完整组装。若旧客户端需要逐游标同步，用能力协商增加批量变更载荷，旧端走一致快照；常用客户端的正常进度不得每条退化到快照。对复制成本单列完整 Work 大小（尤其 context、artifactIds）与整份 Snapshot 大小，持久存储的写量不应受其影响。 [事件定义](../../packages/agent/src/protocol.ts#L466) · [桌面应用事件](../../apps/desktop/ui/state/runtime.ts#L124) · [旧 watch](../../packages/agent/src/runtime/app.ts#L652)
- MultiHostManager 的 onLocalAgentEvent、applyRemoteDeltaEvent、emitMergedSnapshotNow 及 saveRemotePeerCache 要作为同一改动验收。权威机从同一变更描述生成受可见范围约束的事件；接收机按 hostId/ownerEpoch/源 seq 和批内序号去重，维护本地发射序号。现有 event.push 接收路径直接应用 event，需实测并补足源前序/重放握手，旧 peer 走 snapshot.sync.res 对账。断线、序号缺口、host 易主或 epoch 不明时刷新权限和可见集合后替换。离线展示缓存按 peer/epoch/对象分成员，只持久更新离线展示所需的已变化字段；首次快照按 generation 暂存、完整后切指针。缓存可丢弃并重同步，不能驱动审批或执行。取消逐条全 peer JSON 写和 emitMergedSnapshotNow，离线仍可显示最后成功持久的视图。 [接收端](../../packages/agent/src/multihost/manager.ts#L2681) · [缓存文件](../../packages/agent/src/multihost/identity.ts#L487)
- T3 的 ref/owned runs、发送前 intent、clientRequestId/runId/messageId、queued/steered、待答 request 和处理回执拆为按派工/输入/请求的小成员。传输 poll 的限频只在内存。为 connector 提供 Session 内事务适配器，按原 ID 接收入站 feed；远端响应可能是瞬时的，必须先把可重放的事件持久接住。对单事件可与业务接受同批。一次响应有多事件或连接器先于消费者写入时，同批记录来源状态与有序待消费引用，正文只保存一次（原始输入需要规范化时另外保留必要差异）；消费时原子标记已处理、归档引用、更新业务游标。feed 的“已接收”和 assignment 的“已应用”是两个水位。重开先排空未消费尾部，再拉取。未知 cursor 按序重播，跨派工 ID 冲突隔离。原 waiting ID 使用 reports.length、resolvedRequests 及 obsoleteFailures 依赖历史，须迁移稳定序数、待决映射和取消过滤标志。外部动作按原稳定 ID 发出，结果未知先查远端，无法确认的标为待核对，禁止盲目再发。仅观察指纹完全相同、没有新语义的采样可合并；所有已生成 report.id 都保留。目标模式禁止双写旧 JSON 历史。共享 DurableRecords 的 ACP 保持原权限失效/重放语义，迁移其写入端时独立验收。 [T3 events](../../packages/agent/src/connectors/t3code.ts#L338) · [T3 请求同步](../../packages/agent/src/connectors/t3code.ts#L443) · [旧记录幂等](../../packages/agent/src/connectors/support.ts#L35)

## 3. 进程内 pump 和旧任务迁移

存活的 sidecar 已提供单数据目录写者锁，pump 每轮的休眠是调度信息。待处理 inbox、例行的时间戳、effect intent 及 `taskId`、事项启动和 poll task 都另有持久事实。迁移只替换全局 `deepbot.pump` 的唤醒方式，复用 `tick()` 的 inbox、effect、前台投影、routine 顺序和业务判断。遵守多机 `assertBotExecutable` 的租约/冻结边界，启动第一轮前完成既有权威核验。 [单写者入口](../../packages/agent/src/main.ts#L29) · [旧 pump](../../packages/agent/src/runtime/app.ts#L218) · [启动恢复](../../packages/agent/src/runtime/app.ts#L503) · [tick](../../packages/agent/src/runtime/app.ts#L3104) · [self 停止恢复](../../packages/agent/src/runtime/app.ts#L4326)

1. **启动迁移**。保留历史 `deepbot.pump` v1 的兼容定义，内存模式下 tick phase 只走终态，abort handler 保留；兼容模式才执行旧循环。`Harness.open` 会把上次崩溃留下的 `running` 改成 `pending`，默认暂缓普通调度。尽早通过 `harness.inspect` 或分页 `tx.scanTasks` 找到所有本 root 的非终态同名任务，核对任务种类和归属后逐个 `abortTask`。包括无 `pumpTaskId` 的孤儿、重复 ID、旧指针已完结或指向其他种类。清理限于已确认 kind 和 root 的任务，状态保留终态记录。公开 `Tx` 无 `setTask`，用公开 scheduler API。`harness.waitForTask` 会隐式 resume，`Conversation.abort/waitForIdle` 等入口也会；因此先完成旧任务标记、连接器配置、历史迁移、self 取消恢复和多机初始化，再设置 Ledger watch、启动 Harness 并等待旧任务终态。确认后一次局部提交清掉 `pumpTaskId`。迁移期间暂缓对外发布，清理提交后按最新 Ledger 值发 `ready` 和首个快照，再启用 watch 广播并启动首轮内存 tick，按现有序号规则补发期间的变化。若等待失败，输出任务 ID/状态并让启动失败可重试；兼容定义始终阻止旧 task 调用业务 tick。任何迁移中断后再次启动都会重新扫描，已终态不写。 [公开 Tx](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/pi-durable/dist/types.d.ts#L893) · [任务 open/recovery](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/pi-durable/dist/harness/scheduler.js#L211) · [abort 语义](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/pi-durable/dist/harness/scheduler.js#L377) · [waitForTask 会 resume](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/pi-durable/dist/harness/harness.js#L211)
2. **运行与唤醒**。每个 app 一个最早截止时间 timer、一轮在途处理和一个 pending 信号。启动在开放流量前订阅提交、读取活跃目录建堆，再比对序号补扫订阅窗口。inbox.due、routine.nextRunAt、effect 重试截止取最小值；事项仍用持久 poll task 时由 Harness 独占该截止时间，切成长驻模式后才将该次 poll 的等待交给内存调度，绑定代次内只保留一个消费者。新提交、许可释放、前台 LiveDoc/entry 变化、900 ms 展示窗口到期、联网解冻都能重新设 timer。前台订阅未覆盖的信号先限于有活跃 run 时只读兜底。无待办时不设周期 pump。超长截止分段设 timer，每次唤醒按墙钟重算；系统 resume、时钟跳变与重连做只读补扫。到期只认重新读取的持久版本。deadline 提前、同轮提交新 inbox 或重入时合并再跑一轮。慢远端 I/O 交给按 assignment 串行的任务，tick 只推进本地 intent；限制每轮处理数，未完成立即续跑，按线程轮转。每个错误单独退避，pending 不能在最后检查与排 timer 的间隙丢掉。生产 tick 与手动调用共用入口，关闭/存储 fatal 停止唤醒。

3. **关闭**。设置 `closing`、清 timeout、禁止新 tick 和新唤醒，先 signal 到期等待/可取消读取及 `interruptAnswer` 的等待边界，再 join 在途 tick。对入队提交等待结果，回调内重读目标和截止时间避免读到过期的合并聊天批次，事务外的异步准备结果只能应用到同一版本的待处理输入。保持 Harness 在 join 期间可用，随后停 watch、关 Harness 和连接器并释放主程序锁。核对任务等待与 `close()` 不相互等待，给无法及时取消的 I/O 明确超时和重开恢复路径。存储关闭/失败时停止内存调度的重试。 [close](../../packages/agent/src/runtime/app.ts#L3569) · [消息中断与提交](../../packages/agent/src/runtime/app.ts#L3110) · [依赖失败收敛](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/@earendil-works/pi-durable/dist/session/session.js#L294)
4. **崩溃恢复**。首轮根据持久数据补扫，inbox 用 `input.id` 作会话提交请求 ID，与出列同批；例行以 `routine:<id>:<nextRunAt>` 同批写触发和停用/下次截止，延续当前重启时只触发到期这一轮的行为。缺 `taskId` 的 effect 同批建 task 与绑定，已有活动 task 凭 Harness 恢复。验收旧库中 taskId 与任务状态的对应关系，若存在悬空/终态而 intent 还在，先判断 effect 及外部执行状态，再按原 ID 修复，避免发出第二个 live tracker。事项继续走 `assignmentTask.start/poll`，保留额度、旧取消/等待、重连与注册失效执行器收尾。无任务时 kill 再起也无需依赖上次 timer 的状态。 [inbox 原子提交](../../packages/agent/src/runtime/app.ts#L3140) · [effect task 与例行](../../packages/agent/src/runtime/app.ts#L3227)

## 4. 独立评估事项轮询和 T3 写入

| 来源 | 初始量级与采集法 | 实施决策 |
| --- | --- | --- |
| `deepbot.assignment` 空 poll | 基准剥离 pump 后约 0.36 MiB/5 s/个事项，约 0.07 MiB/s/个。按 2 次状态提交 × 7 帧 × 4120 B ÷ 0.75 s 估到 0.073 MiB/s/个，5 个约 0.37 MiB/s，实际受外部耗时、合批和 auto-checkpoint 影响。300 ms 准入等待另测，同样假设约 0.18 MiB/s/个。按任务种类和 phase 数 `running`/`sleeping`，单事项 `events` 无结果、5 个事项和长期容量等待分别留样；监控 self 零个 `yield` 时额外写入。 | 进程内 pump 完成后，若 5 个稳定事项的空 poll 实测 SQLite WAL+主库长期均值超过 0.5 MiB/s，独立试验同一个持久 poll task 保持 running、以有 abort signal 的内存等待维持约 750 ms，正常轮无状态提交。保留 task 恢复、停止/丢失处理与准入限制，验证长驻任务公平性、关闭能 join、连接器 I/O 有超时、进程重启能重新占位。只调间隔也可降低开销，需同时满足活跃汇报可用延迟。 |
| T3 `connectors/<connector>/<hash>.json` | `events` 的成功拉取约受 `pollMs=1500` 限制，每次最终 `records.put`，仅 `lastPollAt` 变也重写；每个新 `DurableRecords.report` 又可能 `.put` 一次。`writePrivateJson` 写完整临时文件、flush 同步后 rename。`reattach` 本身也读远端，单列网络读取与 CPU。五个稳定事项顺利每 1.5 秒拉取一次时，若每文件 32 KiB/256 KiB/1 MiB，约为 0.10/0.83/3.33 MiB/s 的 JSON syscall 写入，外加产生新报告时的同期写入。需要用 mock T3 MCP 响应和合成历史测大小、重复/变化轮次、每次 rename 对应的成功 `write*` 与 `fsync`。基准 `summarize-trace.py` 只认 SQLite 文件，应单独扩展解析器统计 `.json.<uuid>.tmp`。 | 过渡期可先把 lastPollAt 移入内存、以单轮业务变化合并 put。目标阶段必须接入上节的单份报告存储；用旧文件作为一次性导入源，记录哈希和迁移水位。send、cancel、respondRequest、同步权限也要切换。再以总 syscall、每条新报告以及空 poll 零文件写判断成效。 |

当前阶段没有 T3 生产 JSON 字节归因，无事件估算用于选择测试，不作为实测结论。 [T3 events/reattach](../../packages/agent/src/connectors/t3code.ts#L327) · [DurableRecords](../../packages/agent/src/connectors/support.ts#L35) · [JSON 拷贝与同步](../../packages/agent/src/runtime/private-json.ts#L9)

## 5. 验收执行单

### 环境与采集

1. 从 [原调查复跑命令](report.md#隔离复现) 起步。基线用同一个安装包 Node/SQLite/依赖重跑一次，候选和同源码对照在独立数据目录复用同一脚本逻辑。保留原 [repro-installed.mjs](repro-installed.mjs) 的旧行为断言，另备参数化候选脚本。每臂每次从独立的新合成库开始，预置 380 条 `40_000` 字节历史和相同活跃工作，确认稳定后的首个 base 大小、当前尾深、页大小、SQLite 设置、脚本和源码哈希。第一组保持原 5 秒/5 秒/四条节奏用于对账，再跑 60 秒稳定窗口、指定尾深、并行和混合负载。每种性能用例至少三轮，短延迟对照每臂至少 100 次协议交互。保留每轮结果及中位数、P95/P99、最大值，分别保存 trace 与无 strace 的计时结果。
2. 在 `bwrap` 独立数据根、无外网及替身执行器中采样。用 `Storage.commit` 记录**确认存储的**应用 batch、修订、来源和候选耗时。用 [sample-wal.py](sample-wal.py) 的框架采合成进程 WAL 帧与 `/proc`，用 `strace -f -ttt -yy` 捕获 `write,writev,pwrite64,pwritev,pwritev2,fsync,fdatasync,ftruncate,rename,renameat,renameat2`，按成功返回字节和路径聚合。门槛覆盖自然 checkpoint 主库回写，受测窗口结束后追踪到周期内产生的 WAL 已回写，单列关闭/人为 checkpoint 的尾账。真空闲窗口剔除种子写入、启动迁移与恢复，完整持续 60 秒，并用任务、提交及连接器计数证明没有活动。
3. 用 `pnpm --silent verify env start` 的合成实例、`api call message.send`、`api snapshot` 与 `logs read --source protocol`/`agent` 核对 ack、回读及恢复，`env restart --scope all --run "$R"` 验证同一合成库重开。正式产品改动验收可用 `ui run work-flow`、`work-deliveries`、`attention-flow`、`bot-routines`、`chat-send --target native` 和并发刷新原生操作。`work.cancel` 在合成库实际执行时使用 `--apply`。模拟连接器和精确故障注入复用隔离 harness 与 `runtime.test.ts`/`test/connectors.test.ts`。`verify check` 应在最后一次产品改动后通过，归档各轮 JSON、trace 汇总、版本与 `evidence report`，视觉未覆盖的项目如实记录。 [功能地图](../../references/features/README.md) · [verify 用法](../../skills/verify/SKILL.md) · [已有回归](../../packages/agent/tests/runtime.test.ts#L2536)

### 量化门槛

| 场景 | 建议通过条件 |
| --- | --- |
| 同安装基准四条短进度，base 后至少余 4 个增量位 | 4 次 `LedgerDoc` 小 delta、0 次汇报引发的 base，四条审计有序且游标到最后一条。≤ 4 KiB/笔（短合成文本），首切片短跑固定原任务调度与四条输入节奏，WAL+主库整阶段目标 ≤2 MiB（基线 235.54 MiB，根据原空轮速率此值接近调度底噪，超线须同时列匹配空轮净额）。复杂汇报的 patch 额外按新增证据/消息正文计，任何历史 payload 重复序列化都须说明。 |
| 原 32 阈值的异步实时流 | 至少 100 条真实 poll 逐条到达，不把 100 条合为一个事务。干净 base 后单来源观测 32 delta、下一笔 base，覆盖 31/32/33 和 64/65/66/67，另在 31、32 尾深关停再读写。再跑五事项交错、期间有 self 活动投影、前台提交、一次审批及一笔到期例行，全程标记 base 的原因，分列业务导致的强制 base。混合以 `LedgerDoc` 全部修订比对边界。 |
| 分区后的活跃段 | 每种布局真实异步输入 ≥100 条，另连续 10 分钟、1 和 5 个并行事项。在 0、约 14.54、约 145.4 MiB 历史间交叉“同一派工历史量”和“其他事项历史量”，固定短报告及其他负载。每组都跨页 31/32/33、字节容量前/恰好/超过 1 B、Doc 尾深 32/33/66、SQLite 1000 帧前后；长证据和单项大量 artifact 另测。净 (活跃－匹配空 poll) WAL+主库 syscall ≤0.10 MiB/短进度，混合工作流 ≤0.20 MiB/报告（大 payload 单列）；同时报原始总量、MiB/s 和尾账。14.54→145.4 MiB 时同样负载的三轮中位每条净字节比 ≤1.5；固定历史总量换到本派工同样验。普通短报告单 SQL 提交 WAL 帧字节目标 ≤256 KiB，按每事务及滑动 1 秒报峰值、主库 checkpoint 峰值和时长。旧冷页和全局 LedgerDoc 的报告写入均为零。 |
| 真正空闲 60 秒 | 启动回收和已知 checkpoint 完成后开始，传入零命令、零到期 routine、零 live run/assignment、零 inbox/effect，且无连接器变化。调度 task 更新、业务修订、SQLite WAL/主库 syscall 字节、T3 JSON 与 peer 缓存写均为 0。另测 1/5 个无事件事项，分别列任务状态成本及 T3 空轮文件写（目标 0），避免混入真空闲。对账约 9.2–9.5 MiB/分钟的旧 pump 空闲 WAL 推算，直接实测新旧 60 秒。异步账本观察/诊断输出不计为 SQLite 写，仍记录进程 I/O 与 CPU。 |
| 交互延迟 | 以同机基线和同 cadence 对照，在空闲及有进度/跨 base 的窗口，测 `message.send` 请求进入 sidecar 到 ack、首个本人气泡事件/原生呈现，以及 `attention.reply` 的确认和 `sync` 的快照。协议 ack/首可见事件 P95 ≤ 基线 P95 + 20 ms 且 ≤ 100 ms，P99 ≤ 200 ms；报告同时落盘的最大值及事件循环 P99。设测试信号监测本地可执行的 inbox/routine/effect 从可运行到开始处理 P95 ≤ 350 ms + 50 ms，P99 ≤ 750 ms（保留聊天 debounce、退避与等待额度，单列 connector RTT）。T3/ACP 汇报从 mock 可供读取到本地可见 P95 不比同 cadence 基线多 100 ms；测试改为进程内 poll 时沿用。 |
| 回放与冷启动 | 同机比较 base 无尾、尾深 32、候选最大尾深及近似 2 MiB 尾链。隔离进程测 `Harness.open → ready → 首快照 → 首个到期 intent 抢占`，补采纯 `snapshot(LedgerDoc)` 物化、峰值 RSS。近上限重启的 ready P95 ≤ 同尺寸零尾版本 + 150 ms 且 ≤ 1.5 s（本地替身），RSS 增量 ≤ 32 MiB；记录 OS 页缓存冷暖，禁止借清宿主缓存影响并行任务。分区版在各历史体积重跑，计数首次 ready/首屏物化访问的审计页，除当前进度展示所需正文外应为零；分页详情读、离线缓存恢复、首个权威执行分别计时。峰值超标按读到的成员与页归因。 |

### 正确性和故障矩阵

| 注入 | 要查的持久事实和对外效果 |
| --- | --- |
| 单条进度、artifact、ready；带 40 条近期消息的审批/提问；无效产物 | 每条当前报告同 batch 推进 cursor。产物 ID 去重，非法路径仅有既有提示，ready 留在 `review`，通过后仅一条原交付消息；ask 消息及归档页同批一致，答复后原卡片关闭。 |
| 同 ID 重送、缺失/落后/未知 cursor、重复与新事件交错、同作用域并发 poll | 保留一条审计和一次投影，正常重复零账本写，旧库落后仅补一次 cursor，永不倒退；承接新事件时保持顺序。两个并发批次只有当前绑定且预期游标正确者可推进，另一批重读重新拉取。 |
| 拉取失败、回调抛错、SQLite 写前/写中拒绝、COMMIT 后丢回执、进程 kill | 后续事件留在最后一个成功游标之后。用 SQL 失败、硬杀以及假 storage 在原 COMMIT 后模拟失联分别验证已拒写和未知结果；恢复后最终 reports/cursor/产物/审批/inbox/task 均一致，同 report 原因的投影最多一次。 |
| poll 在途时取消、改派、启动中的旧派工取消、取消后迟到 `ready`/permission | 旧 report 留审计，旧 `sessionRef` 如晚到可被取消。新派工绑定、工作进度、当前产物和卡片不被旧数据修改；不支持取消者须确认已结束才开替换。跟踪任务终态和真正的执行器停止分开查。 |
| 发补充/审批外部动作成功，在本地确认前 kill；重复投递；请求失效 | 稳定 `effect.id`、请求 ID 和精确 report ID 关联原会话，恢复保持队列顺序，审批卡/授权限额/送达状态最多兑现一次。验证 T3 queued/steered、ACP 重启核销旧卡、self 停止后无新输入。记录替身观察到的外部调用次数以及可观察结果去重，后者的保证受连接器幂等能力约束。 |
| 正常旧 pump、缺指针/孤儿/重复、旧 `running`、标记后 kill、清指针前 kill、回退旧模式 | 新模式 ready 后仅一个内存调度，旧任务都终态，无周期写。重启迁移幂等。兼容/降级模式在同一库只创建或复用一个 pump，继续消费同一批持久 intent。 |
| 到期/未来 inbox 与一次性/重复 routine，缺 taskId 的 effect、待发 effect、等待资格的事项；tick 同时唤醒并关闭 | 在每条的提交前后 kill，按 ID 核对一次消费、到期延迟、未来任务不会提前、已提交的 task 仍恢复。两次同时 tick 最多有一轮在途，长 I/O 不影响其他事项或关闭完成。多机冻结/迁出时仍只由当前权威宿主执行，解冻后靠首扫/周期兜底补上。 |

## 分期实施、现有库迁移与降级

1. **先交付兼容切片。** 为 acceptReport 的共同入口定义上述事务契约，poll 带入来源与预期游标，其他入口不带 feed 游标；旧 Ledger 后端直接修改草稿路径，self.syncLiveProgress 改为局部更新。逐来源追踪 batch、最大 op 和复制字节。跑四条、100 条跨界、重复/迟到/写失败矩阵，保留原 32 阈值和格式。四条短跑的 0 次强制 base 是这步的验收点。工作流调用以后复用此入口，只替换底层访问。这个版本可直接退回旧读写格式。
2. **引入分区访问层与迁移工具。** 每个持久字段指定一个权威 writer，建立按 ID 获取、分页历史、当前进度、就绪目录和一致快照的读接口。把前述调用者（包括手动报告、self、effects、work_review、readLedger、启动恢复、缓存/快照和 Bot 导入导出）全部接入。在独立旧格式合成库做影子转换，验证新旧两端能构造逐字段相等的 Snapshot、work_detail、handoff 和迁移 bundle。检查可用空间（旧库、暂存分区、WAL 高水位、备份并存），按实际夹具测每 GB 迁移时间和峰值空间。只在目标分区通过验证后安排现有库切换。
3. **单写者下分批回填。** 选择可中断的维护窗口。先停止接收新写命令/外部投递，等待在途提交或按“结果未知”登记，停止 scheduler、连接器文件写和 peer 更新；写锁覆盖整个维护过程。保留未确认 requestId 供调用方重发。用一致 SQLite backup 加冻结 connector 文件清单记录旧代次，校验可打开。持久格式标记记录 sourceGeneration、旧根修订、connector 文件哈希、目标 generation、阶段、成员类型和下一偏移。旧根在生成暂存数据期间固定。每批最多 128 项或约 1 MiB 输入，单个超大对象走分块规则，批进度与暂存内容同 tx；同 ID/哈希可重跑，冲突则停在可定位的位置。旧单一 base 初次必须完整解码，量内存并允许一次只读物化后逐批释放输出缓存。历史序数取旧数组位置。旧 T3 JSON 有已生成但尚未入账的报告，应进待消费 feed；比较 ID/归属与原始、规范化后的内容语义，保留源顺序、旧游标、已发送输入和待决请求。仅在同源有证据时修补落后游标。标记未完成时下次启动先续跑或继续旧模式，不能同时开放两个 writer。
4. **核对并原子切读写。** 逐派工核对计数、顺序、report ID/归属及规范序列化正文摘要；核对 cursor 可达性、最后 ready/手动进度、跨页尾、卡片/审批/产物、effect↔task、输入/会话 submission、待消费 feed 数和请求去重集合。孤儿和未知游标输出清单，用对应旧语义回放验证，未解释差异禁止切换。按 Bot 比较快照、近期/分页历史、详情和冻结导出内容，忽略明确定义的导出时刻等非确定字段。完成后单个立即持久 tx 把 readGeneration、writeGeneration 和格式状态指向同一个已验证代次，记录校验摘要和 visible seq，再启动恢复、权威核验和首快照。新 reader/writer 在同一代次查所有成员。将剩余冷配置和聊天窗口迁至该代次独立的成员，替换启动时对旧 LedgerDoc 的 watch/snapshot；保留只读旧根供维护用，正常启动或任一热事务都不再物化它。遗留任务按既有 taskId/phase 找新记录。多机 staging 同样须校验冻结/切主回执、epoch、文件哈希及目录遍历，再发布；源机在结果未知时持久冻结。旧库和旧 JSON 在兼容窗口保持只读。
5. **投影、connector 与调度发布。** 权威业务切换时同时切 report、cursor、T3 接受/消费和可见变更指针的 writer。新投影 reader 兼容旧协议后再启用增量广播，先在两台合成宿主验证接收缓存、离线、重放、旧 peer 和迁主。独立开关切 pump 并回收所有旧任务。旧模式恢复时先 drain 内存 tick，再按 root/kind 扫描和修复并确保只有一个持久 pump。分区访问层要同时支持两种调度模式。事项 750 ms 无事件状态写按独立门槛决定是否再做长驻 run/内存等待；仅在活跃时保留 poll 唤醒，重启依靠持久 task 和 cursor，I/O 超时、abort 和任务公平性需验证。进一步改普通表或优化 SQLite 页布局，均以同量纲 trace 定位到页/索引开销为前提。
6. **故障与降级。** 切换前恢复旧 generation，暂存记录可在下一维护窗口核验复用。切换后优先用同版本兼容 reader、快照发布器或旧 pump 运行在当前权威代次。旧二进制不了解新代次，启动器须在拿锁后、启动旧写者前检查格式；若旧启动器可绕过检查，切换时将旧数据根隔离并由版本选择器管理唯一可写入口，禁止直接在新根启动旧程序。需要真正降版时，在维护锁下从**当前**新事实生成旧式 LedgerDoc、消息归档、T3 JSON（含待消费和已消费事件顺序），恢复原 requests/seq/cursor、effect/task/submission ID 与审批使用标记，使用当前库的一致副本以保留 Pi ID 空间和会话表。按同一核验清单及旧版启动/replay 验证。文件与 SQLite 跨域，用暂存数据根、完整性 manifest 和单一原子根指针切换，fsync 文件和父目录，恢复时指针只选完整代次。切指针前保持新库权威，切后旧库单写，重升以后者为源重新迁移。仅恢复旧备份会丢切换后事实。旧格式装不下或核验未通过时保持新代次只读/同版本兼容运行，记录失败项。备份清理另行安排。

**迁移及多机放行演练。** 在每个批次末、校验后、切指针前后、首个新报告后和反向转换生成 JSON 中途分别硬杀隔离进程。重开后检查 writer 个数=1、已接受报告数/正文哈希、待处理请求/审批/effect 数及执行结果，并完成“旧→新→写入→旧→再升”的闭环。双机同时观察进度/卡片/产物，制造乱序、同 seq 多项、重复、缺口、断线、离线重开、目标已切主而源未获回执；对照两端权限范围内的 sync 快照、离线缓存和 manifest，旧宿主执行数=0，正常进度逐条全局快照/peer JSON 重写数=0。以 trace 同列发送端及接收端 SQLite、JSON、IPC 字节，额外填大 Snapshot.works/context/artifacts，排除只把全量复制移到协议或接收机的情况。

## 跨文档隔离实测

本轮使用工作树依赖、Node v26.13.1 / SQLite 3.54.1，在只读根挂载、断网和私有数据目录中运行。每组预置不同历史，逐条提交 70 条相同短进度，正文、32 项索引页、派工头、事项头、可见指针分别是独立 family 成员；事务每次 await，未把 70 条合批。种子预先 checkpoint，计量含末尾强制 checkpoint，按原脚本对成功 pwrite64/pwritev 返回值求和。以下是各布局单轮的机制探针；原安装版 58.89 MiB/条来自完整业务流程，两个实验工作量不同。

| 历史布局 | 70 条 WAL + 主库 syscall 字节（含尾账） | KiB/短进度 | 单批修订内容最大值 |
| --- | ---: | ---: | ---: |
| 无历史 | 2,768,240 | 38.6 | 209 B |
| 其他派工 380 × 40,000 B | 3,719,384 | 51.9 | 210 B |
| 本派工 380 × 40,000 B | 3,674,064 | 51.3 | 211 B |

三组中单成员修订内容最大均为 57 B，索引页放短 ID。修订内容大小不含地址、元数据和 SQLite 页开销。阶段边界使用毫秒时间戳，最后几次写可能被分到尾账，所以表中统一合计两个窗口。SQLite 的索引和页写开销比业务 JSON 大，也受库大小影响。另加一条模拟需要 effect 的事件，同一 seq 落 6 个文档修订及一个 task；重复提交无新修订。给 SQLite 装临时触发器，在下一笔的第四个文档修订插入时拒写，此时已执行 task 写和前三个文档插入。关闭并重开 Harness 后，上一笔的报告、尾页、cursor、事项/投影指针、effect 和 task 仍匹配，失败的报告/effect/task 均不存在。此处验证本库 SQL 回滚和重新物化。真实审批规则、外部请求结果未知、硬杀恢复、三轮性能分布及多机端到端仍由上文矩阵验收。 [脚本](probe-partitions.mjs) · [逐组结果与 syscall 分项](probe-partitions.json) · [先前单账本探针](probe-report-transaction.json)

从仓库根目录复跑，无需启动应用。每次使用全新的合成目录。

```bash
report="$PWD/reports/deepbot-disk-writes-2026-11-26"
probe_dir=$(mktemp -d /var/tmp/deepbot-arch.XXXXXXXX)
for mode in empty other same; do
  bwrap --ro-bind / / --bind "$probe_dir" "$probe_dir" --unshare-net --clearenv \
    --setenv HOME "$probe_dir" --setenv PATH /usr/bin:/bin --chdir "$probe_dir" -- \
    /usr/bin/strace -qq -ttt -yy -s 0 -e trace=pwrite64,pwritev,fdatasync,fsync \
    -o "$probe_dir/$mode.trace" "$(command -v node)" "$report/probe-partitions.mjs" \
    "$probe_dir/$mode" "$mode" > "$probe_dir/$mode.json" || exit 1
  python3 "$report/summarize-trace.py" "$probe_dir/$mode.json" "$probe_dir/$mode.trace"
done
```
