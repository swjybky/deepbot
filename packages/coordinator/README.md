# `@deepbot/coordinator` — 多机协同与单主机租约协调服务

独立的 Node.js / TypeScript 协调与按需加密中继服务，用于多台 DeepBot 桌面实例在异网环境下的：

1. **最简同账号登录与设备私钥挑战认证**：支持通过 CLI **显式预置账号**或**一次性邀请码**注册登录，使用标准 `scrypt` 口令哈希与随机 `deviceToken`（服务端仅保存 SHA-256 哈希，支持单设备即时撤销并踢断活跃连接）。设备注册、首次登录与复登必须先向 `POST /api/v1/auth/challenge` 获取绑定 `accountId`、`email`、`hostId`、`deviceId`、`label`、`platform`、`signPubKey`、`boxPubKey`、`pubKeyFingerprint` 的一次性短时（默认 `60 s`）挑战，并用注册 Ed25519 签名私钥签名后提交；已注册 `hostId` 拒绝更换 `signPubKey`、`boxPubKey`、`pubKeyFingerprint` 或 `deviceId`（防仅凭公开字段替钥或重放冒充）。
2. **双通道出站中继**：
   - `/ws/v1/control`：交互消息、增量事件、心跳、目录同步、派工确认与迁移协调（256 KiB 帧上限，不被大图或迁移包阻塞）。
   - `/ws/v1/bulk`：按需图片二进制流、分块迁移包，支持服务端高水位暂停与端到端窗口信用背压。
3. **零明文持久化边界**：SQLite（`node:sqlite` WAL 单主）仅存 `accounts`、`invites`、`devices`、`device_sessions`、`bot_leases`、`migrations`、`auth_challenges` 七张元数据表；**严禁持久化聊天正文、图片附件、工作区文件或模型/连接器密钥**。
4. **权威租约与原子 CAS**：单事务 `BEGIN IMMEDIATE` 裁决冻结（`FROZEN`）、原子切换（`COMMITTED` + `ownerEpoch++`）与原子撤销（`ABORTED`），终态互斥且拒绝离线强迁（`409 OFFLINE_FORCE_TAKEOVER_FORBIDDEN`）。

## 运行方式（本机或个人服务器）

### 1. 安装依赖与类型检查

```bash
pnpm install --offline
pnpm --filter @deepbot/coordinator typecheck
```

### 2. 预置账号或生成邀请码

默认开启单账号模式（`DEEPBOT_COORDINATOR_SINGLE_ACCOUNT=1`）。

```bash
# 方式 A：直接预置唯一账号（推荐自部署）
pnpm --filter @deepbot/coordinator provision -- \
  --db /var/lib/deepbot-coordinator/coordinator.sqlite \
  --email me@example.com \
  --password 'your-strong-password'

# 方式 B：生成一次性注册邀请码（给首个登录端注册使用）
pnpm --filter @deepbot/coordinator create-invite -- \
  --db /var/lib/deepbot-coordinator/coordinator.sqlite \
  --email me@example.com
```

### 3. 启动协调服务（建议配合 Caddy 配自动 TLS）

```bash
DEEPBOT_COORDINATOR_DB=/var/lib/deepbot-coordinator/coordinator.sqlite \
DEEPBOT_COORDINATOR_HOST=127.0.0.1 \
DEEPBOT_COORDINATOR_PORT=8787 \
pnpm --filter @deepbot/coordinator start
```

反向代理可参考 [`deploy/Caddyfile`](deploy/Caddyfile) 与 [`deploy/nginx.conf.example`](deploy/nginx.conf.example) 将 `https://<域名>`（含 WSS）反代至 `127.0.0.1:8787`。客户端对非回环地址强制要求 `https://` / `wss://`。

## 堡垒机离线部署与版本化更新

面向无 Git、无 Node/pnpm、无公网依赖下载能力的目标 Linux 服务器，完整操作说明见 [`DEPLOY.md`](DEPLOY.md)：

- **开发机打包**（输出版本化 `linux-x64` / `linux-arm64` `.tar.gz`、`SHA256SUMS`、`build-manifest.json`）：
  ```bash
  pnpm --filter @deepbot/coordinator package -- --version 0.1.0
  ```
