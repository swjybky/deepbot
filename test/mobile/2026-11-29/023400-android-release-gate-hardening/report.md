# Android 发包检查与防回退门禁加固验证记录

- 时间与时区：2026-11-29 01:30–02:35 PST（`-08:00`）
- 验证人与实际执行模型：Agent（**Antigravity · Orchestrator (Neon) / Gemini 4 Neon**，`gemini-pro-orchestrator-neon`）
- 目标/触发条件：由 Bot「小器（DeepBot）」派发；对照 [Android 历史已交付功能迁移、入包与发包门禁全量只读审计报告](011600-android-migration-and-gate-audit/report.md)，修复审计确认的全部 6 类发包门禁缺口与 3 类历史补丁/契约遗漏联动风险，覆盖可信基线台账、版本号单调性与作废包阻断、Manifest `configChanges` 位掩码及安全属性、双编码（UTF-8 / UTF-16LE）禁用文案与资源图标哈希校验、共享组件契约与候选 APK-工作树四维同源性校验、历史补丁行为核销与发包入口全覆盖；保留主工作树 `versionCode=9` / `versionName="1.3.0"` 与 `dist/` 不变，留待用户后续发起正式发包。
- 代码：Git SHA `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`。本任务落地源码、规则、工作流与文档改动共 19 项：
  - 可信基线与发包门禁脚本：[apps/mobile/release-baseline.json](../../../../apps/mobile/release-baseline.json)、[scripts/check-android-release.mjs](../../../../scripts/check-android-release.mjs)、[scripts/check-source-copies.mjs](../../../../scripts/check-source-copies.mjs)、[test/patches-resolution.json](../../../patches-resolution.json)
  - 构建、控制面、规则与发布入口：[apps/mobile/android-host/build.sh](../../../../apps/mobile/android-host/build.sh)、[tools/control/isolation.mjs](../../../../tools/control/isolation.mjs)、[tools/control/checks.mjs](../../../../tools/control/checks.mjs)、[tools/control/cli.mjs](../../../../tools/control/cli.mjs)、[tools/control/cli.test.mjs](../../../../tools/control/cli.test.mjs)、[.lint/source.json](../../../../.lint/source.json)、[rules/README.md](../../../../rules/README.md)、[scripts/check-feature-map.mjs](../../../../scripts/check-feature-map.mjs)、[scripts/check-rules.test.mjs](../../../../scripts/check-rules.test.mjs)、[scripts/release/package.mjs](../../../../scripts/release/package.mjs)、[scripts/release/package-local-macos.py](../../../../scripts/release/package-local-macos.py)、[.github/workflows/release.yml](../../../../.github/workflows/release.yml)
  - 规范与功能文档：[PACKAGE playbook](../../../../.agents/skills/playbooks/package.md)、[android.md](../../../../references/features/android.md)、[apps/mobile/README.md](../../../../apps/mobile/README.md)
  - 注：并行保留并协同收敛了同期四项修复线程的最终源码与归档证据：语音输入（`002c89dc`）、`configChanges`（[020300-android-config-changes](020300-android-config-changes/report.md)）、`FileViewer`（[021557-android-fileviewer-markdown-images](021557-android-fileviewer-markdown-images/report.md)）与中继重连（[014400-relay-recovery](../../../multi-machine/2026-11-29/014400-relay-recovery/report.md)）。
- 环境：Linux x86_64、Node `v26.13.1`、pnpm、`nsh`、`javac`（JDK 17+ 自动探测，`build-tools/36.0.0`、`platforms/android-36/android.jar`、`~/.nsh/embed/android/nsh.aar`）、Bubblewrap（`pnpm --silent verify check`）。
- 数据：
  - Stage A 对抗样本：`/home/swj/.local/share/deepbot-deliveries` 历史归档与作废正式包 `DeepBot-1.3.0-android.apk`、`/var/tmp/deepbot-icon-left-tilt-verify/DeepBot-Android.apk`、`/var/tmp/deepbot-android-status-qa/DeepBot-Android-status-qa.apk`、`/var/tmp/deepbot-android-qa/DeepBot-Android-fixed.apk`、`mobile-style2/source` 冻结源码、外部 `.patch` 与 `pending-followup` 桌面补丁。
  - Stage B 正向及篡改样本：`/var/tmp/deepbot-gate-p1/DeepBot-QA-v9.apk`（`DEEPBOT_ANDROID_QA_BUILD=1 build.sh` 构建）与非仓库目录 `/var/tmp/deepbot-gate-v10` 隔离构建的 `versionCode=10` 样本 `/var/tmp/deepbot-gate-v10-out/DeepBot-ReleaseSample-v10.apk` 及图标篡改样本 `/var/tmp/deepbot-gate-v10-out/DeepBot-TamperedIcon-v10.apk`。
