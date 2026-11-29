# Android 全页面样式与对话页两个入口 验证记录

- 时间与时区：2026-11-27 20:28–21:20，America/Los_Angeles
- 验证人：Claude（小器派出的独立线程）
- 目标：首页头像、横线、名字下摘要；对话页悬浮头部、首末消息可读；小人直达配置、三个点原地展开正在做的事项；其余页面的字号、间距、对齐、安全区和点击区域
- 代码：独立工作区 `dist/mobile-style/source`，基于 20:28 的主工作区快照，21:00 合入主工作区当时最新的选图粘贴改动。相对主工作区的差异见 [android-style.patch](artifacts/android-style.patch)，`git apply --check` 在主工作区通过
- 环境：Linux x86_64，NSH 0.4.0，Android 15 x86_64 模拟器（emulator-5598，独立 AVD），1080×2400 / 420dpi；小屏用 `wm size 720x1280` + `wm density 320`（360×640dp）；ADB 点击和系统输入法
- 数据：隔离协调服务（127.0.0.1:29701，ADB reverse 到手机 29389）、一台真实归属电脑 sidecar、本地脚本模型（`派活 <标题>` 开后台事项，后台事项挂起保持进行中）。脚本见 [lab.mjs](artifacts/lab.mjs)、[phone.py](artifacts/phone.py)
- 参照：修改前为已发布的 Android 1.1.0（`dist/mobile/DeepBot-Android.apk`），同一份数据
- 产物：[DeepBot Android 1.2.1-style.1](../../../../dist/mobile/1.2.1-style.1/DeepBot-Android.apk)，versionCode 6（1.2.1-progress.2 已占用 5），SHA-256 见 [SHA256SUMS](../../../../dist/mobile/1.2.1-style.1/SHA256SUMS)
- 总结论：通过。最终 APK 安装版交互全部符合预期；最终源码 `verify check` 9/9 passed

## 修改前实测到的问题

| 位置 | 现象 | 图 |
| --- | --- | --- |
| 首页 | 置顶 Bot 名字下没有最新消息；置顶区下有一条横线；左上头像 44 且无底色；没有消息的 Bot 显示创建时间、摘要空白 | [修改前首页](screenshots/before-home.png) |
| 长中文名 Bot 的对话 | 标题胶囊不收缩，把「⋯」挤出屏幕；消息区整片空白 | [修改前](screenshots/before-long-chat.png) |
| 以列表开头的回复 | 气泡缩成序号宽，正文被压成极高的一列，原生滚动位置落到几万像素外的空白处（长名 Bot 空白的真正原因） | [开发中复现](screenshots/dev-list-collapsed.png) |
| 对话顶部 | 顶栏占一整条，消息从顶栏下开始；右上只有一个「Bot 详情」 | [修改前对话](screenshots/before-chat.png) |
| 详情 | 顶部 75pt 大头像和名字占去近三分之一屏；分段标签选中和未选中同样加粗 | [修改前配置](screenshots/before-detail-config.png) |
| 资料库 | 「记住的事」没有空状态，与「保存的资料」挤在一起 | [修改前资料库](screenshots/before-detail-library.png) |
| 动态 | 「事项」列表和「即将进行」之间只有 8pt，分组难分 | [修改前动态](screenshots/before-detail-activity.png) |
| 我的账号 | 邮箱、地址、设备都是散排文字，无分组；退出登录用实心主按钮 | [修改前账号](screenshots/before-account.png) |
| 改显示大小 | 1.2.0 起改显示大小或字体大小时界面重建，旧界面的存储调用打到已关闭的线程上，应用崩溃 | logcat `RejectedExecutionException` |

## 复现与结果

| 操作 | 观察结果 | 图 |
| --- | --- | --- |
| 打开首页 | 横线去掉；头像 52pt 带底色；置顶三格各显示一行摘要；普通行 48pt 头像、16 号名字、14 号摘要；无消息显示「暂无消息」、不显示时间 | [首页](screenshots/after-home.png)、[对比](screenshots/cmp1.png) |
| 电脑上给「产品经理」发消息 | 首页置顶格摘要随之更新为最新一条，未重新进入页面 | [远端更新后](screenshots/after-home-remote.png) |
| 打开小器，滚到底和滚到顶 | 顶部返回、Bot 胶囊、小人、⋯ 悬浮在消息上，下方渐隐；消息从顶铺到输入栏；顶部第一条完整显示在头部下方，底部最后一条完整显示在输入栏上方 | [底部](screenshots/after-chat-end.png)、[对比](screenshots/cmp2.png) |
| 打开长中文名 Bot，滚到底和滚到顶 | 名字截断，小人和 ⋯ 都在屏内；14 条列表回复完整，首条「长回复」和末条第 14 段都能读到 | [顶部](screenshots/after-long-top.png)、[底部](screenshots/after-long-end.png) |
| 点小人 | 直接打开当前 Bot 的「配置」标签 | [配置](screenshots/after-config.png) |
| 点 ⋯（无事项） | 在按钮下方原地弹出「正在做」，显示「现在没有进行中的事项」 | [空列表](screenshots/after-menu-empty.png) |
| 弹层开着时让电脑派两件事 | 不关闭弹层，依次出现 1 件、2 件，长标题两行截断，状态「进行中」 | [实时更新](screenshots/after-menu-live2.png) |
| 小器弹层 → 返回 → 打开产品经理 → ⋯ | 小器显示 2 件，产品经理只显示自己的 1 件 | [小器](screenshots/after-menu-xc.png)、[产品经理](screenshots/after-menu-pm.png) |
| 点弹层里的事项 → 再点事项 | 进入「动态」，再进入事项详情 | [动态](screenshots/after-pm-activity.png)、[详情](screenshots/after-work-detail.png) |
| 弹层开着时重启协调服务和归属电脑 | 弹层保持打开，连接恢复后继续读取，随后派的事项实时出现 | 过程未截图 |
| 资料库、动态、账号、新建、登录 | 每组都有「暂无」卡片，组间 16pt；账号页头像、邮箱、设备分组和在线点；新建页字段有标签、选中电脑用勾图标 | [资料库](screenshots/after-library.png)、[账号](screenshots/after-account.png)、[新建](screenshots/after-create.png)、[登录](screenshots/after-login.png)、[对比](screenshots/cmp3.png) |
| 360×640dp 小屏：首页、长名对话、键盘、弹层、配置、资料库、动态、账号、新建 | 无溢出；键盘弹起时草稿和最近一条回复都在键盘上方；弹层 300pt 宽在屏内 | [首页](screenshots/small-home.png)、[长名对话](screenshots/small-chat2.png)、[键盘](screenshots/small-keyboard.png)、[弹层](screenshots/small-menu.png)、[配置](screenshots/small-config.png)、[资料库](screenshots/small-library.png)、[动态](screenshots/small-activity.png)、[账号](screenshots/small-account.png)、[新建与键盘](screenshots/small-create-kb.png) |
| 应用打开时改 `wm size` / `wm density` | 不再崩溃，界面按新尺寸重排 | crash 日志计数不变 |
| 退出后草稿 | 离开再进入长名 Bot，草稿 `draft-line-one` 保留 | [底部](screenshots/after-long-end.png) |

