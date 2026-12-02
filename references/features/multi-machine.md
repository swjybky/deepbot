# 同账号设备与远端 Bot

## 1. 功能说明

两台电脑用同一账号完成设备绑定后，各自在侧栏显示对方原宿主上的 Bot。目录包含名称、头像、身份、运行件数、已完成总件数与最近 50 件完成事项的归属端 ID 和时间。旧端缺完成字段时仍可浏览和聊天，只不显示该 Bot 的完成概览。消息正文、附件和资料按用途分别读取。旧账本的 Bot ID 留在原机，远端投影用宿主限定旧编号，会话和图片请求都路由回原宿主。已有迁移谱系继续使用租约、权威宿主和 epoch 核验。

## 2. 用户路径

1. 侧栏底部打开「我的设置 → 电脑」，输入协调服务地址、邮箱和口令，点「登录并连接」。双方登录后，在「已绑定设备」查看对端名称和状态。Android 使用同一账号挑战、设备目录和中继票据，登录后的手机也出现在该列表。手机上的操作见 [Android 同账号设备](android.md)。
2. 侧栏只给远端 Bot 显示小电脑图标，悬浮在图标上可查看所属电脑的名字。本机 Bot 没有电脑标记。对端设备行的「显示这台电脑的 Bot」开关默认打开。关闭后该设备的 Bot 从本机侧栏消失，重新打开即可查看。本机按服务、账号和设备持久保存，其他电脑的设置和 Bot 归属独立。
3. 点选远端 Bot，打开时取最近十条，上方「加载更多」每次按游标取最多十条。没有更早记录时按钮收起。窗口内的新消息通过所选会话订阅送达。切换远端 Bot 或短暂离线不会清空仍在缓存期内的会话；重新连接后核对目录和所选会话，再恢复订阅。缩略图保留原加密图片通道。文件查看按目录的 previewVersion:1 协商：预览控制消息绑定本轮请求，数据独立使用加密 bulk/preview 通道、64 KiB 分块、四块写后额度。归属机复核 Bot/epoch、具体引用、权限与文件版本，接收端增量校验长度及 SHA-256 后才交付。旧端仍可看原有小图/面板，不会回退到远程系统打开。
4. 所属电脑离线时会话只读。已存在迁移记录仍由后端恢复和核验。

## 3. 前后端对应

- **覆盖** 接口 `account.login`、`account.logout`、`host.rename`、`host.revoke`、`bot.promote`、`bot.migrate`、`bot.migrate.cancel`、`bot.reverify`

