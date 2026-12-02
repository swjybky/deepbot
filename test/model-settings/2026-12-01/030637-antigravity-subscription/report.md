# 反重力（`agy`）本机订阅引擎验证记录

- 时间与时区：2026-12-01 03:06 PST（UTC-08:00）
- 验证人：Antigravity
- 目标/触发条件：第一阶段支持 Bot 复用本机反重力（Antigravity `agy`）订阅驱动前台对话与后台 `self` 事项执行，共用同一份 `ModelConfig`；前台在 `<bot.workspace>` 常驻轻量会话并与 `AGENTS.md` 双向同步，仅挂载本机回环 `deepbot` Bridge MCP；自定义 API 模型继续走 `pi-durable`。
- 代码：Git 基线 `bef792c53bd096b62d49d03062ad3035e3607890`，主工作树未提交改动（含 `packages/agent/src/runtime/{agy-cli,agy-runtime,bridge-mcp,bot-agents-file,models,model-config,app,working-tools}.ts`、`packages/agent/src/bot/{self,tools,turn-receipt}.ts`、`apps/desktop/ui/features/settings/`、`packages/agent/test/antigravity.test.ts`、`tools/control/scenarios/model-antigravity.json`）；隔离实例 `runId: e0b5f03ac74c3cf5`，`sourceVersion: 2424f4521d64ecd8dde81ecb0dfd33fc6f9070dda7f197d0987885e87dbe1488`。
- 环境：Ubuntu 26.04.1 LTS（Linux 7.0.0-44-generic x86_64），NSH `0.4.0 (e626a8d)`，GTK4 / X11 私有 `Xvfb` 显示，窗口截图尺寸 `1270 × 790`，默认缩放与系统字体。
- 数据：Bubblewrap 隔离目录 `/var/tmp/deepbot-control-1000/e0b5f03ac74c3cf5/`（真实 Node sidecar + 本地替身模型 + 专用原生测试库），以及宿主机独立临时目录实测本机真实已登录 `agy` CLI（不读取或修改生产 `~/.deepbot` 与任何密钥）。
- 参照：设计方案与 [model-settings.md](../../../../references/features/model-settings.md)、[bot-configuration.md](../../../../references/features/bot-configuration.md)、[DESIGN.md](../../../../DESIGN.md)。
- 总结论：通过（`evidence report` 状态 `passed`，`fresh: true`，全量门禁 `18/18 passed`）。

## 复现与预期

1. 前置条件：启动隔离实例 `e0b5f03ac74c3cf5`；原生场景通过私有 `Xvfb` 启动正式桌面入口。
2. 从真实入口执行的操作：
   - 打开「我的设置 → 模型 → 添加模型」，提供方选择「反重力 · 本机登录」，输入名称「反重力默认」并保存，展开「反重力 · 本机登录」分组核对卡片。
   - 回归「OpenAI」自定义 API 模型的展开、编辑与改名保存，以及 Bot 右侧「配置」页修改名字、人设与添加规矩。
   - 后端协议调用 `model.upsert`、`bot.upsert`、`env restart --scope all`、`api snapshot` 与 `model.test`，并在宿主机独立临时目录驱动真实 `agy` 完成 `model.list`、`AGENTS.md` 双向同步及前台 → `self` → `work_review` 全链路交付。
3. 可观察的预期结果：
   - 选中「反重力 · 本机登录」预填 `default` 与 `反重力 CLI`，隐藏 API 地址和 API Key，保存后卡片显示「本机反重力登录」，原生 `models.json` 持久化 `api: "antigravity-cli"`。
   - 反重力 Bot 自动创建并双向同步 `<bot.workspace>/AGENTS.md`（及 `@AGENTS.md` 兼容 `CLAUDE.md`）；自定义 API 模型 Bot 不覆写工作区下供 `self` 读取的项目级 `AGENTS.md`。
   - 前台与 `self` 共用同一反重力模型配置，仅挂载 `deepbot` 回环 Bridge MCP，产物经 `work_review` 核验后交付聊天。
