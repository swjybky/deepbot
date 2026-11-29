# 已答复卡片长文本展开

2026-11-25 PST。基线为 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa` 加任务开始时共享工作树的并行改动。基线 verify 实例为 `abdb18b9a0a5aa18`，源码指纹为 `52722821aa314c7670bf5fd12cd3c974eea0d9b64a5e48c2c7aa694d84e9917f`。最终验收实例为 `73ee345072384ab3`，源码指纹为 `2eb584c678c0e75a3178ee8b01040d92a59d06f5d3037b1748062b1b780e66f9`。

原生环境为 Ubuntu 26.04.1、NSH 0.4.0 (e626a8d)、GTK 4.22.4、X11/Cairo。私有 Xvfb 显示 1440×900，窗口 1280×800，NSH 导出的内容截图 1270×790。正式入口 `App.tsx` 的 `attention-flow` 场景使用 Bubblewrap 中的真实 Node sidecar 和本地模型替身。用于稳定控制刷新时序的 `FixtureApp.tsx` 使用同一套原生对话组件和合成协议事件，长文首句与答复取自需求，后续段落为合成数据。

## 定位和根因

对话列表把这条记录作为 `AttentionCard` 渲染。截图描述中的长文首句、A 徽标和用户答复对应 `ChoiceCard` 的标题和已答复行。折叠状态记录在该卡片实例的本地 signal 中。

一次点击只有一条 `Press`，标题高度从 42 增至 105，静止等待 500 ms 仍可看到全文结尾。第一条 `attention.opened` 更新同一 ID 的记录后，trace 移除卡片节点 892，标题按钮从 894 换为 974。修复后卡片 694 和标题按钮 696 贯穿三次刷新及主动收起。 [基线 trace](logs/baseline-trace.log) · [修复 trace](logs/fixed-trace.log) · [节点与像素对照](artifacts/native-comparison.json)

`ChatPane` 的列表行已有稳定 ID。行内原先直接用提问记录的响应式字段构造 JSX 三元分支，后台快照和增量更新都会让这个表达式重新创建卡片，新的 `ChoiceCard` 将展开初始化为 false。T3 单题和多题的分支有同样的挂载方式。修复以实际显示模式的稳定布尔值和 NSH `<If>` 保持分支，并按问题 ID 更新 T3 题目。共用 `ChoiceCard` 的标题区域和详情文字使用相同的方式保留现有节点。

[挂载分支](../../../../apps/desktop/ui/features/chat/AttentionCard.tsx) · [共用卡片](../../../../apps/desktop/ui/components/ChoiceCard.tsx) · [自动回归](../../../../apps/desktop/tests/choice-card.test.tsx)

## 原生对照

| 操作 | 修复前 | 修复后 |
| --- | --- | --- |
| 在同一位置单击右侧箭头并静置 | 单条 `Press` 后显示全文 | 单条 `Press` 后显示全文 |
| 指针保持在标题区，发送三条同 ID 更新 | 第一次更新即回缩，后续每次都换节点 | 标题节点保留，全文显示「后台更新 3」并且悬停高亮保持 |
| 移动指针 | 刷新时指针仍在区域内，高亮已丢失 | 在标题区内移动保持高亮，离开后恢复底色，重新进入再次高亮 |
| 主动折叠与另一张卡片 | 刷新已经强制收起第一张 | 主动点击收起第一张，展开第二张时第一张保持收起 |

已实际打开原生截图，核对两行预览、展开后的完整末行、箭头方向、A 徽标及相同答复文字。像素取样点为截图坐标 (800, 380)，悬停色为 `246,246,245`，退出后的底色为 `255,255,255`。

[修复前静止展开](screenshots/baseline-02-static.png) · [修复前刷新回缩](screenshots/baseline-03-refreshed.png) · [修复后刷新全文](screenshots/fixed-03-refreshed.png) · [主动收起](screenshots/fixed-07-collapsed.png) · [两卡独立](screenshots/fixed-08-independent.png)

## 同类回归

- 同一份完整快照回放对照中，已答复卡片修复前折回，修复后保持展开。专项用例也核对带动作说明的卡片从待答复进入已答复时保留展开，主动收起后继续保持收起。 [基线快照](logs/baseline-full-snapshot-native.log) · [修复快照](logs/fixed-full-snapshot-native.log) · [原生专项](logs/full-snapshot-native.log)
- T3 原生用例覆盖单题原 ID 更新、切换题目 ID，以及多题更新后只有已展开项保持展开。现有卡片回归同时覆盖选择、其他答复、T3 多选提交和审批。 [原生 T3 trace](logs/remote-questions-native.log) · [桌面专项](logs/choice-card-headless.log)
- 事项详情中共用 `ChoiceCard` 的外部请求也通过原生实点。更新同一请求后，详情里的卡片保留展开并显示新增末行，对话里同一请求的卡片仍为两行预览。事项摘要和进度使用各自的 `ActivityCard`。 [详情原生截图](screenshots/work-choice-expanded.png) · [详情 trace](logs/work-choice-native.log)

## 复验

从仓库根目录按 [同一操作脚本](scripts/run-native.sh) 运行 GTK/X11 对照。基线通过 `DEEPBOT_REPLY_CARD_SOURCE` 指向 verify 重新加载前的隔离源码副本，修复版使用当前工作树。使用 `DEEPBOT_VERIFY_XVFB` 指向现有 Xvfb 二进制。 [输入和刷新序列](scripts/reply-card-native.js)

同一份完整快照回放序列通过 `nsh test --target linux --trace FixtureApp.tsx` 从标准输入执行，同样使用隔离 Xvfb。 [快照对照脚本](scripts/full-snapshot-native.js)

## 项目检查

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `bash scripts/run-native.sh baseline` 和 `bash scripts/run-native.sh fixed`（本报告目录） | 基线 1，修复版 0 | 基线有意断言失败，修复版原生对照通过 |
| `nsh test apps/desktop/tests/choice-card.test.tsx` | 0 | 桌面专项 9/9 |
| `pnpm --silent verify check --run 73ee345072384ab3` | 0 | 9/9 检查通过。Agent 107/107、桌面 99/99、验证工具 15/15 |
| `pnpm --silent verify ui run attention-flow --target native --run 73ee345072384ab3` | 0 | 正式入口的提问、选项答复、保留答案通过 |
| `pnpm --silent verify evidence report --run 73ee345072384ab3` | 0 | `status: passed`，`visualStatus: passed` |
| `git diff --check` | 0 | 差异格式检查通过 |

全量检查覆盖功能地图、源码规则、类型检查、Rust Clippy 和离线测试。 [检查 JSON](artifacts/check-final.json) · [截图复核](artifacts/review-observations.json) · [verify 报告](artifacts/evidence-report.json)

初次全量检查后的原生复跑遇到共享构建缓存锁超时。缓存释放后，采用相同源码指纹和新实例 `73ee345072384ab3` 生成正式入口截图。 [超时记录](artifacts/attention-flow-cache-blocked.json) · [原生运行日志](logs/attention-flow.log) · [待答复](screenshots/verify-open.png) · [已答复](screenshots/verify-answered.png)

私有原生会话只读写合成数据。本轮核验的是 Linux GTK/X11 和共享桌面逻辑，Wayland、macOS、真实 T3 线程及用户已安装窗口未实测。