- **目标机运维 CLI（无需系统 Node/sqlite3/curl）**：支持 `deploy.sh preflight|install|upgrade` 与 `coordctl status|health|create-invite|provision|backup|verify-db|rollback|render-systemd`。
- **宿主机 `glibc < 2.28` 的离线 Docker `linux/amd64` 方案**（操作说明见 [`DEPLOY-DOCKER.md`](DEPLOY-DOCKER.md)）：
  ```bash
  pnpm --filter @deepbot/coordinator package:docker -- --version 0.1.0
  ```

## 验证与性能压测

```bash
pnpm --filter @deepbot/coordinator test        # Coordinator 单元/安全 + 双隔离实例端到端 + 故障恢复矩阵
pnpm --filter @deepbot/coordinator bench:relay # 近端 vs 模拟公网 RTT/限速并发大包性能对照
```

## 设备恢复、旧快照支持边界与持久信任边界

### 支持的恢复路径
1. **进程重启 / 崩溃恢复**：冷启动时可迁移 Bot 进入 `PENDING_LEASE_VERIFY`，连上 Coordinator 后核验 `(homeHostId, ownerEpoch)` 放行或自动 `FENCED_OUT`。
2. **断网冷启动与重连恢复**：协调服务不可达时，可迁移 Bot 锁定为只读 `OFFLINE_UNVERIFIED_LOCKED` 并提示联网后点击「重新核验」（或等待自动重连恢复）；未注册仅本机 Bot（`migratable=false`）在断网下仍可 100% 离线使用，但协调层拒绝其迁移。
3. **提交结果未知 / 协调器不可达重启恢复**：原机进入 `migrating_out` 时同时落盘 `<dataDir>/placement-state.json` 与数据目录外的单调守卫 `hostGuard`。在结果未确认前崩溃或重启一律保持冻结（`FROZEN_MIGRATING`），绝不凭本地超时解冻；仅当 Coordinator 原子置为 `ABORTED` 且仍归原机时才解冻，若查得 `ALREADY_COMMITTED` 则自动收敛封存并清出本机活跃副本。
4. **`<dataDir>` 备份回滚 / 旧快照防御**：
   - **数据目录回滚到注册前、晋升前、改标 `migratable=false` 或迁出前快照**：`hostGuard` 位于 `<dataDir>` 之外（未设 `DEEPBOT_DATA_DIR` 时在 `$XDG_STATE_HOME/deepbot/host-guard.json`），冷启动合并检测后立即阻止其以「仅本机模式」或旧主权离线运行，重连 Coordinator 后立即 `FENCED_OUT`。
   - **全盘 / VM 快照回滚（出生即可迁移 Bot）**：已登录新建或经 `bot.promote` 晋升的 Bot 使用全新全局唯一 `botId` 且出生即带 `migratable=true`（晋升旧 `oldBotId` 封存并记录为被取代）；因此全盘快照不会持有新 `botId` 的未注册副本，离线冷启即被 Cold-Boot Gate 拦截，联网即 `FENCED_OUT`。
5. **正常退出复登与换机 / 重装恢复、设备撤销**：同机退出或重启复登须持有原设备 `host-identity.json` 中的 `signPrivKey` 对挑战签名（`label`/`platform` 可随设备恢复更新，身份公钥与 `deviceId` 保持不可变）；若设备失联、密钥损坏或已撤销，须由新设备（生成全新 `hostId` 与密钥对）重新登录注册，并在设置页「账号与多机同步」撤销失联旧设备，Coordinator 立即吊销其令牌、清除在途未消费挑战并踢断活跃连接。

### 不支持的边界
- 不支持用**未实现单主机冷启动门槛的旧版本 DeepBot 二进制**打开已接入多机的 `<dataDir>`。
- MVP **严禁离线强迁**：若某 Bot 唯一宿主机永久损毁且离线，因 Coordinator 不保存聊天正文与工作区，MVP 不支持单边抢占租约。

### 所依赖的持久信任边界
1. **Coordinator 单主 SQLite 的原子持久性**（权威租约、冻结收据、CAS 终态互斥与不可变 `migratable` 登记）。
2. **本机操作系统文件系统上独立于 `<dataDir>` 的 `hostGuard` 文件持久性**（防 `<dataDir>` 目录级备份回滚或手动改写本地标志）。
3. **不可变 `botId` 可迁移谱系**（绝不原地把已存在未注册 `botId` 翻转为可迁移；防全盘/VM 级回滚至晋升前）。
4. **所有接入节点运行支持冷启动归属核验门槛的 DeepBot 版本**。
