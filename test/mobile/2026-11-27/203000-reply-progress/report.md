# Android 实时显示归属 PC 的回复过程

> 已被[最终 1.2.0 基线上的整合版](../205500-reply-progress-final/report.md)取代。本轮基于 20:20 的快照，缺少 1.2.0 最终的 Android 11 选区修复，1.2.1-progress.1 的 APK 不要再使用。

手机在当前会话里实时显示归属 PC 的回复过程。等待动画和状态文案与 PC 相同，下方按调用顺序列出本轮工具名及「运行中 / 完成 / 失败」，正文到达后进度收起。切换会话、回到会话、退到后台再回来、回复结束这几种情况都在模拟器上验证过，没有串会话，也没有残留状态。全量检查 9/9 通过，桌面原生回归的 `evidence report` 为 `passed`。[APK](../../../../dist/mobile/1.2.1-progress.1/DeepBot-Android.apk) · [源码补丁](../../../../dist/mobile/1.2.1-progress.1/reply-progress.patch) · [SHA256SUMS](../../../../dist/mobile/1.2.1-progress.1/SHA256SUMS)

![手机端：正在使用工具，current_time 完成，web_read 运行中](screenshots/03-web-read-running.png)

## 环境与隔离

- 2026-11-27 20:20–20:48，America/Los_Angeles。Linux x86_64，内核 7.0.0-43-generic，NSH 0.4.0 (e626a8d)。
- 主工作树当时正被选图/粘贴线程改动，它的模拟器占用 5594 端口。本次把主工作树 20:20 的状态快照到独立仓库 `dist/mobile-reply-progress/source`（基线提交 `73962a8`），改动提交为 `7c3409a`。主工作树的代码、草稿和 `dist/mobile/1.2.0` 都没有改动。
- Android：自建 AVD `rp_phone`，API 35 x86_64，1080×2400，端口 5610。通过 `adb reverse tcp:29389 → 29511` 连接隔离的协调服务。
- 归属 PC：用真实 `CoordinatorServer` 和真实 `DeepBotApp` sidecar（[owner.mjs](artifacts/harness/owner.mjs)），工具由 PC 实际执行。模型是确定性替身，每一轮等待门控文件再返回，方便逐个状态截图。web_read 读取的是本机一个慢响应页面。手机操作脚本见 [flow.sh](artifacts/harness/flow.sh)。
- verify 实例 `4d3b486609a92210`，sourceVersion `5bf7210d6e59c2f64ef85d9d52697055b44007bcb9661b39173fec6d3429a08b`。

## 手机与 PC 对照（第二轮「progress demo 2」）

左列是 PC 发出的 `thread.delta`，也就是 PC 桌面聊天区实际显示的状态；右列是同一时刻手机正常聊天入口的截图。[PC 状态序列](artifacts/pc-turn2-states.json) · [PC 原始时间线](artifacts/pc-timeline.jsonl) · [手机步骤](artifacts/phone-steps.jsonl)

| PC seq | PC 状态 | 手机截图 | 手机显示 |
| --- | --- | --- | --- |
| 31 | 正在思考 | [01](screenshots/01-thinking.png) | 正在思考 |
| 34 | 正在思考 · current_time 完成 | [02](screenshots/02-current-time-done.png) | 同左 |
| 36 | 正在使用工具 · current_time 完成 · web_read 运行中 | [03](screenshots/03-web-read-running.png) | 同左 |
| — | 回复进行中，从首页打开 Atlas | [04](screenshots/04-home.png) · [05](screenshots/05-other-bot.png) | Atlas 会话里没有进度，也没有小菜的内容 |
| — | 回到小菜 | [06](screenshots/06-back-to-running.png) | 从历史页接上：正在使用工具 · web_read 运行中 |
| 38 | 正在思考 · current_time 完成 · web_read 完成 | [07](screenshots/07-web-read-done.png) | 同左 |
| 42 | 正在思考 · … · read_file 失败 | [08](screenshots/08-read-file-failed.png) | 同左，失败项用错误色 |
| — | 应用退到后台（中继停止）再回到前台 | [09](screenshots/09-background.png) · [10](screenshots/10-resumed.png) | 重连后接上 read_file 失败的状态 |
| 49 | 进度收起，出现正文「查到了：航班 MU5101 准点…」 | [11](screenshots/11-answer.png) | 同左，没有残留 |

