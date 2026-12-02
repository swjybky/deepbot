# 连接

## 1. 功能说明

「我的设置 → 连接」的「执行器」显示本机及远端 T3 Code 和 Herdr。「连接器」管理普通 MCP 及已有的自定义 ACP。「执行偏好」配置 Bot 自己运行后台事项时的行为。

Herdr 是内置的终端智能体执行器，对所有 Bot 可用。派活时，Bot 用 `work_start` 的 `assignee: "herdr"`，可选 `herdrAgent` 和 `herdrModel`。DeepBot 在 Herdr 窗口里新开标签页，启动对应智能体并发送任务；窗口没开时改用 `hc` 在后台启动。Bot 可在 code mode 里管理空间、启动和操作智能体，并逐个关闭已正常退出的终端。

普通 MCP 提供工具。每个服务单独授权给已有 Bot。空名单有效。「新建 Bot 默认可用」开启时，后续创建的 Bot 会加入该服务的名单。关闭开关后，已经加入名单的 Bot 继续按名单授权。

## 2. 用户路径

1. 点左侧栏底部账户行「deepbot」（`id:sidebar-account`），再点「连接」（`id:settings-connections`）。
2. 在「执行偏好」点「Bot 自己」卡片的「配置」（`id:self-configure`），展开思考等级、上下文窗口、图片输入和项目说明。改动即时保存，后台事项从下一次模型请求起使用新值。
3. T3 Code 卡片显示新派工档位、T3 已授权档位的差异以及审批连接状态。点「配置连接」（`id:t3-configure`）展开整行表单，本机端口（`id:t3-local-port`）只填数字，例如 `3773`。可选新派工权限、填派活及审批连接凭据。同一地址凭据留空继续使用已有值。连接失败会保留草稿。
4. 点「执行器」末尾的「添加执行器」（`id:executor-add`），填写远端 T3 Code 名称、环境或 MCP 地址、派活配对凭据，以及选填的审批设备凭据。校验通过后显示独立卡片。「管理」可改名、更新地址或凭据、断开和重连。
5. 点「连接器」网格末尾的「添加连接器」卡片（`id:mcp-add`）。无服务时点「暂无连接器」卡片。整页表单可填名称、Streamable HTTP 地址及可选 Bearer 令牌，在「已有 Bot」勾选或取消授权，独立选择新建默认值。添加成功后回到卡片网格。
6. 服务卡片显示连接状态、工具数量和可用 Bot 数量。点卡片底部的「管理」可编辑名单及默认值，也可断开或重连。断开会保留配置及授权，重连按保存的名单生效。已有 stdio 服务可管理授权和连接状态，进程参数从本地配置读取。
7. 「执行器」网格里的 Herdr 卡片（`id:connector-herdr`）显示侧车启动时读取的本机可启动智能体（`id:herdr-agents`）、派活状态，以及 Bot 能否操作已有终端（`id:herdr-control`）。在聊天中指定 Herdr 和智能体即可派活。Bot 每轮读取最新的派活清单。
8. 远端 T3 Code、可移除的自定义 ACP 和普通 MCP 的卡片底部有「删除」（`id:connection-delete-<连接 ID>`）。系统确认框显示目标名称和影响，点「取消」回到原列表，点「删除」后移除该卡片。
9. 在当前 Bot 对话明确要求清理已完成的 Herdr 终端。Bot 调用 `herdr_overview({includeFinished: true})`，按地址逐个尝试关闭指定范围里已正常退出的终端，直接回复关闭和跳过数量，以及无法确认的结果。

## 3. 前后端对应

- **覆盖** 界面 `settings:connections`；接口 `connector.t3.configure`、`connector.t3.save`、`connector.t3.connect`、`connector.t3.projects`、`connector.mcp.save`、`connector.mcp.connect`、`connector.delete`

