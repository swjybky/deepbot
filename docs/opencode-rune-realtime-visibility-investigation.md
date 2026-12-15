# OpenCode Rune 派工会话未实时显示排查报告与修复方案

## 概览

**现象**：DeepBot 通过 `OpenCode Rune` 执行器向 `/home/swj/project/deepbot` 派工后，用户在 OpenCode Rune 桌面端的 DeepBot 项目下看不到新会话或消息实时出现，需要手动切换刷新或稍后自行找到。

**根因结论**：属于 **OpenCode Rune 桌面端 UI 交互模型为主、DeepBot 对接缺少桌面端打开通道为辅** 的共同问题。不是连错服务端实例，也不是服务端 SSE 推送失效（均已实测排除）。

1. **主因（OpenCode Rune 桌面端，实测）**：用户当前桌面端启用了「垂直标签页 + 按项目分组」模式（`tabLayout: "vertical"`、`navigation.mode: "tabs"`、`tabs.groups.mode: "project"`）。该模式下左侧项目分组列表展示的是**当前窗口本地已打开的标签页**，不是服务端实时会话列表。OpenCode Rune 桌面端确实通过 SSE 实时收到了 `session.created` 并重拉了 `/api/session`，但不会自动把外部 API 创建的会话打开为新标签页。
2. **次因一（首次接入项目可见性，实测）**：若项目此前未在 OpenCode Rune 主页打开或登记进本地状态（`usedProjectIDs`），仅通过 `POST /api/session` 创建会话不会把主页当前选中项目切过去。本次两次连通测试前 2ms 该项目才首次写入 `opencode.db`。
3. **次因二（DeepBot 对接缺口，实测）**：DeepBot 目前只调了服务端 HTTP API（`POST /api/session` 与 `POST /api/session/:id/prompt`），未调用桌面端深链打开会话标签页，也没有像 T3 Code / Herdr 那样在事项详情提供「一键在桌面端打开」入口。

**已落地修复**：按用户确认范围，已在 [opencode-client.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/opencode-client.ts) 与 [opencode.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/opencode.ts) 实现派工自动打开本机 OpenCode Rune 会话标签页（`start()` 创建会话并发送首条 prompt 后，对匹配本机存活 `service.json` 的端点仅触发一次 `opencode-rune opencode-rune://session?id=<sessionID>`，不阻断派工且支持 `DEEPBOT_OPENCODE_AUTO_OPEN=0` 关闭）。

---

## 关键概念

- **opencode-cli 服务进程**：OpenCode Rune 桌面端拉起的本地后端服务，提供 `/api/session`、`/api/event` 等 HTTP 与 SSE 接口，监听信息写入 `service.json`。
- **OpenCode Rune 桌面壳（`opencode-rune`）**：Rust/Rune 原生界面进程，一方面订阅后端 `GET /api/event` 更新内部会话目录，另一方面在本地 `opencode.sqlite` 维护每个窗口已打开的 `tabs` 与 `tabs.groups`。
- **垂直标签页项目分组（`tab_groups`）**：左侧栏按项目折叠展示**已打开的标签页**（节点 ID 形如 `tg-tab-<sessionId>`），与主页（`Home`）里的服务端项目会话列表是两套视图。
- **单实例深链（`opencode-rune://session?id=<sessionID>`）**：桌面端通过本地单实例 socket 接收 URL 参数，直接将指定会话在对应项目分组下打开为标签页。

---

## 工作原理与实测验证

### 1. 已排除的假设（实测均正常）

| 检查项 | 验证方式 | 结论 |
| --- | --- | --- |
| 是否连到同一个后端服务 | `ps -ef`、`ss -tnpi` 对比连接端口，核对 `service.json` 路径 | **同一个实例（实测）**。桌面端与 DeepBot sidecar 均连接本地 `127.0.0.1:49374` 的 `opencode-cli serve --service`，测试产生的 2 条会话写入同一份 `opencode.db`（`session_v2` 表，`parent_id = NULL`，`time_archived = NULL`）。 |
| 服务端是否推送 SSE 事件 | 检查 `opencode-cli` 路由与处理器，并在隔离实例加透明 HTTP/SSE 代理抓包 | **正常推送（实测）**。`POST /api/session` 立即在 `GET /api/event` 发出 `session.created`；`POST /api/session/:id/prompt` 立即发出 `session.inbox.enqueued`。 |
| 桌面端是否订阅 SSE 并刷新 | 反汇编 `opencode-rune` 事件处理逻辑，并用无头 Wayland 隔离实例代理复现 | **正常订阅并拉取（实测）**。桌面端启动即连 `GET /api/event`；收到 `session.created` 后 250ms 防抖触发 `GET /api/session?parentID=null&archived=false&order=desc&limit=500`。 |
| 已打开会话的消息是否实时 | 在隔离桌面端打开某会话标签页后，通过外部 API 调用 `/prompt` | **实时渲染（实测）**。新消息立刻出现在已打开会话的 timeline 中。 |
| 主页视图是否实时 | 在隔离桌面端停留于「主页」并选中目标项目，外部调 `POST /api/session` | **实时刷新（实测）**。收到 `session.created` 后 0ms 触发 `GET /api/session?directory=<dir>...`，新会话立即出现。 |

