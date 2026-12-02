# 聊天发消息

## 1. 功能说明

在当前 Bot 的私聊会话里发一条消息。后端收下后，等一小段时间把同一会话里的消息合并成一批交给模型，Bot 的回复再出现在对话里。等待期间，三点动画旁显示当前会话的动作，输入框仍然可以继续发消息。消息还可能被识别为审批回复，或者产生事项（事项见[事项与连接器](work.md)）。

## 2. 用户路径

应用没有登录，也没有页面路由。中间一栏始终是当前 Bot 的对话。

1. 在左侧栏点一个 Bot（`id:bot-<botId>`）。启动时默认选中「小菜」（`currentBotId = "xiaocai"`）。本机会话初次仅显示最近 40 条消息（`CHAT_RECENT_WINDOW`），若还有更早历史，列表顶部显示「加载更多」（`id:chat-load-more`），按每页最多 40 条（`CHAT_HISTORY_PAGE_SIZE`）向前加载，前插旧消息时保留当前视口位置和文本选区；加载失败可在原地重试，各 Bot 分页相互独立。远端会话进入时取最近 10 条，后续每次最多 10 条，离开时结束实时订阅。
2. 等头部胶囊显示 Bot 名字，对话区不再显示「正在连接本机服务」。没连上时，头部右上角会出现「重连」按钮（`id:agent-reconnect`），这时发送按钮不可用。
3. 在底部输入框（占位文字「给 <名字> 发消息」）输入或粘贴内容。文字在当前宽度自动折行，输入区随内容增高，达到上限后可以在框内滚动。Shift+Enter 插入换行。切换 Bot 后返回可继续编辑原草稿。
4. 点「发送」或按回车。你的消息以 Bot 颜色的气泡出现在右侧，并在同一批提交内连带显示应呈现的处理状态（运行/排队、不可运行或远程等按真实语义），输入框清空（连打产生的新字不会覆盖或混入上一条）。
5. 稍等片刻，左侧出现 Bot 的灰色回复气泡。悬停在这一行，气泡右侧显示「回复」和三点「更多」。
6. 点「回复」会在输入框上方添加引用（换行折叠为空格单行），可点「取消引用」。发送后，用户回复正文上方会另起一行显示右对齐的浅色引用摘要条（单行省略、按内容收缩并在窄栏受宽度约束；引用纯图片消息时显示「图片」），重连或重启读回历史记录时同样还原，普通消息样式不变。点「更多」并选「复制」会把该条回复的正文原文写入系统剪贴板，窗口顶部显示「成功：已复制回复」。
7. 聚焦输入框后用 Ctrl+V（macOS 用 ⌘V）粘贴复制的图片或截图，也可点左侧加号「添加附件」（`id:composer-add-attachment`）选择「添加图片」或「添加文件」。待发图片排在圆角输入框内的正文上方，加号与发送键位于底部两端。点缩略图右上角可移除。可只发图片，也可附文字或引用。发送带图消息后立即清空并解锁输入框，以带解码预览的暂存气泡呈现并按 `requestId` 关联持久化回执（后台落盘期间可继续输入和发送下一条，失败可重试或丢弃，切 Bot 保留）。普通文件发送前显示文件名，可移除，支持仅发文件或与图片、文字混发。已发文件名和图片随历史保留。
8. 收到事项交付或关联汇报时，在 Bot 气泡正文上方看「事项 · 标题」。长标题单行省略。复制仍取正文，引用保留事项关联。
9. 点击 Bot 回复的 Markdown 链接。网页交给系统浏览器。桌面端点击本机链接时，文本、图片和支持的视频在弹窗中预览，目录及内置预览不支持的文件由系统应用打开。右击路径，在「复制链接地址」下选「在文件管理器中显示」（Linux）或「在访达中显示」（macOS）。文件会在父目录中被选中，目录直接打开。点击回复内已加载的图片可查看大图。链接失效或系统拒绝访问时，在预览或顶部反馈中查看原因。