| 层 | 位置 |
| --- | --- |
| 设备设置与侧栏 | [ComputerSettings.tsx](../../apps/desktop/ui/features/settings/sections/ComputerSettings.tsx)、[Sidebar.tsx](../../apps/desktop/ui/features/sidebar/Sidebar.tsx) |
| 只读横幅、输入框锁定与分离目录 | [ChatPane.tsx](../../apps/desktop/ui/features/chat/ChatPane.tsx)、[Composer.tsx](../../apps/desktop/ui/features/chat/Composer.tsx)、[BotConfiguration.tsx](../../apps/desktop/ui/features/bot-info/BotConfiguration.tsx)、[BotInfoPanel.tsx](../../apps/desktop/ui/features/bot-info/BotInfoPanel.tsx) |
| 前端状态与动作 | [state/bots.ts](../../apps/desktop/ui/state/bots.ts)、[state/ui.ts](../../apps/desktop/ui/state/ui.ts)、[state/types.ts](../../apps/desktop/ui/state/types.ts) |
| Sidecar 多机协调与端到端加密 | [manager.ts](../../packages/agent/src/multihost/manager.ts)、[relay-client.ts](../../packages/agent/src/multihost/relay-client.ts)、[crypto.ts](../../packages/agent/src/multihost/crypto.ts)、[identity.ts](../../packages/agent/src/multihost/identity.ts)、[bundle.ts](../../packages/agent/src/multihost/bundle.ts) |
| Sidecar 状态与导入导出/封存 | [app.ts](../../packages/agent/src/runtime/app.ts)（`exportBotBundle`、`activateStagedBot`、`archiveAndEvictBot`、`promoteLocalBot`、`syncLocalBotsMetadata`）与 [data-directory.ts](../../packages/agent/src/runtime/data-directory.ts) |
| 协调服务（Coordinator） | [server.ts](../../packages/coordinator/src/server.ts)、[auth.ts](../../packages/coordinator/src/auth.ts)、[leases.ts](../../packages/coordinator/src/leases.ts)、[db.ts](../../packages/coordinator/src/db.ts)、[cli.ts](../../packages/coordinator/src/cli.ts) |
| 反向代理与离线打包部署 | [deploy/Caddyfile](../../packages/coordinator/deploy/Caddyfile)、[deploy/nginx.conf.example](../../packages/coordinator/deploy/nginx.conf.example)、[deploy/Dockerfile](../../packages/coordinator/deploy/Dockerfile)、[DEPLOY.md](../../packages/coordinator/DEPLOY.md)、[DEPLOY-DOCKER.md](../../packages/coordinator/DEPLOY-DOCKER.md)、[package.mjs](../../scripts/coordinator/package.mjs)、[package-docker.mjs](../../scripts/coordinator/package-docker.mjs)、[deploy.sh](../../scripts/coordinator/deploy.sh)、[deploy-docker.sh](../../scripts/coordinator/deploy-docker.sh)、[coordctl.sh](../../scripts/coordinator/coordctl.sh)、[coordctl-docker.sh](../../scripts/coordinator/coordctl-docker.sh) |

## 4. 服务启动与 verify 驱动

### 协调服务运行说明

```bash
# 1. 在服务器预置单账号（scrypt 加盐哈希存储）
pnpm --filter @deepbot/coordinator provision \
  --db /var/lib/deepbot-coordinator/coordinator.sqlite \
  --email you@example.com \
  --password 'your-strong-password'

# 或签发一次性注册邀请码（单账号模式下仅首次建号前可签发）
pnpm --filter @deepbot/coordinator create-invite \
  --db /var/lib/deepbot-coordinator/coordinator.sqlite \
  --email you@example.com

# 2. 启动 HTTP/WSS 协调服务（生产前面挂 Caddy/Nginx 自动 TLS，详见 packages/coordinator/DEPLOY.md）
pnpm --filter @deepbot/coordinator start \
  --db /var/lib/deepbot-coordinator/coordinator.sqlite \
  --host 127.0.0.1 \
  --port 8787

# 3. 堡垒机离线部署打包（开发机生成 linux-x64 / linux-arm64 版本化 tar.gz）
pnpm --filter @deepbot/coordinator package -- --version 0.1.0

# 4. 旧宿主 glibc < 2.28 的离线 Docker 镜像打包（linux/amd64，详见 DEPLOY-DOCKER.md）
pnpm --filter @deepbot/coordinator package:docker -- --version 0.1.0
```

### 自动化与原生 verify CLI

```bash
# Coordinator 单元测试 + 双隔离端到端 + 失败与恢复矩阵
pnpm --filter @deepbot/coordinator typecheck && pnpm --filter @deepbot/coordinator test

# WAN（80ms RTT / 2 MiB/s）与本地基准对照
pnpm --filter @deepbot/coordinator bench:relay -- --out /tmp/deepbot-bench.json

# Agent 多机单测与全局静态规则 / 地图检查
pnpm --filter @deepbot/agent typecheck && pnpm --filter @deepbot/agent test
nsh check apps/desktop && pnpm test:ui
node scripts/check-feature-map.mjs && node scripts/check-rules.mjs

# 隔离原生桌面 UI 验证
R=$(pnpm --silent verify env start | node -pe 'JSON.parse(require("fs").readFileSync(0)).runId')
pnpm --silent verify ui run multi-machine --target native --run "$R"
pnpm --silent verify ui run peer-directory --target native --run "$R"
pnpm --silent verify ui run account-form-refresh --target native --run "$R"
pnpm --silent verify env stop --run "$R"
```

