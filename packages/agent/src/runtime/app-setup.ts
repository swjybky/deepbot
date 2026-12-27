import { open, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Bot, ExecutorSettings } from "../protocol.ts";
import { DEFAULT_BOT_MAX_CONCURRENT, DEFAULT_FOREGROUND_MAX_TURNS, defaultExecutor } from "../defaults.ts";
import { retireAttentions, type Ledger } from "../work/ledger.ts";
import { normalizeRoutines } from "../work/routine.ts";
import { migrateBotSupervisors } from "../bot/supervisor.ts";
import { migrateBotTeams } from "../bot/team.ts";
import { decodeStrictUtf8, parseSkillMeta, SKILL_MD_MAX_BYTES } from "./skills.ts";
import { projectSkillDirectory } from "./data-directory.ts";

export const THINKING_LEVELS: ExecutorSettings["thinkingLevel"][] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function compactionForWindow(window: number) {
  if (window <= 64_000) {
    return {
      reserveTokens: Math.max(4096, Math.floor(window * 0.15)),
      keepRecentTokens: Math.max(8000, Math.floor(window * 0.25)),
      backgroundTokens: Math.floor(window * 0.12),
    };
  }
  if (window < 256_000) {
    return {
      reserveTokens: 16384,
      keepRecentTokens: Math.max(20000, Math.floor(window * 0.25)),
      backgroundTokens: 32768,
    };
  }
  return {
    reserveTokens: Math.min(65536, Math.max(16384, Math.floor(window * 0.08))),
    keepRecentTokens: Math.min(200000, Math.max(32000, Math.floor(window * 0.2))),
    backgroundTokens: Math.min(65536, Math.max(32768, Math.floor(window * 0.08))),
  };
}

