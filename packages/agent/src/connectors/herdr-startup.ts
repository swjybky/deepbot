import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type HerdrStartupObservation = {
  status?: string;
  agent?: string;
  kind?: string;
  message?: string;
  turn: number;
  cwd?: string;
};

export type HerdrStartupClassifyOptions = {
  allowFolderTrust: boolean;
  homeDir?: string;
  resolveRealPath?: (path: string) => string | undefined;
};

export type HerdrStartupScreenClassification =
  | { kind: "ready_banner"; reason: string }
  | { kind: "dismissible_banner"; keys: string[]; reason: string }
  | { kind: "folder_trust"; keys: string[]; matchedPath: string; reason: string }
  | {
      kind: "manual_blocked";
      category: "auth" | "terms" | "permission" | "question" | "untrusted_path" | "unknown";
      reason: string;
    };

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[/\\]/;
const CURSOR_PREFIX_RE = /^([>❯›▶●*])\s+(.*)$/;
const NUMBERED_OPTION_RE = /^(\d+)\.\s+(.+)$/;

const SENSITIVE_SYSTEM_ROOTS = [
  "/etc",
  "/proc",
  "/sys",
  "/root",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/boot",
  "/dev",
  "/var/root",
] as const;

const SENSITIVE_HOME_SUBDIRS = [
  ".deepbot",
  ".codex",
  ".ssh",
  ".aws",
  ".gnupg",
  ".config/herdr-core",
  ".gemini",
  ".claude",
] as const;

const AUTH_MESSAGE_RE = /\b(?:sign\s*in|log\s*in|authenticate|api\s*key|oauth|device\s*code|login\s*required)\b|登录|认证/i;
const AUTH_SCREEN_RE =
  /choose\s+a\s+sign-?in\s+method|press\s+any\s+key\s+to\s+log\s*in|sign\s*in\s+(?:with|to|required)|log\s*in\s+to\s+continue|please\s+(?:log\s*in|sign\s*in)|enter\s+(?:your\s+)?api\s*key|paste\s+(?:your\s+)?api\s*key|authenticate\s+with|open\s+browser\s+to\s+sign\s*in|\bdevice\s+code\b|\bverification\s+code\b/i;

const TERMS_SCREEN_RE =
  /terms\s+of\s+(?:service|use)|privacy\s+policy|terms\s*&\s*data\s+use|\bi\s+agree\s+to\b|accept\s+(?:the\s+)?terms|license\s+agreement|collect\s+and\s+use\s+my\b/i;

const FOLDER_TRUST_MESSAGE_RE =
  /trust\s+(?:this\s+)?(?:folder|directory|workspace|project)|信任此(?:文件夹|目录|工作区|项目)/i;
const FOLDER_TRUST_SCREEN_RE =
  /do\s+you\s+trust\s+(?:the\s+(?:contents|files)\s+of\s+)?this\s+(?:project|folder|directory|workspace)|is\s+this\s+a\s+project\s+you\s+created\s+or\s+one\s+you\s+trust|trust\s+this\s+(?:folder|directory|workspace|project)\s*\?|信任此(?:文件夹|目录|工作区|项目)/i;

const TOOL_PERMISSION_MESSAGE_RE =
  /^(?:approve|allow|confirm)\b|permission\s+needs\s+input|\b(?:bash|command|tool|edit|write|delete|exec|plan)\b/i;
