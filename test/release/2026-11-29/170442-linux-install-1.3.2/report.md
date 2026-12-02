# 本机 Linux DeepBot 1.3.2 安装、启动器切换与隔离启动验收记录

- 时间与时区：2026-11-29 17:04 – 17:07 PST（`-08:00`）
- 验证人：Agent（主工作树 `/home/swj/project/deepbot`）
- 目标/触发条件：由 Bot「小器（DeepBot）」按用户已确认范围派发（`assignment:tool:42521:assignment`）：使用 `/ccs-mode`，将本机 `/home/swj/.local/opt/DeepBot/` 安装从 `1.1.1` 升级到已验收安装包 `DeepBot-1.3.2-linux-x64.tar.gz`（SHA-256 `605617ee8f303c5a1a264f066ace810fc661f2b5efabef681635d88f4118a64f`），更新并校验正式启动入口，验证 `1.3.2` 启动，同时保留旧版本、现有数据与配置并确保运行连续性。
- 代码与安装包：
  - 未修改仓库源码（当前工作树沿用发版基线提交 `6b08c6fd00dea3111f75d271321d976b096f15f5`，文档登记提交 `bef792c`）。
  - 安装包：`/home/swj/.local/share/deepbot-deliveries/release-1.3.2-20261129-160900/DeepBot-1.3.2-linux-x64.tar.gz`（大小 `90,673,241 B`，SHA-256 `605617ee8f303c5a1a264f066ace810fc661f2b5efabef681635d88f4118a64f`）。
- 环境：`Linux 7.0.0-43-generic x86_64`、`nsh 0.4.0 (e626a8d)`、内置 Node `v26.13.1`、私有 Xvfb `:197`（`/var/tmp/deepbot-xvfb.Fzdj3c/unpacked/usr/bin/Xvfb`）+ `dbus-run-session`（隔离预检）、宿主 Wayland 会话（`DISPLAY=:0`、`WAYLAND_DISPLAY=wayland-0`、`XDG_SESSION_TYPE=wayland`）。
- 数据与隔离边界：
  - 安装前基线与装后审计对生产 `/home/swj/.deepbot/session.sqlite` 仅使用严格只读模式（`mode=ro`, `readOnly: true`）。
  - `1.3.2` 协议与原生启动预检全部运行在 `/var/tmp/deepbot-install-1.3.2-20261129-170442/` 下的完全隔离目录（`smoke-protocol-data`、`smoke-desktop-data`、`smoke-home`），未触碰也未并发写入 `/home/swj/.deepbot`。
- 参照：[package.md](../../../../.agents/skills/playbooks/package.md)、[release.md](../../../../docs/release.md)、[runtime.md](../../../../references/features/runtime.md)、[160900-release-1.3.2/report.md](../160900-release-1.3.2/report.md)、[030541-release-1.1.1/report.md](../030541-release-1.1.1/report.md)。
- 总结论：**`1.3.2` 正式安装、`.desktop` 正式启动入口切换、共享库/元数据校验、隔离环境 Agent 与原生可执行文件启动验证、旧版本与生产数据完整保留均已通过；因实时对话 `conversationId: 42537` 在安装窗口内持续运行前台任务，当前桌面进程按安全规则保持旧版 `1.1.1` 不中断运行，已明确记录切换时机与操作方式。**

## 切换前基线

完整基线见 [linux-pre-switch.json](artifacts/linux-pre-switch.json)，安装前启动器副本见 [desktop-entry-before.desktop](artifacts/desktop-entry-before.desktop)，安装前 `env doctor` 见 [env-doctor-before.json](artifacts/env-doctor-before.json)。

