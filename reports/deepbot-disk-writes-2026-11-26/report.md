# DeepBot 持续写盘调查

调查时间为 2026-11-26 晚间（UTC−08:00）。运行中的安装版为 `1.0.0-20261126.221609`。生产采集只使用文件属性、进程 I/O、SQLite WAL 结构和修订元数据。复现使用合成数据，报告目录中的文件是本次交付物。

## 结论

**高写量来自会话账本 `deepbot.ledger` 的完整 `base` 修订频繁重写。** 23:15:47 起的 45 秒采样有 26 个大事务，都是两次一组，组内间隔 341–368 ms。每次产生 3733–3735 个 WAL 帧，约 14.7 MiB，合计占该窗口所见 WAL 帧字节的 96.3%。另一个 40 秒窗口直接对齐到约 14.56 MiB 的 `base` 修订变化，其中 19 组是修订号连续、字节数相同的两次 `base`。安装版隔离复现表明，一条事项进度经 `acceptReport` 写一次账本，紧接着保存 `assignment.cursor` 再写一次账本，足以产生这一形态。生产大事务与该路径吻合，具体汇报和所属执行器尚未逐笔归因。 [45 秒 WAL 与进程采样](live-wal.json) · [40 秒 WAL 与修订采样](live-checkpointed-ledger.json)

