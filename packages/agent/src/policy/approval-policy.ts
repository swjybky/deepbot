import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type {
  ApprovalCategory,
  ApprovalExecutorMeta,
  ApprovalRiskAssessment,
  ApprovalRiskLevel,
  BotApprovalPolicy,
  Permissions,
  PersonId,
} from "../protocol.ts";
import { BOT_APPROVAL_MODES } from "../protocol.ts";
import { canonical, normalizeToolPathInput, within } from "./gate.ts";

export const DEFAULT_BOT_APPROVAL_POLICY: BotApprovalPolicy = { mode: "manual" };
export const DEFAULT_MAX_AUTO_APPROVALS_PER_WORK = 20;
export const MAX_AUTO_APPROVALS_PER_WORK_LIMIT = 100;
export const BOT_AUTO_APPROVAL_10M_LIMIT = 30;
const MAX_CUSTOM_ALLOW_PREFIXES = 50;
const MAX_CUSTOM_PREFIX_LENGTH = 200;

export type ProposalFileChange = {
  path: string;
  operation: "create" | "update" | "delete" | "rename" | "unknown";
  oldPath?: string;
};

export type UnifiedPermissionProposal = {
  executor: ApprovalExecutorMeta;
  requestKind: "command" | "file-change" | "file-read" | "tool" | "unknown";
  parseConfidence: "structured" | "high" | "low";
  command?: string;
  paths?: string[];
  fileChanges?: ProposalFileChange[];
  toolName?: string;
  fullAccessOverride?: boolean;
  rawSummary?: string;
};

export type ActiveApprovalContext = {
  botId: string;
  workId: string;
  cwd: string;
  workspace: string;
  allowedRoots: string[];
  permissions: Permissions;
  policy: BotApprovalPolicy;
  requestedBy: PersonId;
  guestTouched?: boolean;
  t3RequireApproval: boolean;
  autoApprovedCountInWork: number;
  autoApprovedCountRecent10m: number;
};

export type ApprovalPolicyDecision =
  | {
      outcome: "auto_approve";
      ruleId: string;
      risk: ApprovalRiskAssessment;
      actor:
        | { kind: "bot_policy"; ruleId: string }
        | { kind: "bot_llm_assist"; ruleId: string; rationale: string };
    }
  | {
      outcome: "require_human";
      reasonCode:
        | "guest_originated"
        | "global_permission_restricted"
        | "work_forced_manual"
        | "remote_herdr_forced_manual"
        | "policy_manual"
        | "herdr_auto_approve_disabled"
        | "circuit_breaker_tripped"
        | "hard_blocked"
        | "not_whitelisted";
      risk: ApprovalRiskAssessment;
    }
  | {
      outcome: "hard_deny";
      reasonCode: "global_files_disabled";
      risk: ApprovalRiskAssessment;
    };

const RISK_RANK: Record<ApprovalRiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

const CLEAN_SHELL_WRAPPER = /^\/bin\/(?:bash|sh) -lc '([^'\r\n\0]+)'$/;
const SHELL_METACHAR_RE = /[;&|><`\n\r\0]|\$\(|\$\{/;
const CONTROL_CHAR_RE = /[\x00-\x08\x0a-\x1f\x7f]/;
const CUSTOM_PREFIX_WILDCARD_RE = /[*?[\]]/;
const CUSTOM_PREFIX_META_RE = /[&|;><$`\n\r\0(){}\\"']/;

const SENSITIVE_HOME_SUBDIRS = [
  ".deepbot",
  ".codex",
  ".ssh",
  ".aws",
  ".gnupg",
  ".config/herdr-core",
] as const;

const SENSITIVE_EXACT_BASENAMES = new Set([
  "connectors.json",
  ".env",
  "id_rsa",
  "id_ed25519",
  "id_dsa",
  "id_ecdsa",
]);

const SENSITIVE_SYSTEM_PREFIXES = ["/etc", "/proc", "/sys"] as const;

const SHELL_BINARIES = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh"]);

const SYSTEM_PRIVILEGED_BINS = new Set([
  "sudo",
  "su",
  "doas",
  "pkexec",
  "runuser",
  "chmod",
  "chown",
  "chgrp",
  "chattr",
  "setfacl",
  "systemctl",
  "service",
  "launchctl",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "kill",
  "pkill",
  "killall",
  "mount",
  "umount",
  "mkfs",
  "fdisk",
  "parted",
  "dd",
  "iptables",
  "ip6tables",
  "nft",
  "ufw",
  "useradd",
  "userdel",
  "usermod",
  "groupadd",
  "passwd",
  "visudo",
  "crontab",
  "sysctl",
  "modprobe",
  "insmod",
  "rmmod",
]);

const DELETE_DESTRUCTIVE_BINS = new Set(["rm", "rmdir", "unlink", "shred", "truncate"]);

const NETWORK_EXTERNAL_BINS = new Set([
  "curl",
  "wget",
  "http",
  "httpie",
  "xh",
  "aria2c",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "telnet",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "npx",
  "bunx",
  "docker",
  "podman",
  "kubectl",
  "helm",
  "aws",
  "gcloud",
  "az",
  "fly",
  "vercel",
  "netlify",
  "apt",
  "apt-get",
  "dpkg",
  "yum",
  "dnf",
  "pacman",
  "apk",
  "brew",
  "snap",
  "flatpak",
]);

const CUSTOM_PREFIX_BLACKLISTED_FIRST = new Set([
  ...SYSTEM_PRIVILEGED_BINS,
  ...DELETE_DESTRUCTIVE_BINS,
  ...SHELL_BINARIES,
  ...NETWORK_EXTERNAL_BINS,
  "eval",
  "exec",
  "source",
  ".",
  "xargs",
  "find",
  "env",
  "cmd",
  "powershell",
  "pwsh",
]);

const READ_INSPECT_BINS = new Set([
  "ls",
  "ll",
  "la",
  "dir",
  "pwd",
  "tree",
  "stat",
  "file",
  "which",
  "whereis",
  "uname",
  "whoami",
  "id",
  "date",
  "cat",
  "head",
  "tail",
  "wc",
  "nl",
  "less",
  "more",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "ag",
  "ack",
  "fd",
  "fdfind",
  "diff",
  "cmp",
  "jq",
]);

const FILE_ARG_READ_BINS = new Set([
  "cat",
  "head",
  "tail",
  "wc",
  "nl",
  "less",
  "more",
  "ls",
  "ll",
  "la",
  "dir",
  "tree",
  "stat",
  "file",
  "diff",
  "cmp",
  "find",
]);

const SEARCH_BINS = new Set(["rg", "grep", "egrep", "fgrep", "ag", "ack"]);

const GIT_READ_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "describe",
  "ls-files",
  "blame",
  "shortlog",
]);

