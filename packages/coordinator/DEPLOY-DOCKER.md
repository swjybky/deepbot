# DeepBot Coordinator 离线 Docker 部署与更新指南（glibc < 2.28 / 旧发行版兼容路径）

已经安装中继、通过已有域名升级 PC 和 Android 配套版本时，按[堡垒机升级教程](UPGRADE-DOCKER.md)执行。教程会把现场发布地址写入已有配置，并核对容器监听与 Docker 端口映射。

本方案针对**宿主机 `glibc < 2.28`**（例如 Ubuntu 16.04 `glibc 2.23`、CentOS 7 `glibc 2.17`、Ubuntu 18.04 `glibc 2.27`）、无法 SSH 直连、仅能通过**堡垒机浏览器终端 + 文件上传**操作且**无外网镜像拉取能力**的 Linux `x86_64`（`linux/amd64`）服务器。

> 对照目标机实况：`Linux 4.15.0-142-generic x86_64`、宿主 `glibc 2.23`、`root` shell、`Docker Engine Community 26.0.1`（API `1.45`、`containerd v1.7.15`、`runc 1.1.12`）。

---

## 一、兼容条件与官方内核边界

1. **为什么不用原生二进制包跳过预检或改宿主机 glibc？**
   - 原生包内置官方 Node.js LTS `v24.22.1`，其 ELF 动态符号要求 `glibc >= 2.28`，因此 `deploy.sh preflight` 会明确拦截 `glibc 2.23`。
   - **严禁**跳过预检、强行升级或替换旧宿主机系统 glibc，或降级到已停止维护的 Node（例如 Node `v20` 已于 `2026-04-30` 终止维护）。
2. **为什么 Docker 离线镜像包可解决 glibc 2.23，且内核边界是什么？**
   - 镜像内使用官方受维护基础系统 `debian:bookworm-slim`（`linux/amd64`，含 `glibc 2.36` 与 `GLIBCXX_3.4.30`）与官方受维护 Node.js LTS `v24.22.1`（维护期至 `2028-04-30`），通过宿主机 Docker 隔离运行，**不触碰宿主机 `glibc 2.23`**。
   - **内核边界说明**：容器与宿主机共享内核（`4.15.0-142-generic`）。根据 Node.js `v24.22.1` 官方 `BUILDING.md`，`GNU/Linux x64` Tier 1 基线为 `kernel >= 4.18, glibc >= 2.28`，其中脚注 `[^1]` 注明更旧内核可能可用、官方发行版在 RHEL 8（4.18）构建且 EOL 宿主机不在官方支持范围内；其底层 `libuv`（`SUPPORTED_PLATFORMS.md`）Tier 1 基线为 `Linux >= 3.10`，Node 二进制 ELF ABI 标签为 `Linux 3.2.0`。
   - **Docker 26.0.1 默认 seccomp 与 4.15 交互**：Docker 26.0.1 默认 seccomp 放行 `statx`（4.15 原生支持）及 `clone3`/`faccessat2`/`rseq`（4.15 返回 `ENOSYS`，容器内 `glibc 2.36` 自动回退到 `clone`/`faccessat`），并拦截 `io_uring`（4.15 内核本就无此接口，Node 24 默认禁用）。**禁止**为运行 Coordinator 关闭 seccomp（不要使用 `--security-opt seccomp=unconfined`）。
   - **长期建议**：短期可用本离线 Docker 方案平稳上线，数据全部持久化在宿主机 `/opt/deepbot-coordinator/data`；后续条件允许时建议迁移至非 EOL 宿主机发行版（Ubuntu 22.04/24.04 或 Debian 12+）。

---

## 二、上传与首次部署（零镜像下载、零 Git/Node/curl 依赖）

通过堡垒机将下面 2 个文件上传到服务器同一临时目录（如 `/root/upload`）：

- `deepbot-coordinator-<版本>-docker-linux-amd64.tar.gz`
- `SHA256SUMS`

在堡垒机 `root` 终端直接执行：

```bash
cd /root/upload
sha256sum -c SHA256SUMS --ignore-missing
tar -xzf deepbot-coordinator-0.1.0-docker-linux-amd64.tar.gz
cd deepbot-coordinator-0.1.0-docker-linux-amd64
./deploy-docker.sh install
```

