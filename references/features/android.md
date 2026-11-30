# Android 同账号设备

## 1. 功能说明

手机用与电脑相同的账号登录协调服务。每台设备有独立的设备身份，在线后自动发现同账号电脑上的 Bot。归属电脑保存账本、执行模型和工具。手机可看会话和面板、读取图片、发送消息，并选择在线电脑新建 Bot。

## 2. 用户路径

1. 手机上输入与电脑相同的协调服务地址、邮箱和口令，点「登录并连接」。账号已预置时可以先登录手机，电脑随后上线会自动出现。首次建号可点「使用邀请码注册」。
2. 首页展示置顶（头像和文字适度放大突出，不加分隔横线与卡片底框，并保留单行摘要）和普通 Bot（带单行摘要与时间，无历史显示「暂无消息」）。点「＋」，多台电脑时选择归属电脑，再填写名称并创建。点 Bot 进入聊天页：顶栏悬浮于顶部渐隐层之上，消息可滚通到底，底部实时显示与桌面一致的 Bot 色三点呼吸动画（`ReplyProgress` / `PulsingDots`）表达回复中状态，不展示可见过程文字，同时保留完整无障碍语义；顶部可翻页，消息里的图片附件自动通过 bulk 通道拉取并在气泡内直接渲染（纯图片消息直接显示圆角图片、不套气泡底框，图文消息将图片置于文字上方，加载中显示简洁占位与呼吸圆点，失败时原位显示「点击重试」，点图可放大缩放查看并支持长按弹出引用/复制菜单）；Bot 回复里的绝对文件链接可点开。电脑上发送的新消息、待答复提问卡及选项与答复结果会实时推送到当前手机会话；用户可在手机原聊天卡片直接点选 T3 `question`（含单选、多选、自定义输入与多题表单）、`decision`、`rule` 与 `approval`，由 Bot 代答已完成的卡会显示「由 Bot 按你的消息代选」，`external` 请求提示「请在电脑上的 T3 Code 处理」。
3. 聊天页点顶部中间 Bot 胶囊直达当前 Bot 的「配置」页（可切换「动态 / 资料库 / 配置」）；点右上角「⋯」在聊天页原地弹出查看当前 Bot 的「事项」列表和「例行」列表（实时订阅更新，系统返回键先关闭弹层，点击条目或「查看全部动态」进入动态详情）。事项产物、资料库中的「查看文件」可打开与聊天相同的只读预览。系统返回键先关预览，再返回上一级。视频通过应用无备份目录的短期句柄交 MediaPlayer，不使用外部播放器、不申请共享存储权限；退后台释放。
4. 左上账号头像（尺寸与同行右侧「＋」按钮一致，固定显示大写 D，无障碍名「我的设置」）打开「我的设置」，可看服务地址、语音输入、设备并退出登录。返回首页时退订当前会话，不刷新目录；短时间内再进同一个 Bot，先显示已有消息与翻页位置，再向归属电脑同步。首次等待历史时显示「正在读取会话…」，确认没有消息后才显示空态。手机退到后台先保留中继 60 秒，回前台探测成功只同步当前会话；超时或断线才重连。冷启动重新取目录和会话。电脑离线时保留本轮已读内容，恢复后可继续发送。
5. 聊天输入框旁的「添加图片」打开系统选图。长按输入框可选择、复制或粘贴文字，粘贴截图会出现可移除的缩略图。点「发送」后，发送按钮以与桌面一致的三点呼吸动画展示发送中状态（无可见过程文字、保留无障碍语义，防重复提交），归属电脑收到纯图或图文；未收到回执或发送失败时通过错误提示（`mobile-notice`）说明原因并切换为「重试」入口，点击可按原请求 ID 确认同一条发送。
6. 聊天中长按用户侧或 Bot 侧消息气泡，将选中气泡浮起置于弱化遮罩前景，在同侧下方紧贴弹出仅包含「引用」「复制」两项的操作菜单（保持原左右对齐与 DeepBot 配色，点空白遮罩或系统返回关闭；消息过长时浮起预览限制高度并保留正文字号以省略号截断，确保菜单与选项处于屏幕可用区域内，且仍按原完整消息引用或复制）：选「引用」将选中消息带入输入框上方引用栏（沿用 `replyTo` / `replyText` / `workId` 语义，纯图片显示「图片」），保留已有文字和图片草稿，可点「×」取消引用，由用户继续编辑后主动发送；选「复制」将该消息正文写入手机系统剪贴板并弹出「已复制」轻提示。
7. 首页、聊天页、详情页及登录/账号/新建页采用 Edge-to-Edge 全屏延伸：`#FBFBFA` 页面背景自然延伸到状态栏（时间、电量）和底部导航栏区域，系统图标保持深色可读、无可见分隔线，页面顶栏、内容区、弹窗与输入栏按 `safeArea()` 与 `keyboardFrame()` 避让系统栏、刘海/挖孔安全区和软键盘。
8. 语音输入：在「我的设置 → 语音输入」中，「语音识别」行进入识别服务页，可在「小米 MiMo」（`mimo-v2.5-asr`，按量付费或 Token Plan 地址）和「阿里云百炼」（`qwen3-asr-flash`，北京或新加坡地址，也可填工作空间域名）之间切换，并填写 API Key、模型、服务地址和识别语言（自动/中文/英文）。点「测试连接」会用 1 秒静音实际调用一次服务；点「保存」后配置才生效。「发送方式」分段即时生效：两种模式都在按住聊天输入框右侧麦克风时录音（消息区底部浮出带 Bot 色波形、计时与上滑取消提示的录音浮层，上滑 `64pt` 进入取消区松手可取消），松手后自动结束并识别。「直接发送」在识别成功后经原发送链路直接发给当前 Bot；「确认后发送」把文字填入可编辑的聊天输入框（接在已有草稿后），用户可修改后手动发送。录音上限 60 秒，不足 0.6 秒或提前松手视为误触。

