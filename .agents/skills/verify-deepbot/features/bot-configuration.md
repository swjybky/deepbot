# Bot 配置

用户点聊天顶部的 Bot 名片打开右侧信息面板。「配置」页签收拢为 4 大语义分组（身份与基础、模型与执行、能力与目录、派工自动化与协作权限）：名称支持行内编辑，形象工坊、人设多行编辑与技能配置以独立弹层展开，模型以摘要卡折叠展示三项联动，并发上限采用紧凑步进器，关联文件夹区分只读系统目录与项目目录并提供原生目录选择器和手动路径入口，规矩、例行、主管成员、所属团队、对外分享和预留权限代批入口统一收口。

## Sub-features

- `config-open` 点聊天顶部的 Bot 名片打开信息面板，切到「配置」。
- `config-instructions` 点「人设与工作要求」摘要行（`id:bot-config-instructions`）打开宽幅多行编辑弹层（`id:bot-instructions-modal`）修改并保存。
- `config-avatar` 点基础身份卡头像或「形象工坊」（`id:bot-config-avatar-open`）打开形象工坊弹层（`id:bot-avatar-modal`）定制 Bloub 外观或自定义图片。
- `config-name` 修改「名字」，侧栏和名片随之更新。
- `config-concurrency` 通过「事项并发上限」步进器（`id:bot-config-max-concurrent-dec` / `id:bot-config-max-concurrent-inc`）调整并发数，保持正整数边界。
- `config-model` 单张摘要卡（`id:bot-config-model-summary`）展示当前引擎/模型/思考等级与异常/降级提示，点击展开三项联动选择器（`bot-config-engine`、`bot-config-model`、`bot-config-thinking`）。
- `config-folder` 区分只读系统目录与项目目录，标题行「+ 添加」（`id:bot-folder-pick`）调用原生目录选择器，底部保留手动路径输入框（`id:bot-folder-input`）关联和移除。
- `config-rules` 在「配置」里的派工规矩紧凑摘要卡片组（`id:bot-config-rules-card`）直接查看前 3 条并快捷启停（`id:bot-config-rule-toggle-<id>`），点击条目、`+ 新建`（`id:bot-config-rules-new`）或管理全部（`id:bot-config-rules`）进入单层双栏规矩工作台（`id:rule-workbench`），支持实时自然语言预览（`id:rule-live-preview`）、关键词芯片增删、Herdr 双列字段、稳定顺序与底部显式确认删除。
- `config-routines` 在「配置」里的例行任务紧凑摘要卡片组（`id:bot-config-routines-card`）直接查看并快捷启停（`id:bot-config-routine-toggle-<id>`），从「配置」或「动态 → 暂无例行/管理例行」进入单层双栏例行工作台（`id:bot-config-routines-editor`），区分「定时」与「事项接力」模式，提供快捷时间预设（`id:routine-presets`）与底部显式确认删除（`id:routine-editor-delete`）。
- `config-routine-relay` 在例行工作台切换「事项完成后接力」（`id:routine-mode-work-done`）挂接进行中事项，在「动态 → 即将触发」和「事项详情 → 完成后接力」可见；上游验收完成后自动接力发起阶段二，已触发例行移出「即将触发」并在例行工作台归入已结束区（`id:routine-settled-group`）置灰。
- `config-collab` 在「协作与权限」卡片统一查看与直达主管成员（`id:manage-members`）、所属团队（`id:bot-config-team`）、对外分享（`id:bot-config-share`）与权限代批预留入口（`id:bot-config-approval`）。

## How to get to it (user POV)

- 聊天区顶部居中的 Bot 名片（`id:bot-pill`）：点一下打开信息面板，再点一下关闭。
- 信息面板的三个页签：「动态」（`id:bot-info-tab-activity`）、「资料库」（`id:bot-info-tab-library`）、「配置」（`id:bot-info-tab-configuration`）。只有本机的、非共享的 Bot 才有「资料库」和「配置」页签。
- 「配置」里的「派工规矩」（`id:bot-config-rules`）与「例行任务」（`id:bot-config-routines`）打开弹窗 `id:bot-configuration-dialog`；「动态」里的「暂无例行」（`id:routines-empty`）或「管理例行」（`id:routines-manage`）也打开同一个例行弹窗。
- 「配置」里的「形象工坊」（`id:bot-config-avatar-open`）、「人设与工作要求」（`id:bot-config-instructions`）、「共享技能」（`id:bot-config-skills`）分别打开 `id:bot-avatar-modal`、`id:bot-instructions-modal`、`id:bot-skills-modal`。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。
- 当前选中的是「小菜」。

