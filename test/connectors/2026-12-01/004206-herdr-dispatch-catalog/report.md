# Herdr 动态派单验证

- 验证时间为 2026-12-01 00:42–00:45 PST，代码位于 DeepBot 主工作树，基线为 `bef792c`。
- verify 实例为 `39fc9786ba556095`。真实 Herdr 验收与全量检查使用同一源码指纹 `fbe0786ce9cf63e8c9a45a552a2bebe15d48c600c45affd6f76ed396ac0acf3c`。 [启动记录](artifacts/verify-start.json)
- 环境为 Linux 7.0.0-44-generic、Node 26.14.0、NSH 0.4.0（`e626a8d`）、Herdr Desktop 0.1.18、Herdr Core 0.1.22。
- 真实 Herdr 验收用了独立 Xvfb、临时 HOME、Herdr 应用目录、Core 套接字和 DeepBot 数据目录。Bot 使用本地测试模型发出 `work_start`，连接器实际执行 `herdr-app` 和 `hc`。Codex 包装脚本在临时 HOME 内通过符号链接取得已安装的可执行文件。

## 实际调用

| 操作 | 观察到的结果 |
| --- | --- |
| 在隔离 Herdr 打开本机新建菜单，再读 `herdr_overview` | 两边的 19 个候选及 8 个已安装项一致。已安装项为 Claude Code、Codex、Pi、OpenCode、Cursor、Grok、Antigravity、Kimi。 |
| 分别用 Herdr 开启新终端 | 收到 8 个不同的终端地址，`hc get` 确认各终端的前台进程。Antigravity 由 `agy` 实际启动，和 Grok 同为 `blocked/auth`。 |
| DeepBot 启动后，在 Herdr 新增 `verify-herdr-future`，经聊天派单 | Herdr 发布新项目后，Bot 的最新派活清单读到它。`work_start` 识别用户点名，调用 `tab.new`，`hc send` 投递成功，智能体返回验证标记，事项进入 `review`。 |
| 经聊天点名清单外但可执行的 `verify-herdr-unlisted-live` | Core 实际启动程序并识别智能体，`hc send` 投递成功。事项收到验证标记并进入 `review`。 |
| 经聊天点名清单外的 `verify-herdr-never-installed-19d43` | `hc run` 收到原 ID 并退出 1，Core 返回 `spawn_failed` 和 `No such file or directory`。原始错误进入该事项的失败汇报，无终端会话。 |

[真实清单、启动参数、终端状态和事项回执](artifacts/herdr-real.json) · [实测日志](logs/herdr-live.log)

## 代码检查

| 命令 | 结果 |
| --- | --- |
| `node --test --test-name-pattern='[Hh]erdr' packages/agent/test/herdr*.test.ts packages/agent/tests/runtime.test.ts` | 退出 0，20 项通过。[日志](logs/herdr-tests.log) |
| `node scripts/check-feature-map.mjs` | 退出 0，15 个功能页覆盖 80 个界面入口和协议命令。 |
| `pnpm --silent verify api snapshot --run 39fc9786ba556095` | 退出 0，verify 沙箱缺少 `hc`，快照如实标记 Herdr 不可用。[接口返回](artifacts/verify-snapshot.json) |
| `pnpm --silent verify check --run 39fc9786ba556095` | 退出 0，18/18 项通过，含 Agent 233/233 和桌面 161/161。 [全量结果](artifacts/verify-check.json) |
| `pnpm --silent verify evidence report --run 39fc9786ba556095` | 退出 0，`fresh: true`。`incomplete` 的缺项为原生截图和视觉复核。 [证据汇总](artifacts/evidence-report.json) |

用 `node test/connectors/2026-12-01/004206-herdr-dispatch-catalog/artifacts/verify-live.mjs <临时输出目录> <Xvfb路径> <runId>` 可跑实测脚本。应从仓库根目录运行，PATH 中需有 `hc` 和 `herdr-app`。

## 验收边界

本轮核对真实启动、任务投递及失败回执。八个本机程序只做临时启动探测，完整事项验收使用隔离的验证智能体。当前 Herdr 版本在打开本机「+」菜单时发布清单，DeepBot 在下次派单或查询时读到更新。 [Herdr 新建菜单源码](https://github.com/herdrdev/herdr-app/blob/v0.1.18/defaults/mods/new-menu/main.js)

并行改动更新了主工作树指纹，旧快照的检查中止。全量检查复用同一主工作树的新快照，经源码指纹与本轮真实 Herdr 调用核对一致。隔离 Herdr Core、窗口和临时 HOME 已回收。