10. 向上滚动长会话，输入框正上方会出现圆形「回到底部」按钮（`id:chat-jump-to-bottom`）。阅读历史时新消息保留当前视口；点击按钮或手动滚到底部后，按钮隐藏，后续回复自动跟随。短会话没有可滚动内容时按钮隐藏。

## 3. 前后端对应

- **覆盖** 共享对话作者和会话窗口，接口 `message.send`、`message.send-images`、`message.send-files`、`message.image`、`message.history`、`message.history.close`、`message.open-file`、`message.reveal-file`

| 层 | 位置 |
| --- | --- |
| 对话区 | [ChatPane.tsx](../../apps/desktop/ui/features/chat/ChatPane.tsx) 的 `chat-scroll`、`chat-history-bar`、`chat-load-more`、`bot-pill`、`agent-reconnect`。[MessageBubble.tsx](../../apps/desktop/ui/features/chat/MessageBubble.tsx) 的 `message-<messageId>`、`message-reply-<messageId>`、`reply-<messageId>`、`message-more-<messageId>`。[MessageImage.tsx](../../apps/desktop/ui/features/chat/MessageImage.tsx) 处理本地缓存、优先队列和失败重试。复制走原生 `Menu` 和 `Clipboard`。审批和提问卡片在 [AttentionCard.tsx](../../apps/desktop/ui/features/chat/AttentionCard.tsx) |
| 输入框 | [Composer.tsx](../../apps/desktop/ui/features/chat/Composer.tsx)：`composer-send`。[MessageInput.tsx](../../apps/desktop/ui/components/MessageInput.tsx)：`composer-input`，无障碍名「消息」。草稿按 Bot 分开保存 |
| 前端状态 | [state/bots.ts](../../apps/desktop/ui/state/bots.ts)：`currentBot`、`currentMessages`、`conversationItems`（按 `works`/`routines`/`artifacts` 引用记忆化并合入待发气泡）。[state/pending-sends.ts](../../apps/desktop/ui/state/pending-sends.ts)：管理带图发送暂存气泡的入列、按 `requestId` 去重收敛、失败重试与移除。[state/history.ts](../../apps/desktop/ui/state/history.ts)：按 Bot 维护分页历史与滚动拼接。[state/chat-images.ts](../../apps/desktop/ui/state/chat-images.ts)：图片 LRU 缓存、并发优先队列及新发图预览交接。[state/runtime.ts](../../apps/desktop/ui/state/runtime.ts)：`canSend = connected && hydrated` |
| 后端接口 | 纯文本用 `message.send`（`botId`、`threadId`、`text`，可选 `replyTo`、`workId`）。附图用 `message.send-images`，另含 `images: [{name, data}]`（Base64），允许空正文。普通附件用 `message.send-files`，含 `files: [{name, data}]`，可以同时附带 `images`。读取气泡图片用 `message.image`（`messageId`、`imageId`，可选 `delivery: "data" \| "file"`），返回 `message.image.loaded`。读取更早历史用 `message.history`（`threadId`，可选 `beforeMessageId`、`limit`），返回 `message.history.loaded`。回复审批用 `attention.reply`。[protocol.ts](../../packages/agent/src/protocol.ts) |
| 后端处理 | [runtime/app.ts](../../packages/agent/src/runtime/app.ts) 的 `sendMessageCommand` 校验消息、同会话引用并捕获 `replyText`，在非问答回复热路径直接变更 Chord 草稿并在同一次事务内设置 `typing` 与 `chatActivity: "processing"`（仅当已排队且 Bot 可运行），只对该会话裁切归档溢出窗口，通过增量 `thread.delta`（可携带更新后的 `threadHistory`）发布；命令路由在 [multihost/manager.ts](../../packages/agent/src/multihost/manager.ts) 通过零拷贝轻量桥接查询避免读取整份账本。历史分页通过 `readThreadHistory()` 只读取所需归档页。[main.ts](../../packages/agent/src/main.ts) 将图片和历史读请求放入并发读通道。普通聊天由 [work/ledger.ts](../../packages/agent/src/work/ledger.ts) 的 `queueInput()` 放进待处理队列，等待 `settings.debounceMs`（默认 1200 毫秒）后由前台对话调用模型 |
| 数据 | 近期消息、附件元数据、思考状态和错误在 `session.sqlite` 的 `deepbot.ledger` 文档；超出近期窗口的历史消息按会话分页存在 `deepbot.messages` 文档族（[work/ledger.ts](../../packages/agent/src/work/ledger.ts) 的 `MessageArchivePageDoc`）。图片字节以 SHA-256 摘要命名保存在数据根目录 `chat-images/`，原生桌面经后端鉴权与文件头校验后可用 `file://` 读取并缓存于客户端 LRU |
| 快照字段 | `snapshot.messages[]`（每会话最多近期 40 条）与 `snapshot.threadHistory[threadId]`（`hasMore`、`archivedCount`、`oldestMessageId`）：消息带 `threadId`、`author.kind`、`kind`、`text`、`requestId`，引用消息带 `replyTo` 与 `replyText`，事项消息可带 `workId`、`workTitle`。运行状态用 `snapshot.chatActivity[threadId]` |


