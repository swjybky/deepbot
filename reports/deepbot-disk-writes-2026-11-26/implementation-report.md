# DeepBot 分区存储实施与验收

本次使用独立合成数据根、断网沙箱和本地执行器替身。安装包、运行实例和生产库均未参与切换。新建库默认分区，已有旧格式库继续用兼容路径，显式转换工具负责停写、校验和切换。产品源码全量检查 9/9，Agent 测试 138 项通过，原生 `work-flow` 通过，五张截图已复核。`message.send` 的 ack 为 seq 4，重启同一 sidecar 后按 requestId 读回一条原消息。[全量检查](implementation/verify-check.json) · [原生证据](implementation/evidence-report.json) · [重启回读](implementation/restart.json) · [协议日志](implementation/protocol-log.json) · [Agent 日志](implementation/agent-log.json)

**发布门槛仍有一项分区负载越线。** 36 组短跑全部低于 0.10 MiB/条；5 个并行事项连续十分钟的净写为 109,494 B/条（0.1044 MiB），超过上限约 4,637 B/条。该轮未产生完整快照。旧格式冷启动也有单列的超限项。本轮未作生产放行。

## 版本和测量口径

| 样本 | 身份 | 对应结果 |
| --- | --- | --- |
| 安装版 `1.0.0-20261126.221609` | Git `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`，包指纹 `bf77b1bf…2b0162a27` | 原四条进度 WAL 124,625,128 B，主库 122,355,712 B |
| 同源码基线 | Agent 源清单 `07de24f3…681fe6a6` | 四条进度 WAL 124,653,968 B，主库 122,355,712 B，SHM 8 B；分别 16、8、0 次同步。60.008 秒空闲 340 次提交，可见 WAL 帧至少 9,747,920 B（9.30 MiB） |
| 保留旧格式的兼容切片 | Agent 源清单 `6c43c795…020e9820` | 四条进度阶段 WAL 1,751,000 B（1.67 MiB），主库及 SHM 写入 0 B，同步 0 次。四次修订分别 391、334、334、334 B，全部为 delta |
| 最终分区候选 | Agent 源清单 `4680d4fa…63355df1`，verify 指纹 `c862028f…55305e6a` | 本报告的矩阵、混合写入、自身活动投影、T3、双机、空闲、故障及迁移闭环。迁移成本单独取自上一候选的同一转换器 |

清单按 `packages/agent/src` 的相对路径保存 SHA-256。此前的 stream、poll、分页、提交后投影及兼容修复各版有独立合成数据根，不能合并计算三轮中位数。矩阵 runner 与源码同时冻结；可从每个 case 的 `phases` 与原始 trace 重算。SQLite WAL 帧 4,120 B，MiB 取 1,048,576 B。下文的写量是成功写系统调用返回的字节。`/proc/<pid>/io` 另计，物理设备写入量未知。[源码清单](implementation/source-manifest.json) · [安装版](installed-repro-syscalls.json) · [同源码](implementation/before-syscalls.json) · [空闲基线](implementation/before-idle.json) · [兼容切片](implementation/slice-syscalls.json)

## 事务与存储

