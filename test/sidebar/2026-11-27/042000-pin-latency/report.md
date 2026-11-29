# 左侧 Bot 拖到顶边置顶

在 2026-11-27 的隔离 Linux 原生桌面复现了等待。普通 Bot 经过置顶头像格时会高亮，继续向上滑到顶栏空白，高亮就会消失。原版在这个位置停留约 1.7 秒再松手也没有发出置顶命令。最终候选让顶栏空白沿用置顶格的接收行为，鼠标经过运行概览或创建按钮仍可取消。普通列表已经滚到底时也可以直接拖。交付为独立源码补丁。[源码补丁](artifacts/sidebar-pin.patch) · [候选侧栏](../../../../dist/sidebar-pin-35423/candidate/apps/desktop/ui/features/sidebar/Sidebar.tsx) · [回归测试](../../../../dist/sidebar-pin-35423/candidate/apps/desktop/tests/sidebar-drag.test.tsx)

## 原生计时

每格是同样指针轨迹独立执行三次的中位数。两组各有一个已置顶的「小菜」，再分别创建 3 或 30 个普通 Bot。长列表滚轮滚到底，从末行「测试助手 01」拖起。用 XTest 向真实 GTK 窗口注入左键和移动，从屏幕像素识别置顶区变色和新卡片上的橙色星标。毫秒值含屏幕采样间隔。[各轮时间点与样本](artifacts/timings.json) · [鼠标操作对应的协议日志](logs/native-pointer-wire.jsonl)

| 普通 Bot | 松手处 | 原版进入后高亮 | 候选进入后高亮 | 原版松手到卡片出现 | 候选松手到卡片出现 |
| --- | --- | ---: | ---: | ---: | ---: |
| 3 | 顶栏空白 | 3 次均未高亮 | 32 ms | 0/3 置顶 | 28 ms |
| 30，已滚到底 | 顶栏空白 | 3 次均未高亮 | 37 ms | 0/3 置顶 | 42 ms |
| 3 | 置顶头像格内 | 34 ms | 29 ms | 26 ms | 30 ms |
| 30，已滚到底 | 置顶头像格内 | 42 ms | 35 ms | 37 ms | 29 ms |

- **命中。** 顶栏取窗口位置 `(79, 8)`，格内取 `(79, 94)`。原版直接进入顶栏时未高亮，先经过头像格再滑上去时，短、长列表已有的高亮均在 40 ms 内熄灭。六次顶栏直接松手均未提交命令，松手后继续观察 1.6 秒也没有新卡片。安装版冻结资源另跑了相同的经过头像格再贴顶轨迹，同样失去高亮。[长列表修复前](screenshots/before-long-held.png) · [修复后同一落点](screenshots/final-long-held.png) · [松手后](screenshots/final-long-drop.png)
- **滚动。** 在顶栏停留期间，原版 167 帧、候选 152 帧中的「测试助手 08」文字均保持在同一像素位置。两次位移都是 0 px。置顶格固定在普通列表的滚动容器上方，可以从底部直接到达。[滚到底时的原生截图](screenshots/before-long-ready.png) · [滚动逐帧采样](artifacts/timings.json)
- **落位。** 最终长列表顶栏用例中，松手到真实后端快照的中位数为 15 ms，新星标出现在 42 ms，命令回执在 55 ms 到达。界面继续使用后端快照和原有的置顶时间排序。没有引入等待计时器、乐观排序或协议变更。另测抵达顶边后在 0.3 ms 内放手，短列表、长列表、空置顶区分别在 41、29、37 ms 后显示新卡片。[空置顶首次落位](screenshots/final-quick-short-empty-quick-drop.png) · [原始计时](artifacts/timings.json)

## 行为与顺序

| 原生操作 | 最终候选的可观察结果 |
| --- | --- |
| 从置顶格拖回普通列表，再点普通行 | 卡片回到普通区。点击「测试助手 03」后，输入框和标题切到该 Bot。单独拖动保留当时的对话。 |
| 置顶格内左右拖、普通列表内上下拖 | 两个区的手动同区拖放均保留原来的顺序，未写置顶命令。置顶格仍按置顶先后，普通列表仍按最近活动时间排列。 |
| 松手在聊天区、创建按钮、运行概览、账户行 | 4 次都取消拖放，额外置顶命令为 0。 |
| 连续拖入 03、拖出 03、拖入 02、再拖入 03 | 约 1.05 秒完成四次真实写入。置顶顺序为「小菜、测试助手 02、测试助手 03」，01 留在普通区。 |
| 关闭隔离窗口和 sidecar，再以同一 SQLite 数据目录启动 | 原生界面的卡片次序和重启快照 `seq=31` 均读回「小菜、02、03」。 |

