---
name: verify-deepbot
description: "驱动 DeepBot 桌面端（NSH 原生 GTK 界面 + Node Agent sidecar）证明改动真的生效：在隔离实例里启动生产 App.tsx 和真实 sidecar，用假模型按用户路径操作界面、调协议、取原生截图与持久化证据，并用同一 CLI 跑离线测试。改了界面、协议、sidecar 行为或要证明某个功能可用时使用。"
---

# 验证 DeepBot

一切通过仓库里的 CLI：`pnpm --silent verify …`（等价于 `node tools/verify/cli.mjs …`），在仓库根目录执行。stdout 永远是一个 JSON 对象，看 `ok`；失败时 `error.next` 写明下一步。`--help` 列出全部命令。

功能清单和每个功能的驱动方法在 [features/README.md](features/README.md)。先读索引，再按对应功能文件操作。

## 日常快速验证（先用这个）

```bash
pnpm --silent verify quick                      # 改了什么验什么：相关离线套件 + 相关原生场景，同时跑
pnpm --silent verify quick --scenario my-new    # 追加场景（例如刚写的新场景）
pnpm --silent verify quick --all                # 全量回归，跨模块、改协议、彻底档位、大重构或发布打包前跑一次
```

- **改了什么。** 对比上次全绿时的文件内容哈希（存在 `/var/tmp/deepbot-verify-<uid>/quick-baseline.json`）。没有记录时对比 `HEAD`，`--since <ref>` 指定对比的提交。失败不更新基线，所以没修好的部分下次还会被选中。
- **选什么。** 规则在 `tools/verify/plan.mjs`。按路径选离线套件，桌面端只改了测试文件时只跑那些文件。原生场景按 `COVERAGE` 选：路径前缀对应功能，最具体的前缀优先。`SHARED` 里的共享代码（`App.tsx`、`ui/components/`、`ui/state/`、Rust 宿主、sidecar 运行时等）选全部场景。只要动了界面或 sidecar 源码，就加跑 `chat-send` 冒烟。测试和夹具文件不触发场景，文档不触发任何东西。
- **怎么跑。** 离线任务和原生场景同时跑。场景按历史耗时分到最多 `--ui-jobs` 个临时实例上（默认为核数的四分之一，最多 8 个），每个实例都从基线状态开始，跑完自动 `env stop`，证据保留。加 `--run <run>` 时第一组用这个实例，跑完不停。
- **看结果。** `plan` 写明选了什么、为什么选（`why`）。`uncovered` 列出没有场景覆盖的源码，要用 `ui steps` 或新场景截图证明，再登记进 `COVERAGE`。`unmapped` 是规则没认出的路径。`ui.results` 列出每个场景的证据目录和截图。场景报通过但少了截图时判失败。
- **证明标准不变。** `quick` 只是挑选和并行，截图仍来自生产 `App.tsx` 加真实 sidecar 的原生 GTK 驱动。新功能仍按下文「Drive」写场景或 `ui steps`，按「Evidence」报告。

## 依赖

- Linux、Node ≥ 24、pnpm、已 `pnpm install`、`nsh` 0.4.0 在 `PATH`（通常是 `~/.local/bin`）、Rust 工具链、GTK 4.14+ 与 WebKitGTK 6.0。
- 原生驱动需要 `gnome-shell` 和 `dbus-run-session`：CLI 起一个**看不见的**无头 gnome-shell（独立 Wayland socket、独立 D-Bus 会话），界面不会出现在用户桌面上，通知也不会发到用户的会话总线。没有 gnome-shell 时用 `env start --no-display` 加 `ui run --headless`（能驱动、断言，不能截图）。

## Launch

```bash
pnpm --silent verify env start            # 可加 --run <id> 指定名字；返回 run、evidence、data、modelUrl
```

实例目录 `/var/tmp/deepbot-verify-<uid>/runs/<run>/` 里有：`data/`（作为 `DEEPBOT_DATA_DIR`，空目录起步）、`home/`（sidecar 的 HOME 与 XDG 目录，读不到用户的 `~/.deepbot`、Codex 登录或配置）、`rt/`（无头显示）、`logs/`。守护进程同时提供一个本地假模型（OpenAI 兼容），sidecar 首次启动会把它导入为默认模型 `verify-model`。

就绪 = 命令返回 `ok: true`，且 `env doctor` 全部通过。界面本身没有常驻进程：每次 `ui run` 都用 `nsh test App.tsx --target linux` 启动一份生产界面，界面的 Rust 宿主再启动真实 sidecar，操作结束后两者都退出；数据留在本实例的 `data/` 里，下一次驱动接着用。首次驱动要构建原生开发宿主（约 30 秒），之后每个场景 4–12 秒。

