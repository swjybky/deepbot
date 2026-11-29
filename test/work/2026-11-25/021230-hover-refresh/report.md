# 事项进度刷新与悬停闪烁

- 2026-11-25，PST。基线为 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa` 加已验证的重命名草稿修复。原生对照使用 Ubuntu 26.04.1、GTK 4.22.4、NSH 0.4.0 (e626a8d)、GTK/X11、Cairo、私有 1440×900 Xvfb。应用窗口 1280×800，FFmpeg 60 帧/秒，X11 鼠标事件由 xdotool 注入。
- 从小菜聊天发 `DEEPBOT_VERIFY_CHAT_ACTIVITY`，在侧栏动态打开正在执行的事项。真实 `App.tsx` 启动隔离 Node sidecar，模型由 verify 实例 `91361a4c73e52de0` 的本地替身提供。受控对照使用相同原生组件的 FixtureApp，连续发送 18 条 `work.updated`，交替修改进度和阶段。

## 复现与修复

在摘要内部 (650, 207) 采样纯背景。鼠标进入时 RGB 从 `255,255,255` 变为 `246,246,245`。停在中央时，基线从实际进度更新开始变回白色，移动后会重新命中，连续刷新时呈现闪烁。静止且无更新、同一行边缘内连续移动均保持高亮。越过左边缘时才应在两种颜色间切换。

`nsh test --target linux --trace` 记录了第一次更新中旧弹窗 874 被移除，按钮 938 被销毁，并创建原生弹窗 972 和按钮 1036。连续 18 次更新先后出现 19 个弹窗、摘要按钮、进度按钮和动态列表事项行节点。只给共享 Modal 派生稳定的开关，原生弹窗不再重建，卡片仍被重建。再把共享 ActivityCard 的交互分支改为 NSH `<If>`，详情的停止、改派、代批入口也按实际布尔条件更新，完整保留同一事项的交互节点。正式提交的进度和标题仍随快照更新，弹窗开关和悬停动画配置保持原先取值。

这与模型设置草稿丢失共享节点重建机制。重命名的输入节点已收到正确文字，旧逻辑随后在快照刷新时重新回填草稿。两条路径见[输入问题证据](../../../sidebar/2026-11-25/020800-input-drafts/report.md)。

## 原生对照

| 操作 | 基线 | 修复后 |
| --- | --- | --- |
| 进入、静止悬停，无业务更新 | 底色保持高亮 | 底色保持高亮 |
| 同一边缘内移动 | 不发生额外变色 | 不发生额外变色 |
| 往返越过左边缘六次 | 每次真实越界产生一次切换 | 每次真实越界产生一次切换 |
| 指针固定在摘要，连续推进 18 次 Fixture 更新 | 首次更新约在 4.92 秒，摘要回到白色 | 从重入开始 453 帧持续高亮，约 12.07 秒鼠标真正离开才恢复白色 |
| 真实 sidecar 从执行中变为验收中 | 约 10.78 秒时指针仍在摘要内，底色退回白色 | 454 帧连续高亮，约 12.07 秒离开才恢复白色。协议确认同一事项进入验收中 |
| 移至弹窗关闭按钮、再离开 | 关闭按钮可命中 | 关闭按钮单独高亮，摘要恢复白色 |
| 展开内容和改派 | 节点更新可清掉本地交互 | 原生可展开，回归测试确认展开状态和已打开的改派菜单经过进度更新后保留 |

已实际打开对照帧。后台进入验收中时，标题文字和状态更新，修复后的内容边框、浅灰背景和停止/关闭控件位置稳定。

[基线录屏](artifacts/before.mp4) · [修复录屏](artifacts/after.mp4) · [基线截图](screenshots/before-during-refresh.png) · [修复截图](screenshots/after-during-refresh.png) · [离开截图](screenshots/after-exit.png)

[基线像素](logs/before-pixels.txt) · [修复像素](logs/after-pixels.txt) · [基线挂载](logs/before-trace-extract.txt) · [修复挂载](logs/after-trace-extract.txt)

[真实事项修复前](screenshots/real-before-review-hover.png) · [真实事项修复后](screenshots/real-after-review-hover.png) · [修复后真实像素](logs/real-after-pixels.txt) · [真实快照](artifacts/real-after-protocol.jsonl)

## 共用控件与适用范围

- `ActivityCard` 同时覆盖动态事项行、详情摘要、进度和代批卡。原生追踪直接覆盖同一事项的动态行、摘要、进度、停止、改派触发器和弹窗。事项从活动组移到结束组属于位置和容器实际变化。
- 共享 `Modal` 也用于设置、创建和重命名 Bot、资料预览和 Bot 配置。统一稳定开关，原生回归覆盖事项、模型设置、重命名以及其中的共享按钮。
- `Pressable`、`Button`、`IconButton`、`ActionRow`、`DisclosureRow`、`SelectField` 和侧栏各自提供原有的 hover/active 样式。已定位的节点替换发生在调用方分支和共享卡片，原生 GTK 与按键底层实现保持原取值。MCP 编辑另做全快照探针，草稿保留。其它入口的盘点为源码审查范围。
- NSH 0.4.0 的编译结果显示，普通 JSX 三元分支会在跟踪数据变化的表达式内构造节点，`<If>` 交给框架的条件原语。复用这类分支的 NSH 项目可按同法测节点身份。其它项目、宿主和渲染器暂无现场证据。
- [AGENTS.md](../../../../AGENTS.md) 已链接生效规则 [后台刷新与交互状态](../../../../design/layout.md#后台刷新与交互状态)，明确触发场景、禁止模式、对照操作和验证范围。

另在 GTK/Wayland 原生 Fixture 中用 NSH 悬停测试输入，连续三次更新仍保持弹窗 614、摘要 642、进度 704 三个原生节点，摘要取样保持 `246,246,245`。截图和节点记录可复查。鼠标进出轨迹和逐帧对照采用 X11。 [Wayland 悬停](screenshots/wayland-hover-enter.png) · [Wayland 刷新后](screenshots/wayland-hover-refresh.png) · [Wayland 节点记录](logs/wayland-hover.txt)

最终源码再次重跑相同指针轨迹和 18 条更新，摘要持续高亮 453 帧直至离开。补测代批进度从一条增加为两条，已展开区域保持展开。 [最终像素](logs/final-pixels.txt) · [最终节点](logs/final-mounts.txt) · [代批回归](logs/approval-update.log)

最终 `verify ui run work-flow --target native` 退出码 0，打开、展开、关闭和连续重开均通过。全量检查 9/9，`evidence report` 和截图复核状态均为 `passed`。 [事项场景日志](logs/final-work-flow.log) · [全量检查](../../../sidebar/2026-11-25/020800-input-drafts/artifacts/check.json) · [验收报告](../../../sidebar/2026-11-25/020800-input-drafts/artifacts/evidence-report.json)
