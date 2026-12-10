# AGENTS.md

DeepBot 是个人 bot 应用。桌面端 `apps/desktop` 是 NSH 原生 TSX，跑在 QuickJS 上，Rust 原生模块在 `apps/desktop/src/`。Agent sidecar `packages/agent` 跑在 Node 上，用 stdin/stdout 的 JSON-lines 协议和桌面端通信，协议定义在 `packages/agent/src/protocol.ts`。Android 客户端在 `apps/mobile`。架构、数据目录和配置项见 [README.md](README.md)。

## 工作入口

- 接到任务先读 [ccs-mode](.agents/skills/ccs-mode/SKILL.md)，按任务类型选 playbook。
- 要证明改动生效，用 [verify-deepbot](.agents/skills/verify-deepbot/SKILL.md)。功能清单和驱动方法在它的 [features/README.md](.agents/skills/verify-deepbot/features/README.md)。
- 本仓库的技能只在 `.agents/skills/` 维护一份。Codex、Pi、Antigravity 直接读这个目录，Claude Code 通过符号链接 `.claude/skills → ../.agents/skills` 读到。新技能直接建 `.agents/skills/<名字>/SKILL.md`，不用再建链接。不要在 `.agent/`、`.pi/`、`.codex/` 下复制技能。`tools/verify/skills.test.mjs`（`verify` 套件）会检查链接、frontmatter 和相对链接，改了技能 `quick` 会自动跑它。

## 开发方式

- 主分支是 `main`。直接在 `main` 上改，验证后提交，不建分支，不开 PR。
- 源码只在主工作树改。不开 worktree，不复制仓库。同仓写代码按功能模块边界区分，涉及同一功能模块或共享文件（如协议、公共代码）的事项排队串行，互不重叠的独立功能模块允许并行，各方守好各自范围并只提交各自改动。
- 提交信息沿用仓库历史，用 conventional commits 前缀，例如 `feat: …`、`fix: …`、`docs(release): …`。
- 依赖用 pnpm 装（`pnpm install`），Node ≥ 24，Rust 版本由 `rust-toolchain.toml` 固定，`nsh` 要在 `PATH` 里（通常是 `~/.local/bin`）。
- 本机运行用 `./start.sh` 或 `pnpm dev`。这会用用户真实的 `~/.deepbot` 数据目录，所以只在用户要求时运行。自测一律用隔离实例，见「浏览器操作」。
- 改协议或持久化格式时，写清旧数据怎么迁移、断线重连后应该怎样。
- 打包和发布按 [docs/release.md](docs/release.md)、[docs/local-macos.md](docs/local-macos.md) 与 [release-packaging](.agents/skills/ccs-mode/playbooks/release-packaging.md)。多端打包同时更新本机 Linux 时，先完成全部平台打包与校验，最后一步再安装重启本机。核验完成后运行 `node scripts/release/prune-dist.mjs` 清理中间目录和旧版 `dist/` 残留。

## 验证

命令都在仓库根目录跑，stdout 是一个 JSON 对象，看 `ok`。

日常改动用 `quick`。它只看上次全绿以来改过的文件，挑出相关的离线套件和原生界面场景同时跑，场景照常截图留证据。全绿后记为新基线。

```bash
pnpm --silent verify quick                       # 日常：只验证改动相关的套件和场景（小改动约 25 秒）
pnpm --silent verify quick --scenario <场景>     # 追加新写的或想看的场景
pnpm --silent verify quick --all                 # 全量回归：全部套件 + 全部场景（约 45–55 秒）
pnpm --silent verify test [套件]...              # 只跑离线套件（全部约 25 秒）
```

| 套件 | 内容 |
| --- | --- |
| `agent-types` | `pnpm --filter @deepbot/agent typecheck` |
| `agent` | `packages/agent` 的 `tests/*.test.ts`、`test/*.test.ts` |
| `desktop` | `nsh check apps/desktop` + `apps/desktop/tests/*.test.tsx` |
| `mobile` | `nsh check apps/mobile` + `nsh test apps/mobile` + `node --test apps/mobile/tests/` |
| `verify` | `node --test tools/verify/` |