### 2. 复现根因：垂直标签页模式不自动打开外部会话（实测）

只读检查本机 `opencode.sqlite` 布局状态，确认桌面端使用以下配置（不含任何凭据字段）：

- `appearance.tabLayout = "vertical"`
- `appearance.navigation = "tabs"`、`navigation.mode = "tabs"`、`navigation.tabPosition = "side"`
- `general.tabGroups = true`、`tabs.groups.mode = "project"`
- `sidebar.inbox.recentExpanded = false`

在完全隔离的沙箱（独立临时 `HOME` / `RUNE_DIRS_ROOT` / 无头 `gnome-shell` / 独立 `opencode-cli` / HTTP+SSE 代理 / `RUNE_INSPECT_SOCKET` UI 树检查）中套用完全一致的配置进行复现：

1. 桌面端已打开一个本地会话标签页（`OPEN_TAB_SES_0`），位于对应项目分组下。
2. 模拟 DeepBot 调用 `POST /api/session` 创建新会话，再调用 `POST /api/session/:id/prompt` 发送首条指令。
3. 代理日志显示桌面端实时收到 `session.created` 与 `session.inbox.enqueued`，并在 250ms 后拉取 `GET /api/session?parentID=null&archived=false&order=desc&limit=500` 拿到了两条会话。
4. 查询桌面端 UI 树发现左侧垂直标签栏**完全无变化**（元素总数不变，仍只有已打开的 `OPEN_TAB_SES_0`，新会话未出现；即使把 `recentExpanded` 改为 `true` 也未出现在标签组中）。

### 3. 实测验证桌面端深链可立即打开标签页

在同一隔离沙箱的垂直标签页窗口运行：

```bash
opencode-rune "opencode-rune://session?id=<sessionID>"
```

- 命令返回码 `0`，通过单实例 socket 转交给已在运行的桌面端窗口。
- UI 树立即出现 `tg-tab-<sessionID>` 标签页，挂在对应项目分组下，会话内容与后续 `/prompt` 消息实时同步显示。

---

## 代码位置与接口证据

### DeepBot 侧

