# 本机 Linux DeepBot 升级安装至 1.1.0 与旧版清理验证记录

- 时间与时区：2026-11-28 18:20 – 18:24 PST（`2026-11-29T02:20:25Z` – `2026-11-29T02:23:39Z`）
- 验证人：agent（T3 派工执行，接续已验收三端打包交付物）
- 目标/触发条件：按用户确认（「linux，你去帮我更新安装下吧」「是的，旧版本就删除了」），将本机 Linux DeepBot 从实际在用的旧安装切换至 `/home/swj/.local/opt/DeepBot/1.1.0`，更新桌面启动器并重启应用，验证真实 Bot 数据可读与 T3 重连后，仅删除被本次替换的那一个旧安装目录。
- 安装包来源：`/home/swj/.local/share/deepbot-deliveries/release-1.1.0-20261128-172203/DeepBot-1.1.0-linux-x64.tar.gz`，SHA-256 `b040b93627485897de2b9241df71867401b5f33925dfd81cae644e8e37aceffd`（见 [172203-three-platform-package/report.md](../172203-three-platform-package/report.md)）。
- 环境：`Linux 7.0.0-43-generic x86_64`、`nsh 0.4.0 (e626a8d)`、内置 Node `v26.13.1`、Wayland 会话（`DISPLAY=:0`、`WAYLAND_DISPLAY=wayland-0`、`XDG_SESSION_TYPE=wayland`）。
- 数据：本机生产数据目录 `/home/swj/.deepbot`（切换期间只读校验 SQLite inode 与内容，未创建额外数据备份或启动器备份）。
- 参照：[package.md](../../../../.agents/skills/playbooks/package.md)、[release.md](../../../../docs/release.md)、[runtime.md](../../../../references/features/runtime.md)。
- 总结论：**切换安装、启动器校验、1.1.0 实际运行、真实 Bot 数据可读、T3 重连及仅删除被替换旧版本均已通过验证**（本机交互点击/截屏与重复源码全检见「未验证项」）。

## 切换前基线

完整基线见 [pre-switch.json](artifacts/pre-switch.json)，旧版启动器回退副本见 [desktop-entry-before.desktop](artifacts/desktop-entry-before.desktop)，切换前磁盘状态见 [env-doctor-before.json](artifacts/env-doctor-before.json)。

| 检查项 | 切换前实际结果 |
| --- | --- |
| 在用 systemd 单元 | `deepbot-desktop-switch-20261128053340.service`（`active`） |
| 在用旧安装目录 | `/home/swj/.local/opt/DeepBot/1.0.0-20261128.044257` |
| 旧版进程 | Desktop PID `351201`（`.../1.0.0-20261128.044257/native/DeepBot`）；Agent PID `351214`（`.../runtime/node .../agent/src/main.ts`） |
| 旧版桌面启动器 | `/home/swj/.local/share/applications/com.example.deepbot.desktop`：`Exec="/home/swj/.local/opt/DeepBot/1.0.0-20261128.044257/deepbot"`、`Icon=/home/swj/.local/opt/DeepBot/1.0.0-20261128.044257/deepbot.png` |
| 真实 SQLite 数据库 | `/home/swj/.deepbot/session.sqlite`，inode `43687897`，大小 `149,921,792 B`，`PRAGMA quick_check = ok` |
| 账本与 Bot 数量 | `document_revisions` 最新 `seq = 6954175`，账本 `ledger.seq = 47096`，共 `6` 个真实 Bot；无运行中的前台 `pi.generation` / `pi.tool` 任务 |
| `~/.deepbot/backups/` | 空（0 项） |

## 停旧、安装 1.1.0 与启动器切换

