# 在 DeepBot 里看文件：本机、Linux → Mac、Linux → Android

**结论：可以做。** 在 Mac 或手机上点开 Linux 上的交付物，应当是 **Linux 判断能不能读，Mac 或手机显示内容**，而不是让 Linux 启动播放器，也不是把 Linux 的路径交给另一台设备。现有代码已经能传聊天图片、按归属读取部分产物；缺的是一个能从各个入口确认文件身份的只读接口，以及视频的有界传输和播放。

**首版建议**：点聊天图片、Bot 回复中实际存在的文件链接、事项或资料库里的文件，都进同一个只读查看器。图片可放大；视频在应用内播放、暂停、拖进度；纯文本直接读，Markdown 默认排版、可切原文。远端短视频**先完整接收并校验，再启播**，明确显示下载进度；不做大视频边下边播。不加通用附件上传、不做文件管理器或编辑器，不要求用户装查看器插件。

调研环境：2026-11-28，Linux x86_64，Pi / `gpt-6.2-astra` / `max`，按 `/ccs-mode` 调查剧本。依据是主工作树 `4a5ac0bbf7e2` **及当时已有的未提交内容**，不是对已发布安装包的结论。本文区分现有行为、建议和实测；本轮只新增本报告。

## 一、今天点下去，实际走到哪里