const GIT_MUTATING_BRANCH_FLAGS = new Set([
  "-d",
  "-D",
  "-m",
  "-M",
  "-c",
  "-C",
  "-f",
  "--delete",
  "--move",
  "--copy",
  "--force",
  "--set-upstream-to",
  "-u",
  "--unset-upstream",
]);

const GIT_DESTRUCTIVE_SUBCOMMANDS = new Set(["clean", "reset", "checkout", "restore"]);
const GIT_PUBLISH_SUBCOMMANDS = new Set(["push", "tag"]);
const GIT_NETWORK_SUBCOMMANDS = new Set(["fetch", "pull", "clone", "ls-remote"]);

const PKG_MANAGERS = new Set(["pnpm", "npm", "yarn", "bun"]);
const PKG_TEST_LINT_BUILD_SCRIPTS = new Set([
  "test",
  "lint",
  "check",
  "build",
  "typecheck",
  "type-check",
  "verify",
  "format:check",
  "fmt:check",
]);
const PKG_NETWORK_SUBCOMMANDS = new Set(["install", "i", "ci", "add", "update", "up", "upgrade", "dlx"]);
const PKG_PUBLISH_SUBCOMMANDS = new Set(["publish", "unpublish"]);

const SKIP_NEXT_NON_PATH_FLAGS = new Set([
  "--filter",
  "-F",
  "-k",
  "-m",
  "-e",
  "--grep",
  "-n",
  "--format",
  "--pretty",
  "-t",
  "--type",
  "--type-not",
  "-g",
  "--glob",
  "--test-name-pattern",
  "--max-count",
  "-A",
  "-B",
  "-C",
]);

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function commandName(token: string): string {
  return basename(normalizeSlashes(token)).toLowerCase();
}

function tokenizeCommand(command: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== null) return null;
  if (hasToken) tokens.push(current);
  return tokens;
}

export function validateCustomAllowCommandPrefix(
  prefix: string,
): { ok: true; normalized: string } | { ok: false; reason: string } {
  if (typeof prefix !== "string") {
    return { ok: false, reason: "自定义命令前缀必须是字符串" };
  }
  if (CONTROL_CHAR_RE.test(prefix) || prefix.includes("\n") || prefix.includes("\r") || prefix.includes("\0")) {
    return { ok: false, reason: "自定义命令前缀不能包含换行或控制字符" };
  }
  const normalized = prefix.trim().replace(/ +/g, " ");
  if (!normalized) {
    return { ok: false, reason: "自定义命令前缀不能为空" };
  }
  if (normalized.length > MAX_CUSTOM_PREFIX_LENGTH) {
    return { ok: false, reason: `自定义命令前缀长度不能超过 ${MAX_CUSTOM_PREFIX_LENGTH} 个字符` };
  }
  if (CUSTOM_PREFIX_WILDCARD_RE.test(normalized)) {
    return { ok: false, reason: "自定义命令前缀不能包含通配符（* ? [ ]）" };
  }
  if (CUSTOM_PREFIX_META_RE.test(normalized)) {
    return { ok: false, reason: "自定义命令前缀不能包含 Shell 元字符或引号" };
  }
  if (normalized.includes("..") || normalized.includes("/") || normalized.includes("~")) {
    return { ok: false, reason: "自定义命令前缀不能包含路径或路径穿越字符（.. / ~）" };
  }

  const tokens = normalized.split(" ");
  const lower = tokens.map(t => t.toLowerCase());
  const first = lower[0]!;
  const second = lower[1];
  const third = lower[2];

  if (first.includes("=")) {
    return { ok: false, reason: "自定义命令前缀不能包含环境变量赋值" };
  }
  if (CUSTOM_PREFIX_BLACKLISTED_FIRST.has(first) || first.startsWith("mkfs.")) {
    return { ok: false, reason: `禁止将高危或解释器命令 "${first}" 加入自定义白名单` };
  }

  if (first === "git") {
    if (!second) {
      return { ok: false, reason: "不能将裸 git 命令加入白名单，请指定安全子命令" };
    }
    if (
      GIT_PUBLISH_SUBCOMMANDS.has(second) ||
      GIT_DESTRUCTIVE_SUBCOMMANDS.has(second) ||
      GIT_NETWORK_SUBCOMMANDS.has(second) ||
      second === "rebase" ||
      second === "merge" ||
      second === "remote" ||
      second === "config" ||
      second === "commit"
    ) {
      return { ok: false, reason: `禁止将高危 git 子命令 "git ${second}" 加入自定义白名单` };
    }
  }

  if (PKG_MANAGERS.has(first)) {
    if (!second) {
      return { ok: false, reason: `不能将裸 ${first} 命令加入白名单，请指定具体子命令` };
    }
    if (
      PKG_PUBLISH_SUBCOMMANDS.has(second) ||
      PKG_NETWORK_SUBCOMMANDS.has(second) ||
      second === "exec"
    ) {
      return { ok: false, reason: `禁止将 "${first} ${second}" 加入自定义白名单` };
    }
  }

  if (first === "cargo") {
    if (!second) {
      return { ok: false, reason: "不能将裸 cargo 命令加入白名单，请指定具体子命令" };
    }
    if (second === "publish" || second === "yank" || second === "install" || second === "add") {
      return { ok: false, reason: `禁止将 "cargo ${second}" 加入自定义白名单` };
    }
  }

  if (first === "gh") {
    if (!second) {
      return { ok: false, reason: "不能将裸 gh 命令加入白名单" };
    }
    if (
      second === "release" ||
      (second === "pr" && third === "merge") ||
      second === "api" ||
      second === "auth" ||
      second === "repo"
    ) {
      return { ok: false, reason: `禁止将高危 gh 命令 "${normalized}" 加入自定义白名单` };
    }
  }

  if (
    (first === "node" && lower.some(t => t === "-e" || t === "--eval" || t === "-p" || t === "--print")) ||
    ((first === "python" || first === "python3" || first === "python2") && lower.includes("-c")) ||
    ((first === "perl" || first === "ruby") && lower.some(t => t === "-e" || t === "-E")) ||
    (first === "php" && lower.includes("-r"))
  ) {
    return { ok: false, reason: `禁止将内联脚本执行前缀 "${normalized}" 加入自定义白名单` };
  }

  if (
    ((first === "pip" || first === "pip3") && second === "install") ||
    (first === "uv" && ((second === "pip" && third === "install") || second === "add" || second === "publish")) ||
    (first === "poetry" && (second === "add" || second === "publish"))
  ) {
    return { ok: false, reason: `禁止将包安装或发布命令 "${normalized}" 加入自定义白名单` };
  }

  return { ok: true, normalized };
}

