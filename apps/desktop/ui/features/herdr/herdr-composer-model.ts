import type { HerdrModelOption, HerdrSlashCommand } from "../../state/herdr";

export type HerdrCommandSource = "builtin" | "command" | "skill" | "prompt" | "agent";

export interface HerdrSlashCommandItem {
  name: string;
  description: string;
  hint?: string;
  source: HerdrCommandSource;
}

export type HerdrComposerPopupKind = "slash" | "mention";

export interface HerdrComposerPopupState {
  kind: HerdrComposerPopupKind;
  sigil: "/" | "@" | "$";
  title: string;
  items: readonly HerdrSlashCommandItem[];
  replaceFrom: number;
}

export interface HerdrPermissionChipState {
  visible: boolean;
  mode: "ask" | "auto" | "bypass" | "plan" | "acceptEdits" | string;
  canSwitch: boolean;
}

export interface HerdrModelPickerRow {
  kind: "header" | "model" | "custom";
  key: string;
  label: string;
  id?: string;
  description?: string;
  checked?: boolean;
}

export interface HerdrModelPickerResult {
  rows: readonly HerdrModelPickerRow[];
  hiddenCount: number;
}

function builtin(name: string, description: string, hint?: string): HerdrSlashCommandItem {
  return {
    name,
    description,
    ...(hint ? { hint } : {}),
    source: "builtin",
  };
}

const CLAUDE_COMMANDS: readonly HerdrSlashCommandItem[] = [
  builtin("compact", "压缩对话并保留摘要以释放上下文", "<instructions>"),
  builtin("clear", "清空当前会话上下文"),
  builtin("context", "查看当前上下文占用情况"),
  builtin("cost", "查看当前会话耗时与费用"),
  builtin("model", "切换当前会话模型", "<model>"),
  builtin("effort", "调整思考强度", "<level>"),
  builtin("init", "生成项目 CLAUDE.md 说明"),
  builtin("review", "审查 Pull Request", "<pr>"),
  builtin("security-review", "审查当前分支的安全变更"),
  builtin("pr-comments", "获取 GitHub PR 评论", "<pr>"),
  builtin("add-dir", "添加工作区附加目录", "<path>"),
];

const CODEX_COMMANDS: readonly HerdrSlashCommandItem[] = [
  builtin("model", "选择模型与推理强度", "<slug>"),
  builtin("permissions", "设置 Codex 权限模式"),
  builtin("compact", "压缩对话以防超出上下文限制"),
  builtin("review", "审查代码变更并查找问题"),
  builtin("diff", "查看当前 git 改动（含未跟踪文件）"),
  builtin("status", "查看会话配置与 Token 用量"),
  builtin("new", "开启新会话"),
  builtin("resume", "恢复历史会话"),
  builtin("fork", "从当前位置分叉新会话"),
  builtin("init", "创建 AGENTS.md 指令文件"),
  builtin("mention", "提及文件"),
  builtin("mcp", "列出已配置的 MCP 工具"),
  builtin("quit", "退出 Codex"),
];

const PI_COMMANDS: readonly HerdrSlashCommandItem[] = [
  builtin("model", "切换当前模型", "<provider/model>"),
  builtin("thinking", "设置思考强度", "<level>"),
  builtin("compact", "手动压缩会话上下文"),
  builtin("new", "开始新会话"),
  builtin("resume", "恢复其他会话"),
  builtin("tree", "浏览会话树分支"),
  builtin("fork", "从历史消息分叉新会话"),
  builtin("clone", "复制当前会话"),
  builtin("session", "查看会话信息与统计"),
  builtin("name", "设置会话显示名称"),
  builtin("settings", "打开设置菜单"),
  builtin("scoped-models", "配置 Ctrl+P 快捷切换模型"),
  builtin("export", "导出当前会话"),
  builtin("copy", "复制上一条回复"),
  builtin("reload", "重载快捷键、扩展、技能与提示词"),
  builtin("hotkeys", "查看快捷键列表"),
  builtin("quit", "退出 pi"),
];

