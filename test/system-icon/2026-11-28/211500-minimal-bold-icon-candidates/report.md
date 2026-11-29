# 系统图标两版候选设计对照（Android 启动器 / macOS Dock）

- 时间与时区：2026-11-28 21:14–21:26，本机时区（America/Los_Angeles）
- 验证人：Antigravity（设计出稿预览）
- 目标/触发条件：用户针对上一轮图标反馈「还是不好看啊，我给你2个，你参考下」，确认先出两版 Android 启动器与 macOS Dock 同尺寸预览供选择，选定后再替换正式资源；并明确纠正「我就是参考设计风格，配色还是我自己的」。
- 代码：Git HEAD `4a5ac0b`（主工作树有其它并行任务未提交改动；本轮仅新增本验证目录及 `test/README.md` 一行索引，**未改动任何正式图标或源码**）
- 环境：Linux；Python 3（Pillow 11.0.0、`cairosvg`）、`google-chrome --headless=new`、`Noto Sans CJK SC`
- 数据与参照：
  - 现版基准：`apps/desktop/assets/deepbot.png`（1254² 3D 果冻紫 Bot）、`apps/desktop/assets/deepbot-macos.svg` / `deepbot-macos.png`、`apps/mobile/android-host/res/drawable/deepbot_{background,foreground,monochrome}.xml`
  - 参考方向：仅借鉴参考图一（大色块不对称贴边构图）与参考图二（极简满底高对比大眼），保留 DeepBot 品牌紫、右倾鲨鱼背鳍与纯白竖胶囊双眼。
- 总结论：
  - 两版候选素材（SVG、1024² 透明边距 PNG、Android 108dp VectorDrawable XML、192² 回退 PNG）与三张同尺寸实景对照图、交互预览页均已生成并逐张开图核对。
  - **本轮未替换正式图标、未打 APK/DMG 包、未装入模拟器或真机 Mac**（均按范围要求留待选定后执行）。

## 沿用 DeepBot 品牌色值与素材来源

两版候选严格沿用仓库现有品牌资产中的颜色与识别特征，不引入外部参考图配色：

| 色值 | 用途 | 对比度说明 | 仓库来源 |
| --- | --- | --- | --- |
| `#EEE8FF` | 方案 A 浅紫背景 | 与 `#6A2CF0` 对比度 `5.45:1` | `apps/desktop/assets/deepbot-macos.svg`、`apps/mobile/android-host/res/drawable/deepbot_background.xml` |
| `#6A2CF0` | 方案 A 品牌扁平紫主体 | 与 `#FFFFFF` 双眼对比度 `6.5:1` | `apps/desktop/assets/deepbot-macos.svg`、`apps/mobile/android-host/res/drawable/deepbot_foreground.xml` |
| `#5D14ED` | 方案 B 满底紫人脸主体 | 与 `#FFFFFF` 双眼对比度 `7.53:1` | `apps/desktop/assets/deepbot.png`（p50 中调主体紫，RGB `93, 20, 237`） |
| `#C193F9` | 方案 B 顶部背鳍衬底 | 与 `#5D14ED` 对比度 `3.16:1` | `apps/desktop/assets/deepbot.png`（p99 左上高光紫，RGB `193, 147, 249`） |
| `#FFFFFF` | 两版纯白竖胶囊双眼（无瞳孔/无嘴） | 方案 A `6.5:1` / 方案 B `7.53:1` | `apps/desktop/assets/deepbot.png`、`apps/desktop/assets/deepbot-macos.svg`、`apps/desktop/ui/components/BotAvatar.tsx` |

## 方案对照（现版 vs 方案 A vs 方案 B）

| 维度 | 现版图标 | 方案 A · 贴边探头大色块 | 方案 B · 满底紫脸极简版 |
| --- | --- | --- | --- |
| 构图风格 | 浅紫底居中完整轮廓 | 浅紫底（`#EEE8FF`）+ 左下贴边不对称大圆弧鲨鱼从底边探出 | 满底品牌中紫人脸（`#5D14ED`）铺满左右与底边，顶部高光紫（`#C193F9`）切出鲨鱼背鳍 |
| macOS 紫体占比（824² 网格内） | `45.1%` | `59.3%` | `68.7%` |
| Android 紫体占比（圆角方 / 圆形） | `45.7%` / `56.0%` | `58.7%` / `63.2%` | `68.2%` / `71.8%` |
| 双眼面积占比 / 相对现版倍数 | `3.4%`（`1.0×`） | `5.89%`（`1.73×`） | `7.15%`（`2.1×`） |
| Android 66dp 安全圆余量 | 安全圆内（基准） | 鳍尖 `+2.15dp` · 双眼 `+9.23dp` | 鳍尖 `+2.48dp` · 双眼 `+8.55dp` |
| 主题单色（Android 13+） | 完整轮廓 + 镂空双眼 | 贴边大圆弧剪影 + 放大镂空双眼 | 满底背鳍天际剪影 + 超大镂空双眼 |

