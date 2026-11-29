# 前台工具轮次上限验收

2026-11-25 晚，PST。基准提交 `4a5ac0b`，验收使用该提交加当前工作树改动的源码快照，指纹 `72a31001beac93fcd3ac8fc7dc4188a0ed385c447cbd7d598952b025c002bb9e`。verify 实例 `33f6fbb8089b0e28`。Ubuntu 26.04.1 LTS、NSH 0.4.0（e626a8d）、Node 26.13.1。原生入口 `App.tsx` 在 Bubblewrap 私有 GTK/X11 显示内启动真实 Node sidecar，截图 1270×790。使用合成消息、隔离 SQLite 和本地模型替身。 [实例启动](artifacts/env-start.json)

## 实现与兼容语义

在「我的设置 → 通用 → 对话」编辑「前台工具轮次上限」。沿用 `AutoField`，按回车或移开焦点保存。前后端共同校验 1–32 的整数。前台在首次模型请求时固定当次额度，设置更新从下一次运行生效。一次模型响应中的整批工具调用计一轮。 [设置入口](../../../../apps/desktop/ui/features/settings/sections/GeneralSettings.tsx) · [前台执行](../../../../packages/agent/src/runtime/app.ts) · [功能地图](../../../../references/features/settings.md)

新数据取 24。旧账本把默认 8 和用户输入的 8 存成同一个数值。首次升级把这类 8 改为 24，其余已保存值保留，升级标记与新值一起持久化。升级后可以重新选择 8，后续重启读回所选值。 [默认值与校验](../../../../packages/agent/src/defaults.ts) · [账本](../../../../packages/agent/src/work/ledger.ts)

## 原生实点与视觉复核

`pnpm --silent verify ui run foreground-turns --target native --run 33f6fbb8089b0e28` 退出码 0。逐张打开原图，比较了同一分区的行距、对齐、展开空间、焦点、输入内容和错误提示。未出现未知样式类。 [原生场景 JSON](artifacts/native.json) · [操作日志](logs/native.log) · [视觉复核](artifacts/visual-review.json)

| 操作 | 观察结果 | 证据 |
| --- | --- | --- |
| 从侧栏账户行打开「我的设置」 | 「通用 → 对话」显示默认 24 和范围 1–32，输入在原有分组行风格内对齐 | [默认值](screenshots/default.png) |
| 输入 33 并回车 | 输入恢复 24，设置窗口顶部浮层给出整数范围，字段位置保持一致 | [校验提示](screenshots/invalid.png) |
| 发送第一条消息，等待模型处理，打开设置并键入 8 | 首组工具结果到达前后，草稿 8、输入位置和焦点描边一致。回车保存后切到「权限」再返回，仍读到 8 | [刷新前](screenshots/draft-before-refresh.png) · [刷新后](screenshots/draft-after-refresh.png) · [保存后](screenshots/saved.png) |
| 回到聊天等待第一条消息完成 | 聊天显示第 1 至第 10 轮结果和最终答复，保存较低额度期间输入继续处理 | [十轮和答复](screenshots/ten-turns.png) |
| 发送第二条消息 | 执行并显示第 8 轮结果，出现 `turn_limit: 8 turns`，现有后台续办回执可见 | [八轮收束](screenshots/configured-limit.png) |

同一验证实例另用 `nsh test --target linux --trace` 重跑草稿刷新，首轮工具结果出现后继续使用原生输入节点 320，直到关闭设置之前只有一次创建记录。随后关闭原生窗口和 sidecar，再从同一 SQLite inode 启动，在设置页读回 8。补充脚本退出码 0。 [复验脚本](artifacts/native-restart.mjs) · [挂载追踪](logs/native-restart.log) · [重启结果](artifacts/native-restart.json) · [重启截图](screenshots/restarted.png)

## 协议、迁移和独立后台

| 验证 | 结果 | 证据 |
| --- | --- | --- |
| `verify api snapshot` 读取空测试库 | `settings.foregroundMaxTurns = 24`，退出码 0 | [初始快照](artifacts/api-default.json) |
| `verify api call settings.update` 校验 | 0、1.5、33 各返回 `API_REJECTED`，退出码 1。1、32、8 各收到 ack，退出码 0 | [0](artifacts/api-reject-0.json) · [1.5](artifacts/api-reject-1.5.json) · [33](artifacts/api-reject-33.json) · [1](artifacts/api-save-1.json) · [32](artifacts/api-save-32.json) · [8](artifacts/api-save-8.json) |
| 保存 8 并用 `verify env restart --scope all` 重启 | 后端代次变化，前后快照都读回 8。小菜的事项并发保持 2，全局兼容字段仍为 3 | [重启前](artifacts/api-before-restart.json) · [重启](artifacts/env-restart.json) · [重启后](artifacts/api-after-restart.json) |
| Agent 在隔离 SQLite 写入缺少迁移标记的旧形态 | 旧 17 保留，旧 8 升为 24，之后手动选回 8 并重启仍为 8 | [回归源码](../../../../packages/agent/tests/runtime.test.ts) · [Agent 测试日志](logs/agent-test.log) |
| Agent 用本地模型驱动前台和后台 | 当前前台运行继续完成十轮并回复，后续前台按八轮收束并创建一项 self 后台续办。后台完成十轮工具并进入最终答复，Bot 事项并发仍为 2 | [Agent 测试日志](logs/agent-test.log) |

## 全量检查和结论

`pnpm --silent verify check --run 33f6fbb8089b0e28` 退出码 0，9 项全部通过。Agent 110/110，桌面 99/99，验证 CLI 15/15。证据报告为 `status: passed`、`visualStatus: passed`、`fresh: true`。检查和原生场景使用同一源码指纹。隔离实例已停止。 [全量检查](artifacts/check.json) · [桌面日志](logs/ui-test.log) · [CLI 日志](logs/control-test.log) · [项目证据报告](artifacts/evidence-report.json) · [停止结果](artifacts/env-stop.json)

本轮验收覆盖隔离 GTK/X11、真实 sidecar 和本地模型替身。交付为工作树源码和验收证据。
