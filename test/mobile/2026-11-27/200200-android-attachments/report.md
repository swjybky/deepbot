# Android 1.2.0 聊天图片与系统粘贴验收

2026-11-27（America/Los_Angeles），在隔离的 Android 11 和 15 模拟器上安装同一份 APK。Android 15 完整验证了从相册、系统剪贴板到归属电脑的投递。归属电脑收到图片文件和原文，在另一条读图测试中识别出卡片上的三个数字，并将 `683` 回复到手机。项目验证报告和原生画面复核均为 `passed`。[归属电脑账本](artifacts/owner-ledger.json) · [读图消息与回复](artifacts/vision-answer.json) · [项目验证报告](artifacts/verify-report.json)

## 安装与兼容

| 项目 | 实测结果 |
| --- | --- |
| 手机安装包 | [DeepBot-Android.apk](../../../../dist/mobile/1.2.0/DeepBot-Android.apk)，包名 `app.deepbot.mobile`，1.2.0（3），101,200,761 字节。两个模拟器上从安装路径回读的 SHA-256 都是 `f45abda31bb090ef98f8addebc2b8f82ba0f72d8e20eda2871d01d92535019f3`。[安装记录](artifacts/package.json) |
| 覆盖升级 | Android 15 上先安装原交付的 1.1.0（2），登录并在「旅行电脑」创建 Atlas Camera，随后执行 `adb install -r`。账号、Bot 身份和归属电脑都保留。两个版本使用同一 Android 调试证书。[升级记录](artifacts/upgrade.json) · [签名](logs/apk-signature.log) |
| PC 与中继 | 两台独立的 Linux PC sidecar 和协调服务均从 1.1.0 交付源码包启动。1.1.0 配套的 PC 和中继可继续使用。Bot 的模型须支持图片，自定义模型可在电脑的模型设置中选择「文本和图片」。[使用说明](../../../../apps/mobile/README.md) |
| 设备与网络 | APK 包含 arm64-v8a 和 x86_64，最低 API 28、目标 API 35。实测环境为 x86_64 模拟器，API 30 和 35，1080×2400、420 dpi，系统菜单为英语。通过 ADB 端口反向映射访问同一隔离协调服务，沿用账号登录、设备控制与图片通道。实体手机、厂商输入法和公网部署未验证。[包清单](logs/apk-info.log) · [设备记录](artifacts/android-runtime.json) |

## 从安装后的聊天入口实测

| 操作 | 在手机与电脑上核对的结果 |
| --- | --- |
| 原版对照 | 1.1.0 的聊天栏有输入框和发送键，长按已有文字会出现系统选择和复制。覆盖升级后，输入框左侧出现「添加图片」，原有 Bot 可以直接打开。[原版](screenshots/original-chat.png) · [原版编辑菜单](screenshots/original-text-menu.png) · [升级后](screenshots/upgraded-chat.png) |
| 系统相册、预览和移除 | 取消系统选图返回空草稿。选中一张 3600×2400 的 PNG 后可看到缩略图，点 × 后移除。重新选图、切到另一台电脑上的 Bot、返回并强停重开，图片只在原会话恢复。此时归属电脑收到 0 条用户消息。[系统选图](screenshots/photo-picker.png) · [选中](screenshots/album-draft.png) · [移除后](screenshots/removed.png) · [接收前后](artifacts/gallery.json) |
| 归属 PC 拒收、恢复和纯图发送 | 暂时将模型输入设为纯文本，在手机点发送，能看到 PC 返回的原因和原缩略图。启用视觉输入后再次发送，电脑账本只有一条文字为空、带一张图的记录。手机点「查看图片」可以取回该图。[拒收提示](screenshots/model-rejection.png) · [手机取回](screenshots/gallery-sent.png) |
| 系统选择、复制和文字粘贴 | 在 Android 15 聊天框中长按并复制 `ORANGE`，再选中 `REPLACE` 点系统 Paste。原生输入框显示 `ORANGE`，发出后电脑收到相同文字、附件数为零。[复制](screenshots/text-copy-menu.png) · [粘贴前](screenshots/text-paste-menu.png) · [粘贴后](screenshots/text-replaced.png) · [账本原文](artifacts/text.json) |
| 剪贴板截图与图文发送 | 用 Android 的系统截图键抓取实际聊天画面。隔离设备上的剪贴板测试应用用系统 ClipboardManager 复制此截图的 MediaStore URI。回到 DeepBot，长按选中的 `SCREENSHOT` 并点系统 Paste，缩略图进入草稿、说明文字保留。移除后可以重新粘贴，归属电脑推送目录刷新后两项仍在。点发送后电脑收到文字和 PNG，手机也能按需读取这张截图。[系统菜单](screenshots/image-paste-menu.png) · [图文草稿](screenshots/caption-draft.png) · [从电脑取回](screenshots/screenshot-readback.png) |
| 丢回执与重试 | 在隔离中继丢弃一次归属 PC 的成功回执。手机强停再打开，从「查看待确认操作」回到原聊天，原图和说明都可见，按钮显示「重试」。点击前后电脑记录的请求 ID、消息 ID 和图片摘要完全相同，最终只有一条该图文消息；另一台电脑没有对应请求或图片文件。[恢复画面](screenshots/restored-retry.png) · [重试前后账本](artifacts/retry.json) |
| 两种来源同时预览 | 先通过相册选图，再从系统菜单粘贴 11,316,792 字节的 PNG。待发送区同时出现两项，超限图片在手机上缩放成 WebP。依次移除，两台电脑的消息数与操作前一致。随后用附带文字的草稿复验了同一操作。[两图和说明](screenshots/two-images-and-caption.png) · [第一次数量记录](artifacts/combined-draft.json) · [复验记录](artifacts/two-images-and-caption.json) |
| Android 11 的选区 | 选中 `KEEPWORD` 再粘贴图片，原文字仍在，附件出现。复制该词后选中 `REPLACE` 再点系统 Paste，选区被正确替换成 `KEEPWORD`。这两项覆盖此前在 API 30 发现的选区被清空问题。[粘贴图片后](screenshots/android11-selection-image.png) · [粘贴文字后](screenshots/android11-text-replaced.png) · [选区记录](artifacts/android11-selection.json) |
| 归属 PC 实际读图 | 最后单独发送一张新卡片，请求只写「读出图中的三个数字」，文字与文件名都没有答案。归属电脑读到与源文件逐字节一致的图片，其本地 Ternary Bonsai 27B 视觉模型回复 `683`，手机显示同一回答。另一台电脑的数据库中没有这条请求。[手机回复](screenshots/vision-reply.png) · [卡片原图](artifacts/source-vision-card.png) · [归属 PC 文件](artifacts/pc-vision-card.png) · [消息 ID 与回复](artifacts/vision-answer.json) |

