# 性能与包体积 10 倍优化方案

2026-12-21 调查，基准版本 1.3.20。下面「进度」记录 1.3.21 已做的部分，其余章节是当时的方案。

## 进度

| 项目 | 状态 | 结果 |
| --- | --- | --- |
| P2 Agent 单文件化 | 完成 | 12,362 个文件变成 74 个，启动 390 毫秒降到 220 毫秒 |
| P3 原生程序 | 完成 | 70.7 MB 降到 38.7 MB |
| P4 强压缩 | 完成 | Linux 包 91.6 MB 降到 41.5 MB（本机）。GitHub 构建的 1.3.21：Linux 41.9 MB，Mac 用系统的 ULMO，42.7 MB，Windows 用 lzma2/ultra64，41.9 MB |
| Node 去符号 | 完成 | Linux 压缩后 31.7 MB 降到 27.3 MB |
| 打包缓存 | 完成 | 按平台缓存 Rust 编译产物。GitHub 打包步骤命中缓存时 Mac 4.3 分钟、Windows 4.5 分钟。没有缓存时 Mac 约 16 分钟、Windows 约 23 分钟、Linux 13.5 分钟，比 1.3.16 的 12.6、12.3、7.3 分钟慢 |
| R1 空轮询不落盘 | 完成 | 没有新汇报时不再写数据库，有测试覆盖 |
| R0 计量 | 完成 | Agent 每小时在 stderr 写一行收发次数和大小 |
| R2 快照 | 部分完成 | 内容相同的快照不再重复发送。增量协议未做 |
| P1 本地 Linux 出压缩 DMG | 不做 | `mkdmg` 写出的 `pack-checksum` 是错的，没有 Mac 能验证是否影响打开。正式包改由 GitHub 的 Mac runner 构建 |
| P5 精简 Node | 未做 | Node 占了压缩包的三分之二，要接近 10 倍只能动它 |
| P6 只含更新的包、R3、R4 | 未做 | |

与方案不同的地方：