> 默认行为：`install` 会先执行 `preflight`（校验包内镜像 SHA-256、执行 `docker load -i` 离线导入、并用只读最小权限容器在当前内核与默认 seccomp 下自检 `--help` 与 `node:sqlite`/`node:crypto`），再安装到 `/opt/deepbot-coordinator`，绑定 `127.0.0.1:8787` 并启动持久容器 `deepbot-coordinator`（`--restart unless-stopped`）。
>
> 如需异机反代，首装时指定明确内网 IP：
> ```bash
> ./deploy-docker.sh install --host 10.0.0.10 --port 8787
> ```

### 固定持久目录结构（换版自动保留）

```text
/opt/deepbot-coordinator/
  current -> releases/0.1.0             # 当前激活版本元数据
  previous -> releases/...              # 上一版本元数据（对应本地已保留的上一版本镜像）
  bin/coordctl -> ../current/bin/coordctl-docker.sh
  config/coordinator.env                # 持久监听与容器参数（0600，升级不覆盖）
  data/coordinator.sqlite               # 持久卷 /data（0700，owner 10001:10001，升级不覆盖）
  backups/                              # 升级前一致性在线备份 + .sha256 + .meta.json
```

---

## 三、健康检查与账号初始化

```bash
# 1. 状态与健康检查（同时探测容器内与宿主机发布端口 127.0.0.1:8787）
/opt/deepbot-coordinator/bin/coordctl status
/opt/deepbot-coordinator/bin/coordctl health

# 2. 初始化唯一账号（二选一；口令绝不进入容器环境变量或 docker inspect 参数）
# 方式 A（推荐，口令不经过堡垒机终端）：生成一次性注册邀请码，在 DeepBot 客户端登录页填写注册
/opt/deepbot-coordinator/bin/coordctl create-invite --email you@example.com

# 方式 B（无回显交互录入）：
/opt/deepbot-coordinator/bin/coordctl provision --email you@example.com
```

> 脚本化场景可使用：`printf '%s\n' '<口令>' | /opt/deepbot-coordinator/bin/coordctl provision --email you@example.com --password-stdin`

---

## 四、默认容器安全配置说明

`coordctl start` 始终使用离线镜像策略（`--pull=never`）与以下收敛配置：

- 非特权进程：`--user 10001:10001`（宿主机 `/opt/deepbot-coordinator/data` 与 `backups` 为 `0700` 且属主 `10001:10001`）
- 只读根文件系统：`--read-only` + `--tmpfs /tmp:rw,noexec,nosuid,size=64m`
- 权限收敛：`--cap-drop=ALL`、`--security-opt=no-new-privileges:true`、保留 Docker `26.0.1` 默认 seccomp（不放开 `seccomp=unconfined`）、`--pids-limit=256`
- 信号与持久化：`--init`、`--stop-signal SIGTERM`、`--stop-timeout 20`、`--restart unless-stopped`（随宿主机 Docker 服务自启，无需另写 systemd unit）
- 日志轮转：`--log-driver json-file --log-opt max-size=10m --log-opt max-file=5`

---

## 五、HTTPS 外部映射与同机/异机反代绑定

DeepBot 桌面端要求公网走 `https://` / `wss://` 且绑定**独立域名或子域名根路径**，透传以下 4 类路径并关闭请求/响应缓冲、保留 `Authorization`：

- `/health`
- `/api/v1/*`
- `/ws/v1/control`（WebSocket `Upgrade`/`Connection`，读写超时 `>= 3600s`）
- `/ws/v1/bulk`（WebSocket 二进制流，同上，8 MiB 单帧上限）

模板见包内 `deploy/Caddyfile` 与 `deploy/nginx.conf.example`。

- **同机反代（推荐）**：保持默认 `-p 127.0.0.1:8787:8787`，仅允许本机反代访问。
- **异机网关反代（关键防火墙提示）**：
  - 首装传 `--host <明确内网IP> --port 8787`（禁止直接暴露 `0.0.0.0` 到公网）；或后续修改 `/opt/deepbot-coordinator/config/coordinator.env` 中的 `DEEPBOT_COORDINATOR_HOST` 后执行 `/opt/deepbot-coordinator/bin/coordctl restart`。
  - **注意 Docker 与 UFW/INPUT 规则差异**：Docker 发布非环回端口时会经 `iptables` `PREROUTING` / `DOCKER` 链直接 DNAT 转发，**会绕过宿主机 `UFW` 或 `INPUT` 规则**。异机反代时，必须在云安全组或宿主机 `DOCKER-USER` 链限制仅允许反代网关来源 IP 访问目标端口，例如：
    ```bash
    # 示例：仅允许反代网关 10.0.0.20 访问容器 8787 端口（请按实际网卡名替换 eth0）
    iptables -I DOCKER-USER -i eth0 ! -s 10.0.0.20 -p tcp --dport 8787 -j DROP
    ```