| 层 | 位置 |
| --- | --- |
| 界面 | [ConnectorSettings.tsx](../../apps/desktop/ui/features/settings/sections/ConnectorSettings.tsx) 的执行器及连接器卡片网格，[McpEditor.tsx](../../apps/desktop/ui/features/settings/sections/McpEditor.tsx) 的 MCP 草稿表单 |
| 协议 | `connector.mcp.save` 提交 `name`、`access: {botIds, allowNewBots}`，可带 `connectorId`（编辑）、`url`、`token`。添加必须带 URL。编辑时 URL 和令牌省略则沿用同一地址的凭据，空令牌移除 Authorization。 `connector.mcp.connect` 按 `connectorId`、`enabled` 断开或重连 |
| 远端执行器 | [RemoteT3Editor.tsx](../../apps/desktop/ui/features/settings/sections/RemoteT3Editor.tsx) 提交 `connector.t3.save`，`connector.t3.connect` 按实例 ID 开关。 [t3-remote.ts](../../packages/agent/src/connectors/t3-remote.ts) 验证同一 T3 环境并在私有配置持久化。 |
| 删除 | `connector.delete` 按 `connectorId` 和 `kind`（`executor` 或 `mcp`）处理。支持远端 T3 Code、随 DeepBot 配置保存的自定义 ACP、HTTP 和 stdio MCP。启动环境变量管理的 ACP 在启动配置中维护。 |
| 数据 | [config.ts](../../packages/agent/src/connectors/config.ts) 在私有 `connectors.json` 保留旧 MCP、T3、ACP 配置，写入 MCP 候选配置。 [managed-mcp.ts](../../packages/agent/src/connectors/managed-mcp.ts) 在 `deepbot.ledger` 原子提交生效版本、授权与连接开关。快照 `connectors[].mcp` 只投影授权、传输方式、开关和凭据有无 |
| Herdr | [herdr-agents.ts](../../packages/agent/src/connectors/herdr-agents.ts) 读取 Herdr 公布的本机清单和私有配置。[herdr.ts](../../packages/agent/src/connectors/herdr.ts) 提供 `herdr_*` 工具。[herdr-dispatch.ts](../../packages/agent/src/connectors/herdr-dispatch.ts) 调用 `herdr-app do` 或 `hc` 启动并跟踪事项，记录保存在数据目录 `connectors/herdr/`。快照 `connectors[].herdr` 投影智能体、安装状态和 `controlExisting` |
| 运行时 | [runtime/app.ts](../../packages/agent/src/runtime/app.ts) 在前台与后台 code mode 生成工具目录前按 Bot 筛选；[mcp-tools.ts](../../packages/agent/src/connectors/mcp-tools.ts) 在每次实际发送及重试前查当前会话、授权及连接版本 |

## 4. 用 verify CLI 怎么驱动

```bash
pnpm --silent verify ui run connectors --target native --run "$R"
pnpm --silent verify ui run local-t3 --target native --run "$R"
pnpm --silent verify api snapshot --run "$R"
pnpm --silent verify ui run mcp-management --target native --run "$R"
pnpm --silent verify ui run remote-t3 --target native --run "$R"
pnpm --silent verify ui run remote-t3-lan --target native --run "$R"
```

`connectors` 检查 T3 Code 与 Herdr 同行及 Codex ACP 入口消失。沙箱里没有 `hc`，Herdr 显示「未连接」。工具和派活的启动、投递、进度、提问、验收、追加、停止、退出和重启后接回，由 [Herdr 测试](../../packages/agent/test/herdr.test.ts) 和 [runtime 测试](../../packages/agent/tests/runtime.test.ts) 里的 Herdr 用例，用 [herdr-core 替身](../../packages/agent/test/fixtures/herdr-core.ts) 覆盖。

Herdr 清理回归会发出一条对话消息，检查逐地址关闭、同一对话里的实际数量和事项数。还覆盖查询后状态变化、权限、重复调用和回执不匹配。

```bash
node --test --test-name-pattern='Herdr cleanup' packages/agent/test/herdr.test.ts packages/agent/tests/runtime.test.ts
```

