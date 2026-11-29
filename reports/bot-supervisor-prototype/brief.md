# 主管配置设计与执行任务书

本轮交付供用户评审的独立 HTML 原型。产品实现待设计确认。

## 先读

- [AGENTS.md](../../AGENTS.md)、[ccs-mode](../../.agents/skills/ccs-mode/SKILL.md)、[指挥剧本](../../.agents/skills/playbooks/command.md)、[verify](../../skills/verify/SKILL.md)
- [功能地图](../../references/features/README.md)、[侧栏管理](../../references/features/sidebar.md)、[Bot 配置](../../references/features/bot-configuration.md)
- [设计入口](../../DESIGN.md)、[布局](../../design/layout.md)、[侧栏](../../design/sidebar.md)、[Token](../../design/tokens.md)、[列表](../../design/components/list.md)、[按钮](../../design/components/button.md)、[弹窗](../../design/components/dialog.md)、[Tab](../../design/components/tabs.md)
- [主管可行性调查](../bot-supervision-investigation-2026-11-25/report.md)、[主持线程设计稿](design.html)

## 现有入口与设计决定

1. [Sidebar.tsx](../../apps/desktop/ui/features/sidebar/Sidebar.tsx) 的原生菜单由 `showBotMenu` 统一处理置顶头像、列表行和隐藏行。右键只打开菜单，直到选中主管有关操作才切换到该 Bot。把「设为主管」或「管理成员」放在「重命名 Bot」之后，保留原有项目和顺序。普通 Bot 选择「设为主管」后立即标记为主管，切到目标 Bot 并打开右侧「配置」，初始成员为空。左侧名字旁用小号灰色「主管」标明角色。
2. [BotInfoPanel.tsx](../../apps/desktop/ui/features/bot-info/BotInfoPanel.tsx) 保留「动态 / 资料库 / 配置」。[BotConfiguration.tsx](../../apps/desktop/ui/features/bot-info/BotConfiguration.tsx) 的现有表单原顺序保留。只有主管在「配置」顶部显示「主管」分组。空分组整行显示「暂无成员」并可打开管理。已有成员展示头像、名称与简短职责，同组末行显示「管理成员」和「N 个 Bot」，整行可点。
3. 右键主管「管理成员」与右侧管理行打开同一个「<Bot 名> · 管理成员」弹窗。右键另一条 Bot 时以菜单目标的稳定 ID 定位，先进入其「配置」，保存、取消或关闭后留在该页。弹窗使用名单多选，每项显示头像、名称、职责和复选状态。已保存成员回填。页脚左边实时显示「已选 N 个 Bot」，右边为「取消」与「保存」。名单变化时才可保存。取消、按 Esc、点关闭或遮罩均丢弃本次草稿。保存一次性应用新增和移除，可存空名单。
4. 名单数量直接来自勾选的 Bot。原型按单层、每个成员仅一位主管演示。候选名单排除所有主管和已归属其他主管的 Bot。已有上级的成员须先从上级名单移除才可被设为主管。关系规则是评审假设。成员职责仅为合成的简短团队信息。
5. 桌面默认画板 1280×800，左右栏 280/320，右栏内边距 16，可收缩到 240，配置分组占满内宽。复用暖中性色、1px 浅描边、14px 卡片、18px 弹窗、30px Tab 和胶囊按钮。弹窗最大宽 560，高度不超过 620 且正文可滚动。选中态用中性底色和复选标记，Bot 色主要用于头像和聊天。原型近似系统菜单的视觉，实际原生交互待产品实现验收。

## Codex 执行范围

- 在 `reports/bot-supervisor-prototype/` 内交付 `index.html`、可复跑的无头浏览器交互脚本、截图与结构化执行结果。HTML 通过 `file://` 直接打开，资源全本地或内联，无服务器、无外网请求、无实际 Bot 数据。状态存页面内存，刷新返回演示初始状态。
- 合成 Bot 为小器（项目协调）、小研（资料调研与整理）、小构（原型与实现）、小验（验证与验收）。小器默认普通 Bot，可直接在左侧列表右键。可增加一名预设主管，验证对非当前主管的右键操作按目标 ID 打开正确配置。保留代表性现有界面作为设计参照，交互范围限于原型路径。
- 保留原型对应的入口定位符 `bot-<id>`、`bot-pill`、`bot-info`、`bot-configuration`。新增 `supervisor-group`、`manage-members`、`member-dialog`、`member-<id>`、`member-count`，便于脚本自动操作。
- 使用新建临时浏览器上下文和 headless Chromium。禁止操作用户鼠标键盘、打开或切换用户窗口、连接已有桌面或浏览器会话、抓屏、启动 DeepBot `self` 或实际 sidecar。仅可读取已有仓库验收图作参照。禁止写入其他仓库路径以及删除、提交、发布或修改正式产品。

## 验收

1. 在 1280×800 以真实右键及点击顺序验证普通 Bot 的菜单和配置、设为主管、空态、两处入口打开同一弹窗、选择两位、保存后两个成员和计数一致、重开回填、取消移除保留原状态、保存移除、清空后的空态。顺带验证无变化时禁用保存，按 Esc 或关闭的草稿取消语义。
2. 验证跨 Bot 右键选择的目标身份、草稿和保存状态不串；确认较窄的右侧栏文字和操作均可用。记录页面错误及外网请求数量。
3. 截图至少包括普通 Bot 右键、空态配置、主管右键、勾选两位的弹窗、保存后右侧名单。截图须从真实操作后状态生成。输出脚本复跑方式、检查结果、截图绝对路径及和设计稿的差异。
4. 主持线程独立重跑交互、逐张看关键截图，并运行 `pnpm --silent verify check`。原型无后端协议，前后状态以页面内容与交互记录为证。