const TOOL_PERMISSION_SCREEN_RE =
  /requesting\s+permission\s+for:|run\s+this\s+command\?|would\s+you\s+like\s+to\s+run|permission\s+required|\ballow\s+once\b|\balways\s+allow\b|\bapprove\s+(?:bash|command|tool|edit|write|plan)\b|\ballow\s+(?:edit|write|run|command|bash|delete|tool)\b|\bbash\s+command\b|\byes,\s*run\s+command\b|\byes,\s*and\s+(?:always\s+allow|don'?t\s+ask\s+again)\b|\bno,\s*cancel\b|\bsudo\b|\brm\s+-[a-z]*[rf]/i;

const TRUST_YES_OPTION_RE =
  /^(?:yes,?\s*(?:i\s+)?trust\s+this\s+(?:folder|directory|workspace|project)|trust\s+this\s+(?:folder|directory|workspace|project)|yes,?\s*proceed|信任此(?:文件夹|目录|工作区|项目)|是[，,]?\s*信任(?:此(?:文件夹|目录|工作区|项目))?)(?:\s*\([a-z0-9]\))?$/i;
const TRUST_NO_OPTION_RE =
  /^(?:no,?\s*(?:exit|cancel|quit|don'?t\s+trust|do\s+not\s+trust)|don'?t\s+trust|do\s+not\s+trust|exit|cancel|不信任|否|退出)(?:\s*\([a-z0-9]\))?$/i;

const WELCOME_GUIDE_SCREEN_RE =
  /welcome\s+to\b|what'?s\s+new\b|release\s+notes\b|\bchangelog\b|getting\s+started\b|tips?\s+for\s+getting\s+started|quick\s+start\b|choose\s+your\s+(?:color\s+scheme|theme)|select\s+(?:a\s+)?theme|update\s+available|new\s+version\s+available|欢迎使用|更新日志|新功能|新手引导/i;
const UPDATE_PROMPT_SCREEN_RE = /update\s+available|new\s+version\s+available|\bupdate\s+now\b/i;

const ESC_DISMISS_HINT_RE = /\b(?:press\s+)?esc(?:ape)?\s+to\s+(?:dismiss|close|skip|continue|exit\s+guide)\b/i;
const ENTER_CONTINUE_HINT_RE =
  /\b(?:press|hit)\s+(?:enter|return|any\s+key)\s+to\s+(?:continue|dismiss|start|begin|proceed)\b|\[(?:continue|got\s+it|dismiss|skip|next|done)\]/i;
const SAFE_SKIP_OPTION_RE = /^(?:skip(?:\s+for\s+now)?|dismiss|later|not\s+now|remind\s+me\s+later|ignore|no\s+thanks|跳过|稍后|忽略|关闭)$/i;
const SAFE_CONTINUE_OPTION_RE = /^(?:continue|got\s+it|next|done|start|ok|继续|下一步|知道了|开始)$/i;

const BLOCKING_MESSAGE_RE =
  /answer\s+question|finish\s+setup|\b(?:choose|select|approve|allow|confirm|permission|trust|sign\s*in|log\s*in)\b/i;
const MODAL_INTERACTION_RE =
  /↑\/↓\s*navigate|↑↓\s*navigate|enter\s+to\s+confirm|enter\s+confirm|enter\s+select|esc\s+to\s+cancel|\(y\/n\)|\[y\/n\]|do\s+you\s+want\s+to\b|would\s+you\s+like\s+to\b|select\s+a\s+command|select\s+an\s+option|choose\s+(?:your|a|an)\b|answer\s+question|approve\s+plan/i;

const READY_PROMPT_LINE_RE =
  /^(?:[>❯›»]\s*$|[>❯›»]\s*(?:ask|type|message|send|enter|try|\/help)\b.*$)/i;
const STARTUP_BANNER_CHROME_RE =
  /antigravity\s+cli|claude\s+code|openai\s+codex|\bcodex\b|opencode|kimi\s+code|\?\s*for\s+shortcuts|shift\+tab|ctrl\+|\/help\b|welcome\s+to\b|tips?\s+for\b|─{10,}|━{10,}/i;

function defaultResolveRealPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function stripBoxChrome(line: string): string {
  return line
    .replace(/^\s*[│┃║╭╰┌└]\s*/, "")
    .replace(/\s*[│┃║╮╯┐┘]\s*$/, "")
    .trim();
}

function normalizePathForCompare(raw: string, homeDir: string): string {
  let trimmed = raw.trim().replace(/^[`"'(\[]+|[`"')\].,;:]+$/g, "");
  if (!trimmed) return "";
  const isWindows = WINDOWS_DRIVE_RE.test(trimmed);
  let normalized = trimmed.replace(/\\/g, "/");
  if (homeDir) {
    const normHome = homeDir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalized === "~") {
      normalized = normHome;
    } else if (normalized.startsWith("~/")) {
      normalized = `${normHome}/${normalized.slice(2)}`;
    }
  }
  normalized = normalized.replace(/\/{2,}/g, "/");
  if (isWindows) {
    normalized = normalized.slice(0, 1).toLowerCase() + normalized.slice(1);
    return /^[a-z]:\/+$/.test(normalized) ? `${normalized.slice(0, 2)}/` : normalized.replace(/\/+$/, "");
  }
  return normalized === "/" ? "/" : normalized.replace(/\/+$/, "");
}

function isWithinNormalized(root: string, target: string): boolean {
  if (!root || !target) return false;
  if (root === target) return true;
  const prefix = root === "/" ? "/" : `${root}/`;
  return target.startsWith(prefix);
}

export function isSafeAutoTrustPath(targetCwd: string, homeDir = homedir()): boolean {
  const raw = targetCwd.trim();
  if (!raw) return false;
  const isPosix = raw.startsWith("/") || raw === "~" || raw.startsWith("~/");
  const isWindows = WINDOWS_DRIVE_RE.test(raw);
  if (!isPosix && !isWindows) return false;
  if (raw.split(/[/\\]/).some((seg) => seg === "..")) return false;

  const normHome = homeDir ? normalizePathForCompare(homeDir, homeDir) : "";
  const normTarget = normalizePathForCompare(raw, homeDir);
  if (!normTarget || normTarget === "/" || normTarget === "~" || /^[a-z]:\/?$/.test(normTarget)) {
    return false;
  }
  if (normHome && normTarget === normHome) return false;

  for (const sysRoot of SENSITIVE_SYSTEM_ROOTS) {
    if (isWithinNormalized(sysRoot, normTarget)) return false;
  }
  if (normHome) {
    for (const sub of SENSITIVE_HOME_SUBDIRS) {
      const sensitiveRoot = normalizePathForCompare(join(normHome, sub), normHome);
      if (isWithinNormalized(sensitiveRoot, normTarget)) return false;
    }
  }
  return true;
}

function canonicalAliases(normPath: string): string[] {
  const out = [normPath];
  if (normPath.startsWith("/private/tmp/") || normPath === "/private/tmp") {
    out.push(normPath.slice("/private".length));
  } else if (normPath.startsWith("/tmp/") || normPath === "/tmp") {
    out.push(`/private${normPath}`);
  }
  if (normPath.startsWith("/private/var/") || normPath === "/private/var") {
    out.push(normPath.slice("/private".length));
  } else if (normPath.startsWith("/var/") || normPath === "/var") {
    out.push(`/private${normPath}`);
  }
  return out;
}

function pathsMatch(
  candidate: string,
  target: string,
  homeDir: string,
  resolveRealPath: (path: string) => string | undefined,
): boolean {
  const normCandidate = normalizePathForCompare(candidate, homeDir);
  const normTarget = normalizePathForCompare(target, homeDir);
  if (!normCandidate || !normTarget) return false;

  const candidateAliases = canonicalAliases(normCandidate);
  const targetAliases = canonicalAliases(normTarget);
  for (const a of candidateAliases) {
    for (const b of targetAliases) {
      if (a === b) return true;
    }
  }

  const realCandidate = resolveRealPath(normCandidate);
  const realTarget = resolveRealPath(normTarget);
  if (realCandidate && realTarget) {
    return normalizePathForCompare(realCandidate, homeDir) === normalizePathForCompare(realTarget, homeDir);
  }
  return false;
}

function looksLikePathToken(text: string): boolean {
  return /^(?:\/[^\s]+|~\/[^\s]+|[A-Za-z]:[/\\][^\s]+)$/.test(text);
}

export function extractDialogPaths(screen: string): string[] {
  const lines = screen.split("\n").map(stripBoxChrome).filter(Boolean);
  const found: string[] = [];
  const pushUnique = (value: string) => {
    const cleaned = value.trim().replace(/^[`"'(\[]+|[`"')\].,;:]+$/g, "");
    if (cleaned && !found.includes(cleaned)) found.push(cleaned);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const inlineWorkspace = /^(?:accessing\s+workspace|workspace|folder|directory|project)\s*:\s*(\S.+)$/i.exec(line);
    if (inlineWorkspace?.[1] && looksLikePathToken(inlineWorkspace[1].trim())) {
      pushUnique(inlineWorkspace[1].trim());
      continue;
    }
    if (looksLikePathToken(line)) {
      pushUnique(line);
      // Long paths in narrow terminals can wrap onto the next line without whitespace.
      const next = lines[i + 1];
      if (next && !/\s/.test(next) && /^[A-Za-z0-9_./\\-]+$/.test(next) && !looksLikePathToken(next)) {
        pushUnique(`${line}${next}`);
      }
    }
  }
  return found;
}

type ParsedOption = {
  text: string;
  selected: boolean;
  number?: string;
};

function parseMenuOptions(
  screen: string,
  matchKnownOption: (text: string) => boolean,
): ParsedOption[] {
  const options: ParsedOption[] = [];
  for (const rawLine of screen.split("\n")) {
    const cleaned = stripBoxChrome(rawLine);
    if (!cleaned) continue;
    const cursorMatch = CURSOR_PREFIX_RE.exec(cleaned);
    const selected = Boolean(cursorMatch);
    const body = (cursorMatch ? cursorMatch[2]! : cleaned).trim();
    const numMatch = NUMBERED_OPTION_RE.exec(body);
    const number = numMatch?.[1];
    const text = (numMatch ? numMatch[2]! : body).trim();
    if (!text) continue;
    if (!selected && /[?？]$/.test(text)) continue;
    if (selected || number !== undefined || matchKnownOption(text)) {
      options.push({ text, selected, ...(number !== undefined ? { number } : {}) });
    }
  }
  return options;
}

function keysForOption(options: readonly ParsedOption[], targetIndex: number): string[] | undefined {
  const target = options[targetIndex];
  if (!target) return undefined;
  const selectedIndex = options.findIndex((item) => item.selected);
  if (selectedIndex >= 0) {
    const delta = targetIndex - selectedIndex;
    if (delta === 0) return ["enter"];
    if (delta > 0) return [...Array<string>(delta).fill("down"), "enter"];
    return [...Array<string>(-delta).fill("up"), "enter"];
  }
  if (target.number && /^[0-9]$/.test(target.number)) {
    return [target.number];
  }
  return undefined;
}

function resolveFolderTrustKeys(screen: string): string[] | undefined {
  const options = parseMenuOptions(
    screen,
    (text) => TRUST_YES_OPTION_RE.test(text) || TRUST_NO_OPTION_RE.test(text),
  );
  const trustMatches = options
    .map((option, index) => ({ option, index }))
    .filter(({ option }) => TRUST_YES_OPTION_RE.test(option.text));
  if (trustMatches.length === 1) {
    return keysForOption(options, trustMatches[0]!.index);
  }
  if (/\btrust\b[\s\S]{0,120}(?:\(y\/n\)|\[y\/n\])/i.test(screen)) {
    return ["y", "enter"];
  }
  return undefined;
}

function resolveDismissibleBannerKeys(screen: string): string[] | undefined {
  const isUpdatePrompt = UPDATE_PROMPT_SCREEN_RE.test(screen);

  if (ESC_DISMISS_HINT_RE.test(screen)) {
    return ["esc"];
  }

  const options = parseMenuOptions(
    screen,
    (text) => SAFE_SKIP_OPTION_RE.test(text) || (!isUpdatePrompt && SAFE_CONTINUE_OPTION_RE.test(text)),
  );
  const skipIdx = options.findIndex((item) => SAFE_SKIP_OPTION_RE.test(item.text));
  if (skipIdx >= 0) {
    const keys = keysForOption(options, skipIdx);
    if (keys) return keys;
  }

  if (isUpdatePrompt) {
    // Never press Enter blindly on an update prompt: Enter often triggers "Update now" and exits the CLI.
    return undefined;
  }

  const continueIdx = options.findIndex((item) => SAFE_CONTINUE_OPTION_RE.test(item.text));
  if (continueIdx >= 0) {
    const keys = keysForOption(options, continueIdx);
    if (keys) return keys;
  }

  if (ENTER_CONTINUE_HINT_RE.test(screen)) {
    return ["enter"];
  }

  return undefined;
}

function isReadyStartupBanner(observed: HerdrStartupObservation, screen: string): boolean {
  if (observed.turn !== 0) return false;
  const message = observed.message?.trim() ?? "";
  if (message && BLOCKING_MESSAGE_RE.test(message)) return false;
  if (!screen.trim()) return false;
  if (MODAL_INTERACTION_RE.test(screen)) return false;

  const lines = screen.split("\n").map(stripBoxChrome).filter(Boolean);
  const hasReadyPrompt = lines.some((line) => READY_PROMPT_LINE_RE.test(line));
  if (!hasReadyPrompt) return false;

  return STARTUP_BANNER_CHROME_RE.test(screen);
}

/**
 * Pure, fail-closed classifier for Herdr agent screens observed during initial startup (`turn === 0`).
 * Never approves auth, terms/privacy agreements, tool/command permissions, or mismatched/sensitive folder trust dialogs.
 */
export function classifyHerdrStartupScreen(
  observed: HerdrStartupObservation,
  screen: string,
  targetCwd: string,
  options: HerdrStartupClassifyOptions,
): HerdrStartupScreenClassification {
  const message = observed.message?.trim() ?? "";
  const homeDir = options.homeDir ?? homedir();
  const resolveRealPath = options.resolveRealPath ?? defaultResolveRealPath;

  // Layer 0: hard security boundaries always win before any startup recovery heuristic.
  if (observed.kind === "auth" || AUTH_MESSAGE_RE.test(message) || AUTH_SCREEN_RE.test(screen)) {
    return { kind: "manual_blocked", category: "auth", reason: "登录认证" };
  }
  if (TERMS_SCREEN_RE.test(screen)) {
    return { kind: "manual_blocked", category: "terms", reason: "服务条款或隐私协议确认" };
  }

  const isFolderTrust = FOLDER_TRUST_MESSAGE_RE.test(message) || FOLDER_TRUST_SCREEN_RE.test(screen);
  if (
    TOOL_PERMISSION_SCREEN_RE.test(screen) ||
    (!isFolderTrust && TOOL_PERMISSION_MESSAGE_RE.test(message))
  ) {
    return { kind: "manual_blocked", category: "permission", reason: "权限审批" };
  }

  // Layer 1: initial startup folder trust dialog for the exact dispatched target directory.
  if (observed.turn === 0 && isFolderTrust) {
    if (!options.allowFolderTrust) {
      return { kind: "manual_blocked", category: "permission", reason: "目录信任确认需人工处理" };
    }
    if (!isSafeAutoTrustPath(targetCwd, homeDir)) {
      return { kind: "manual_blocked", category: "untrusted_path", reason: "目录信任确认（目标路径不在安全自动确认范围内）" };
    }
    const dialogPaths = extractDialogPaths(screen);
    let matchedPath: string | undefined;
    if (dialogPaths.length > 0) {
      matchedPath = dialogPaths.find((candidate) => pathsMatch(candidate, targetCwd, homeDir, resolveRealPath));
      if (!matchedPath) {
        return { kind: "manual_blocked", category: "untrusted_path", reason: "目录信任确认（弹窗目录与派活目标目录不一致）" };
      }
    } else if (observed.cwd && pathsMatch(observed.cwd, targetCwd, homeDir, resolveRealPath)) {
      matchedPath = observed.cwd;
    } else {
      return { kind: "manual_blocked", category: "untrusted_path", reason: "目录信任确认（无法确认弹窗对应派活目标目录）" };
    }
    const keys = resolveFolderTrustKeys(screen);
    if (!keys) {
      return { kind: "manual_blocked", category: "permission", reason: "目录信任确认（无法明确识别确认选项）" };
    }
    return {
      kind: "folder_trust",
      keys,
      matchedPath,
      reason: "确认派活目标目录信任",
    };
  }

  // Layer 2: harmless dismissible welcome / changelog / tips / guide overlay at startup.
  if (
    observed.turn === 0 &&
    !/answer\s+question/i.test(message) &&
    WELCOME_GUIDE_SCREEN_RE.test(screen)
  ) {
    const keys = resolveDismissibleBannerKeys(screen);
    if (keys) {
      return {
        kind: "dismissible_banner",
        keys,
        reason: "关闭启动欢迎或引导提示",
      };
    }
  }

  // Layer 3: harmless ready startup banner / interactive input prompt misreported as blocked.
  if (isReadyStartupBanner(observed, screen)) {
    return {
      kind: "ready_banner",
      reason: "无害启动横幅且终端已处于输入就绪状态",
    };
  }

  const category = observed.kind === "permission"
    ? "permission"
    : observed.kind === "question"
      ? "question"
      : "unknown";
  const reason = category === "permission"
    ? "权限审批"
    : category === "question"
      ? "交互提问"
      : "权限或提问";
  return { kind: "manual_blocked", category, reason };
}