- 参照：[011600-android-migration-and-gate-audit/report.md](011600-android-migration-and-gate-audit/report.md) 中的 `G1a`–`G7` 对抗基线，以及 `1.2.1-style.3` 可信基线。
- 总结论：**全部门禁代码、规则单元测试、Stage A 历史回退对抗拦截（17/17 阻断）、Stage B 正向构建与篡改/错源拦截、以及四项修复收敛后全仓库 `pnpm --silent verify check`（`baae3f2745a8f5bb`，16/16 `passed`）均已通过。**

## 复现与预期

1. **前置问题（来自 `011600` 审计）**：
   - 未指定 `--baseline` 时检查可被跳过，且作废的 `RELEASE-1.3.0`（`v9`）曾作为高版本基线；
   - `AndroidManifest.xml` 缺失 6 项 `configChanges` 未阻断、`bundle.nshc` 的 UTF-16LE 禁用过程文案未检出、旧图标回退未比对资源哈希；
   - 仅检查源码存在性而未验证候选 APK 与当前工作树的 `bundle.nshc`/`app.json`/`capabilities.json`、二进制 `AndroidManifest.xml`、`res/**` 与 `classes*.dex` 同源一致性；
   - `<FileViewer>` 未传 `markdownImageSource` 与 `test/patches-resolution.json` 缺少行为断言、`pending-followup` 分级及外部补丁扫描；
   - `verify check` 与打包脚本/CI 尚未完整串联移动端与严格补丁门禁。
2. **修复后预期**：
   - 作废包/旧版本/低 `versionCode`/缺失 `configChanges`/UTF-16LE 禁用文案/旧图标哈希/组件契约缺失/非同源候选包/旧源码目录/未核销补丁均被明确报错拦截（退出码 `1`）；
   - `DEEPBOT_ANDROID_QA_BUILD=1 build.sh`（`dev` 模式）与 `versionCode` 严格递增且源码完全一致的候选包（`release` 模式）通过全部四维同源性校验（退出码 `0`）；
   - 主工作树保持 `versionCode="9"` / `versionName="1.3.0"` 与 `dist/` 无新增产物。

## 代码检查

最终收敛后的全量检查记录（全部退出码 `0`）：

| 命令 / 作用域 | 退出码 / 用例数 | 结果 | 证据 / 产物 |
| --- | --- | --- | --- |
| `pnpm --silent verify check`（`runId: baae3f2745a8f5bb`） | 退出码 `0`，`16/16 passed`（`failed=0`、`blocked=0`） | 通过 | [artifacts/verify-check.json](artifacts/verify-check.json) · [logs/verify-check.stderr.log](logs/verify-check.stderr.log) |
| └─ `feature-map` / `source-rules` / `source-copies` / `source-copies-host` / `source-patches` | `5/5 passed`（覆盖 14 个功能页全部 73 个入口与 `mobile-host:*`，24 条规则） | 通过 | [artifacts/patches-final.json](artifacts/patches-final.json) |
| └─ `rules-tests`（`scripts/check-rules.test.mjs`） | `9/9 passed` | 通过 | [artifacts/verify-check.json](artifacts/verify-check.json) |
| └─ `agent-types` / `agent-tests` | `passed`（`202/202`） | 通过 | [artifacts/verify-check.json](artifacts/verify-check.json) |
| └─ `desktop-clippy` / `desktop-types` / `desktop-tests` | `passed`（`ui/lint`、`typecheck`、`145/145`） | 通过 | [artifacts/verify-check.json](artifacts/verify-check.json) |
| └─ `mobile-types` / `mobile-tests` / `mobile-nsh-tests` / `android-release-precheck` | `passed`（`25/25`、`7/7`、precheck `0` 错误） | 通过 | [artifacts/android-precheck-dev.json](artifacts/android-precheck-dev.json) |
| └─ `control-tests`（`tools/control/cli.test.mjs`） | `22/22 passed`（含 `.lint`/`staged fingerprint`/`feature-map` 测试） | 通过 | [artifacts/verify-check.json](artifacts/verify-check.json) |
| `node --check scripts/release/package.mjs` & `py_compile package-local-macos.py` | 退出码 `0` | 通过 | — |

