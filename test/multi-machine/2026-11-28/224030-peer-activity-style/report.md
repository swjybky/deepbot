# 跨电脑 Bot「事项」与「即将进行」样式统一 验证记录

- 时间与时区：2026-11-28 22:40:30 – 22:49:41 PST（America/Los_Angeles）
- 验证人：AI 执行代理（主工作树就地开发与验证）
- 目标/触发条件：统一 DeepBot 桌面右侧「动态」面板中跨电脑 Bot 的「事项」与「即将进行」两个分区的展示样式，使分区标题、卡片圆角描边、运行/等待状态、例行双行排布、垂直间距及空态与本机 Bot（`BotInfoPanel.tsx` 的 `Activity()`）保持一致，同时严格保留现有数据来源、授权与可用操作。
- 代码：Git HEAD `4a5ac0b`，本任务改动文件：
  - `apps/desktop/ui/components/PeerPanel.tsx`
  - `apps/desktop/PeerPanelFixture.tsx`
  - `apps/desktop/FixtureApp.tsx`
  - `apps/desktop/tests/peer-panel.test.tsx`
- 环境：Linux x86_64、NSH `nsh 0.4.0 (e626a8d)`、私有 Xvfb（`/var/tmp/deepbot-xvfb.txzEVm/unpacked/usr/bin/Xvfb`）、GDK 后端 `x11`、`1280×800`（原生窗口截取 `1270×790`）、字体 `Noto Sans CJK SC`。
- 数据：
  - 本机与跨电脑对照：`FixtureApp.tsx`（`host.params.peerActivityCompare = true`）与 `PeerPanelFixture.tsx`（空态 / 有数据态 / `push-panel` 增量推送）；
  - 官方隔离实例：`runId = 6d5fded6e963f87c`，`sourceVersion = 10242449b769f4997a9192fc639b2775b61915ae8ecf29a8ba2bf9f01fa3fa66`（Bubblewrap + 真实 Node sidecar + 本地合成模型替身 `DEEPBOT_VERIFY_OK`）。
- 参照：`apps/desktop/ui/features/bot-info/BotInfoPanel.tsx`（`Activity()`）、`DESIGN.md`、`design/components/list.md`、`design/layout.md`。
- 总结论：**代码检查、原生显示对照、增量节点稳定性及隔离 `work-flow` 原生场景全部通过**；因共享主工作树内另有并行任务（文件/媒体预览）在 `22:40:20–22:44:19` 修改了 `FixtureApp.tsx` 等文件，`evidence report` 记录为 `stale`（`visualStatus: "passed"`、`failed: []`、`missing: []`），随后已在收敛后的最新主树重跑桌面与移动端定向复核全部通过；未测真实两台物理电脑跨网联调、Android 实机与 macOS/Windows 原生渲染。

## 复现与预期

1. 前置条件：改造前 `PeerPanel.tsx` 对跨电脑 Bot 的「事项」使用 `LinkRow`（`16px` 标题、`15px` 行文、右侧显示 `"进行中"`/`"等待"` 与 `"›"`，空态为 `"暂无"`），「即将进行」使用 `Section`（单框拼接 `"每周巡检 · 已暂停"`，空态为 `"暂无"`）。
2. 从真实入口执行的操作：在 `1280×800` 桌面端展开右侧「动态」面板，依次切换查看本机有数据 Bot（`xiaocai`）、跨电脑有数据 Bot（`remote-b`）、本机空态 Bot（`other`）、跨电脑空态 Bot（`remote-empty`）；在 `PeerPanelFixture.tsx` 中测试空态切换、事项详情进入/返回、「全部例行」子视图进入/返回及 `push-panel` 后台增量推送。
3. 可观察的预期结果：
   - 「事项」与本机一致使用 `<SectionLabel>`、`ActivityCard`、`PulsingDots`（仅运行中显示三点，非运行中不显示状态文字和 `›`），空态使用 `<EmptyState text="暂无进行中的事项" />` 虚线框；
   - 「即将进行」与本机一致使用 `<SectionLabel>`、每条独立 `<Group density="compact"><ListRow /></Group>`（上方标题、下方弱色 `"已启用"`/`"已暂停"`，保持只读无开关与右键删除），空态使用不可点击的 `"暂无例行"` 实线圆角卡片（与 `ActionRow` 几何一致），超出 8 条显示 `"全部例行"` `ActionRow`；
   - 后台增量更新原地刷新节点文字与无障碍标签，不重建卡片和例行行；
   - 「电脑」「已结束」「资料库」「配置」及事项/记忆/资料详情页保持原样；移动端共用 `PeerPanel.tsx` 编译与单测无回归。
