# DeepBot Coordinator 堡垒机离线部署与版本更新指南

本方案面向**无 Git、无 Node.js / pnpm、无公网依赖下载能力**，仅能通过**堡垒机浏览器终端 + 文件上传**操作的 Linux 服务器。部署包内置对应架构的官方 Node.js LTS（`v24.22.1`）、Coordinator 源码与生产依赖（`ws`），上传解包即可运行。

---

## 一、上传前：目标服务器架构与系统兼容判定

在堡垒机终端先执行下面一条只读探测命令：

```bash
uname -s; uname -m; ldd --version | head -n 2; grep -E '^(PRETTY_NAME|ID|VERSION_ID)=' /etc/os-release 2>/dev/null; command -v tar mkdir cp mv ln chmod kill ps
```

### 1. 选包对照表

| `uname -m` 输出 | 应上传的包 | 验证环境与说明 |
| --- | --- | --- |
| `x86_64` / `amd64` | `deepbot-coordinator-<版本>-linux-x64.tar.gz` | **已在本地 Linux x64（Ubuntu glibc）隔离实测**完成首装、健康检查、账号初始化、HTTP/WS 代理与换版/故障回退 |
| `aarch64` / `arm64` | `deepbot-coordinator-<版本>-linux-arm64.tar.gz` | **仅完成开发机官方 Node aarch64 制品校验与 ELF 依赖/符号检查**；未在本机 x64 上模拟 arm64 实机运行，请按下方实机首装前 `preflight` 检查 |

### 2. 最低兼容条件与不支持边界

- **系统要求**：Linux（`x86_64` 或 `aarch64`），`glibc >= 2.28`，基础系统库 `libstdc++.so.6`（`GLIBCXX_3.4.21`）、`libgcc_s.so.1`、`libm.so.6`、`libdl.so.2`、`libpthread.so.0`、`libc.so.6`。不需要安装 Git、Node、pnpm、curl、wget、jq、sqlite3 或 `libatomic.so.1`。
- **典型兼容发行版**：Ubuntu 20.04+、Debian 10+、RHEL / Rocky / AlmaLinux 8+、Amazon Linux 2023 等主流 glibc 发行版。
- **明确不支持**：Alpine Linux 等 **musl libc** 系统、CentOS 7（glibc 2.17）、Ubuntu 18.04（glibc 2.27）及 32 位系统（`i686`/`armv7l`）。`./deploy.sh preflight` 会自动拦截架构或 glibc 不兼容。
- **旧系统（`glibc < 2.28`，如 Ubuntu 16.04 `glibc 2.23`）替代路径**：若宿主机预装 Docker/Podman，请改用离线容器部署方案 [`DEPLOY-DOCKER.md`](DEPLOY-DOCKER.md)（`pnpm --filter @deepbot/coordinator package:docker`）；若无容器权限，需迁至受支持的 Linux 主机或请管理员提供容器运行权限。

---

## 二、堡垒机上传与首次部署（普通用户即可）

通过堡垒机将对应架构的 `.tar.gz` 和 `SHA256SUMS` 上传到服务器同一临时目录（如 `~/upload`），在堡垒机终端执行：

```bash
cd ~/upload
sha256sum -c SHA256SUMS --ignore-missing
tar -xzf deepbot-coordinator-0.1.0-linux-x64.tar.gz   # 若为 arm64 请替换文件名
cd deepbot-coordinator-0.1.0-linux-x64
./deploy.sh install
```

> 默认安装到 `~/deepbot-coordinator` 并监听 `127.0.0.1:8787`。若需自定义目录或内网监听地址（跨机反代场景），首装时传参数即可：
> ```bash
> ./deploy.sh install --dir /opt/deepbot-coordinator --host 10.0.0.10 --port 8787
> ```

### 固定目录结构（升级时自动保留）

```text
~/deepbot-coordinator/
  current -> releases/0.1.0         # 当前激活版本
  previous -> releases/...          # 上一版本（供失败自动回退或手工 rollback）
  bin/coordctl -> ../current/bin/coordctl.sh
  config/coordinator.env            # 持久配置（0600，升级不覆盖）
  data/coordinator.sqlite           # 权威账号/设备/租约 SQLite（WAL，升级不覆盖）
  backups/                          # 一致性在线备份 + .sha256 + .meta.json
  logs/coordinator.log              # 后台运行日志
  run/coordinator.pid               # PID 文件
```

