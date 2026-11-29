# 小Seek 对话的 8 轮上限调查

2026-11-25，America/Los_Angeles（UTC−08:00）。只读核对桌面启动器、运行进程、安装包、系统日志和 DeepBot 的 SQLite 账本。隔离复验使用安装包中的 sidecar 与 Pi Durable、合成模型和合成失败事项。调查看到的版本是 **1.0.0-20261125.172325**，Node v26.13.1，Pi Durable 1.5.0。桌面 PID 3929036 的子进程 3929051 从同一安装目录运行，并持有正式 `session.sqlite` 的 fd，数据锁也指向该 PID。工作树有预存改动，以下后端路径以安装目录中的文件为准。桌面通知路径使用仓库对应代码，安装 bundle 也含 `thread-error:` 标记。日志中没有提示文本的直接记录，事件定位依据持久化提交和工具结果。委派附带截图描述，未附原图。 [运行版本与日志摘要](/home/swj/project/deepbot/test/chat/2026-11-25/191000-turn-limit-investigation/artifacts/runtime-metadata.json)

## 事件链

| 本地时间 | 脱敏记录与判断 |
| --- | --- |
| 18:53、18:59 | 同一会话在模型 A 上有两条更早的 `model_error`。随后同一 `pi.agent` 记录出现模型 B 修订，两次修订的 `maxTurns` 都是 8。 |
| 18:59:53.121 | 截图所指的换模型后消息 M3 已入账，存在原请求的幂等记录。批次 12758，提交 12759，状态 `done`，最终答复条目 12770，于 19:00:03.990 投影为聊天回复。 |
| 19:00 | M3 对应的一次模型响应并行发起三个工具，登记目录、保存记忆、创建规矩确认卡。三个结果已提交，合计占一轮。卡片 12766 后来已答复并启用规矩，19:00:05.043 产生确认通知。卡片在 M3 之后创建，规矩的来源是较早的消息，卡片没有关联派工。 |
| 19:05:19–19:05:29 | 后续用户消息 M7 触发 `work_start`，写入事项与开工回执。该用户批次由 `pass` 正常终止，提交 12772 为 `done`。T3 初次派工启动失败，19:05:28.466 写入 `start-failed`。本地 T3 启动记录存在，缺少线程与 run 回执，失败描述含项目、执行提供方和模型选择校验信息。 |
| 19:05:29.781–19:05:43.853 | 初次派工失败汇报进入**同一个 Bot 的前台会话**，批次 12784 没有用户消息 ID，对应提交 12780。模型 B 连续返回 8 次 `toolUse`，每次调用一次 `codemode`。第 8 组结果写入条目 12849，随后提交收束为 `unanswered / turn_limit / 8 turns`，没有第 9 次模型接续或最终聊天答复。 |
| 19:05:44.557 | DeepBot 为该失败另建「继续处理未完成的请求」，派给 `self`，键尾为 12784。它携带最近三条用户消息（M2、M3、M7），从 Bot workspace 开始，是独立的后台会话。 |
| 19:07:15–19:07:30 | 新用户消息 M10 另起前台运行，提交 13013 为 `done`。该轮的 `work_send` 已向第一个后台事项投递一次补充，最终答复可见。 |
| 19:07:49.844 | 本调查派单建立。这一时间早于下一次限额事件。 |
| 19:08:12–19:08:42 | 又一条独立用户消息 M12 入库后，提交 13138 在 8 次工具轮后同样收束为 `unanswered/turn_limit`。第 8 组结果 13254 于 19:08:41.321 提交，随后另建键尾 13137 的后台事项。 |

事件主键、时间、状态、逐轮条目和嵌套工具回执见 [正式库脱敏证据](/home/swj/project/deepbot/test/chat/2026-11-25/191000-turn-limit-investigation/artifacts/production-metadata.json)。重查时可用 [只读采样脚本](/home/swj/project/deepbot/test/chat/2026-11-25/191000-turn-limit-investigation/artifacts/collect.py)。脚本在同一 SQLite 读事务中采样，输出消息别名、公用工具名与状态。报告中的“截图对应事件”是根据描述、派单时间和精确失败码关联的 19:05 事件，缺少正式运行时通知的屏幕帧时间戳。

