# 聊天

用户在底部输入框给当前 Bot 发消息，可以带文件、图片附件，也可以引用一条消息作答。消息立刻出现在对话里，输入框清空，Bot 经后台调用模型后把回复显示在对话中。

## Sub-features

- `chat-send-button` 点「发送」按钮发出草稿。
- `chat-send-enter` 在输入框里回车发出草稿（原生无法证明，见 Gotchas）。
- `chat-reply` Bot 的回复出现在用户消息下方。
- `chat-draft-clear` 发出后输入框清空。
- `chat-model-input` 后台把用户原话交给模型。
- `chat-attach-file` 粘贴文件作为附件发送，气泡里显示文件行。
- `chat-attach-image` 粘贴图片作为附件发送。前提是模型的输入能力为「文本和图片」，否则发送失败。
- `chat-image-gallery` 点击对话中的图片打开查看器后，通过底部左右图标在当前对话的多张图片之间切换上一张/下一张，单图与首尾边界禁用对应按钮。
- `chat-file-link-download` 点击工作区文本/JSON 超链接在 FileViewer 中显示格式标签与「下载到本地」按钮；右键工作区文件/文件夹超链接弹出菜单含「下载到本地」。
- `chat-file-open-default` 本机存在的 `.html` 与文件链接在右键菜单和预览弹窗顶部均显示「使用默认应用打开」（`id:preview-open-default`），不存在路径与远端链接隐藏该项。
- `chat-send-failed` 附件发送失败的气泡显示错误、「重试」和「移除」，按「移除」后气泡消失。
- `chat-quote` 鼠标悬停在消息上，点「回复」引用它，输入框上方出现「回复：…」，发出的消息带引用。
- `chat-copy` 鼠标悬停在 Bot 回复上，直接点「复制」图标按钮一键复制原文并提示「成功：已复制回复」，操作按钮后方同时显示发送/回复时间。
- `chat-history` 「加载更早的消息」和「回到底部」（未覆盖，见 Gotchas）。
- `chat-header-activity` 聊天顶栏 Bot 胶囊右侧显示当前 Bot 正在执行事项数量的圆形计数徽章（0 件弱化、>0 高亮、>99 显示 `99+`），点击就地弹出锚定浮层查看「正在执行的事项」与「即将进行的例行」且不打开右侧信息面板。

## How to get to it (user POV)

- 聊天区顶栏 Bot 头像胶囊（`id:bot-pill`）右侧的圆形计数徽章（`id:chat-header-work-badge`），点击展开浮层（`id:chat-header-activity-popover`），再次点击、按 `Esc` 或点击外部区域收起。
- 聊天区底部的输入框（占位文字「给 小菜 发消息」）和右侧的「发送」按钮。
- 在输入框里按回车。
- 输入框左侧的「+」（`id:composer-add-attachment`）弹出菜单「添加图片」/「添加文件」，打开系统选择器。
- 往输入框粘贴文件或图片。
- 点击对话气泡中的图片打开图片查看器，底部控制栏左侧有「上一张」（`id:preview-image-prev`）、位置计数（`id:preview-image-position`）和「下一张」（`id:preview-image-next`）。
- 鼠标悬停在消息气泡上，出现「回复」（`label:回复`）与消息时间，Bot 回复上还有「复制」（`label:复制`）。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。
- 当前选中的是「小菜」（每次界面启动的默认状态）。
- `chat-attachments` 要求默认模型的输入能力仍是「自动识别」，所以要在 `chat-image` 之前运行（`ui suite` 已按 `order` 排好）。