- 真实 poll 在单个立即持久的事务中核对派工、task、sessionRef、预期游标与 report ID，接受报告、投影与游标同时生效。游标使用来源次序和归属校验。取消后的迟到报告仍可审计。兼容格式连续 100 条报告各产生一次账本修订，第 31、64、97 条产生 base；首次边界由预置修订决定。混合旧格式场景另计 120 条报告，审批与到期 routine 仍可引发 base，self 活动写一次 delta。[100 次真实投递](implementation/compat-100.json) · [混合修订来源](implementation/compat-mixed.json)
- 分区模式将 Work/Assignment 热字段、正文、单报告、页内引用、去重键和工作流记录拆开。大正文分块，派工审计页每页 32 项；详情读最近 25 条非进度，交接取最近 8 条。五个派工在 3,800 条历史上提交 110 条报告，数据库触发器保护 3,919 个既有成员的修订，全部提交成功。1,000,000 B 报告后叠加 self 活动状态，投影仍可还原完整手动进度，状态修订最大 216 B，重复同状态未推进可见序号。已覆盖 49,151、49,152、49,153 B 边界和一次 97 个产物。[冷页保护](implementation/guarded.json) · [混合入口与大正文](implementation/mixed.json)
- 普通进度发布同一已提交序号对应的 Work，宽变更与缺口保留一致快照。桌面兼容事件携带完整 Work。256 KiB context 的 110 次进度输出 110 个 `work.updated`，序列化协议量 **28,902,868 B（27.56 MiB）**；这是本地 DTO 的实际成本。peer 端在该窗口的事件、快照、SQLite 写和缓存 JSON 写均为零。所有者 SQLite WAL 5,669,152 B、主库 696,320 B，分别同步 2、1 次。双机测试核对重复仅应用一次、缺口补齐、过期重放忽略、离线 Bot 和卡片/产物的可见范围；真实协调器闭环和失败恢复两项均通过。[双机及桌面](implementation/peer-business.json) · [按端计量](implementation/peer-writes.json) · [协调器 E2E](implementation/e2e-multihost.log)

## 真实 poll 的持续写量

同一固定源码完成 38 个 case。短跑每组独立建库、每次真实事件读取只返回一个报告，每轮 110 条。下表每格是三轮中位的 **原始 / 净 B/条**。原始包含活跃窗口 WAL、自然 checkpoint 主库回写及末尾显式 checkpoint；净额扣同一库测得的空 poll 字节速率乘活跃时长。短跑空轮采样 3 秒，长跑 10 秒，均计其显式 checkpoint。没有主库写、SHM 写或同步的栏目在原始 JSON 中可省略，按零读。SQLite 的 SHM 映射页修改不产生独立 pwrite 字节。[38 组逐文件、同步数、时间窗及峰值](implementation/matrix.json)

| 活跃事项 | 历史归属 | 无历史 | 380 条历史 | 3,800 条历史 | 净额增长倍数（380→3,800） |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | 本派工 | 110,844 / 45,896 | 123,260 / 58,495 | 128,705 / 63,865 | 1.092 |
| 1 | 其他派工 | 110,844 / 45,846 | 123,971 / 58,969 | 130,165 / 72,178 | 1.224 |
| 5 | 本派工 | 118,254 / 58,481 | 126,251 / 97,513 | 130,314 / 101,234 | 1.038 |
| 5 | 其他派工 | 120,012 / 62,904 | 128,199 / 98,061 | 128,141 / 98,449 | 1.004 |

短跑单轮最高净写 101,671 B/条（0.0970 MiB）。全矩阵 8,731 条报告对应 8,731 次 `work.updated`、零完整快照；报告提交最大 WAL 帧容量 135,960 B（0.130 MiB，阈值 256 KiB）。所有活跃窗中滑动一秒写入峰值 1,913,456 B（1.825 MiB），连续主库写入段峰值 417,792 B（0.398 MiB），最长连续写段 66.49 ms。时间按 strace 系统调用首尾计算，不含段外排队。事件循环各轮 P99 的最大值 8.99 ms。

| 十分钟，有 380 条历史 | 1 个事项 | 5 个事项 |
| --- | ---: | ---: |
| 报告数 | 795 | 3,976 |
| 活跃段 WAL / 自然回写主库（B） | 93,557,696 / 5,763,072 | 519,408,312 / 42,057,728 |
| 活跃段 SHM 写（B） / 总同步次数 | 0 / 67 | 0 / 376 |
| 末尾显式 checkpoint 主库（B） / 同步次数 | 229,376 / 2 | 196,608 / 2 |
| 匹配空 poll（MiB/s） | 0.0742 | 0.2008 |
| 活跃原始（MiB/s） | 0.1579 | 0.8924 |
| 每条原始 / 净（B，含尾账） | 125,220 / 66,468 | 141,263 / 109,494 |
| 每条净（MiB） | 0.0634 | **0.1044** |