const OMP_COMMANDS: readonly HerdrSlashCommandItem[] = [
  builtin("switch", "切换当前会话模型", "[model]"),
  builtin("model", "打开模型切换列表"),
  builtin("effort", "设置当前会话思考强度", "[level]"),
  builtin("compact", "手动压缩会话上下文"),
  builtin("clear", "清空当前对话上下文（保留会话）"),
  builtin("new", "开始新会话"),
  builtin("resume", "恢复其他会话", "[session id]"),
  builtin("retry", "重试上一轮失败的回复"),
  builtin("plan", "切换规划模式", "[prompt]"),
  builtin("goal", "切换持久目标模式"),
  builtin("btw", "不打断当前任务提出旁路问题", "[question]"),
  builtin("context", "查看上下文占用详情"),
  builtin("usage", "查看额度与用量限制"),
  builtin("todo", "查看或修改待办列表"),
  builtin("handoff", "生成交接摘要并原地压缩", "[focus]"),
  builtin("rename", "重命名当前会话", "[title]"),
  builtin("restart", "保持参数重启并恢复会话"),
  builtin("commit", "仅提交当前会话产生的变更"),
  builtin("skills", "管理与检索技能"),
  builtin("mcp", "管理 MCP 服务"),
  builtin("quit", "退出 omp"),
];

const AGY_COMMANDS: readonly HerdrSlashCommandItem[] = [
  builtin("model", "切换模型或单次指定模型运行", "<model>"),
  builtin("effort", "设置推理思考强度", "<level>"),
  builtin("compact", "压缩当前会话上下文"),
  builtin("clear", "清空对话并重新开始"),
  builtin("context", "查看当前上下文用量"),
  builtin("diff", "查看未提交变更与每轮 diff"),
  builtin("plan", "先规划再执行复杂任务"),
  builtin("grill-me", "通过交互式问答对齐设计方案"),
  builtin("goal", "持续推进直到目标彻底完成"),
  builtin("boost", "调用多智能体编排处理复杂任务"),
  builtin("teamwork", "派发智能体团队协作"),
  builtin("browser", "调用浏览器代理处理网页任务"),
  builtin("schedule", "设置定时或循环指令"),
  builtin("learn", "总结经验沉淀为技能或规则"),
  builtin("btw", "不打断主任务提旁路问题"),
  builtin("codesearch", "检索工作区代码", "<query>"),
  builtin("skills", "查看可用技能"),
  builtin("agents", "查看可用自定义代理"),
  builtin("mcp", "管理 MCP 服务"),
  builtin("permissions", "管理权限设置"),
  builtin("tasks", "查看后台任务"),
  builtin("usage", "查看模型额度用量"),
  builtin("resume", "恢复历史对话"),
  builtin("rename", "重命名当前对话"),
  builtin("help", "查看命令与快捷键帮助"),
];

const GROK_COMMANDS: readonly HerdrSlashCommandItem[] = [
  builtin("model", "切换当前模型", "<model>"),
  builtin("effort", "设置思考强度", "<level>"),
  builtin("compact", "压缩当前会话上下文"),
  builtin("clear", "清空当前会话"),
  builtin("status", "查看当前会话状态"),
  builtin("help", "查看命令帮助"),
];

const GENERIC_COMMANDS: readonly HerdrSlashCommandItem[] = [
  builtin("compact", "压缩当前会话上下文"),
  builtin("clear", "清空当前会话"),
  builtin("model", "切换模型", "<model>"),
  builtin("status", "查看当前状态"),
  builtin("help", "查看帮助"),
];

const SLASH_QUERY_RE = /^\/([\w:.-]*)$/;
const MENTION_AT_RE = /(^|\s)@([\w:.-]*)$/;
const MENTION_DOLLAR_RE = /(^|\s)\$([\w:.-]*)$/;
const VALID_CUSTOM_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/;