`local-t3` 在隔离回环的 3773 运行 T3 MCP 替身，检查端口冲突、保存、重开与取消编辑。

`connectors` 覆盖统一入口、T3 档位、Bot 自己的执行偏好及 MCP 授权表单。`mcp-management` 需要在本轮 verify 的独立网络命名空间启动 [本地 MCP 测试服务](../../packages/agent/test/fixtures/managed-mcp.ts) 的 23115 端口。MCP 管理写入由原生场景驱动，verify 的 `api call` 策略仅允许 T3 档位的写入。全量 `verify check` 内的 Agent 测试覆盖前台、后台、升级、调用撤权和重启。

`remote-t3` 需要在同一隔离网络启动 [T3 MCP 测试服务](../../packages/agent/test/fixtures/t3-mcp.mjs)，分别监听 23116 和 23117，第二台使用项目目录 `/isolated/office`。

`remote-t3-lan` 需要在隔离私网的非回环地址 `10.77.0.2:23118` 启动同一测试服务，项目目录为 `/isolated/lan-project`。场景检查明文提示、审批凭据的传输限制、留空审批后的保存、项目发现和改派。

## 5. 注意事项

- `connector.t3.configure.localPort` 接受 1–65535 的十进制端口。新连接用 `127.0.0.1` 和 `/mcp`，已有显式回环 URL 保留主机、协议和路径。地址优先级为桌面保存的 `t3.savedUrl`、`DEEPBOT_T3_ENDPOINT`、`t3.url`。只有历史凭据时，填写端口前暂停连接；手动确认后验证和复用原凭据。更换已配对地址的端口时，需提供新地址对应的凭据。配对链接的端口必须匹配，失败继续使用上次成功的配置。只读凭据仅开放查询。
- 远端 T3 派活连接支持 HTTPS、本机回环 HTTP，以及直接输入 RFC 1918 IPv4 或 IPv6 ULA 地址的私网 HTTP。HTTP 会明文传输派活配对数据和 MCP 凭据，请只在可信私网使用。所有 HTTP 请求拒绝重定向，连接前核对环境 ID。改地址需要新地址的凭据，且环境 ID 必须一致。切换电脑时添加独立执行器。新事项使用目标 T3 项目或环境配置的默认模型。
- **T3 派活模型选择优先级**：`t3_thread_launch` 按 `work_start` 显式传入的 `t3ModelSelection` > 连接器显式配置的 `DEEPBOT_T3_PROVIDER` + `DEEPBOT_T3_MODEL`（或 `connectors.json` 的 `t3.provider` + `t3.model`）> 目标 T3 项目保存的完整 `defaultModelSelection`（含 `instanceId`、`model` 与 `options`）> 省略 `modelSelection` 由目标 T3 按服务端/环境默认处理。DeepBot 自身的 `models.json` / Bot 模型（包括 `openai-codex`）不会再作为默认覆盖传给 T3；已存在线程的 `work_send` / `reattach` 保持原模型。排查模型选错时依次核对 [main.ts](../../packages/agent/src/main.ts) 的 `resolveExplicitT3ConnectorModel`、[t3code.ts](../../packages/agent/src/connectors/t3code.ts) 的 `resolveT3LaunchModelSelection`、`T3Record.modelSelection`，以及目标 T3 的 `resolveNewThreadModelSelection`（是否因默认提供方额度耗尽回退 `fallbackModelSelection`）。
- 审批连接使用单独的设备凭据，只支持 HTTPS 和本机回环。留空即可仅连接派活。在原地址编辑时留空会保留已保存的审批凭据。需要设备审批的操作仍由用户决定。
- 断开保留配置和事项绑定。随后重连原实例可继续读取进度和处理请求。配置快照只显示地址、档位、连接状态和审批凭据有无。
- 删除清除连接在 DeepBot 中的配置和凭据。对于 MCP，清除全部保存版本、已有 Bot 授权和新建默认授权。对于执行器，清除派工规矩、项目和模型绑定、已排队的操作及审批，停止追踪未结束的事项并保留派工历史。相关 Bot、事项、聊天、已有产物和远端 T3 线程保留。若文件写入后侧车退出，下次启动会先完成账本清理，再加载连接。

