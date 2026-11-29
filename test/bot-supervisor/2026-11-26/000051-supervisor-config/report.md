# 主管 Bot 身份与成员配置验证

- 时间与时区：2026-11-26 00:08:17 PST（America/Los_Angeles），最终原生场景开始。隔离实例于 2026-11-25 23:56:20 PST 创建。
- 验证人：Codex。
- 代码：工作树基于 `4a5ac0bbf7e2`，包含本轮主管功能和工作区已有改动。验收源码指纹为 `754583f7ed5630e8f3206a4845375d219caad0ff5d1439c227c5fe2454bcf049`。
- 环境：Ubuntu 26.04.1 LTS，NSH 0.4.0（e626a8d），Bubblewrap 私有 Xvfb、GTK X11 与 Cairo，原生截图 1270 × 790。主题默认字体为 Noto Sans CJK SC。
- 数据：`runId=cf433ce60ec74efc`，原生正式入口拉起真实 Node sidecar，每个场景使用独立临时 SQLite。API 使用本轮的 `/data/agent/session.sqlite`。模型由隔离环境内的本地替身提供，Bot 与事项均为合成数据。 [启动](artifacts/reload.json) · [原生场景](artifacts/native-supervisor.json)
- 参照：[已确认原型](../../../../reports/bot-supervisor-prototype/review.md)、[默认配置栏](../../../bot-configuration/2026-11-24/225800-work-concurrency/screenshots/native-bot-concurrency-1795591052563-a9c2ca8c-02-first-bot.png)、[原生重命名弹窗](../../../sidebar/2026-11-25/020800-input-drafts/screenshots/native-input-drafts-1795602010129-0dd7a449-01-edited.png)、[规矩页](../../../bot-configuration/2026-11-17/224753-bot-rules-routines.07d5d8/screenshots/rules.png)。

## 复现与预期

1. 在隔离实例用侧栏加号新建「小研」「小构」「小序」，为小研保存工作要求。右键置顶的「小菜」，点「设为主管」。应切到小菜的「配置」，显示侧栏身份与「暂无成员」。
2. 从右栏打开成员弹窗，选小研和小构。背景对话收到工具轮次回执后，勾选、人数和操作位置保持。保存后右栏应出现两位成员及小研的职责摘要。
3. 右键小菜选择「管理成员」应回填两项。取消一次解除勾选，右栏应继续显示两位。右键切换到小序并设为主管，两位已归属成员及两个主管均应排除。
4. 右键回小菜，取消勾选两位后保存，右栏恢复「暂无成员」，侧栏保留主管身份。
5. API 写入名单后重启 SQLite sidecar，检查完整 Bot 记录相同。用包含改名的非法请求验证原子回滚。删除成员后检查原名单清理，删除主管后检查其原成员可重新分配。

## 代码检查

所有命令在仓库根目录执行。原生场景使用 `DEEPBOT_VERIFY_XVFB=/var/tmp/deepbot-xvfb.QQmuTl/usr/bin/Xvfb`。

| 命令 | 退出码 / 用例数 | 结果 | 证据 |
| --- | --- | --- | --- |
| `pnpm --silent verify env start --scenario bot-supervisor --run cf433ce60ec74efc` | 0 | 通过 | [启动回执](artifacts/reload.json) |
| `pnpm --silent verify ui run bot-supervisor --target native --run cf433ce60ec74efc` | 0 / 1 | 通过 | [原生步骤](logs/native-supervisor.log) |
| `pnpm --silent verify ui run sidebar-context --target native --run cf433ce60ec74efc` | 0 / 1 | 通过 | [侧栏回归](logs/native-sidebar-context.log) |
| `pnpm --silent verify ui run bot-rules --target native --run cf433ce60ec74efc` | 0 / 1 | 通过 | [规矩回归](logs/native-bot-rules.log) |
| `pnpm --silent verify check --run cf433ce60ec74efc` | 0 / 9 项检查 | 9 项通过。Agent 120/120、桌面 102/102、CLI 15/15、规则回归 3/3。类型诊断及 unknown class 警告均为 0。 | [检查 JSON](artifacts/check.json) · [Agent](logs/agent-test.log) · [桌面](logs/ui-test.log) · [CLI](logs/control-test.log) |
| `pnpm --silent verify evidence review-input --run cf433ce60ec74efc` 和 `review-save` | 0 / 9 张图 | 逐张打开原图并按顺序保存摘要。 | [截图清单](artifacts/review-input.json) · [复核内容](artifacts/review-payload.json) · [保存回执](artifacts/review-save.json) |
| `pnpm --silent verify evidence report --run cf433ce60ec74efc` | 0 | `status: passed`，`visualStatus: passed`，`fresh: true`。 | [报告 JSON](artifacts/evidence-report.json) |
| `pnpm --silent verify env stop --run cf433ce60ec74efc` | 0 | 隔离实例已停止。 | [停止回执](artifacts/stop.json) |