## Doctor

```bash
pnpm --silent verify env doctor --run <run>
```

只读，检查：守护进程仍是本实例的、假模型应答且身份匹配、无头显示 socket 在、数据目录锁不被外人占用、源码版本自启动后是否变过（`changedSinceStart`）、`nsh` 可用。任何异常先跑它。`changedSinceStart: true` 不算失败，但证据要注明是哪个版本：每份 `result.json` 都记录了当时的 `source`。

## Drive

### 界面场景（首选）

```bash
pnpm --silent verify ui scenarios                         # 列出 tools/verify/scenarios/*.json
pnpm --silent verify ui run chat-send --run <run>         # 原生 GTK，带截图
pnpm --silent verify ui run chat-send --run <run> --headless   # 无头引擎，无截图，更快
pnpm --silent verify ui suite --run <run> [--feature a,b] [--jobs 4]   # 按 order 跑全部（或指定功能的）场景，汇总写 suite-<时间>.json；--jobs 分到多个实例并行
```

场景是 `tools/verify/scenarios/<名字>.json`：`{"feature": "...", "description": "...", "order": 50, "steps": [...]}`，每步只有一个键。`order` 可省略（默认 50），`ui suite` 按它排序：会改共享状态的场景（例如改默认模型）用它排在依赖旧状态的场景之后，顺序约定见 [features/README.md](features/README.md)。

| 步骤 | 含义 |
| --- | --- |
| `wait` / `gone` | 等选择器出现 / 消失（20 秒） |
| `waitText` / `noText` | 等屏幕上某段文字包含该子串 / 断言没有 |
| `press` `submit` `clear` `hover` `rightClick` | 对选择器操作 |
| `type` `paste` `value` | `[选择器, 文字]`：输入、粘贴、等字段值等于。`paste` 的第二项也可以是对象：`{"uris": ["file://…"]}` 粘贴文件，`{"files": ["/abs.png"]}` 粘贴图片 |
| `select` | `[触发器, 选项]` |
| `key` | 当前焦点按键，如 `"mod+a"` |
| `chooseMenuItem` / `answerDialog` | 原生菜单项 / `[标题, 按钮]` 预答下一个系统对话框 |
| `enabled` / `disabled` | 断言可用 / 等到禁用 |
| `pause` | 毫秒，最多 5000，只用于观察动画，不要用来等结果 |
| `screenshot` | 名字（小写字母、数字、连字符），写入证据目录 |
| `raw` | 任意 nsh/test 代码，例如 `await app.scroll("id:chat-scroll", 300);` |

选择器：
- `id:<testID>`（首选，界面代码里的 `testID`）、`label:<无障碍标签>`、`text:<完整文字>`（**精确匹配整段文字**，所以不会误中包含它的长气泡）。
- `text:/…` 会被当成正则解析，所以以 `/` 开头的文字（例如路径）不要用 `text:`，改用 `waitText`。
- 同一文字出现在多处（例如新建 Bot 的名字同时在侧栏和名片上）会报 `matches N views`，用 `>>` 限定范围：`id:sidebar-column >> text:<名字>`。

场景字符串里的占位符，未知占位符会让场景校验失败（`SCENARIO_INVALID`）：
- `{{token}}`：每次驱动一个新随机值，返回在 `token` 字段。同一实例的数据会累积，等待的文字必须带 token，否则可能匹配到上一次留下的内容。
- `{{data}}`：实例数据目录。
- `{{modelUrl}}`：假模型地址。
- `{{repo}}`：仓库根目录，用来引用 `apps/desktop/tests/fixtures/` 里的样例文件。

临时操作不必写场景文件：

```bash
printf '%s\n' 'await app.press("id:sidebar-account");' 'await app.press("id:settings-tools");' \
  'await app.screenshot(EVIDENCE + "/tools.png");' | pnpm --silent verify ui steps --run <run> --name tools-page
```

`ui steps` 从 stdin 读 nsh/test 代码：`app` 是被驱动的界面（API 见 `apps/desktop/.nsh/types/nsh/test.d.ts`），`EVIDENCE` 是本次驱动的证据目录（`raw` 步骤里也能用）。

### 后台协议

```bash
pnpm --silent verify api snapshot --run <run> --pick bots          # 读快照；--pick 用点路径取子树
echo '{"memory":{"id":"m1","botId":"xiaocai","text":"记住这个","sourceMessageIds":[],"revision":1}}' \
  | pnpm --silent verify api call memory.upsert --run <run> [--wait-ms 3000]
```