const PERMISSION_SUPPORTED_AGENTS = new Set([
  "claude",
  "codex",
  "agy",
  "pi",
  "omp",
  "opencode",
  "gemini",
  "grok",
  "devin",
  "amp",
]);

const COMPACT_SUPPORTED_AGENTS = new Set(["claude", "codex", "pi", "omp", "agy", "grok"]);

export function normalizeComposerAgent(agent: string | null | undefined): string {
  const key = (agent ?? "").trim().toLowerCase();
  if (key === "antigravity" || key === "antigravity-cli") return "agy";
  return key;
}

export function builtinSlashCommands(agent: string | null | undefined): readonly HerdrSlashCommandItem[] {
  switch (normalizeComposerAgent(agent)) {
    case "claude":
      return CLAUDE_COMMANDS;
    case "codex":
      return CODEX_COMMANDS;
    case "pi":
      return PI_COMMANDS;
    case "omp":
      return OMP_COMMANDS;
    case "agy":
      return AGY_COMMANDS;
    case "grok":
      return GROK_COMMANDS;
    default:
      return GENERIC_COMMANDS;
  }
}

export function mergeSlashCommands(
  builtins: readonly HerdrSlashCommandItem[],
  own: readonly HerdrSlashCommand[]
): HerdrSlashCommandItem[] {
  const normalizedOwn: HerdrSlashCommandItem[] = [];
  const ownNames = new Set<string>();
  for (const item of own) {
    const name = item.name.trim();
    if (!name || ownNames.has(name)) continue;
    ownNames.add(name);
    normalizedOwn.push({
      name,
      description: (item.description ?? "").trim(),
      ...(item.hint?.trim() ? { hint: item.hint.trim() } : {}),
      source: item.source ?? "command",
    });
  }
  const out: HerdrSlashCommandItem[] = [];
  for (const cmd of builtins) {
    if (!ownNames.has(cmd.name)) out.push(cmd);
  }
  return [...out, ...normalizedOwn];
}

export function parseSlashQuery(text: string): { query: string } | null {
  const match = SLASH_QUERY_RE.exec(text);
  return match ? { query: match[1] ?? "" } : null;
}

export function mentionSigilForAgent(agent: string | null | undefined): "@" | "$" | "" {
  switch (normalizeComposerAgent(agent)) {
    case "claude":
      return "@";
    case "codex":
      return "$";
    default:
      return "";
  }
}

export function parseMentionQuery(
  sigil: "@" | "$" | "",
  text: string
): { query: string; at: number } | null {
  if (!sigil) return null;
  const re = sigil === "@" ? MENTION_AT_RE : MENTION_DOLLAR_RE;
  const match = re.exec(text);
  if (!match) return null;
  const leading = match[1] ?? "";
  return {
    query: match[2] ?? "",
    at: match.index + leading.length,
  };
}

export function matchSlashCommands(
  commands: readonly HerdrSlashCommandItem[],
  query: string
): HerdrSlashCommandItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...commands];
  const ranked: { item: HerdrSlashCommandItem; rank: number }[] = [];
  for (const item of commands) {
    const lowerName = item.name.toLowerCase();
    let rank = 3;
    if (lowerName.startsWith(q) || lowerName.split(":").some((part) => part.startsWith(q))) {
      rank = 0;
    } else if (lowerName.includes(q)) {
      rank = 1;
    } else if (item.description.toLowerCase().includes(q)) {
      rank = 2;
    }
    if (rank < 3) ranked.push({ item, rank });
  }
  ranked.sort((a, b) => a.rank - b.rank);
  return ranked.map((entry) => entry.item);
}

export function matchMentionCommands(
  sigil: "@" | "$",
  mentions: readonly HerdrSlashCommand[],
  query: string
): HerdrSlashCommandItem[] {
  const items: HerdrSlashCommandItem[] = mentions.map((m) => ({
    name: m.name.trim(),
    description: (m.description ?? "").trim(),
    ...(m.hint?.trim() ? { hint: m.hint.trim() } : {}),
    source: m.source ?? (sigil === "@" ? "agent" : "skill"),
  }));
  if (sigil !== "@") return matchSlashCommands(items, query);
  let q = query.trim().toLowerCase();
  if (q.startsWith("agent-")) q = q.slice("agent-".length);
  return matchSlashCommands(items, q).filter((item) => item.name.toLowerCase().includes(q));
}