---

## 六、代码修改后发版、服务端更新与失败恢复

### 1. 开发机重新构建离线 Docker 包

```bash
pnpm --filter @deepbot/coordinator typecheck && pnpm --filter @deepbot/coordinator test
pnpm --filter @deepbot/coordinator package:docker -- --version 0.1.1
```

产物输出在 `dist/coordinator-release/0.1.1/docker/`。

### 2. 服务端更新（保留配置、持久化数据卷与上一版本镜像）

上传新版本 `deepbot-coordinator-0.1.1-docker-linux-amd64.tar.gz` 与 `SHA256SUMS` 到 `/root/upload`：

```bash
cd /root/upload
sha256sum -c SHA256SUMS --ignore-missing
tar -xzf deepbot-coordinator-0.1.1-docker-linux-amd64.tar.gz
cd deepbot-coordinator-0.1.1-docker-linux-amd64
./deploy-docker.sh upgrade
```

`upgrade` 严格按以下顺序执行：
1. 在停旧容器**之前**先校验包内新镜像 SHA-256、离线 `docker load -i`，并在只读硬化临时容器内验证新镜像可执行；
2. 优雅停止旧容器（`docker stop --time 20`）；
3. 用**旧版本镜像**启动只读一次性备份容器对 `/data/coordinator.sqlite` 执行一致性在线备份，并校验 `PRAGMA integrity_check = ok`、`foreign_key_check = 0` 与 SHA-256（备份失败立即中止更新并恢复旧版运行）；
4. 保留 `config/coordinator.env`、`data/` 与旧版本镜像，将 `previous` 指向旧版、`current` 切向新版；
5. 重建并启动新版容器，核验容器内与宿主机发布端口 `/health` 中的 `releaseVersion == 0.1.1`。

### 3. 失败回退与权威租约库保护

- **升级失败自动回退**：若新容器启动失败或健康检查未通过，`deploy-docker.sh upgrade` 会输出容器日志尾部、销毁失败容器，**自动切回 `previous` 镜像版本并校验现行数据库完整性后恢复运行，绝不自动回滚陈旧的权威租约数据库**（防 `ownerEpoch` 倒退引起脑裂）。
- **手工回退版本**：`/opt/deepbot-coordinator/bin/coordctl rollback`（只回退容器镜像，保留当前权威数据库）。
- **手工灾难恢复**：仅在现行库损坏且确认备份后无新切主/设备吊销时，先停服并校验备份：
  ```bash
  /opt/deepbot-coordinator/bin/coordctl stop
  cd /opt/deepbot-coordinator/backups && sha256sum -c <备份文件>.sqlite.sha256
  /opt/deepbot-coordinator/bin/coordctl verify-db --db /opt/deepbot-coordinator/backups/<备份文件>.sqlite
  ```
  移走损坏文件（不要直接删除）再复制恢复并设为 `chown 10001:10001 && chmod 600`。

---

## 七、Podman 兼容与无容器权限宿主机的替代路径

1. **Podman 兼容说明**：生成的 `image.tar` 为标准 Docker Image Spec v1.2 归档，`podman load -i` 可直接导入；若目标机预装 Podman（含无 `docker` 兼容 CLI 时），可在命令前设置 `export DEEPBOT_COORDINATOR_DOCKER_BIN=podman`（注：若使用 rootless Podman，`data/` 需按当前用户执行且注意 `--user` 映射）。本轮仅在真实 Docker `26.0.1` 上实测，Podman 为兼容设计未实机运行。
2. **若目标机为 `glibc < 2.28`（如 `2.23`）且无 Docker / Podman 权限**：
   - **路径 1（推荐）**：迁移到受支持的 Linux 主机（`glibc >= 2.28`、`kernel >= 4.18`，如 Ubuntu 22.04/24.04、Debian 12/13、RHEL/Rocky/Alma 8+），直接使用 [`DEPLOY.md`](DEPLOY.md) 中的原生离线 `.tar.gz`。
   - **路径 2**：由服务器管理员安装并授权 Docker / Podman 后使用本离线容器包。
   - **明确不提供/不支持的做法**：不跳过 `preflight`、不改宿主机系统 glibc、不降级到已停更的 Node 版本，也不建议在生产自建非标准运行时/musl 补丁层长期运行。