五事项长跑在 3,976 次有文档的提交中共观测 71,147 个 WAL 帧，7,846 次不含文档的存储调用另有 54,922 帧，约占帧数的 44%。后者包含持久 tracker 的运行与休眠。空轮的合批程度会影响扣除额；上表保留同轮实测分母和原始吞吐。长跑每个并发度各一轮。

## 交互延迟

两臂各三轮，不附加 strace。每轮真实 sidecar 上顺序发送 100 次 `message.send` 和 100 次 `sync`，通过 stdin/stdout 计时。混合场景每轮经 `DeepBotApp.command` 发送 100 次消息、100 次 sync、答复 100 张权限卡，5 个执行器共拉取 500 条事件。下表单位 ms，P95 为三轮中位，P99 为三轮最大值。全量 sync 发布的协议 v2 快照无 requestId，stdio 探针每次只有一条命令在途。[各臂各轮延迟、样本数和最大值](implementation/latency-trials.json)

| 路径 | 基线 P95 | 分区 P95 | 分区 P99 |
| --- | ---: | ---: | ---: |
| sidecar 消息 ack / 首个本人气泡事件 | 0.94 / 0.94 | 10.54 / 10.54 | 13.18 / 13.17 |
| sidecar sync 快照 | 0.27 | 7.02 | 9.75 |
| 混合进度中消息 ack / 首气泡事件 | 1.35 / 1.35 | 18.65 / 18.65 | 137.01 / 137.01 |
| 混合进度中 sync | 0.36 | 5.10 | 7.81 |
| 权限答复 ack | 11.19 | 9.48 | 33.53 |
| 答复到本地 effect 开始 | 354.65 | 45.68 | 65.63 |
| 替身提供报告到本地可见 | 708.23 | 737.26 | 760.59 |

混合消息最大值 264.73 ms。ack 和首次可见事件各轮 P95 均在基线 +20 ms 内，P99 在 200 ms 内。这里的连接器延迟是按实际 tracker cadence 读取本地替身的结果；T3 传输往返、ACP 子进程往返与原生渲染分别需要独立采样。

## 空闲、混合与重开

真正空闲窗口 60.007 秒，sidecar 零事项、零 routine、零输出事件。WAL、主库、SHM、T3 JSON 和 peer 缓存成功写均为 **0 B**，同步 0 次。毫秒窗口的首毫秒纳入了一次探针进程的显式 WAL truncate；该调用 PID 与 sidecar 不同，末端关闭 truncate 在窗口之后。sidecar 自身 `/proc/io` 的 `wchar` 为 40 B，内核归账 `write_bytes` 为 0。五次 T3 空拉取同样无文件写、同步或 rename。[空闲进程及窗口](implementation/idle-final.json) · [系统调用](implementation/idle-final-io.json) · [T3 空轮](implementation/t3-writes.json)

混合场景每轮 5 个活跃派工、120 条报告，期间发送前台消息、批准权限并派发 effect。三轮分别为 83,128、83,956、81,761 净 B/报告；中位 **83,128 B（0.0793 MiB）**，小于 0.20 MiB。原始中位为 139,767 B/报告（0.1333 MiB），含自然回写及末尾尾账。大报告和批量产物独立分窗。[三轮原始与净额](implementation/mixed-trials.json) · [逐文件写量](implementation/mixed-writes.json)

新进程每种布局运行五次，未清宿主页缓存。下表为五次 ready 的最近秩 P95 和 RSS 增量最大值。分区首次 ready 与首屏均未请求审计页。[逐次 ready、首屏、首个 tracker、详情、文档地址查询及 RSS](implementation/cold.json)

| 布局 | ready P95（ms） | 峰值 RSS 增量（MiB） |
| --- | ---: | ---: |
| 旧 base 无尾 | 159.6 | 166.4 |
| 旧尾 31 | 245.7 | 183.2 |
| 旧尾 32 | 321.9 | 141.6 |
| 旧尾约 2 MiB | 446.6 | 141.7 |
| 分区 0 条历史 | 24.9 | 6.8 |
| 分区 380 条 | 26.6 | 8.1 |
| 分区 3,800 条 | 35.9 | 7.1 |