- 本地服务发现：[opencode-client.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/opencode-client.ts#L195-L235) 中的 `defaultOpenCodeServicePaths` / `discoverLocalOpenCodeService`，优先读取 `~/.local/share/opencode-rune/profile/xdg/state/opencode/service.json`。
- 会话创建与首条消息派发：[opencode.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/opencode.ts#L441-L491) 中的 `start()`，依次调用 `client.createSession()` 与 `client.promptSession()`，随后仅订阅 SSE 跟踪进度，未通知桌面壳打开标签页。
- 后续追问发送：[opencode.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/opencode.ts#L512-L527) 中的 `send()`，调用 `POST /api/session/:sessionID/prompt`。
- HTTP 客户端封装：[opencode-client.ts](file:///home/swj/project/deepbot/packages/agent/src/connectors/opencode-client.ts#L389-L444)（`POST /api/session`、`POST /api/session/:id/prompt`）。
- 事项详情打开入口现状：[WorkDetail.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/bot-info/WorkDetail.tsx#L67-L73) 目前仅为 T3 Code（`showOpenT3`）和 Herdr（`showOpenHerdr`）提供打开桌面端按钮，未覆盖 `opencode`。
- 执行器设置页现状：[ExecutorPage.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/settings/sections/ExecutorPage.tsx#L150-L185) 目前只配置连接地址与密码。

### OpenCode Rune 侧（只读检查）

- 启动入口包装脚本：[opencode-rune](file:///home/swj/.local/bin/opencode-rune)，将命令行参数 `"$@"` 转发给 AppImage，桌面端经单实例 socket 交由 `deep_links/parse.rs` 与 `deep_links/session.rs` 处理 `opencode-rune://session?id=<sessionID>`。
- 后端路由检查（`opencode-cli`）：所有 `/api/*` 路由均面向数据与运行态，不存在「命令桌面壳打开标签页」的 HTTP 接口。
- 桌面端事件防抖与视图边界（`opencode-rune`）：`session.created` 触发 250ms 防抖刷新服务端会话目录；垂直标签页侧栏（`tab_groups.rs`）只渲染当前窗口 `tabs` 状态，不自动合并未打开的服务端会话。

---

## 踩坑与注意事项

1. **不要直接依赖 `xdg-open`（实测）**：本机 `xdg-mime query default x-scheme-handler/opencode-rune` 返回空值。尽管存在 `.desktop` 文件，直接调用 `xdg-open opencode-rune://...` 可能找不到默认处理器。实现时应优先调用 `opencode-rune` 可执行文件（或支持配置路径），仅在未找到时回退 `xdg-open`。
2. **自动触发深链会切走当前焦点与活动标签页（实测）**：隔离复现中执行 `opencode-rune opencode-rune://session?id=<id>` 后，桌面端活动会话立即切换到目标会话。如果无条件在每次派工时自动触发，会在用户正看别的会话时打断操作，必须做成可开关选项并慎重选默认值。
3. **远程连接场景没有本地桌面壳**：DeepBot 允许在执行器设置里手动配置远程 OpenCode 地址，此时本机可能未运行或未连接同一个桌面端，唤起本机 `opencode-rune` 深链前需要判断当前端点是否为本机桌面端实例。
4. **不要假设切换 `navigation.mode = "sidebar"` 可绕过（实测未成立）**：在隔离沙箱中仅修改该配置项后，外部新建会话仍未自动出现在左侧树中。因此不能把「建议用户切换导航模式」作为可靠方案。

---

## 修复方案与取舍

| 维度 | 方案 A（推荐）：DeepBot 侧一键打开 + 可选自动唤起标签页 | 方案 B：仅 UI 提示/复制 ID + 推动上游 OpenCode Rune 改造 |
| --- | --- | --- |
| **核心做法** | 1. 在 [WorkDetail.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/bot-info/WorkDetail.tsx) 补齐「在 OpenCode Rune 打开」按钮，调用 `opencode-rune opencode-rune://session?id=<sessionId>`（对齐 T3 Code / Herdr 体验）。<br>2. 在 [ExecutorPage.tsx](file:///home/swj/project/deepbot/apps/desktop/ui/features/settings/sections/ExecutorPage.tsx) 增加开关「派工时自动在 OpenCode Rune 打开标签页」（默认关闭，仅对本机桌面端生效）。<br>3. 在执行器说明补充垂直标签页模式的行为提示。 | 1. DeepBot 不拉起任何进程或深链，仅在事项详情展示 `sessionId`、一键复制与指引（提示切到 OpenCode Rune「主页 -> 对应项目」查看实时列表）。<br>2. 向上游 OpenCode Rune 提需求，支持在项目分组下实时展示「未打开的活跃会话」，或提供不抢焦点的后台打开标签页接口。 |
| **解决实时可见性** | **立即可解**。开启自动打开后，派工即在对应项目分组出现标签页并实时刷流；不开时点一次按钮直达并开始实时同步。 | **短期无解**。停留在垂直标签页工作区时仍看不到新派工会话，必须手动切去主页找。 |
| **焦点打扰风险** | 低且可控。默认不抢焦点（按需点按钮），用户主动开启自动打开才切标签页。 | 零打扰。 |
| **跨平台与外部耦合** | 需兼容 Linux/macOS 的 `opencode-rune` 可执行路径发现，耦合 `opencode-rune://session?id=...` 深链格式（若上游改动需适配）。 | 几乎零耦合，实现成本最低。 |
| **落地周期** | 短，全部在 DeepBot 仓库内可控完成，不等待上游发版。 | 上游改动排期不可控。 |

### 推荐项

**推荐采用方案 A**，并顺手向 OpenCode Rune 上游反馈方案 B 中的「后台静默打开标签页 / 项目分组下展示未打开活跃会话」需求。

- **为什么选方案 A**：它直接打通了本次排查定位的唯一缺口（服务端已有会话与 SSE，只差把会话放进桌面端标签栏），且深链路径已在隔离环境实测通过。默认按需按钮 + 可选自动打开开关的设计，既对齐 DeepBot 对 T3 Code / Herdr 的既有交互，又避免强制抢占用户桌面焦点。