1. 使用 `systemctl --user stop deepbot-desktop-switch-20261128053340.service` 优雅停止旧版 DeepBot：PID `351201` 与 `351214` 正常退出，`/home/swj/.deepbot/agent.lock` 被释放移除，`/proc` 扫描确认 0 个进程引用 `/home/swj/.local/opt/DeepBot/`。
   - 过程记录：首次脚本中的 `pgrep -f` 因匹配到 `bash -c` 命令行自身触发超时；改为扫描 `/proc/<pid>/{exe,cwd}` 后核实旧进程已彻底退出。
2. 临时解包至 `/var/tmp/deepbot-install-1.1.0.*` 后运行包内官方 `install.sh`（退出码 `0`，日志见 [install.log](logs/install.log)）：
   - 输出：`Installed DeepBot 1.1.0 at /home/swj/.local/opt/DeepBot/1.1.0`
   - 安装后删除 `/var/tmp/deepbot-install-1.1.0.*` 临时目录。
3. 核对 `/home/swj/.local/opt/DeepBot/1.1.0` 产物与共享库：
   - `deepbot-runtime/build-info.json`：`version = "1.1.0"`、`commit = "4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa"`、`target = "linux-x64"`、`nsh = "nsh 0.4.0 (e626a8d)"`、`node = "26.13.1"`。
   - `nsh/app.json`：`{"name":"DeepBot","id":"com.example.deepbot","version":"1.1.0","appearance":"light"}`。
   - `ldd /home/swj/.local/opt/DeepBot/1.1.0/DeepBot`：0 个 `not found`（见 [ldd-1.1.0.log](logs/ldd-1.1.0.log)）。
4. 校验桌面启动器（副本见 [desktop-entry-after.desktop](artifacts/desktop-entry-after.desktop)）：
   - `Exec="/home/swj/.local/opt/DeepBot/1.1.0/DeepBot"`
   - `Icon=/home/swj/.local/opt/DeepBot/1.1.0/com.example.deepbot.png`
   - `desktop-file-validate` 与 `update-desktop-database` 均以退出码 `0` 通过。

## 重启后实测验收（1.1.0 运行、数据可读与 T3 重连）

通过 `systemd-run --user --unit=deepbot-desktop-switch-20261128182025`（不传入任何 `DEEPBOT_*` / `NSH_*` / `NODE_*` 覆盖变量，继承图形会话环境）启动 `/home/swj/.local/opt/DeepBot/1.1.0/DeepBot`。完整验证数据见 [post-switch-verification.json](artifacts/post-switch-verification.json)，单元日志见 [systemd-new-unit.log](logs/systemd-new-unit.log)。

| 验证维度 | 预期 | 实际结果 | 结论 |
| --- | --- | --- | --- |
| 新版桌面与 sidecar 进程 | 由 `1.1.0` 桌面拉起同目录内置 Node 与 Agent | 单元 `deepbot-desktop-switch-20261128182025.service` 为 `active`；Desktop PID `3205415`（exe `/home/swj/.local/opt/DeepBot/1.1.0/DeepBot`）；Agent PID `3205429`（PPID `3205415`，exe `.../1.1.0/deepbot-runtime/node`，cmdline 含 `.../1.1.0/deepbot-runtime/agent/src/main.ts`，cwd `.../1.1.0/deepbot-runtime/agent`）；`agent.lock` 为 `3205429` | 通过 |
| 单元运行日志 | 无 `fatal`、`storage_failed` 或模块错误 | `journalctl --user` 仅记录 unit 启动与常规 GTK `GSK_RENDERER` 提示，0 条异常错误 | 通过 |
| 真实 Bot 数据可读 | 沿用原 SQLite，不丢数据、无额外备份 | `/home/swj/.deepbot/session.sqlite` inode 保持 `43687897`、`PRAGMA quick_check = ok`；账本推进至 `docRevSeq = 6954749` / `ledger.seq = 47108`；全部 6 个真实 Bot（`小黄（电脑管理）`、`小新（AI工作台）`、`小器（DeepBot）`、`小Seek（Dsh 笔记开发）`、`小神`、`小水（水产项目）`）及当前派工 `work:tool:40148`（`open`）/ `assignment:tool:40148:assignment`（`running`）均可读；`~/.deepbot/backups/` 仍为空 | 通过 |
| T3 重连与派工接续 | `t3code` 可用且建立活跃回环 TCP 连接 | 账本 `connectors` 中 `t3code` 为 `available: true`、`tools: 59`、`localPort: "13773"`、`approvalAvailable: true`、`grantedMode: "full-access"`、`dispatch.reattach: true`；`ss -tnp` 实测 PID `3205429` 持有 `5` 条到 `127.0.0.1:13773` 的 `ESTAB` 连接及 `1` 条到协调服务 `198.18.0.24:9082` 的 `ESTAB` 连接；任务 `40149`（`assignment:tool:40148:assignment`）保持 `sleeping` / `phase: "poll"`，重启后 0 条 `poll-error` / `blocked` / `failed` 汇报 | 通过 |
| 20 秒连续稳定性 | `t+0s` / `t+10s` / `t+20s` 持续稳定 | 3 次采样中 Desktop `3205415` 与 Agent `3205429` 持续存活、`agent.lock = 3205429`、T3 `127.0.0.1:13773` 保持 `5` 条 `ESTAB`、新增 `fatalErrorCount = 0` | 通过 |

