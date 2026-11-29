# 侧栏 Bot 名称旁的所属电脑

2026-11-27，Codex 按 ccs-mode 功能剧本在 Ubuntu 26.04 x86_64、NSH 0.4.0（e626a8d）上验收。私有 Xvfb 显示使用 GTK/X11、Cairo、1 倍缩放和 Noto Sans CJK SC。窗口 1280 × 800，原生内容截图 1270 × 790。工作树基于 Git `4a5ac0b`，隔离实例为 `c31d35ce3b2c3710`，最终测试源码指纹为 `6cd6521d0229c85cd9a6e17cce28fdfad7ba5f166828a76d5c1289f5e82a71b0`。[实例记录](artifacts/env-current.json)

## 基线和源码

用冻结版本 `1.0.0-20261127.014434` 的清单核对了侧栏、Bot 投影和多机测试文件。在隔离副本运行冻结侧栏和投影，复现了「小器 linux」和「旅行助手 旅行电脑」两处常显电脑名。工作树已有远端图标和设备名回退逻辑，改前普通行的图标位于行尾。[冻结侧栏](screenshots/00-frozen-linux.png) · [工作树改前](screenshots/before-row.png) · [基线与验收源码比对](artifacts/source-comparison.json)

普通、置顶、展开的隐藏 Bot 共用名称组件。它从 `isRemote` 决定是否显示 16pt 的 `monitor`，设备名取自 Bot 的所属宿主。已有投影比较 `homeHostId` 和当前的 `localHost.hostId`。远端设备名暂缺时显示「远端电脑」。图标有图像角色和「所属电脑」无障碍标签，点击继续交给整行。补丁包含侧栏、归属投影和多机测试三个文件相对冻结版的差异，已在临时副本应用并核对结果哈希。[侧栏实现](../../../../apps/desktop/ui/features/sidebar/Sidebar.tsx) · [归属投影](../../../../apps/desktop/ui/state/bots.ts) · [可复核源码补丁](artifacts/sidebar-source.patch)

## 两端对照

| 查看端 | 小器（归属 linux） | 旅行助手（归属旅行电脑） | 原生截图 |
| --- | --- | --- | --- |
| linux | 名称旁无电脑标记 | 名称旁有电脑图标，悬停显示「旅行电脑」 | [常态](screenshots/01-linux.png) · [悬停并刷新](screenshots/03-refresh.png) |
| 旅行电脑 | 名称旁有电脑图标，悬停显示「linux」 | 名称旁无电脑标记 | [常态](screenshots/10-travel.png) · [悬停](screenshots/11-linux-tooltip.png) |

专项使用交接中给出的实际设备名 `linux`，两台合成主机的平台都为 Linux。切换查看端时，同一个 Bot 保留 ID 和所属宿主。另一个回归用例把两台设备都命名为 `linux`，验证同名时的归属，以及鼠标静止时远端改名、目录缺名、切回本机的变化。右键远端图标、置顶、隐藏、展开、点击图标和对话标题都在用例中断言。[桌面回归](../../../../apps/desktop/tests/multi-machine.test.tsx) · [置顶主管](screenshots/08-pinned.png) · [展开的隐藏行](screenshots/09-hidden.png)

正式 `peer-directory --target native` 使用环回协调服务、两个真实 sidecar、独立账本及两个原生窗口。办公端点击旅行端的 Bot，列表、当前对话和历史分页一致；旅行端打开办公端的 Bot 时，同一个本地 ID 能按宿主区分。双方均完成既有收发断言。已查看设备开关、最近记录、历史页和反向窗口的五张原始截图。CLI 常驻后端另有独立种子账本，其快照只用于核对归属字段。[办公端原图](screenshots/peer-recent.png) · [旅行端原图](screenshots/peer-reverse-route.png) · [主窗口日志](logs/peer-main.log) · [对端日志](logs/peer-reverse.log) · [场景结果](artifacts/peer-native.json) · [归属字段](artifacts/api-ownership.json)

## 指针、底色和节点

在专用 X11 显示上用真实指针命中图标。指针静止期间逐次推送完整快照，每次都等另一行的「后台进度」更新。按约 35ms 的间隔取样，分别比对提示气泡内文字像素及行内空白处的背景色。原生 mount trace 逐段核对行、图标、提示浮层及提示文字的节点编号。