## 3. 前后端对应

- **覆盖** 接口 `panel.query`、移动端桥接 `mobile-host:vault.read`、`mobile-host:vault.write`、`mobile-host:image.fit`、`mobile-host:composer.pasteText`、`mobile-host:preview.begin`、`mobile-host:preview.append`、`mobile-host:preview.finish`、`mobile-host:preview.release`、`mobile-host:voice.start`、`mobile-host:voice.stop`、`mobile-host:voice.cancel`、`mobile-host:voice.settings`

| 入口 | 源码 |
| --- | --- |
| 手机原生界面、账户与会话 | [App.tsx](../../apps/mobile/App.tsx)、[MainActivity.java](../../apps/mobile/android-host/java/app/deepbot/mobile/MainActivity.java)、[client.ts](../../apps/mobile/ui/client.ts)、[storage.ts](../../apps/mobile/ui/storage.ts)、[ReplyProgress.tsx](../../apps/mobile/ui/ReplyProgress.tsx)、[reply-progress.ts](../../apps/mobile/ui/reply-progress.ts)、[activity-menu.ts](../../apps/mobile/ui/activity-menu.ts)、[text.ts](../../apps/mobile/ui/text.ts)、[PeerPanel.tsx](../../apps/desktop/ui/components/PeerPanel.tsx) |
| 手机语音输入（录音、识别、设置） | [voice.ts](../../apps/mobile/ui/voice.ts)（录音状态机与识别请求）、[voice-config.ts](../../apps/mobile/ui/voice-config.ts)（配置、两家官方请求格式与错误文案）、[VoiceRecorder.java](../../apps/mobile/android-host/java/app/deepbot/mobile/VoiceRecorder.java)（`voice.start/stop/cancel/settings`，16 kHz 单声道 WAV 只放内存）、[VoiceFixture.tsx](../../apps/mobile/VoiceFixture.tsx) |
| 手机聊天长按引用与复制辅助 | [messages.ts](../../apps/mobile/ui/messages.ts)、[drafts.ts](../../apps/mobile/ui/drafts.ts) |
| 手机原聊天提问卡与时间线合并 | [AttentionCard.tsx](../../apps/mobile/ui/AttentionCard.tsx)、[attentions.ts](../../apps/mobile/ui/attentions.ts)：`buildMobileTimeline` 合并 `ask` 消息与 `attentions`，支持 `question` / `approval` / `external` / `decision` / `rule` 与 `attention.reply` |
| 本机图文草稿、附件规格与预览 | [drafts.ts](../../apps/mobile/ui/drafts.ts)、[attachments.ts](../../apps/mobile/ui/attachments.ts)、[chat-images.ts](../../apps/mobile/ui/chat-images.ts)、[markdown-preview.ts](../../apps/mobile/ui/markdown-preview.ts) |
| 双端共用的设备登录、票据、信封与分块约定 | [device-session.ts](../../packages/agent/src/multihost/device-session.ts)、[control-wire.ts](../../packages/agent/src/multihost/control-wire.ts)、[types.ts](../../packages/agent/src/multihost/types.ts) |
| 手机和电脑的中继客户端 | [relay.ts](../../apps/mobile/ui/relay.ts)、[image-relay.ts](../../apps/mobile/ui/image-relay.ts)、[relay-client.ts](../../packages/agent/src/multihost/relay-client.ts) |
| 归属电脑处理目录、历史、命令、面板和图片 | [manager.ts](../../packages/agent/src/multihost/manager.ts)、[panel.ts](../../packages/agent/src/multihost/panel.ts)：在 `message.history.loaded` 与 `thread.delta` 同步 `attentions[]`，在 `attention.reply` 改写 `ownerId` 并校验 `expectedEpoch` |
| 协调服务的账号、设备目录和中继 | [auth.ts](../../packages/coordinator/src/auth.ts)、[server.ts](../../packages/coordinator/src/server.ts) |