规矩确认保存的是派活规则。它指向 T3，也是后续派工的一个可能路由依据。后续工具已经选中同一执行器，无法单凭卡片位置确定该规则对路由结果的独立贡献。卡片答复走保存规矩并发通知的路径，真正触限输入是失败汇报提交 12780。换模型在 M3 之前已实际生效，M3 成功，19:05 触限期间同一模型 B 一直返回工具调用。更早的 `model_error`、T3 启动拒绝、前台 `turn_limit` 各有自己的持久记录。 [规矩确认处理](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/src/runtime/app.ts:1465) · [派活路由优先级](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/src/runtime/app.ts:1669) · [T3 启动与接单回执](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/src/connectors/t3code.ts:217)

## 计数与提示

- DeepBot 默认在 `defaultSettings()` 设为 8，正式账本 `settings.foregroundMaxTurns` 实值也为 8。前台 `frontAgent()` 将它传给 Pi Durable 的 `maxTurns`，换模型修改同一个常驻会话的模型引用。应用协议 `settings.update` 可改该值，验证范围是整数 1–32，当前桌面设置没有该字段的入口。单 Bot 的事项并发上限属于另一项配置。 [默认值](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/src/defaults.ts:12) · [前台配置](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/src/runtime/app.ts:743) · [协议检查](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/src/runtime/app.ts:1321)
- 从零开始计数，一条含一个或多个工具调用的模型响应及其工具批次算一轮。同批并行调用、`codemode` 内层工具和工具重试均没有额外的外层计数。普通最终文本结束运行。第 8 轮会先执行并提交工具结果，再检查上限。若该轮工具都要求 `terminate`，优先按正常结束处理。此事件 8 个外层 `codemode` 均执行完毕，8 个内层调用收在其中。 [轮次累加](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/node_modules/@earendil-works/pi-durable/dist/harness/generation.js:805) · [结束边界](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/node_modules/@earendil-works/pi-durable/dist/harness/generation.js:859)
- Pi Durable 先提交工具结果，再把运行输入结算为 `unanswered`、记下失败原因、清理本轮的运行中状态。随后 DeepBot 投影成会话错误 `turn_limit: 8 turns`，桌面统一反馈组件添加「错误：」并浮动显示。供应商异常走 `model_error` 分支。后台 `self` 使用独立事项和模型会话，其顶层 `maxTurns: null`。T3/ACP 事项接单和执行状态也独立于该前台计数。 [结算](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/node_modules/@earendil-works/pi-durable/dist/harness/live.js:73) · [供应商失败分支](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/node_modules/@earendil-works/pi-durable/dist/harness/generation.js:628) · [错误投影与转后台](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/src/runtime/app.ts:2660) · [桌面通知](/home/swj/project/deepbot/apps/desktop/ui/state/runtime.ts:69) · [显示前缀](/home/swj/project/deepbot/apps/desktop/ui/components/FeedbackHost.tsx:22) · [后台配置](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/src/runtime/app.ts:2745)

## 保留的状态与恢复