export function formatMentionInsertion(sigil: "@" | "$", name: string): string {
  return sigil === "@" ? `@agent-${name}` : `${sigil}${name}`;
}

export function resolveComposerPopup(input: {
  agent: string;
  draft: string;
  hasAttachments: boolean;
  ownCommands: readonly HerdrSlashCommand[];
  mentions: readonly HerdrSlashCommand[];
  dismissedAt: string | null;
  manualSlashOpen: boolean;
}): HerdrComposerPopupState | null {
  const agent = normalizeComposerAgent(input.agent);
  const slashCommands = mergeSlashCommands(builtinSlashCommands(agent), input.ownCommands);

  if (input.manualSlashOpen) {
    const slash = parseSlashQuery(input.draft);
    const items = matchSlashCommands(slashCommands, slash ? slash.query : "");
    if (items.length === 0) return null;
    return {
      kind: "slash",
      sigil: "/",
      title: "斜杠命令",
      items,
      replaceFrom: 0,
    };
  }

  if (input.dismissedAt !== null && input.dismissedAt === input.draft) {
    return null;
  }

  const slash = parseSlashQuery(input.draft);
  if (slash) {
    const items = matchSlashCommands(slashCommands, slash.query);
    if (items.length > 0) {
      return {
        kind: "slash",
        sigil: "/",
        title: "斜杠命令",
        items,
        replaceFrom: 0,
      };
    }
  }

  const sigil = mentionSigilForAgent(agent);
  if (sigil && input.mentions.length > 0) {
    const mention = parseMentionQuery(sigil, input.draft);
    if (mention) {
      const items = matchMentionCommands(sigil, input.mentions, mention.query);
      if (items.length > 0) {
        return {
          kind: "mention",
          sigil,
          title: sigil === "@" ? "子代理" : "技能",
          items,
          replaceFrom: mention.at,
        };
      }
    }
  }

  return null;
}

export function applyComposerPopupPick(
  draft: string,
  popup: HerdrComposerPopupState,
  item: HerdrSlashCommandItem
): string {
  if (popup.kind === "mention" && (popup.sigil === "@" || popup.sigil === "$")) {
    return `${draft.slice(0, popup.replaceFrom)}${formatMentionInsertion(popup.sigil, item.name)} `;
  }
  return `/${item.name} `;
}

export function commandSourceLabel(source: HerdrCommandSource): string {
  switch (source) {
    case "skill":
      return "技能";
    case "prompt":
      return "提示词";
    case "agent":
      return "代理";
    case "command":
      return "自定义";
    default:
      return "";
  }
}

export function agentCanSetPermission(agent: string | null | undefined): boolean {
  return PERMISSION_SUPPORTED_AGENTS.has(normalizeComposerAgent(agent));
}

export function agentCanCompact(agent: string | null | undefined): boolean {
  return COMPACT_SUPPORTED_AGENTS.has(normalizeComposerAgent(agent));
}

export function resolvePermissionChipState(input: {
  agent: string;
  readOnly: boolean;
  settingsMode?: string;
  paneMode?: string;
  defaultMode?: string;
}): HerdrPermissionChipState {
  const agent = normalizeComposerAgent(input.agent);
  const canSwitch = !input.readOnly && agentCanSetPermission(agent);
  const observed = (input.settingsMode || input.paneMode || "").trim();
  const fallback =
    (input.defaultMode || "").trim() || (agent === "pi" || agent === "omp" ? "bypass" : "ask");
  const mode = observed || (canSwitch ? fallback : "");
  return {
    visible: Boolean(mode) || canSwitch,
    mode: mode || "ask",
    canSwitch,
  };
}