export function normalizeBotApprovalPolicy(raw: BotApprovalPolicy | null | undefined): BotApprovalPolicy {
  if (raw === null || raw === undefined) {
    return { ...DEFAULT_BOT_APPROVAL_POLICY };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("权限代批配置无效");
  }
  if (!BOT_APPROVAL_MODES.includes(raw.mode)) {
    throw new Error("权限代批模式无效，必须是 manual、low_risk_auto 或 custom");
  }

  const normalized: BotApprovalPolicy = { mode: raw.mode };

  if (raw.allowCategories !== undefined) {
    if (typeof raw.allowCategories !== "object" || raw.allowCategories === null || Array.isArray(raw.allowCategories)) {
      throw new Error("权限代批分类开关无效");
    }
    const { readInspect, testLintBuild, workspaceEdit } = raw.allowCategories;
    if (typeof readInspect !== "boolean" || typeof testLintBuild !== "boolean" || typeof workspaceEdit !== "boolean") {
      throw new Error("权限代批分类开关必须全部为布尔值");
    }
    normalized.allowCategories = { readInspect, testLintBuild, workspaceEdit };
  } else if (raw.mode === "low_risk_auto" || raw.mode === "custom") {
    normalized.allowCategories = {
      readInspect: true,
      testLintBuild: true,
      workspaceEdit: false,
    };
  }

  if (raw.customAllowCommandPrefixes !== undefined) {
    if (!Array.isArray(raw.customAllowCommandPrefixes)) {
      throw new Error("自定义白名单命令前缀必须是数组");
    }
    if (raw.customAllowCommandPrefixes.length > MAX_CUSTOM_ALLOW_PREFIXES) {
      throw new Error(`自定义白名单命令前缀数量不能超过 ${MAX_CUSTOM_ALLOW_PREFIXES} 条`);
    }
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const item of raw.customAllowCommandPrefixes) {
      const checked = validateCustomAllowCommandPrefix(item);
      if (!checked.ok) {
        throw new Error(`自定义命令前缀无效（${String(item)}）：${checked.reason}`);
      }
      if (!seen.has(checked.normalized)) {
        seen.add(checked.normalized);
        deduped.push(checked.normalized);
      }
    }
    normalized.customAllowCommandPrefixes = deduped;
  }

  if (raw.allowHerdrAutoApprove !== undefined) {
    if (typeof raw.allowHerdrAutoApprove !== "boolean") {
      throw new Error("allowHerdrAutoApprove 必须是布尔值");
    }
    normalized.allowHerdrAutoApprove = raw.allowHerdrAutoApprove;
  }

  if (raw.llmAssistLowRisk !== undefined) {
    if (typeof raw.llmAssistLowRisk !== "boolean") {
      throw new Error("llmAssistLowRisk 必须是布尔值");
    }
    normalized.llmAssistLowRisk = raw.llmAssistLowRisk;
  }

  if (raw.maxAutoApprovalsPerWork !== undefined) {
    if (
      typeof raw.maxAutoApprovalsPerWork !== "number" ||
      !Number.isSafeInteger(raw.maxAutoApprovalsPerWork) ||
      raw.maxAutoApprovalsPerWork < 1 ||
      raw.maxAutoApprovalsPerWork > MAX_AUTO_APPROVALS_PER_WORK_LIMIT
    ) {
      throw new Error(`单事项自动代批上限必须为 1 到 ${MAX_AUTO_APPROVALS_PER_WORK_LIMIT} 之间的整数`);
    }
    normalized.maxAutoApprovalsPerWork = raw.maxAutoApprovalsPerWork;
  }

  if (raw.updatedAt !== undefined) {
    if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) {
      throw new Error("updatedAt 时间戳无效");
    }
    normalized.updatedAt = raw.updatedAt;
  }

  return normalized;
}

function isSensitiveBasename(name: string): boolean {
  const lower = name.toLowerCase();
  if (!lower) return false;
  if (SENSITIVE_EXACT_BASENAMES.has(lower)) return true;
  if (lower.startsWith(".env.")) return true;
  if (lower.includes("secret") || lower.includes("credential")) return true;
  if (lower.endsWith(".pem") || lower.endsWith(".key")) return true;
  return false;
}

function matchSensitivePath(rawOrResolved: string, homeDirs: readonly string[]): string | undefined {
  if (!rawOrResolved) return undefined;
  const slashNorm = normalizeSlashes(rawOrResolved);
  const trimmed = slashNorm.endsWith("/") && slashNorm.length > 1 ? slashNorm.slice(0, -1) : slashNorm;

  for (const sysPrefix of SENSITIVE_SYSTEM_PREFIXES) {
    if (trimmed === sysPrefix || trimmed.startsWith(`${sysPrefix}/`)) {
      return `命中系统敏感目录（${sysPrefix}）`;
    }
  }

  for (const sub of SENSITIVE_HOME_SUBDIRS) {
    if (trimmed === `~/${sub}` || trimmed.startsWith(`~/${sub}/`)) {
      return `命中敏感凭据/配置目录（~/${sub}）`;
    }
  }

  const base = basename(trimmed);
  if (isSensitiveBasename(base)) {
    return `命中敏感文件名（${base}）`;
  }

  for (const home of homeDirs) {
    for (const sub of SENSITIVE_HOME_SUBDIRS) {
      const sensitiveRoot = join(home, sub);
      if (within(sensitiveRoot, rawOrResolved)) {
        return `命中敏感凭据/配置目录（~/${sub}）`;
      }
    }
  }

  return undefined;
}

function isInlineCodeOrSubshell(tokens: readonly string[]): string | undefined {
  if (!tokens.length) return undefined;
  const firstRaw = tokens[0]!;
  const first = commandName(firstRaw);

  if (firstRaw.includes("=")) {
    return "命令包含环境变量内联赋值";
  }
  if (first === "eval" || first === "exec" || first === "source" || first === ".") {
    return `命令包含高危 Shell 内建操作（${first}）`;
  }
  if (first === "xargs") {
    return "命令包含 xargs 动态命令执行";
  }
  if (SHELL_BINARIES.has(first)) {
    return `命令调用子 Shell（${first}）`;
  }
  if (first === "env") {
    return "命令通过 env 间接调用进程";
  }
  const rest = tokens.slice(1);
  if ((first === "python" || first === "python3" || first === "python2") && rest.some(t => t === "-c" || t.startsWith("-c"))) {
    return `命令包含内联 Python 代码执行（${first} -c）`;
  }
  if (first === "node" && rest.some(t => t === "-e" || t === "--eval" || t === "-p" || t === "--print")) {
    return "命令包含内联 Node 代码执行（node -e）";
  }
  if ((first === "perl" || first === "ruby") && rest.some(t => t === "-e" || t === "-E")) {
    return `命令包含内联脚本执行（${first} -e）`;
  }
  if (first === "php" && rest.includes("-r")) {
    return "命令包含内联 PHP 执行（php -r）";
  }
  return undefined;
}