4. 其它同类入口与边界：一并验证「全部例行」子视图（`topic === "routines"`）同样使用统一 `PeerRoutineRow` / `PeerRoutineEmpty` 样式，并验证 `library` 仍保留原有空卡（`暂无` × 2）。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `pnpm --silent verify check --run 6d5fded6e963f87c`（全仓隔离 10 项：feature-map、source-rules、source-copies、rules-tests 7/7、agent-types、agent-tests 198/198、desktop-clippy、desktop-types、desktop-tests 142/142、control-tests 22/22） | 0（10/10 passed） | 通过 | [verify-check.json](artifacts/verify-check.json) · [ui-test.log](logs/ui-test.log) · [agent-test.log](logs/agent-test.log) |
| `nsh test --target linux apps/desktop/tests/peer-panel.test.tsx`（私有 Xvfb `:2` 原生回归与截图） | 0（3/3 passed） | 通过 | [peer-panel-native.log](logs/peer-panel-native.log) |
| `nsh test --target linux --trace apps/desktop/tests/peer-panel.test.tsx`（原生节点与动画追踪） | 0（3/3 passed） | 通过 | [peer-panel-native-trace.log](logs/peer-panel-native-trace.log) |
| 最新主树收敛后定向复核：`nsh check apps/desktop && nsh test apps/desktop/tests/peer-panel.test.tsx && node scripts/check-rules.mjs && nsh check apps/mobile && node --test apps/mobile/tests/*.mjs` | 0（desktop 3/3、rules 24/24、mobile 11/11） | 通过 | [final-targeted-recheck.log](logs/final-targeted-recheck.log) |

`unknown class` 检查：已扫描 [ui-types.log](logs/ui-types.log) 与 [ui-test.log](logs/ui-test.log)，结果为 `NONE`（0 条告警）。

## 原生截图与实际对比

| 检查项与位置 | 参照/本机基准 | 本次跨电脑原生图 / 并排图 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 有数据态并排对照（`事项` + `即将进行`） | [local-with-data.png](screenshots/local-with-data.png) | [compare-with-data.png](screenshots/compare-with-data.png) · [remote-with-data.png](screenshots/remote-with-data.png) | 两侧「事项」标题基线对齐；首条运行中卡片高度、圆角、1px `#ECECEA` 描边、14pt semibold 标题与右侧三颗中性呼吸点一致；次条等待中卡片无多余文字与 `›`；「即将进行」独立分组卡片高度、双行字号与弱色状态完全对齐（本机显示本地时间+开关，跨电脑显示 `已启用`/`已暂停` 且无开关，符合只读语义） | 通过 |
| 空态并排对照（`暂无进行中的事项` + `暂无例行`） | [local-empty.png](screenshots/local-empty.png) | [compare-empty.png](screenshots/compare-empty.png) · [remote-empty.png](screenshots/remote-empty.png) | 两侧「事项」均显示相同高度与虚线描边的 `EmptyState("暂无进行中的事项")`；「即将进行」均显示同高同宽同圆角实线 `暂无例行` 卡片；跨电脑空态卡片无开关也无多余箭头，下方「电脑」「已结束」保留原样 | 通过 |
| 官方隔离 `work-flow` 原生场景（5 张） | `DESIGN.md`、`list.md`、`dialog.md` | [01-activity](screenshots/native-work-flow-1795934515170-e126cd90-01-activity.png) · [02-work-detail](screenshots/native-work-flow-1795934515170-e126cd90-02-work-detail.png) · [03-closed](screenshots/native-work-flow-1795934515170-e126cd90-03-closed.png) · [04-reopened](screenshots/native-work-flow-1795934515170-e126cd90-04-reopened.png) · [05-reopened-again](screenshots/native-work-flow-1795934515170-e126cd90-05-reopened-again.png) | 已逐张打开原图核对并通过 `evidence review-save` 记录为 `passed` | 通过 |