## 删除旧版本与保留项审计

在以上全部检查通过且扫描 `/proc/[0-9]*/{exe,cwd,maps}` 确认 0 个进程引用 `/home/swj/.local/opt/DeepBot/1.0.0-20261128.044257` 后，仅删除该被替换的旧安装目录。完整审计见 [post-delete-audit.json](artifacts/post-delete-audit.json)，最终 `env doctor` 见 [env-doctor-after.json](artifacts/env-doctor-after.json)。

- **已删除（仅此一项）**：`/home/swj/.local/opt/DeepBot/1.0.0-20261128.044257`（以及安装时使用的 `/var/tmp/deepbot-install-1.1.0.*` 临时解包目录）。
- **已保留**：
  - `/home/swj/.local/opt/DeepBot/` 下其余条目：`.install.lock`、`1.0.0-20261126.221609`、`1.0.0-20261127.063500`、`1.1.0`、`launcher.sxkYMV1k.desktop`。
  - 交付归档 `/home/swj/.local/share/deepbot-deliveries/release-1.1.0-20261128-172203/` 全部文件，且复算 `DeepBot-1.1.0-linux-x64.tar.gz` SHA-256 仍为 `b040b93627485897de2b9241df71867401b5f33925dfd81cae644e8e37aceffd`。
  - 全部 `/home/swj/.deepbot/` 数据、配置与子目录（`session.sqlite` inode `43687897` 且 `quick_check = ok`、`models.json`、`connectors.json`、`account.json`、`host-identity.json`、`placement-state.json`、`bots/`、`chat-images/`、`shared/`、`connectors/`、`backups/` 仍为 `[]`）。
- **删后在跑复核**：Desktop PID `3205415` 与 Agent PID `3205429` 仍存活，PID `3205429` 到 `127.0.0.1:13773`（`5` 条）与 `198.18.0.24:9082`（`1` 条）的 `ESTAB` 连接保持正常；`verify env doctor` 无 `disk.nextAction`（`dist` 与 `backups` 均为空）。

## 未验证项

- **本机真实桌面窗口的交互点击与截图**：为避免干扰用户当前图形会话，未在真实桌面窗口执行自动点击或抓图；图形界面交互与原生渲染已由同包的打包交付报告 [172203-three-platform-package/report.md](../172203-three-platform-package/report.md) 与隔离 `verify` 场景覆盖。
- **本轮未重跑代码静态检查/单元测试**：本次仅执行包安装、启动器切换与本机运行验证，未修改仓库源码；同源打包前的 `verify check` 10/10 记录见上述打包报告。
