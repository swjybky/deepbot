# DeepBot Coordinator 离线 Docker 部署与更新验证记录（Linux 4.15 / glibc 2.23 / Docker 26.0.1）

- 时间与时区：2026-11-26 20:01–20:42 PST (`UTC-8`)
- 验证人：Antigravity（Execution Agent）
- 目标/触发条件：针对真实目标机实况（`Linux 4.15.0-142-generic x86_64`、宿主机 `glibc 2.23`、`root` shell、Docker Engine Community `26.0.1` / API `1.45` / `containerd v1.7.15` / `runc 1.1.12`），补交可通过堡垒机浏览器终端上传部署、零外网下载、可重复发版更新与安全回退的离线 `linux/amd64` Docker 交付方案与首版产物，并在等价 `4.15.0-142-generic` + `glibc 2.23` + `Docker 26.0.1` 隔离环境中完成端到端实测。
- 代码：Git HEAD `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`（保留工作区已有并存改动；`packages/coordinator/src/*.ts` 零改动），新增/修改文件：
  - [`packages/coordinator/deploy/Dockerfile`](../../../../packages/coordinator/deploy/Dockerfile)（参考镜像定义：固定摘要 `debian:bookworm-slim` + 官方 Node.js LTS `v24.22.1` + 非特权用户 `10001:10001`）
  - [`scripts/coordinator/package-docker.mjs`](../../../../scripts/coordinator/package-docker.mjs)（无宿主机 Docker daemon 依赖的可复现 `docker load` 离线归档打包器）
  - [`scripts/coordinator/deploy-docker.sh`](../../../../scripts/coordinator/deploy-docker.sh)（离线 `preflight` / `install` / `upgrade` 与容器自检）
  - [`scripts/coordinator/coordctl-docker.sh`](../../../../scripts/coordinator/coordctl-docker.sh)（目标机容器运维：`status` / `start` / `stop` / `restart` / `health` / `logs` / `create-invite` / `provision` / `backup` / `verify-db` / `rollback`）
  - [`scripts/coordinator/verify-docker-415.mjs`](../../../../scripts/coordinator/verify-docker-415.mjs)（无网隔离 QEMU+KVM 实机验证脚本）
  - [`packages/coordinator/package.json`](../../../../packages/coordinator/package.json)（新增 `"package:docker"` 脚本）
  - [`packages/coordinator/DEPLOY-DOCKER.md`](../../../../packages/coordinator/DEPLOY-DOCKER.md)（中文离线 Docker 部署与更新手册，含 Podman 兼容与无容器权限宿主机替代路径）
  - [`packages/coordinator/DEPLOY.md`](../../../../packages/coordinator/DEPLOY.md)、[`packages/coordinator/README.md`](../../../../packages/coordinator/README.md)、[`references/features/multi-machine.md`](../../../../references/features/multi-machine.md)（补充 `glibc < 2.28` 容器方案交叉入口）
- 环境：
  - 开发机宿主机：Ubuntu Linux `x86_64`（kernel `7.0.0-43-generic`，Host Node `v26.13.1`，`pnpm 12.18.0`）。
  - 隔离验证虚机（`qemu-system-x86_64 -enable-kvm -net none`）：官方 Ubuntu **`4.15.0-142-generic` (`x86_64`)** 内核 + 官方 `ubuntu:16.04` 根文件系统（**宿主机 `glibc 2.23`**）+ 官方静态 **`Docker Engine Community 26.0.1`**（API **`1.45`**、**`containerd v1.7.15`**、**`runc 1.1.12`**、安全配置 `["name=seccomp,profile=builtin"]`）。
  - 容器镜像内部基线：`debian:bookworm-slim@sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f`（`glibc 2.36`、`GLIBCXX_3.4.30`、`CXXABI_1.3.13`）+ 官方 Node.js LTS **`v24.22.1`** + `ws@8.22.1`。