- 是否实际打开原图：是（已打开全部 4 张原生对照图、2 张并排对比图与 5 张 `work-flow` 原生图）。截图尺寸/环境是否一致：是（4 张全窗截图均为 `1270×790`，并排裁剪图均为 `680×850` / 单侧面板 `320×790`，同一 Linux Xvfb + `Noto Sans CJK SC`）。
- 实际入口点击、输入、保存和持久化结果：已验证点击侧栏各 Bot 切换动态面板、点击远端事项进入详情并返回、点击「全部例行」进入子视图并返回；未变更持久化或协议格式。
- Fixture 覆盖范围与真实业务覆盖范围：`FixtureApp.tsx` 与 `PeerPanelFixture.tsx` 均按 `packages/agent/src/multihost/panel.ts` 真实 `PanelResult` 结构构造快照与增量响应，覆盖空态、运行/等待态、启用/暂停例行、>8 条「全部例行」与增量状态变更；真实跨物理主机联调未在本轮执行。
- 动画关键帧/节点稳定性：`peer-panel-native-trace.log` 显示 `host.send(push-panel)` 触发后仅停止并卸载 `PulsingDots` 子节点（`Remove { id: 420 }`），随后原地更新事项 `AccessibilityLabel`（`查看事项 整理远端项目资料，等待`）与例行描述 `Text`（`已暂停`），无整卡或整行 `Create` 重建。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| `verify ui run work-flow --target native --run 6d5fded6e963f87c` | 真实 sidecar 派活并打开/重开事项详情 | 退出码 0，5 张原生图保存且复核通过 | [ui-work-flow-native.json](artifacts/ui-work-flow-native.json) · [review-save.json](artifacts/review-save.json) | 通过 |
| `verify evidence report --run 6d5fded6e963f87c` | 汇总检查、原生场景与复核状态 | `visualStatus: "passed"`、`failed: []`、`missing: []`，因并行任务于 22:40–22:44 修改了共享主树文件而返回 `status: "stale"`（`fresh: false`） | [evidence-report.json](artifacts/evidence-report.json) · [env-stop.json](artifacts/env-stop.json) | 已记录边界 |

## 失败、未验证项与复验

- 并行主工作树影响：`6d5fded6e963f87c` 实例在 `sourceVersion: 10242449b769f499...` 下全量 `verify check` 10/10 与原生 `work-flow` 均通过，随后因共享主树上的并行媒体预览/文件打开任务修改了 `FixtureApp.tsx` 等文件导致 `evidence report` 标记 `stale`；已核对本任务在 `FixtureApp.tsx`（第 270–300 行、第 717–760 行）及 `PeerPanel.tsx` / `PeerPanelFixture.tsx` / `peer-panel.test.tsx` 的改动完整无冲突，并在最新收敛主树重跑定向复核全过。
- 未验证范围：未在两台真实物理电脑间经协调服务联调实时 `panel.query`；未在 Android 真机与 macOS / Windows 原生宿主渲染验证。
- 若需一份完全 `fresh: true` 的单轮隔离总报告，待全部并行任务彻底收工后在主工作树重新运行一次 `pnpm --silent verify env start`、`verify ui run work-flow --target native`、`verify check`、`evidence review-save` 与 `evidence report` 即可。

## 最终结论

- **代码检查**：通过（隔离全仓 `verify check` 10/10 + 最新主树桌面/移动端/防错规则定向复核全过，0 `unknown class`）。
- **原生显示**：通过（Linux Xvfb GTK4 原生窗口中，跨电脑 Bot 的「事项」和「即将进行」与本机 Bot 在有数据和空态下均达成结构、字号、圆角描边、状态指示与间距一致）。
- **实际交互与节点稳定**：通过（事项点击进详情/返回、「全部例行」切换与返回、`push-panel` 增量更新均通过 `--trace` 零重建验证）。
- **真实业务边界**：隔离 sidecar `work-flow` 通过；真实跨物理机联调、Android 实机与 macOS/Windows 未测。

对话中展示的最终结果图片：[compare-with-data.png](screenshots/compare-with-data.png)（有数据态并排对照）与 [compare-empty.png](screenshots/compare-empty.png)（空态并排对照）。