| 检查项 | 安装前实际结果 |
| --- | --- |
| 安装包 SHA-256 | `605617ee8f303c5a1a264f066ace810fc661f2b5efabef681635d88f4118a64f`（与 `SHA256SUMS` 一致） |
| 在用 systemd 单元 | `deepbot-desktop-switch-20261129032540.service`（`active`） |
| 在用桌面与 Agent 进程 | Desktop PID `1151233`（`/home/swj/.local/opt/DeepBot/1.1.1/DeepBot`）；Agent PID `1151248`（`/home/swj/.local/opt/DeepBot/1.1.1/deepbot-runtime/node .../agent/src/main.ts`）；`agent.lock = 1151248` |
| 安装前正式 `.desktop` | `/home/swj/.local/share/applications/com.example.deepbot.desktop`：`Exec="/home/swj/.local/opt/DeepBot/1.1.1/DeepBot"`、`Icon=/home/swj/.local/opt/DeepBot/1.1.1/com.example.deepbot.png` |
| `/home/swj/.local/opt/DeepBot/` | `.install.lock`、`1.0.0-20261126.221609`、`1.0.0-20261127.063500`、`1.1.0`、`1.1.1`、`launcher.sxkYMV1k.desktop` |
| `/home/swj/.deepbot/session.sqlite` | inode `43687897`，大小 `162,631,680 B`，`PRAGMA quick_check = ok`，最新 `document_revisions.seq = 7731130` |
| `/home/swj/.deepbot/backups/` | 空 `[]` |

## 官方 `install.sh` 安装与正式启动入口校验

临时解包至 `/var/tmp/deepbot-install-1.3.2-20261129-170442/unpacked` 后执行包内官方 `install.sh`（日志见 [linux-install.log](logs/linux-install.log)，共享库日志见 [ldd-1.3.2.log](logs/ldd-1.3.2.log)，新启动器副本见 [desktop-entry-after.desktop](artifacts/desktop-entry-after.desktop)）：

| 检查项 | 实际结果 | 结论 |
| --- | --- | --- |
| 官方 `install.sh` 执行 | 退出码 `0`；输出 `Installed DeepBot 1.3.2 at /home/swj/.local/opt/DeepBot/1.3.2` | 通过 |
| `deepbot-runtime/build-info.json` | `version = "1.3.2"`、`commit = "6b08c6fd00dea3111f75d271321d976b096f15f5"`、`target = "linux-x64"`、`nsh = "nsh 0.4.0 (e626a8d)"`、`node = "26.13.1"` | 通过 |
| `nsh/app.json` 与 `bundle.nshc` | `{"name":"DeepBot","id":"com.example.deepbot","version":"1.3.2","appearance":"light"}`；`bundle.nshc` 非空；`DeepBot` 可执行 | 通过 |
| 内置 Node 与共享库 | `deepbot-runtime/node` 输出 `v26.13.1 linux x64`；`ldd /home/swj/.local/opt/DeepBot/1.3.2/DeepBot` 含 `0` 个 `not found` | 通过 |
| 正式 `.desktop` 入口 | `/home/swj/.local/share/applications/com.example.deepbot.desktop` 已原子更新为 `Exec="/home/swj/.local/opt/DeepBot/1.3.2/DeepBot"` 与 `Icon=/home/swj/.local/opt/DeepBot/1.3.2/com.example.deepbot.png`；目标文件均存在；`desktop-file-validate` 与 `update-desktop-database` 均退出码 `0` | 通过 |

## 已安装 `1.3.2` 隔离预检启动证据

为避免与正在运行的 `1.1.1` 实例同时读写 `/home/swj/.deepbot`，在独立 `HOME`、`XDG_*` 与 `DEEPBOT_DATA_DIR` 下对 `/home/swj/.local/opt/DeepBot/1.3.2` 执行两项真实启动验证：

