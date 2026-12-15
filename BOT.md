# DeepBot 项目简介

本文件面向负责本项目的 Bot 前台，用于快速建立整体认知，辅助梳理需求、撰写任务单与验收交付。开发规范、命令细节与测试细则见 [AGENTS.md](AGENTS.md)，完整功能说明见 [README.md](README.md)。

## 项目定位与核心能力

DeepBot 是一款面向个人开发者的多端个人 Bot 应用，目标是让用户在电脑和手机上随时与多个专职 Bot 协作，把沟通和长任务拆开处理。

每个 Bot 由「前台对话层」与「后台执行能力」组成。前台负责简短对话、拆解需求、派发事项、管理记忆/规矩/例行以及验收结果；长耗时或需要读写本地代码的任务会拆成独立「事项」，交给内置后台分身 `self` 或外部执行器（T3 Code、Herdr、ACP）在目标项目目录里执行，完成后由前台核验再回复用户。此外，应用支持 Bot 团队协作、共享技能、MCP 工具接入，以及通过自部署协调服务实现多台电脑、Android 手机之间的加密同步和 Bot 分享。

## 整体结构与通信方式

仓库采用 pnpm workspace 单仓管理，包含四个核心部分与一套验收工具。

| 部分 | 目录 | 职责 |
| --- | --- | --- |
| 桌面端 | `apps/desktop/` | 主客户端，使用 NSH 原生界面（Linux GTK / macOS / Windows），内嵌 Rust 原生模块负责拉起后端进程、系统通知、文件/目录选择器等系统能力 |
| Agent 后端（sidecar） | `packages/agent/` | 跑在 Node.js 上的核心业务引擎，负责 Bot 对话、事项调度、外部执行器与 MCP 接入、权限校验、多机同步和本地 SQLite 持久化 |
| Android 手机端 | `apps/mobile/` | NSH 原生 Android 客户端，不直接跑模型和工具，而是远程连接用户在线电脑上的 Bot，支持图文聊天、语音输入、文件链接预览下载、事项查看和审批卡片 |
| 协调服务 | `packages/coordinator/` | 独立的自部署多机协调与端到端加密中继服务，负责账号与设备认证、Bot 单主租约、迁移裁决与分享授权，不持久化任何聊天正文或密钥 |
| 自动化验收 | `tools/verify/` | 隔离实例管理、假模型与原生 GTK 界面自动验收工具，用于在不碰用户真实数据的前提下跑测试和截屏取证 |

各部分之间的通信方式如下。

- **桌面端 ↔ Agent 后端**：桌面端启动时由 Rust 模块拉起本地 Node 进程，双方通过标准输入输出（JSON-lines）收发指令与状态快照。桌面关闭时后端随之退出，用户数据默认保存在本机 `~/.deepbot/`。
- **多台电脑 / Android ↔ 协调服务**：所有端通过 HTTPS 登录认证，建立两条加密 WebSocket 通道（控制通道传消息与状态增量，大包通道按需传图片、预览和迁移包）。Bot 始终归属某一台电脑运行，手机或其他电脑发出的指令经中继加密转发给归属电脑执行。
- **Agent 后端 ↔ 外部执行器与工具**：通过各自适配层对接本机/远端 T3 Code（MCP 与审批通道）、本机/远端 Herdr 终端智能体、ACP 进程以及外部 MCP 服务，并通过本机回环桥接支持反重力（`agy`）CLI 订阅模式。

## 主要功能模块与目录

| 模块 | 桌面端 / 移动端界面 | 后端实现 |
| --- | --- | --- |
| 聊天、图片、文件链接与提问/审批卡片 | `apps/desktop/ui/features/chat/`、`apps/mobile/ui/` | `packages/agent/src/runtime/`（聊天文件、图片、预览、历史与消息命令） |
| 侧栏、Bot 创建/导入、置顶静音与团队协作 | `apps/desktop/ui/features/sidebar/`、`apps/desktop/ui/features/create-bot/` | `packages/agent/src/bot/`（对话层、`self`、团队协作） |
| 事项看板、进度回执、验收与例行/规矩 | `apps/desktop/ui/features/bot-info/`、`apps/desktop/ui/features/sidebar/WorkOverview.tsx` | `packages/agent/src/work/`、`packages/agent/src/runtime/app-work.ts` |
| 资料库与记忆 | `apps/desktop/ui/features/bot-info/` | `packages/agent/src/work/ledger.ts`、`packages/agent/src/runtime/app-commands.ts` |
| 模型、本机 CLI 智能体与技能管理 | `apps/desktop/ui/features/settings/`（models、Agent/Skill 分区） | `packages/agent/src/runtime/`（模型配置、本机智能体、技能加载） |
| 执行器与工具（T3 Code / Herdr / ACP / MCP） | `apps/desktop/ui/features/settings/sections/`（Executor / Tool 分区） | `packages/agent/src/connectors/` |
| 权限策略与分级代批 | `apps/desktop/ui/features/settings/sections/PermissionSettings.tsx` | `packages/agent/src/policy/`、`packages/agent/src/runtime/app-attentions.ts` |
| 多机协同、Bot 迁移与分享协作 | `apps/desktop/ui/features/bot-sharing/`、`apps/desktop/ui/features/settings/sections/ComputerSettings.tsx` | `packages/agent/src/multihost/`、`packages/coordinator/src/` |
| 桌面原生系统集成（通知、选文件、Linux 渲染补丁） | `apps/desktop/src/`、`vendor/nsh-platform-linux/` | 无（端侧原生能力） |
| 移动端语音识别与离线草稿缓存 | `apps/mobile/ui/`（voice、drafts、thread-cache） | 无（端侧能力） |

