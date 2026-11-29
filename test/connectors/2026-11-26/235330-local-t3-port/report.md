# 本机 T3 端口配置验证

「我的设置 → 连接 → 执行器 → T3 Code → 配置连接」现在直接编辑本机端口。新表单留空，端口必须是 1–65535 的十进制数字。新连接将该端口用于 `127.0.0.1` 的 `/mcp`，显式配置的回环 URL 延用原协议、主机和路径。

## 复现与修复

修复前，真实原生表单只有新派工权限、派活连接和审批连接，协议缺少端口字段，Agent 创建 MCP 客户端时给空 URL 补上 `13773`。修复前的隔离实例是 `eeb6596e8867d235`。[原生截图](screenshots/before.png) · [原生步骤和控件列表](logs/before.log)

修复后，设置命令把端口交给 Agent 校验，成功后一起保存目标地址及更新过的凭据。地址优先级为 `t3.savedUrl`、`DEEPBOT_T3_ENDPOINT`、`t3.url`。只有历史凭据时暂停连接，输入端口后复用原凭据。更换已配对连接的显式端口需要目标服务的对应凭据。派活及审批的配对链接先与目标核对；冲突、认证或试连失败保留生效配置和编辑草稿。

## 验收环境

Linux GTK/X11，私有 Xvfb 和 Bubblewrap 网络命名空间。实际运行 DeepBot 桌面入口和 Node sidecar，MCP 服务为隔离 T3 协议替身。全部配对码、令牌及项目均为合成测试数据。

最终隔离实例为 `928b544308cd2349`，源码指纹为 `406096174f63f9d3d2479c968a2fe9703d380352cec00a037714ec45c25dc2d1`。以接单时的工作区快照为基线，叠加本次 15 个参与构建、测试和功能地图检查的文件。源码清单附 SHA-256，便于区分共享工作区的同期修改。[源码清单](artifacts/isolated-source.json) · [实例参数](artifacts/env.json)

| 验收项 | 观察结果 | 证据 |
| --- | --- | --- |
| 空白端口与配对冲突 | 原生场景先断言端口为空。填入 13773 并提供来自 3773 的链接，出现主机与端口不匹配提示，输入和配对草稿保留。 | [错误反馈](screenshots/01-port-mismatch.png) |
| 保存、重开、取消 | 改填 3773 后成功兑换同一个一次性配对码。重开显示 3773、状态可用、凭据输入为空。清空端口后取消，再打开仍为 3773。 | [保存后的界面](screenshots/02-saved-endpoint.png) · [原生场景返回](artifacts/native.json) |
| 旧凭据与重启 | 只有旧凭据的实例报告缺少端口；显式填写 3773 后复用该凭据。另建连接器模拟重启，传入指向 13773 的环境变量，读取的项目仍是 `/isolated/local-3773`。 | [连接状态和项目响应](artifacts/routes.json) |
| 查询、派活、审批 | 派活凭据在 3773 上启动一个线程并收到完成结果。兑换只读码后，项目查询成功、派工被拒绝。Agent 回归单独核对审批请求的目的地址、Bearer 身份和 scope。整个综合场景中 13773 建立的 MCP 会话为 0。 | [服务计数](logs/fixture.log) · [实际路由](artifacts/routes.json) · [Agent 回归](logs/agent-test.log) |
| 回环地址与范围 | 在真实 IPv6 `::1` 回环查询项目。端口 1 和 65535 均生成了预期请求目标；越界值、路径与非数字输入在发请求前被拒绝。回归覆盖 `127.0.0.2` 和自定义 MCP 路径。 | [IPv6 与端口边界](artifacts/endpoint-boundaries.json) |
| 原生后台刷新 | 连续三次快照中端口输入节点保持 1118，键入 `377` 后继续按 `3` 得到 `3773`，取消后端口恢复为空。 | [刷新对照](artifacts/refresh.json) · [刷新后原生截图](screenshots/port-after-refresh.png) |
| 远端回归 | 独立配置两台执行器，核实错误凭据、改名、断开、重连。从事项选中第二台的 `/isolated/office` 并收到执行结果。 | [远端场景返回](artifacts/remote.json) · [事项结果](screenshots/remote/08-remote-result.png) |

## 检查结果

- 隔离源码的 `verify check --run 928b544308cd2349` 退出码 0，九项全部通过，含 138 项 Agent 测试、122 项桌面测试和 15 项控制 CLI 测试。运行环境为 Linux 7.0.0-43-generic x86_64、Node 26.13.1、NSH 0.4.0（e626a8d）。[全量检查](artifacts/check.json)
- 两个原生场景均退出 0，逐图复核了 10 张原生截图。`evidence report` 和 `visualStatus` 均为 `passed`，`failed`、`missing` 均为空。[证据报告](artifacts/evidence-report.json)
- 共享工作区同时运行了全量 `verify check`，实例 `b08abb4649789196` 的九项检查中五项通过、四项失败。失败包括 `board-store.ts` 的账本边界规则及其规则自测，以及并行修改中的多机 Bot 迁移、同宿主事项可见性和迁移弹窗测试。该次运行的桌面和 Agent 类型检查均通过。并行事项保留原样。[共享结果](artifacts/shared-check.json) · [失败用例](logs/shared-check-failures.log)
- 准备验证副本时，包管理器曾将共享开发目录中的 7 个依赖符号链接指向临时副本。已改回仓库内的依赖路径，并验证 Agent 连接器、TypeScript 以及协调服务依赖可加载。最终实例使用独立的依赖副本。未安装、发布桌面应用，未读取用户配对材料或操作运行中的 T3。