- 入口是 `agent/dist/app/main.js`，与 `src/runtime` 同深，`.env` 的查找位置不变。
- Bedrock 和 OAuth 模块作为独立入口打包，名单在打包时从 `pi-ai` 自动读取，不需要改 Agent 代码注册。
- 保留函数名，不压缩标识符，报错堆栈仍可读，所以没有单独归档 sourcemap。
- 编译参数写在仓库根的 `.cargo/config.toml`，对渲染和 QuickJS 相关的包保留 `opt-level=3`。
- 重复快照有两个来源：在线设备的 `lastSeenAt` 每次都取当前时间，以及其他设备上下线会触发广播。前者改为固定值，后者由出口处的比较过滤。
- 安装后可以在「我的设置 → 通用 → 软件更新」手动更新，见[发布指南](release.md#手动更新)。

调查期间本机应用在 19:14 被另一次打包（`5fc495e`）重装并重启。21 小时的累计数据取自重启前的进程（`48a01e0`），逐秒采样取自重启后的进程，下文分别注明。

目标：Mac 安装包从 341 MB 降到约 35 MB，空闲时的磁盘写入和管道流量降 10 倍以上，只改界面或 Agent 时的打包时间降 10 倍。

## 现状

| 指标 | 数值 | 来源 |
| --- | --- | --- |
| Mac DMG（1.3.19，Linux 上打） | 340,750,255 字节 | 当时的交付记录 |
| Mac zip（1.3.16，CI 上打） | 87.2 MiB | GitHub Actions 制品 |
| Linux 安装后 / 压缩包 | 337 MB / 91.6 MB | 本机 |
| CI 打包步骤 | Linux 436 秒，Windows 735 秒，Mac 758 秒 | 1.3.16 运行记录 |
| 桌面进程 | 平均 CPU 5.5%（21 小时），内存 877 MB（21 小时）、461 MB（9 分钟）、约 280 MB（空数据刚启动） | `/proc`，隔离实例 |
| Agent | 写盘 46.8 GB（21 小时），内存 401 MB（21 小时）、366 MB（9 分钟）、约 147 MB（空数据刚启动） | `/proc`，隔离实例 |

### 包为什么大

1. **DMG 没压缩。** `scripts/release/package-local-macos.py` 的 Linux 分支写死 `-mode udro`。原因是 7-Zip 会对 `udzo` 报 `pack-checksum` 警告，而脚本不接受警告。
2. **依赖原样打进去。** 12,362 个文件，其中 sourcemap 26 MB，`.ts`/`.mts` 24 MB。
3. **原生程序没做发布优化。** NSH 生成的 release 配置没有 LTO，也不去符号。
4. **Node 是完整官方版。** Linux 版 150 MB，其中调试信息和符号 33 MB，ICU 多语言数据 31.6 MB。Agent 源码里只有几处 `localeCompare` 和一处 `\p{L}` 正则用到相关能力。

### 运行时为什么费

1. **每个运行中的事项都在空写磁盘。** `packages/agent/src/runtime/app-pump.ts` 的 `poll` 阶段每 750 毫秒调一次 `runtime.sleepUntil`，没有新内容也提交检查点。隔离实例实测：0 个事项 0 KB/s，1 个 75 KB/s，3 个 225 KB/s。真实进程安静时也是 75 KB/s，21 小时平均 597 KB/s。空写占 46.8 GB 的多少还没拆分，要靠 R0。
2. **反复推全量快照。** Agent 每次把约 9.6 MB 的完整状态推给界面。重启后采样约 10 秒一次，重启前 21 小时累计 26.9 GB，折合平均约 29 秒一次。是谁触发的还没查明，候选是 `multihost/manager.ts` 里的 `emitMergedSnapshotNow` 和 `runtime/app.ts` 的 `publish`。
3. **桌面宠物待机也在 24 帧重绘。** 没有快照的那些秒，桌面进程仍每秒用约 60 毫秒 CPU。归因到宠物是推断，依据是 `STANDBY_FRAME_INTERVAL_MS = 42`，要靠开关对照确认。
4. **内存偏高。** Agent 的内存主要跟数据量有关，启动 9 分钟就接近 21 小时的水平。桌面进程 9 分钟到 21 小时之间又涨了约 400 MB，原因未查明。

## 包体积

下表是用 Linux 1.3.20 的内容做的替身实测。DMG 用同一个 `mkdmg` 生成，LZMA 一列按 1 MB 分块压缩估算。Mac 数值按比例推算，需要在 Mac 构建上确认。

| 做到哪一步 | 替身大小 | 倍数 | Mac 推算 |
| --- | --- | --- | --- |
| 现在 | 352 MB | 1 | 341 MB |
| 改用压缩 DMG（`udzo`） | 93 MB | 3.8 | 约 90 MB |
| 加 Agent 单文件化、LTO、去符号 | 62 MB | 5.7 | 约 60 MB |
| 加 LZMA 压缩（`ULMO`） | 45 MB | 7.9 | 约 43 MB |
| 加精简版 Node（small-icu） | 36 MB | 9.8 | 约 35 MB |
| 另做「只含更新」的包（不带 Node） | 13 MB | 27 | 约 13 MB |

各项实测：

| 部分 | 现在 | 优化后 |
| --- | --- | --- |
| Agent 目录 | 约 90 MB，12,000 多个文件 | 7.3 MB，79 个文件 |
| 原生程序 | 70.7 MB | 34.1 MB（`lto=fat`、`codegen-units=1`、`strip`、`opt-level=s`） |
| Node | 150 MB | 117 MB（仅去符号） |
| Agent 冷启动 | 435 毫秒 | 302 毫秒 |
| 桌面启动到 Agent 建库 | 约 330 毫秒 | 约 180 毫秒 |

### 做法

**P1 压缩 DMG。** 改 `package-local-macos.py`：Linux 用 `udzo`，7-Zip 检查只放行 `pack-checksum` 这一种警告。包内文件树的逐字节比对保留，它才是真正的完整性检查。更好的做法是修正写入器的校验和。

**P2 Agent 单文件化。** 新增 `scripts/release/bundle-agent.mjs`，用 esbuild 打包，`package.mjs` 和 `package-local-macos.py` 共用。

- 两个 worker（`pi-codemode` 的 `worker.js`、`pi-durable` 的 `node-worker.js`）作为独立入口输出，文件名不变。
- 两个 wasm（`quickjs.wasm`、`photon_rs_bg.wasm`）按原包路径保留。
- Bedrock 和 OAuth 模块用变量路径动态加载，打包器跟不进去。用库自带的 `setBedrockProviderModule`、`registerBundledOAuthFlowLoaders` 注册，否则登录会在运行时才失败。
- `apps/desktop/src/sidecar.rs` 优先启动 `agent/main.js`，开发环境仍用 `src/main.ts`。
- 打包脚本里检查 `src/main.ts`、`chat-tools.ts`、依赖版本的断言，改为检查打包清单。
- sourcemap 单独归档，不进安装包，保证线上报错能还原。

**P3 原生程序。** 打包时设置 `CARGO_PROFILE_RELEASE_LTO=fat`、`CODEGEN_UNITS=1`、`STRIP=true`、`OPT_LEVEL=s`，不改 NSH。不开 `panic=abort`，NSH 可能依赖 panic 恢复。符号文件单独归档。

**P4 LZMA。** Mac 上用 `hdiutil -format ULMO`。Linux 上给 `mkdmg` 增加 LZMA 块。最低系统是 macOS 14，满足要求。Linux 包同时从 gzip 换成 xz 或 zstd。

**P5 精简 Node。** 自编译 `--with-intl=small-icu`，去掉 npm。产物按版本缓存，只在升级 Node 时重编。

- 风险：非英文的 `localeCompare` 排序和 `Intl` 日期格式会变，上线前需要对照。
- 风险：要自己跟进 Node 安全更新，还要在 Mac 上重新签名并保留 JIT 授权。
- 只有确实要跨过 10 倍这条线才做。

**P6 更新包。** Node 很少变。已安装用户只下载程序和 Agent，约 13 MB。需要先设计更新流程，建议排在最后。

## 打包时间

CI 每次从零编译全部 Rust 依赖，这是耗时大头（推断，日志没有编译耗时明细）。

1. 按 `Cargo.lock`、Rust 源码、`vendor/`、工具链版本的哈希缓存编译产物。只改 TSX 或 Agent 时不再重编 Rust。
2. LTO 只用于正式包。本次试验里，两个 LTO 构建各限 12 线程并同时运行，从零编译分别用了 237 秒和 291 秒。日常自测包用默认配置。
3. Agent 打包本身 0.2 秒，生成压缩 DMG 0.3 到 0.7 秒，都不是瓶颈。

目标：只改界面或 Agent 时，单平台打包从 7 到 13 分钟降到 1 分钟左右。改了 Rust 时做不到 10 倍。

本机 `apps/desktop/target/debug` 已有 42 GB，可以在 `prune-dist.mjs` 里加一个需要确认的清理选项。

## 运行时

**R0 先加计量。** Agent 按文档类型统计提交次数和字节数，全量快照带上触发原因，放进诊断命令，不记录内容。没有它，快照的触发者和内存增长只能靠猜。

**R1 空轮询不落盘。** `poll` 阶段没有新汇报时只在内存里等待，检查点只在有新进展或阶段变化时写。同时让执行器有事件时主动唤醒，轮询间隔空闲时逐步拉长到 5 秒。

- 重启恢复不受影响，恢复依据是派工的 `cursor` 和 `sessionRef`，它们随汇报提交。
- 预期：空闲写入从每个事项 75 KB/s 降到接近 0。

**R2 快照改增量。** 协议新增 `snapshot.patch`，按集合和 id 发送新增、修改、删除。全量只在首次连接、重连和序号对不上时发送。

- `multihost/thread-sync.ts` 已有 `computeSnapshotDeltas`，先复用。
- 内容没变就不发。如果空闲时的快照内容确实没变，这一条就能消掉大部分流量，要靠 R0 确认。
- 协议两端一起改。旧界面连新 Agent 时，按握手版本退回全量。

**R3 宠物待机降帧。** 待机呼吸降到每秒 4 帧左右，眨眼和转头时短暂提速，窗口被遮挡或锁屏时停止。这会改变观感，需要改前改后对比确认。

**R4 内存。** R2 落地后再跑 24 小时对照。桌面进程仍然增长时，再分别看 QuickJS 堆、图片缓存和语音模型。

## 顺序与验收

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| 一 | P1、R1、R0 | Mac 包约 90 MB。3 个运行中事项的空闲写入低于 10 KB/s |
| 二 | P2、P3 | Mac 包约 60 MB。包内 Agent 冒烟、OAuth 模块加载、图片处理、代码执行、`quick --all` 全过 |
| 三 | R2、R3 | 空闲 1 分钟管道流量低于 100 KB。桌面空闲 CPU 低于 1% |
| 四 | P4、打包缓存 | Mac 包约 43 MB。只改界面时打包约 1 分钟 |
| 五（可选） | P5、P6 | Mac 包约 35 MB，更新包约 13 MB |

每个阶段单独提交，可以单独回退。Linux 交叉打的 Mac 包从未在真机上验证挂载和启动，换压缩格式和重签 Node 后，必须在一台 Apple Silicon Mac 上实测。

## 不建议做

- **去掉 Node，改跑桌面内的 QuickJS。** 体积最小，但 Agent 大量依赖 `node:sqlite`、子进程和 worker，等于重写后台。
- **换 Bun。** 自带运行时也有几十 MB，还要重新验证全部兼容性，收益不如精简 Node。
- **UPX 压缩可执行文件。** 会破坏 Mac 签名，也拖慢启动。
