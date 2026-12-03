# Phase 0 实机原型验证报告（Herdr `hc 0.1.23` + 主流 CLI）

> 对应设计文档：[executor-permission-approval-design.md](executor-permission-approval-design.md) 第 8.2、9 节（Phase 0）
> 隔离环境：`HC_SESSION=deepbot-phase0-proto` + 独立 `XDG_*` 目录 + 临时仓库 `/tmp/herdr-approval-proto/work/repo`（零接触真实 `~/.deepbot` 与用户默认 Herdr Core，实验后已执行 `hc server stop` 清理）
> 脱敏测试夹具：[packages/agent/test/fixtures/herdr-approvals/](../packages/agent/test/fixtures/herdr-approvals/)
> 事实标签：下文所有数据、行为和截图文本均为本机 **实测** 结果。

---

## 1. 本机 CLI 实测映射总表（实测）

| CLI（实测版本） | OSC 7501 实测上报 | 权限弹窗可见屏关键特征 | 单次批准键（实测不写 allowlist） | 拒绝键（实测不杀进程） | 禁止触碰的持久授权键 | 关键注意点 |
| --- | --- | --- | --- | --- | --- | --- |
| **Antigravity (`agy` 1.5.22)** | **原生支持**。`reported: true`，`status: { app: "antigravity", kind: "permission", state: "blocked", msg: "Approve Bash: <cmd>" }`；首次进目录亦发 `msg: "Trust this folder?"` | `Command` + `Requesting permission for:` + `<cmd>` + `Run this command?` + `> 1. Yes, run command` / `2. Yes, and always allow in this conversation...` / `3. Yes, and always allow ... (Persist to settings.json)` / `4. No, cancel` | `["1"]`（实测触发第 1 条 `touch` 后第 2 条仍弹窗） | `["esc"]`（实测未建文件且回到 `idle`） | `["2"]`、`["3"]` | 默认 `toolPermission: always-proceed` 时不会弹窗，仅 `request-review`（或非自动策略）触发；`Trust this folder?` 属于持久化目录信任，不可自动代批 |
| **Codex (`codex-cli` 0.172.0)** | **原生支持**（需 `--no-daemon`）。`reported: true`，`status: { app: "codex", kind: "permission", state: "blocked" }`，`title: "[ ! ] Action Required \| ..."` | `Would you like to run the following command?` + `Environment:` + `Reason:` + `$ <cmd>` + `› 1. Yes, proceed (y)` / `2. Yes, and don't ask again ... (p)` / `3. No, and tell Codex what to do differently (esc)` | `["y"]` 或 `["1"]`（均实测单次放行，第 2 条仍弹窗） | `["esc"]`（实测未建文件且回到 `idle`） | `["2"]`、`["p"]` | Codex 0.172 默认开启 `features.guardian_approval=true` 自动审核，仅当 `approvals_reviewer=user`（或 guardian 转人工）时弹出用户确认框；建议启动带 `-c check_for_update_on_startup=false` 防更新弹窗干扰 |
| **Claude Code (`claude` 2.1.332)** | **裸启动无原生 7501**（`reported: false`，`status: null`）；依赖 Claude Hook 写入 OSC 7501（`app: "claude-code"`, `state: "blocked"`, `kind: "permission"`） | `Bash command` + `<cmd>` + `Do you want to proceed?` + `❯ 1. Yes` / `2. Yes, and always allow access to ...` / `3. No` + `Esc to cancel · Tab to amend · ctrl+e to explain` | `["1"]`（实测执行且不生成 `.claude/settings.local.json`，第 3 条仍弹窗） | `["esc"]` 或 `["3"]`（均实测拒执且进程存活） | `["2"]` | 裸跑 Claude 未装 OSC 7501 Hook 时 `hc get` 报 `reported: false`；Phase 2 应在文档/诊断中提示为 Claude Code 启用 Herdr 7501 Hook（且绝不退化为全屏盲扫猜状态） |
| **OpenCode (`opencode` 2.2.7)** | **原生支持**。`reported: true`，`status: { app: "opencode", kind: "permission", state: "blocked", msg: "Permission needs input", title: "..." }`，同时填充 `records.<sessionId>` | `△ Permission required` + `$ <cmd>` + `Allow once   Always allow   Reject` + `ctrl+f fullscreen  ⇆ select  enter confirm` | `["enter"]`（默认焦点在 `Allow once`，实测执行且下条仍弹窗） | `["esc"]`（实测未建文件且回到 `idle`） | `["right"]`、`["tab"]`（会移焦到 `Always allow`） | `Allow once` 无独立数字键，仅靠默认焦点 + `enter`；发送前必须确认未发过方向键/Tab 且弹窗为首次出现 |
| **Pi (`pi` 1.7.0)** | **扩展支持**（本机已装 `herdr-agent-state.ts`）。`reported: true`，`status: { app: "pi", state: "idle" }` | 无内置交互权限弹窗（取决于第三方审批扩展） | 视扩展而定，未识别时降级 `external` | 降级 `external` | — | 按设计原则未命中已知适配器一律 Fail-Closed 降级 `external` |

---

## 2. 关键协议假设实测结论（对应设计文档第 8.2 节）

### 2.1 `hc keys` 3 秒静默期 `SIGKILL` 中断实测（高危发现）

