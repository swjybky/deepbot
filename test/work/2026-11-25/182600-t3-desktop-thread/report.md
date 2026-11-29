# T3 Code 桌面线程跳转验证

- 2026-11-25，America/Los_Angeles。代码基线为 `4a5ac0b` 上的工作区。
- Linux GTK/X11，NSH 0.4.0，安装的 T3 Code Nightly 0.1.12-nightly.20261124.5178。验收窗口使用私有 Xvfb 和独立的 T3 数据、XDG 配置和注册表。
- DeepBot verify 实例为 `71bad4f5f6cfdec3`，源码指纹为 `2eb584c678c0e75a3178ee8b01040d92a59d06f5d3037b1748062b1b780e66f9`。跨应用导航由同一份实现的补充原生宿主验证，DeepBot 事项卡使用合成快照，T3 线程和请求由安装的真实 T3 服务持有。
- 标准 `work-flow` 场景走正式入口和隔离 Node sidecar，从动态打开、展开、关闭与重开事项详情。该场景使用本地替身模型。

## 复现与修复

旧对话请求卡从 `t3_thread_launch` 回执保存 `sessionRef.url`，并把报告中的 `externalUrl` 直接交给通用 `openUrl`。在隔离卡上点「打开 T3 Code」时，实测发出 `https://app.t3.codes/threads/…`。本机 GIO 的 HTTPS 默认处理器为 Chrome，T3 协议处理器指向已安装的 Nightly。事项详情在本工作区通过进度字段显示同一请求的文字。 [修改前复现日志](logs/before-https.log) · [安装包与协议处理器读回](logs/installed-desktop-and-handlers.log)

事项详情与对话现在共用 [T3 跳转按钮](../../../../apps/desktop/ui/components/T3ThreadButtons.tsx)。[路由逻辑](../../../../apps/desktop/ui/state/t3-thread.ts) 按请求原派工读取执行器和线程，要求线程 ID 与原链接匹配。内置回环连接按原环境和线程 ID 生成官方桌面链接。远端和非回环连接缺少桌面侧连接确认时，保留原网页作为显式入口。旧记录继续使用已有回执，旧快照缺少本机连接标记时显示回退。普通外链沿用系统网页打开逻辑。 [T3 官方路由源码](https://github.com/pingdotgg/t3code/blob/main/packages/shared/src/promptLinks.ts)

安装包的桌面主进程在启动参数和第二实例事件中均消费该协议。补充原生点测发现 GTK URI 打开接口可弹出应用选择器，因此 [Linux 启动器](../../../../apps/desktop/src/t3_link.rs) 使用 GIO 向已注册的协议处理器交接。桌面入口使用系统注册的处理器，测试中用于观测启动参数和渲染路由的包装器只在私有 XDG 目录中注册。 [GTK 对照截图](screenshots/gtk-opener-comparison.png) · [T3 官方桌面入口源码](https://github.com/pingdotgg/t3code/blob/main/apps/desktop/src/app/DesktopClerk.ts)

## 验收

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| 旧行为 | 点击发出原 HTTPS 链接 | [复现命令结果](logs/before-https.log) |
| 已打开的 T3 桌面 | 原进程切到前台，从对照线程切到目标线程。渲染路由与环境和线程 ID 一致 | [窗口和路由日志](logs/warm-navigation.log) · [T3 截图](screenshots/t3-warm.png) |
| T3 冷启动 | 点击前无 T3 窗口及调试监听。点击后新进程启动，目标线程出现在前台 | [冷启动日志](logs/cold-navigation.log) · [T3 截图](screenshots/t3-cold.png) |
| 桌面待答复请求 | T3 官方 Codex 测试提供方生成一条问题。点击后定位该线程并显示待答复卡，T3 读回 `pendingRequestCount: 1` | [导航及读回](logs/pending-navigation.log) · [点击前](artifacts/pending-proof.json) · [点击后](artifacts/pending-after-click.json) · [T3 截图](screenshots/t3-pending.png) |
| 无协议处理器 | 独立 GIO 配置确认无默认处理器。点击后原生浮层显示安装及协议原因，卡片出现独立「在浏览器打开」，前台仍是 DeepBot | [运行日志](logs/no-protocol-handler.log) · [原生截图](screenshots/no-protocol-handler.png) |
| 启动器调用超时 | 私有环境用测试启动器模拟无响应，五秒后原生浮层提示调用失败，卡片提供原线程的浏览器入口 | [启动器日志](logs/launcher-timeout.log) · [原生截图](screenshots/launcher-timeout.png) |
| 路由、共用入口和刷新 | 4 个专项用例通过。对话和详情传递相同的环境与线程 ID。远端、非回环和缺映射场景在第二次明确点击时才发出原网页链接。错线程和含凭据的 URL 被拒绝，刷新保留回退，解决请求后移除按钮。普通网页仍发出原外链 | [专项测试日志](logs/focused-regression.log) |
| 刷新时的原生悬停 | 同一事项的四次更新期间，浏览器按钮的背景色及两个操作的原生节点保留。鼠标移到「打开 T3 Code」后，高亮随指针切换 | [像素与节点读回](artifacts/hover-readback.txt) · [原生 Trace](logs/native-hover-trace.log) |
| 标准原生事项流程 | 退出码 0。打开、展开、关闭及两次重开通过。图片逐张复核，核对普通事项的列表、布局和遮罩 | [原生脚本](logs/native-work-flow-1795659976485-b58f3765.log) · [场景 JSON](artifacts/final-work-flow.json) · [视觉复核](artifacts/review.json) |
| 快照 | 读取 `t3.desktopLocal: true`，配置无需写回原派工记录。远端投影为 false 由连接器用例覆盖 | [脱敏快照](artifacts/connector-projection.json) |

对照 [按钮](../../../../design/components/button.md) 和[反馈](../../../../design/components/feedback.md) 原图。待回复卡按钮使用小号胶囊，失败提示悬浮在详情上方并完整换行，浏览器按钮留在同一卡片。 [点击前](screenshots/work-detail.png) · [回退状态](screenshots/no-protocol-handler.png)

## 检查与范围

- `pnpm --silent verify check --run 71bad4f5f6cfdec3` 退出码 0，9 项全部通过。Agent 107/107，桌面 99/99，控制 CLI 15/15。标准场景和视觉复核状态均为 `passed`。 [全量结果](artifacts/check.json) · [verify 报告](artifacts/evidence-report.json)
- 暖启和冷启动均使用隔离 X11 档案。跨应用点测使用合成 DeepBot 事项快照和安装的 T3 桌面，T3 待答复由官方测试提供方生成。安装包的初始导航样本包含该档案的模型提供方提示，待答复样本另有实际问题和读回证据。正式 DeepBot 窗口未用于验收。
- 远端与旧映射边界在专项用例中通过，已连接远端的桌面定位、Wayland 和其他桌面系统未实测。系统接受交接后，T3 协议没有给调用方提供可用的线程导航回执，本轮以原生窗口、渲染路由及 API 读回确认效果。