## 原生截图与实际对比

逐张打开了最终 9 张 PNG。对照三张原生基准图核对置顶头像与名称排版、配置分组边距、弹窗卡片、遮罩、按钮和文字层级。

| 检查项 | 截图 | 实际看到的现象 |
| --- | --- | --- |
| 设置主管 | [初始空态](screenshots/01-supervisor-empty.png) | 置顶「小菜」名称旁有弱色「主管」，右栏紧凑描边分组和后续字段边缘对齐。 |
| 两位候选勾选 | [选中](screenshots/02-two-selected.png) | 对应行呈中性色底、黑底白勾，页脚数量为 2。职责仅在有内容的行显示。 |
| 后台刷新 | [刷新后](screenshots/03-draft-after-refresh.png) | 背景从正在思考更新为「验证工具轮次 1」。前景 519 × 316 像素取样区与上一张相同，整窗有 6,292 个变化像素。 [像素记录](artifacts/refresh-pixels.json) |
| 保存名单 | [保存后](screenshots/04-two-saved.png) | 头像、名称和职责使用同组行，末行右侧显示「2 个 Bot」。行与行靠内边距分开。 |
| 切到小序 | [候选隔离](screenshots/05-other-supervisor.png) | 普通行显示小序的主管标记，背景和弹窗标题均为小序，候选为空，保存呈禁用。 |
| 清空原名单 | [清空后](screenshots/06-cleared.png) | 小菜配置恢复「暂无成员」，置顶主管标记仍在。 |
| 既有重命名入口 | [重命名](screenshots/07-context-rename.png) | 既有原生表单打开并回填原名。脚本随后以回车保存，并核对标题更新。 |
| 普通 Bot 与规矩 | [普通配置](screenshots/08-ordinary-config.png) · [新增规矩](screenshots/09-rule-added.png) | 现有字段从「名字」开始。规矩弹窗显示已新增记录，并将焦点交回关键词输入。 |

## 真实后端与产物

| 操作 | 实际结果 | 证据 |
| --- | --- | --- |
| `bot.upsert --apply` | 开启主管身份、名单按首次出现顺序去重。改名、人设、置顶和并发上限更新后保留两位成员。普通成员省略关系字段。 | [保存快照](artifacts/api-06-saved.json) |
| `env restart --scope all` 与 `api snapshot` | 代次从 `3432f038-7973-47c2-a90c-7d03c6c3ee18` 变为 `525a0807-5778-45b2-9594-7a0b0a30b466`。SQLite 重启前后的全部 Bot 记录相同。 | [重启](artifacts/api-07-restart.json) · [读回](artifacts/api-08-restarted.json) |
| 8 项非法请求 | 普通 Bot 带名单、自管、未知 ID、选主管、跨主管争抢、成员直接晋升、非字符串 ID 及全空白 ID 均返回 `API_REJECTED`、退出码 1。包含改名的请求全部回滚，Bot 记录与重启读回相同。 | [命令与输出](artifacts/api-verification.log) · [拒绝后快照](artifacts/api-17-rollback.json) |
| `bot.delete --dry-run` 和 `--apply` | 预演后删除成员，名单自动移除其 ID。删除原主管后，另一主管成功接收剩余成员。 | [成员删除后](artifacts/api-19-member-removed.json) · [重新归属后](artifacts/api-23-reassigned.json) |
| 清空名单 | 保存 `[]` 后的快照保留 `supervisor: true` 与 `memberBotIds: []`。 | [最终快照](artifacts/api-25-cleared.json) |

## 失败、未验证项与复验

- 首轮检查发现命令辅助函数缺少显式返回，以及 NSH 的嵌套定位器会查找后代。已补齐返回，并用弹窗或分组容器定位人数文本。 [首轮检查](artifacts/check-preflight.json)
- 首轮原生场景在清空成功后拍摄末图时超过 NSH 的 30 秒上限。同一 runId 重载源码后，将后台刷新等待放到首次勾选阶段，再用较短的工具轮次回执驱动刷新。 [首轮日志](logs/native-supervisor-preflight.log)
- 首个 Esc 回归在创建表单输入后触发。NSH 无头键盘会优先把按键交给已聚焦的输入，已改为从未编辑输入的配置入口覆盖 Esc。 [失败日志](logs/desktop-escape-preflight.log)
- 240 px 拖窄、Esc 和关闭按钮由同轮桌面用例覆盖。原生场景覆盖默认宽度和取消按钮。NSH 节点 trace、原生鼠标越界和遮罩点击未单独采样，当前 verify 场景语法无对应驱动步骤。原生验收范围为私有 X11。
- 本轮调整为身份和成员配置，原生布局采用现有组件和 token。后端持久化与真实 UI 使用合成数据和本地模型替身。

