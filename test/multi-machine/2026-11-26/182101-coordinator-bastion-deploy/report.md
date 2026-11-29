# DeepBot Coordinator 堡垒机离线部署与版本更新验证记录

- 时间与时区：2026-11-26 18:21–18:32 PST (`UTC-8`)
- 验证人：Antigravity（Execution Agent）
- 目标/触发条件：交付 DeepBot Coordinator 面向堡垒机浏览器终端与文件上传的离线部署/更新方案及 `v0.1.0` Linux 交付包（无 Git / Node / pnpm / 公网依赖下载能力也可首装、初始化账号、更新与失败恢复）。
- 代码：Git HEAD `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`（保留工作区已有并存改动），本次新增/修改：
  - [`packages/coordinator/src/server.ts`](../../../../packages/coordinator/src/server.ts)（`/health` 可选输出 `DEEPBOT_COORDINATOR_RELEASE_VERSION`）
  - [`packages/coordinator/src/cli.ts`](../../../../packages/coordinator/src/cli.ts)（`--help`、`provision --password-stdin`、`backup`、`verify-db`、`healthcheck`）
  - [`packages/coordinator/package.json`](../../../../packages/coordinator/package.json)（新增 `package` 脚本）
  - [`packages/coordinator/tests/cli-ops.test.ts`](../../../../packages/coordinator/tests/cli-ops.test.ts)
  - [`packages/coordinator/deploy/nginx.conf.example`](../../../../packages/coordinator/deploy/nginx.conf.example)、[`deepbot-coordinator-user.service.template`](../../../../packages/coordinator/deploy/deepbot-coordinator-user.service.template)、[`deepbot-coordinator-system.service.template`](../../../../packages/coordinator/deploy/deepbot-coordinator-system.service.template)
  - [`packages/coordinator/DEPLOY.md`](../../../../packages/coordinator/DEPLOY.md)、[`packages/coordinator/README.md`](../../../../packages/coordinator/README.md)、[`references/features/multi-machine.md`](../../../../references/features/multi-machine.md)
  - [`scripts/coordinator/package.mjs`](../../../../scripts/coordinator/package.mjs)、[`deploy.sh`](../../../../scripts/coordinator/deploy.sh)、[`coordctl.sh`](../../../../scripts/coordinator/coordctl.sh)、[`verify-deploy.mjs`](../../../../scripts/coordinator/verify-deploy.mjs)
- 环境：Ubuntu Linux `x86_64`（kernel `7.0.0-43-generic`，`GLIBC 2.43`）；开发机宿主机 Node `v26.13.1` / `pnpm 12.18.0`；包内内置官方 Node.js LTS **`v24.22.1`**。
- 数据：全部隔离在 `/tmp/deepbot-coord-*` 临时目录与精简合成 `PATH`（移除 `git`/`node`/`npm`/`pnpm`/`curl`/`wget`/`sqlite3`/`python3`/`jq`），使用临时生成的 Ed25519/X25519 设备密钥与测试邮箱口令；不涉及真实服务器、公网映射或现用桌面实例。
- 参照：[`packages/coordinator/README.md`](../../../../packages/coordinator/README.md)、[`references/features/multi-machine.md`](../../../../references/features/multi-machine.md)、[`test/multi-machine/2026-11-26/080542-multi-machine-mvp/report.md`](../080542-multi-machine-mvp/report.md)
- 总结论：**在既定验证边界内通过**（`linux-x64` 首装/账号初始化/代理转发/在线升级/故障自愈/手工回退、`verify check` 9/9、`@deepbot/coordinator` 9/9 全部通过；`linux-arm64` 完成官方二进制摘要与 `readelf` 兼容性检查，未在真实 arm64 机器运行）。

## 复现与预期

1. 前置条件：目标 Linux 无 Git、Node、pnpm、curl、sqlite3；已上传对应架构包与 `SHA256SUMS`。
2. 从真实入口执行的操作：
   - 开发机运行 `pnpm --filter @deepbot/coordinator package -- --version 0.1.0` 打出双架构包；
   - 隔离脚本 `node scripts/coordinator/verify-deploy.mjs` 在剔除所有开发工具的精简 `PATH` 下执行 `sha256sum -c SHA256SUMS`、跨架构拦截检查、`./deploy.sh install`、`coordctl create-invite` + 设备 PoP 建号与 Bot 租约切主、`coordctl provision --password-stdin`、本地反代透传 `/health` + `/api/v1/*` + `/ws/v1/control` + `/ws/v1/bulk`、复构 `0.1.1-verify` 并执行 `./deploy.sh upgrade`、推进权威租约至 `ownerEpoch = 3` 后用刻意损毁启动的 `0.1.2-broken` 执行 `./deploy.sh upgrade`、手工 `coordctl rollback` 与 `coordctl render-systemd`。