[`peer-directory`](../../tools/control/scenarios/peer-directory.json) 使用独立账本、合成账号及环回协调服务验证设备开关、同编号旧 Bot、聊天分页、仅点开远端 Bot 与加载历史保持侧栏顺序，以及两端 Bot 真实回复后在侧栏上移。[`multi-machine`](../../tools/control/scenarios/multi-machine.json) 覆盖登录失败反馈。[`account-form-refresh`](../../tools/control/scenarios/account-form-refresh.json) 在后台事项更新后继续向当前焦点键入，同时核对本机名称和协调服务地址。

`ComputerSettings` 用登录布尔值控制账号表单与设备列表的挂载。收到同一登录状态的新快照时应原地更新显示。排查焦点回跳时，先用 `nsh test --target linux --trace` 核对输入节点是否被重建，再比对当前焦点和滚动位置。

新版用 `directory.sync.req` 探测轻量目录，旧版会忽略该请求。对旧端已主动送达的窗口在本机按十条翻页，更早历史和写操作提示更新；新版不会用旧请求向旧端索取可能超限的快照。支持分块的设备在目录请求或响应中协商能力，以最终 UTF-8 字节数检查每个加密帧。旧端只能展示其版本支持的 Bot 类型，超过其单帧能力时需要更新旧端。

已登录时若首次取票失败或控制通道中断，Agent 按 350 毫秒起、最长 8 秒的间隔自动重连。控制与 bulk 握手等待上限均为 6 秒。已连接时每 15 秒检查心跳，控制通道距上次 pong 满 45 秒会重建控制通道并同步断开旧 bulk 连接；空闲或静默的 bulk 通道每 15 秒探测心跳、距上次 pong 满 45 秒自动清理，使后续图片、文件预览或迁移按需重建新 bulk 连接，且控制断线时立即使在途远端图片请求失败并清理分块缓冲。服务明确判定设备凭证失效时停止重试，提示重新登录。

电脑设置显示本机中继的重连状态。设备已在线、目录尚未送达时，设备行显示「正在同步 Bot 目录」。同一账号、宿主和通道有新旧连接重叠时，Coordinator 把控制定向转发、控制差错回执（`sendControlToHost`）和 bulk 流量交给最新的已打开连接，且旧重叠控制连接关闭时仅当同账号已无活跃控制连接才将设备标为离线。已选远端聊天在目录恢复后重新订阅。查看端按归属电脑与会话保留最近窗口（每台最多 8 个，离开 5 分钟失效）；新窗口与旧窗口相交时保留已翻的历史，不相交时清掉旧分页，避免中间缺页。首屏读取出错后点「重试加载」会重读最近窗口，历史翻页失败则重试原分页。前后端通过可选的本机快照字段 `account.reconnecting` 传递重连状态（旧快照缺省按未重连处理），原有目录版本、分块协商和按账号限定的缓存继续使用。

**目录与会话增量同步 v1**：查看端在 `directory.sync.req` 发送 `syncVersion: 1`。支持的归属端在响应确认版本，并用目录签名确认重连时是否需要回全量；签名相同回复 `directory.unchanged`。归属端按完整消息、本页提问卡、分页游标与归属信息规范化后计算 SHA-256 窗口摘要；查看端只回送最后收到且未被增量作废的摘要。摘要相同回复 `mode: "unchanged"`，不带消息体，运行状态仍现取现发。摘要不同或缺失时回有限窗口。先登记订阅再读取，同一次读取的 seq 用于丢弃重叠增量，后续按 ordinal 应用；它不是断线续传游标。协议未增加磁盘缓存或逐事件重放。不协商的旧请求仍回原始字段，旧电脑忽略扩展键；混用版本不迁移账号、草稿或账本。授权、active 租约和 epoch 按原边界复核，撤销或变更归属不复用旧窗口。

排查「连接已断开」时先区分本机 Agent 的退出提示、控制连接关闭时被中断的请求、以及按需使用的 bulk 通道。核对控制连接的建立时间、设备最近活动、设备显示开关和目录到达时间。验证聊天恢复时，在保持选中会话的前提下核对最新窗口和后续增量。