- **消息与动作。** M3 已答复。触限的汇报和八组工具结果仍可查。目录链接、记忆、已启用规则及开工回执都保留。嵌套记录里四次 `t3_project_update` 的回执为 `ok`，其中一次在第 8 轮。限额分支没有执行回滚。调查没有向 T3 或项目发查询，因而只确认当时回执与 DeepBot 持久状态，无法独立验证 T3 端最终项目字段值、后续覆盖或业务结果，也无法确定哪一次更新促成了后续派工恢复。
- **待处理与事项。** 读库时两个前台 inbox 都为空，没有活跃前台 run。原 T3 事项第一次启动失败，后由新的派工重开，已有接单回执并在账本里通过验收。19:05 的自动 `self` 事项已结束并登记 1 个产物。19:08 的自动事项仍以脱敏快照时间的状态为准。事项产物仅核对登记数量，未读取内容。 [带时间戳的状态](/home/swj/project/deepbot/test/chat/2026-11-25/191000-turn-limit-investigation/artifacts/production-metadata.json)
- **如何继续。** 先在「动态」按时间分辨原事项和两次自动续办。已交付的看现有结果；需要补充时引用对应的事项消息，明确只续办已有事项或只汇报当前状态。M10 已验证同一对话能另起运行并接续前一个后台事项。若某次 T3 派工仍报启动失败，应单独核对对应 T3 项目的执行模型选择。
- **预算与上下文。** 换模型只更新常驻会话的 Agent 配置，不启动新运行，也不重置在途的轮次。埋在模型调用内的一次自动重试沿用当前运行。同一个客户端 `requestId` 的重连重发会再次收到 `ack`，由去重账本阻止重跑已接收消息。上一轮已结束后再次发送，或恢复时选中已经排队的后续输入，才开启计数为 0 的运行。忙时新增消息可能在工具边界加入原运行，或按 DeepBot 的打断规则终止仍在写答案的用户轮次。历史仍在同一会话，模型读取当前上下文，长历史会压缩。自动后台接手则通过派工单携带最近消息和记忆，有自己的线程。该错误浮层提供关闭入口，本版本没有对应的聊天重跑命令。 [同会话换配置](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/src/runtime/app.ts:1363) · [请求去重](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/src/runtime/app.ts:1055) · [前台排队与打断](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/src/runtime/app.ts:2395) · [失败后续队列与新运行](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/node_modules/@earendil-works/pi-durable/dist/harness/generation.js:467) · [计数重置](/home/swj/.local/opt/DeepBot/1.0.0-20261125.172325/agent/node_modules/@earendil-works/pi-durable/dist/harness/generation.js:939)
- **残留提示。** 新消息入库时清掉旧投影，后台泵可能在新运行开始之前再次读到旧 `runFailure` 并重投影。隔离实测新消息已经得到答复时，旧错误字符串仍可能留在快照中。判断是否新触限以具体 `submission` 与工具结果链为准。本次 19:08 有独立的失败提交，故为真实第二次触限。

## 隔离复验

`pnpm --silent verify env doctor` 确认 Bubblewrap 可用。标准替身没有连续八轮工具脚本，因此沿 verify 的隔离方式运行安装版的 `DeepBotApp`，只挂载只读安装文件、验证脚本和空临时数据目录，独立网络与 HOME。合成执行器产生启动失败后，前台收到 8 次带工具的模型响应、执行了 9 个工具、观察到精确的会话错误快照，验证 `say` 的效果保留且只自动派一个后台事项。接着复验同请求重放、切模型、再发新消息和上下文延续。退出码 0。原生浮层的逐帧复现未做，已检查快照与桌面通知代码的映射。 [复验结果](/home/swj/project/deepbot/test/chat/2026-11-25/191000-turn-limit-investigation/artifacts/reproduction.json) · [合成场景](/home/swj/project/deepbot/test/chat/2026-11-25/191000-turn-limit-investigation/artifacts/reproduce.mjs)

从仓库根目录运行以下命令可复验。此命令不挂载正式数据目录。

```bash
release="$HOME/.local/opt/DeepBot/1.0.0-20261125.172325"
fixture="$PWD/test/chat/2026-11-25/191000-turn-limit-investigation/artifacts/reproduce.mjs"
bwrap --unshare-user --unshare-all --disable-userns --clearenv --die-with-parent \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --proc /proc --dev /dev --tmpfs /tmp --tmpfs /data --dir /home/verify \
  --setenv HOME /home/verify --setenv TMPDIR /tmp --setenv LANG C.UTF-8 --setenv PATH /usr/bin \
  --ro-bind "$release/agent" /release/agent --ro-bind "$release/runtime" /release/runtime \
  --ro-bind "$fixture" /reproduce.mjs --chdir /data /release/runtime/node /reproduce.mjs
```

全量 `pnpm --silent verify check` 退出码 0，9 项检查通过，runId `38d410f22cdc601c`。Agent 用例 108 项、桌面用例 99 项通过。此检查针对工作树，安装版边界由上面的隔离复验单独确认。 [全量检查结果](/home/swj/project/deepbot/test/chat/2026-11-25/191000-turn-limit-investigation/artifacts/verify-check.json)