3. 可观察的预期结果：
   - 首装 `/health` 返回 `{ ok: true, status: "ok", version: 1, releaseVersion: "0.1.0" }`，`coordinator.env` 为 `0600`；
   - 升级保留 `config/` 与 `data/`，`backups/` 生成经 `integrity_check = ok` 与 SHA-256 验证的在线备份，`previous` 指向 `releases/0.1.0`；
   - `0.1.2-broken` 升级失败后自动切回 `current -> releases/0.1.1-verify` 且恢复 `previous -> releases/0.1.0`，权威租约保持 `ownerEpoch = 3` **绝不回滚旧备份**；
   - 手工 `coordctl rollback` 回退程序至 `0.1.0` 后，`ownerEpoch = 3` 仍完整保留。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `pnpm --filter @deepbot/coordinator typecheck` | `exit 0` (`0 diagnostics`) | 通过 | [coordinator-typecheck.log](logs/coordinator-typecheck.log) |
| `pnpm --filter @deepbot/coordinator test` | `exit 0` (`9 / 9 passed, 0 skipped`) | 通过 | [coordinator-test.log](logs/coordinator-test.log) |
| `node scripts/coordinator/verify-deploy.mjs` | `exit 0` (`8 / 8 checks passed`) | 通过 | [verify-deploy.log](logs/verify-deploy.log) / [verify-deploy.json](artifacts/verify-deploy.json) |
| `pnpm --silent verify check` (`runId: f215be9aa54c6bc4`) — `feature-map` | `exit 0` (`12 页覆盖全部 56 入口/命令`) | 通过 | [map-check.log](logs/map-check.log) |
| `pnpm --silent verify check` — `source-rules` | `exit 0` (`24 条规则`) | 通过 | [source-rules.log](logs/source-rules.log) |
| `pnpm --silent verify check` — `rules-tests` | `exit 0` (`3 / 3 passed`) | 通过 | [rules-test.log](logs/rules-test.log) |
| `pnpm --silent verify check` — `agent-types` | `exit 0` (`0 diagnostics`) | 通过 | [agent-types.log](logs/agent-types.log) |
| `pnpm --silent verify check` — `agent-tests` | `exit 0` (`133 / 133 passed`) | 通过 | [agent-test.log](logs/agent-test.log) |
| `pnpm --silent verify check` — `desktop-clippy` | `exit 0` | 通过 | [ui-clippy.log](logs/ui-clippy.log) |
| `pnpm --silent verify check` — `desktop-types` | `exit 0` (`0 diagnostics`) | 通过 | [ui-types.log](logs/ui-types.log) |
| `pnpm --silent verify check` — `desktop-tests` | `exit 0` (`114 / 114 passed`) | 通过 | [ui-test.log](logs/ui-test.log) |
| `pnpm --silent verify check` — `control-tests` | `exit 0` (`15 / 15 passed`) | 通过 | [control-test.log](logs/control-test.log) |

`verify check` 完整 JSON 结果见 [verify-check.json](artifacts/verify-check.json)（`sourceVersion: 1bbf70d6ece0d252f475d2dad0ba36d09db930f77f67e117b3c8e6d61755f59b`，`summary: 9/9 passed`）。

## 原生截图与实际对比

不适用（本次未修改桌面端界面或 Rust 宿主的任何显示与交互逻辑）。

## 真实业务与产物

交付产物位于 [`/home/swj/project/deepbot/dist/coordinator-release/0.1.0/`](../../../../dist/coordinator-release/0.1.0)：

| 产物 | 字节大小 | SHA-256 / 校验状态 | 兼容基线与内容检查 |
| --- | --- | --- | --- |
| `deepbot-coordinator-0.1.0-linux-x64.tar.gz` | `44910784` (~43 MiB) | `9f364fc556260a311300e9c63cc477939ff73e79970630b83fc9f61589e71bee` (`sha256sum -c`: `OK`) | `EM_X86_64`，`GLIBC >= 2.28`、`GLIBCXX_3.4.21`、`CXXABI_1.3.11`，无 `libatomic.so.1`，52 条目卫生扫描全净（无 sqlite/env/密钥/tests/devDeps） |
| `deepbot-coordinator-0.1.0-linux-arm64.tar.gz` | `44599953` (~43 MiB) | `3d54b86341c9631afb03f452d3867937fe59e6e20896a1fde006aea884a16786` (`sha256sum -c`: `OK`) | `AArch64`，`GLIBC >= 2.28`、`GLIBCXX_3.4.21`、`CXXABI_1.3.11`，无 `libatomic.so.1`，官方 Node `v24.22.1` SHA-256 核验通过，52 条目卫生扫描全净 |
| `SHA256SUMS` / `build-manifest.json` / `README-DEPLOY.md` | — | 已归档副本：[SHA256SUMS](artifacts/SHA256SUMS)、[build-manifest.json](artifacts/build-manifest.json) | 含完整构建元数据、`sourceDigest` 与 ELF 依赖清单 |

