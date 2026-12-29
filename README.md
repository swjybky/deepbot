# deepbot
一款简洁的个人 bot 应用

## 架构

```
apps/desktop      NSH (Native Shell) 桌面端：App.tsx + ui/（界面，QuickJS）+ src/（Rust 原生模块）
packages/agent    Agent sidecar：Pi Durable（@earendil-works/pi-durable）运行在 Node 上，SQLite 持久化
apps/mobile       Android 原生客户端，与桌面共用账号和加密中继
```

NSH 的 TSX 运行在 QuickJS 上，而 Pi Durable 需要 Node，所以 agent 作为 sidecar 进程运行：
桌面端的 Rust 模块 `Agent`（`apps/desktop/src/sidecar.rs`）负责启动它，双方通过 stdin/stdout 上的
JSON-lines 通信，协议定义见 `packages/agent/src/protocol.ts`。会话、事项、派工、审批、规矩、记忆和例行保存在
`~/.deepbot/session.sqlite`；每个 Bot 一条前台线，长工作由独立后台会话执行。
进程中断后恢复持久任务；同一数据目录只允许一个 sidecar 写入。DeepBot 自身产生的数据统一放在 `~/.deepbot/`：会话数据库、`connectors/` 派活记录（旧版本的 `executors/` 启动时自动改名）、`connectors.json` 连接器配置、`bots/<Bot>/workspace/` 每个 Bot 的工作区、`shared/` 所有 Bot 共用的公共文件夹、`models.json` 模型配置、`local-agents.json` 本机智能体上次加载成功的模型列表（重启后先沿用，后台刷新失败也不清空）、`config.json` 初始配置、`tools/` 工具、`cache/` 缓存和 `tmp/` 命令临时目录。命令临时目录执行结束后清理；项目文件夹里的任务产物仍保存在项目文件夹。

会话账本只保留还会用到的执行汇报。普通进度每个派工留最近 20 条。旧的单体账本限制更严：派工结束后普通进度留 3 条，关键汇报在途留 200 条、结束后留 25 条，总量上限 1000 条，待处理、待审批和待验收的汇报不会被裁。派工结束后，账本里随派工保存的 Bot 指令和上下文副本会清掉。旧账本在升级后首次启动时自动瘦身，断线重连仍从上次的汇报游标继续。账本超过约 8 MB 时，sidecar 日志会输出 `deepbot ledger size warning` 和最大的几个字段。

每个 Bot 在账本和默认列表里保留最近 100 件已结束事项。更早的连同派工、产物记录和关键汇报移到各自的归档文档，不再出现在「已结束」和资料库里，磁盘上的产物文件不动。还有例行、待处理卡片或未结束的父子事项引用的不归档。让 Bot 查历史仍能搜到归档事项，重开后它会回到列表。旧账本升级后首次启动时自动归档。迁移 Bot 时归档事项按普通事项随包带走，迁移包格式不变，目标机再按同一规则归档。退回旧版本时看不到已归档的事项。

首次启动会将旧 `~/.local/share/deepbot/` 和 `~/.config/deepbot/` 的内容迁入新目录，保留旧路径为兼容符号链接；迁移要求先退出使用旧目录的进程，同名文件冲突时停止且不覆盖。SQLite 的 WAL/SHM 与数据库一起移动，保留已有会话。显式设置其它 `DEEPBOT_DATA_DIR` 时，配置、执行记录、工具和临时目录也跟随该目录，且不导入用户原有数据。

## 开发