前三次发送是纯图、纯文本和截图加说明，均进入「旅行电脑」的 Atlas Camera 会话。检查了两台电脑的 SQLite 修订记录、归属账号的会话历史和图片文件。最后的数字卡片是单独的第四条用户消息。四个请求 ID 在另一台电脑的账本中均出现零次。[前三条消息及图片](artifacts/owner-ledger.json) · [全部四条的双机对照](artifacts/all-four-deliveries.json)

| 来源 | 手机源文件 | 归属电脑实际落盘 | 图片与消息核对 |
| --- | --- | --- | --- |
| 相册 PNG | 3600×2400，11,316,792 B | JPEG，2000×1333，710,735 B | [源图](artifacts/source-gallery.png) · [PC 文件](artifacts/pc-gallery.jpg) |
| Android 系统截图 | 1080×2400，243,213 B | PNG，900×2000，255,805 B | [源图](artifacts/source-screenshot.png) · [PC 文件](artifacts/pc-screenshot.png) |

两张归属 PC 文件的 SHA-256 与各自消息中的图片 ID 完全一致。将原图等比缩放并按 RGB 像素比较，相册图各通道平均绝对误差最高 7.406/255，截图最高 0.012/255。在前三次发送的观测窗口内，手机发出 94 个加密控制分块，最大一帧 175,579 字节，低于现有中继的 262,144 字节上限。[文件摘要与像素比较](artifacts/owner-ledger.json) · [中继帧统计](artifacts/relay-frames.json)

## 项目检查与源码

验证主机为 Linux x86_64，内核 7.0.0-43-generic，NSH 0.4.0（e626a8d），Node 26.13.1。项目 CLI 的运行 ID 为 `4e2da57502eb3976`，源码指纹为 `0001aab9d123254f47746b4f0068dc6b2038865f4f5214b407bff66c8190dcf8`。桌面场景使用 Xvfb 和项目本地回复替身；上面的手机测试使用发布版 PC sidecar 和独立视觉模型。

| 命令或场景 | 退出码与结果 |
| --- | --- |
| `pnpm --silent verify check --run 4e2da57502eb3976` | 0，9/9。包含 Agent 170/170、桌面 127/127、控制工具 20/20、规则 3/3。[检查记录](artifacts/verify-check.json) |
| `nsh check apps/mobile`、移动端 TypeScript 检查 | 均为 0。两个模拟器的已检查进程日志中，unknown class 和 fatal exception 的计数均为 0。[检查命令](artifacts/mobile-checks.json) · [运行记录](artifacts/android-runtime.json) |
| `node --test apps/mobile/tests/relay.test.mjs` | 0，2/2。包含账号发现、写权限撤销、归属版本、超过单帧的图片内容及重复请求去重。[测试日志](logs/mobile-tests.log) |
| 安装包构建、签名与对齐检查 | 均为 0，APK 签名 v3，原生库 16 KiB 对齐。原版 APK、源码包和证据包通过原版校验清单。[构建](logs/android-build.log) · [校验结果](artifacts/mobile-checks.json) · [新版摘要](../../../../dist/mobile/1.2.0/SHA256SUMS) |
| Linux 原生和浏览器 `chat-send`，随后取快照并生成报告 | 均为 0。实际打开两张原生截图，对照输入文字、发送键、消息和回复。同一运行的证据报告 `status=passed`、`visualStatus=passed`。[原生输入](screenshots/desktop-typed.png) · [原生回复](screenshots/desktop-replied.png) · [复核](artifacts/desktop-visual-review.json) · [浏览器日志](logs/desktop-browser.log) |

本次工作目录的 Git HEAD 为 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`。Android 交付以原版源码包为基线，限定于聊天输入、附件处理、加密草稿、发送与 Android 宿主；PC 和中继运行原交付代码。将新版补丁应用至原版源码后，19 个移动端文件与本次构建输入逐字节一致。[源码补丁](../../../../dist/mobile/1.2.0/android-1.2.0.patch) · [源码摘要](artifacts/mobile-source-digests.json) · [功能入口](../../../../references/features/android.md)

Android 系统相册、原生编辑菜单、进程重启与回执丢失使用 ADB 在安装包上操作。现有项目 CLI 的原生场景运行在 Linux，可将上述四个 Android 操作加入后续设备回归场景。

![系统相册、发送前的草稿和归属 PC 的读图结果](screenshots/overview.png)