function classifyCleanCommand(tokens: readonly string[]): {
  level: ApprovalRiskLevel;
  category: ApprovalCategory;
  hardBlocked: boolean;
  reason?: string;
} {
  if (!tokens.length) {
    return { level: "critical", category: "unknown", hardBlocked: true, reason: "命令为空，无法识别" };
  }
  const first = commandName(tokens[0]!);
  const args = tokens.slice(1);

  if (SYSTEM_PRIVILEGED_BINS.has(first) || first.startsWith("mkfs.")) {
    return { level: "critical", category: "system_privileged", hardBlocked: true, reason: `系统提权或特权操作（${first}）` };
  }

  if (DELETE_DESTRUCTIVE_BINS.has(first)) {
    return { level: "high", category: "delete_destructive", hardBlocked: true, reason: `破坏性删除命令（${first}）` };
  }

  if (NETWORK_EXTERNAL_BINS.has(first)) {
    return { level: "high", category: "network_external", hardBlocked: true, reason: `外部网络或容器命令（${first}）` };
  }

  if (first === "find") {
    if (args.includes("-delete")) {
      return { level: "high", category: "delete_destructive", hardBlocked: true, reason: "find 包含 -delete 破坏性选项" };
    }
    if (args.some(a => a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir" || a === "-fls" || a === "-fprint" || a === "-fprint0" || a === "-fprintf")) {
      return { level: "high", category: "command_general", hardBlocked: true, reason: "find 包含 -exec 或文件写入选项" };
    }
    return { level: "low", category: "read_inspect", hardBlocked: false, reason: "只读目录查找（find）" };
  }

  if (first === "git") {
    let idx = 0;
    while (idx < args.length) {
      const tok = args[idx]!;
      if (tok === "-C" || tok === "--git-dir" || tok === "--work-tree" || tok === "-c") {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    const sub = args[idx]?.toLowerCase();
    const subArgs = args.slice(idx + 1);
    if (!sub) {
      return { level: "high", category: "command_general", hardBlocked: false, reason: "未指定 git 子命令" };
    }
    if (GIT_PUBLISH_SUBCOMMANDS.has(sub)) {
      return { level: "high", category: "vcs_publish", hardBlocked: true, reason: `版本库发布操作（git ${sub}）` };
    }
    if (GIT_DESTRUCTIVE_SUBCOMMANDS.has(sub)) {
      return { level: "high", category: "delete_destructive", hardBlocked: true, reason: `可能丢弃更改的 git 操作（git ${sub}）` };
    }
    if (GIT_NETWORK_SUBCOMMANDS.has(sub)) {
      return { level: "high", category: "network_external", hardBlocked: true, reason: `远端仓库网络操作（git ${sub}）` };
    }
    if (sub === "branch") {
      const hasMutatingFlag = subArgs.some(a => GIT_MUTATING_BRANCH_FLAGS.has(a));
      const positional = subArgs.filter(a => !a.startsWith("-"));
      if (hasMutatingFlag || positional.length > 0) {
        const isDelete = subArgs.some(a => a === "-d" || a === "-D" || a === "--delete");
        return isDelete
          ? { level: "high", category: "delete_destructive", hardBlocked: true, reason: "删除 git 分支" }
          : { level: "high", category: "command_general", hardBlocked: false, reason: "修改 git 分支状态" };
      }
      return { level: "low", category: "read_inspect", hardBlocked: false, reason: "只读查看 git 分支" };
    }
    if (GIT_READ_SUBCOMMANDS.has(sub)) {
      return { level: "low", category: "read_inspect", hardBlocked: false, reason: `只读 git 检查（git ${sub}）` };
    }
    return { level: "high", category: "command_general", hardBlocked: false, reason: `通用 git 命令（git ${sub}）` };
  }

  if (first === "gh") {
    const sub = args[0]?.toLowerCase();
    const sub2 = args[1]?.toLowerCase();
    if (sub === "release" || (sub === "pr" && sub2 === "merge")) {
      return { level: "high", category: "vcs_publish", hardBlocked: true, reason: `GitHub 发布/合并操作（gh ${sub}）` };
    }
    return { level: "high", category: "network_external", hardBlocked: true, reason: "GitHub CLI 外部网络操作（gh）" };
  }

  if (PKG_MANAGERS.has(first)) {
    let idx = 0;
    while (idx < args.length) {
      const tok = args[idx]!;
      if (tok === "--filter" || tok === "-F" || tok === "--dir" || tok === "-C" || tok === "--prefix" || tok === "--workspace") {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    const sub = args[idx]?.toLowerCase();
    const subNext = args[idx + 1]?.toLowerCase();
    if (!sub) {
      return { level: "high", category: "command_general", hardBlocked: false, reason: `未指定 ${first} 子命令` };
    }
    if (PKG_PUBLISH_SUBCOMMANDS.has(sub)) {
      return { level: "high", category: "vcs_publish", hardBlocked: true, reason: `包发布操作（${first} ${sub}）` };
    }
    if (PKG_NETWORK_SUBCOMMANDS.has(sub)) {
      return { level: "high", category: "network_external", hardBlocked: true, reason: `依赖安装或远程执行（${first} ${sub}）` };
    }
    if (PKG_TEST_LINT_BUILD_SCRIPTS.has(sub)) {
      return { level: "low", category: "test_lint_build", hardBlocked: false, reason: `测试/检查/构建脚本（${first} ${sub}）` };
    }
    if (sub === "run" && subNext && PKG_TEST_LINT_BUILD_SCRIPTS.has(subNext)) {
      return { level: "low", category: "test_lint_build", hardBlocked: false, reason: `测试/检查/构建脚本（${first} run ${subNext}）` };
    }
    return { level: "high", category: "command_general", hardBlocked: false, reason: `通用包管理脚本（${first} ${sub}）` };
  }

  if (first === "cargo") {
    const sub = args.find(a => !a.startsWith("-"))?.toLowerCase();
    if (sub === "publish" || sub === "yank") {
      return { level: "high", category: "vcs_publish", hardBlocked: true, reason: `Cargo 发布操作（cargo ${sub}）` };
    }
    if (sub === "add" || sub === "install" || sub === "update" || sub === "fetch") {
      return { level: "high", category: "network_external", hardBlocked: true, reason: `Cargo 依赖网络操作（cargo ${sub}）` };
    }
    if (sub === "check" || sub === "test" || sub === "clippy" || sub === "build" || sub === "nextest") {
      return { level: "low", category: "test_lint_build", hardBlocked: false, reason: `Cargo 验证/构建（cargo ${sub}）` };
    }
    if (sub === "fmt" && args.includes("--check")) {
      return { level: "low", category: "test_lint_build", hardBlocked: false, reason: "Cargo 格式检查（cargo fmt --check）" };
    }
    return { level: "high", category: "command_general", hardBlocked: false, reason: `通用 Cargo 命令（cargo ${sub ?? ""}）` };
  }

  if (first === "pip" || first === "pip3") {
    const sub = args[0]?.toLowerCase();
    if (sub === "install" || sub === "download" || sub === "wheel") {
      return { level: "high", category: "network_external", hardBlocked: true, reason: `Python 依赖安装（${first} ${sub}）` };
    }
    return { level: "high", category: "command_general", hardBlocked: false, reason: `Python 包管理命令（${first}）` };
  }

  if (first === "uv" || first === "poetry") {
    const sub = args[0]?.toLowerCase();
    const sub2 = args[1]?.toLowerCase();
    if (sub === "publish") {
      return { level: "high", category: "vcs_publish", hardBlocked: true, reason: `Python 包发布（${first} publish）` };
    }
    if (sub === "add" || sub === "install" || sub === "sync" || (sub === "pip" && sub2 === "install")) {
      return { level: "high", category: "network_external", hardBlocked: true, reason: `Python 依赖安装（${first} ${sub}）` };
    }
    return { level: "high", category: "command_general", hardBlocked: false, reason: `通用 ${first} 命令` };
  }

  if (first === "twine" && args[0]?.toLowerCase() === "upload") {
    return { level: "high", category: "vcs_publish", hardBlocked: true, reason: "Python 包发布（twine upload）" };
  }

  if (first === "go") {
    const sub = args[0]?.toLowerCase();
    if (sub === "get" || sub === "install") {
      return { level: "high", category: "network_external", hardBlocked: true, reason: `Go 外部依赖下载（go ${sub}）` };
    }
    if (sub === "test" || sub === "vet" || sub === "build") {
      return { level: "low", category: "test_lint_build", hardBlocked: false, reason: `Go 验证/构建（go ${sub}）` };
    }
    return { level: "high", category: "command_general", hardBlocked: false, reason: `通用 Go 命令（go ${sub ?? ""}）` };
  }

  if (first === "nsh") {
    const sub = args[0]?.toLowerCase();
    if (sub === "check" || sub === "test" || sub === "build") {
      return { level: "low", category: "test_lint_build", hardBlocked: false, reason: `NSH 检查/测试/构建（nsh ${sub}）` };
    }
    return { level: "high", category: "command_general", hardBlocked: false, reason: `通用 NSH 命令（nsh ${sub ?? ""}）` };
  }

  if (first === "python" || first === "python3" || first === "python2") {
    if (args[0] === "-m" && (args[1] === "pytest" || args[1] === "unittest" || args[1] === "mypy" || args[1] === "ruff")) {
      return { level: "low", category: "test_lint_build", hardBlocked: false, reason: `Python 测试/检查（${first} -m ${args[1]}）` };
    }
    return { level: "high", category: "command_general", hardBlocked: false, reason: `通用 Python 执行（${first}）` };
  }

  if (first === "node") {
    if (args.includes("--test")) {
      return { level: "low", category: "test_lint_build", hardBlocked: false, reason: "Node 内置测试运行器（node --test）" };
    }
    return { level: "high", category: "command_general", hardBlocked: false, reason: "通用 Node 脚本执行" };
  }

  if (
    first === "pytest" ||
    first === "tsc" ||
    first === "vitest" ||
    first === "jest" ||
    first === "mocha" ||
    first === "ava" ||
    first === "eslint" ||
    first === "oxlint" ||
    first === "mypy" ||
    first === "pyright" ||
    first === "flake8" ||
    first === "pylint"
  ) {
    return { level: "low", category: "test_lint_build", hardBlocked: false, reason: `测试或静态检查工具（${first}）` };
  }

  if (first === "ruff" && args[0]?.toLowerCase() === "check") {
    return { level: "low", category: "test_lint_build", hardBlocked: false, reason: "Ruff 代码检查" };
  }
  if (first === "biome" && (args[0]?.toLowerCase() === "check" || args[0]?.toLowerCase() === "lint")) {
    return { level: "low", category: "test_lint_build", hardBlocked: false, reason: `Biome 检查（biome ${args[0]}）` };
  }
  if ((first === "prettier" || first === "black") && args.includes("--check")) {
    return { level: "low", category: "test_lint_build", hardBlocked: false, reason: `代码格式检查（${first} --check）` };
  }

  if (READ_INSPECT_BINS.has(first)) {
    return { level: "low", category: "read_inspect", hardBlocked: false, reason: `只读检查命令（${first}）` };
  }

  return { level: "high", category: "command_general", hardBlocked: false, reason: `通用本地命令（${first}）` };
}

function extractCommandPathCandidates(tokens: readonly string[]): {
  sensitiveCheckTokens: string[];
  sandboxPathTokens: string[];
} {
  const sensitiveCheckTokens: string[] = [];
  const sandboxPathTokens: string[] = [];
  if (!tokens.length) return { sensitiveCheckTokens, sandboxPathTokens };

  const first = commandName(tokens[0]!);
  const firstRaw = tokens[0]!;
  if (firstRaw.startsWith("./") || firstRaw.startsWith("../") || firstRaw.startsWith("~/") || firstRaw.startsWith("file://")) {
    sensitiveCheckTokens.push(firstRaw);
    sandboxPathTokens.push(firstRaw);
  } else {
    sensitiveCheckTokens.push(firstRaw);
  }

  const isPkgManager = PKG_MANAGERS.has(first);
  const isFileReadCmd = FILE_ARG_READ_BINS.has(first);
  const isSearchCmd = SEARCH_BINS.has(first);
  let sawSearchPattern = false;
  let afterDoubleDash = false;

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!tok) continue;
    if (tok === "--") {
      afterDoubleDash = true;
      continue;
    }

    const prev = i > 1 ? tokens[i - 1]! : "";
    const prevIsPathDirFlag =
      (first === "git" && (prev === "-C" || prev === "--git-dir" || prev === "--work-tree")) ||
      (isPkgManager && (prev === "--dir" || prev === "-C" || prev === "--prefix")) ||
      (isSearchCmd && prev === "-f") ||
      (first === "tsc" && (prev === "-p" || prev === "--project" || prev === "--outDir"));

    if (prevIsPathDirFlag) {
      sensitiveCheckTokens.push(tok);
      sandboxPathTokens.push(tok);
      continue;
    }

    if (!afterDoubleDash && tok.startsWith("-")) {
      if (first === "git" && tok.startsWith("-C") && tok.length > 2) {
        const dirArg = tok.slice(2);
        sensitiveCheckTokens.push(dirArg);
        sandboxPathTokens.push(dirArg);
        continue;
      }
      const eq = tok.indexOf("=");
      if (eq > 0) {
        const flagName = tok.slice(0, eq);
        const val = tok.slice(eq + 1);
        if (val) {
          sensitiveCheckTokens.push(val);
          const isPkgFilter = isPkgManager && (flagName === "--filter" || flagName === "-F");
          if (!isPkgFilter && looksLikePathToken(val, isPkgManager)) {
            sandboxPathTokens.push(val);
          }
        }
      }
      if (isSearchCmd && (tok === "-e" || tok === "-f" || tok.startsWith("--regexp=") || tok.startsWith("--file="))) {
        sawSearchPattern = true;
      }
      continue;
    }

    if (!afterDoubleDash && SKIP_NEXT_NON_PATH_FLAGS.has(prev) && !prevIsPathDirFlag) {
      sensitiveCheckTokens.push(tok);
      continue;
    }

    sensitiveCheckTokens.push(tok);

    if (isSearchCmd && !sawSearchPattern && !afterDoubleDash) {
      sawSearchPattern = true;
      if (looksLikePathToken(tok, false)) {
        sandboxPathTokens.push(tok);
      }
      continue;
    }

    if (looksLikePathToken(tok, isPkgManager)) {
      sandboxPathTokens.push(tok);
    } else if (isFileReadCmd && !/^\d+$/.test(tok)) {
      sandboxPathTokens.push(tok);
    } else if (isSearchCmd && sawSearchPattern) {
      sandboxPathTokens.push(tok);
    } else if (afterDoubleDash) {
      sandboxPathTokens.push(tok);
    }
  }

  return { sensitiveCheckTokens, sandboxPathTokens };
}

function looksLikePathToken(tok: string, isPkgManager: boolean): boolean {
  if (!tok) return false;
  if (/^https?:\/\//i.test(tok)) return false;
  if (isPkgManager && tok.startsWith("@") && !tok.includes("..") && !tok.startsWith("@/") && !tok.startsWith("@~")) {
    return false;
  }
  return (
    tok === ".." ||
    tok === "~" ||
    tok.startsWith("/") ||
    tok.startsWith("./") ||
    tok.startsWith("../") ||
    tok.startsWith("~/") ||
    tok.startsWith("file://") ||
    tok.includes("/") ||
    tok.includes("\\")
  );
}

function upgradeRisk(
  risk: ApprovalRiskAssessment,
  level: ApprovalRiskLevel,
  category: ApprovalCategory,
  hardBlocked: boolean,
  reason?: string,
) {
  if (reason && !risk.reasons.includes(reason)) {
    risk.reasons.push(reason);
  }
  if (hardBlocked) {
    risk.hardBlocked = true;
  }
  if (RISK_RANK[level] > RISK_RANK[risk.level]) {
    risk.level = level;
    risk.category = category;
  } else if (RISK_RANK[level] === RISK_RANK[risk.level] && category === "out_of_bounds" && risk.category !== "system_privileged") {
    risk.category = category;
  }
}

let cachedHomeRaw: string | undefined;
let cachedHomeCanon: string | undefined;

async function resolveHomeDirs(): Promise<string[]> {
  const rawHome = homedir();
  if (rawHome !== cachedHomeRaw) {
    cachedHomeRaw = rawHome;
    cachedHomeCanon = await canonical(rawHome).catch(() => rawHome);
  }
  return cachedHomeCanon && cachedHomeCanon !== rawHome ? [rawHome, cachedHomeCanon] : [rawHome];
}

export async function evaluateApprovalPolicy(
  proposal: UnifiedPermissionProposal,
  ctx: ActiveApprovalContext,
): Promise<ApprovalPolicyDecision> {
  const risk: ApprovalRiskAssessment = {
    level: "low",
    category: "read_inspect",
    parseConfidence: proposal.parseConfidence,
    reasons: [],
    hardBlocked: false,
  };

  // Phase 1 remote Herdr boundary: always require manual approval, never apply local path/command whitelists.
  const remoteHerdrMachine =
    proposal.executor.kind === "herdr"
      ? (proposal.executor.machine ?? (proposal.executor.assignee.startsWith("herdr:") ? proposal.executor.assignee.slice(6) : undefined))
      : undefined;
  if (remoteHerdrMachine) {
    risk.level = "high";
    risk.category = "unknown";
    risk.hardBlocked = true;
    risk.reasons.push(`远端 Herdr 执行器（${remoteHerdrMachine}）首期强制人工审批，不适用本机自动代审白名单`);
    return { outcome: "require_human", reasonCode: "remote_herdr_forced_manual", risk };
  }

  let homeDirsCache: string[] | undefined;
  const getHomeDirs = async () => {
    if (!homeDirsCache) homeDirsCache = await resolveHomeDirs();
    return homeDirsCache;
  };

  let canonicalCwdCache: string | undefined;
  let canonicalRootsCache: string[] | undefined;
  const getCanonicalCwd = async () => {
    if (!canonicalCwdCache) {
      canonicalCwdCache = await canonical(resolve(ctx.cwd)).catch(() => resolve(ctx.cwd));
    }
    return canonicalCwdCache;
  };
  const getCanonicalRoots = async () => {
    if (!canonicalRootsCache) {
      const cwdRoot = await getCanonicalCwd();
      const extra = await Promise.all(
        ctx.allowedRoots.map(root => canonical(resolve(root)).catch(() => resolve(root))),
      );
      canonicalRootsCache = [cwdRoot, ...extra];
    }
    return canonicalRootsCache;
  };

  const validatePath = async (rawPath: string, strictCwdOnly: boolean) => {
    if (!rawPath || rawPath.includes("\0")) {
      upgradeRisk(risk, "critical", "out_of_bounds", true, "文件路径包含空字节或无效字符");
      return;
    }
    const homeDirs = await getHomeDirs();
    const rawSensitive = matchSensitivePath(rawPath, homeDirs);
    if (rawSensitive) {
      upgradeRisk(risk, "critical", "out_of_bounds", true, rawSensitive);
      return;
    }
    const normalizedInput = normalizeToolPathInput(rawPath);
    const normSensitive = matchSensitivePath(normalizedInput, homeDirs);
    if (normSensitive) {
      upgradeRisk(risk, "critical", "out_of_bounds", true, normSensitive);
      return;
    }
    const candidate = resolve(ctx.cwd, normalizedInput);
    const candSensitive = matchSensitivePath(candidate, homeDirs);
    if (candSensitive) {
      upgradeRisk(risk, "critical", "out_of_bounds", true, candSensitive);
      return;
    }
    let resolvedTarget: string;
    try {
      resolvedTarget = await canonical(candidate);
    } catch (error) {
      const detail = error instanceof Error && error.message ? error.message : "路径无法解析或为悬空符号链接";
      upgradeRisk(risk, "critical", "out_of_bounds", true, detail);
      return;
    }
    const targetSensitive = matchSensitivePath(resolvedTarget, homeDirs);
    if (targetSensitive) {
      upgradeRisk(risk, "critical", "out_of_bounds", true, targetSensitive);
      return;
    }
    if (strictCwdOnly) {
      const cwdRoot = await getCanonicalCwd();
      if (!within(cwdRoot, resolvedTarget)) {
        upgradeRisk(risk, "critical", "out_of_bounds", true, "目标路径不在当前事项工作目录（cwd）内");
      }
    } else {
      const roots = await getCanonicalRoots();
      if (!roots.some(root => within(root, resolvedTarget))) {
        upgradeRisk(risk, "critical", "out_of_bounds", true, "目标路径不在允许的工作目录或根目录内");
      }
    }
  };

  let evaluatedTokens: string[] | undefined;

  if (proposal.requestKind === "unknown") {
    risk.level = "critical";
    risk.category = "unknown";
    risk.hardBlocked = true;
    risk.reasons.push("无法识别的权限请求类型");
  } else if (proposal.requestKind === "command") {
    const rawCmd = (proposal.command ?? "").trim();
    if (!rawCmd) {
      risk.level = "critical";
      risk.category = "unknown";
      risk.hardBlocked = true;
      risk.reasons.push("缺少待执行命令内容");
    } else {
      let effectiveCmd = rawCmd;
      let wrapperRejected = false;
      const wrapperMatch = CLEAN_SHELL_WRAPPER.exec(rawCmd);
      if (wrapperMatch) {
        if (proposal.parseConfidence === "structured") {
          const inner = wrapperMatch[1]!.trim();
          const innerTokens = inner ? tokenizeCommand(inner) : null;
          if (
            inner &&
            !SHELL_METACHAR_RE.test(inner) &&
            !CONTROL_CHAR_RE.test(inner) &&
            !inner.includes("'") &&
            !inner.includes('"') &&
            innerTokens &&
            innerTokens.length > 0 &&
            !isInlineCodeOrSubshell(innerTokens)
          ) {
            effectiveCmd = inner;
          } else {
            wrapperRejected = true;
          }
        } else {
          wrapperRejected = true;
        }
      }

      if (wrapperRejected) {
        risk.level = "high";
        risk.category = "command_general";
        risk.hardBlocked = true;
        risk.reasons.push("包含 Shell 包装或危险子壳执行");
      } else if (SHELL_METACHAR_RE.test(effectiveCmd) || CONTROL_CHAR_RE.test(effectiveCmd)) {
        risk.level = "high";
        risk.category = "command_general";
        risk.hardBlocked = true;
        risk.reasons.push("命令包含 Shell 元字符、管道、重定向或命令替换");
      } else {
        const tokens = tokenizeCommand(effectiveCmd);
        if (!tokens || !tokens.length) {
          risk.level = "high";
          risk.category = "command_general";
          risk.hardBlocked = true;
          risk.reasons.push("命令引号未闭合或无法解析");
        } else {
          evaluatedTokens = tokens;
          const subshellReason = isInlineCodeOrSubshell(tokens);
          if (subshellReason) {
            risk.level = "high";
            risk.category = "command_general";
            risk.hardBlocked = true;
            risk.reasons.push(subshellReason);
          } else {
            const classified = classifyCleanCommand(tokens);
            risk.level = classified.level;
            risk.category = classified.category;
            risk.hardBlocked = classified.hardBlocked;
            if (classified.reason) risk.reasons.push(classified.reason);
          }

          const { sensitiveCheckTokens, sandboxPathTokens } = extractCommandPathCandidates(tokens);
          const homeDirs = sensitiveCheckTokens.length > 0 ? await getHomeDirs() : [];
          for (const tok of sensitiveCheckTokens) {
            const sensitiveReason = matchSensitivePath(tok, homeDirs) ??
              matchSensitivePath(normalizeToolPathInput(tok), homeDirs);
            if (sensitiveReason) {
              upgradeRisk(risk, "critical", "out_of_bounds", true, sensitiveReason);
            }
          }
          for (const pathTok of sandboxPathTokens) {
            await validatePath(pathTok, false);
          }
        }
      }
    }

    if (proposal.paths?.length) {
      for (const p of proposal.paths) await validatePath(p, false);
    }
    if (proposal.fileChanges?.length) {
      for (const change of proposal.fileChanges) {
        await validatePath(change.path, false);
        if (change.oldPath) await validatePath(change.oldPath, false);
      }
    }
  } else if (proposal.requestKind === "file-read") {
    const readPaths = [
      ...(proposal.paths ?? []),
      ...(proposal.fileChanges?.map(c => c.path) ?? []),
    ];
    if (!readPaths.length) {
      risk.level = "critical";
      risk.category = "unknown";
      risk.hardBlocked = true;
      risk.reasons.push("缺少待读取文件路径，无法验证边界");
    } else {
      risk.level = "low";
      risk.category = "read_inspect";
      risk.hardBlocked = false;
      risk.reasons.push("工作区允许范围内只读文件");
      for (const p of readPaths) {
        await validatePath(p, false);
      }
    }
  } else if (proposal.requestKind === "file-change") {
    const changes = proposal.fileChanges ?? [];
    const extraPaths = proposal.paths ?? [];
    if (!changes.length && !extraPaths.length) {
      risk.level = "critical";
      risk.category = "unknown";
      risk.hardBlocked = true;
      risk.reasons.push("缺少文件变更明细，无法验证边界");
    } else if (!changes.length) {
      risk.level = "critical";
      risk.category = "unknown";
      risk.hardBlocked = true;
      risk.reasons.push("缺少结构化文件变更类型，强制人工审批");
      for (const p of extraPaths) await validatePath(p, true);
    } else {
      let hasDeleteOrRename = false;
      let hasUnknownOp = false;
      let hasCreate = false;
      for (const change of changes) {
        if (change.operation === "delete" || change.operation === "rename" || Boolean(change.oldPath)) {
          hasDeleteOrRename = true;
        } else if (change.operation === "unknown") {
          hasUnknownOp = true;
        } else if (change.operation === "create") {
          hasCreate = true;
        }
      }

      if (hasUnknownOp) {
        risk.level = "critical";
        risk.category = "unknown";
        risk.hardBlocked = true;
        risk.reasons.push("包含未知类型的文件变更");
      } else if (hasDeleteOrRename) {
        risk.level = "high";
        risk.category = "delete_destructive";
        risk.hardBlocked = true;
        risk.reasons.push("文件变更包含删除或重命名操作");
      } else if (hasCreate) {
        risk.level = "medium";
        risk.category = "workspace_create";
        risk.hardBlocked = false;
        risk.reasons.push("工作区内新建文件");
      } else {
        risk.level = "medium";
        risk.category = "workspace_edit";
        risk.hardBlocked = false;
        risk.reasons.push("当前工作目录内修改已有文件");
      }

      for (const change of changes) {
        await validatePath(change.path, true);
        if (change.oldPath) await validatePath(change.oldPath, true);
      }
      for (const p of extraPaths) {
        await validatePath(p, true);
      }
    }
  } else {
    // requestKind === "tool"
    risk.level = "critical";
    risk.category = "unknown";
    risk.hardBlocked = true;
    risk.reasons.push(proposal.toolName ? `未知外部工具调用（${proposal.toolName}）` : "未知工具权限请求");
    if (proposal.paths?.length) {
      for (const p of proposal.paths) await validatePath(p, false);
    }
  }

  if (proposal.fullAccessOverride === true) {
    risk.level = "critical";
    risk.category = "system_privileged";
    risk.hardBlocked = true;
    if (!risk.reasons.includes("请求完整访问越权（fullAccessOverride）")) {
      risk.reasons.push("请求完整访问越权（fullAccessOverride）");
    }
  } else if (proposal.parseConfidence === "low") {
    risk.level = "critical";
    risk.category = "unknown";
    risk.hardBlocked = true;
    if (!risk.reasons.includes("权限弹窗解析置信度低，强制人工审批")) {
      risk.reasons.push("权限弹窗解析置信度低，强制人工审批");
    }
  }

  if (ctx.requestedBy !== "me" || ctx.guestTouched === true) {
    risk.hardBlocked = true;
    if (!risk.reasons.includes("共享访客触发或参与的事项禁止自动代批")) {
      risk.reasons.push("共享访客触发或参与的事项禁止自动代批");
    }
    return { outcome: "require_human", reasonCode: "guest_originated", risk };
  }

  const isFileRequest = proposal.requestKind === "file-change" || proposal.requestKind === "file-read";
  if (isFileRequest && !ctx.permissions.files) {
    risk.hardBlocked = true;
    if (!risk.reasons.includes("全局本地文件读写权限已关闭")) {
      risk.reasons.push("全局本地文件读写权限已关闭");
    }
    return { outcome: "hard_deny", reasonCode: "global_files_disabled", risk };
  }

  if (risk.category === "delete_destructive" && !ctx.permissions.deleteFiles) {
    risk.hardBlocked = true;
    if (!risk.reasons.includes("全局删除文件权限已关闭")) {
      risk.reasons.push("全局删除文件权限已关闭");
    }
    return { outcome: "require_human", reasonCode: "global_permission_restricted", risk };
  }

  if (risk.category === "vcs_publish" && ctx.permissions.confirmPublish) {
    risk.hardBlocked = true;
    if (!risk.reasons.includes("全局发布操作需要人工确认")) {
      risk.reasons.push("全局发布操作需要人工确认");
    }
    return { outcome: "require_human", reasonCode: "global_permission_restricted", risk };
  }

  if (ctx.t3RequireApproval === true) {
    return { outcome: "require_human", reasonCode: "work_forced_manual", risk };
  }

  const policy = ctx.policy ?? DEFAULT_BOT_APPROVAL_POLICY;
  if (policy.mode === "manual") {
    return { outcome: "require_human", reasonCode: "policy_manual", risk };
  }

  if (proposal.executor.kind === "herdr" && policy.allowHerdrAutoApprove === false) {
    return { outcome: "require_human", reasonCode: "herdr_auto_approve_disabled", risk };
  }

  const maxPerWork = policy.maxAutoApprovalsPerWork ?? DEFAULT_MAX_AUTO_APPROVALS_PER_WORK;
  if (ctx.autoApprovedCountInWork >= maxPerWork || ctx.autoApprovedCountRecent10m >= BOT_AUTO_APPROVAL_10M_LIMIT) {
    return { outcome: "require_human", reasonCode: "circuit_breaker_tripped", risk };
  }

  if (risk.hardBlocked) {
    return { outcome: "require_human", reasonCode: "hard_blocked", risk };
  }

  const allowReadInspect = policy.allowCategories?.readInspect ?? true;
  const allowTestLintBuild = policy.allowCategories?.testLintBuild ?? true;
  const allowWorkspaceEdit = policy.allowCategories?.workspaceEdit ?? false;

  if (risk.category === "read_inspect" && allowReadInspect) {
    const ruleId = "builtin:read_inspect";
    return { outcome: "auto_approve", ruleId, risk, actor: { kind: "bot_policy", ruleId } };
  }

  if (risk.category === "test_lint_build" && allowTestLintBuild) {
    const ruleId = "builtin:test_lint_build";
    return { outcome: "auto_approve", ruleId, risk, actor: { kind: "bot_policy", ruleId } };
  }

  if (
    policy.mode === "custom" &&
    risk.category === "workspace_edit" &&
    allowWorkspaceEdit &&
    (proposal.parseConfidence === "structured" ||
      (proposal.parseConfidence === "high" && proposal.fileChanges?.length === 1))
  ) {
    const ruleId = "builtin:workspace_edit";
    return { outcome: "auto_approve", ruleId, risk, actor: { kind: "bot_policy", ruleId } };
  }

  if (
    policy.mode === "custom" &&
    proposal.requestKind === "command" &&
    !risk.hardBlocked &&
    evaluatedTokens &&
    evaluatedTokens.length > 0 &&
    policy.customAllowCommandPrefixes?.length
  ) {
    for (let i = 0; i < policy.customAllowCommandPrefixes.length; i++) {
      const checked = validateCustomAllowCommandPrefix(policy.customAllowCommandPrefixes[i]!);
      if (!checked.ok) continue;
      const prefixTokens = checked.normalized.split(" ");
      if (
        evaluatedTokens.length >= prefixTokens.length &&
        prefixTokens.every((token, index) => evaluatedTokens![index] === token)
      ) {
        const ruleId = `custom:prefix:${i}`;
        return { outcome: "auto_approve", ruleId, risk, actor: { kind: "bot_policy", ruleId } };
      }
    }
  }

  // Layer 3 (LLM low-risk assist) intentionally disabled in Phase 1; always fail-closed.
  return { outcome: "require_human", reasonCode: "not_whitelisted", risk };
}
