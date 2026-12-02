# DeepBot Android

手机登录与电脑相同的 DeepBot 账号，可从首页访问同账号在线电脑上的 Bot。Bot、模型、工具和会话账本都由归属电脑运行。

## 安装与登录

1. 安装正式打包产出的 Android APK（例如 `dist/mobile/DeepBot-Android.apk`；每次正式发包按版本号产出，并严格递增 `versionCode`）。支持 Android 9（API 28）及以上，包含 arm64-v8a 和 x86_64。ADB 覆盖安装使用 `adb -s <设备序列号> install -r dist/mobile/DeepBot-Android.apk`。
2. 手机与电脑填写相同的协调服务 HTTPS 地址、邮箱和口令，点「登录并连接」。电脑入口在「我的设置 → 电脑」。服务预置账号后，两端可以按任意顺序登录；首次建号使用服务签发的注册邀请码。
3. 手机首页自动出现在线电脑上的 Bot。点「＋」选择归属电脑并新建。进入聊天后默认使用文字输入，输入框随换行向上长高，最多显示八行，多出的内容在框内滚动。输入行右侧有文字时显示「发送」，无文字时点「＋」打开系统相册。图片进入待发送区，可移除，也可点缩略图旁的「发送」发送纯图。长按输入框用系统菜单粘贴，文字插入光标或选区，图片进入待发送区。点顶部中间 Bot 胶囊进入当前 Bot 配置，点右上角「⋯」查看当前 Bot 的事项和例行。
4. 首页左上角头像进入「我的设置 → 语音输入 → 语音识别」，配置小米 MiMo 或阿里云百炼的 API Key、模型、服务地址和语言，支持测试连接。聊天时点输入行左侧的语音图标切换到「按住说话」，按住录音、上滑可取消，松手识别后自动发送。已有草稿或暂时无法发送时，识别结果填回可编辑的文字框。文字模式中点输入框内的小麦克风开始录音，再点停止键结束，识别文字填入输入框，编辑后点「发送」。首次录音时系统会请求麦克风权限。
5. 旧配对版首次升级会带入原地址和邮箱。用原账号登录后，首页「查看待确认操作」可在原电脑确认上次的创建或发送。请求沿用原账本标识，已执行的操作只产生一份结果。
6. 开发时可执行 `adb -s <设备序列号> reverse tcp:29389 tcp:<协调服务端口>`，手机填 `http://127.0.0.1:29389`。实体手机使用自己的网络能访问并信任的 HTTPS 域名。

## 设备与中继

| 操作 | 两端使用的协议 |
| --- | --- |
| 登录和复登 | `/api/v1/auth/challenge`、设备 Ed25519 签名、`/api/v1/auth/login`。首个账号可通过 `auth/register` 建立。 |
| 发现设备、Bot 和首页摘要 | 设备凭据换取 `/api/v1/ws-ticket` 的一次性票据，连接 `/ws/v1/control`。账号设备目录主动推送；Bot 目录用加密的 `directory.sync.req`、`directory.page` 协商。 |
| 聊天和面板 | `command.fwd/res` 发送创建、文本、历史请求，`event.push` 推送所选会话，`thread.unwatch` 结束订阅。两端的详情均使用 `panel.req/res`，每页 16 行，正文按需读取。 |
| 图片 | 带图发送复用电脑的 `message.send-images`，大消息通过现有加密 `control.chunk` 分块。聊天图片按新消息优先的并发队列自动经 `image.req` 与 bulk 通道拉取并核对 SHA-256 后在气泡内行内渲染（按账号/Bot 隔离 LRU 缓存），点图进入 `FileViewer` 放大查看时优先复用缓存（未命中时走 `preview.req` 或旧电脑回退 `image.req`）。 |
| 断线和退出 | 失连时待确认写入保留到用户重试。前台重连后重取设备目录、Bot 和当前会话。退出登录清除会话凭据，同账号复登复用设备身份。撤销设备资格后，客户端返回登录页。 |

新版 Android 可直接使用支持电脑账号挑战和双 WebSocket 通道的协调服务。更新归属电脑可启用远端创建和完整面板；更新协调服务会停用旧配对入口。升级沿用原账号、电脑身份及账本。手机身份密钥与待确认写入由 Android Keystore 保护。

从 1.1.0 升到 1.2.0 只需覆盖安装手机 APK。1.1.0 配套归属 PC 和协调服务已支持本次使用的图文命令和控制分块。每条可附 3 张 PNG、JPEG 或 WebP，发送时单张上限 6 MiB、合计 12 MiB。相册会缩放大照片，过大的剪贴板原图可从相册选择。草稿按账号、归属电脑和 Bot 会话加密保存。电脑离线或未返回回执时，重新连接后点「重试」，手机沿用原请求编号。

归属 PC 会检查 Bot 所用模型是否支持图片。自定义视觉模型若提示无法识别能力，在电脑「设置 → 模型」里选择「文本和图片」，然后在手机上发送保留的草稿。

## 从源码构建

仓库依赖见根目录的 `package.json`、`pnpm-lock.yaml` 和 `rust-toolchain.toml`。使用 Node 24 或以上、项目指定的 pnpm、NSH 0.4.0 CLI、与之匹配的 Android AAR、JDK 17、Android SDK Platform 36 与 Build Tools 36.0.0。

```sh
pnpm install --frozen-lockfile
nsh check apps/mobile
apps/mobile/android-host/build.sh dist/mobile/DeepBot-Android.apk
```

脚本会自动选择 JDK 17+ 编译宿主，并在打包前后依次执行门禁校验：打包前执行 `nsh check apps/mobile`、`scripts/check-source-copies.mjs`、`scripts/check-source-copies.mjs --patches --strict-scope mobile` 与 `scripts/check-android-release.mjs` 预检；签名与 `zipalign` 完成后再使用 `--reference-build-dir` 执行同源性与正式发包门禁复检。正式打包默认处于严格 `release` 模式（要求递增 `versionCode`）；仅做本地 QA 隔离验证、不升级版本号时可使用 `DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh /var/tmp/.../DeepBot-QA.apk`（切换为 `--mode dev` 仍保留 Manifest、资源与同源性等全部校验）。默认读取 `$HOME/Android/Sdk` 和 `$HOME/.nsh/embed/android/nsh.aar`，支持 `ANDROID_HOME`、`ANDROID_BUILD_TOOLS`、`NSH_ANDROID_AAR` 覆盖。第一个参数可指定 APK 输出位置。默认采用本机 Android 调试签名。使用自有签名时提供 `ANDROID_KEYSTORE`、`ANDROID_KEY_ALIAS`、`ANDROID_STORE_PASSWORD`、`ANDROID_KEY_PASSWORD`。覆盖安装要求包名和签名一致。
