# Bot 配置

用户点聊天顶部的 Bot 名片打开右侧信息面板。在「配置」页签里改 Bot 的名字、人设与工作要求、模型来源/模型/思考等级、事项并发上限，管理关联文件夹，并从「规矩」弹窗管理规矩；例行从「动态」页签进入同一个弹窗。文本字段在回车或失焦时保存，重开面板后仍是新值。

## Sub-features

- `config-open` 点聊天顶部的 Bot 名片打开信息面板，切到「配置」。
- `config-instructions` 修改「人设与工作要求」并保存。
- `config-name` 修改「名字」，侧栏和名片随之更新。
- `config-concurrency` 修改「事项并发上限」，非正整数会报错（未写成场景）。
- `config-model` 模型来源、模型和思考等级选择器（`bot-config-engine`、`bot-config-model`、`bot-config-thinking`，未写成场景）。
- `config-folder` 关联一个已存在的文件夹，再移除。
- `config-rules` 在「规矩」弹窗里以紧凑卡片列表查看规矩，通过独立编辑弹窗新建与编辑规矩，即时切换启用开关且顺序保持稳定，并通过防误触确认删除规矩。
- `config-routines` 从「动态 → 暂无例行/管理例行」打开例行弹窗，新增一条定时例行，「即将进行」里出现它。
- `config-routine-relay` 在例行弹窗切换「事项完成后」挂接进行中事项，在「动态 → 即将进行」和「事项详情 → 完成后接力」可见；上游验收完成后自动接力发起阶段二，已触发例行移出「即将进行」并在「管理例行」置灰显示已触发。
- `config-supervisor` 侧栏菜单「设为主管」后在配置里「管理成员」（未写成场景）。

## How to get to it (user POV)

- 聊天区顶部居中的 Bot 名片（`id:bot-pill`）：点一下打开信息面板，再点一下关闭。
- 信息面板的三个页签：「动态」（`id:bot-info-tab-activity`）、「资料库」（`id:bot-info-tab-library`）、「配置」（`id:bot-info-tab-configuration`）。只有本机的、非共享的 Bot 才有「资料库」和「配置」页签。
- 「配置」里的「规矩」行（`id:bot-config-rules`）打开弹窗 `id:bot-configuration-dialog`。
- 「动态」里的「暂无例行」（`id:routines-empty`）或「管理例行」（`id:routines-manage`）打开同一个弹窗的例行分区。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。
- 当前选中的是「小菜」。

- **改人设并保存。** 运行 `pnpm --silent verify ui run bot-configuration --run <run>`。场景关闭再重开面板后，`id:bot-config-instructions` 的值仍是 `回答要简短 <token>`（`instructions-saved.png`）。
- **关联并移除文件夹。** 运行 `pnpm --silent verify ui run bot-folders --run <run>`。在 `id:bot-folder-input` 输入实例的数据目录（`{{data}}`），按 `id:bot-folder-add` 后出现 `id:bot-folder-remove-<路径>`（`folder-added.png`）；按它后该行消失（`folder-removed.png`）。
- **规矩管理。** 运行 `pnpm --silent verify ui run bot-rules --run <run>`。点 `id:rule-create` 打开独立编辑弹窗 `id:rule-editor-dialog`，新建「第一规矩`<token>`」与「第二规矩`<token>`」（`rule-editor-create.png`、`rule-list-compact.png`），切换启用开关与编辑改名为「第一规矩已改`<token>`」后顺序保持不变（`rule-editor-edit.png`），再点击删除并确认移除第一条规矩（`rule-after-delete.png`）。
- **新增定时例行。** 运行 `pnpm --silent verify ui run bot-routines --run <run>`。填 `id:routine-name`、`id:routine-prompt`（`id:routine-minutes` 默认 60），按 `id:routine-add` 后列表出现 `例行<token>`；关闭弹窗后，「动态」里变成「管理例行」，并列出即将进行的例行（`upcoming.png`）。
- **事项完成接力例行。** 运行 `pnpm --silent verify ui run routine-work-relay --run <run>`。先发起上游事项，再在「管理例行」将 `id:routine-trigger-kind` 切到「事项完成后」，选中 `id:routine-work-select` 并添加接力例行（`relay-draft.png`、`relay-added.png`）；「即将进行」显示 `等待「…」完成 · 一次`（`relay-upcoming.png`），「事项详情 → 完成后接力」可见关联条目（`work-detail-relay.png`）；上游验收通过后聊天出现阶段二自动接力回执（`stage2-relayed.png`），「即将进行」自动移出，「管理例行」显示 `已触发 · 「…」已完成` 且开关禁用（`relay-settled.png`）。
- **持久化。** 运行 `pnpm --silent verify api snapshot --run <run>`，从返回的 `file` 读：
  - `bots[0].instructions` 等于 `回答要简短 <token>`。
  - `rules` 里保留「第二规矩`<token>`」，已删除的「第一规矩已改`<token>`」不存在。
  - `routines` 里有 `name` 为 `例行<token>`、`enabled: true`、带 `nextRunAt` 的例行。
  - 文件夹移除后，`bots[0].folders` 不含该路径。
- **改名。** 运行 `printf '%s\n' 'await app.press("id:bot-pill");' 'await app.press("id:bot-info-tab-configuration");' 'await app.clear("id:bot-config-name");' 'await app.type("id:bot-config-name", "小菜R1");' 'await app.submit("id:bot-config-name");' 'await app.waitFor("text:小菜R1", { timeout: 20000 });' 'await app.screenshot(EVIDENCE + "/renamed.png");' | pnpm --silent verify ui steps --run <run> --name config-rename`（每次换掉 `R1`）。侧栏和名片都显示新名字。改名会让之后以「小菜」为前提的旅程失效，所以在单独的实例里跑，或者放在最后跑。

## Gotchas

- 文本框不能用 `press` 让它失焦，nsh/test 只能按可点击的控件。用 `submit`（等同回车）来提交 `AutoField`。
- 名字提交空值时什么都不保存，但输入框会一直空着，直到重开面板。「人设与工作要求」允许为空。
- 「事项并发上限」填非正整数（包括清空）时，会弹出错误提示「事项并发上限必须是正整数」，并恢复原值。
- 关联的文件夹必须真实存在并且是目录，否则会报「文件夹不存在」或「不是文件夹」。存的是 realpath，`id:bot-folder-remove-<路径>` 里用的也是它。行标题只显示最后一级目录名。
- 规矩和例行在弹窗里编辑，不在面板里。弹窗用 `label:关闭` 关闭。
- 例行的名称和内容都非空、并且分钟数大于 0，「添加」按钮才可用。重复间隔不能小于 1 秒。
- `id:bot-pill` 是开关：面板已经打开时再按一次会把它关上。
