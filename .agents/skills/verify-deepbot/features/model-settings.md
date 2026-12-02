# 模型设置

用户在「我的设置 → 模型」里查看按提供方分组的模型配置。展开提供方能看到每个配置，以及默认标记和测试、编辑、删除、设为默认等操作；「添加模型」打开编辑器，可以填写地址、拉取模型列表后保存。

## Sub-features

- `models-open` 从侧栏左下角账号打开设置，进入「模型」，显示摘要「N 个提供方 · N 个模型」。
- `models-list` 提供方分组可展开，显示其中的模型配置。
- `models-add` 「添加模型」打开编辑器，选提供方、填地址和模型 ID、拉取模型列表后保存。
- `models-edit` 编辑已有配置，例如把输入能力改成「文本和图片」（见 [聊天](./chat.md) 的 `chat-image`）。
- `models-delete` 删除一个非默认、未被 Bot 使用的配置，有系统确认框。
- `models-default` 把某个配置设为默认（未写成场景）。

## How to get to it (user POV)

- 侧栏左下角的账号行（`id:sidebar-account`，显示 `deepbot`）打开「我的设置」，左侧导航选「模型」（`id:settings-models`）。
- 新建 Bot 和 Bot 配置里的模型选择器只能选模型，不能管理配置。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。
- 全新实例里只有一个配置：id `default`，名称「默认模型」，在 OpenAI 分组下，模型 `verify-model`，并且是默认配置。

- **打开模型页并展开。** 运行 `pnpm --silent verify ui run model-settings --run <run>`。出现 `id:model-settings` 和 `id:model-summary`；按 `id:model-group-openai` 后出现 `verify-model`（`models.png`）。
- **添加模型。** 运行 `pnpm --silent verify ui run model-add --run <run>`。场景的顺序是：
  1. 选提供方「其他兼容服务」。
  2. 填名称 `fake-<token>`、地址 `{{modelUrl}}`、模型 ID `verify-model`。
  3. 按「拉取」（`id:model-fetch`）后，模型 ID 字段变成远端列表 `id:model-remote`（`editor-filled.png`）。
  4. 保存后编辑器关闭，「其他兼容服务」分组里出现 `fake-<token>`（`model-added.png`）。
- **删除模型。** 先用 `api snapshot --pick modelConfigs` 取到新配置的 id，再运行：

  ```bash
  printf '%s\n' 'app.onDialog(d => d.title === "删除模型配置" ? "删除" : null);' 'await app.press("id:sidebar-account");' 'await app.waitFor("id:settings");' 'await app.press("id:settings-models");' 'await app.waitFor("id:model-summary");' 'if (!app.shows("id:model-delete-<id>")) await app.press("id:model-group-custom");' 'await app.press("id:model-delete-<id>");' 'await app.waitFor("id:model-card-<id>", { timeout: 10000, state: "gone" });' | pnpm --silent verify ui steps --run <run> --name model-delete
  ```

  返回 `ok: true`，`app.dialogs()` 里记录了一个标题为「删除模型配置」、按钮为「取消」「删除」的确认框，快照里该 id 消失。
- **持久化旁证。** 运行 `pnpm --silent verify api snapshot --run <run> --pick modelConfigs`。`default` 的 `model` 是 `verify-model`，`baseUrl` 是 `env start` 返回的 `modelUrl`；新加的配置 `provider` 为 `custom`，`api` 为 `openai-completions`；`defaultModelConfigId` 仍是 `default`。
- **设为默认。** 尚未写成场景：按 `id:model-default-<id>` 后，快照里 `defaultModelConfigId` 应当变为该 id。这会改变之后新建 Bot 用的模型，所以放在单独的实例里做。

## Gotchas

- 提供方分组默认折叠。不先按 `id:model-group-<provider>`，就看不到具体的模型。新加配置保存后，分组有时会自动展开，场景里用 `raw` 步骤先判断再按。
- 编辑器里改提供方会清空模型 ID，并用预设值覆盖地址和 API 类型，所以必须**先选提供方**，再填地址和模型 ID。名称可以留空，留空时用模型 ID 当名称。
- 新配置的 id 是随机的（`model-desktop-<时间>-<n>-<随机>`），`model-delete-*`、`model-default-*` 之前要先从快照读 id。
- 删除默认配置不会弹确认框，只会弹出一个提示。有事项占用模型时，修改或删除都会被拒绝（「模型正在运行，请结束后再修改」）。
- 设置是模态框（`id:settings`），左侧导航只能在原生 GTK 上按，无头引擎会报 `no pressable view`。要在同一次驱动里操作别处，先按「关闭设置」（`label:关闭设置`）。
- 摘要文字会随之前场景加的配置变化。断言 `id:model-summary` 存在即可，不要写死「1 个提供方 · 1 个模型」。