| 入口 | 当前行为与缺口 | 源码依据 |
|---|---|---|
| 桌面聊天图片 | `Message.images[]` 是已入库的聊天图，不是通用文件附件。气泡按 `messageId + imageId` 加载、适框显示，有失败重试，无点图大图页。原生优先 `delivery:file`，本机返回 `file://`，数据模式返回 data URL。聊天图入库可缩到最长边 2000，不等于相册原件。 | [消息与限制](../../packages/agent/src/protocol.ts#L126)、[入库与按头验图](../../packages/agent/src/runtime/chat-images.ts#L43)、[气泡](../../apps/desktop/ui/features/chat/MessageImage.tsx#L93)、[原生入口](../../apps/desktop/App.tsx#L19) |
| 桌面聊天文件链接 | Bot 气泡的 Markdown 正文和表格都回调 `openMessageLink`；识别绝对路径，处理 `%` 编码和 `:行[:列]`，调用 `message.open-file`，右键显示位置调用 `message.reveal-file`。这是**用系统程序打开**，不是读字节；网页另走 `openExternal`。发图选择器也不是视频/文本上传入口。 | [气泡](../../apps/desktop/ui/features/chat/MessageBubble.tsx#L69)、[链接菜单](../../apps/desktop/ui/components/MarkdownLinks.tsx#L19)、[路径分流](../../apps/desktop/ui/state/runtime.ts#L170)、[选择器格式校验](../../apps/desktop/ui/features/chat/Composer.tsx#L16) |
| 本机事项交付物 / 资料库 | 两处共用 `ArtifactCard → ArtifactPreview`：事项详情内切页并可返回；资料库开弹窗。按 `artifactId` 发 `artifact.preview`。文件图片用 `Image`，文件正文及资料说明用可选中的 `Text`，**包括 `.md`**；截断或失败才提供 `artifact.open`。HTTP(S) 资料链接另列，不等于文件内容。 | [事项详情](../../apps/desktop/ui/features/bot-info/WorkDetail.tsx#L68)、[产物行](../../apps/desktop/ui/features/bot-info/ArtifactCard.tsx)、[预览与原文组件](../../apps/desktop/ui/features/bot-info/LibraryPreviewDialog.tsx#L36) |
| 看远端 Bot 的事项 / 资料库（Mac 和手机） | 走两端共用的 `PeerPanel`，不走本机事项弹窗。`panel.query` / `panel.req` 能列 `artifactId`、按 Bot 和 epoch 取详情。资料详情优先 `a.text || a.url`，只有两者都没值才按 `a.path` 读文件，可经控制响应返回 `sections` 或 `image`。**有说明不等于已读文件**；事项详情的“产物”目前是名字字符串，不是可点的 ID。后端另有可路由时转发 `artifact.preview` 的分支，并非通用附件数据通道。 | [桌面分流](../../apps/desktop/ui/features/bot-info/BotInfoPanel.tsx#L20)、[手机详情](../../apps/mobile/App.tsx#L292)、[PanelHub.item](../../packages/agent/src/multihost/panel.ts#L82)、[PeerPanel 的行与图片](../../apps/desktop/ui/components/PeerPanel.tsx#L100)、[控制回包](../../packages/agent/src/multihost/manager.ts#L1780) |
| Android 聊天 | “查看图片”会向当前归属电脑拉图，结果是气泡内约 200×160 的 `Image`。Bot 正文已有 `TextView markdown`，但没有绑定文件链接点击回调；用户正文是普通 `Text`。没有通用文件详情页、视频播放或 Markdown 文件的原文切换。 | [Attachment / MobileMessageBubble](../../apps/mobile/App.tsx#L114)、[loadImage](../../apps/mobile/ui/client.ts#L216)、[TextView 默认只报告链接](../../vendor/nsh-base/src/text_view/view.rs#L116) |

**读取的边界不同，不能混用。** `message.image` 查当前或归档消息与图 ID 的对应关系，读应用自己的 `chat-images/<sha256>`；发送规格是 PNG/JPEG/WebP，最多 3 张、每张 6 MiB、合计 12 MiB、每张 3600 万像素。它不是读工作区文件的授权。[消息查询](../../packages/agent/src/runtime/app.ts#L1079) · [聊天读图命令](../../packages/agent/src/runtime/app.ts#L1831) · [归属端读图桥](../../packages/agent/src/runtime/app.ts#L4304)

磁盘产物则是 `artifact → work → ownerBot`。相对产物路径用 `work.cwd` 解析，但旧 cwd 不会自行变成授权目录；当前 roots 是 Bot 工作区、Bot 关联目录、公共目录、设置中的已连接目录。已连接目录列表为空不等于开放整盘。`allowedPath` 检查当前文件权限、规范路径及真实祖先；`withFile` 只读打开（`O_NOFOLLOW | O_NONBLOCK`）、验证普通文件、复核路径与 fd 的 dev/inode，再从 fd 读取。现有聊天打开命令用消息找 Bot、再查绝对路径和 roots，**不等价于证明该路径是消息中的链接**。多机转发端和归属端均拒绝 `artifact.open`、`message.open-file`、`message.reveal-file`。这个拒绝应保留。[rootsOf](../../packages/agent/src/runtime/app.ts#L1434) · [聊天打开](../../packages/agent/src/runtime/app.ts#L1819) · [artifactContext](../../packages/agent/src/runtime/app.ts#L3156) · [路径策略](../../packages/agent/src/policy/gate.ts#L38) · [文件读取](../../packages/agent/src/runtime/artifact-files.ts#L14) · [两端拒绝](../../packages/agent/src/multihost/manager.ts#L1306) [（接收侧）](../../packages/agent/src/multihost/manager.ts#L1694)

目前 `FilePreview` 只有 `image | text`。产物读头识别 PNG/JPEG/GIF/WebP，图上限 8 MiB，返回 base64；否则检查 PDF 头、严格 UTF-8 和控制字符，文本最多 256 KiB，带 `truncated`。Linux 中出现的 GIO、Totem、VLC 等代码是**外部打开的适配**，不是已有内置解码器。[数据类型](../../packages/agent/src/protocol.ts#L238) · [读取分流与系统打开](../../packages/agent/src/runtime/artifact-files.ts#L75)

## 二、两条跨设备路径：复用什么、补什么

设备不是通过挂载共享目录通信。双方登录同一协调服务和账号，设备用密钥挑战绑定身份；分别取 `control` / `bulk` 的 WS 票据。控制信封与数据块由端点加密、签名、验来源和重放。协调服务核对会话、源和同账号目标及撤销状态，按外层路由头转发密文，不替 Bot 授权文件，也不需要托管明文。[设备会话](../../packages/agent/src/multihost/device-session.ts#L29) · [块加解密](../../packages/agent/src/multihost/crypto.ts#L292) · [协调服务转发](../../packages/coordinator/src/server.ts#L699)

| 查看路径 | 已可复用 | 为首版补齐 |
|---|---|---|
| **本机 Linux / Mac** | 原生 TSX → JSON-lines → 本机 sidecar，有按 ID 读取的接口、受限 fd、图片和文本显示；无需同账号登录。 | 新只读 resolve 命令和三类查看器。对可变工作区媒体，从已核准的同一个 fd 制作短命私有副本，避免鉴权后让播放器另按原路径重开；聊天自有不可变图可复用已验证的存储。无需绕中继。 |
| **Linux → Mac** | Mac sidecar 根据设备目录、`peerId/ownerId` 和租约定位 Linux；控制面取历史/面板。聊天图已有 `image.req → image.meta → /ws/v1/bulk`；`delivery:file` 会写 **Mac 自己的** `cache/remote-images`。现代码返回的是缓存路径字符串，不总是 `file://`，而气泡按 `file://` 判断一次 data 回退。 | 点击传带归属的文件引用，不让 Mac 解释 Linux 路径。Linux 鉴权后分块读取，Mac sidecar 分块落私有缓存，只将本机生成、正确转义的媒体源交 NSH。新入口不能仅按图片 hash 命中就跳过授权；有空格、中文路径要验。 |
| **Linux → Android** | 手机没有 Node sidecar。`DeviceRelay` 同账号发现 Linux，`panelReader` 带 Bot/epoch；已有 `ImageRelay` 用两条 lane，按 host/request/stream 匹配 meta 和块，验长度、MIME、块及整图 SHA-256，拼为 data URL。 | 手机共用同一引用、权限结果与 bulk 规格，不下载 Linux 路径。聊天链接补 `onLinkPress`，事项行补文件 ID；小图可沿用有界 data，视频改逐块写手机私有临时文件，最终以只读句柄交给本应用内播放器。 |

依据：[宿主限定 ID](../../packages/agent/src/multihost/peer-directory.ts#L5)、[Mac 侧取图与缓存](../../packages/agent/src/multihost/manager.ts#L1417)、[面板验设备](../../packages/agent/src/multihost/manager.ts#L1554)、[手机中继](../../apps/mobile/ui/relay.ts#L55)、[手机面板](../../apps/mobile/ui/client.ts#L284)、[手机图片收包](../../apps/mobile/ui/image-relay.ts#L35)。

**不能直接把图片协议的上限调大来播视频。** 当前 bulk 的业务类型只有 `image | migration`；发送器 `sendBulkBuffer` 先持有整份 `Buffer`，Mac 收端攒块 `Buffer.concat`，手机 `parts → Uint8Array → base64`，且解密函数限定 `channel === "image"`。Mac 现有整图摘要校验取决于 meta 是否已到；手机等待 meta 和全部块齐。控制帧上限 256 KiB（可协商拆包），bulk 单帧上限 8 MiB，**不是文件大小上限**；默认块 64 KiB，默认发送限速 4 MiB/s。桌面文件 UI 请求约 15 s，远端图片请求约 18 s。64 MiB 在 2 MiB/s 下仅净传输就至少 32 s。[通道定义](../../packages/agent/src/multihost/types.ts#L252) · [发送窗口](../../packages/agent/src/multihost/relay-client.ts#L429) · [桌面收块](../../packages/agent/src/multihost/manager.ts#L1864) · [手机验块](../../apps/mobile/ui/crypto.ts#L80) · [帧限制](../../packages/coordinator/src/server.ts#L14) · [桌面请求计时](../../apps/desktop/ui/services/agent.ts#L126)

## 三、建议的只读契约

以下名字是**拟议接口，不是现有命令**。

1. **点的是哪份文件。** `PreviewRef = {ownerHostId, botId, ownerEpoch, source}`；`source` 只允许 `chatImage(messageId,imageId)`、`messageLink(messageId,linkKey)`、`artifact(artifactId)`。`linkKey` 标识消息中实际的 Markdown 链接（位置＋规范目标摘要），不是客户端可指定的读取路径。归属端从该会话原消息重新解析、匹配，含归档历史、表格、尖括号包裹的空格、百分号编码及行列后缀；代码块和普通文本不当授权。首版只认明确的绝对文件链接；相对聊天路径无可靠基准时不猜。对已登记的相对产物仍按事项上下文。HTTP(S)、目录、另一个执行器独有而归属机不可读的路径均不冒充本机文件。
2. **谁能读。** 本机和远端调用同一归属侧 resolver。跨机先验同服务/账号、活跃未撤销的查看设备、目标宿主、Bot 可见且归属有效、epoch；再验消息属于该 Bot/会话、图或链接属于该消息，或产物的 `work.ownerBotId` 匹配。对工作区文件每次取当前 `permissions.files` 和 roots，用上节的同一 fd 检查；移除目录后不能用旧引用重读。账本内已有的消息图、纯文字交付可按消息/事项成员关系查看，不因此获得任何工作区读取权。无论哪种来源都不调用工具、模型或系统打开器。
3. **拿到什么。** 本机 `preview.resolve`、跨机加密控制 `preview.req/meta`：返回显示名、`kind`、检测出的 MIME、实际/返回长度、是否截断、版本、短期 `readId`，不返回 Linux 的 `file://` 或任意路径。`readId` 绑定查看会话、宿主/Bot/epoch、资源和版本，超时失效。事项的 `PanelResult` 新增可点击的 `{artifactId,name,hasFile}` 引用；有说明又有文件就同时显示说明和“查看文件”，不按名字查文件。旧账本不迁移。目录像 `panelVersion` 一样双端协商 `previewVersion:1`；旧端保留已有小图/面板能力，新文件入口提示更新，拒绝或不支持时**不回退到远程 open**。
4. **怎么传。** 控制面只传小元数据/短正文（建议最多 32 KiB UTF-8，并校验序列化后的帧长）。其余内容用拟增的 `channel:preview`，不用迁移通道、整包 JSON 或公开 HTTP 下载地址。先 meta/接收就绪，再按 fd 顺序读 64 KiB；接收端验证并写入后给 credit，初始窗口 4 块，每查看端同时一个大文件。不沿用图片 `parts[]`；复用票据、加密帧、限速和背压。校验 account/from/to、用途/请求/stream、块序、块数和累计长度，最终须同时收到授权元数据、全部块和归属端签名加密的完成回执，长度与增量 SHA-256 相符才原子转为可播放。缺块、迟到旧回包或两个 lane 乱序不能交付半文件。归属端在开始、传输中权限变更及结束时复核授权和文件版本（fd 的尺寸/mtime/ctime 等）；登记的完整文件 hash 若不符，报“交付后已变化”。截断/缩放预览的摘要标明是**预览数据**，不声称验证了完整原件。
5. **读取结束后。** 缓存由本机生成随机句柄/文件名，按服务＋账号＋归属机＋Bot/epoch＋资源版本隔离；不接受对方名字作为落盘路径，不落公共下载目录、不写同步账本。建议配额 128 MiB/端，先预留空间，零散 `.part` 不对 UI 可见。桌面私有目录/文件 0700/0600；手机用应用私有、不备份目录；对视频用原生增量摘要，不让 QuickJS 再拷贝整个视频。每次重开重新授权，不做离线媒体库。关闭、取消、退后台（手机）、退出/换号、撤销、权限或 epoch 变化时停读/停播、失效句柄并回收；崩溃残留启动时按短 TTL 清理。远端离线不新取，断联时使查看租约失效；已经显示过的像素/文字不能“远程收回”。元数据请求短超时，文件传输另用无进度超时（建议 15 s）及总时限（建议 180 s），有进度就更新 UI，取消不占聊天命令队列；首版失败从头重试。

## 四、三个查看器与首版格式

| 查看器 | 首版交互与实现 | 支持边界（建议值，不是跑分） |
|---|---|---|
| **图片** | 共用 NSH `Image`，默认完整适屏，提供放大/缩小、平移、复位；手机可双指，不能只靠手势。聊天点气泡与文件点产物进入同一页面，标注是“已发送图片”还是文件预览。 | 保证静态 PNG/JPEG/WebP；GIF 文件只取安全首帧作为静态图，不承诺动画，不能安全解码时提示。文件识别看头和尺寸，不信扩展名。建议压缩输入 ≤8 MiB、≤3600 万像素；显示副本最长边 ≤2048，先有界解码/缩图再送 UI，提示已缩小，不改原件。聊天上传仍按现有限制。SVG、HEIC、动态 WebP 等不列入保证。 |
| **视频** | 应用内一块播放器＋播放/暂停＋“当前 / 总时长”＋一个可拖动的 `Slider`。下载条与播放条分开；文件就绪且时长有效才启用播放定位。播放每约 250 ms 更新；拖动只更新预览时间，不让回调把滑块弹回，松手仅发一次 `seek(秒)`，保持拖前的播放/暂停状态。关闭释放音视频，后台不继续响。 | 首版短片 ≤64 MiB，目标是**可定位的 MP4，H.264 8-bit 4:2:0，AAC-LC 或无声**，验收到 1080p/30。文件头只判容器，轨道与接收端实际解码结果决定能否播；`.mp4` 不保证是 H.264。损坏、无视频轨、DRM、不支持编码或不能定位，明确提示。无转码、直播/HLS、远程 Range 或边下边拖；不承诺 MKV、MOV/HEVC、WebM 全平台通播。Linux 只当归属机时不需要能解码该视频。 |
| **纯文本 / Markdown** | 同一正文组件：UTF-8 文本用可选择、只读、可滚动的原文视图，保留缩进与换行；`.md/.markdown` 或可信 Markdown 类型默认“排版”，随时切“原文”，切换不重取文件。两种视图都基于同一解码文本；不使用聊天专用的 `keepLineBreaks` 结果当原文。 | 首版支持 UTF-8（含 BOM）、空文件，`.txt/.log` 等可读文本及代码只作文本。建议沿用 256 KiB 预览上限；超出只给安全 UTF-8 边界内的**原文开头**并明确“非全文”，不把截断的表格/代码围栏当完整 Markdown。完整范围内排版支持标题、列表、代码块、表格；超复杂文档限节点/嵌套后降为原文。二进制、PDF/Office、未知编码不猜。HTML 即使可读也只当文本，不执行。 |

**桌面与手机怎么落地：**

- 桌面是 NSH/QuickJS 原生控件，不是浏览器 DOM。首选 `nsh.Video`（关闭重复的宿主控制条）＋共用 `Slider.onChangeEnd → VideoRef.seek(seconds)`。仓内 macOS 后端是 AVPlayer/AVPlayerView，Linux 是 GTK MediaFile/GStreamer，只在 stream 可 seek 时执行；Linux 本机预览依赖系统随附的解码能力，缺失时提示，**不拉 VLC、不给用户安装插件**。Mac/Android 看 Linux 的视频并不依赖 Linux 装播放器。[macOS 实现](../../vendor/nsh-platform-macos/src/native.rs#L933) [seek](../../vendor/nsh-platform-macos/src/native.rs#L1123) · [Linux 实现](../../vendor/nsh-platform-linux/src/native.rs#L687) [seek](../../vendor/nsh-platform-linux/src/native.rs#L796) · [Slider](../../vendor/nsh-base/src/slider.rs#L159)
- Android 项目要求 NSH 0.4.0；匹配版本[上游 VideoBox](https://github.com/longbridge/nsh/blob/v0.4.0/crates/nsh-platform-android/java/com/longbridge/nsh/VideoBox.java) 确有 MediaPlayer＋TextureView、可选 MediaController、进度及 `seekTo`。**有播放器不等于能喂它私有文件。** [NshView.setMediaSource](https://github.com/longbridge/nsh/blob/v0.4.0/crates/nsh-platform-android/java/com/longbridge/nsh/NshView.java) 对非 asset 源走 `setDataSource(context, Uri)`；[Access::allows_media](https://github.com/longbridge/nsh/blob/v0.4.0/crates/nsh-core/src/access.rs) 不给 `file://`/`content://` 通配放行。现有 [手机能力声明](../../apps/mobile/nsh.json) 只给指定网络路径和少数 host 方法；[MainActivity](../../apps/mobile/android-host/java/app/deepbot/mobile/MainActivity.java#L34) 和 [Vault](../../apps/mobile/android-host/java/app/deepbot/mobile/Vault.java#L27) 没有通用媒体缓存桥，账号/草稿的整值加密存储不适合视频。
- 因此 **Android 首版按私有句柄设计**：新增窄的 `begin/append/finish/release` 宿主桥，只收已授权会话的句柄、有界块，不接路径；Java 在私有目录写入和校验。若宿主桥只能传 JSON，仅对单块做 base64 编解码，落盘后才给下一份额度，绝不把整部视频交给 JS。视频用 APK 内注册的原生视图，凭已完成句柄打开只读 fd，交给系统 MediaPlayer/TextureView，暴露与桌面相同的播放、时长、进度和 seek；不另写解码器、不用 `ACTION_VIEW`、不申请共享存储权限。[注册组件接口](https://github.com/longbridge/nsh/blob/v0.4.0/crates/nsh-platform-android/java/com/longbridge/nsh/NshComponent.java) · [现有 Manifest](../../apps/mobile/android-host/AndroidManifest.xml)。若同版 AAR 的受限源实测可直接绑定同一私有媒体而不放宽权限，可省去原生视图适配；不能用放开任意 `file://` 或新增公网端点来省这步。上述为上游源码确认，**不是本机已验过 APK**。
- Markdown 复用 `nsh/base TextView`，把纯渲染与桌面的悬浮菜单、`nsh/desktop` 依赖分开，两端共用解析规则；桌面表格布局可复用。用 `TextView.parse(raw,{html:false})` 生成受限文档树，只交 `document` 渲染；网络/本地内嵌图替为 alt 文本，链接 `report`，首版预览正文内不自动取其他文件或打开网站。原文直接取 `raw`，不用 WebView、脚本或远程 Markdown 服务。[现有 MarkdownText](../../apps/desktop/ui/components/MarkdownText.tsx#L11) · [聊天换行策略](../../apps/desktop/ui/components/markdown-table.ts#L254) · [TextView 默认取图行为](../../vendor/nsh-base/src/text_view/view.rs#L1442)
- 导航沿用[弹窗](../../design/components/dialog.md)和[返回约定](../../design/components/button.md#返回导航)：事项内替换内容，返回到同一事项，叉号关闭整个弹窗；聊天打开后关闭回原阅读位置。手机在聊天/详情之上进只读页，系统返回先退预览。加载、权限已变化、离线、找不到、过大、格式不支持分别反馈。已有本机“显示位置”等菜单可保留为单独动作，不当作查看器的成功回退。记忆编辑不变，不带入文件查看器。

## 五、实施顺序和实测门槛（后续执行，非本轮结果）

1. **先验证最可能卡住的两件事**：① 同一带烧录时间码的短 MP4 在本机 Linux、目标 Mac 和 Android 私有 fd 中能否首帧、暂停后定位、继续有画有声；② 两个独立账本里即使 Bot 同名同 ID，能否按消息/事项只取到 Linux 授权的那一个文件。前者决定媒体适配，后者决定接口；任一失败不放宽目录权限、不用外部播放器顶替。
2. **先贯通一份交付再接所有入口**：在 `protocol.ts` / `wire.ts`、`runtime/app.ts` / `artifact-files.ts` 落引用与 fd 读取；`multihost/{types,manager,panel,relay-client}`、手机 `relay` 和宿主桥落能力协商及有界数据通道。用“一项产物既有说明又有文件”贯穿本机、Mac、手机；再把聊天附件/链接、本机两个产物入口与共用 `PeerPanel` 接到同一查看器。原系统打开命令不改为远程可执行。最后再按新行为更新功能地图。
3. **按下表验收**。使用自有合成文件、隔离账号和实例；双 Linux sidecar 模拟两端可测协议，不能代替 Mac 原生窗口或 Android 真正的媒体栈。经另行授权再安排指定设备；没有设备的格子保留“未验证”。

| 实测对象 | 操作与通过标准 | 留什么证据 |
|---|---|---|
| 本机、Linux → Mac、Linux → Android（三列分别签收） | 同一组 PNG/JPEG/WebP、短 MP4、中文 TXT、含表格与代码块的 MD。从聊天图、历史 Bot 回复链接、事项内文件、资料库打开；来源支持哪类就测哪类，不伪造视频上传。用带中文/空格的路径、两个同名文件、桌面本机也有同名文件、摘要＋文件场景；应展示正确内容，返回原位置，无外部进程。 | 对照三端原生截图、显示的特征内容/文件摘要、入口与请求 ID。图片适屏、放大、平移、解码失败均有反馈；MD 排版与源文逐字对照，切换时无第二次传输。 |
| 视频拖动 | 有声/无声 MP4、索引在文件尾的 MP4、损坏或不同编码的同后缀文件。按播放、暂停、拖至 10%/50%/90%、后退、重播、关闭/退后台；每次松手只发一次 seek。目标：有效短片定位在目标 ±1 s 内，2 s 内看到对应帧；静音/后台停止和重新进入不串上一个流。 | 带时间码的原生录屏、目标时间与实际帧/进度、音轨结果、OS/解码器/设备版本。`verify` 的普通 press/screenshot 不能证明鼠标或手指拖条，须原生指针/触控实操。 |
| 授权与兼容 | 开关 `files`、移除 roots、Bot 不匹配、文件移走/变更、符号链接出界、同名不同宿主、过期 epoch、撤销/登出、旧版本。新请求/重开必须重验；传输中失效则取消，缓存不能继续授权；无任意路径读取、无网络内嵌图请求。 | 受限错误码、无内容返回、无新增公开端点/系统打开调用、失效临时文件和句柄数。仅记录尺寸/时序，不留正文/密钥。 |
| 边界与弱网 | 256 KiB 文本边界（含多字节字、空/非 UTF-8）、8 MiB/像素边界图、64 MiB/超限视频。模拟 80 ms RTT、2 MiB/s 及断开重连、取消、重复块、晚到 meta、磁盘满；测同时发一条聊天的回执。 | 首版工程目标：点击 300 ms 内有状态；缓存完成后首帧 ≤2 s；在该链路上，64 MiB 下载期间控制请求仍可用（相对空载 P95 增量 <1 s）。对比 8/64 MiB 同编码文件，**传输阶段**峰值内存增量差目标 <16 MiB（不含解码）；记录下载耗时、RSS/手机堆、缓存高水位和回收量，不拿限速理论值当跑分。 |

回归入口：[Agent 当前目录授权用例](../../packages/agent/tests/runtime.test.ts#L961)、[双桌面 E2E：图片与禁止远程 open](../../packages/coordinator/tests/e2e-multihost.test.ts#L350)、[手机协议互通用例](../../apps/mobile/tests/relay.test.mjs#L44)、[产物 UI](../../apps/desktop/tests/library-preview.test.tsx)；已有隔离实例 `$R` 上分别执行 `pnpm --silent verify ui run <场景> --target native --run "$R"`；`<场景>` 取 `library-artifact`、`work-flow`、`chat-markdown-table`、`peer-directory` 作基线，新文件与 seek 需新增覆盖。实施后再跑 `pnpm --silent verify check`、移动端测试及三列原生实测，归档截图/录屏/协议摘要。**首版不含**跨设备发送视频、离线同步、编辑/删除/导出、外链媒体播放或大文件流播。

## 六、本轮已取得的证据

探针用 Node v26.13.1，`NODE_DISABLE_COMPILE_CACHE=1 node --permission --allow-fs-read="$PWD"`，只读仓内样本；内存中使用合成设备身份，无真实账号或网络连接。结果如下：

| 实际执行 | 结果（均退出 0） |
|---|---|
| 调 `previewArtifactFile` 对照原文件；再用当前权限拒绝样例 | 8/8：[`library-preview.md`](../../apps/desktop/tests/fixtures/library-preview.md) 返回 **262 字节原文**，含 `# 资料汇总`，`truncated=false`；PNG/JPEG/WebP 返回 78/633/68 字节，与原图逐字节一致。[after.mp4](../../test/chat/2026-11-24/230013-image-send-flicker/artifacts/after.mp4) 返回“此文件格式暂不支持内置预览”；`files=false`、样本不在本次授权 roots、目标是目录，均被拒绝。`ffprobe` 只读该 MP4：2,482,343 字节，H.264 Constrained Baseline、1280×800、22.516 s，无音轨。它是有效视频，不是坏后缀。 |
| 长文本及面板双字段探针 | 仓内 387,089 字节 UTF-8 声明文件返回 **262,144 字节，`truncated=true`**。内存 `PanelHub.read`：事项的产物行是 `["one.md"]`；`text+path` 的产物详情只回 `["说明"]`，文件读取回调 **0 次**。 |
| 内存中喂现有加密图片协议（不是跨机 UI 测试） | 把同一 78 字节 PNG 分 40＋38 字节，调用桌面 `sealBinaryChunk/openBinaryChunk`；另一次走手机 `ImageRelay.load → image.meta → 两个加密块`（仅替换 WS 输送）。两边还原字节一致，SHA-256 均为 `0f400080d0038825a6122284d3a01ce72fbc04f421f84a18242f3f77a63a2810`。这只证明已有图片编解包可复用，不证明视频、设备认证或新接口已跑通。 |
| `node --permission --allow-fs-read="$PWD" --test --test-isolation=none packages/agent/test/peer-panel.test.ts`；同一只读限制下 `node scripts/check-feature-map.mjs` | 面板/目录用例首轮 2/2；交付前复跑时主工作树多了一条目录回归，**3 通过、0 失败、0 跳过**。地图 **14 页覆盖 59 个入口/命令**。 |

**未做**：没有改产品源码、打包、安装、连接远端真机或启动播放器；没有原生画面、跨机视频播控或时延实测。未跑全量 `verify check`：本轮是只读调查，[全量流程](../../tools/control/checks.mjs#L98)会创建/清理隔离工作区并运行构建与测试。上表只证明现状，不是新功能验收通过。