- **实验方法**：通过 `python3` PTY 运行 `hc attach <term>` 向仿真终端输入人工按键 `'h'`（确认 PTY 收到 `'h'` 后），立即拉起 `hc keys --json -- <term> z`。
- **对照组（不杀进程）**：`hc keys` 阻塞 `3010 ms` 后将 `'y'` 写入 PTY（距人工键 `'k'` 间隔 `+3002 ms`）。
- **实验组（在 `804.3 ms` 时对 `hc keys` 发送 `SIGKILL`）**：
  - `hc keys` 子进程在 `804.3 ms` 被 `SIGKILL` 终止，无 stdout/stderr。
  - **但 `herdr-core 0.1.23` 服务端在距人工键 `'h'` `+3001 ms` 时仍然把 `'z'` 写入了 PTY！**
- **对 Phase 2 架构的直接修正**：
  1. 设计文档第 5.3 节「层 4 — 杀掉 `hc keys` 子进程取消排队按键」在 `herdr-core 0.1.23` 上**无效**，不可假定 `SIGKILL` 能阻止已入队按键发射。
  2. **层 7（上游 `herdr-core` 为 `terminal.keys` 增加原子条件参数 `if_status` / `if_status_ms` / `if_turn`）升级为高优先级上游需求**。
  3. 在上游 CAS 落地前，Phase 2 严格执行「层 3 发送前 6 点即时核验（耗时仅 ~3.5 ms）+ 永不并发重发 + 层 5 发送后 4s 收敛校验」，并在文档和错误码中如实记录 3s 静默竞态边界。

### 2.2 连续双弹窗的 `turn` 与 `status_ms` 变化规律（实测）

- **场景 A（同 `turn` 内连续 `blocked -> blocked`，中间未上报 `working`）**：
  - 实测 `herdr-core 0.1.23` 在连续收到两次 `OSC 7501 state=blocked:kind=permission` 时，**`turn` 保持 `1` 不变，`status_ms` 也保持 `1796266607658` 完全不变**。
  - **结论**：`blockKey` **必须**包含规范化可见屏文本的 `dialogFingerprint`（`round:turn:statusMs:dialogFingerprint`），否则直接 `blocked -> blocked` 切换会被漏判。
- **场景 B（真实 CLI 单次用户提问内连续两次工具调用，`blocked -> working -> blocked`）**：
  - **Antigravity (`agy` 1.5.22)**：第 1 次弹窗 `turn: 2, status_ms: 1796267309732` → 发 `1` 执行 → 第 2 次弹窗 `turn: 3 (+1), status_ms: 1796267314733 (+5001 ms)`。
  - **Codex (`codex-cli` 0.172.0)**：第 1 次弹窗 `turn: 4, status_ms: 1796267305984` → 发 `y` 执行 → 第 2 次弹窗 `turn: 5 (+1), status_ms: 1796267309481 (+3497 ms)`。
  - 两者均按预期递增 `turn` 并更新 `status_ms`，且单次批准键均未写入持久 allowlist。

### 2.3 OSC 7501 线格式与只读抓屏实测

- `herdr-core 0.1.23` 接受的 OSC 7501 字段分隔符为冒号 `:`（如 `\x1b]7501;state=blocked:kind=permission:app=sim\x07`）。
- 终端处于 `blocked` 时执行 `hc read --lines 0 --json` 返回 `how: "screen", complete: true`，零滚动按键副作用。

---

## 3. 性能往返耗时基线（P50 / P95，实测 + Explain the Number）

在隔离 `HC_SESSION=deepbot-phase0-proto` 下每项连续采样 30 次（包含每次 `hc` 子进程拉起 + 本地 Unix socket RPC + JSON 序列化全链路）：

| 命令 | 样本数 | Min (ms) | **P50 (ms)** | **P95 (ms)** | Max (ms) | 归因说明（Explain the Number） |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `hc get --json` | 30 | 1.23 | **1.88** | **2.06** | 2.30 | Rust 静态二进制拉起 + 内存态终端快照查询，无磁盘或 PTY 阻塞 |
| `hc read --lines 0 --json` | 30 | 1.04 | **1.61** | **1.72** | 2.01 | 直接读内存中的当前可见屏网格，不翻页不写 PTY |
| `hc keys --json`（静默终端） | 30 | 31.84 | **32.72** | **33.00** | 33.27 | 稳定在 ~32–33 ms：写入 PTY 后 `herdr-core` 固定等待约 30 ms 回读最新 `{ status, turn }` |
| `hc keys --json`（人工按键后） | 1 | — | — | **3010** | — | 命中 `herdr-core` 约 3000 ms 人工静默保护窗口 |

- **对 Phase 2 阈值的指导**：
  - 6 点发送前核验（1 次 `hc get` + 1 次 `hc read --lines 0`）总开销 P95 `< 4 ms`，几乎零延迟。
  - 活跃审批期间将探测周期收紧至 `1000 ms`（常态 `2500 ms`）对 CPU 和 `herdr-core` 负载可忽略不计。
  - 发送后收敛等待窗口维持 `4000 ms`（每 `250 ms` 探测一次）合理，能覆盖模型/CLI 状态切换和 ~33 ms 发键回执。

---

## 4. 一次性原型产物位置

- 临时实验目录（未入库，供复查）：`/tmp/herdr-approval-proto/`（含 `exp-a.mjs`、`exp-double-prompt.mjs`、`probe-cli.mjs` 及原始采样 JSON）。
- 入库脱敏测试夹具（供 Phase 2 解析器单测直接复用）：`packages/agent/test/fixtures/herdr-approvals/`。