## 最终结论

全量检查、Node 与 SQLite 接口验收、三条私有 X11 原生场景以及逐图复核均通过。240 px 拖窄、关闭按钮和 Esc 的交互证据来自桌面回归。隔离实例已停止。

## 归档文件

### 截图

- [01-supervisor-empty.png](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/screenshots/01-supervisor-empty.png)
- [02-two-selected.png](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/screenshots/02-two-selected.png)
- [03-draft-after-refresh.png](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/screenshots/03-draft-after-refresh.png)
- [04-two-saved.png](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/screenshots/04-two-saved.png)
- [05-other-supervisor.png](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/screenshots/05-other-supervisor.png)
- [06-cleared.png](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/screenshots/06-cleared.png)
- [07-context-rename.png](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/screenshots/07-context-rename.png)
- [08-ordinary-config.png](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/screenshots/08-ordinary-config.png)
- [09-rule-added.png](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/screenshots/09-rule-added.png)

### 日志

- [agent-test.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/agent-test.log)
- [agent-types.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/agent-types.log)
- [agent.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/agent.log)
- [control-test.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/control-test.log)
- [desktop-escape-preflight.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/desktop-escape-preflight.log)
- [map-check.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/map-check.log)
- [native-bot-rules-agent.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/native-bot-rules-agent.log)
- [native-bot-rules.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/native-bot-rules.log)
- [native-display.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/native-display.log)
- [native-sidebar-context-agent.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/native-sidebar-context-agent.log)
- [native-sidebar-context.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/native-sidebar-context.log)
- [native-supervisor-agent.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/native-supervisor-agent.log)
- [native-supervisor-preflight.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/native-supervisor-preflight.log)
- [native-supervisor.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/native-supervisor.log)
- [protocol.jsonl](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/protocol.jsonl)
- [rules-test.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/rules-test.log)
- [source-rules.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/source-rules.log)
- [ui-clippy.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/ui-clippy.log)
- [ui-test.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/ui-test.log)
- [ui-types.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/ui-types.log)
- [worker.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/logs/worker.log)

### 结构化证据

- [api-00-status.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-00-status.json)
- [api-01-research.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-01-research.json)
- [api-02-build.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-02-build.json)
- [api-03-supervisor.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-03-supervisor.json)
- [api-04-other-supervisor.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-04-other-supervisor.json)
- [api-05-edit.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-05-edit.json)
- [api-06-saved.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-06-saved.json)
- [api-07-restart.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-07-restart.json)
- [api-08-restarted.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-08-restarted.json)
- [api-09-ordinary.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-09-ordinary.json)
- [api-10-self.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-10-self.json)
- [api-11-missing.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-11-missing.json)
- [api-12-supervisor.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-12-supervisor.json)
- [api-13-collision.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-13-collision.json)
- [api-14-promotion.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-14-promotion.json)
- [api-15-malformed.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-15-malformed.json)
- [api-16-blank.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-16-blank.json)
- [api-17-rollback.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-17-rollback.json)
- [api-18-delete-member-dry-run.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-18-delete-member-dry-run.json)
- [api-18-delete-member.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-18-delete-member.json)
- [api-19-member-removed.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-19-member-removed.json)
- [api-20-delete-supervisor-dry-run.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-20-delete-supervisor-dry-run.json)
- [api-20-delete-supervisor.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-20-delete-supervisor.json)
- [api-21-supervisor-removed.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-21-supervisor-removed.json)
- [api-22-reassign-released-member.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-22-reassign-released-member.json)
- [api-23-reassigned.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-23-reassigned.json)
- [api-24-clear-members.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-24-clear-members.json)
- [api-25-cleared.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-25-cleared.json)
- [api-verification.log](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/api-verification.log)
- [check-escape-preflight.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/check-escape-preflight.json)
- [check-preflight.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/check-preflight.json)
- [check.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/check.json)
- [evidence-report.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/evidence-report.json)
- [native-bot-rules.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/native-bot-rules.json)
- [native-sidebar-context.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/native-sidebar-context.json)
- [native-supervisor-preflight.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/native-supervisor-preflight.json)
- [native-supervisor.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/native-supervisor.json)
- [refresh-pixels.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/refresh-pixels.json)
- [reload.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/reload.json)
- [review-input.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/review-input.json)
- [review-payload.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/review-payload.json)
- [review-save.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/review-save.json)
- [start.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/start.json)
- [stop.json](/home/swj/project/deepbot/test/bot-supervisor/2026-11-26/000051-supervisor-config/artifacts/stop.json)