export function effortBarCount(levels: readonly string[], level: string): number {
  const clean = level.trim().toLowerCase();
  if (clean === "off" || clean === "none") return 0;
  if (!clean) return 2;
  const idx = levels.findIndex((lv) => lv.toLowerCase() === clean);
  if (idx < 0) {
    if (clean === "minimal" || clean === "low") return 1;
    if (clean === "medium" || clean === "auto") return 2;
    if (clean === "high") return 3;
    return 4;
  }
  let pos = idx;
  let total = levels.length;
  if (levels[0] && (levels[0] === "off" || levels[0] === "none")) {
    pos -= 1;
    total -= 1;
  }
  if (total <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil(((pos + 1) * 4) / total)));
}

export function codexModelCommand(modelId: string, effort?: string): string {
  const cleanModel = modelId.trim();
  const cleanEffort = (effort ?? "").trim().toLowerCase();
  if (cleanModel && cleanEffort) return `/model ${cleanModel} --reasoning=${cleanEffort}`;
  if (cleanModel) return `/model ${cleanModel}`;
  if (cleanEffort) return `/model --reasoning=${cleanEffort}`;
  return "/model";
}

const AGY_ALL_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const AGY_EFFORTS_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
const AGY_LABEL_LEVEL_RE = /^(.*\S)\s*\(([A-Za-z]+)\)$/;
const AGY_ID_LEVEL_RE = /^(.+)-([a-z]+)$/;

export function splitAgyModelName(raw: string): { base: string; level: string } {
  const trimmed = raw.trim();
  const paren = AGY_LABEL_LEVEL_RE.exec(trimmed);
  if (paren && AGY_ALL_EFFORTS.has(paren[2]!.toLowerCase())) {
    return { base: paren[1]!.trim(), level: paren[2]!.toLowerCase() };
  }
  if (!/\s/.test(trimmed)) {
    const dash = AGY_ID_LEVEL_RE.exec(trimmed);
    if (dash && AGY_ALL_EFFORTS.has(dash[2]!.toLowerCase())) {
      return { base: dash[1]!, level: dash[2]!.toLowerCase() };
    }
  }
  return { base: trimmed, level: "" };
}

/**
 * Port of Alma's AgyRunningModels: collapses per-level `agy models` entries
 * ("gemini-4-neon-high", "Gemini Neon (High)") into one picker row per model family
 * while keeping the active effort level when switching models.
 */
export function normalizeAgyRunningModels(
  models: readonly HerdrModelOption[],
  currentModel: string,
  currentEffort: string
): {
  models: HerdrModelOption[];
  checkedId: string;
  checkedLabel: string;
  levels: string[];
} {
  interface Family {
    name: string;
    base: string;
    ids: Map<string, string>;
    first: string;
    group?: string;
    description?: string;
  }
  const families: Family[] = [];
  const byKey = new Map<string, Family>();

  for (const m of models) {
    const fromLabel = m.label ? splitAgyModelName(m.label) : { base: "", level: "" };
    const fromId = splitAgyModelName(m.id);
    const name = fromLabel.base || fromId.base || m.id;
    const level = fromLabel.level || fromId.level;
    const key = name.toLowerCase();
    let fam = byKey.get(key);
    if (!fam) {
      fam = {
        name,
        base: fromId.base || m.id,
        ids: new Map(),
        first: m.id,
        ...(m.group ? { group: m.group } : {}),
        ...(m.description ? { description: m.description } : {}),
      };
      byKey.set(key, fam);
      families.push(fam);
    }
    if (level && !fam.ids.has(level)) {
      fam.ids.set(level, m.id);
    }
  }

  const curClean = currentModel.trim();
  const curBase = splitAgyModelName(curClean).base.toLowerCase();
  const effClean = currentEffort.trim().toLowerCase();

  let checkedId = "";
  let checkedLabel = "";
  let levels: string[] = [];

  const out: HerdrModelOption[] = families.map((fam) => {
    const chosenId =
      (effClean && fam.ids.get(effClean)) ||
      (fam.ids.size > 0 ? fam.ids.get("high") : undefined) ||
      fam.first;
    const supported = AGY_EFFORTS_ORDER.filter((lv) => fam.ids.has(lv));
    const opt: HerdrModelOption = {
      id: chosenId,
      label: fam.name,
      efforts: supported,
      ...(fam.group ? { group: fam.group } : {}),
      ...(fam.description ? { description: fam.description } : {}),
    };
    if (
      curClean &&
      !checkedId &&
      (curClean.toLowerCase() === fam.name.toLowerCase() ||
        curClean.toLowerCase() === fam.base.toLowerCase() ||
        curClean.toLowerCase() === fam.first.toLowerCase() ||
        (curBase && curBase === fam.base.toLowerCase()))
    ) {
      checkedId = opt.id;
      checkedLabel = opt.label;
      levels = supported;
    }
    return opt;
  });

  return { models: out, checkedId, checkedLabel, levels };
}