普通附件在 Bot 归属端的 `workspace/chat-attachments/` 内按摘要保存原字节，最多 5 个、每条合计 20 MiB，支持空文件。聊天、历史和中继推送只投影文件元数据。Bot 前台收到文件名，执行端收到实际路径。随 Bot 迁移时沿工作区迁移，旧消息无需补写字段。详见 [事项派单](work.md)。

## 4. 用 verify CLI 怎么驱动

```bash
R=$(pnpm --silent verify env start | node -pe 'JSON.parse(require("fs").readFileSync(0)).runId')

# 界面：给小菜输入「你好，验证一下」，点发送，等到 DEEPBOT_VERIFY_OK
pnpm --silent verify ui run chat-send --run "$R"
pnpm --silent verify ui run chat-send --target native --run "$R"

# 表格渲染：两列长中文表格（常规与信息栏展开）、紧凑/对齐表与超宽多列横滚表
pnpm --silent verify ui run chat-markdown-table --run "$R"
pnpm --silent verify ui run chat-markdown-table --target native --run "$R"

# 隔离原生窗口：真实工具轮次、派活、流式回复、切换 Bot 和失败后收起
pnpm --silent verify ui run chat-activity --target native --run "$R"

# 原生输入框：短句、自动折行、达到上限、点击发送并收回单行
pnpm --silent verify ui run chat-composer --target native --run "$R"

# 只走后端。ack 只表示收下了，回复要过一会儿再读快照
printf '%s' '{"botId":"xiaocai","threadId":"dm:xiaocai","text":"你好"}' |
  pnpm --silent verify api call message.send --run "$R"
pnpm --silent verify api snapshot --run "$R" | node -pe '
  JSON.parse(require("fs").readFileSync(0)).result.event.snapshot.messages
    .filter(m => m.threadId === "dm:xiaocai").map(m => m.author.kind + ": " + m.text).join("\n")'

# 追查某次发送。网页发出的请求 ID 以 desktop- 开头
pnpm --silent verify logs read --source protocol --request-id <requestId> --run "$R"

pnpm --silent verify env stop --run "$R"   # 用完停止实例。不再需要数据时，按验证技能「收尾」一步删除
```

场景文件是 [chat-send.json](../../tools/control/scenarios/chat-send.json)（截图 `01-typed`、`02-replied`，本地替身回复固定 `DEEPBOT_VERIFY_OK`）和 [chat-markdown-table.json](../../tools/control/scenarios/chat-markdown-table.json)（截图 `01-two-col-1280`、`02-two-col-panel-open`、`03-wide-and-variants-1280`）。


附件中继、重试去重及派单路径回归可运行 `node --test packages/coordinator/tests/chat-files-e2e.test.ts`。

## 5. 注意事项

- 共享线程按当前查看账号识别发送者。其他参与者以带名字和小头像的白底描边气泡显示。旧消息的 `me` 标记表示 Bot 所有者，受邀端也按此规则显示分享前历史。收到撤销时释放共享线程的图片和草稿，保留其他对话草稿。 [跨账号共享](bot-sharing.md)