| 验证项 | 隔离环境与执行入口 | 实际结果 | 证据 |
| --- | --- | --- | --- |
| 内置 Agent JSON-lines `ready` / `sync` | `DEEPBOT_DATA_DIR=.../smoke-protocol-data`，调用 `/home/swj/.local/opt/DeepBot/1.3.2/deepbot-runtime/node .../agent/src/main.ts` 发送 `sync` | 收到 `ready`（`version: 2`）与 `2` 条 `snapshot` 事件，`error`/`fatal` 为 `0` | [isolated-agent-smoke.json](artifacts/isolated-agent-smoke.json) |
| 安装版原生 `1.3.2` 启动 | 私有 Xvfb `:197` + `dbus-run-session`，`GDK_BACKEND=x11`，`DEEPBOT_DATA_DIR=.../smoke-desktop-data`，启动 `/home/swj/.local/opt/DeepBot/1.3.2/DeepBot` | 成功拉起内置 Node Agent（`agentPid: 4109965`，`/proc/4109965/exe = /home/swj/.local/opt/DeepBot/1.3.2/deepbot-runtime/node`），生成 `agent.lock` 与 `session.sqlite`（`4096 B`），随后干净退出，进程残留 `0` | [isolated-native-smoke.json](artifacts/isolated-native-smoke.json) · [isolated-native-smoke.log](logs/isolated-native-smoke.log) · [isolated-xvfb.log](logs/isolated-xvfb.log) |

## 当前运行进程状态、切换时机与安全保留审计

完整装后只读审计见 [linux-post-install-audit.json](artifacts/linux-post-install-audit.json)，装后 `env doctor` 见 [env-doctor-after.json](artifacts/env-doctor-after.json)。

### 1. 当前桌面进程版本与未热切原因

- 在 `17:04:42`、`17:05:21`、`17:05:31`、`17:05:54` 与 `17:06:59` 五次只读检查 `/home/swj/.deepbot/session.sqlite` 的非终态任务期间，`conversationId: 42537` 均持续处于活跃前台执行态（`pi.generation` `waiting` + 多路并发 `pi.tool` `running`），同时存在 `assignment:tool:42521:assignment`（`42522`）、`assignment:tool:42533:assignment`（`42534`）、`assignment:tool:42660:assignment`（`42661`）、`26291`、`34328`、`35821` 等派工任务。
- 按安全规则（不强杀正在执行的前台对话、不同时双开写入同一份正式数据），当前仍在运行的桌面进程**保持为旧版 `1.1.1`**：
  - systemd 单元：`deepbot-desktop-switch-20261129032540.service`（`active`）
  - Desktop PID `1151233`（`/home/swj/.local/opt/DeepBot/1.1.1/DeepBot`）
  - Agent PID `1151248`（`/home/swj/.local/opt/DeepBot/1.1.1/deepbot-runtime/node`），`agent.lock = 1151248`
  - T3 Code 连接：`4` 条到 `127.0.0.1:13773` 的 `ESTAB` 连接与 `2` 条到 `198.18.0.24:9082` 的 `ESTAB` 连接保持不断线。

### 2. 何时切换与操作步骤

- **切换时机**：等待当前正在进行的 Bot 前台对话轮次与任务结束（`session.sqlite` 中无 `pi.generation` / `pi.tool` 活跃前台任务）后切换。
- **切换步骤**：
  1. 正常退出当前 `1.1.1` DeepBot 窗口（或执行 `systemctl --user stop deepbot-desktop-switch-20261129032540.service`），确认 `/home/swj/.deepbot/agent.lock` 已释放且无残留 `DeepBot` 进程。
  2. 从应用菜单打开 **DeepBot**（桌面启动器 `/home/swj/.local/share/applications/com.example.deepbot.desktop` 已指向 `/home/swj/.local/opt/DeepBot/1.3.2/DeepBot`），或使用 `systemd-run --user --unit=deepbot-desktop-switch-132 --working-directory=/home/swj /home/swj/.local/opt/DeepBot/1.3.2/DeepBot` 启动。
  3. 启动后可复核 `realpath /proc/$(cat ~/.deepbot/agent.lock)/exe` 为 `/home/swj/.local/opt/DeepBot/1.3.2/deepbot-runtime/node`，以及 `/home/swj/.deepbot/session.sqlite` 保持 inode `43687897`、`PRAGMA quick_check = ok`。