| 入口 | 已绘制的快照更新 | 屏幕取样数 | 提示和底色 | 四个命中及提示节点 |
| --- | --- | --- | --- | --- |
| 普通行 | 第 1–12 次 | 79 | 每次取样相同 | 保持原编号 |
| 置顶主管 | 第 13–15 次 | 32 | 每次取样相同 | 保持原编号 |
| 展开的隐藏行 | 第 16–18 次 | 21 | 每次取样相同 | 保持原编号 |

普通行图标命中区为 `x=136…151`。指针在左右内缘移动时提示持续显示，移到 `x=153` 时提示收起，行底色仍为 `(237,237,235)`。重新移入后提示再次出现，移出整行后底色恢复 `(244,244,243)`。点击图标会切换中间对话，指针移出后选中行保留 `(232,232,230)`。已逐张查看相应关键帧。[进入](screenshots/02-hover.png) · [内缘](screenshots/04-inside-edge.png) · [越过图标](screenshots/05-past-edge.png) · [离开行](screenshots/06-outside-row.png) · [点击选中](screenshots/07-selected.png)

原始指针记录保留命中矩形和取样值。提示文字区域的屏幕取样摘要与原生悬停截图逐一匹配。三个时段的节点核对均无移除重建。[指针与采样](artifacts/current-pointer.json) · [像素比对](artifacts/hover-pixels.json) · [节点与进度](artifacts/hover-nodes.json) · [原生 trace](logs/current-trace.log.gz) · [专项用例](artifacts/hover-native.test.tsx) · [隔离驱动](artifacts/capture.py)

## 正式验收结果

| 检查 | 结果 | 记录 |
| --- | --- | --- |
| `pnpm --silent verify check --run c31d35ce3b2c3710` | 退出码 0，9/9 项通过，失败和阻塞均为 0。包含两端类型检查、Rust Clippy、桌面 125/125、Agent 138/138、控制 CLI 20/20、规则测试 3/3 | [完整结果](artifacts/check.json) · [桌面测试](logs/ui-test.log) · [Agent 测试](logs/agent-test.log) · [控制 CLI 测试](logs/control-test.log) |
| `peer-directory --target native` | 退出码 0，两个原生窗口均通过，五张截图已逐张复核 | [原生结果](artifacts/peer-native.json) · [视觉复核](artifacts/review-submission.json) |
| `verify evidence report` | `status=passed`，`fresh=true`，`visualStatus=passed`，缺项与失败项均为空 | [正式验证记录](artifacts/evidence.json) · [实例停止记录](artifacts/stopped.json) |

初次全量检查发现新增测试快照缺少账号连接状态，隔离控制测试当时还遇到 `pi-durable` 依赖解析失败。补齐快照字段并等初始 Bot 可见后注入测试数据，重新加载实例，在同一最终指纹上完整重跑。最终两条侧栏专项回归和控制测试均通过。[初次检查](artifacts/check-initial.json) · [最终源码记录](artifacts/env-current.json)

## 复跑

在仓库根目录设置 `DEEPBOT_VERIFY_XVFB` 指向可执行的 Xvfb，启动隔离实例取得 `RUN_ID`，依次执行以下命令。专项驱动在新的隔离命名空间及私有显示中复用该实例的测试源码。冻结源码仅作为只读输入。

```sh
pnpm --silent verify env doctor
pnpm --silent verify env start
proof=test/sidebar/2026-11-27/041355-host-icon
python3 "$proof/artifacts/capture.py" "$RUN_ID" frozen
python3 "$proof/artifacts/capture.py" "$RUN_ID" current
pnpm --silent verify ui run peer-directory --target native --run "$RUN_ID"
pnpm --silent verify check --run "$RUN_ID"
pnpm --silent verify evidence review-input --run "$RUN_ID"
```

复核新一轮截图并按 verify 的复核格式提交对应摘要后，运行 `evidence report`，再执行 `env stop`。以上验收覆盖源码和隔离 Linux 原生窗口。生产桌面、实体双机、其他窗口系统和发布均在本轮范围之外。
