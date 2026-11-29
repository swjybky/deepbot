# self 取消执行验证

- 验证从本机 2026-11-25 22:55 PST 开始。事故与进程记录使用 2026-11-26 UTC。
- 验证走后台协议，环境为 Linux 7.0.0-43-generic、Node 26.13.1、NSH 0.4.0（e626a8d）。
- 工作区基于 `4a5ac0b`，含同时进行的设计和发布改动。取消变更位于 `runtime/app.ts`、`bot/self.ts`、`bot/tools.ts` 和 `work/ledger.ts`。
- 正式环境仅针对原派工使用 SQLite 只读查询和进程归属核查。复现和修复采用临时数据目录、替身模型和实际 Bash 子进程。verify 使用 Bubblewrap 实例 `9cdb132aefce80fa`。
- 验收目标为停止实际会话和在途命令，同一 Bot 的并行事项继续执行。取句柄前、重复请求、错误重试、迟到事件和重启均有可观察结果。

## 原派工与止损核查

| UTC 时间 | 可核对的记录 |
| --- | --- |
| 06:49:08.376 | `work:tool:15100` 的账本状态更新为 `cancelled`，进度为「已取消」。 |
| 06:49:08.457 | 跟踪任务 `15101` 正常完成，`abortRequested=false`。取消 effect 已记入回执并移出待办列表。 |
| 06:52:02.855 | 实际会话 `15104` 中最后一条匹配鼠标输入的 Bash 工具任务 `15885` 完成。时间来自工具任务结束时间。 |
| 06:53:34 | 在模型任务 `16113` 的运行区间 06:53:32.065–06:53:36.211 内。 |
| 06:59:16 | 会话中模型任务 `16453` 等待，工具任务 `16455`、`16459` 仍运行。共享 sidecar PID `3929051` 当时没有子进程。 |
| 07:06:59.944 | 原会话的最后一个模型任务 `16761` 正常结束，`abortRequested=false`。 |
| 07:09:41 和 07:09:52 | 任务数均为 441，没有新增任务或活动任务。`pi.live` 没有 run，三笔提交均为 `done`。共享 sidecar 继续运行。 |

旧版 `work.cancel` 对已结束事项直接返回，正式进程的会话中止只有内部 API。检查期间未定位到能单独停掉该会话的进程。会话后来正常结束，复核期间无新增活动。证据仅含目标派工的标识、时间和状态，见 [只读采样](artifacts/original-session.jsonl)。

## 复现与修复

取消从事项详情的「停止事项」经 `work.cancel` 进入账本。聊天工具 `work_cancel` 走同一入口。旧链路把派工和事项标成结束，再异步中止跟踪任务。跟踪任务先读到结束状态时会正常退出。取消 effect 随后中止已终止的任务，Pi Durable 直接返回，原会话收不到中止信号。启动时若仍在准备 Worker 配置，旧实现也可能在取消提交之后创建会话。

修复将实际会话中止与跟踪任务收尾分开，并将 self 停止请求与账本状态一起持久化和调度。创建会话和提交输入都在事务内检查当前派工归属。实际会话的中止撤回排队输入并停止模型、工具与所属任务，Pi Node 环境随工具信号结束对应的 Bash 进程组。发生超时或失败时保留 effect 并展示等待确认。启动恢复在调度开始前处理旧账本中的已取消会话，迟到汇报保留审计且不会更新事项或重新开工。

| 验证 | 修改前 | 修改后 |
| --- | --- | --- |
| 实际 Bash 延迟写入，跟踪任务先终止 | 子进程写出取消后文件 | 原子进程及后续工具均未写出文件，模型请求数保持为 1，并行事项写出预期文件 |
| 等待 Agent 配置且无会话句柄 | 取消后仍创建会话 | 无会话、无模型请求 |
| 在途模型与停止重试 | — | 注入首次失败后状态显示尚未确认，第二次停止让实际模型收到中止信号 |
| 改派后再次取消 | — | 排队中的新派工取消后，仍等待原派工确认停止，期间停止失败可见 |
| SQLite 重启恢复 | — | 旧版已标记取消的会话未再发模型请求，排队输入结束，另一个事项恢复并汇报 |
| 晚到结果和已交给负责人模型的旧报告 | — | 取消状态保持，未登记晚到产物，未出现第二条派工 |

聚焦命令为 `node --test --test-name-pattern='self cancellation|report already in' packages/agent/tests/runtime.test.ts`。修复前的两个用例退出 1。修复后的扩展选择含 T3、改派与事项补发等回归，见 [修复前日志](logs/before.log) 和 [修复后日志](logs/after-focused.log)。

## 协议、重试与重启

verify 隔离实例从 `message.send` 建立合成 self 事项，调用 `work.cancel --apply` 两次，再以 `api snapshot` 读回。旧版 `work:tool:20` 只有「已取消」。新版 `work:tool:46` 确认「后台执行已停止」，第二次请求成功应答，重启后快照内容一致。该合成 API 事项先进入验收阶段，在途任务和真实子进程由针对性回归覆盖。

- [旧版快照](artifacts/before-cancelled-work.json)
- [首个停止回执](artifacts/cancel-ack.json) 与 [重试回执](artifacts/cancel-retry-ack.json)
- [停止后快照](artifacts/after-cancelled-work.json) 与 [重启后快照](artifacts/after-restart-work.json)
- [新版实例](artifacts/after-env.json) 与 [重启实例](artifacts/restart-env.json)
- [最终源码下的停止后快照](artifacts/final-cancelled-work.json)

## 检查与边界

最终运行 `pnpm --silent verify check --run 9cdb132aefce80fa` 退出 0，9 项检查全部通过。Agent 116 项、桌面 99 项、CLI 15 项测试通过。最终源码指纹为 `1f0ab86bfdc91516f28ad1e2a833939022f68c4807d3017396c6d0369be41b8d`。 [全量检查](artifacts/check.json)

`verify evidence report` 的状态为 `incomplete`，缺本轮未执行的原生场景和视觉复核。隔离子进程验证覆盖 Linux 同进程组的在途 Bash 后代。独立脱离进程组的服务、Windows 进程树及正式版本加载修复后的取消行为未验证。 [场景报告](artifacts/evidence-report.json)