- Herdr 桌面端的新建菜单调用 `knownAgents()`，把本机结果写入应用目录的 `shared.json`。Herdr 0.1.18 在打开「+」菜单时发布或刷新清单。DeepBot 在派活和 `herdr_overview` 时读取其中的标识、名称、`run` 和安装状态。空间、标签页和运行中的终端各有自己的状态。
- 私有 `connectors.json` 的 `herdr.agents` 可补充智能体或按 ID 覆盖启动配置，字段是 `{id, name?, command, args?, modelFlag?, models?, defaultModel?}`。Herdr 尚未发布菜单结果时，沿用这份配置或旧版兼容默认项。后台启动会先从 DeepBot 和交互式 shell 的 PATH 查找程序，能找到时将绝对路径交给 `hc`。新发现的智能体显式传模型时使用 `--model`。自定义项可以配置自己的 `modelFlag`。
- Herdr 新开的标签页默认不抢焦点，终端会打上 `deepbot.started=1` 标签。发消息和中断默认只对带这个标签的终端生效，`herdr.controlExisting: true` 才放开到所有终端。关闭空间不带 `confirmed`，由 Herdr 窗口请用户确认。
- `herdr_overview` 默认列出在线终端。清理模式附带 `closeStatus`，`eligible` 表示 Herdr 已记录正常退出且退出码为 0，授权以关闭时的终端标签为准。
- `herdr_agent_close` 接收一个确切地址，重查状态及 `deepbot.started` 标签。默认只操作有该标签的终端，`herdr.controlExisting: true` 可操作其它已正常退出的终端。Herdr Core 的 `hc rm` 在移除记录及终端历史时重查终端已结束。只有地址匹配的移除回执计为 `closed`。状态受保护、未授权、目标已不存在等情况返回 `skipped`。移除回执缺失或命令结果不明确时返回 `unconfirmed`。
- Herdr Core 0.1.22 的 `done` 可以是仍在线的智能体结束了一轮。清理会保留这些终端（`live_done`），以及正在运行、等待用户处理、仅空闲、报错或状态不明的终端。在线的已完成终端需要 Core 提供带状态条件的单终端关闭接口。
- **不往 shell 里发任务**：Herdr 新标签页先开 shell 再键入智能体命令，智能体退出（例如 Codex 启动时自更新后退出）后标签页仍活着、前台回到 shell，hc 仍报 `live`。`HerdrDispatch` 用 `hc get` 的 `status.app` 和 `foreground.name` 判断（`shellInForeground()`）：首次投递前最多等 60 秒让智能体出现，仍是 shell 就报错、不发任务；每次投递前再查一次；跟踪中发现回到 shell 就把这一轮记为失败（「终端回到了 bash…需要重新派工」）。`herdr_agent_send` 同样拒绝发到 shell。2026-12-01 曾把派单正文逐行当命令在 bash 里执行。默认的 codex 带 `-c check_for_update_on_startup=false`，避免启动更新提示吞掉回车。回归见 [Herdr 测试](../../packages/agent/test/herdr.test.ts)「never types the brief into a shell」。
- Herdr 派活用 `hc send` 投递任务，并记下投递时 hc 的 `turn`。终端轮次越过投递点，且状态变为 `done` 或 `idle`，才汇报 `ready`，每次投递最多一次。`working` 记为进度，工作中每 90 秒附一次屏幕末尾。`blocked` 汇报「请到 Herdr 某标签页处理」，`hc send` 在 blocked 时拒绝补充。终端退出或被关闭记为失败，不会自动重开智能体。停止事项会先中断再结束终端，标签页保留。
- Herdr 智能体由 herdr-core 直接拉起，环境变量来自 core 启动时的登录环境，不来自 DeepBot 或用户的交互 shell。智能体报网络错误（例如 claude 的 HTTP 403 地区/网络拦截）时，先对比 `hc server status` 给出的 core 进程环境里的代理变量，再用 `hc server restart --fresh` 让新终端取当前环境。2026-11-30 真机试跑：pi 完成两轮并停止；claude 因本机直连 Anthropic 被 403 拦截，由 `error` 状态汇报为受阻。
- Herdr 派活的 `herdrAgent` 和 `herdrModel` 在建事项时校验参数并存进 `herdrLaunch`。启动结果由 Herdr 返回。用户点名的有效 ID 即使尚未出现在清单里，也会交给 `hc run` 尝试。失败时事项记录 Herdr 的实际错误。清单外的 ID 由用户原话或已确认的派活规矩提供，Herdr 识别到智能体后才会发送事项正文。
- Bot 明确传的智能体和模型优先。省略智能体时，从用户原话匹配 Herdr 公布或私有配置中的 ID 和名称，再取派活规矩或连接器默认值。规矩的模型随它配置的智能体使用。只传 `herdrAgent` 或 `herdrModel` 时按 Herdr 派。聊天里说「用 Herdr」或「在 Herdr 里」会点名 Herdr，含语音转写的 herder。
- **名字撞车**：「使用codex」同时能匹配名为 codex 的 ACP 和 Herdr 的 codex 智能体。Bot 已选 `assignee: herdr` 且 `herdrAgent` 就是原话点到的智能体时，保持 Herdr；只有原话写出「ACP」才算点名 ACP。派活对象被点名或规矩改成别的执行器而又带了 Herdr 参数时，报错会写明实际派给谁和原因（「用户原话点名了它」或规矩名）。2026-12-01 的事故就是这里：旧逻辑把事项改派到隐藏的 Codex ACP，报「只有 Herdr 执行器支持指定 herdrAgent 和 herdrModel」，Bot 随后用 `herdr_agent_start` 绕过事项、又开跟进事项盯终端。回归见 runtime 测试「Herdr dispatch keeps the Bot's chosen agent and model…」。
- **不要绕过事项**：`herdr_agent_start` 只用于临时操作，起的终端没有事项、没有后台跟踪，也不会出现在动态里；工具说明要求 `work_start` 失败时如实告诉用户。派给 Herdr 的事项由 `HerdrDispatch` 后台轮询，完成时把终端末尾作为 ready 汇报，Bot 不必前台 `herdr_agent_wait`。
- **Codex ACP 已退役**：数据目录里残留的 `tools/codex-acp` 不再自动注册为 `acp:codex`。重启后，仍派给 `acp:codex` 的未结束事项按「派活对象已不再提供」停止；指向它的规矩不再参与路由。显式写在 `connectors.json` 的 `acp` 项照旧可用。
- Herdr 连接器状态在侧车启动时投影到设置卡片。派活提示、选名、启动和 `herdr_overview` 会重新读清单。core 或窗口是否在线以实际调用的结果为准。Herdr 窗口关闭时可后台派活，已启动的终端由 core 保持。
- 存量 MCP 首次迁移时保留全部已有 Bot（包括隐藏 Bot）的访问权，后续新建默认关闭。创建 Bot 与其默认授权在同一事务中写入。
- HTTP MCP 接受 HTTPS 和本机 HTTP。添加或替换已启用服务的连接参数时，候选配置握手并读取工具目录成功后才生效。只修改授权可在服务离线时保存。
- 断开和撤权阻止再次调用。已经送达服务的请求等待真实结果。运行中的脚本可能持有启动时的目录，实际发送仍查当前授权和生效版本。
- 已获授权的 Bot 使用连接器凭据调用远端工具。具体操作权限由服务决定。
- 配置中的执行器独占一行，卡片会重新分组。T3 草稿和请求状态由网格外的组件持有，确保卡片换行时仍能继续编辑。
- 标准隔离窗口使用本地测试数据验证 T3 档位保存和执行器卡片；握手、派活和审批回归见 [连接器测试](../../packages/agent/test/connectors.test.ts) 和 [事项](work.md)。