unknown class 检查：全量 `verify check` 内 `desktop-types`、`desktop-tests`、`mobile-types`、`mobile-nsh-tests` 全部 `passed`，无 `unknown class` 告警。

## 原生截图与实际对比

不适用。本任务范围为发包检查脚本、规则测试、`build.sh`、控制面 CLI 与发布工作流，不涉及 UI 界面样式或交互修改，亦不执行真机安装或正式发布；Android 模拟器及桌面原生视觉验收已分别由同期收敛的四项功能线程完成并归档。

## 真实业务与产物

### 1. Stage A：历史问题包、旧构建与补丁对抗拦截（[artifacts/stage-a-adversarial.json](artifacts/stage-a-adversarial.json)）

| 用例编号 | 检查目标 | 退出码 | 核心拦截依据 |
| --- | --- | --- | --- |
| `G1a` / `G1a_with_repo` | 自动识别 deliveries 目录下的作废 `DeepBot-1.3.0-android.apk` | `1`（`13` / `18` 错） | 命中 `revoked: RELEASE-1.3.0`、`versionCode` 未 > 9、缺 6 项 `configChanges`、丢 16 testIDs / 9 features、UTF-8/UTF-16LE `电脑正在回复` 与 `发送中`、缺自适应图标、全四维同源性失配 |
| `G1b` | `1.2.1-style.3` 基线 vs 作废 `1.3.0` | `1`（`13` 错） | 命中 `revoked: RELEASE-1.3.0` 及全部上述结构退化与禁用文案 |
| `G2` | `1.2.1-style.3`（v8）vs `1.2.0`（v3） | `1`（`19` 错） | `versionCode` 倒挂（8 -> 3）且低于已发布 v9、缺 `configChanges`/testID/特性/图标 |
| `G3a` / `G3b` | `deepbot-icon-left-tilt-verify/DeepBot-Android.apk`（含 `--allow-removed` 绕过尝试） | `1`（`3` 错） | 即使通过 `--allow-removed` 声明移除标记，仍拦截缺 6 项 `configChanges`、未递增 `versionCode` 与接入前主树 `<FileViewer>` 契约回归 |
| `G3c` | 以作废 `RELEASE-1.3.0` 作为 `--baseline` | `1`（`5` 错） | 直接拒绝作废包充当可信基线 |
| `G4a_no_prov` / `G4a_default` | `deepbot-android-status-qa.apk`（旧右斜眼图标 QA 包） | `1`（`7` / `12` 错） | 命中 3 项已作废旧图标 SHA-256（`10574b62fdf9`、`d81a42989342`、`49bf29cf81df`）、缺 6 项 `configChanges`；开启默认同源检查后再报 `mismatch` |
| `G5_preflight_live` | `FileViewer` 接入 `App.tsx` 前运行 `--repo .` | `1`（`2` 错） | 实测精准拦截 `apps/mobile 调用 <FileViewer> 未提供 markdownImageSource 且 FileViewer 未对缺省 source 安全降级`（接入后恢复通过） |
| `G6a_default_repo` / `G6b_explicit_repo` | `deepbot-android-qa/DeepBot-Android-fixed.apk`（未显式传 `--repo` vs 显式 `--repo .`） | `1`（均 `11` 错） | 验证 CLI 默认对当前仓做源码/同源校验；检出 UTF-16LE `发送中`、缺 6 项 `configChanges`、丢 `mobile-sending-dot` 及四维同源性失配 |
| `G7_dev` / `G7_release` | 历史冻结源码 `mobile-style2/source`（v8） | `1`（`16` / `17` 错） | 阻断低于已发布 v9、丢 23 项 testID / 5 项特性、`clipboard` 与 `preview.*` 等宿主能力 |
| `PATCHES_extra_copies` | `--extra-dir /home/swj/.local/share/deepbot-deliveries` | `1` | 检出外部目录残留冻结源码副本并阻断 |
| `PATCHES_extra_patches` | `--patches --extra-dir /home/swj/.local/share/deepbot-deliveries` | `1` | 检出外部目录未登记到 `externalPatches` 的历史 `.patch` 文件 |
| `PATCHES_strict_release` | 收敛后的 `--patches --strict-release` | `1` | 按预期阻断仅余的桌面端挂账项 `pending-followup (desktop-sidebar): sidebar-pin.patch`（而 `--patches --strict-scope mobile` 放行通过，见 [patches-final.json](artifacts/patches-final.json)） |