PC 的完整序列中还有一些瞬时状态（seq 33、37、40 的「正在使用工具」），持续时间不到一秒。手机同样会收到这些推送，但截图只在稳定状态时拍摄。自动化测试逐条比较了这些推送的顺序。第一轮还单独观察到 web_read 在 30 秒请求超时后显示为「失败」，与 PC 状态一致。

参数不外传由测试保证：中继用例会在工具参数里放入标记串 `KEEP-ON-PC`，断言它不出现在手机收到的任何报文里；Agent 用例对 `thread.delta` 做同样的断言。模拟器这一轮的 PC 时间线只记录状态摘要，不能作为这一点的证据。

## 代码检查

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `pnpm --silent verify check --run 4d3b486609a92210` | 退出 0，9/9 通过 | [verify-check.json](artifacts/verify-check.json) |
| `node --test apps/mobile/tests/relay.test.mjs` | 3/3。新增用例用真实协调服务和 PC sidecar，核对手机的状态顺序与 PC 一致、中途进入能接上、结束后收起、切走后不再推送，且参数不外传 | [relay-test.log](logs/relay-test.log) |
| Agent 全部测试 | 171/171，包含新增的工具顺序、状态和历史页运行状态用例 | [agent-tests.log](logs/agent-tests.log) |
| `nsh check apps/mobile` | 退出 0。新组件只使用 theme.json 中已有的颜色 token | — |
| APK 构建 | v2/v3 签名，16 KiB 对齐；模拟器上安装的 base.apk 摘要与交付文件一致 | [apk-build.log](logs/apk-build.log) · [apk-signature.txt](logs/apk-signature.txt) |

## 桌面回归

ChatPane 改为从 `protocol.ts` 读取共用文案表 `CHAT_ACTIVITY_LABELS`，PC 界面本身没有变化。原生场景 `chat-activity` 截了 8 张图，逐张查看：正在思考、正在使用工具、切到其他 Bot 时为空闲、切回后恢复、正在安排事项、正在组织回复、后台事项运行和失败收起，都和改动前一致。`evidence report` 为 `passed`，`fresh=true`。[原生场景](artifacts/verify-native-chat-activity.json) · [复核](artifacts/verify-review.json) · [报告](artifacts/verify-report.json) · [桌面原图](screenshots/desktop/)

## 版本与兼容

- APK 版本 `1.2.1-progress.1`，versionCode 4，基于快照中的 1.2.0 源码（包含当时的选图/粘贴改动），可以覆盖安装 1.2.0。之后发布的正式版需要使用 versionCode 5 或更高。
- 显示工具步骤需要归属 PC 的 sidecar 同时包含本补丁。旧 PC 只发送 `chatActivity`，手机只显示状态文案；旧 PC 的历史页不带运行状态，手机等下一次推送。旧手机忽略新字段。协调服务不需要更新。
- 持久化：账本 `data.chatTools` 是新增的可选字段，启动时与 `chatActivity` 一起清空，旧账本不需要迁移。断线重连后，手机通过新一页历史中的运行状态恢复显示。

## 未验证

- 没有接入真实大模型。模型是确定性替身，工具确实由 PC 执行。本机的 Bonsai 服务正被并行线程用于验收，为避免争用没有使用。
- 没有在实体手机上验证。PC 端只验证了 sidecar 事件和原生桌面场景，没有安装正式桌面包。
- 「正在组织回复」需要流式正文，模型替身不会产生，所以手机端没有拍到这个状态。它和其他状态走同一个字段，桌面原生图中有这个状态。