**真正空闲时也有小写入。** 空闲 `deepbot.pump` 的 `tick()` 没有账本变化时跳过投影提交。pump 本身每轮仍持久化唤醒进入 `running` 和下一次 `sleeping`。在全新隔离实例，15 秒有 86 个 WAL 提交，每个 7 页，合计 2.37 MiB，约 0.16 MiB/s。持续运行的事项等待轮询也有类似的任务状态写入。 [pump](../../packages/agent/src/runtime/app.ts#L218) · [只读投影预检](../../packages/agent/src/runtime/app.ts#L3405) · [隔离空闲采样](verify-idle-wal.json)

## 安装版本与路径

- `/proc/2759252/exe` 指向该版本的 `native/DeepBot`。子进程 `2759268` 执行同包的 Node `v26.13.1` 和 `agent/src/main.ts`。Node 内置 SQLite 为 `3.54.1`，安装依赖 `pi-durable` 和 `chord` 均为 `1.5.0`。`GIT-HEAD` 为 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`，包源码指纹 `bf77b1bfc67d6bda797c0e4650164cb6f7c02b8685364c2570895b52b0162a27`。入口、数据目录、运行时、账本和连接器相关的七个文件已与当前工作树按 SHA-256 对照。 [版本与逐文件散列](running-build.json)
- 运行进程持有 `~/.deepbot/session.sqlite`、`session.sqlite-wal` 和 `session.sqlite-shm`。`main.ts` 经 `DeepBotApp.start` 打开 `openSessionStorage`。账本存于 `documents` 和 `document_revisions`，任务状态存于 `tasks`，Pi 对话与执行条目另有 `conversations`、`entries`、`submissions` 等表。 [入口](../../packages/agent/src/main.ts#L50) · [数据目录](../../packages/agent/src/runtime/data-directory.ts#L9) · [存储入口](../../packages/agent/src/storage/session.ts#L5)
- 发送流畅度修复已经进入安装版。直写草稿的聊天热路径通常提交 `delta`，`LedgerDoc` 在累计增量到阈值 32 或根结构、顶层 `data` 被替换时强制 `base`。通用 `mutate` 先将整账本克隆到普通对象，变化后 `Object.assign(draft, copy(next))`，其中包括整体重设 `data`。事项进度和 `cursor` 使用这个通用入口。每次重写旧 `base` 时，SQLite 存储删掉该 `history: "latest"` 文档的旧修订，再插入新的完整文档。 [此前修复](../../test/chat/2026-11-26/203407-chat-send-smoothness-fix/report.md) · [账本策略](../../packages/agent/src/work/ledger.ts#L79) · [通用写入](../../packages/agent/src/runtime/app.ts#L1131) · [事项轮询](../../packages/agent/src/runtime/app.ts#L393) · [汇报入账](../../packages/agent/src/runtime/app.ts#L2781)

## 生产采样

| 窗口 | 观测 |
| --- | --- |
| 23:15:11–23:15:47，36.03 秒 | Node `write_bytes` +770.63 MiB，`wchar` +753.17 MiB。WAL mtime 观测变化 259 次，主库 24 次。 |
| 23:15:47–23:16:32，45 秒 | Node `write_bytes` +838.25 MiB（18.63 MiB/s），`wchar` +820.70 MiB。WAL 共 535 次提交（11.89 次/s），其中 475 次各 7 页，26 次各约 14.7 MiB。有效 WAL 帧至少 396.07 MiB，WAL 观测到 26 次重用，文件长度始终 19,417,592 B（18.52 MiB）。主库 mtime 观测变化 34 次。 |
| 23:17:11–23:17:51，40.01 秒 | 432 次 WAL 提交，包含 38 次捕获完整的大事务。读取到 40 个不同的账本 `base` 修订快照（含窗口起始快照），其中 19 对为相邻修订号且等长。主库元数据显示当时有 5 个非终态 `deepbot.assignment`，另有 1 个 pump。 |

第一、第二窗口采集 `/proc/<pid>/io`。第二、第三窗口每 12.5 ms 检查 WAL 索引的提交计数、代次和 backfill 水位，只读取每帧 24 字节结构头。第三窗口在只读挂载内用 `immutable=1` 查询已 checkpoint 的主库，查询字段为修订号、`octet_length(content)` 和任务种类、状态计数。查询得到的是字段长度元数据。8 次并发 checkpoint 下的元数据读失败被丢弃，1 次提交缺帧大小。mtime 采样次数和可见 backfill 次数受采样间隔影响。 [文件与进程采样](live-metadata.json) · [采集脚本](sample-wal.py)

安装包 Chord 的 SQLite driver 使用 `journal_mode=WAL`、`synchronous=NORMAL`、`wal_autocheckpoint=1000`，关闭时调用 `wal_checkpoint(TRUNCATE)`。小事务会逐步堆积 WAL 帧。大事务单笔超过 1000 页，提交后触发自动 checkpoint，SQLite 将脏页回写主库，并在读者允许时于后续写入重用 WAL。固定的 WAL 文件长度和主库 mtime 更新符合这个过程。应用账本的 `base` 和 SQLite WAL checkpoint 是先后两层操作。WAL 有效帧字节、进程 `wchar`、`write_bytes`、NVMe 物理写量是不同计量口径。 [安装版 SQLite driver](/home/swj/.local/opt/DeepBot/1.0.0-20261126.221609/agent/node_modules/.pnpm/@earendil-works+chord@1.5.0/node_modules/@earendil-works/chord/dist/sqlite/node.js#L154)

## 隔离复现

1. `pnpm --silent verify env start` 成功启动 `761359d5de3bbf40`，源码指纹 `b88afd542ce5742fc6eb869a008458b0915fe6b18b0332639d68a8b623cb2334`，使用本地模型替身。空闲 15 秒为 86 次提交，4,096 字节页每次写 7 帧。通过 `verify api call message.send` 发合成关键字 `DEEPBOT_VERIFY_WORK` 后的 12 秒共有 132 次提交、4.04 MiB WAL 帧，最大一笔 19 帧。`api snapshot` 确认合成事项到达 `review`。 [空闲](verify-idle-wal.json) · [有任务](verify-active-wal.json) · [API 回读](verify-snapshot.json)
2. 使用同一安装版 Node、源码和依赖，在 `bwrap` 的隔离数据目录中预置约 14.54 MiB 合成账本，由本地模拟执行器通过真实 `assignmentTask.poll` 送入进度。脚本记录实际保存的文档修订和任务状态。`strace` 只用于该合成进程，按文件聚合成功写入字节和同步次数。 [复现脚本](repro-installed.mjs) · [结构化提交记录](installed-repro.json) · [按文件系统调用汇总](installed-repro-syscalls.json)

| 安装版隔离阶段 | 时长 | SQLite 提交 | 账本 `base` | WAL syscall 写入 | 主库 syscall 写入 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 大账本、空闲 | 5.00 s | 28（14 轮 pump） | 0 | 0.77 MiB | 0 |
| 大账本、事项轮询无新事件 | 5.00 s | 40（14 轮 pump + 6 轮事项轮询） | 0 | 1.13 MiB | 0 |
| 大账本、4 条新进度 | 7.29 s | 38 | 8，每条进度 2 次 | 118.85 MiB | 116.69 MiB |

进度阶段的 8 次 `base` 每次约 14.54 MiB，WAL 同步 16 次、主库同步 8 次。整个阶段每条进度平均产生约 58.9 MiB 的 WAL 加主库 syscall 写入，包含小额调度写入。安装版合成脚本退出码为 0，断言了空闲和无新事件阶段没有文档写入、四条进度产生八个 `base`、游标指向最后一条，原始 syscall trace 位于 `/var/tmp/deepbot-write-repro.PB7rkpep/sqlite.strace`。Agent 检查 5/5 通过。`evidence report` 为 `incomplete`，缺 UI 检查、原生场景和视觉复核。本轮验收范围是后端写入。隔离 `verify` 实例已停止。 [Agent 检查](verify-agent-check.json) · [验证状态](verify-evidence.json) · [隔离实例停止结果](verify-stop.json)

从仓库根目录可重跑安装版复现。该命令为合成进程创建独立数据目录。

```bash
report="$PWD/reports/deepbot-disk-writes-2026-11-26"
install="$HOME/.local/opt/DeepBot/1.0.0-20261126.221609"
repro=$(mktemp -d /var/tmp/deepbot-write-repro.XXXXXXXX)
bwrap --ro-bind / / --bind "$repro" "$repro" --unshare-net --clearenv \
  --setenv HOME "$repro" --setenv PATH /usr/bin:/bin --chdir "$repro" -- \
  /usr/bin/strace -qq -ttt -yy -s 0 \
  -e trace=pwrite64,pwritev,fdatasync,fsync,ftruncate -o "$repro/sqlite.strace" \
  "$install/runtime/node" "$report/repro-installed.mjs" "$install" "$repro/data" \
  > "$repro/commits.json"
python3 "$report/summarize-trace.py" "$repro/commits.json" "$repro/sqlite.strace"
```

## 最小修复与验收

1. **优先修事项汇报。** 在 `assignmentTask.poll` 将每条汇报和 cursor 作为同一个事务提交。`acceptReport` 的事务内处理直接修改 `tx.doc(LedgerDoc, ...)` 的目标字段，避免覆盖顶层 `data`。保留重复汇报去重、改派或取消后的迟到汇报审计、审批与交付联动。用同一大账本运行四条进度后，应有四笔小 `delta`、零次由汇报触发的 `base`、最终 cursor 正确。重启后重放最后一条、模拟汇报失败及改派后迟到事件，核对无重复汇报、游标只在入账成功后推进。跨过 32 条增量边界再检查周期性 `base` 的写量。用同一 trace 汇总验证主库和 WAL 写入是否下降。
2. **单独消除空闲写入。** 将全局 `deepbot.pump` 改为有关闭生命周期且串行执行的进程内定时器，保留 inbox、effect、routine 和事项本身的持久记录。启动时处理旧 `pumpTaskId` 和旧任务，先恢复持久状态再启动定时器。用隔离库量 60 秒真正空闲期的 pump 状态提交应为零，再重启隔离实例验证已提交的消息、到期例行、待投递 effect 都继续处理且不重复。事项稳定轮询的独立任务写入可以用同一实验单列，方便判断后续收益。

## 尚未验证

- 生产侧大事务已通过账本修订元数据定位到 `base`，并在安装版复现了与之吻合的事项汇报加 cursor 路径。生产采样期间实际汇报的来源、执行器以及逐笔 JS 调用栈未验证。T3 `events` 在运行状态、条目数或进度摘要变化时会生成新进度，也会在成功轮询时持久化 `connectors/<connector>/<hash>.json`。这条 JSON 路径的生产写量未单独测量。 [T3 进度指纹与文件存储](../../packages/agent/src/connectors/t3code.ts#L338) · [连接器文件路径](../../packages/agent/src/connectors/support.ts#L35)
- 生产主库精确写入字节和其他进程文件逐项归因未测。合成库按文件 syscall 数据已留档。交接所述约 96.6 MiB/s 的更早窗口缺进程证据，归因仍未验证。修复建议未实施，验收阈值待修复后实测。