## 4. 验证入口

`pnpm --silent verify check` 已纳入 `mobile-types`、`mobile-tests`、`mobile-nsh-tests`、`android-release-precheck`、`source-copies-host` 与 `source-patches` 等移动端及发包门禁项，跑通全量检查即可统一验证上述代码与契约回归；如需单独针对某一项快速迭代，仍可按需运行 `node --test apps/mobile/tests/*.test.mjs`、`nsh test apps/mobile`（或在 `apps/mobile` 目录运行 `nsh test tests/voice.test.tsx`）、`nsh check apps/mobile` 与 `node scripts/check-android-release.mjs [--baseline <上一交付APK>]`。原生手机验收使用 Android 模拟器和 ADB。安装与构建步骤见 [Android 使用说明](../../apps/mobile/README.md)。

## 5. 注意事项

- 账号挑战绑定设备公钥、设备标识和账号。口令只用于本次登录。设备私钥、设备会话和待确认写入经过 Android Keystore 加密，保存在应用无备份目录。
- 目录、会话、命令和面板都通过与电脑相同的加密控制信封传送。支持首页摘要的查看端可在目录请求中选择最多 160 字的预览。聊天图片按需通过已有 bulk 通道传输。会话按归属、epoch 和订阅标识核对推送。
- 手机会话窗口和已翻历史仅在当前进程保留，最多缓存最近 8 个 Bot，离开会话 5 分钟后失效。缓存以服务地址、账号、归属电脑、Bot、会话和 epoch 隔离；退出、吊销、换凭证或换账号时清空，归属变化不能复用旧窗口。草稿及待确认写入沿用原有持久化键和请求 ID。
- 新电脑用 `syncVersion: 1` 确认能力。重连目录签名相同回 `directory.unchanged`；会话窗口摘要相同回 `mode: "unchanged"`（无历史消息体，仍刷新回复状态）。已应用推送后不再提交旧摘要；旧电脑不确认能力时，继续整窗读取但不先清空已有消息。具体兼容与交接规则见 [同账号设备与远端 Bot](multi-machine.md)。
- 回前台时，环回探测最多 3 秒、远端最多 6 秒，探测成功无需取票或重新拉目录。回前台与 Android 默认网络变化均重置连接退避。系统可能提前挂起后台进程或关闭 socket，此时仍按断线恢复。[Android 15 隔离 QA APK 原生实测](../../test/mobile/2026-11-29/063813-android-incremental-sync-native/report.md)：后台 10 秒回前台只探测和同步当前会话，无取票、目录或整窗；后台约 65 秒时只重连一次，Bot 目录及会话均 `unchanged`，保留已翻页及滚动位置。短时打开系统选图或录音权限弹窗均暂停 Activity，返回在原 socket 上发前台探测（可判定 NSH 曾离开 `active`），无断线或重新取票。
- 同轮原生补验：TTL 内重新打开 Alpha/Beta 保留缓存，延迟约 1800 ms 无错误空态，冷进入显示「正在读取会话…」。停留时新消息实时追加；退订期间三条新增在再进入时由 `window` 补齐。草稿回首页再进仍在，成功发送后无待确认操作。
- 旧配对安装升级后，首次输入账号口令，服务地址和邮箱自动带入。同一协调服务和账号下，旧待确认写入可在原电脑用原账本请求 ID 重试。账号切换、离线、超时和应用重启均不会自动重发写入。
- 手机只承载查看与操作界面。电脑设备列表显示手机在线状态，Bot 迁移目标须是有执行能力的电脑。旧电脑未返回 `attentions` 时（向后兼容），`buildMobileTimeline` 保留 `ask` 文本气泡显示问题正文。新建与详情不可用时更新归属电脑。
- 原聊天提问卡、T3 选项与多机中继回归见 `apps/mobile/tests/attention.test.mjs`；其中 `approval`、`external` 与错 epoch / 重复点击均在 `command.fwd` 上执行安全边界校验。
- 手机附件沿用桌面的 `message.send-images` 和尺寸、张数限制。选图与粘贴只写本机加密草稿。未确认的发送连同图片和原账本请求 ID 一起恢复。Android 原生选图和系统编辑菜单通过安装 APK 在模拟器上操作。
- Android 9–11 的编辑框会尝试把图片 URI 当作选区替换文本。聊天栏在这些版本接管系统粘贴事件，只将实际文字写入原生选区，图片走附件区。回归时先选中已有文字，再粘贴截图，核对原文字仍然存在。
- 聊天发送中与 Bot 回复中均采用与桌面一致的 `PulsingDots` 动效表达，禁止在 `ReplyProgress` 或发送按钮回退为可见过程文案（如「电脑正在回复…」「发送中」「正在思考」），无障碍标签与发送失败提示（`mobile-notice`）及「重试」入口由 `apps/mobile/tests/chat-status.test.mjs` 守护；正式打包前须通过 `node scripts/check-android-release.mjs` 基线校验并递增 `versionCode`。
- 语音识别配置只保存在本机 Keystore 加密的 `voice` 条目里，不随账号同步，退出登录后仍保留。旧版本没有这个条目，读取时按「未配置、确认后发送、自动语言」处理。API Key 不回填，留空保存会沿用已存的值；错误提示不会带出请求内容或密钥。录音只保存在内存里：按住麦克风节点（`mobile-voice-hold`）全程常驻挂载以防丢失松手事件，上滑取消、系统手势中断、退到后台、离开聊天页或进入详情页都会立即停止麦克风并防止误发；已经发出的识别请求仍会把结果填回原 Bot 的草稿，但不会自动发送。
- 直接发送只在草稿没有文字和图片、聊天可写、没有处于发送中，并且没有待确认的「重试」时才会触发；其它情况一律填入草稿并给出提示。每次录音有单独的代次编号，所以取消、重复触发、手势中断或迟到的结果都不会重复发送，也不会发到别的 Bot。
- nsh.json 只允许对 `/v1/chat/completions` 和 `/compatible-mode/v1/chat/completions` 发 HTTPS POST；明文 HTTP 只允许 `127.0.0.1`，供用 `adb reverse` 接本机替身。小米用 `api-key` 头，百炼用 `Authorization: Bearer`。
- Android 模拟器的 `pa` 音频驱动在本机起不来，录到的都是静音 WAV；真实语音只能在实体手机上验证。另外，多行输入框在填入长文字后不会自动增高，第二行会被裁掉。改动前的包也是这样，属于既有问题，见 2026-11-29 语音输入验收报告。
- [AndroidManifest.xml](../../apps/mobile/android-host/AndroidManifest.xml) 的 `MainActivity` 保留完整 10 项 `android:configChanges`（`keyboard|keyboardHidden|navigation|orientation|screenSize|smallestScreenSize|screenLayout|density|fontScale|uiMode`，`0x40001ff0`），确保修改显示密度、字体缩放、分屏/屏幕尺寸、方向、夜间模式或外接键盘/导航变化时就地触发 `NshView.onConfigurationChanged` 与 `MainActivity.onConfigurationChanged`（刷新 `applyEdgeToEdge()` 与 `view.requestApplyInsets()`），不销毁重建 `MainActivity`、不丢失当前聊天页与未发送草稿和推送订阅。
- 宿主异步与生命周期回调安全：`vault.*`、`image.fit` 与 [PreviewFiles.java](../../apps/mobile/android-host/java/app/deepbot/mobile/PreviewFiles.java) 的 `preview.*` 统一经由 `MainActivity.background()` 调度（拦截 `isDestroyed() || storage.isShutdown()` 与 `RejectedExecutionException`），[VoiceRecorder.java](../../apps/mobile/android-host/java/app/deepbot/mobile/VoiceRecorder.java) 与 `composer.pasteText` 在 `onDestroy()` / 销毁态下拒绝对话与录音回调并释放挂起的权限请求；上述契约由 `apps/mobile/tests/android-host-config.test.mjs` 守护。
- Markdown 文件预览内嵌图复用受权限与目录边界约束的 `preview.req`（`source.kind === "markdownImage"`）链路：[App.tsx](../../apps/mobile/App.tsx) 为 `FileViewer` 传入 `client.markdownImageSourceForParent(ref)`，[image-relay.ts](../../apps/mobile/ui/image-relay.ts) 的 `ImageRelay.previews` 按 `streamId` 多路分发，[relay.ts](../../apps/mobile/ui/relay.ts) 以 `oneShot: true` 拉取内嵌图且不中断主 `mainPreview`，[markdown-preview.ts](../../apps/mobile/ui/markdown-preview.ts) 使用最多 3 路并发队列与 24 MiB 内存上限 `inlineImageSink`（含 SHA-256 校验与 `data:<mime>;base64,...` 输出），不占用 `PreviewFiles.java` 的单文件租约。[FileViewer.tsx](../../apps/desktop/ui/components/FileViewer.tsx) 将 `markdownImageSource` 设为必填属性，[MarkdownImage.tsx](../../apps/desktop/ui/components/MarkdownImage.tsx) 在缺少 `source` 或非法协议时隐藏「重试」按钮；回归由 [file-preview.test.mjs](../../apps/mobile/tests/file-preview.test.mjs) 与 [library-preview.test.tsx](../../apps/desktop/tests/library-preview.test.tsx) 守护。
- 聊天消息图片附件行内自动渲染由 [chat-images.ts](../../apps/mobile/ui/chat-images.ts) 与 [client.ts](../../apps/mobile/ui/client.ts) 驱动：进入会话或收到带图消息后按消息时间从新到旧优先拉取（最多 3 路并发），支持 PNG/JPEG/WebP 文件头分辨率预解析与 `fitChatImageBox` 等比适配，按账号与 Bot 范围隔离的 LRU 内存缓存最多保留 64 张 / 16 MiB（退出会话取消队列中任务、切换/退出账号按代次清空）；点图放大时 `client.viewFile` 优先复用内存缓存瞬开 `FileViewer`（未命中时走 `preview.req` 或对不支持 `previewVersion` 的旧电脑回退至 `image.req` + bulk 通道），回归由 [chat-images.test.mjs](../../apps/mobile/tests/chat-images.test.mjs) 守护。

