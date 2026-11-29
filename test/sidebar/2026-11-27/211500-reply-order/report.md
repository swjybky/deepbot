# 侧栏普通列表收到真实新回复后恢复置顶首行

- 时间与时区：2026-11-27T21:48-08:00
- 验证人：Agent（隔离验证）
- 目标/触发条件：修复普通 Bot 列表排序回归——既保持「点击远端 Bot、加载旧历史、目录刷新、重连重放、草稿与用户自身发送不跳位」，又恢复「本机与远端 Bot 收到真实新回复时自动移至普通区首位，且保持当前选中会话、草稿与输入焦点，置顶区位置与原顺序不变」。
- 代码：
  - 发行基线对照：`88fbcd4`（`Carry accepted sidebar pin state through compact peer directories`）
  - 候选工作树：`dist/sidebar-reply-order-2850730/candidate`（基于 `88fbcd4`，`sourceVersion=6da344b7f876401d3a664618c9e8426310df61148e30cfda95333a4e586f7aec`）
  - 工作区补丁：`artifacts/workspace.patch`（基于刷新后的主工作区快照，已通过 `git apply --check`）与发行线补丁 `artifacts/product.patch`
- 环境：`Linux nxnj 7.0.0-43-generic #43-Ubuntu SMP PREEMPT_DYNAMIC Fri Oct 23 13:25:25 UTC 2026 x86_64 GNU/Linux`、`nsh 0.4.0 (e626a8d)`、Xvfb（`/var/tmp/deepbot-xvfb.QQmuTl/usr/bin/Xvfb`）、Bubblewrap 沙箱
- 数据：双宿主隔离数据目录、环回 Coordinator（`127.0.0.1:24878`）、双真实 sidecar 与本地替身模型（收到 `DEEPBOT_VERIFY_LATE_REPLY` 时延迟 4 秒返回 `DEEPBOT_VERIFY_LATE_OK`，留出切回原会话并保留输入焦点的时间）
- 参照：原回归基线 [042922-remote-click-order](../042922-remote-click-order/report.md)、[design/sidebar.md](../../../../design/sidebar.md)、[references/features/sidebar.md](../../../../references/features/sidebar.md)
- 总结论：**已验证通过**（9/9 全量检查、`peer-directory` 双宿主原生场景、全部 14 张原生截图人工读图复核、`evidence report` 返回 `status: "passed"` 与 `fresh: true`）

## 根因与源码修改

1. **根因**：`88fbcd4` 为修复「点击远端 Bot 加载旧历史导致跳顶」，将 `apps/desktop/ui/state/bots.ts` 的 `otherBots` / `hiddenBots` 改为纯按 `createdAt` 降序（`byCreation`），完全移除了新回复时间参与排序，导致本机或远端 Bot 真实回复后无法上移。
2. **修复方案（归属端权威记录 + 轻量目录同步）**：
   - **归属端记录权威回复时间**：[protocol.ts](artifacts/product.patch) 为 `Bot` 与 `thread.delta` 增加 `lastReplyAt?: number`；[ledger.ts](artifacts/product.patch) 在 `addMessage()` 写入 `author.kind === "bot"` 的消息时将 `bot.lastReplyAt` 单调递增到 `Math.max(bot.lastReplyAt ?? 0, message.createdAt)`。
   - **防止客户端伪造、重放或旧数据污染**：[runtime/app.ts](artifacts/product.patch) 在 `bot.upsert` 中忽略客户端传入的 `lastReplyAt`（保留归属账本原值）；旧账本在 `migrateLedger()` 时按已有 Bot 消息时间一次性回填；发出真实回复与前景同步 `thread.delta` 时携带 `lastReplyAt`。
   - **多端增量与轻量目录同步**：[peer-directory.ts](artifacts/product.patch) 与 [multihost/types.ts](artifacts/product.patch) 在 `directoryBot` / `compactDirectory` / `DirectoryEntry` 中透传 `lastReplyAt`；[multihost/manager.ts](artifacts/product.patch) 在 `onLocalAgentEvent`、`botSignature`、`applyRemoteDeltaEvent` 和 `computeSnapshotDeltas` 中单调更新 `applyReplyTime`（仅接受更大值），并在所属端 `lastReplyAt` 升高时向在线对端推送轻量目录。
   - **桌面单调排序**：[bots.ts](artifacts/product.patch) 按 `Math.max(bot.createdAt ?? 0, bot.lastReplyAt ?? 0)` 降序排列普通区与展开的隐藏区，置顶区继续按 `pinnedAt` 升序保持原顺序；[runtime.ts](artifacts/product.patch) 仅在收到更大的 `event.lastReplyAt` 时原地更新对应 Bot 的 `lastReplyAt`。旧版对端未携带该字段时自动退回 `createdAt`。

## 复现与前后对照