- 套件按文件拆成任务并行跑，测试多的文件再按测试拆开。拆开的任务要在输出里证明每个测试都跑到了，否则判失败。
- `quick` 按路径选套件：`packages/agent` 跑 `agent-types agent`，改协议两端都跑，`apps/desktop` 跑 `desktop`，`apps/mobile` 跑 `mobile`，`tools/verify` 跑 `verify`，文档不跑。场景按 `tools/verify/plan.mjs` 的 `COVERAGE` 选，共享代码选全部场景。
- `quick` 输出的 `uncovered` 是没有现成场景覆盖的改动。要用 `ui steps` 或新场景截图证明，再把路径登记进 `COVERAGE`。
- 验证档位边界：快速档位或日常单模块改动（含标准档位单模块）提交前跑 `quick`；改技能自动触发 `verify` 套件，纯文档不跑。跨模块改动、改协议、彻底档位、大重构或发布打包前跑一次 `quick --all`。
- 测试通过不等于功能可用。任何档位下，用户看得见的界面改动都要附原生 GTK 改前与改后两张截图，并用 Markdown 图片直接展示；文件与产物路径统一用 `[文件名](file:///abs/path)`，见「浏览器操作」。

## 浏览器操作

DeepBot 桌面端是原生 GTK 界面，没有网页版，不用浏览器验收。`nsh test --target web` 在本仓库跑不起来。界面点测、截图和自动验收都用 verify CLI，细节见 [verify-deepbot](.agents/skills/verify-deepbot/SKILL.md)。

```bash
pnpm --silent verify env start                          # 建隔离实例，记下返回的 run
pnpm --silent verify env doctor --run <run>             # 全部 ok 才继续
pnpm --silent verify ui run <场景> --run <run>          # 原生 GTK，带截图
pnpm --silent verify ui suite --run <run> [--jobs 4]    # 跑全部场景，--jobs 分到多个实例并行
pnpm --silent verify api snapshot --run <run> --pick bots   # 读持久化结果做旁证
pnpm --silent verify env stop --run <run>               # 用完必须停，证据保留
pnpm --silent verify env prune --dry-run                # 清理过期验证证据前先预览，去掉 --dry-run 执行
```

- 隔离实例有自己的数据目录、HOME、无头 gnome-shell 和假模型，读不到用户的 `~/.deepbot`、Codex 登录或配置。界面不会出现在用户桌面上。
- 截图在 `/var/tmp/deepbot-verify-<uid>/evidence/<run>/`。看得见的改动要有改前改后两张，报告里写明场景、run、证据子目录和 `result.json` 里的 `source`。
- 结论以原生 GTK 为准。`--headless` 更快但不能截图，且有已知差异（回车发送、「我的设置」左侧导航）。
- 新功能在 `tools/verify/scenarios/` 加场景，在 `.agents/skills/verify-deepbot/features/` 加对应文件，在 `tools/verify/plan.mjs` 的 `COVERAGE` 登记源码路径。
- `quick` 会自己建临时实例，跑完自动停，只有证据留下。需要接着手动驱动时，自己 `env start`，再把 run 传给 `quick --run <run>`。
- 假模型是唯一的模拟。T3 Code、ACP、真实模型和多机账号不在隔离范围内，不能用 verify CLI 宣称它们可用。

## 边界

- 不读、不改、不删用户真实的 `~/.deepbot`、`~/.codex/auth.json` 和 `connectors.json` 里的凭据。测试数据用 verify 实例或显式的 `DEEPBOT_DATA_DIR`。
- API Key、配对码、MCP 密钥不写进代码、测试、提交、日志或回复。`.env` 和 `.env.*` 已被 `.gitignore` 忽略。
- 推送、打 tag、触发发布、删除用户数据、重启运行中的本机应用之前先问。这些操作的指令里有语音错字、歧义或隐含要求时，先复述并等用户明确确认。