`api` 直接启动 sidecar（同一数据目录、同一假模型），发命令、等对应 `requestId` 的回应，再取快照。命令类型和字段以 `packages/agent/src/protocol.ts` 的 `Command` 为准，字段错了会返回 `协议命令参数无效`。它和界面驱动共用数据目录锁，不能同时跑（CLI 会返回 `RUN_BUSY`）。

**协议只用于两件事**：为界面旅程准备前置数据（界面没有入口的情况），以及在界面操作后读取持久化结果做旁证。不要用 `api call` 代替要证明的用户操作。

### 假模型怎么回复

- 普通消息：回复 `VERIFY_REPLY <用户输入的前 80 字>`。
- 消息里含 `VERIFY_TOOL <工具名> <JSON 参数>` 且本轮提供了该工具：调用一次该工具；工具返回后回复 `VERIFY_DONE <工具名>`。工具名见 `model requests` 输出里的 `tools`（前台有 `say`、`work_start`、`ask`、`memory_set`、`routine_set` 等）。
- 本轮没有这个工具：回复 `VERIFY_NO_TOOL <工具名>`；JSON 参数解析不了：回复 `VERIFY_BAD_ARGS <工具名>`。
- 参数里可以写 `$WORK_ID(<事项标题>)`，假模型从提示词里的事项看板找到同名事项并替换成它的 id；找不到时回复 `VERIFY_NO_WORK`。用于 `work_review`、`work_cancel` 这类需要事项 id 的工具。
- 后台会把用户的话包进事件批次（`本批事件：` … `当前事项看板：`）。假模型只取用户输入的那段文字：先取用户消息的 `text`，没有时取结构化汇报的 `report.text`，再没有时取普通行。所以断言写 `VERIFY_REPLY <原话>`，不写整段提示词。
- 事项的分身会收到包含事项目标原文的简报，所以把 `VERIFY_TOOL …` 写进事项目标，就能让分身调用它的工具（`bash`、`record_artifact` 等），见 [features/work.md](features/work.md)。
- 改了 `model.mjs` 后，要 `env stop` 再 `env start` 一个新实例：守护进程在启动时载入假模型，运行中的实例仍用旧规则。

```bash
pnpm --silent verify model requests --run <run> --tail 5      # 模型实际收到的用户文字、可用工具、回复
pnpm --silent verify logs --run <run> --source agent          # sidecar stderr；还有 compositor、daemon
```

### 离线测试

```bash
pnpm --silent verify test                 # = all：agent-types agent desktop mobile verify
pnpm --silent verify test desktop verify  # 只跑指定套件
pnpm --silent verify test --jobs 1        # 串行，排查疑似并行干扰时用
```

每个测试文件是一个任务，有 16 个以上测试的桌面端文件按测试拆（`nsh test <文件> --filter <测试名>`），有 10 个以上测试的 agent 文件按 6 个一组拆（`--test-name-pattern`）。用了 `describe` 或测试名读不出来的文件不拆。拆开的任务要在输出里看到自己的每个测试，否则判失败。桌面端 crate 里出现 Rust 测试时，额外并行跑一条 `desktop:rust`（`cargo test --manifest-path apps/desktop/Cargo.toml --lib`），不拖慢桌面端 TSX 测试并行拆分。默认并行数为核数减 2，历史最慢的先跑，耗时记在 `durations.json`。每个离线任务默认带 180 秒硬超时（可用 `--job-timeout <毫秒>` 或 `DEEPBOT_VERIFY_JOB_TIMEOUT_MS` 调整），超时会强杀整个进程组并报错，避免测试泄漏子进程或句柄导致永久卡死。返回每个套件的通过与否和失败任务的日志末尾。CLI 自己的测试在 `tools/verify/verify.test.mjs`。

手动直接执行测试命令（例如临时单跑 `node --test …`）时，必须加命令层超时（如 `timeout 60 …`）并设置后台任务的超时提醒（`NotificationTimeoutSeconds`），禁止无超时裸等后台测试进程。任何会派生子进程的测试（如 ACP / mock CLI 会话）必须在 `finally` 中释放子进程，防止断言失败后残留子进程阻塞退出。

## Evidence