| 检查场景 | 基线 `88fbcd4`（`runId=6fe2500807b2cb0a`） | 候选修复（`runId=c1dbe0e483b24248`） | 证据 |
| --- | --- | --- | --- |
| 初始目录与点击远端历史 | 正常：地图助手、行李助手、行程助手，点击不跳 | 正常：保持「地图助手、行李助手、行程助手」，点击与分页加载不跳 | [directory-order](screenshots/directory-order.png) · [route-history](screenshots/route-history.png) |
| 远端 Bot 真实回复（观看小菜 + 草稿焦点） | **失败**（`UI_FAILED`）：等待 `nth=0` 为「行程助手」90 秒超时，仍停在第 3 位 | **通过**：行程助手移至普通区第 1 位，小菜保持选中且输入框保留「本机草稿x」及光标焦点 | [基线失败](screenshots/baseline-remote-reply-failed.png) · [等待回复](screenshots/remote-reply-pending.png) · [远端回复后](screenshots/remote-reply.png) |
| 本机 Bot 真实回复（取消置顶、观看地图助手 + 草稿焦点） | 未执行到此步（前一步已中断） | **通过**：小菜从第 2 位移至普通区第 1 位并亮起未读圆点，地图助手保持选中且输入框保留「地图草稿y」及光标焦点 | [本机等待](screenshots/local-reply-pending.png) · [本机回复后](screenshots/local-reply.png) |
| 重新置顶与双窗口收尾 | — | **通过**：小菜重新置顶排于原置顶后，普通区恢复「行程助手、地图助手、行李助手」 | [reply-order-done](screenshots/reply-order-done.png) |
| 回归单元测试（修复前对照） | Agent 新用例 `0/3` 通过；桌面新用例 `1/2` 通过（`only the owner's reply time...` 失败） | Agent 新用例全过；桌面 `sidebar-order.test.tsx` 全过（含键盘 `x`/`y` 焦点断言） | [agent-before](logs/agent-before.log) · [desktop-before](logs/desktop-before.log) |

### 前后对照截图

![基线 88fbcd4 远端回复后行程助手仍滞留第 3 位](screenshots/baseline-remote-reply-failed.png)

![修复后：切换回小菜并输入本机草稿等待远端回复](screenshots/remote-reply-pending.png)

![修复后：远端行程助手回复顶到普通区首位，小菜会话与草稿本机草稿x保持焦点](screenshots/remote-reply.png)

![修复后：取消置顶小菜后查看地图助手等待本机回复](screenshots/local-reply-pending.png)

![修复后：本机小菜回复顶到普通区首位，地图助手会话与草稿地图草稿y保持焦点](screenshots/local-reply.png)

## 代码检查与测试

在最终 `candidate`（`runId=c1dbe0e483b24248`，`sourceVersion=6da344b7f876401d3a664618c9e8426310df61148e30cfda95333a4e586f7aec`）执行全量 `pnpm --silent verify check --run c1dbe0e483b24248`，**9/9 全部通过**：

| 检查项 | 范围/指标 | 退出码 | 结果 | 日志 |
| --- | --- | --- | --- | --- |
| `feature-map` | 14 个功能页覆盖 59 个入口和协议命令 | 0 | passed | [map-check.log](logs/map-check.log) |
| `source-rules` | 24 条防错规则检查（0 `as never` 等违规） | 0 | passed | [source-rules.log](logs/source-rules.log) |
| `rules-tests` | 3 passed / 0 failed | 0 | passed | [rules-test.log](logs/rules-test.log) |
| `agent-types` | TypeScript `tsc --noEmit`（0 诊断） | 0 | passed | [agent-types.log](logs/agent-types.log) |
| `agent-tests` | 175 passed / 0 failed / 0 skipped | 0 | passed | [agent-test.log](logs/agent-test.log) |
| `desktop-clippy` | Rust Clippy 校验 | 0 | passed | [ui-clippy.log](logs/ui-clippy.log) |
| `desktop-types` | NSH / Desktop 类型检查 | 0 | passed | [ui-types.log](logs/ui-types.log) |
| `desktop-tests` | 129 passed / 0 failed / 0 skipped | 0 | passed | [ui-test.log](logs/ui-test.log) |
| `control-tests` | 16 passed / 0 failed / 0 skipped | 0 | passed | [control-test.log](logs/control-test.log) |

- 视觉复核与报告：`evidence review-save` 已保存全部 14 张原生截图核对结论，`evidence report` 返回 `status: "passed"`、`fresh: true`、`visualStatus: "passed"`（[evidence-report.json](artifacts/evidence-report.json)）。
- 补丁与主工作区校验：
  - [product.patch](artifacts/product.patch) 对冻结源码 `dist/local-1.0.0-20261127.063500/source` 通过 `git apply --check`。
  - [workspace.patch](artifacts/workspace.patch) 基于刷新后的主工作区快照重新合入生成，对当前主工作区 `/home/swj/project/deepbot` 通过 `git apply --check`，并在刷新后的隔离工作区中通过 `scripts/check-rules.mjs`（24 条规则）、`packages/agent` `tsc --noEmit` 与 112/112 定向 Agent 单元测试（`multihost.test.ts`、`peer-panel.test.ts`、`runtime.test.ts`）。

## 未验证项与范围声明

- 仅在 Linux x86_64 私有 Xvfb 显示、隔离账本、环回 Coordinator 和本地替身模型上实测；**macOS、Windows、真实公网/外置模型 API 与应用打包安装** 未实测。
- 全量 9 项 `verify check` 与双宿主原生场景均在基于 `88fbcd4` 的隔离候选副本上跑通；针对刷新后主工作区快照另跑了规则检查、Agent 类型检查、112 项 Agent 单元测试及 `git apply --check`，未在主工作区本身直接执行修改或全量构建。

## 最终结论

- 代码检查：通过（`candidate` 全量 `verify check` 9/9 通过；刷新工作区通过规则、类型及 112 项 Agent 测试）
- 原生显示：通过（14 张原生截图全部逐张查看并保存复核，`evidence report` 为 `passed`）
- 实际交互：通过（双宿主实时收发、点击不跳位、草稿与键盘焦点保持、置顶顺序保持）
- 真实业务：隔离真实双 sidecar + 环回 Coordinator 通过；真实大模型及 macOS/Windows 未验证