const MAX_VISIBLE_MODELS = 120;

export function groupAndFilterModelOptions(
  options: readonly HerdrModelOption[],
  query: string,
  checkedModelId: string,
  formatFallbackName: (id: string) => string
): HerdrModelPickerResult {
  const rawQuery = query.trim();
  const q = rawQuery.toLowerCase();
  const checkedLower = checkedModelId.trim().toLowerCase();

  const distinctGroups = new Set(options.map((m) => (m.group ?? "").trim()).filter(Boolean));
  const useGroups = distinctGroups.size > 1;

  const rows: HerdrModelPickerRow[] = [];
  let lastGroup = "\u0000";
  let shown = 0;
  let hiddenCount = 0;
  let exactMatch = false;
  let checkedFound = false;

  for (const opt of options) {
    const display = opt.label && opt.label !== opt.id ? opt.label : formatFallbackName(opt.id);
    const group = (opt.group ?? "").trim();
    const desc = (opt.description ?? "").trim();
    const isChecked = Boolean(checkedLower && opt.id.toLowerCase() === checkedLower);
    if (isChecked) checkedFound = true;
    if (q && opt.id.toLowerCase() === q) exactMatch = true;

    const matches =
      !q ||
      display.toLowerCase().includes(q) ||
      opt.id.toLowerCase().includes(q) ||
      group.toLowerCase().includes(q) ||
      desc.toLowerCase().includes(q);
    if (!matches) continue;

    if (shown >= MAX_VISIBLE_MODELS && !isChecked) {
      hiddenCount += 1;
      continue;
    }
    shown += 1;

    if (useGroups && group !== lastGroup) {
      lastGroup = group;
      rows.push({
        kind: "header",
        key: `group:${group || "other"}`,
        label: group || "其他",
      });
    }

    rows.push({
      kind: "model",
      key: `model:${opt.id}`,
      id: opt.id,
      label: display,
      ...(desc ? { description: desc } : {}),
      checked: isChecked,
    });
  }

  if (checkedModelId.trim() && !checkedFound) {
    const currentDisplay = formatFallbackName(checkedModelId.trim());
    if (!q || currentDisplay.toLowerCase().includes(q) || checkedLower.includes(q)) {
      rows.push(
        { kind: "header", key: "group:current-custom", label: "当前模型" },
        {
          kind: "model",
          key: `model:${checkedModelId.trim()}`,
          id: checkedModelId.trim(),
          label: currentDisplay,
          checked: true,
        }
      );
    }
  }

  if (rawQuery && !exactMatch && VALID_CUSTOM_MODEL_RE.test(rawQuery) && rawQuery.toLowerCase() !== checkedLower) {
    rows.push(
      { kind: "header", key: "group:custom-input", label: "自定义模型" },
      {
        kind: "custom",
        key: `custom:${rawQuery}`,
        id: rawQuery,
        label: `使用 “${rawQuery}”`,
      }
    );
  }

  return { rows, hiddenCount };
}
