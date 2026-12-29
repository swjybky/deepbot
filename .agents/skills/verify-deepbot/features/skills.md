# 技能管理与加载

「我的设置 → 技能」维护所有 Bot 共享的技能目录（`<dataDir>/skills/`），支持查看已导入技能与健康状态、导入本地技能文件夹（含无效目录与重名冲突提示）、管理各 Bot 授权与默认启用策略，以及删除技能。每个 Bot 可在右侧信息面板「配置 → 技能」独立开关已导入的技能，对话层仅按该 Bot 已启用且健康的技能注入摘要并通过 `skill_read` 读取正文与附属资源。

## Sub-features

- `skills-list` 打开「我的设置 → 技能」，查看共享目录路径、技能列表、健康状态与已启用 Bot 数。
- `skills-import-invalid` 导入缺少 `SKILL.md` 的目录，显示清晰错误提示。
- `skills-import-valid` 导入包含 `SKILL.md` 与附属资源的本地技能目录，复制到共享目录并出现在列表。
- `skills-import-conflict` 重名导入触发「技能已存在」确认弹窗，可选覆盖、重命名保留或取消。
- `skills-bot-toggle` 在 Bot 信息面板「配置 → 技能」开启/关闭单个技能，独立持久化不影响其他 Bot。
- `skills-chat-load` 仅在 Bot 启用该技能时，对话层系统动态状态才注入技能摘要，且 `skill_read` 可读取 `SKILL.md` 及附属文件；未启用或已删除时拒绝读取。
- `skills-composer-slash` 在聊天输入框开头或空白字符后输入 `/` 弹出当前 Bot 已启用且可用的技能列表，支持名称/说明实时筛选、键盘 `↑`/`↓`/`Enter`/`Esc` 与鼠标点击选中填入 `/技能名 `，无启用技能时不弹出空白列表，网址与文件路径不误触发。
- `skills-delete` 在设置页删除技能，从共享目录移除并清理所有 Bot 引用。

## How to get to it (user POV)

- 侧栏左下角账号行（`id:sidebar-account`）→「技能」（`id:settings-skills`）。
- 技能页操作：刷新（`id:skills-refresh`）、导入技能卡片（`id:skill-add`）、路径输入框（`id:skill-import-path`）、原生选择文件夹按钮（`id:skill-import-browse`）、提交导入（`id:skill-import-submit`）、技能卡片（`id:skill-<id>`）、管理（`id:skill-manage-<id>`）、删除（`id:skill-delete-<id>`）。
- 单 Bot 开关：聊天顶部名片（`id:bot-pill`）→「配置」（`id:bot-info-tab-configuration`）→「共享技能」摘要卡（`id:bot-config-skills`，展示计数、最多 3 颗已启用芯片与异常徽标）→ 点击打开「技能配置」弹层（`id:bot-skills-modal`，支持 `id:bot-skills-search` 搜索与异常/已启用/未启用分类排序）→ 开关（`id:bot-skill-switch-<id>`）或失效引用移除（`id:bot-skill-remove-stale-<id>`），底栏快捷入口「管理技能库」（`id:bot-config-skills-manage`）直达设置页技能板块，点「完成」（`id:bot-skills-done`）关闭。
- 聊天快捷选用：在聊天输入框（`id:composer-input`）开头或空白后输入 `/` 弹出技能选择面板（`id:composer-slash-popover`），逐项 `id:composer-slash-skill-<id>`。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。

- **全局管理与单 Bot 启停。** 运行 `pnpm --silent verify ui run skills-manage --run <run>`。依次验证：
  - 空列表截图（`skills-empty.png`）；
  - 导入 `invalid-no-md` 弹出「缺少 SKILL.md」提示（`skills-invalid-error.png`）；
  - 导入 `verify-demo` 成功并出现 `id:skill-verify-demo`（`skills-imported.png`）；
  - 重名导入触发「技能已存在」弹窗并取消；
  - 在「小菜 → 配置」点击 `id:bot-config-skills` 打开技能配置弹层并开启 `id:bot-skill-switch-verify-demo`（`bot-config-skills-off.png` / `bot-config-skills-on.png`），点击 `id:bot-skills-done` 关闭后回到设置页看到「已启用 Bot：1 个」（`skills-bot-enabled.png`）；
  - 在设置页删除 `verify-demo`（确认框标题「删除技能」、按钮「删除」），卡片消失（`skills-deleted.png`）。
- **对话层加载与隔离。** 运行 `pnpm --silent verify ui run skills-chat --run <run>`。依次验证：
  - 导入但未启用时调用 `skill_read` 返回「未对当前 Bot 启用」（`skill-denied-chat.png`）；
  - 在「小菜 → 配置」开启后发 `VERIFY_PROMPT_HAS verify-demo` 返回 `VERIFY_PROMPT_OK`，调用 `skill_read` 分别读出 `SKILL.md`（`VERIFY_SKILL_BODY_TOKEN`）和 `references/guide.txt`（`VERIFY_SKILL_REF_TOKEN`）（`skill-loaded-chat.png`）；
  - 在设置页删除 `verify-demo` 后，再测 `VERIFY_PROMPT_HAS` 恢复 `VERIFY_PROMPT_MISSING`。
- **聊天输入框 `/` 快捷选技能。** 运行 `pnpm --silent verify ui run chat-slash-skills --run <run>`。依次验证：
  - 未启用技能时输入 `/` 不弹出 `id:composer-slash-popover`；
  - 导入并在「小菜 → 配置」启用 `verify-demo` 后，在输入框输入 `/` 弹出技能选择面板（`slash-skill-popup.png`）；
  - 继续输入 `demo` 实时筛选（`slash-skill-filtered.png`），点击选中填入 `/verify-demo ` 并关闭面板；
  - 继续输入指令发送后，对话层通过 `skill_read` 正常读取技能内容（`slash-skill-sent.png`），最后删除清理。
- **持久化旁证。** 运行 `pnpm --silent verify api snapshot --run <run> --pick skills` 与 `--pick bots`，确认删除后技能目录与 `bots[0].skillIds` 同步清空。
- **原生系统文件夹选择框（`id:skill-import-browse`）。** 无法在隔离的无头 GTK 测试里由 `nsh/test` 驱动系统级 `gtk4::FileDialog`，该入口通过离线桌面单元测试（`apps/desktop/tests/skills.test.tsx`）和 Rust 编译检查覆盖，完整复制导入链路通过真实路径输入框（`id:skill-import-path`）端到端验证。

## Gotchas

- 系统级「选择文件夹」弹窗由原生 `gtk4::FileDialog` / `rfd` 提供，无法被 `nsh/test` 自动点击，场景必须走 `id:skill-import-path` 输入夹具路径。
- 重名冲突确认弹窗标题是「技能已存在」，按钮为「取消」「重命名保留」「覆盖已有」；删除确认弹窗标题是「删除技能」，按钮为「取消」「删除」。
- 聊天里发给假模型的 `VERIFY_PROMPT_HAS` 只检查 `system` 消息（不匹配用户消息本身），每次断言需附带 `{{token}}` 防止命中旧消息。
