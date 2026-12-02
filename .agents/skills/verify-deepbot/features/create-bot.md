# 创建 Bot

用户从侧栏右上角的「+」打开对话框。在「创建新 Bot」页填名字、选形状与颜色、选模型来源、模型和思考等级，点「创建」后对话框关闭，新 Bot 出现在侧栏并被选中。「导入 Bot」页用别人分享的链接导入，需要先登录账号。

## Sub-features

- `create-open` 点侧栏「+」打开对话框，默认在「创建新 Bot」页。
- `create-submit` 填名字后点「创建」，侧栏出现该 Bot 并选中它。
- `create-disabled` 名字为空时「创建」不可用。
- `create-model` 模型来源、模型和思考等级选择器（`create-bot-engine`、`create-bot-model`、`create-bot-thinking`，未写成场景）。
- `create-import-logged-out` 未登录时「导入 Bot」页提示先登录，「去登录」打开设置的「连接」分区。
- `create-import-redeem` 登录后粘贴分享链接导入（无法在隔离实例里覆盖）。

## How to get to it (user POV)

- 侧栏顶部右侧的「+」按钮（`id:sidebar-create`）。
- 对话框顶部的「创建新 Bot」（`id:create-bot-tab-create`）和「导入 Bot」（`id:create-bot-tab-import`）两个页签。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。

- **打开、填写、提交。** 运行 `pnpm --silent verify ui run create-bot --run <run>`。证据里的 `dialog-filled.png` 显示对话框和填好的名字。按 `id:create-bot-submit` 后 `id:create-bot-name` 消失，侧栏出现 `验证助手<token>`（`created.png`）。
- **名字为空不可用。** 运行 `printf '%s\n' 'await app.press("id:sidebar-create");' 'await app.waitFor("id:create-bot-name");' 'if (app.enabled("id:create-bot-submit")) throw new Error("submit enabled with empty name");' 'await app.screenshot(EVIDENCE + "/empty.png");' | pnpm --silent verify ui steps --run <run> --name create-empty`。返回 `ok: true`。
- **未登录时导入。** 运行 `pnpm --silent verify ui run create-bot-import --run <run>`。导入页显示「登录账号后可以导入别人分享的 Bot」和「去登录」（`import-logged-out.png`）。按「去登录」后，创建对话框关闭，「我的设置」打开（`login-settings.png`）。
- **持久化。** 运行 `pnpm --silent verify api snapshot --run <run> --pick bots`。数组里有 `name` 为 `验证助手<token>` 的 Bot，`id` 形如 `bot-desktop-…`，`modelConfigId` 指向默认模型配置。
- **登录后导入。** 无法覆盖。需要三样东西：已登录的账号（快照里 `account.loggedIn` 为真）、另一个账号生成的分享链接、能回应 `share.inspect` 和 `share.redeem` 的协调服务。隔离实例三样都没有。报告写「未验证：缺登录账号与分享链接」。

## Gotchas

- 创建后新 Bot 会被选中（`state/bots.ts` 在创建后调用 `currentBotId.set`），所以它的名字会同时出现在侧栏和聊天顶部的名片上，`text:<名字>` 会匹配到两个控件。限定在侧栏里查找：`id:sidebar-column >> text:<名字>`。
- 每次界面启动都会回到默认 Bot「小菜」，上一次驱动选中的 Bot 不保留。
- 「创建」可用要同时满足两个条件：名字非空，并且选中了一个存在的模型配置或一个本机智能体。假模型配置是实例首次启动时导入的，所以全新实例里两个条件都满足。
- 本机若装了 `agy`（反重力），模型来源里会出现它。场景不要依赖它是否存在。