- **`threadId` 是 `dm:<botId>`，不是 Bot id 本身**。两者对不上时返回 `API_REJECTED`「Bot 与会话不匹配」。
- **`message.send` 的 ack 早于回复**。回复要等 1.2 秒的合并窗口，再加上模型调用的时间。用 API 验证时要轮询快照，直到 `author.kind === "bot"` 的消息出现；用场景验证时等 `text:DEEPBOT_VERIFY_OK`。
- **工具回合结束后的原单聊回执**。用户直接发来的请求执行完工具后，独立的最终正文、成功送出的 `say`、表情、确认卡或事项回执都会体现在该单聊。随工具调用输出的文字属于模型记录，侧栏更新只反映业务状态。遇到 `pass` 或空最终正文，前台按本轮已提交的工具结果补发缺少的结果或错误。若用户明确要求这次静默，可在 `pass.quietRequest` 引用当前请求的原话。后台汇报和例行到点按各自的通知约定处理。复查时等处理状态收起，再核对同一 `threadId` 的消息、卡片或表情及对应的业务记录。
- **连续发几条可能只得到一次回复**。合并窗口内同一会话的消息会并成一批，后到的消息还会推迟这一批的处理时间。这是设计行为，不是丢消息。
- **核对重复气泡时沿请求 ID 查入库和处理日志**。相同内容主动发送两次会生成不同的请求 ID，各保存一条消息。重连重放同一请求会再次收到 `ack`，只保留原消息和原处理记录。
- **聊天状态按会话读取**。Agent 在前台运行投影中读取 `LiveDoc`。模型处理显示「正在思考」，实际执行工具显示「正在使用工具」，独立的创建或改派轮次显示「正在安排事项」，观察到流式正文显示「正在组织回复」。同一轮里刚成功执行的工具结果最多保留 900 毫秒，减少连续调用之间的闪动。排队、模型重试等显示「正在处理」，后台执行进度看「动态」。断线时收起动画，重连通过最新快照恢复，旧历史无需迁移。
- **只有一个待处理审批时，单独发「同意、批准、确认、拒绝、不同意、取消、yes、no」会被当成审批回复**，不会进入普通聊天。验证普通聊天时不要用这些词。
- **图片粘贴**由 NSH 宿主读取剪贴板提供的本地文件、位图数据和 HTML `<img>` 的本地或内嵌数据。Linux 按实际字节尝试系统和内置解码器，常见 MIME 优先，解码失败继续尝试其余可用格式。有效的 PNG、JPEG、WebP 保留原编码，其他解码成功的图片转成 PNG。复制同时附带文件名或路径时，导入图片后抑制纯文件元数据，正文和图片说明仍可粘贴。定位问题时记录隔离会话收到的 MIME 和文件实际格式，使用对应来源应用实操粘贴。
- **图片附件限制**适用于选图和粘贴。每条最多三张，单张 6 MiB，合计 12 MiB，单张 3600 万像素。入库前会校验，必要时缩小到最长边 2000 像素。
- **图片发送范围与失败恢复**：提交给当前 Bot 绑定的模型配置。确定仅支持文本时提示切换模型，无法自动识别时提示到「设置 → 模型」声明输入能力。两种拒绝均发生在图片入库前；已点击发送后暂存气泡会就地转为失败态并保留「重试」与「移除」，不覆盖输入条内已继续输入的新草稿或新附件。T3/ACP 事项的补发仍使用文本协议。新版界面连旧后台时，独立的图片发送命令会被明确拒绝。
- **发图失败的临时提示**：`state/runtime.ts` 将拒绝事件交给共用 `notify()`，错误提示按[统一反馈](../../design/components/feedback.md)计时关闭，同时将对应 `pending-sends` 条目标记失败以便原地重试或移除。
- **确认到显示的过渡**：发送点击时输入条即时清空且不锁输入，[state/pending-sends.ts](../../apps/desktop/ui/state/pending-sends.ts) 为每批传图保留稳定行键 `send:<clientKey>`，气泡立即渲染已解码预览图；收到落盘消息（匹配同一 `requestId`）后保持气泡原位无闪烁切换到持久化 `messageId`，并在后台队列加载缓存完成后回收临时预览图。切到其他 Bot 再切回或断线重连后仍按 `requestId` 去重，绝不产生重复气泡。
- **跨页引用摘要与分页加载**：每条带 `replyTo` 的新消息在后端入库时保存单行摘要 `replyText`（纯图片为「图片」），迁移旧库时亦先为全量消息补齐 `replyText` 再归档；即使原消息尚未随「加载更多」载入，已加载回复仍能直接显示引用摘要，无需额外读取整页历史。点击「加载更多」时按会话记录游标，后台刷新导致最新窗口前滚时把滑出的消息无缝并入已加载历史，避免重复、漏条或跨 Bot 串页；失败后展示错误并支持点击「重试加载」。
- **回复链接与代码块**：悬停正文或表格内的链接可查看目标地址。右击点中的链接选择「打开链接」或「复制链接地址」，复制保留查询串、编码、fragment 和本地行列号。代码块右上角「复制代码块」复制该块的内容，长行可在块内横向滚动。「更多 → 复制」仍取整条回复的 Markdown。
- **链接命中与滚动复测**：将指针停在两条相邻历史消息的链接列，向下滚到下一条、继续滚到行间空白，再从空白反向滚回链接。浮层应随指针下方的文字切换，离开文字时消失；在原位右击复制应读回当前行的完整地址。正文由 `TextView` 上报命中的 span，表格内联文字传入同一套菜单处理。`.cargo/config.toml` 将 NSH 基础组件和桌面后端补丁接入正式应用及生成的原生宿主。[窄窗口回归脚本](../../test/chat/2026-11-27/003000-markdown-copy/artifacts/resumed/scroll-hit.py)
- **历史 Markdown 文件链接**：含空格的路径可用尖括号或 `%20`，末尾 `:行` 或 `:行:列` 指向同一个文件。预览传归属、Bot/epoch、消息 ID 和链接指纹。系统打开与定位也从归档在内的原消息校验 Bot、会话及实际 Markdown 目标。代码示例和普通路径文字不能授权。桌面查看本机回复中直接引用的文件、目录和图片依照当前系统账号的权限，Bot 的工作区、关联目录和文件开关用于后台工具、产物以及远端和跨账号查看。独立 Markdown 文档内附带的图片继续按文档预览权限核验。历史正文无需迁移，重连后重新点击即可。正文和表格共用菜单。
- **Bot 回复内嵌 Markdown 图片**：`http://` / `https://` 图片直接加载。本机和跨电脑路径通过 `preview.resolve`（`source.kind = "messageImage"`）读取，归属端校验原消息中的图片引用和文件格式，跨电脑传输使用加密通道。失败时单张在原位提示并提供重试，后台快照刷新不重复拉取。点击已加载的图片时重新核验引用后打开大图。
- **系统打开与定位**：本机链接的预览器遇到目录或不支持的文件格式时，桌面端使用 `message.open-file` 交给系统应用，成功后关闭预览弹窗。定位使用 `message.reveal-file`。Linux 通过 GIO 交接给默认应用，GIO 缺失时使用 `xdg-open`。Nautilus 关联的聊天压缩包交给已安装的归档管理器 File Roller 查看。按请求 ID 核对返回结果，失败或超时在当前操作位置提示。在 Wayland 会话中，默认视频处理器为 `org.gnome.Totem.desktop` 时，优先使用 `gtk-launch` 调用其他已注册播放器，否则以 `TOTEM_USE_GST_GTKSINK=1` 启动 Totem。
- **原生图片验收**：`chat-send` 回归文本发送。截图剪贴板和系统文件选择器用私有 GTK 显示实操，截图、模型接收摘要和重启回读随验证报告归档。
- **回车提交**：原生 `chat-composer` 复核短句、折行、达到上限和点击发送后的回缩。多行输入使用私有 GTK 显示补充实操回车、Shift+Enter、系统剪贴板和滚轮。
- **悬停和系统剪贴板读回**需要补充原生操作。用 `chat-send --target native` 核对发送与收到回复，再在隔离显示上悬停 Bot 气泡，依次核对「回复」「更多」、菜单中的「复制」和顶部反馈。同一显示上读回剪贴板，与该条消息正文逐字比较。自己的消息在气泡左侧保留「回复」入口。
- **macOS 选区复制**：在输入框有焦点时拖选回复，松开后按 ⌘C，回到输入框按 ⌘V 应得到高亮的可见文字。AppKit 通过 Edit → Copy 向第一响应者发送 `copy:`；NSH 在完成非空文字选区时将焦点交给持有选区的根视图。重新编辑输入框时，⌘C、⌘X、⌘V 由原生编辑器处理。「更多 → 复制」取整条 Markdown 源文。[原生补丁](../../vendor/nsh-platform-macos/src/input.rs)
- **拖选回复文字**：整个消息列表是一个 `<View selectable>` 选区，可跨气泡、段落、加粗和链接连续选择。拖选或双击产生选区时 GTK 会把焦点交给这个选区，[Linux 后端补丁](../../vendor/nsh-platform-linux/DEEPBOT-PATCH.md#selection-focus-does-not-scroll)让它不再把整段对话「滚入视野」。拖到滚动区上下边缘约 16pt 内才连续滚动。后台快照会给气泡新的消息对象，`MessageBubble` 用 `computed` 布尔值和 `<If>` 切换分支，保持已挂载的文字节点，选区和悬停按钮在刷新中保留。查跳动或选区丢失时，在隔离 GTK/X11 用真实指针按住拖选并推送快照，对照截图、`xclip` 读回的剪贴板和 `--trace` 中文字节点的 Create/Delete。 [复现脚本](../../test/chat/2026-11-25/223500-selection-scroll/report.md)
- **原生场景用全新数据**，只有默认的「小菜」。要在原生窗口里给别的 Bot 发消息，场景里得先创建它，可以参照 [create-bot.json](../../tools/control/scenarios/create-bot.json)。
- **隔离运行**：`chat-activity` 由本地模型替身驱动真实 Agent 工具和流式事件。在线模型和外部连接器的验证另行记录。
- **视觉上**：自己的气泡在右侧、用 Bot 颜色；Bot 气泡在左侧、灰底；气泡最大宽度 640px。引用回复在正文上方另起一行显示 `max-w-[320px]` 的浅色单行摘要（`message-reply-<messageId>`，按内容收缩并在窄栏截断，纯图片显示「图片」，找不到被引用消息时不渲染，不可点击）。改动时对照[布局](../../design/layout.md)、[反馈](../../design/components/feedback.md)，以及 [消息宽度](../../apps/desktop/tests/message-width.test.tsx) 回归。
- **Markdown 表格渲染与防裁切**：NSH 原生 `TextView` 内置表格的 `column_floor` 默认按 `10rem`–`30rem` 计算最小列宽（两列中文长表格即达 579–640pt）且默认横滚条静息隐藏，导致信息栏打开或窄窗口下右侧裁切。[MarkdownText.tsx](../../apps/desktop/ui/components/MarkdownText.tsx) 的 `keepLineBreaks` 会跳过表格行、分隔行及紧邻表头前的单行末尾补空格，`prepareMarkdown` 将各容器中的 `table` 块转为 `deepbot-table` 并交给 [MarkdownTable.tsx](../../apps/desktop/ui/components/MarkdownTable.tsx) 与纯 TS 规划模块 [markdown-table.ts](../../apps/desktop/ui/components/markdown-table.ts) 渲染：2–3 列表格在气泡可用宽度内按权重分配列宽并自然换行；仅在多列/超长不可断内容或极窄栏真正溢出时，于 `pb-2.5` 底部留位常显横向滚动条。回归覆盖 [markdown.test.tsx](../../apps/desktop/tests/markdown.test.tsx) 与 [MarkdownTableFixture.tsx](../../apps/desktop/MarkdownTableFixture.tsx)；因 `nsh test` 打包测试脚本时不加载 `theme.json`，纯 TS 逻辑放在无 JSX `class` 的 `.ts` 模块供测试导入，避免触发 `unknown class` 告警。
- **Bot 资料与配置**（右侧信息栏的动态、资料库、配置）不属于这份地图，第 2 轮会单独整理。