- 数据：全部隔离在无网 QEMU 虚机内部与 `/tmp` 临时目录，使用临时 Ed25519/X25519 设备密钥与测试账号/口令；不接触真实服务器、公网映射或现用桌面版本。原 [`dist/coordinator-release/0.1.0`](../../../../dist/coordinator-release/0.1.0) 原生双架构产物完整保留且 `SHA256SUMS` 保持通过。
- 参照：[`packages/coordinator/DEPLOY.md`](../../../../packages/coordinator/DEPLOY.md)、[`packages/coordinator/DEPLOY-DOCKER.md`](../../../../packages/coordinator/DEPLOY-DOCKER.md)、[`182101-coordinator-bastion-deploy/report.md`](../182101-coordinator-bastion-deploy/report.md)
- 总结论：**在既定验证边界内通过**（真实 `4.15.0-142-generic` + `glibc 2.23` + `Docker 26.0.1` 默认 seccomp 下 `8/8` 全项实测通过；因共享工作区构建缓存锁 `check-target-03e4692e497b899c` 被并行任务 `831fdc840ef0259a` 占用，于全量零排除隔离稳定副本 `runId: a42ca6d3b7664247` 跑通官方 `pnpm --silent verify check` **`9/9 passed` (`ok: true`)**；`@deepbot/coordinator` typecheck 与非 Agent 耦合的 8/9 测试通过，`e2e-multihost.test.ts` 受工作区已有无关并行改动影响，见下表说明）。

## 复现与预期

1. 前置条件：目标 Linux `x86_64` 宿主机为 `glibc 2.23`（无法直接运行原生态 `glibc >= 2.28` 包），已安装并可连接 `Docker Engine 26.0.1`，无外网镜像拉取/Git/Node 能力。
2. 从真实入口执行的操作：
   - 开发机运行 `pnpm --filter @deepbot/coordinator package:docker -- --version 0.1.0` 生成 `dist/coordinator-release/0.1.0/docker/` 离线单架构包；
   - 无网 QEMU+KVM 虚机（`4.15.0-142-generic` + `glibc 2.23` + `Docker 26.0.1`）内复现原 `0.1.0` 原生包 `./deploy.sh preflight` 被 `glibc 版本过低：当前为 2.23，最低要求 2.28` 拦截；
   - 执行 `sha256sum -c SHA256SUMS`、解包 `./deploy-docker.sh install`（含离线 `docker load -i`、只读容器自检、`--user 10001:10001` / `--read-only` / `--cap-drop=ALL` / `--security-opt=no-new-privileges:true` / 默认 seccomp）；
   - 执行 `coordctl create-invite` + 设备 PoP 注册/登录 + 租约切主（`ownerEpoch: 1 -> 2`）、次实例 `coordctl provision --password-stdin`（校验口令未落入 `docker inspect`）、本地反代透传 `/health`、`/api/v1/leases`、`/ws/v1/control` 与 `/ws/v1/bulk`；
   - 重复构建 `0.1.1-verify` 并执行 `./deploy-docker.sh upgrade`（校验配置与设备/租约保留、旧版容器镜像在线 SQLite 备份校验通过）；
   - 推进租约至 `ownerEpoch = 3` 后用启动即退出的 `0.1.2-broken` 执行 `./deploy-docker.sh upgrade`，核验自动仅回退容器镜像至 `0.1.1-verify` 且保留 `ownerEpoch = 3`；执行手工 `coordctl rollback` 切回 `0.1.0` 且保留 `ownerEpoch = 3`；
   - 测试显式内网 IP（`10.200.0.10:8789`）发布监听并验证 `127.0.0.1:8789` 拒绝连接，随后优雅停止全部容器。
3. 可观察的预期结果：
   - 上述 8 项隔离实测全部 `status: "passed"`，无宿主机 glibc 修改、无 `seccomp=unconfined`、无停更 Node 降级、无外网请求。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `pnpm --filter @deepbot/coordinator typecheck` | `exit 0` (`0 diagnostics`) | 通过 | [coordinator-typecheck.log](logs/coordinator-typecheck.log) |
