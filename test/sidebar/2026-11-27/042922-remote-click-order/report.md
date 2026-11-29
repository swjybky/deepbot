# 点击远端 Bot 后保持侧栏顺序

2026-11-27 在 Linux 原生窗口复现并修复。点击第三行的行程助手后，旧版本把它移到了第一行。修复后连续打开两个远端 Bot、查看历史、切到本机再切回，普通区始终按「地图助手、行李助手、行程助手」排列。选中态、聊天标题、正文和草稿均跟随点击目标。[工作区源码补丁](artifacts/workspace.patch) · [发行基线源码补丁](artifacts/product.patch)

![收到目录、打开行程助手和打开行李助手时的原生侧栏前后对照](screenshots/click-order-comparison.png)

## 复现与定位

基线是已验收发行版 `1.0.0-20261127.014434` 的独立源码副本。对照从发行清单核对了排序和目录实现的 SHA-256。原生场景使用两个宿主身份、独立账本、环回 Coordinator 和真实 sidecar。旅行电脑预存三份聊天，消息时间晚于三个 Bot 的创建时间。截图来自两个 NSH/GTK 原生窗口。另在独立 X11 显示上用系统鼠标点击，同时记录查看端协议、行节点和原生坐标。[发行清单](../../../../dist/local-1.0.0-20261127.014434/source-files.sha256) · [原生场景](artifacts/native-before.json) · [物理点击记录](artifacts/before-pointer.json)

| 操作 | 基线中地图、行李、行程的行顶 y | 修复后同三行的行顶 y |
| --- | --- | --- |
| 收到目录 | 170、232、294 | 170、232、294 |
| 打开行程并收到历史 | 232、294、170 | 170、232、294 |
| 打开行李并收到历史 | 232、170、294 | 170、232、294 |

基线的三个行节点分别为 766、790、814。位移期间这些编号、列表边界和侧栏原始目录的 ID 顺序都保持一致。点击只发出了会话历史相关命令。对端每次切换会清空上一会话的消息窗口，把当前会话最近一页放进合并快照。原先的侧栏用这个窗口里的消息时间重新排序，因此读回历史的 Bot 会升到首行。位置断言在基线返回 1，在修复候选返回 0。[基线断言](artifacts/before-assertions.json) · [修复后断言](artifacts/after-assertions.json) · [查看端协议](logs/before-wire.jsonl)

## 源码修复

- 普通区和展开的隐藏区按创建时间降序，同一时间沿用目录顺序。置顶区沿用置顶时间升序。消息可以更新摘要和未读状态，排序只读取 Bot 资料。[共享排序](../../../../dist/sidebar-order-35473/integrated/apps/desktop/ui/state/bots.ts) · [旧数据和同时间排序回归](../../../../dist/sidebar-order-35473/integrated/apps/desktop/tests/sidebar-order.test.tsx)
- 基线收到远端手动置顶的成功回执后，查看端仍把该 Bot 放在普通区。轻量目录遗漏了 `pinned` 和 `pinnedAt`，目录变更检测也遗漏了这两个字段。现在所属电脑会推送置顶及取消置顶，重新连接后读回其保存的顺序。旧版目录可继续按缺省值读取，已有账本无需迁移。两端更新后才具备完整的远端置顶回显。[目录字段](../../../../dist/sidebar-order-35473/integrated/packages/agent/src/multihost/peer-directory.ts) · [目录变更检测](../../../../dist/sidebar-order-35473/integrated/packages/agent/src/multihost/manager.ts)
- 在已有双宿主场景加入连续开聊、历史到达后的行号断言、来回切换时的草稿和主动置顶回归。本机发送消息时的稳定排序也有桌面回归用例。[双宿主场景](../../../../dist/sidebar-order-35473/integrated/tools/control/scenarios/peer-directory.json) · [本机回归](../../../../dist/sidebar-order-35473/integrated/apps/desktop/tests/shell.test.tsx)

## 组合候选验收

