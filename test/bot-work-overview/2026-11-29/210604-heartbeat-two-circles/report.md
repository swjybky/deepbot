# Bot 运行概览 · 双圆形计数 验证记录

- 时间与时区：2026-11-29 20:30–21:06 (-0800)
- 验证人：小器（Claude Code）
- 目标/触发条件：用户修订「做 2 个圆形图标，把数字放到图标里面融合」。左上改为两个并排 36pt 圆形：左圆进行中（脉搏图标），右圆已完成未看（勾），图标与数字都在圆内，两圆视觉权重一致，未看不特殊高亮。点任一圆打开同一总览；展开面板未看为普通计数色，跳转、已看语义不变。取代上一版「一个圆外挂两个角标」，旧角标证据已删除。
- 代码：基于 bef792c 的未提交改动。心跳相关文件 SHA-256 见 [heartbeat-source-sha256.txt](artifacts/heartbeat-source-sha256.txt)（WorkOverview.tsx、bot-work-overview.json 场景、design/sidebar.md、功能地图页、work-overview.test.tsx），全量检查前后核对一致。
- 环境：Linux 7.0.0-43-generic，NSH 0.4.0 (e626a8d)，verify CLI Bubblewrap 隔离实例 + Xvfb（/var/tmp/deepbot-xvfb.txzEVm），1270×790 窗口。
- 数据：runId `bf34d4c6ea023390`，sourceVersion `397e1f2a2b45132f911435a055fd1db8e8fc4d21d683bb7311c8dda7128c3c0a`，真实 Node sidecar + 本地模型替身。工作区同时含跨账号共享事项的改动。
- 参照：[design/sidebar.md 顶部操作与运行概览](../../../../design/sidebar.md#顶部操作与运行概览)、[功能地图](../../../../references/features/bot-work-overview.md)。
- 总结论：**通过**。全量检查 18/18，原生场景通过，evidence report `passed`。

## 代码检查

| 命令 | 退出码 / 结果 | 证据 |
| --- | --- | --- |
| `pnpm --silent verify check --run bf34d4c6ea023390`（第一次） | 1，17/18；agent-tests 中 `runtime.test.ts:3983`「事项状态已变化，请重新验收」失败，与本改动无关 | [check-attempt1-flaky.json](artifacts/check-attempt1-flaky.json) |
| `pnpm --silent verify check run --scope agent --run bf34d4c6ea023390` ×2（同源码） | 0，10/10 两次通过，判为偶发 | [agent-rerun-1](artifacts/agent-rerun-1.json)、[agent-rerun-2](artifacts/agent-rerun-2.json) |
| `pnpm --silent verify check --run bf34d4c6ea023390`（最终，sourceVersion 397e1f2a…） | **0，18/18 passed** | [check.json](artifacts/check.json)、[logs/](logs/) |
| `pnpm --silent verify ui run bot-work-overview --target native --run bf34d4c6ea023390` | 0，6 张截图 | [native.json](artifacts/native.json) |
| `pnpm --silent verify evidence report --run bf34d4c6ea023390` | **passed**，无缺项 | [evidence-report.json](artifacts/evidence-report.json) |

跨账号共享事项的同期全量检查（run 0b163efeda335c9e）为 16/18（source-rules、rules-tests 为 connectors/herdr.ts 规则），无可复用的全量通过结果，故本轮单独在含最终心跳源码的稳定基线上执行。

## 原生截图与实际对比

| 检查项 | 本次原生图片 | 实际查看结果 | 结论 |
| --- | --- | --- | --- |
| 空态 0/0 | [01](screenshots/01-empty.png) | 两圆均浅灰图标与 0；两区空态文案 | 通过 |
| 进行中 1 | [02](screenshots/02-running-no-unseen.png) | 左圆深色脉搏+粗体 1，右圆浅灰 0 | 通过 |
| 进行中 1、未看 2 | [03](screenshots/03-running-and-unseen.png) | 两圆同样式深色粗体，无反白 | 通过 |
| 点右圆展开 | [04](screenshots/04-two-sections.png) | 同一两区概览；「2 未看」标题与行尾徽标均为灰色普通计数 | 通过 |
| 打开对话看到结果 | [05](screenshots/05-chat-seen.png) | 右圆归 0 | 通过 |
| 点左圆展开 | [06](screenshots/06-done-no-unseen.png) | 同一概览；已完成「2 件」，行尾未看徽标消失 | 通过 |

是否实际打开原图：是。视觉复核 6 项 passed，见 [review.json](artifacts/review.json)。

## 未验证项

- 悬停提示的原生截图（场景不含原生悬停）；提示文案与两圆无障碍标签由源码确定：「运行概览：进行中 N 件，已完成未看 N 件（快捷键）」「进行中 N 件」「已完成未看 N 件」。