### 2. Stage B：正向构包放行、错源与篡改拦截（[artifacts/stage-b-positive.json](artifacts/stage-b-positive.json)）

| 场景 | 产物路径与 SHA-256 | 退出码 | 四维同源性 (`bundle/manifest/resources/dex`) | 实测结论 |
| --- | --- | --- | --- | --- |
| `P1_build_sh`（真实 `build.sh` dev QA） | `/var/tmp/deepbot-gate-p1/DeepBot-QA-v9.apk`（`fc3c5eaf6697b2a5cd52ab470328ac99be69880df532f5c41378c035d67b8559`） | `0` | pre/post 双门禁均通过（[logs/p1-build.log](logs/p1-build.log)） | 验证 JDK 17+ 自动选择、打包前/后门禁与 `--reference-build-dir` |
| `P1_dev`（对照 `1.2.1-style.3` 与主工作树 `--mode dev`） | 同上 | `0` | `verified / verified / verified / verified` | 零错误放行 |
| `P1_release_block`（同包执行严格 `release` 模式） | 同上 | `1` | `verified / verified / verified / verified` | 精确仅在 `versionCode` 未 > 9 处阻断 |
| `P2`（非仓库隔离 `v10/1.3.1` 正式样本） | `/var/tmp/deepbot-gate-v10-out/DeepBot-ReleaseSample-v10.apk`（`eb1a8fbc1a094a3b8b5430bfecc3b175ed63a5fc2ae6a1611ca9919dc4af3e2c`） | `0` | `verified / verified / verified / verified` | 在 `1.2.1-style.3` 基线与 `release` 模式下零错误放行 |
| `P2_wrong_repo`（`v10` APK 对照 `v9` 主工作树） | 同上 | `1` | `verified / mismatch / verified / verified` | 精确检出 `1.3.1/v10 != 1.3.0/v9` 及二进制 `AndroidManifest.xml` 哈希不匹配（`85af68f55257 != f3d495c37bab`） |
| `P2_tampered_icon`（替换 `res/drawable/deepbot.png` 为 `1.2.1-style.3` 旧图标） | `/var/tmp/deepbot-gate-v10-out/DeepBot-TamperedIcon-v10.apk`（`6bac8e1f113f38390bb66c03e8719820f09963e9411022ea222a5367704d270b`） | `1` | `verified / verified / mismatch / verified` | 同时检出作废旧图标哈希 `3bc4569d3081` 与编译资源同源不匹配（`3bc4569d3081 != 5ab812851e5b`） |

## 失败、未验证项与复验

- **按范围刻意保留项**：
  1. 主工作树 `apps/mobile/android-host/AndroidManifest.xml`（`versionCode="9"` / `versionName="1.3.0"`）与 `apps/mobile/nsh.json`（`build: 9` / `version: "1.3.0"`）未提前升级，待用户正式发包时统一升至 `10+`；届时 [apps/mobile/android-host/build.sh](../../../../apps/mobile/android-host/build.sh) 的默认 `release` 门禁将自动要求并放行新版本号。
  2. `dist/` 目录保持空置，未执行正式签发包产出、发布部署或物理手机安装。
  3. GitHub Actions `.github/workflows/release.yml` 与 macOS 打包脚本 `scripts/release/package-local-macos.py` 完成静态语法与门禁接入检查，未在远程 GitHub runner 或真机 macOS 上端到端运行；全端 `--strict-release` 发布当前会按设计阻断未合入主工作树的桌面端侧栏挂账补丁 `test/sidebar/2026-11-27/042000-pin-latency/artifacts/sidebar-pin.patch`（`pending-followup`）。

## 最终结论

- 代码检查：**通过**（`pnpm --silent verify check` `16/16 passed`，规则测试 `9/9`、控制测试 `22/22`、移动单测 `25/25`、语音 NSH 测试 `7/7`、功能地图 `73/73` 覆盖）。
- 原生显示 / 实机：不适用（仅门禁与验证构建加固；相关界面实测由同期四项并行修复完成）。
- 真实业务与对抗门禁：**通过**（Stage A 17/17 对抗样本全部阻断；Stage B `P1`/`P2` 正向构建全部通过全部四维同源性，错源与篡改包精确阻断）。