- **按钮发送。** 运行 `pnpm --silent verify ui run chat-send --run <run>`。对话里出现 `你好 <token>`，随后出现 `VERIFY_REPLY 你好 <token>`，输入框变空；证据里有 `draft.png` 和 `replied.png`。
- **文件附件、失败与移除、引用。** 运行 `pnpm --silent verify ui run chat-attachments --run <run>`，场景依次做三件事：
  - 粘贴 `apps/desktop/tests/fixtures/paste-no-mime.bin` 后发送。气泡里有文件行 `paste-no-mime.bin`，Bot 回复 `VERIFY_REPLY 附件 <token>`（`file-sent.png`）。
  - 粘贴 `paste-sample.png` 后发送。气泡显示「无法识别当前 Bot 模型的图片能力…」以及「重试」「移除」（`image-failed.png`）；按「移除」后这条气泡消失。
  - 悬停在附件消息上点「回复」，输入框上方出现「回复：附件 <token>」，再发 `引用 <token>`，Bot 回复它（`quoting.png`、`quoted-sent.png`）。
- **气泡悬浮操作区与时间显示。** 运行 `pnpm --silent verify ui run chat-bubble-hover --run <run>`。悬停 Bot 长短回复核对「回复」「复制」按钮与 `HH:mm` 时间且无「更多」按钮，点「复制」直接复制并弹出「成功：已复制回复」（不弹出菜单），再悬停用户长短消息核对「回复」与时间显示（`bot-short-hover.png`、`bot-copied.png`、`bot-long-hover.png`、`user-short-hover.png`、`user-long-hover.png`）。
- **图片附件。** 运行 `pnpm --silent verify ui run chat-image --run <run>`。在「我的设置 → 模型」里把默认模型的输入能力改成「文本和图片」，回到聊天粘贴图片发送，Bot 回复 `VERIFY_REPLY 图片 <token>`（`input-mode.png`、`image-sent.png`）。这个场景会修改默认模型。
- **图片查看器左右切换。** 运行 `pnpm --silent verify ui run chat-image-gallery --run <run>`。在新建的独立对话中先发单张图片并打开查看器，验证底部为 `1 / 1` 且上一张/下一张均禁用（`viewer-single.png`）；再补发两张图片，打开首张图片验证 `1 / 3` 首边界禁用上一张（`viewer-first.png`），依次点下一张切换到 `2 / 3`（`viewer-middle.png`）与 `3 / 3` 尾边界禁用下一张（`viewer-last.png`），再点上一张返回并正常关闭弹窗。这个场景也会将默认模型输入能力设为「文本和图片」，须排在 `chat-attachments` 之后、事项场景之前。
- **文件/文件夹超链接预览与下载菜单。** 运行 `pnpm --silent verify ui run chat-file-link-download --run <run>`。场景让小菜在 workspace 生成 `.json`、`.txt`、`.zip` 与文件夹并通过 `say` 发出 `file://` 超链接：左键点击 JSON 与纯文本链接在 `FileViewer` 显示对应格式标签（`JSON` / `纯文本`）与「下载到本地」（`id:preview-download`），右键 `.zip` 与文件夹链接弹出的菜单包含「下载到本地」（`links-rendered.png`、`preview-json.png`、`preview-text.png`、`menu-zip.png`、`menu-folder.png`）。
- **本机文件链接使用默认应用打开。** 运行 `pnpm --silent verify ui run chat-file-open-default --run <run>`。场景让小菜生成本地 `.html` 与 `.json` 文件，并通过 `say` 发出本地存在路径、缺失路径与远端 `file://remote-host/...` 链接：右键存在的 `.html` 链接菜单包含「使用默认应用打开」，右键缺失路径和远端路径均隐藏该项；左键打开 `.html` 预览弹窗时顶部操作区同时显示「使用默认应用打开」（`id:preview-open-default`）与「下载到本地」（`preview-html-open-default.png`），左键打开缺失路径的错误弹窗不显示「使用默认应用打开」（`preview-missing-no-open-default.png`）。
- **顶栏运行事项计数徽章与锚定浮层。** 运行 `pnpm --silent verify ui run chat-header-activity --run <run>`。场景先在 0 件状态点开顶栏计数徽章核对空状态且未打开右侧信息面板（`popover-empty.png`），随后创建定时例行并启动运行中的事项，核对顶栏徽章实时高亮为 `1`（`badge-active.png`），再次点开浮层同时展示「正在执行的事项」与「即将进行的例行」（`popover-active.png`），最后从浮层点击事项直接打开详情并停止事项，核对徽章回落为 `0`。
- **回车发送（只能在无头引擎上证明）。** 运行 `printf '%s\n' 'await app.waitFor("id:composer-input", { timeout: 20000 });' 'await app.type("id:composer-input", "回车 T1");' 'await app.submit("id:composer-input");' 'await app.waitUntil(() => app.texts().some(t => t.includes("VERIFY_REPLY 回车 T1")), { timeout: 20000 });' | pnpm --silent verify ui steps --run <run> --name chat-enter --headless`（每次把 `T1` 换成新值）。返回 `ok: true`。
- **模型收到原话。** 运行 `pnpm --silent verify model requests --run <run> --tail 3`。最新一条的 `lastUser` 包含 `"text":"你好 <token>"`，`reply.content` 是 `VERIFY_REPLY 你好 <token>`。
- **持久化。** 运行 `pnpm --silent verify api snapshot --run <run> --pick messages`。核对这几条：
  - `你好 <token>` 和它的回复在线程 `dm:xiaocai`。
  - `附件 <token>` 带 `files`。
  - `图片 <token>` 带 `images`。
  - `引用 <token>` 的 `replyTo` 是附件消息的 id。
  - 被移除的失败发送不在快照里。