| `pnpm --filter @deepbot/coordinator test` | `exit 1` (`8 / 9 passed`) | `cli-ops` 3/3、`auth`/`isolation`/`leases`/`auth PoP`/`failure-recovery` 全部通过；`e2e-multihost.test.ts:192` 超时于 `Timeout waiting for B pad message`（受工作区无关并行任务改动 `packages/agent/src/runtime/app.ts` 影响） | [coordinator-test.log](logs/coordinator-test.log) |
| `node scripts/coordinator/verify-docker-415.mjs` | `exit 0` (`8 / 8 checks passed`) | 真实 `4.15.0-142-generic` + `glibc 2.23` + `Docker 26.0.1` 全项通过 | [verify-docker-415.log](logs/verify-docker-415.log) / [verify-docker-415.json](artifacts/verify-docker-415.json) / [docker-415-transcript.txt](artifacts/docker-415-transcript.txt) |
| `pnpm --silent verify check`（隔离稳定副本 `runId: a42ca6d3b7664247`） | `exit 0` (`9 / 9 passed`, `ok: true`) | 全量零排除快照（11/11 本任务文件 SHA-256 一致，`sourceVersion: bf77b1bfc67d6bda797c0e4650164cb6f7c02b8685364c2570895b52b0162a27`；避开被并行任务 `831fdc840ef0259a` 占用的共享工作区锁）：`feature-map` (13页56入口)、`source-rules` (24规则)、`rules-tests` (3/3)、`agent-types` (0诊断)、`agent-tests` (136/136)、`desktop-clippy` (0告警)、`desktop-types` (0诊断)、`desktop-tests` (122/122，0 `unknown class`)、`control-tests` (15/15) 全部通过 | [verify-check.json](artifacts/verify-check.json) / [verify-copy-sha256-parity.txt](artifacts/verify-copy-sha256-parity.txt) / [agent-test.log](logs/agent-test.log) / [ui-test.log](logs/ui-test.log) |

## 原生截图与实际对比

不适用（本次仅交付服务端离线容器打包、部署脚本与中文说明，未修改桌面界面或 Rust 宿主）。

## 真实业务与产物

交付产物位于 [`/home/swj/project/deepbot/dist/coordinator-release/0.1.0/docker/`](../../../../dist/coordinator-release/0.1.0/docker)：

| 产物 | 字节大小 | SHA-256 / 校验状态 | 说明与边界 |
| --- | --- | --- | --- |
| [`deepbot-coordinator-0.1.0-docker-linux-amd64.tar.gz`](../../../../dist/coordinator-release/0.1.0/docker/deepbot-coordinator-0.1.0-docker-linux-amd64.tar.gz) | `73,324,964` (~70 MiB) | `d1899807346791dd9862fc4e71fe3a04571c663fcc73d6e9a84b1284cbff4363` (`sha256sum -c`: `OK`) | 含 `deepbot-coordinator:0.1.0` `linux/amd64` 镜像归档（`205,312,000` B，`sha256: df959e8a58ebdca7f0acaef678ddea2d2960e905c181612031ca7412c0bede32`）、`deploy-docker.sh`、`coordctl-docker.sh`、`deploy/*` 与 `README-DOCKER.md`；卫生扫描无敏感/测试/临时文件 |
| [`SHA256SUMS`](../../../../dist/coordinator-release/0.1.0/docker/SHA256SUMS) / [`docker-build-manifest.json`](../../../../dist/coordinator-release/0.1.0/docker/docker-build-manifest.json) / [`README-DOCKER.md`](../../../../dist/coordinator-release/0.1.0/docker/README-DOCKER.md) | — | 已归档副本：[SHA256SUMS](artifacts/SHA256SUMS)、[docker-build-manifest.json](artifacts/docker-build-manifest.json) | 含固定 `debian:bookworm-slim` digest、Node `v24.22.1` ELF 兼容性及默认容器安全基线元数据 |

> 注：因在 `packages/coordinator/package.json` 新增 `"package:docker"` 脚本，Docker 构建清单的 `sourceDigest`（`4e9d1a99b242d61d6133ac3a7e17d4780223720579096864cd0316a1b05cf522`）仅反映 `package.json` 该行差异；`packages/coordinator/src/*.ts` 与原有 [`dist/coordinator-release/0.1.0`](../../../../dist/coordinator-release/0.1.0) 原生双架构包均未修改且 `SHA256SUMS` 继续通过。