/** AGENTS.md (or CLAUDE.md where there is none) and progressive SKILL.md index, from global & root down to `cwd`. */
export async function projectInstructions(dataDir: string, cwd: string) {
  const rootDirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    rootDirs.unshift(dir);
    if (dirname(dir) === dir) break;
  }
  const instructionDirs = [...new Set([resolve(dataDir), ...rootDirs])];
  const parts: string[] = [];
  for (const dir of instructionDirs)
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const text = await readFile(join(dir, name), "utf8").catch(() => undefined);
      if (text === undefined) continue;
      parts.push(`## ${join(dir, name)}\n${text.slice(0, 64 * 1024)}`);
      break;
    }
  const skills = await discoverSkills(dataDir, rootDirs);
  const sections: string[] = [];
  if (parts.length) {
    sections.push(
      `# 项目说明\n全局及事项目录与上级目录里的说明，从外到内排列，越靠内越具体，冲突时以靠内的为准：\n\n${parts.join("\n\n")}`,
    );
  }
  if (skills.length) {
    sections.push(
      `# 可用技能（Skills）\n以下是全局与当前项目可用的技能索引。仅当派工任务与某项技能直接相关时，先用 \`read\` 读取对应 \`SKILL.md\` 获取完整规范与脚本说明，无关技能不要读取：\n\n${skills.map((s) => `- **${s.name}**（\`${s.path}\`）：${s.description}`).join("\n")}`,
    );
  }
  return sections.length ? `\n\n${sections.join("\n\n")}` : "";
}

async function discoverSkills(dataDir: string, rootDirs: string[]) {
  const skillRoots = [
    ...new Set([
      join(resolve(dataDir), "skills"),
      ...rootDirs.flatMap((dir) => [
        join(dir, ".agents", "skills"),
        join(dir, ".claude", "skills"),
        projectSkillDirectory(dir),
      ]),
    ]),
  ];
  const found = new Map<string, { name: string; path: string; description: string }>();
  for (const root of skillRoots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => undefined);
    if (!entries) continue;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const entryPath = join(root, entry.name);
      const isDir =
        entry.isDirectory() ||
        (entry.isSymbolicLink() &&
          (await stat(entryPath).catch(() => undefined))?.isDirectory() === true);
      if (!isDir) continue;
      const skillFile = join(entryPath, "SKILL.md");
      const meta = await readSkillMeta(skillFile, entry.name);
      if (!meta) continue;
      found.set(meta.name, { ...meta, path: skillFile });
    }
  }
  return [...found.values()].slice(0, 100);
}

async function readSkillMeta(filePath: string, fallbackName: string) {
  let fh;
  try {
    fh = await open(filePath, "r");
    const info = await fh.stat();
    if (!info.isFile() || info.size > SKILL_MD_MAX_BYTES) return undefined;
    const buf = await fh.readFile();
    if (buf.byteLength > SKILL_MD_MAX_BYTES) return undefined;
    const raw = decodeStrictUtf8(buf);
    if (raw === undefined) return undefined;
    return parseSkillMeta(raw, fallbackName);
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * Ledgers written before connectors: Bots had one `cwd` and `enabledExecutors`, works had no folder, and
 * assignments, session refs and rules named an `executorId`. The old `cwd` becomes the Bot's first folder.
 */
export function migrateLedger(l: Ledger, workspaceOf: (botId: string) => string) {
  type Legacy = { executorId?: string };
  const data = l.data as Ledger["data"] & { executors?: unknown };
  delete data.executors;
  data.chatActivity = {};
  data.chatTools = {};
  const rename = (x: { assignee?: string } & Legacy) => {
    if (x.executorId === undefined) return;
    x.assignee ??= x.executorId;
    delete x.executorId;
  };
  data.settings.executor ??= defaultExecutor();
  data.settings.permissions.herdrBotApproval ??= false;
  if (!l.foregroundTurnDefaultUpgraded) {
    // Old ledgers stored the same 8 for the default and an explicit choice.
    if (data.settings.foregroundMaxTurns === 8 || data.settings.foregroundMaxTurns == null)
      data.settings.foregroundMaxTurns = DEFAULT_FOREGROUND_MAX_TURNS;
    l.foregroundTurnDefaultUpgraded = true;
  }
  for (const bot of data.bots) {
    const legacy = bot as Partial<Bot> & { cwd?: string; enabledExecutors?: string[] };
    bot.maxConcurrent ??= DEFAULT_BOT_MAX_CONCURRENT;
    legacy.folders ??= legacy.cwd ? [legacy.cwd] : [];
    legacy.workspace = workspaceOf(bot.id);
    delete legacy.cwd;
    delete legacy.enabledExecutors;
  }
  // Ledgers from before lastReplyAt: the newest live Bot message is the best local record.
  for (const bot of data.bots) {
    if (bot.lastReplyAt !== undefined) continue;
    let latest: number | undefined;
    for (const m of data.messages)
      if (m.threadId === bot.threadId && m.author.kind === "bot") latest = Math.max(latest ?? 0, m.createdAt);
    if (latest !== undefined) bot.lastReplyAt = latest;
  }
  // Ledgers from before cross-device read sync: seed existing history as read/seen so upgrades avoid a false unread storm.
  for (const bot of data.bots) {
    if (bot.readAt === undefined) {
      bot.readAt = bot.lastReplyAt ?? 0;
      delete bot.unreadCount;
    } else if ((bot.lastReplyAt ?? 0) <= bot.readAt) {
      if (bot.unreadCount !== undefined) delete bot.unreadCount;
    } else if (bot.unreadCount === undefined) {
      let count = 0;
      for (const m of data.messages) {
        if (m.threadId === bot.threadId && m.author.kind === "bot" && m.createdAt > bot.readAt) count++;
      }
      bot.unreadCount = Math.max(1, count);
    }
    if (bot.seenDoneWorkIds === undefined) {
      bot.seenDoneWorkIds = data.works
        .filter((w) => w.ownerBotId === bot.id && w.state === "ended" && w.outcome === "done")
        .map((w) => w.id);
    }
  }
  migrateBotSupervisors(data.bots, new Set(l.knownRemoteBotIds ?? []));
  data.teams = migrateBotTeams(data.teams, data.bots, new Set(l.knownRemoteBotIds ?? []));
  for (const a of data.assignments) {
    rename(a);
    if (a.sessionRef) rename(a.sessionRef);
    a.brief.botName ??= data.bots.find((b) => b.id === a.brief.botId)?.name ?? "";
  }
  for (const r of data.rules) rename(r);
  for (const q of data.attentions) if (q.rule) rename(q.rule);
  const ended = new Set(data.works.filter(w => w.state === "ended").map(w => w.id));
  retireAttentions(l, q => q.workId !== undefined && ended.has(q.workId), "事项已结束");
  data.routines = normalizeRoutines(data.routines);
  for (const w of data.works)
    w.cwd ??= data.assignments.find((a) => a.id === w.assignmentId)?.brief.cwd ?? workspaceOf(w.ownerBotId);
}