## 5. 恢复路径、旧快照支持边界与持久信任边界

| 路径/故障 | 本机表现 | 支持的恢复动作 | 结果保证 |
| --- | --- | --- | --- |
| **R1**：同机原路径重启，Coordinator 在线 | `PENDING_LEASE_VERIFY` → 核验租约 | 自动对账或点击「重新核验」 | 仅当前权威宿主解除锁定，旧副本自动封存清除 |
| **R2**：Coordinator 短时不可达 / 重启冷启动 | `offline_unverified` 只读 | 联网重连或点击「重新核验」 | 联网前不执行任何新对话/派工；仅本机从未登录过 `migratable:false` 且无异常记录时允许离线运行 |
| **R3**：迁移提交结果未知（`CUTOVER_UNKNOWN` / ACK 丢失） | 原机持久 `BOT_FROZEN_MIGRATING` | 点「中止并核验」或重连对账 | 协调服务确认 `ABORTED` 且仍归原机才解冻；若 `ALREADY_COMMITTED` 原机必须归档驱逐 |
| **R4**：仅恢复 `<dataDir>` 旧快照（登录前/升级前/冻结前/篡改 `migratable:false`） | `hostGuard` 检出回滚 | 必须联网向 Coordinator 对账或重新绑定 | 不允许离线运行；被替代的 `oldBotId`（`promotedSourceBots`）离线即判 `BOT_FENCED_OUT` |
| **R5**：已退回旧快照并发现本机副本已被迁移 | `fenced_out` 锁定并清除活跃副本 | 侧边栏保留远端视图继续指挥目标机 | 不会回退复活或覆盖目标机新历史 |
| **R6**：迁移过程中源机活跃副本清出后（允许 0 个本地 Bot） | `localBootstrapped: true` 且无本地 Bot | 侧边栏通过远端视图操作或新建本地 Bot | 不再触发冷启动自动重建默认的旧「小菜」，主管保留远端成员 ID |
| **R7**：同机退出 / 凭证失效后合法复登，或撤销失联旧设备重装恢复 | 退出期间可迁移 Bot 进入只读锁 | 原设备凭注册 `signPrivKey` 完成新挑战签名复登；已撤销设备拦截复登，需新建身份重装登录 | 拒绝仅有公开材料的重放/替钥尝试，合法设备无损恢复租约与通信 |

- **不支持的场景**：离线强迁（Coordination 不可达或原机未停稳时禁止目标机单方面接管）；将本地未登录/旧快照复制为第二份同时在线双跑；未联网状态下篡改或降级已接入账号的机器状态。
- **持久信任边界（Persistent Trust Boundary）**：
  - `<dataDir>` 之外、按主机维护的外部单调状态日志 `<hostGuard>`（默认随用户本地配置目录存放，可用 `DEEPBOT_HOST_GUARD_DIR` 隔离指定）记录是否曾接入多机账号、已提升的 `promotedSourceBots`、见过的所有可迁移谱系及最高 `maxEpochSeen`。只要 `<dataDir>` 单独被 Time Machine / rsync / 虚拟机快照回滚，`<hostGuard>` 都能在**完全断网**的情况下阻止旧快照冒充「从未登录的仅本机 Bot」离线双跑。
  - 若**整盘快照回滚（连同 `<hostGuard>` 一起抹回更早时间点）**：本机若仍残留该谱系的 `migratable: true` 与账本记录，断网重启会因强制线上核验（fail-closed）而进入只读锁定；但若连 `<hostGuard>` 也被回滚到了首次接入账号**之前**且该 `oldBotId` 当时是未迁移普通 Bot，则协调服务离线期间任何仅依赖本机磁盘的机制在理论上都无法阻止（必须在连网后才能由 `hostId` 历史和设备目录/吊销重建信任）；生产环境建议重装或整盘回滚后通过撤销旧设备并签发新设备身份恢复。