- **改人设并保存。** 运行 `pnpm --silent verify ui run bot-configuration --run <run>`。点 `id:bot-config-instructions` 打开多行编辑弹层，在 `id:bot-config-instructions-input` 输入 `回答要简短 <token>` 并点 `id:bot-config-instructions-save`（`instructions-modal.png`），关闭再重开面板后 `id:bot-config-instructions-preview` 仍显示新值（`instructions-saved.png`）。
- **定制形象。** 运行 `pnpm --silent verify ui run bot-avatar --run <run>`。新建自定义头像 Bot 后在「配置」点 `id:bot-config-avatar-open` 打开形象工坊弹层，切回 Bloub 形象并修改材质/轮廓/表情/配色（`bot-config-bloub-editor.png`）。
- **关联并移除文件夹。** 运行 `pnpm --silent verify ui run bot-folders --run <run>`。在 `id:bot-folder-input` 输入实例的数据目录（`{{data}}`），按 `id:bot-folder-add` 后出现 `id:bot-folder-remove-<路径>`（`folder-added.png`）；按它后该行消失（`folder-removed.png`）。
- **规矩管理。** 运行 `pnpm --silent verify ui run bot-rules --run <run>`。点 `id:bot-config-rules-new` 打开单层双栏规矩工作台 `id:rule-workbench`，用关键词芯片添加并移除临时词、验证实时自然语言预览（`rule-workbench-create.png`），新建「第一规矩`<token>`」与「第二规矩`<token>`」（`rule-workbench-list.png`），切换启用开关与编辑改名为「第一规矩已改`<token>`」后顺序保持不变（`rule-workbench-edit.png`），再点底部显式删除并确认移除第一条规矩（`rule-after-delete.png`），关闭工作台后在侧栏摘要卡片组直接开关第二条规矩（`rule-sidebar-summary.png`）。
- **新增定时例行。** 运行 `pnpm --silent verify ui run bot-routines --run <run>`。在单层双栏例行工作台点定时快捷预设 `id:routine-preset-daily-morning`、填 `id:routine-name`、`id:routine-prompt` 并点 `id:routine-save` 创建（`routine-draft.png`、`routine-added.png`）；关闭后「动态」列出即将触发的例行（`upcoming.png`），切到「配置」可见例行紧凑摘要卡片组并能用行内开关直接启停（`routine-sidebar-summary.png`）。
- **事项完成接力例行。** 运行 `pnpm --silent verify ui run routine-work-relay --run <run>`。先发起上游事项，再在例行工作台点 `id:routine-mode-work-done` 切到「事项完成后接力」，选中 `id:routine-work-select` 并保存（`relay-draft.png`、`relay-added.png`）；「即将触发」显示 `等待「…」完成 · 一次`（`relay-upcoming.png`），「事项详情 → 完成后接力」可见关联条目（`work-detail-relay.png`）；上游验收通过后聊天出现阶段二自动接力回执（`stage2-relayed.png`），「即将触发」自动移出，例行工作台归入 `id:routine-settled-group` 显示 `已触发 · 「…」已完成` 且开关禁用（`relay-settled.png`）。
- **持久化。** 运行 `pnpm --silent verify api snapshot --run <run>`，从返回的 `file` 读：
  - `bots[0].instructions` 等于 `回答要简短 <token>`。
  - `rules` 里保留「第二规矩`<token>`」，已删除的「第一规矩已改`<token>`」不存在。
  - `routines` 里有 `name` 为 `例行<token>`、`enabled: true`、带 `nextRunAt` 的例行。
  - 文件夹移除后，`bots[0].folders` 不含该路径。
- **改名。** 运行 `printf '%s\n' 'await app.press("id:bot-pill");' 'await app.press("id:bot-info-tab-configuration");' 'await app.clear("id:bot-config-name");' 'await app.type("id:bot-config-name", "小菜R1");' 'await app.submit("id:bot-config-name");' 'await app.waitFor("text:小菜R1", { timeout: 20000 });' 'await app.screenshot(EVIDENCE + "/renamed.png");' | pnpm --silent verify ui steps --run <run> --name config-rename`（每次换掉 `R1`）。侧栏和名片都显示新名字。改名会让之后以「小菜」为前提的旅程失效，所以在单独的实例里跑，或者放在最后跑。

## Gotchas

- 文本框不能用 `press` 让它失焦，nsh/test 只能按可点击的控件。用 `submit`（等同回车）来提交 `AutoField`。
- 名字提交空值时什么都不保存，但输入框会一直空着，直到重开面板。「人设与工作要求」允许为空。
- 「事项并发上限」使用正整数步进器（最小值 1，不可减至非正整数）。
- 关联文件夹标题行「+ 添加」（`id:bot-folder-pick`）拉起原生目录选择框；自动化场景无法点系统弹窗，沿用底部 `id:bot-folder-input` 手填路径。关联目录必须真实存在且是目录，存的是 realpath，`id:bot-folder-remove-<路径>` 里用的也是它。行标题只显示最后一级目录名。
- 规矩和例行支持在侧栏紧凑摘要卡片组里快捷启停，完整编辑与显式删除在单层双栏工作台弹层里完成。弹层用 `label:关闭` 关闭。
- 例行的名称和内容都非空、定时时间合法且晚于当前时间（或接力模式选中了进行中上游事项），保存按钮才可用。重复间隔不能小于 1 秒。
- `id:bot-pill` 是开关：面板已经打开时再按一次会把它关上。