---

## 三、健康检查与账号初始化

```bash
# 1. 本地健康检查与状态查看
~/deepbot-coordinator/bin/coordctl health
~/deepbot-coordinator/bin/coordctl status

# 2. 初始化唯一账号（二选一；默认开启单账号模式 DEEPBOT_COORDINATOR_SINGLE_ACCOUNT=1）
# 方式 A（推荐，口令不在堡垒机终端输入）：生成一次性注册邀请码，随后在 DeepBot 桌面客户端填写即可注册
~/deepbot-coordinator/bin/coordctl create-invite --email me@example.com

# 方式 B（安全隐藏录入）：无回显交互输入管理员口令，不进入 shell 历史和进程参数
~/deepbot-coordinator/bin/coordctl provision --email me@example.com
```

> 若通过管道初始化（自动化脚本）：`printf '%s\n' '<口令>' | ~/deepbot-coordinator/bin/coordctl provision --email me@example.com --password-stdin`

---

## 四、可选：持久化运行（systemd）

普通用户直接执行 `coordctl start` 使用 `nohup` 后台启动，适合快速验证；但在部分启用会话清理策略（`KillUserProcesses=yes`）的宿主机上，关闭堡垒机终端可能终止用户后台进程。生产建议配置 systemd：

| 方案 | 权限前提 | 适用场景 |
| --- | --- | --- |
| **用户级 `systemd --user`** | 普通用户可写 `~/.config/systemd/user/`；若要退出登录后不断开，需管理员执行一次 `sudo loginctl enable-linger <用户名>` | 普通用户目录（`~/deepbot-coordinator`）持久运行 |
| **系统级 `systemd`** | 需要 `sudo` / `root` 权限写 `/etc/systemd/system/` | `/opt/deepbot-coordinator` 或无 user-systemd 的服务器，含权限收敛加固 |

```bash
# 方案 A：生成并安装用户级 systemd（在终端可连 dbus/user systemd 时）
~/deepbot-coordinator/bin/coordctl render-systemd --mode user --install
systemctl --user daemon-reload && systemctl --user enable --now deepbot-coordinator.service
# 如需关终端后不掉线（请管理员执行一次）：sudo loginctl enable-linger "$USER"

# 方案 B：生成系统级 systemd（需 sudo）
~/deepbot-coordinator/bin/coordctl render-systemd --mode system --user "$USER" --group "$(id -gn)" \
  | sudo tee /etc/systemd/system/deepbot-coordinator.service >/dev/null
sudo systemctl daemon-reload && sudo systemctl enable --now deepbot-coordinator.service
```

systemd 单元的 `ExecStart` 固定调用 `~/deepbot-coordinator/bin/coordctl exec-serve`，后续版本升级切换 `current` 软链后无需修改 unit 文件。

---

## 五、HTTPS 外部映射说明

DeepBot 桌面客户端对非环回地址强制要求 `https://` 与 `wss://`，且按**独立域名根路径**发起请求（不支持挂载到 `/deepbot` 等子路径下）。外部反代只需覆盖以下 4 类路径：

| 路径 | 协议/用途 | 反代要求 |
| --- | --- | --- |
| `/health` | HTTP `GET` 健康探针 | 返回 JSON（含 `ok: true`、`releaseVersion`） |
| `/api/v1/*` | HTTP 认证挑战、设备管理、WS 票据、租约/迁移切主 | 透传 `Authorization` 请求头，关闭响应缓冲 |
| `/ws/v1/control` | WebSocket 控制面（消息转发、心跳、目录同步） | 透传 `Upgrade`/`Connection`，关闭缓冲，长连接超时 `>= 3600s` |
| `/ws/v1/bulk` | WebSocket 二进制流（图片、分块迁移包，单帧上限 8 MiB） | 同上，且 `client_max_body_size` / 请求缓冲关闭 |

### 监听与来源限制约定