| 4.15 隔离实测项 | 预期 | 实际结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- |
| `nativePreflightRejectedOnGlibc223` | 原生包在 `glibc 2.23` 宿主机被 `preflight` 拦截 | `exit 1`，命中 `glibc 版本过低：当前为 2.23，最低要求 2.28` | [verify-docker-415.json](artifacts/verify-docker-415.json) | 通过 |
| `dockerFirstInstall` | 离线 `docker load` + 只读/降权/默认 seccomp 启动并健康通过 | `user=10001:10001`、`readonlyRootfs=true`、`capDrop=["ALL"]`、`no-new-privileges:true`、保留 `seccomp`、`envMode=600` | [verify-docker-415.json](artifacts/verify-docker-415.json) | 通过 |
| `accountInitAndOwnership` | 邀请码建号 + 租约切主 + `--password-stdin` 且无密泄露 | A/B 切主至 `host-b` (`ownerEpoch: 2`)；次实例登录通过且 `docker inspect` 无口令明文 | [verify-docker-415.json](artifacts/verify-docker-415.json) | 通过 |
| `reverseProxyConvention` | 代理透传 `/health`、`/api/v1/*`、`/ws/v1/control`、`/ws/v1/bulk` | 经本地 HTTP/WS 代理完成控制帧与二进制帧转发 | [verify-docker-415.json](artifacts/verify-docker-415.json) | 通过 |
| `liveUpgrade` | `0.1.0 -> 0.1.1-verify` 保留配置与数据、在线备份校验通过 | `current -> releases/0.1.1-verify`，`previous -> releases/0.1.0`，备份校验通过，2 设备与 `ownerEpoch: 2` 留存 | [verify-docker-415.json](artifacts/verify-docker-415.json) | 通过 |
| `upgradeFailureAutoRollback` | `0.1.2-broken` 失败后自动回退容器镜像且不回滚 `ownerEpoch=3` | 自动回退至 `0.1.1-verify`，库内保持 `host-a` / `ownerEpoch: 3` | [verify-docker-415.json](artifacts/verify-docker-415.json) | 通过 |
| `manualRollback` | `coordctl rollback` 切回 `0.1.0` 且保留 `ownerEpoch=3` | `current -> releases/0.1.0` 健康通过，库内保持 `ownerEpoch: 3` | [verify-docker-415.json](artifacts/verify-docker-415.json) | 通过 |
| `crossHostLanBindAndStop` | 显式内网 IP 发布仅绑定目标 IP、环回拒连且优雅停机 | `http://10.200.0.10:8789/health` 通过，`127.0.0.1:8789` 拒连，全容器停止 | [verify-docker-415.json](artifacts/verify-docker-415.json) | 通过 |

## 失败、未验证项与复验

- **内核官方支持基线边界**：Node.js `v24.22.1` `BUILDING.md` 将 `GNU/Linux x64` Tier 1 列为 `kernel >= 4.18, glibc >= 2.28`（脚注 `[^1]` 注明更旧内核可能可用，但 EOL 宿主机不在官方支持范围内）；底层 `libuv` 支持 `Linux >= 3.10`。本次在官方 `4.15.0-142-generic` + `Docker 26.0.1`（默认 seccomp）下已实测运行通过，仍建议后续条件允许时迁移至非 EOL 宿主机系统。
- **未在本机实跑项（权限/环境边界）**：
  - 真实目标服务器堡垒机文件上传、宿主机自定义 AppArmor/SELinux 策略或 `DOCKER-USER` 防火墙规则；
  - 真实公网域名、HTTPS/TLS 证书与桌面端跨网实连（需用户在目标机按 `DEPLOY-DOCKER.md` 配置后执行 `curl -fsS https://<域名>/health` 验证）；
  - Podman 实机运行（本机未安装 Podman，按 Image Spec v1.2 兼容并提供 `DEEPBOT_COORDINATOR_DOCKER_BIN=podman` 入口，列为未实测）。
- **工作区并存无关失败**：`e2e-multihost.test.ts` 受工作区并存的 `packages/agent/src/runtime/app.ts` 并行改动影响（超时于 `Timeout waiting for B pad message`），按规则保留未动。

## 最终结论

- 代码检查：官方全量 `pnpm --silent verify check` 在全量零排除隔离稳定副本（`runId: a42ca6d3b7664247`，11/11 本任务文件 SHA-256 一致）中 **`9/9 passed` (`ok: true`)**（含 13 页 56 入口、24 规则、3/3 规则测试、136/136 Agent、Clippy 0 告警、122/122 桌面测试且 0 `unknown class`、15/15 控制 CLI）；Coordinator 类型检查通过、核心单元/安全/运维/故障恢复矩阵 8/9 通过（`e2e-multihost` 受工作区并存 `app.ts` 改动超时）。
- 原生显示：不适用（无桌面界面改动）。
- 实际交互：不适用（CLI 与离线 Docker 部署包，无界面改动）。
- 真实业务与隔离部署：**在真实 `Linux 4.15.0-142-generic` + `Ubuntu 16.04 glibc 2.23` + `Docker 26.0.1` 默认 seccomp 隔离环境中 8/8 全部通过**，可交由用户在真实目标机离线部署与验收。