| 验收项 | 实际结果 |
| --- | --- |
| 对话和草稿 | 两个远端 Bot 均打开各自真实历史。切回时分别恢复「行程草稿」「行李草稿」。本机 Bot 在普通区和置顶区均能打开，「本机草稿」也能切回恢复。两端都成功从侧栏进入对方的 Bot。[双窗口日志](logs/integrated-native.log) · [反向窗口](screenshots/integrated-reverse-route.png) · [本机草稿](screenshots/integrated-pointer-local-repin.png) |
| 手动置顶与已有顺序 | 拖入行李助手后，原有两个置顶按原序排列，新增卡片排在后面。重启所属电脑的隔离 sidecar，离线和重连后的三张卡片坐标一致。拖出行李助手后回到第二行，组内拖动保留行序。将本机 Bot 取消置顶再置顶后，它排在此前的置顶 Bot 后。[拖入](screenshots/integrated-pointer-pin.png) · [拖出](screenshots/integrated-pointer-unpin.png) · [原生坐标与命令断言](artifacts/integrated-assertions.json) |
| 鼠标悬停和边缘 | 指针在远端普通行、本机置顶卡片上各静止经历 8 次已显示的对端目录刷新。分别取得 48、49 次背景取样，所有取样均为 RGB(237, 237, 235)，被观察节点的移除数均为 0。左右边缘内保持悬停，移出 1 像素恢复底色，移回后重新高亮。[指针轨迹](artifacts/integrated-pointer.json) · [原生节点跟踪](logs/integrated-pointer-trace.log.gz) |
| 全量检查 | `pnpm --silent verify check --run c9c87301a30a2e62` 的 9 项全部通过，其中 Agent 138 项、桌面 127 项、控制 CLI 20 项、规则测试 3 项。另跑 Coordinator 类型检查及 9 项测试，均通过。9 张原生截图已逐张复核，`evidence report` 为 `passed`。[全量结果](artifacts/check-integrated.json) · [Coordinator 测试](logs/integrated-coordinator-tests.log) · [验收报告](artifacts/evidence.json) |

## 交付和实测范围

源码交付在独立副本。发行版代码用产品补丁，当前项目源码用工作区补丁，二者各自通过 `git apply --check`。本次修复、《简化侧栏 Bot 的电脑来源标记》和《优化侧栏拖拽 Bot 到置顶区的响应》的六种应用顺序得到相同的 12 个相关文件。在当前已含来源图标的源码副本上，调换另外两份补丁的应用顺序，结果也逐文件匹配实际验收的组合候选。[合并核验](artifacts/compatibility.json) · [改动路径和哈希](artifacts/merge-manifest.json)

本轮在 Linux x86_64、私有 X11 显示和隔离测试数据上执行。当前环境没有连接 Mac，macOS 和 Linux 共用本次修正的排序与目录代码。Mac 真机的点击、滚动和系统指针未实测。本次交付包括源码和验证证据，未安装或发布应用。[平台记录](artifacts/platforms.json)

在组合候选根目录复验，可执行以下命令。指针驱动将新截图和日志写入临时证据目录。

```sh
ARCHIVE=/home/swj/project/deepbot/test/sidebar/2026-11-27/042922-remote-click-order
PROOF=$(mktemp -d)
mkdir -p "$PROOF"/{artifacts,logs,screenshots}
cp "$ARCHIVE"/artifacts/{pointer.py,pointer.test.tsx,pointer-peer.mjs,pointer-wire.mjs,assert-order.py} "$PROOF/artifacts/"
export DEEPBOT_VERIFY_XVFB=/var/tmp/deepbot-xvfb.QQmuTl/usr/bin/Xvfb
R=$(pnpm --silent verify env start | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).runId')
pnpm --silent verify ui run peer-directory --target native --run "$R"
python3 "$PROOF/artifacts/pointer.py" "$R" integrated
python3 "$PROOF/artifacts/assert-order.py" integrated
pnpm --silent verify check --run "$R"
pnpm --silent verify env stop --run "$R"
```