## 最终安装版交互记录

21:13–21:15 用最终 APK（`versionCode=6`，`versionName=1.2.1-style.1`，SHA-256 `e696413c…ec43b`）强停后冷启动，用 [final.py](artifacts/final.py) 逐步操作并读回界面，每步记录在 [final-interaction.jsonl](artifacts/final-interaction.jsonl)。

| 步骤 | 读回结果 | 图 |
| --- | --- | --- |
| 冷启动首页 | 账号头像、6 个 Bot、置顶格和普通行都有摘要，空白助手为「暂无消息」 | [首页](screenshots/final-home.png) |
| 电脑给「写作」发新消息 | 置顶格摘要从「第 1 段…」变为最新回复「收到，这是电脑上…」 | [远端更新](screenshots/final-home-remote.png) |
| 打开长名 Bot | 返回、Bot 配置、正在做的事项、发送都在屏内；末条「第 14 段」完整可见 | [底部](screenshots/final-chat-end.png) |
| 滚到顶 | 首条「长回复」和「第 1 段」在悬浮头部下方完整可见 | [顶部](screenshots/final-chat-top.png) |
| 点小人 | 打开「配置」，读到名字、模型配置、事项并发上限、规矩 | [配置](screenshots/final-config.png) |
| 电脑派 1 件后点 ⋯ | 弹层显示「1 件」「汇总第四季度经营数据」 | [打开](screenshots/final-menu-open.png) |
| 弹层开着再派 1 件 | 不关闭弹层，变为「2 件」，新事项在上 | [实时更新](screenshots/final-menu-live.png) |
| 点弹层里的事项 | 进入「动态」，两件进行中，「已结束」入口在底部 | [动态](screenshots/final-activity.png) |
| 返回首页，打开空白助手，点 ⋯ | 只显示「现在没有进行中的事项」，不带上一个 Bot 的事项 | [切换后空列表](screenshots/final-menu-switch-empty.png) |
| 按系统返回键 | 弹层关闭，仍停在对话页 | 记录见 jsonl |

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `nsh check .`（apps/mobile） | 0 | 通过，无未知样式类 | [日志](logs/nsh-check-mobile.log) |
| `node --test apps/mobile/tests/*.test.mjs` | 0，4/4 | 通过，含新增的首页摘要与气泡宽度规则 | [日志](logs/android-node-tests.log) |
| `nsh test tests/peer-panel.test.tsx`（apps/desktop） | 0，1/1 | 通过；用改前的 PeerPanel 跑同一用例失败（`expected 1 to be 2`），证明能拦住空状态回退 | 本记录 |
| `apps/mobile/android-host/build.sh` | 0 | v2/v3 签名，覆盖安装 1.1.0 成功 | [日志](logs/apk-build.log) |
| `pnpm --silent verify check`（dist/mobile-style/source，最终源码 `fa2bd3b`，runId `f2c626bb9993609d`，sourceVersion `a12a5bfb…123d3f`） | 0，9/9 | 全部 passed，桌面 UI 128/128（含新增 `peer-panel.test.tsx`） | [结果](artifacts/verify-check.json)、[UI 日志](logs/verify-ui-test.log) |

## 边界与未验证

- 实体手机、Android 9–11 的粘贴回归、iOS 未验证。本次未改粘贴逻辑，只把选图粘贴线程的最新代码合进来一起打包。
- 归属电脑离线时首页显示「电脑离线」、弹层显示「归属电脑离线」，按代码路径判断，未单独截图。
- 本 APK 包含主工作区 1.2.0 最终源码（选图粘贴、Android 11 选区保留），21:10 复核主工作区的移动端文件与合入时一致。
- 「回复过程展示」线程的改动（1.2.1-progress.2）不在本 APK 中。它改了 `App.tsx` 对话页的两处（消息列表末尾的 `ReplyProgress`、状态行去掉「电脑正在回复…」），与本次的对话页重排有文本冲突，合并时需要把 `ReplyProgress` 放进新的消息列表 `View` 末尾。
- 桌面端远端 Bot 信息栏共用 `PeerPanel`，同样得到分组间距和每组空状态；桌面原生截图未取，由新增 UI 用例覆盖。