| 隔离验证项 | 预期 | 实际结果 | 后端证据/产物 | 结论 |
| --- | --- | --- | --- | --- |
| `artifactsAndHygiene` | 校验双架构包 SHA-256、纯净度及错架构拦截 | `arm64` 包在 `x64` 宿主机执行 `./deploy.sh preflight` 被明确拒绝 | [verify-deploy.json](artifacts/verify-deploy.json) | 通过 |
| `firstInstall` (`0.1.0`) | 精简 `PATH` 解包首装、`0600` 配置、`/health` 返回 `0.1.0` | `current -> releases/0.1.0`、`envMode: 0600` | [verify-deploy.json](artifacts/verify-deploy.json) | 通过 |
| `accountInitAndOwnership` | 支持邀请码与 `--password-stdin` 建号，并完成租约切主 | A/B 设备 PoP 建号并完成切主（`host-b`, `ownerEpoch: 2`）；独立实例 `provision --password-stdin` 登录通过 | [verify-deploy.json](artifacts/verify-deploy.json) | 通过 |
| `reverseProxyConvention` | 代理透传 `/health`、`/api/v1/*`、`/ws/v1/control`、`/ws/v1/bulk` | 经本地 HTTP/WS 代理完成 JSON 控制帧与二进制大包帧端到端转发 | [verify-deploy.json](artifacts/verify-deploy.json) | 通过 |
| `liveUpgrade` (`0.1.0` -> `0.1.1-verify`) | 保留配置与数据、在线备份校验通过、账号租约留存 | `previous -> releases/0.1.0`，升级前备份通过 `sha256sum` 与 `verify-db`，`host-b` / `ownerEpoch: 2` 留存 | [verify-deploy.json](artifacts/verify-deploy.json) | 通过 |
| `upgradeFailureAutoRollback` (`0.1.2-broken`) | 启动失败自动回退程序版本，绝不回滚 `ownerEpoch = 3` | 自动回退至 `0.1.1-verify` 且保持 `previous -> 0.1.0`，库内 `host-a` / `ownerEpoch: 3` 完好 | [verify-deploy.json](artifacts/verify-deploy.json) | 通过 |
| `manualRollback` (`0.1.1-verify` -> `0.1.0`) | 手工回退仅换程序版本、不回滚数据库 | `current -> releases/0.1.0` 健康通过，库内 `ownerEpoch: 3` 完好 | [verify-deploy.json](artifacts/verify-deploy.json) | 通过 |
| `systemdRenderAndStop` | 生成含绝对路径的 user/system unit 并优雅退出 | 均准确渲染 `EnvironmentFile` / `ExecStart` / 安全限制；`stop` 后 PID 清除 | [verify-deploy.json](artifacts/verify-deploy.json) | 通过 |

## 失败、未验证项与复验

- **`linux-arm64` 实机运行未验证**：本地开发机为 `x86_64` 且无 `qemu-aarch64` 用户态仿真，因此 `linux-arm64` 仅验证了官方 Node `v24.22.1` tarball SHA-256、`readelf` 架构与动态符号下限、包内纯净度以及在 x64 机上的错架构拦截；实际在 arm64 目标机首装前请先在目标机执行 `./deploy.sh preflight`。
- **真实堡垒机、真实远端服务器、公网 DNS 与 TLS 证书**：受权限约束（禁止连接真实服务器或配置公网映射），HTTPS 映射约定通过本地 HTTP/WS 转发代理实测路径与 Upgrade 头，公网 TLS 由用户按 [`DEPLOY.md`](../../../../packages/coordinator/DEPLOY.md) 配置并执行 `curl -fsS https://<你的域名>/health` 验收。
- **真实宿主机 systemd daemon 启动**：因未在宿主机 `/etc/systemd/system` 或当前桌面会话注册守护单元，仅验证了 unit 模板渲染与绝对路径正确性。

## 最终结论

- 代码检查：通过（`@deepbot/coordinator` typecheck + 9/9 单测/E2E、`verify check` 9/9 全部通过）。
- 原生显示：不适用（未改动桌面界面）。
- 实际交互：不适用（CLI 与部署包，无界面改动）。
- 真实业务与隔离部署：在精简 `PATH` 隔离环境下，`linux-x64` 首装、双通道初始化、代理透传、在线升级、故障自动回退与手工回退（含权威租约库零回滚）全部实测通过；`linux-arm64` 实机启动与真实远端 HTTPS 证书映射按授权边界列为目标机待验项。