### 3. 旧版本、数据、配置与磁盘保留核对

| 核对项 | 实际结果 |
| --- | --- |
| `/home/swj/.local/opt/DeepBot/` | `.install.lock`、`1.0.0-20261126.221609`、`1.0.0-20261127.063500`、`1.1.0`、`1.1.1`、`1.3.2`、`launcher.sxkYMV1k.desktop`（全部旧版本完整保留，无新增启动器备份） |
| 生产数据与配置 `/home/swj/.deepbot/` | `session.sqlite` inode 保持 `43687897`（`163,131,392 B`，`PRAGMA quick_check = ok`，`document_revisions.maxSeq = 7733657`）；`account.json`、`connectors.json`、`models.json`、`host-identity.json`、`placement-state.json` 完整存在；`backups/` 为空 `[]` |
| 交付压缩包与临时目录 | `/home/swj/.local/share/deepbot-deliveries/release-1.3.2-20261129-160900/DeepBot-1.3.2-linux-x64.tar.gz` SHA-256 仍为 `605617ee8f303c5a1a264f066ace810fc661f2b5efabef681635d88f4118a64f`；解包与隔离预检临时目录 `/var/tmp/deepbot-install-1.3.2-20261129-170442` 按 `deleteFiles: false` 约束保留未删除 |
| `verify env doctor` 磁盘状态 | `dist/` 为空 `[]`、`/home/swj/.deepbot/backups/` 为空 `[]`、无 `disk.nextAction`（可用空间 `501,622,894,592 B`） |
| 如需回退到 `1.1.1` | 退出 `1.3.2` 后直接运行 `/home/swj/.local/opt/DeepBot/1.1.1/DeepBot`，或将 `.desktop` 指向该路径 |

## 失败、未验证项与边界

1. **未验证项**：
   - **生产数据目录上的 `1.3.2` 实时切换启动**：因 `1.1.1` 正在运行 `conversationId: 42537` 前台对话任务，本次未强行重启切换到生产 `/home/swj/.deepbot`；`1.3.2` 启动已通过隔离目录（内置 Agent `ready`/`sync` + 私有 Xvfb 原生启动）实证。
   - **本机 Wayland 真实桌面窗口交互点击/截图**：为避免干扰当前桌面会话未执行自动点击与截屏；同源包构建冒烟与提交前测试见 [160900-release-1.3.2/report.md](../160900-release-1.3.2/report.md)。
   - **本轮未重跑代码 `verify check`**：本次未改动任何源码，仅安装已验收交付包；同提交 `6b08c6fd` 的全量 `verify check` `16/16 passed` 见 [160900-release-1.3.2/report.md](../160900-release-1.3.2/report.md)。
2. **仓库静态检查**：`node scripts/check-source-copies.mjs` 与 `node scripts/check-feature-map.mjs` 均通过（退出码 `0`），工作树仅新增本报告与 `test/README.md` 索引行，未提交或推送。

## 最终结论

- 安装包校验与官方 `install.sh` 安装：**通过**（`/home/swj/.local/opt/DeepBot/1.3.2` 安装完成，`ldd` `0` 缺失，`.desktop` 正式启动入口已指向 `1.3.2` 并校验通过）。
- `1.3.2` 隔离启动验证：**通过**（内置 Agent `ready`/`sync` 与私有 Xvfb `:197` 原生启动拉起同版本 Node Agent 全过，无残留进程，未碰生产库）。
- 连续性与保留审计：**通过**（旧版 `1.1.1` 及更早目录、`/home/swj/.deepbot` 数据与配置完整保留；`1.1.1` 保持在线以保护活跃前台对话，待当前任务完成后重启即可切入 `1.3.2`）。