双端少量复用逻辑放在 `apps/shared/`；打包、安装与协调服务部署脚本位于 `scripts/`。

## 当前状态与方向

- **版本与发布**：桌面端当前版本为 `1.3.19`，Android 端为 `1.3.18`（Android `versionCode` 22），协调服务为 `0.1.0`。项目直接在 `main` 分支推进，日常以本地多平台打包和覆盖安装为主，GitHub Actions 仅按需手动触发构建或正式 Release（公开 tag 目前停留在 `v1.0.0`）。多端打包指南见 [docs/release.md](docs/release.md) 与 [docs/local-macos.md](docs/local-macos.md)，手机端与协调服务部署见 [apps/mobile/README.md](apps/mobile/README.md) 和 [packages/coordinator/README.md](packages/coordinator/README.md)。
- **近期迭代主线**：
  - 执行器体验拉齐：补齐 T3 Code 的派活选项、进度查询、双模式补充、模型思考等级识别与权限代审；落地远端 Herdr 机器执行器（Phase 1）与本机/远端路由对齐。
  - 交互与多端体验：新增跨平台系统原生通知与防打扰控制；支持桌面与手机对聊天 `file://` 链接的预览与下载；放开分享 Bot 协作者的业务操作权限；Android 语音识别扩展至 MiMo、阿里云百炼与 DeepSeek。
  - 本机智能体与上下文稳定性：持久化本机智能体模型列表防止重启丢失；完成反重力（`agy`）前台上下文轻量化与生命周期自愈改造。
- **已知边界与未完成方向**：
  - 本机订阅 CLI 智能体目前仅接入反重力（`agy`），Claude Code 与 Codex 仅做自动探测，尚未接入执行。
  - T3 Code 与 Herdr 已具备聊天审批与权限代审基础能力，更细粒度的 Bot 级分级代批与跨执行器对齐仍在持续演进（设计方案见 [docs/executor-permission-approval-design.md](docs/executor-permission-approval-design.md)）。
  - Windows 安装包目前无商业代码签名，macOS 为 ad hoc 签名，面向外部用户常规分发仍需补齐签名与公证流程。
  - 桌面端关闭后 sidecar 即退出，不支持后台常驻离线运行、群聊或外部 IM 接入。

## 派活与验收线索

派单格式、力气档位与给派单 Bot 的通用写法见 [.agents/skills/ccs-mode/README.md](.agents/skills/ccs-mode/README.md)。针对本项目，派活与验收重点记住以下四点。

1. **验证方式与验收标准**
   - 桌面端是原生 GTK 界面，没有网页版，不能用浏览器验收。日常改动统一通过隔离实例的 verify CLI 跑离线测试和原生界面场景（单模块跑增量，跨模块、改协议或发包前跑全量回归）。功能验收地图见 [.agents/skills/verify-deepbot/features/README.md](.agents/skills/verify-deepbot/features/README.md)。
   - 凡是用户看得见的界面改动，验收时必须核对改前与改后两张原生截图。
   - 隔离验证工具只使用假模型，不能证明真实模型、T3 Code、Herdr、ACP、多机协同或 Android 实机链路可用；涉及这些能力时，任务单需写明对应的单测、实跑或实机验证方式。
2. **并行与串行边界**
   - 互不重叠的独立功能模块可以并行派单（例如手机端页面与某个独立桌面设置页），派单时要写清各自改动范围。
   - 涉及**共享核心区域**的任务必须排队串行，避免互相覆盖或协议冲突，主要包括：
     - 通信协议定义（`packages/agent/src/protocol.ts`、`wire.ts`、`wire-values.ts`）
     - 后端核心调度、运行时、Bot 基础层与数据库层（`packages/agent/src/main.ts`、`runtime/`、`bot/`、`storage/`）
     - 桌面端应用壳层、公共状态、公共组件、主题与 Rust 原生层（`apps/desktop/App.tsx`、`ui/AppShell.tsx`、`ui/state/`、`ui/services/`、`ui/components/`、`ui/theme/`、`src/`）
     - 仓库根配置与依赖锁文件（`package.json`、`pnpm-lock.yaml` 等；完整映射见 [tools/verify/plan.mjs](tools/verify/plan.mjs)）
3. **开发与数据安全红线**
   - 所有开发都在主工作树 `main` 分支直接进行，不开分支、不开 worktree、不建 PR。
   - 测试与验收一律走隔离数据目录，绝不读写用户真实的 `~/.deepbot`、`~/.codex/auth.json` 或凭据文件，密钥不进代码、测试、日志和回复。
4. **必须先让用户确认的高风险操作**
   - 推送远端、打 tag、触发发布、删除用户数据、重启正在运行的本机 DeepBot，都必须先向用户复述并获得明确确认后再派单。多端打包若同时涉及更新本机 Linux，需先完成全部平台打包校验，最后再安装重启本机，并清理 `dist/` 中间残留。
