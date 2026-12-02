# Linux 聊天图片粘贴验证

## 负责人复验

复验时间为 2026-11-29 18:06 至 18:09 PST。

- Android 输入区事项执行的 `pnpm --silent verify check --run ef09dc7315756317` 已通过，退出码为 0，`ok: true`，16/16 项通过，每项退出码均为 0。复用时主工作树的完整指纹为 `94b989451c4740d3e68276a2b0105f826ec27f5a75f10244e9b915c60b6c3386`，五个剪贴板源码及回归文件和该轮快照逐字节一致。 [全量检查 JSON](artifacts/verify-check-final.json) · [退出码记录](logs/verify-check-final-exit.log) · [源码核对](artifacts/final-source-proof.log) · [Android 原验收](../../../mobile/2026-11-29/174236-android-chat-composer/report.md)
- 同一个 run 和指纹补跑 `verify ui run chat-composer --target native`，退出码为 0，逐张复核了短句、折行、输入区高度上限和发送后回缩四张原生截图。启动前 `fresh: true`。随后并行的连接器编辑改变了全仓总指纹，复核报告显示 `status: stale`、`visualStatus: passed`，`failed` 和 `missing` 均为空。16/16 和该原生场景都对应上面的指纹。 [启动前状态](artifacts/verify-env-before-final.json) · [原生场景](artifacts/verify-native-final.json) · [截图复核](artifacts/verify-review-final-input.json) · [证据汇总](artifacts/verify-evidence-final.json) · [后续差异路径](artifacts/final-source-drift.log)
- 独立 Sway Wayland 会话从主工作树启动桌面开发宿主。实际在 Nautilus 复制 PPM 编码的 `.pic` 测试图后按 Ctrl+V，看到单张图片缩略图和原有 `KEEP-PASTE-DRAFT`。点缩略图关闭后，输入条回到单行，文字仍在。该次重放的五个剪贴板文件和全量检查快照一致，发图命令的字段及附件上限也已核对。 [粘贴后](screenshots/recheck-wayland-paste.png) · [移除后](screenshots/recheck-wayland-removed.png) · [剪贴板类型](logs/final-nautilus-recheck-types.log) · [宿主启动日志](logs/final-wayland-host.log)

### 真实微信待协助

在无历史数据的独立 Wayland 会话启动了已安装的 Linux 微信 4.1.13.29。直接向客户端传入可读取的合成 PNG，仍停在登录界面。尝试「仅传输文件」和 `Alt+A` 后，也没有出现可复制图片的查看页。本轮实际剪贴板类型来自测试文件的 Nautilus 复制，微信内真实图片复制仍待验。截图只裁取应用标题及入口文字。 [测试图 SHA-256](logs/wechat-test-image-sha256.log) · [应用标题](screenshots/wechat-valid-file-title.png) · [仅传输文件入口](screenshots/wechat-transfer-entry.png) · [隔离探测记录](logs/wechat-final-probe.log)

人工取证只需要一张 DeepBot 输入区截图。验证人在用户的 Wayland 会话启动受检源码的隔离窗口，预填 `KEEP-PASTE-DRAFT`。用户在已登录的 Linux 微信「文件传输助手」打开合成测试图，对图片本身右键点「复制」，回到隔离窗口按 Ctrl+V。截图保留缩略图与预填文字或当时的错误提示，同时记下微信版本和候选源码指纹。取证停在待发草稿，点缩略图右上角即可检查移除。 [合成测试图](artifacts/paste-test.png)

## 原验证记录

- 时间为 2026-11-29 17:32 至 18:00 PST。目标是在 Linux 桌面把剪贴板中的可解码图片放入当前会话的待发草稿，保留文字草稿和附件上限。
- 安装版为 DeepBot 1.3.2，运行程序来自 1.3.2 安装目录，构建提交为 `6b08c6fd00dea3111f75d271321d976b096f15f5`。前次补丁在该提交的祖先 `9fcf49ce`，本轮基线 `bef792c` 与安装提交的相关剪贴板源码一致。安装二进制含前次补丁的 MIME 标记。 [安装元数据](artifacts/installed-build-info.json) · [进程、校验值与 Git 核对](logs/install-lineage.log)
- 验证宿主为 Linux 7.0.0-43-generic x86_64、GTK 4.22.4、NSH 0.4.0 (e626a8d)。补充验收在隔离的 Sway 1.11 Wayland 会话，运行真实 NSH 桌面入口和 Node sidecar，测试图、剪贴板和数据库独立，模型是仅监听本机的替身。窗口 1240×820，GDK Wayland/Cairo。verify 原生场景另使用私有 Xvfb。