4. 其它同类入口与边界：OpenAI 等既有提供方继续显示 API 地址与 API Key；沙箱内无宿主机 `agy` 时 `model.test` 准确返回中文提示「本机未安装反重力 CLI（agy），请先安装并在终端完成登录」。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `pnpm --silent verify check --run e0b5f03ac74c3cf5` | 退出码 `0` · 门禁 `18/18`（Agent `236/236`、Coordinator `17/17`、Desktop `ui-test`、Mobile、Control 全绿） | 通过 | [verify-check.json](artifacts/verify-check.json) · [agent-test.log](logs/agent-test.log) · [ui-test.log](logs/ui-test.log) |
| `pnpm --silent verify check`（归档落盘后最终门禁） | 退出码 `0` · 门禁 `18/18` | 通过 | 主工作树全量门禁 |

unknown class 检查：通过（全部 `native-*.log` 与 `native-display.log` 中 `unknown class` 计数均为 `0`）。

## 原生截图与实际对比

| 检查项与位置 | 参照/修改前图片 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 添加模型选择「反重力 · 本机登录」 | [OpenAI 编辑器对照](screenshots/04-openai-editor.png) | ![反重力编辑器](screenshots/01-antigravity-editor.png) | 双列表单对齐正常；提供方显示「反重力 · 本机登录」，模型 ID 自动预填 `default`，API 类型显示「反重力 CLI」，API 地址与 API Key 已隐藏并显示本机登录说明。 | 通过 |
| 保存后展开「反重力 · 本机登录」分组 | [OpenAI 列表对照](screenshots/03-openai-list.png) | ![反重力已保存卡片](screenshots/02-antigravity-saved.png) | 顶部统计更新为「2 个提供方 · 2 个模型」；分组展开后卡片独占整行，展示 `反重力默认`、`default · 反重力 CLI` 与 `本机反重力登录` 状态。 | 通过 |
| 自定义 API 模型编辑与保存回归 | [编辑前列表](screenshots/03-openai-list.png) | ![OpenAI 改名保存](screenshots/05-openai-saved.png) | OpenAI 编辑器完整保留 API 地址（`http://127.0.0.1:23112/v1`）与 API Key 输入框，保存后名称更新为「验证模型」并显示「已配置密钥」。 | 通过 |
| Bot 配置页人设保存与规矩添加回归 | — | ![Bot 配置页](screenshots/06-bot-configuration.png) · [规矩已添加](screenshots/07-bot-rule-added.png) | 右侧配置栏回车保存名称「验证小菜」与人设「回答尽量简短」，模型配置下拉与规矩弹窗交互及焦点恢复均正常。 | 通过 |