[修复前行为读回](artifacts/before-regressions.json) · [最终候选行为读回](artifacts/final-regressions.json) · [重启后原生截图](screenshots/final-regress-restarted.png)

悬停普通行、拖动悬停置顶区时，分别通过真实 sidecar 连续更新另一个 Bot 8 次。每组 48 帧背景颜色一致，普通行为 RGB(237, 237, 235)，目标区为 RGB(232, 232, 230)。在命中区内靠边移动保持高亮，越过实际边界才切换。另在合并候选执行 `nsh test --target linux --trace`，原生普通、置顶及隐藏行的电脑图标经过刷新均保留原节点，结束时仍可点击。[普通行悬停](screenshots/final-regress-refresh-ordinary.png) · [拖动中](screenshots/final-regress-refresh-drag.png) · [原生节点与像素](artifacts/current-pointer.json) · [挂载日志](logs/current-trace.log.gz)

## 隔离与兼容

复现使用版本 `1.0.0-20261127.014434` 的冻结 Linux 宿主和发行字节码。同场景前后对照则分别从带电脑来源标记的源码副本和最终候选编译 `App.tsx`，使用相同的宿主、真实 Node sidecar、合成数据和输入轨迹。候选的桌面 Rust 源码和 GTK 供应商源码与该冻结宿主一致。操作环境为 Ubuntu 26.04.1、GTK 4.22.4、NSH 0.4.0、Cairo、私有 1280×800 Xvfb，独立 HOME、总线、网络和数据目录。计时覆盖 Linux GTK/X11，其他平台与用户正在使用的安装实例未实测。[源文件、宿主与字节码摘要](artifacts/native-identity.json)

生产源码只在 `dist/sidebar-pin-35423/candidate` 改动。首次尝试共享 pnpm 依赖时生成了指向副本的相对链接，已恢复共享依赖并核对链接目标，最终候选单独使用离线依赖。与「简化侧栏 Bot 的电脑来源标记」的源码补丁先后互换，在两份冻结副本应用后得到逐字节相同的侧栏、状态投影和测试。完整四文件补丁也在当前共享源码副本应用，并在共享工作区通过 `git apply --check`。共享 Sidebar 保留来源标记事项的版本。最终双机原生场景在两个查看方向都显示正确的来源图标。[两种合并顺序的文件摘要](artifacts/compatibility.json) · [对端普通行](screenshots/cli-recent.png) · [来源标记事项报告](../041355-host-icon/report.md)

## 全量检查

最终候选的 verify run 为 `182bd67bde625065`，源码指纹为 `393b8dfea95b763465d5b051cd5d0c854fc7efc2a23d5b3bb4da4d76b75e5a98`。原生场景 `sidebar-switch`、`peer-directory`、新增的顶边拖放用例及 `pnpm --silent verify check` 均退出 0。全量检查 9/9，其中桌面测试 126/126、Agent 测试 138/138、控制工具测试 20/20。六张 CLI 原生截图逐张复核，`evidence report` 为 `passed`，未通过和缺失项均为空。已停止本轮 verify 实例。[全量检查](artifacts/check.json) · [原生切换日志](logs/final-switch-log.log) · [双机日志](logs/final-peer-log.log) · [最终报告](artifacts/evidence-report.json)

verify 场景目前能点击侧栏和创建按钮，真实按下、沿路径移动、保持、放手使用独立 XTest 探针。复跑时给每个场景一个新的隔离输出目录。例如在仓库根目录执行下列命令即可复测最终长列表顶边用例。相同输入将 `final-bytecode` 和 `candidate` 分别换为 `pre-bytecode` 和 `baseline` 即可复测原版。若扩充 verify 的场景动作，可将按下、移动与松开作为三个可组合步骤。[指针驱动](artifacts/pointer/drive.py) · [协议观察器](artifacts/pointer/observe.py)

```bash
workdir="$PWD/dist/sidebar-pin-35423"
proofdir="$PWD/test/sidebar/2026-11-27/042000-pin-latency"
trialdir=$(mktemp -d "$workdir/replay.XXXXXX")
"$proofdir/artifacts/pointer/run.sh" "$trialdir" \
  "$workdir/final-bytecode/bundle.nshc" "$workdir/candidate" 30 measure-long-edge-straight
```