## 复现与实现

1. Nautilus 复制 `clipboard-source.pic`，在安装版的输入框按 Ctrl+V。文件实际编码为 PPM，旧版弹出建议选择 PNG/JPEG/WebP 的提示，并将文件路径附在 `KEEP-DRAFT` 后面。 [测试文件](artifacts/clipboard-source.pic) · [剪贴板格式](logs/before-nautilus-types.log) · [复现截图](screenshots/before-nautilus-pic.png)
2. 模拟剪贴板同次提供 TXT 文件地址、对应路径文本、损坏的 `image/png` 和含有效 PNG 字节的 `image/image`。旧版给出相同提示。该组合用于复现旧版分支，真实微信会话的剪贴板格式待核验。 [模拟来源](artifacts/offer.py) · [格式](logs/before-mixed-types.log) · [复现截图](screenshots/before-mixed.png)
3. Linux 改为按剪贴板实际提供的本地文件、原始字节或内嵌图片解码。MIME 用来安排尝试顺序，一种表示失败后继续读取其余表示。PNG、JPEG、WebP 保留原编码，其他解码成功的图片转成 PNG。导入图片后，只有文件名或路径的文本会被抑制，正文仍按原来方式粘贴。读取字节设上限，转换在线程池执行。 [宿主读取](../../../../vendor/nsh-platform-linux/src/system.rs) · [功能地图](../../../../references/features/chat.md)

旧版用有限的文件签名预筛本地文件，PPM 到不了系统解码器。读取位图时先选固定 MIME，首选数据失败后，非图片文件地址还会让部分后备读取被跳过。

## 原生操作与结果

| 来源或检查 | 操作与观察 | 证据 |
| --- | --- | --- |
| 真实文件管理器，Nautilus 50.2.2 | Ctrl+C 同一个 PPM `.pic` 文件，再按 Ctrl+V。输入框显示一张比例正确的缩略图，`KEEP-DRAFT` 原文保留。点缩略图右上角后图片消失，输入条恢复单行。 | [粘贴后](screenshots/after-nautilus-pic.png) · [移除后](screenshots/after-nautilus-removed.png) |
| 模拟混合剪贴板 | 原样重放步骤 2。有效 PNG 进入待发区，`KEEP-DRAFT` 后面没有附上 TXT 路径。GTK 回归额外覆盖内容损坏但图片签名正确的首选数据，以及有效图片位于自定义二进制 MIME 的组合。 | [剪贴板格式](logs/after-mixed-types.log) · [粘贴后](screenshots/after-mixed.png) · [GTK 回归](logs/gtk-tests.log) |
| 真实浏览器，Chrome 156 经 XWayland | 右键本地测试页图像，点击「复制图片」，切到 Wayland DeepBot 按 Ctrl+V。原 1.3.2 和候选都显示一张缩略图。 | [浏览器菜单](screenshots/chrome-copy-menu.png) · [剪贴板格式](logs/after-browser-types.log) · [候选草稿](screenshots/after-browser.png) |
| 真实截图，Grim + wl-copy | 截取同一隔离屏幕的测试图区域，将 PNG 写入剪贴板，Ctrl+V 后看到截图缩略图。 | [剪贴板格式](logs/screenshot-types.log) · [截图草稿](screenshots/after-screenshot.png) |
| 文字、发送与后台刷新 | 有图片时粘贴 ` | TEXT-PASTE`，正文和缩略图同时保留。前面各次粘贴均为 0 条发送命令。实际点击「发送」后，sidecar 收到 1 条 `message.send-images`，以同一请求 ID 回执，本地替身收到 `image_url` 并回复。随后录入的 `REFRESH-DRAFT` 和新贴图片在回复前后都可见。 | [粘贴文字](screenshots/after-plain-text.png) · [回复前](screenshots/before-sidecar-refresh.png) · [回复后](screenshots/after-send-refresh.png) · [发送记录](logs/agent-tap.log) · [模型记录](logs/test-model.log) |
| 数量与体积 | 第 4 张触发三张上限，前三张保留。7,203,966 字节图片触发单张 6 MiB 上限。逐次粘贴三张 4,487,714 字节图片时第三张触发总量 12 MiB 上限，前两张保留。 | [张数](screenshots/after-count-limit.png) · [单张](screenshots/after-byte-limit.png) · [合计](screenshots/after-total-limit.png) · [测试图大小](logs/boundary-fixtures.log) |
| 真实微信 4.1.13.29 | 独立 Wayland 会话启动了客户端，窗口停在登录页，测试图片无法进入可复制的聊天画面。本轮未验证微信内右键复制图片或从该来源拿到真实剪贴板内容。 | [隔离微信窗口](screenshots/wechat-login-only.png) |