## Gotchas

- 后台会把用户的话包进事件批次再发给模型，假模型只回显用户输入的那段文字。所以断言 `VERIFY_REPLY <原话>`，不要断言整段提示词。
- 对话历史在同一实例里累积，等待的文字一定要带 token。`text:` 是整段精确匹配，`waitText` 是子串匹配。用户的 `VERIFY_TOOL …` 气泡里包含了所有参数文字，用 `waitText` 等参数里的文字会误中这条气泡。
- 系统选择器无法驱动：
  - 「添加文件」打开的是 Rust 实现的 GTK 文件对话框（`apps/desktop/src/chat_file_picker.rs`），nsh/test 驱动不了。
  - 「添加图片」只有无头引擎能用 `app.onPick` 预先回答。
  - 原生上的附件一律走粘贴：`paste` 步骤写成 `["id:composer-input", {"uris": ["file://…"]}]`（文件）或 `{"files": ["/abs.png"]}`（图片）。用 `{{repo}}` 引用仓库里的样例文件。
- 全新实例的默认模型输入能力是「自动识别」，假模型 `verify-model` 识别不出是否支持图片，所以图片发送会失败。这是产品的真实行为，`chat-attachments` 用它来覆盖失败、重试和移除的路径。
- 有事项占用模型时（例如停在待验收的事项）无法修改模型配置，会提示「错误：模型正在运行，请结束后再修改」。所以 `chat-image` 要排在所有事项场景之前。
- 发送失败后，同样的错误还会作为顶部提示停留一会儿。断言「移除」消失，不要断言错误文字消失。
- 原生 GTK 上，`submit` 和 `app.keyboard.press("Enter")` 都会把草稿变成 `回车 T1\n`，不会发送。推测是 nsh/test 注入按键的方式造成的，尚未证实。不能据此判断产品有 bug，也不能宣称原生回车发送可用。报告写「原生回车发送：未验证，无头引擎通过」。
- 「加载更早的消息」只在有归档历史时出现（每页 40 条）。「回到底部」需要对话足够长、并且已经向上滚动。两者都还没写成场景，要证明时先用 `api call message.send` 准备足量消息。
- 系统保存对话框（`FolderPicker.saveFile`）在原生 GTK 下无法被 nsh/test 自动点击，因此原生场景校验到预览「下载到本地」按钮与右键菜单项存在；保存框取消/确认到 `file.download` 的完整端到端交互由 `apps/desktop/tests/markdown.test.tsx`、`apps/desktop/tests/library-preview.test.tsx` 与 `apps/desktop/tests/file-download-client.test.tsx` 覆盖。