## 预览与对照图

### 预览方式

1. **直接看图对照**（推荐，按 1:1 像素渲染）：
   - 总览并排对照：[overview-comparison.png](screenshots/overview-comparison.png)（1360×1472）
   - Android 启动器（126px @420dpi、144px @xxhdpi、48px 1×dp、4 大系统蒙版、66dp 安全圆、主题单色）：[android-launcher-comparison.png](screenshots/android-launcher-comparison.png)（1360×1142）
   - macOS Dock 与 Finder 尺寸梯队（浅/深 Dock + 128 / 96 / 64 / 32px）：[macos-dock-comparison.png](screenshots/macos-dock-comparison.png)（1360×1278）
2. **浏览器交互预览**（浏览器 100% 缩放查看真实 CSS 像素，支持切换浅/深背景与 Android 蒙版）：
   - 打开 [artifacts/preview.html](artifacts/preview.html)

### 对照截图

![总览对照：现版 vs 方案 A vs 方案 B](screenshots/overview-comparison.png)

![Android 启动器实寸与 Adaptive 蒙版对照](screenshots/android-launcher-comparison.png)

![macOS Dock 与多尺寸梯队对照](screenshots/macos-dock-comparison.png)

## 候选集成素材清单（选定后直接替换用）

所有候选素材均经 `xml.etree.ElementTree` 校验及 Chrome / `cairosvg` 实际渲染验证，输出在 `artifacts/candidate-a/` 与 `artifacts/candidate-b/`：

| 候选文件 | 对应正式路径（待用户选定后再替换） | 校验摘要 |
| --- | --- | --- |
| `candidate-{a,b}/deepbot-macos.svg` | `apps/desktop/assets/deepbot-macos.svg` | 复用现版 824px `n=5` 超椭圆网格与阴影滤镜 |
| `candidate-{a,b}/deepbot-macos.png` | `apps/desktop/assets/deepbot-macos.png` | Chrome headless 渲染，`1024×1024` RGBA，四角透明（alpha=0） |
| `candidate-{a,b}/deepbot_background.xml` | `apps/mobile/android-host/res/drawable/deepbot_background.xml` | Android `<color>` 资源 |
| `candidate-{a,b}/deepbot_foreground.xml` | `apps/mobile/android-host/res/drawable/deepbot_foreground.xml` | 108dp `<vector>`，`[0..100]` 映射到 `[18..90]`，底部/侧边出血防视差露缝 |
| `candidate-{a,b}/deepbot_monochrome.xml` | `apps/mobile/android-host/res/drawable/deepbot_monochrome.xml` | 108dp `<vector>`，双眼用反向缠绕路径镂空，已实测渲染验证 |
| `candidate-{a,b}/deepbot.png` | `apps/mobile/android-host/res/drawable/deepbot.png` | `192×192` RGBA（API<26 回退图标） |

各文件 SHA-256 见 [artifacts/metrics.json](artifacts/metrics.json)，生成脚本见 [artifacts/generate_candidates.py](artifacts/generate_candidates.py)。

## 代码与边界检查

| 命令 | 退出码 | 结果 | 说明 |
| --- | --- | --- | --- |
| `python3 test/system-icon/2026-11-28/211500-minimal-bold-icon-candidates/artifacts/generate_candidates.py` | 0 | 生成全部候选素材、3 张对照图、`preview.html` 与 `metrics.json` | 已执行 |
| `node scripts/check-rules.mjs` | 0 | 规则与测试登记检查通过 | 见最终边界核对 |
| `git diff -- apps/desktop/assets apps/mobile/android-host/res` 与 SHA-256 复核 | 0 | 现版图标与源码文件零改动 | 保留现有工作树 |

## 未验证项与范围声明

- **未替换正式资源**：`apps/desktop/assets/*` 与 `apps/mobile/android-host/res/*` 均保持原状（与基线 SHA-256 一致）。
- **未构建 APK / macOS 包、未实装模拟器与真机 Mac**：本轮仅为选型预览；Android 抽屉与 macOS Dock 对照图为高保真规则合成。
- **未运行 `pnpm --silent verify check`**：本轮未修改任何应用/后端源码与接口；选定方案并替换正式图标后，将按 `verify` 技能与上轮图标验收步骤补跑 APK 构建、模拟器实拍、macOS 资源提取校验与 `verify check`。
