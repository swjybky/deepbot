# Herdr 右侧工作区

在 Herdr 中展开右侧工作区，可在文件、变更、终端与浏览器之间切换。文件支持按路径检索、预览和本地管理。

## Sub-features

- dock 切换分区、固定、拖拽调宽、双击复位、全宽阅读与收起恢复。
- files 搜索未展开的目录，展开和收起、定位、显示隐藏文件、手动刷新、拖入、复制路径及管理文件。

- viewer 原生只读代码高亮、行号、折行、查找和跳行。拖选或点击行号，再按 Shift 点终点。引用保存完整行并聚焦对话，参考只携带路径与行号。

- workspace 文件内容搜索、聊天路径定位、文档编辑、媒体和只读远端目录。Mod+Shift+F 搜索本机工作区内容，Mod+P 仍筛选文件名。点击聊天文件链接可跳转到行，HTML 在内置浏览器打开。Markdown 可查看排版、大纲、源码，CSV/TSV 可双击单元格编辑，Mod+S 保存。外部文件和远端目录只读。

- terminal 当前 Agent 固定为首标签。加号按当前会话目录创建独立 shell，右键重命名。切换分区或收起面板保活。关闭前会核对前台进程，空闲直接回收。主区和侧栏共用流式终端，旧会话可回退到屏幕快照。

- changes 工作区 Git 与本轮 AI 改动。Mod+Shift+D 切换变更，Mod+Shift+G 打开分支搜索。在工作区 Git 可初始化仓库、同步、处理冲突、勾选暂存、撤销、提交、储藏并按提交查看历史文件。在差异行号栏拖动或按 Shift 点选范围，再引用或加入参考。

- browser 内嵌网页、工作区 HTML 与相对资源、访问历史、固定及休眠、网页和元素引用。Mod+Shift+B 打开，Mod+L 定位地址，Mod+R 刷新，Mod+Shift+T 在当前工作区恢复关闭的网页。

## How to get to it (user POV)

切换到 Herdr，选择本机会话，点右上角侧栏按钮或按 Mod+Alt+B。Mod+Alt+F 切换全宽，Esc 退出全宽。Mod+P 搜索文件，Mod+J 打开终端。右键文件或点预览标题的更多按钮打开操作菜单，根目录操作在树标题右侧。

## Driving it with verify CLI

Preconditions: 按索引创建并检查隔离实例。

- dock 运行 `pnpm --silent verify ui run herdr-dock --run <run>`，观察拖窄和全宽截图。打开本地页面后在地址栏输入草稿，切至文件并收起，重新展开后网页及草稿都应保留。
- files 运行 `pnpm --silent verify ui run herdr-dock-files --run <run>`，在场景生成的独立工作区查看隐藏项，搜索 src main 后回车，收起并定位当前文件。新建目录和文件，重命名并拖入样本，取消删除后仍可见，确认删除后刷新不再出现。

- viewer 运行 `pnpm --silent verify ui run herdr-code-viewer --run <run>`。需要本机 Pi 可执行文件。场景用隔离 HOME 和 verify 假模型，选择第 10 至 18 行，依次加入参考和引用，检查输入框聚焦、四行预览及发送结果。可在证据目录的 `model-requests.jsonl` 核对消息。
- 在编辑器内按 Mod+F 查找、Mod+G 跳行、Alt+Z 切换折行。超过 2 MB 的文件先确认，超过 5 MB 的文件只展示前 5 MB。

- 运行 `pnpm --silent verify ui run herdr-workspace-preview --run <run>`。隔离工作区和 Pi 的准备同上。检查 Markdown 排版与源码切换，编辑保存后再次打开，图片缩放、聊天行范围高亮、项目搜索跳行及 HTML 浏览器预览。打开项目搜索也可点树标题上的放大镜。
- 真实远端机器需另做跨机验收。选择带机器前缀的会话，确认仅在展开目录时载入下级、文件只读，不显示新建和编辑操作。PDF 按页预览需要本机 Poppler，翻页后切回同一 PDF 核对页码。ZIP 支持普通 ZIP32 内的文本和位图，不解压到磁盘。

- 运行 `pnpm --silent verify ui run herdr-dock-terminal --run <run>`，使用同样的隔离 Pi 工作区。检查两个 shell、切换文件再收起重开、可见屏引用、搜索栏、空闲关闭及主终端截图。只在本实例内运行命令。
- 在原生 WebView 中手动补测时，第一个 shell 输入 `seq 1 50000`，滚轮上翻、切换再回看。第二个运行 `sleep 60`，关闭时先取消再确认，核对提示中的进程名和退出结果。在第一个 shell 运行 `echo src/main.ts:17 failed-test`，拖选 failed-test 后点引用，点击路径检查第 17 行高亮。Ctrl+Shift+F 打开搜索，Ctrl+L 清屏。
- 断线重新 attach 时由 Core 重放已有历史，旧连接未发完的输入不重放。旧屏幕快照协议没有原始字节历史。子标签属于本次桌面会话，不写入持久化配置，无需迁移。

- 运行 `pnpm --silent verify ui run herdr-dock-changes --run <run>`。在隔离临时仓库中新建、切换和删除分支，检查部分勾选、全选、撤回、未跟踪文件的取消和确认丢弃，储藏并恢复，提交后打开历史中的文件差异。
- 运行 `pnpm --silent verify ui run herdr-diff-review --run <run>`。使用本机 Pi 和隔离模型，切换 Unified 和 Split，展开上下文，选择第 1 至 3 行加入参考并引用第 2 行。核对模型收到文件行号及源码。让 Pi 写入 src/ai.ts，确认 Git 自动刷新、本轮 AI 统计、差异和原文件。
- 在额外的隔离仓库中制造变基冲突，核验保留己方或对方后继续。用 3,000 行新增文件检查折叠预览和展开滚动，用 50 文件提交检查详情按文件加载。二进制或任一版本超过 2 MB 应显示说明。

- 先运行 `pnpm --filter @deepbot/herdr-bridge build` 更新 sidecar 加载的开发模块，再运行 `pnpm --silent verify ui run herdr-browser --run <run>`。隔离 Pi 工作区的 index.html 通过相对路径加载 CSS 和 JS。核对预览、正文芯片、选区、拾取开关、固定保护、空白页入口、历史补全和恢复的地址。
- 使用隔离显示的鼠标补测拾取。在「拾取元素」开启时悬停 Apply changes，确认高亮框贴合按钮。点击后检查输入框有 #apply，发送到隔离模型，在 model-requests.jsonl 核对 selector、outerHTML、styles、rules 和 rect。不要向真实模型发送测试内容。
- 内存复测时在六个标签依次加载同一回环服务的六个等负载页面，记录第六次请求后第 3 到 7 秒内隔离进程树的 WebKitWebProcess 数与 RSS 中位数。与改前全挂载比较，切回休眠页确认新请求。后台最多保留三个普通页面，连续超限批量回收到最近一个。音频页豁免并占用预算，固定只防误关。每五秒检查，隐藏满二十分钟回收。
- 标签及最近关闭列表只在桌面会话内按工作区保留。访问历史保存在本机，最多 300 条，临时预览地址不入历史。旧版无需迁移。工作区预览按路径重新取址，桥接重连后可点刷新。

## Gotchas

- 所有写入和删除限于本次实例新建的临时目录。不要在仓库工作区试删文件。
- 文件管理器会启动外部程序，场景只测菜单和平台调用参数。真实外部窗口需要单独核验。
- 文件名搜索最多显示 500 条。扫描达到上限或监听覆盖不全时注意面板提示。
