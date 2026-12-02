# 资料库：长期记忆与产物

## 1. 功能说明

每个 Bot 有自己的资料库，分两部分：

- **「记住的事」**：长期记忆，可以手动添加、编辑、删除，Bot 也可以在聊天中自己记下。
- **「保存的资料」**：事项完成后留下的产物，包括文件、链接和文本。

点任意一条，会弹出预览弹窗。记忆在弹窗里可以编辑或删除，文件产物在应用内只读查看，不调用系统打开器。

## 2. 用户路径

1. 点中间头部的 Bot 胶囊（`id:bot-pill`，无障碍名「查看 <名字> 的信息」），打开右侧信息栏（`id:bot-info`）。
2. 点信息栏里的「资料库」标签（`text:资料库`，`infoTab = "library"`）。
3. **加记忆**：在「希望 Bot 长期记住的事实」输入框（`id:memory-input`）输入，点「+」（`id:memory-add`）或按回车。新记忆出现在列表里，无障碍名为「预览记忆 <内容>」。
4. **看、改、删记忆**：点一条记忆，弹出「长期记忆」预览弹窗（`id:library-preview`，`modal = "libraryPreview"`），底部有「删除」（`id:memory-delete-<id>`）和「编辑」两个按钮。点「编辑」后可以改文字，再点「保存」。
5. **看产物**：「保存的资料」下的卡片点开后，文本直接显示，图片显示预览，文件按引用打开同一只读查看器。文件有说明时保留说明与实际文件两者；非文件的网页资料仍可点「打开链接」。
6. **图片全屏**：桌面图片预览里点缩放按钮旁的「全屏」，图片查看器随系统窗口占满当前显示器。再次点「退出全屏」或按 Esc 返回原预览，保留缩放比例。

## 3. 前后端对应

- **覆盖** 界面 `tab:library`、`modal:libraryPreview`；接口 `memory.upsert`、`memory.delete`、`preview.resolve`、`preview.release`、`artifact.preview`、`artifact.open`

| 层 | 位置 |
| --- | --- |
| 信息栏 | [BotInfoPanel.tsx](../../apps/desktop/ui/features/bot-info/BotInfoPanel.tsx)：`Library()` 和 `Memories()`；testID 有 `memories`、`memory-input`、`memory-add`、`library-memory-<id>` |
| 预览弹窗 | [LibraryPreviewDialog.tsx](../../apps/desktop/ui/features/bot-info/LibraryPreviewDialog.tsx)：`ArtifactPreview`、`MemoryPreview`；testID 有 `library-preview`、`library-preview-memory`、`memory-delete-<id>`。产物卡片见 [ArtifactCard.tsx](../../apps/desktop/ui/features/bot-info/ArtifactCard.tsx) |
| 文件读取 | 桌面发送 `preview.resolve`（宿主、Bot、epoch、消息图/消息文件链接/产物 ID），关闭发送 `preview.release`。归属机验证成员关系、当前权限、路径和已打开的普通文件；播放器只读本端私有副本。旧命令兼容保留，不作失败回退 |
| 后端接口 | `memory.upsert`：新建时 `revision` 为 1，之后每次加 1。`memory.delete`。都在 [runtime/app.ts](../../packages/agent/src/runtime/app.ts) 中处理 |
| 数据 | `deepbot.ledger` 文档的 `data.memories[]`，字段为 `id`、`botId`、`text`、`revision`、`sourceMessageIds`；`data.artifacts[]` 通过 `workId` 关联到事项 |
| 快照字段 | `snapshot.memories`、`snapshot.artifacts` |

## 4. 用 verify CLI 怎么驱动

```bash
R=$(pnpm --silent verify env start | node -pe 'JSON.parse(require("fs").readFileSync(0)).runId')

# 界面：打开信息栏 → 资料库 → 加「我每周五写周报」→ 打开预览
pnpm --silent verify ui run library-memory --run "$R"
pnpm --silent verify ui run library-memory --target native --run "$R"
pnpm --silent verify ui run library-artifact --target browser --run "$R"
pnpm --silent verify ui run library-artifact --target native --run "$R"

# 只走后端：用固定 id 加一条，读回，再删除（删除默认只预演）
printf '%s' '{"memory":{"id":"memory-verify","botId":"xiaocai","text":"喜欢简短回复","revision":1,"sourceMessageIds":[]}}' |
  pnpm --silent verify api call memory.upsert --run "$R"
pnpm --silent verify api snapshot --run "$R" | node -pe '
  JSON.stringify(JSON.parse(require("fs").readFileSync(0)).result.event.snapshot.memories)'
printf '%s' '{"memoryId":"memory-verify"}' | pnpm --silent verify api call memory.delete --dry-run --run "$R"
printf '%s' '{"memoryId":"memory-verify"}' | pnpm --silent verify api call memory.delete --apply --run "$R"

pnpm --silent verify env stop --run "$R"   # 用完停止实例。不再需要数据时，按验证技能「收尾」一步删除
```