是否实际打开原图：是（7 张 1270 × 790 PNG 原图逐张打开复核，见 [visual-review.json](artifacts/review-payload.json)）。截图尺寸/环境是否一致：是（同一私有 X11 显示、1270 × 790）。
实际入口点击、输入、保存和持久化结果：通过（原生 `models.json` 与 SQLite 账本重启读回均一致）。
Fixture 覆盖范围与真实业务覆盖范围：隔离测试覆盖协议、替身 `agy-cli.mjs` 三套端到端回归（含越界写拦截、重开续做与取消）和原生界面；宿主机独立临时目录额外用真实本机 `agy` 订阅完成联机验证。
动画关键帧/录屏（如适用）：不适用（本次改动为表单分支与后端会话引擎，不涉及新增动画）。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| 隔离实例 `api call model.upsert` + `bot.upsert` + 磁盘直改 `<workspace>/AGENTS.md` + `env restart` | 反重力 Bot 自动生成 `AGENTS.md`/`CLAUDE.md`，磁盘修改重启后反写 `bot.instructions`；普通 API Bot 不生成 `AGENTS.md` | `agy-bot` 的 `instructions` 从 `你是反重力分身，回答简练` 同步更新为 `磁盘直改：反重力分身 v2`；`xiaocai` 保持 `小菜普通人设` 且工作区无 `AGENTS.md` | [api-model-upsert.json](artifacts/api-model-upsert.json) · [api-bot-upsert.json](artifacts/api-bot-upsert.json) · [api-snapshot.json](artifacts/api-snapshot.json) · [protocol.jsonl](logs/protocol.jsonl) | 通过 |
| 隔离沙箱内 `api call model.test`（无宿主机 `agy`） | 返回明确安装登录指引而不崩溃 | 返回 `model.result`（`ok: false`，`message: "本机未安装反重力 CLI（agy），请先安装并在终端完成登录"`） | [api-agy-test-sandbox.json](artifacts/api-agy-test-sandbox.json) | 通过 |
| 宿主机真实 `agy` 订阅：`model.list` + 手改 `<workspace>/AGENTS.md` + 前台对话 | 拉取真实订阅模型列表；前台自动加载 `AGENTS.md` 口令回复 | 拉取 `default`、`gemini-4-neon-high`、`gemini-4-carbon-high`、`claude-sonnet-5-5-high`、`claude-opus-5-5-high` 等 21 个模型；手改 `AGENTS.md` 实时反写 `bot.instructions`，真实 `agy` 回复 `你好！我的代号是小菜反重力号，口令是 STARLIGHT_77。` | 本机独立临时目录实测通过（运行完已清理临时目录） | 通过 |
| 宿主机真实 `agy` 订阅：前台 `work_start(self)` → `self` 写文件并 `record_artifact` → 前台核验并 `work_review` | 前台与 `self` 共用同一反重力配置，写出真实产物并验收交付 | `self` 在项目目录写出 `proof.txt`（内容 `DEEPBOT_AGY_LIVE_OK`）并调用 `record_artifact`，前台读取核验后调用 `work_review(accepted: true)` 交付聊天消息 | `proof.txt` SHA-256 `2204e50b...`，事项状态进入 `done` | 通过 |

## 失败、未验证项与复验

- 缺失环境/失败步骤：
  1. 首轮检查中发现普通 `pi-durable` Bot 在填写 `bot.instructions` 时也写出了 `<workspace>/AGENTS.md`，导致后台 `self` 将前台人设当作项目级 `AGENTS.md` 读入（触发 `runtime.test.ts` 单例失败）；已修复为仅在反重力 CLI Bot 上启用 `<workspace>/AGENTS.md` 双向同步，重跑后 `agent-tests` `236/236` 全过。
  2. Claude Code（`claude`）与 Codex（`codex`）本机订阅适配器按用户确认节奏留待下一阶段接入，本轮未验证。
  3. 嵌套 Bubblewrap 内无头 Chromium 渲染为空白页，界面场景统一通过正式桌面 `--target native`（GTK4/X11）完成实测与截图复核。
- 影响范围：模型设置页、反重力模型配置下的前台对话与后台 `self` 执行器。
- 下一轮具体复验命令与人工操作：后续接入 Claude Code / Codex 时复用 `BridgeMcpServer` 与 `BotAgentsFileSync` 补充对应 CLI 适配器及原生场景。
- 关联功能地图或检查规则：[model-settings.md](../../../../references/features/model-settings.md)、[bot-configuration.md](../../../../references/features/bot-configuration.md)、[evidence-report.json](artifacts/evidence-report.json)（[停止回执](artifacts/env-stop.json) · [清理回执](artifacts/data-delete.json)）。

## 最终结论

- 代码检查：通过（`18/18` 全绿，`agent-tests` `236/236`）。
- 原生显示：通过（7 张 GTK4/X11 `1270 × 790` 原生截图逐张复核通过，`unknown class = 0`）。
- 实际交互：通过（原生场景完成提供方切换、预填、保存、分组展开、OpenAI 对照编辑及 Bot 配置回车保存）。
- 真实业务：通过（隔离实例协议持久化重启读回通过，宿主机真实 `agy` 订阅拉取模型、`AGENTS.md` 双向同步及前台 + `self` 派工验收闭环通过）。

对话中展示的最终结果图片：[01-antigravity-editor.png](screenshots/01-antigravity-editor.png)（选用「反重力 · 本机登录」编辑器状态）与 [02-antigravity-saved.png](screenshots/02-antigravity-saved.png)（保存后展开分组与卡片状态）。