- 证据根目录：`/var/tmp/deepbot-verify-<uid>/evidence/<run>/`，每次驱动一个带序号的子目录：`steps.js`（实际执行的步骤）、`nsh.log`、`result.json`（通过与否、token、源码版本、截图列表）、`texts.json`（结束或失败时屏幕上的全部文字）、`*.png`（原生截图；失败时自动留 `failed.png`）、本次驱动期间的 `agent.log` 和 `model-requests.jsonl` 片段。`api` 的输出也写进这里（`snapshot.json`、`call.json`）。
- 证明标准：
  - 走真实用户路径：生产 `App.tsx` + 真实 sidecar，点用户会点的控件。不改内部状态，不用测试专用入口。
  - 同时截下操作和结果，不只截最终画面（例如发送前的草稿和回复后的对话）。
  - 核对副作用：界面操作后用 `api snapshot --pick …` 读持久化结果；涉及模型的，用 `model requests` 证明 sidecar 真的把用户的话发给了模型。
  - 唯一的模拟是模型：假模型站在生产代码本来就有的边界（OpenAI 兼容 HTTP）上。T3、ACP、真实模型、多机账号不在这套隔离里，不能用本 CLI 宣称它们可用。
- 报告时写明：功能 ID、入口、run、证据子目录、token、`source`。没能走到的入口写明尝试的命令和缺的前提，不要用别的入口顶替。

## Cleanup

```bash
pnpm --silent verify env stop --run <run>        # 加 --keep-data 只停进程、保留实例目录
pnpm --silent verify env list                    # 查遗留实例
pnpm --silent verify env prune --dry-run         # 列出会删的旧证据；去掉 --dry-run 才真删
pnpm --silent verify env prune --keep 5          # 只保留最近 5 份证据（默认 10）
```

`env stop` 只结束本实例记录的守护进程（核对 `/proc/<pid>/cmdline` 含本 run id）及其无头显示进程组，以及仍占着本实例数据目录锁的 sidecar（核对其环境里的 `DEEPBOT_DATA_DIR`）。然后删除 `runs/<run>/`。**证据目录不删**，返回的 `evidenceKept` 就是它。从不按进程名杀进程。驱动失败后也要 stop，不要留下守护进程和 socket。

证据会一直累积（一次完整 `ui suite` 约 5 MB）。`env prune` 按最后使用时间只保留最近 `--keep` 份，仍存在的实例的证据不删也不计数，名字不像 run id 的条目不碰；它只删证据，不结束任何进程，守护进程已退出的遗留实例会列在 `staleRuns` 里，用 `env stop` 清理。要引用的证据先拷走再 prune。

## Helpers

都在 `tools/verify/`，经 `pnpm --silent verify` 调用，不需要直接运行：

- `cli.mjs`：全部命令入口。
- `daemon.mjs`：每个实例一个，持有假模型和无头 gnome-shell，由 `env start` 启动，由 `env stop` 结束。
- `model.mjs`：假模型的回复规则。
- `scenario.mjs`：场景的校验和编译。
- `plan.mjs`：离线任务的拆分、改动到套件和场景的选择（`COVERAGE`、`SHARED`）、场景分组。
- `scenarios/*.json`：每个功能的旅程。新增功能时在这里加场景，在 [features/](features/README.md) 加对应文件，在 `plan.mjs` 的 `COVERAGE` 登记源码路径。

## 已知限制

- 无头引擎（`--headless`）和原生 GTK 的行为不完全一样，**结论以原生为准**：
  - 在原生 GTK 上，`submit` 和 `app.keyboard.press("Enter")` 都会在聊天输入框里插入换行，不会发送；无头引擎会发送。推测原因是 nsh/test 注入的按键没有经过回车发送所在的 GTK 按键控制器（`vendor/nsh-platform-linux/src/text_input.rs`），尚未证实。所以「回车发送」无法用本 CLI 在原生上证明，只能在无头引擎上证明逻辑，或请用户手动确认。
  - 「我的设置」左侧导航（`id:settings-<分区>`）在无头引擎里按不到，只能在原生上驱动。
- `nsh test --target web` 在本仓库不可用（会把 Rust crate 编到 wasm 而失败），所以界面只走原生 GTK 或无头引擎。
- 每次 `ui run` 都是一次新的界面启动：默认选中置顶的 Bot（全新实例是「小菜」），上一次驱动的界面状态（打开的面板、选中的 Bot）不保留，数据保留。
- 多个实例可以并行（各自的数据目录、显示和端口），但它们共用 `apps/desktop/target` 的 Cargo 构建缓存，首次构建时会互相等锁。
- `nsh test <入口>` 把 stdin 的步骤写到固定的 `.nsh/test/<入口>.steps.test.ts`。所以每个实例用自己的入口 `apps/desktop/verify-entry.<run>.tsx`。这个文件只有一行，导入生产 `App.tsx`，已被 gitignore，`env stop` 时删除。以前共用 `App.tsx` 时，两个实例同时驱动会互相覆盖步骤，两边都报通过，截图却丢了。不要改回共用入口。