记忆场景保存列表和弹窗截图，文件场景让合成模型登记隔离工作区中的测试文件，再打开弹窗核对文件内容。 [记忆场景](../../tools/control/scenarios/library-memory.json) · [文件场景](../../tools/control/scenarios/library-artifact.json)

## 5. 注意事项

- **界面里删除记忆没有确认框**。点「删除」就直接发出 `memory.delete` 并关闭弹窗，无法撤销。CLI 的 `api call memory.delete` 则默认只预演。场景里按到「删除」时必须声明 `destructive`，否则 CLI 会拒绝运行。
- **记忆必须属于存在的 Bot**，文字不能为空，否则返回「记忆无效」。删除不存在的 id 会返回「记忆不存在」。
- **同一实例上重跑浏览器场景会多出一条同名记忆**。所以场景用 `label:预览记忆 我每周五写周报 >> nth=0` 来点第一条。不加 `>> nth=0` 的话，第二次运行会报「matches 2 pressable views」。读回时要按 id 区分。
- **新记忆的 id 是随机的**（`memory-desktop-…`），场景里要用 `label:预览记忆 <内容>` 定位。
- 桌面文件与媒体预览（`FileViewer` `fill` 模式下）铺满可用弹窗正文区：图片与视频按原比例在预览区水平与垂直居中显示，图片可缩放、拖动平移和复位；图片操作（缩小、放大、复位）和视频播放/暂停改用 `outline` 圆形纯图标按钮并保留可访问名称，视频 ≤64 MiB，完整接收并核验后才能播放和拖动进度。UTF-8 文本最多 256 KiB，截断时只展示原文；完整 Markdown 默认排版，可切原文并复制，并按原位渲染内嵌图片：相对 Markdown 文件路径、合法绝对路径（含 `file://`）经 `preview.resolve`（`source.kind = "markdownImage"`）由归属端复核父文档及当前目录权限后并发受限流式交付，网页图片地址直接加载，不支持或无权限协议原地提示错误而不阻塞其余内容与文字阅读；关闭、切回原文或失效时释放租约，重开不复用旧授权。见[协议与原生实测](../../reports/file-preview-v1/report.md)。
- Linux 原生桌面通过 `ref.videoProfile = "linux"` 请求扩展的 MP4 和 WebM 支持。归属机读 MP4 的轨道和数据引用，继续拒绝外部引用及加密轨道。WebM 按 EBML 的 `DocType` 识别，本端使用 `.webm` 私有缓存。实际播放取决于 GTK/GStreamer 的解码器及媒体是否可定位。省略该字段时按原有 MP4/H.264 兼容范围处理，旧归属机也沿用旧范围。重连后重新打开预览会重新请求当前格式支持，无需迁移数据。
- 隔离浏览器和原生场景都由归属端按引用读文件；浏览器的 `/command` 接受请求不等于读成功。用同一 requestId 的 `preview.ready` 或 `error` 核对结果，`preview.progress` 不是完成。关闭时发 `preview.release`（readId 是 resolve 的 requestId），其 ack 对应 release 自己的 requestId。
- 兼容接口 `artifact.preview` 接收 `artifactId`，返回 `artifact.previewed`。图片、长文本和文件读取失败的界面回归通过 `check run --scope ui` 执行。 [library-preview.test.tsx](../../apps/desktop/tests/library-preview.test.tsx)
- 文件产物必须在 Bot 当前允许的目录内。关联目录移除或关闭文件权限后，后端会在下一次预览、打开或验收时重新检查。
- 旧版 `artifact.open` 是显式的本机系统打开命令，不是预览失败时的回退；Wayland 下遇 `org.gnome.Totem.desktop` 默认打开视频时的播放器选择与软件渲染回退见 [聊天发消息](chat.md#5-注意事项)。
- **资料只显示当前 Bot 自己事项的产物**，按 `work.ownerBotId` 过滤。
- **视觉上**：「记住的事」在上，「保存的资料」在下。记忆的预览弹窗高 320，产物的预览弹窗高 560。见[列表](../../design/components/list.md)、[弹窗](../../design/components/dialog.md)。