已查看原图并按输入条、对话区、后台刷新和顶部反馈约束逐项确认。缩略图位于原有圆角输入条内，正文在图下，加号与发送键在两端。成功粘贴无提示打断，附件上限提示在顶部。

## 自动检查

| 命令与范围 | 结果 | 证据 |
| --- | --- | --- |
| GTK/Xvfb `cargo test --offline --manifest-path vendor/nsh-platform-linux/Cargo.toml read_pasted_handles_uris_combos_webp_html_and_plain_text` | 退出码 0，1 个组合用例通过。覆盖 JPEG `.pic`、PPM `.pic`、WebP、GIF、HTML 本地或内嵌图片、MIME 回退、图片说明与纯文本。 | [GTK 日志](logs/gtk-tests.log) |
| 同一 crate 的 `cargo test ... paste_image` | 退出码 0，5/5 通过。 | [共用读取测试](logs/paste-image-tests.log) |
| `pnpm --silent verify check --run 77c796e118b2362a`，源码指纹 `a1c7ba7a25c567b516b54ae1aa7b4e13cc185bd42ddf1f14d9030ae525a6eb43` | 退出码 1，14/16。桌面测试 147/147，Agent 测试 207/207。失败项为并行编辑中的 Android 语音生命周期和录音取消用例。 | [全量 JSON](artifacts/verify-check-working-tree.json) · [桌面测试日志](logs/desktop-tests.log) · [Agent 日志](logs/agent-tests.log) · [失败与源码对照](logs/working-tree-snapshot.log) |
| 同一 run 的 `verify ui run chat-composer --target native` 与截图复核 | 场景退出码 0，四张原生截图逐张复核通过。整体 `evidence report` 为 `stale`，`visualStatus` 为 `passed`，共享源码快照后仍有移动端改动。 | [场景](artifacts/verify-composer-authoritative.json) · [复核](artifacts/review-authoritative-input.json) · [报告 JSON](artifacts/verify-evidence-report.json) |
| `pnpm --silent verify check --staged`，临时索引中的 `bef792c` 加本次桌面补丁 | 退出码 0，14/14 通过。runId 为 `dd00831111918bca`，源码指纹为 `0f099efbaa28ab51ba2415f287309db5011931b319fa5e82382587b90c2f4c23`。 | [隔离检查 JSON](artifacts/verify-check-clipboard-only.json) · [临时索引文件](artifacts/clipboard-verification-index.txt) |
| 主工作树的 `node scripts/check-source-copies.mjs` 和 `--patches` | 两项退出码均为 0。 | [源码副本规则](logs/source-copies-host.log) · [历史补丁检查](logs/source-patches.log) |

首次桌面用例失败时，实测反馈已显示，文本断言遗漏了统一的「提示」前缀。修正匹配后单测通过，随后桌面全套通过。测试副本和主工作树的本次五个桌面源码与回归文件逐字节一致。 [首次断言](logs/initial-test-assertion.log) · [定向复测](logs/non-image-test-final.log) · [源码校验值](artifacts/clipboard-source-sha256.txt)

最终源码重新编译后在私有 Wayland 会话重放 Nautilus 和混合剪贴板，两项均进入草稿并保留正文。私有 Wayland 和 verify 实例已停止，verify 删除了本轮测试数据。 [Nautilus 重放](screenshots/final-nautilus.png) · [混合剪贴板重放](screenshots/final-mixed.png) · [发送计数](logs/acceptance-events.log) · [隔离附件存储](logs/attachment-store.log) · [verify 清理](artifacts/verify-data-delete.json)

验证资料保存在本机。交付范围为主工作树源码和验证证据。