依赖：Node ≥ 24、pnpm、Rust（由 `rust-toolchain.toml` 固定版本）、[nsh](https://nsh.dev) CLI，
Linux 上还需要 GTK 4.14+ 和 WebKitGTK 6.0：

```bash
sudo apt install libgtk-4-dev libwebkitgtk-6.0-dev libasound2-dev clang fonts-noto-cjk
```

一键启动（检查依赖、按需 `pnpm install`、启动桌面端）：

```bash
./start.sh            # 本机运行
```

或者手动：

```bash
pnpm install
export ANTHROPIC_API_KEY=...        # 可选；已登录本机 Codex 时可直接复用其登录态
pnpm dev                            # nsh run apps/desktop
pnpm test                           # 后端集成/权限/连接器测试 + NSH 界面测试
```

## 打包与发布

Apple Silicon 本地打包与拖入安装见 [macOS DMG 指南](docs/local-macos.md)。Linux、Windows 和 macOS 的按需远程打包、验证和发布步骤见[发布指南](docs/release.md)。

## 个人 Bot（架构第一部分 M0–M3）

- 消息先落库再显示；连发合并，忙时插话；允许 `say` 多条回复和 `pass` 静默。多个 Bot 的常驻单聊互相隔离。
- 一个 Bot 由对话层和后台分身 self 组成。对话层负责聊天、判断、派活和验收，保持简短；长工作开成事项，交给 self 或派活连接器（内置的 T3 Code、用户接入的 ACP），并在聊天里用自己的话回执。事项不进聊天，在右侧「动态」里点开查看目标、验收标准、派活对象、目录、进度和产物，可以停止或改派。回复带事项的消息先交给 Bot，由它转达、改派、停止或重新打开已结束的事项。派活对象报告完成后，Bot 核对证据并验收，再用自己的话回答原来的目标。self 的工具调用与实际输出可供验收分页读取。
- self 使用 Pi 的 coding agent 工具（read、write、edit、bash），并配备 `explore` 只读探索子代理与 `handoff` 跨阶段上下文重置工具，直接在本机的事项目录里运行，可以联网、安装依赖、跑测试和 Git；需要你决定或动手的事由 Bot 用提问卡片问你。「设置 → 执行器」配置 self 的思考等级、上下文窗口（按窗口自适应比例自动压缩）、图片输入，以及是否读取全局（`~/.deepbot/AGENTS.md`）与项目目录层级的 AGENTS.md / CLAUDE.md 和 `SKILL.md` 渐进式技能索引（`~/.deepbot/skills/` 与项目 `.deepbot/skills/`、`.claude/skills/`、`.agents/skills/`）；self 没有工具轮数上限。已结束事项追问重开时优先复用原 self 会话保留上下文与缓存，运行中的工具、重试与压缩状态会同步投影到事项进度。
- Bot 不绑定单一目录：每个 Bot 有自己的工作区，所有 Bot 共用一个公共文件夹；你让 Bot 记住工作文件夹，它就把它加入关联文件夹（右侧「配置」里也能添加、移除）。和某个关联文件夹有关的事项在那里做，和项目无关的在 Bot 的工作区里做。
- 连接器所有 Bot 共用。它们的工具通过 Pi 的 code mode 调用：模型只看到一个 `codemode` 工具，写脚本调用 `tools.<名字>()`，接入再多工具，模型的函数列表也不变；对话层的核心工具仍是普通函数调用。查 T3 的项目、读线程这类查询直接调用，不开事项。
- 聊天提出规矩后必须确认才生效；设置中可以编辑/关闭。用户为当前事项点名时优先按点名派活。多条已启用规矩同时匹配时，使用最近确认或保存的一条。essential 记忆保留来源消息。例行触发事项，关掉应用期间不运行，重新启动后补跑到期事件一次。

self 在事项目录里干活；Bot 验收时只读事项目录、Bot 的工作区和关联文件夹、公共文件夹，以及「设置 → 这台电脑」里连接的目录。界面只展示后端状态，没有模拟回复或模拟任务进度。

### 模型配置

在「设置 → 模型」中按提供方展开模型列表，添加、编辑自定义 API 模型配置并设为默认。选择提供方会预填 API 类型和地址，支持拉取模型 ID 或手动填写；测试连接使用未保存草稿且不修改当前配置，点击保存才统一生效，取消丢弃草稿。本机订阅 CLI 智能体独立位于「设置 → 智能体」，会自动识别并驱动反重力 `agy`、Claude Code 和 Codex 的本机 ACP 适配器，复用电脑已有登录，不在 DeepBot 中保存密钥。在「创建新 Bot」或 Bot 右侧「配置」中，可按「模型来源 → 模型 → 思考等级」分层选择本机智能体。选择本机智能体后，前台对话走对应 ACP 会话并挂载本机回环 `deepbot` Bridge MCP，反重力仍额外双向同步 workspace 内的 `AGENTS.md`。自定义模型继续走 Pi 引擎，后台 `self` 继续使用反重力工作流。更改默认模型不改变已有 Bot 的选择，更改一份配置会应用于引用它的 Bot（正在运行时需先结束当前调用或事项）；T3 / ACP 的外部模型仍由对应连接器自己管理。

模型配置与默认选择写在 `~/.deepbot/models.json`，文件权限为 `0600`；API Key 不进入协议快照或会话账本，留空编辑密钥时保留原值。已有 Bot 的提供方与模型会自动迁移为配置引用，保留会话。模型文件跟随统一用户数据目录；通过 `DEEPBOT_DATA_DIR` 隔离启动时，使用该目录下独立的 `models.json`。

首次没有模型文件时，导入显式环境变量、仓库未跟踪的 `.env` / `.env.local` 或 `~/.deepbot/config.json`（从旧配置目录自动迁入），优先级依次递减；创建模型文件后，以设置页写入的配置为准，启动变量不会覆盖已保存的模型选择。初始导入支持：

```bash
DEEPBOT_PROVIDER=openai-codex             # 或 anthropic / openai / 自定义名称
DEEPBOT_MODEL=模型名称
DEEPBOT_BASE_URL=https://服务地址/v1        # 自定义服务可选
DEEPBOT_API=openai-responses              # 或 openai-completions / anthropic-messages
DEEPBOT_API_KEY=...                       # 只放私有配置，不能提交
# 以下是启动环境变量，通过 shell 导出
export DEEPBOT_DATA_DIR=/绝对路径/隔离数据目录
```

未显式配置时，优先使用已有 Anthropic/OpenAI API 环境变量；否则只读复用 `~/.codex/auth.json` 的本机登录，默认 `openai-codex / gpt-6.1-terra`。不复制、刷新或写回登录凭据；登录过期时在 Codex 中重新登录。模型凭据不会进入协议快照和账本。

### 执行器与工具

「我的设置 → 执行器」管理 T3 Code、OpenCode Dev、Herdr 和已有的自定义 ACP。「Bot 自己执行时」配置 Bot 自己的后台事项。「我的设置 → 工具」管理 MCP 服务和 Bot 授权。

「一键接入」会找到这台电脑上正在运行的 T3 Code、OpenCode Dev 和 Herdr，地址和授权都不用填。T3 Code 的端口从它的数据目录（`~/.t3`，或 `T3CODE_HOME`）读取，授权由它自带的 `t3` 命令签发。

其他电脑上的 T3 Code，或者本机没有 `t3` 命令时，用一条配对链接接入。在 T3 Code 打开 Settings → Sharing & access，点 Create pairing link，把整条链接粘贴到「用链接接入 T3 Code」。链接只能用一次，约 5 分钟后过期。DeepBot 用它同时换取派活和审批两份授权，不用再单独配置审批。

- 本机 T3 Code 的新派工默认「完全访问」，其他电脑默认「逐次审批」。两者都可以在「管理」里改。
- 授权有效期是 30 天。过期后再接入一次即可，名称、权限和派工记录都会保留。
- 其他电脑支持 HTTPS 和可信局域网的 HTTP 私有 IP（RFC 1918 IPv4 或 IPv6 ULA），对方需要先在 T3 Code 中开启[网络访问](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md#pair-over-a-lan-or-private-network)。HTTP 会明文传输授权，所以这种连接只用来派活，权限请求要到那台电脑的 T3 Code 里处理。
- DeepBot 只处理自己派出的事项中的活跃审批。

授权保存在当前数据目录的 `connectors.json`（0600），连接即时生效。`DEEPBOT_T3_TOKEN`、`DEEPBOT_T3_ENDPOINT` 和配置文件的 `t3.token` 仍然有效，在界面上接入后以界面的为准。

T3 Code 的查询工具进 code mode。开线程、补充、停止和回传请求只走派活，DeepBot 开出的每个 T3 线程都登记为事项。T3 的结构化问题在原聊天中答复，权限请求可以直接批准或拒绝。Bot 对能核实的工作区内常规操作单次代批，记录在事项详情。用户明确要求本人审批的事项使用「逐次审批」，收到的权限请求由用户决定。T3 和所选提供方决定实际可用的运行模式和发出的请求。

派给 T3 无需点名。你说了「不要用 T3」的那批消息不会派给它。事项目录要先登记为 T3 项目，Bot 可以用 T3 的 `t3_project_create` 登记。可显式配置 `DEEPBOT_T3_PROVIDER` 和 `DEEPBOT_T3_MODEL` 覆盖连接器默认模型；未显式覆盖时沿用目标 T3 项目保存的完整默认模型与选项，DeepBot 自身使用的模型（含本机 Codex）不会覆盖 T3。

用「工具 → 添加工具」添加 Streamable HTTP MCP，并选择可使用工具的已有 Bot。新建 Bot 的默认授权可独立设置。连接日志与界面快照只展示状态和授权。已有 HTTP、stdio 和 ACP 配置仍可从私有 `connectors.json` 读取：

```json
{
  "t3": { "url": "http://127.0.0.1:3773/mcp", "token": "..." },
  "mcp": [
    { "id": "github", "name": "GitHub", "url": "https://example.com/mcp", "headers": { "authorization": "Bearer ..." } },
    { "id": "files", "name": "本地文件", "command": "npx", "args": ["some-mcp-server"] }
  ],
  "acp": [{ "id": "hermes", "name": "Hermes", "command": "hermes", "args": ["acp"] }]
}
```

环境变量优先于文件里的 `t3`。原来的单个 ACP 变量 `DEEPBOT_ACP_COMMAND`、`DEEPBOT_ACP_ARGS`（JSON 字符串数组）、`DEEPBOT_ACP_ID`、`DEEPBOT_ACP_MODE` 仍然可用。普通 MCP 启动时探测工具，也可以在「管理」里断开和重连。存量 MCP 升级时保留已有 Bot 的访问，新建默认关闭。本机前台集成需要对应的 ACP 适配器。Codex 和 Claude Code 可分别用下面脚本安装到个人数据目录：

```bash
./scripts/install-codex-acp.sh
./scripts/install-claude-code-acp.sh
```

安装在个人数据目录，重启 DeepBot 后在「设置 → 智能体」自动发现，不需要手工写 `connectors.json`。适配器只读取各自 CLI 的已有登录状态。ACP 会话使用 DeepBot 自己的权限门与 Bridge MCP，不启用绕过审批的模式。
Claude 适配器由官方 Claude Agent SDK 驱动，并显式调用本机已有的 `claude` 可执行文件。DeepBot 只传递 `HOME`、`CLAUDE_CONFIG_DIR` 和 `CLAUDE_CODE_EXECUTABLE` 这类路径或环境选择，不复制登录令牌。

### 权限与恢复边界

self 的 `write` / `edit` 工具受 `beforeTool` 钩子校验：当本地文件权限关闭或目标路径不在允许目录（事项目录、Bot 工作区/关联文件夹、公共文件夹、已连接文件夹、命令临时目录）内时直接拦截；`bash` 仍以当前用户身份在本机自由运行以支持装包、构建和 Git，其余权限开关写入派工要求，由它自觉遵守。Bot 前台的验收读取工具在调用时读取实际设置，文件路径按真实路径校验，只能读上面列出的目录。

T3 自己执行运行模式控制，DeepBot 在代批前校验当前事项、实际动作和目录。ACP 对权限请求逐次校验，不能判定动作范围的通用命令拒绝放行，应使用专用文件工具或交给 self。

中断的读操作可恢复，写入/命令等未知副作用不会盲目重放；模型收到中断结果后先检查现场。关闭桌面会关闭 sidecar，本部分不提供后台常在线、群聊、外部 IM 或多台电脑。

### 真实运行测试

自动测试不需要联网；以下命令使用实际已配置模型和连接器，会生成隔离临时工作目录和验收记录：

```bash
pnpm --filter @deepbot/agent test:live       # 真对话、后台 Python、文件校验、负责人交付
pnpm --filter @deepbot/agent test:restart    # 模型/命令运行中 SIGKILL，重启恢复与幂等
pnpm --filter @deepbot/agent test:workflows  # T3、规矩、例行、发布审批与 ACP
```

## 开源协议

本项目采用 [Apache License 2.0](LICENSE) 开源协议。

Copyright 2026 swjybky