- **同机代理（推荐）**：反向代理（Caddy / Nginx / 云面板本机网关）与 Coordinator 在同一台机器时，保持 `DEEPBOT_COORDINATOR_HOST=127.0.0.1` 仅监听本机环回，外部端口完全不暴露。
- **异机代理/独立网关**：若反代网关在另一台内网主机，首装时（或修改 `config/coordinator.env` 后重启）将 `DEEPBOT_COORDINATOR_HOST` 设为**明确内网 IP**（如 `10.0.0.10`，避免用 `0.0.0.0`），并在宿主机防火墙/安全组设置仅允许反代网关来源 IP 访问 `8787`。
- 反代配置模板见包内 `release/deploy/Caddyfile` 与 `release/deploy/nginx.conf.example`。配置好域名后可用外部机器执行 `curl -fsS https://<你的域名>/health` 验收。

---

## 六、代码修改后的发版、更新与失败恢复

### 1. 开发机重复构建新版本包

修改 `packages/coordinator` 后，在开发机仓库根目录执行：

```bash
# 先跑回归测试，再打出 linux-x64 + linux-arm64 双架构版本包与 SHA256SUMS
pnpm --filter @deepbot/coordinator typecheck && pnpm --filter @deepbot/coordinator test
pnpm --filter @deepbot/coordinator package -- --version 0.1.1
```

产物输出在 `dist/coordinator-release/0.1.1/`。

### 2. 服务端更新（保留配置、数据与上一版本）

将新版本 `.tar.gz` 与 `SHA256SUMS` 上传到服务器 `~/upload`，执行：

```bash
cd ~/upload
sha256sum -c SHA256SUMS --ignore-missing
tar -xzf deepbot-coordinator-0.1.1-linux-x64.tar.gz
cd deepbot-coordinator-0.1.1-linux-x64
./deploy.sh upgrade
```

`upgrade` 严格按以下顺序执行：
1. 在停旧服务**之前**先校验新包架构、glibc 与新包 `node` / CLI 可启动性；
2. 优雅停止旧服务（`SIGTERM` 等待 SQLite WAL 收尾）；
3. 自动调用 SQLite 在线备份 API 备份 `data/coordinator.sqlite` 到 `backups/`，并对备份文件校验 `PRAGMA integrity_check = ok`、`foreign_key_check = 0` 与 SHA-256（备份失败直接中止更新并拉起旧版本）；
4. 保留 `config/coordinator.env` 与 `data/coordinator.sqlite` 不动，将 `previous` 指向旧版、`current` 切向新版；
5. 启动新版并核验 `/health` 中的 `releaseVersion == 0.1.1`。

### 3. 失败处理与回退原则（绝不自动回滚陈旧租约库）

- **升级失败自动回退**：若新版启动失败或健康检查不通过，`deploy.sh upgrade` 会停止失败进程、打印日志尾部，并**自动将 `current` 软链回退到上一版本程序**、校验现行数据库完整性后重新拉起上一版本，同时保留 `backups/` 下的升级前备份并退出非零状态码。
- **手工回退程序版本**：若新版运行后发现业务异常，执行：
  ```bash
  ~/deepbot-coordinator/bin/coordctl rollback
  ```
- **为什么严禁自动回滚陈旧的权威租约数据库？**
  Coordinator 的 `bot_leases`（`homeHostId`、`ownerEpoch`）与 `migrations` 表是全网唯一单主权威状态。若发生过切主或设备撤销后自动将数据库覆盖回旧备份，`ownerEpoch` 会倒退，重连客户端会遇到双主脑裂或错误解冻风险。因此**程序代码可自动或手工回退，数据库永远保持最新**。
- **极端情况：磁盘/文件损坏时的人工灾难恢复**：
  1. 先确认服务已停止：`~/deepbot-coordinator/bin/coordctl stop`
  2. 核对并验证目标备份完整性：
     ```bash
     cd ~/deepbot-coordinator/backups
     sha256sum -c <备份文件>.sqlite.sha256
     ~/deepbot-coordinator/bin/coordctl verify-db --db ~/deepbot-coordinator/backups/<备份文件>.sqlite
     ```
  3. 先把损坏的现行库移走留证（不要直接删除）：`mv ~/deepbot-coordinator/data/coordinator.sqlite{,.corrupt.$(date +%s)}`（及对应 `-wal`/`-shm`）；
  4. **确认备份后没有新发生的 Bot 切主或设备撤销**后，再复制恢复并设 `chmod 600`，启动后让各台 DeepBot 客户端联网重新核验租约；若备份期间有设备被撤销或发生过切主，须重新撤销异常设备并在权威机核对。