分区满足 ready ≤1.5 s、比零历史增加 ≤150 ms、RSS 增量 ≤32 MiB。旧格式尾 32 比 base 增加 162.3 ms，约 2 MiB 尾链增加 287.0 ms；旧格式各组 RSS 均越线。旧格式仍需物化单一大文档。首个 tracker 指标取连接器实际进入事件读取的时刻，协议首个本人气泡取事件交付时刻，原生像素呈现延迟未单独计时。

## 故障、转换与回退

- 拒写使报告、游标和该报告的投影回滚；COMMIT 后丢回执，重开重送同 ID 仍只有一张审批卡。并发来源竞争只推进一个预期游标。迟到事件进审计，当前事项保持已取消。恢复前后比较按报告 ID 归因，后台其他提交可以推进全局序号。[故障结果](implementation/fault.json)
- 调度默认按截止时间与 commit 唤醒。一次性 routine 按原截止时间触发后停用；外部 effect 的同一 ID 尝试两次，替身兑现一次。旧 durable pump 迁移到内存后无活动 pump，切回 durable 只有一个活动任务，再切回内存后归零。[恢复与两次模式切换](implementation/pump.json)
- 在停写的合成库由旧格式 384 条升级，切换后真实 tracker 新接收一条。由当前分区库导出降级，归档旧源码与再次升级后的新源码都读到 **385 条**，游标 `verified-after-cutover`、task ID `15` 和正文 SHA-256 一致。升级在 SQLite 提交 4、8、14 后硬杀，另覆盖原子交换前后；反向转换在写 T3 JSON 临时文件中途硬杀，依据 journal 重开完成。[迁移与旧代码重开](implementation/migration-interruptions.json) · [中断脚本](interrupt-migration.py)
- T3 有独立的已接收 feed 和已应用游标。跨切换恢复积压事件、重发相同输入，外部实际发送共两次；切换后创建的第二个派工及其待答问题也导回旧 JSON，重复答复只产生一次外部答复。再次升级保留两个 feed。空轮期间旧 JSON 的修改时间保持稳定。[真实 MCP 替身结果](implementation/t3.json)
- 384 条样本源大小 15,385,157 B，0.77 s 完成切换，暂存清单 31,318,633 B，目录已分配空间采样峰值 51,851,264 B，子进程峰值 RSS 295,931,904 B。按该单一样本归一化为 53.9 s/GiB，大型库实际运行时间仍需按数据分布测量。峰值空间按 20 ms 取样。[迁移成本](implementation/migration-cost.json)

转换仅在停止写入的合成根上演练。`scripts/storage/board-migrate.py up|down --root <已停止的根> --stage <同级新目录>` 完成暂存核验，`--resume --activate` 在来源和目标清单仍匹配时原子交换，保留上一代。降级从当前活动代次导出；复测使用新的临时根。每个部署的实际迁移窗口和生产逐笔 I/O 未测。

## 复测入口

在仓库根目录运行 `BENCH_COMPRESS=1 bash reports/deepbot-disk-writes-2026-11-26/run-business-matrix.sh poll`。脚本冻结 Agent 源码，在新的隔离目录生成每例 JSON 与 strace；将打印的目录交给 `summarize-matrix.py`。`mixed-business.mjs <新目录> <agent 包路径> partition latency` 通过五个事项同时提交报告、消息和权限，替换为归档源及 `baseline` 即可对照。`peer-business.mjs`、`t3-business.mjs`、`fault-business.mjs`、`pump-restart.mjs` 分别接收一个尚未创建的隔离数据目录。所有对外服务均用本地替身。[实施方案与门槛](implementation-plan.md) · [矩阵脚本](run-business-matrix.sh) · [按文件汇总](summarize-matrix.py)
