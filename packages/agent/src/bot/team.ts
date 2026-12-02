import type { Bot, BotTeam } from "../protocol.ts";

export const TEAM_NAME_MAX_LENGTH = 60;
export const BOT_RELAY_DEFAULT_MAX_HOPS = 6;
export const BOT_RELAY_DEFAULT_WINDOW_MS = 60_000;
export const BOT_RELAY_DEFAULT_PAIR_LIMIT = 8;
export const BOT_RELAY_DEFAULT_DUPLICATE_MS = 10_000;
export const BOT_RELAY_LOG_MAX_ENTRIES = 128;

export type BotRelayLimits = {
  maxHops: number;
  windowMs: number;
  pairLimit: number;
  duplicateMs: number;
};

export const DEFAULT_BOT_RELAY_LIMITS: BotRelayLimits = {
  maxHops: BOT_RELAY_DEFAULT_MAX_HOPS,
  windowMs: BOT_RELAY_DEFAULT_WINDOW_MS,
  pairLimit: BOT_RELAY_DEFAULT_PAIR_LIMIT,
  duplicateMs: BOT_RELAY_DEFAULT_DUPLICATE_MS,
};

export type BotRelayContext = {
  rootId: string;
  hop: number;
  maxHops: number;
  fromBotId: string;
  fromBotName: string;
  teamId?: string;
  teamName?: string;
};

export type BotRelayRecord = {
  at: number;
  rootId: string;
  fromBotId: string;
  toBotId: string;
  textHash: string;
};

export type BotTeamDraft = {
  id?: string;
  name: string;
  memberBotIds: string[];
};

export type BotMessageAccess =
  | { via: "team"; team: BotTeam; sharedTeams: BotTeam[] }
  | { via: "supervisor" };

export type BotCollaborator = {
  id: string;
  name: string;
  relation: "team" | "supervisor" | "both";
  teams: { id: string; name: string }[];
  duty?: string;
};

function normalizeTeamName(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("团队名称无效");
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("团队名称不能为空");
  if (Array.from(trimmed).length > TEAM_NAME_MAX_LENGTH) {
    throw new Error(`团队名称不能超过 ${TEAM_NAME_MAX_LENGTH} 个字`);
  }
  return trimmed;
}

function normalizeMemberBotIds(
  raw: unknown,
  bots: readonly Bot[],
  knownRemoteBotIds?: ReadonlySet<string>,
): string[] {
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string")) {
    throw new Error("团队成员名单无效");
  }
  const byId = new Map(bots.map((b) => [b.id, b]));
  const result: string[] = [];
  const seen = new Set<string>();
  for (const rawId of raw) {
    const id = rawId.trim();
    if (!id) throw new Error("团队成员 Bot 编号无效");
    if (seen.has(id)) continue;
    const target = byId.get(id);
    if (!target) {
      if (knownRemoteBotIds?.has(id)) {
        seen.add(id);
        result.push(id);
        continue;
      }
      throw new Error("所选团队成员 Bot 不存在");
    }
    if (target.share?.role === "guest") {
      throw new Error(`「${target.name}」是他人共享的 Bot，不能加入本机团队`);
    }
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** Create or update an independent named Bot team with full invariant validation. */
export function upsertBotTeam(
  teams: BotTeam[],
  input: BotTeamDraft,
  bots: readonly Bot[],
  knownRemoteBotIds?: ReadonlySet<string>,
  now = Date.now(),
  generateId: () => string = () => `team-${now}`,
): BotTeam {
  const name = normalizeTeamName(input.name);
  const rawId = input.id !== undefined ? input.id.trim() : "";
  if (input.id !== undefined && !rawId) throw new Error("团队编号无效");
  const existingIndex = rawId ? teams.findIndex((t) => t.id === rawId) : -1;
  const existing = existingIndex >= 0 ? teams[existingIndex] : undefined;
  const duplicate = teams.find(
    (t) => t.id !== existing?.id && t.name.trim().toLowerCase() === name.toLowerCase(),
  );
  if (duplicate) throw new Error(`团队「${name}」已存在`);
  const memberBotIds = normalizeMemberBotIds(input.memberBotIds, bots, knownRemoteBotIds);
  const next: BotTeam = {
    id: existing?.id ?? (rawId || generateId()),
    name,
    memberBotIds,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  if (existingIndex >= 0) teams[existingIndex] = next;
  else teams.push(next);
  return next;
}

/** Remove an independent team by ID; returns true if removed. */
export function deleteBotTeam(teams: BotTeam[], teamId: string): boolean {
  const idx = teams.findIndex((t) => t.id === teamId);
  if (idx < 0) return false;
  teams.splice(idx, 1);
  return true;
}

/** Remove a deleted Bot from every team while keeping the named teams intact. */
export function removeBotFromTeams(teams: BotTeam[] | undefined, botId: string, now = Date.now()): boolean {
  if (!teams?.length) return false;
  let modified = false;
  for (const team of teams) {
    if (team.memberBotIds.includes(botId)) {
      team.memberBotIds = team.memberBotIds.filter((id) => id !== botId);
      team.updatedAt = now;
      modified = true;
    }
  }
  return modified;
}

/** Update team membership references when a local Bot is promoted to a new migratable ID. */
export function replaceBotInTeams(teams: BotTeam[] | undefined, oldBotId: string, newBotId: string): boolean {
  if (!teams?.length || oldBotId === newBotId) return false;
  let modified = false;
  for (const team of teams) {
    if (team.memberBotIds.includes(oldBotId)) {
      team.memberBotIds = [...new Set(team.memberBotIds.map((id) => (id === oldBotId ? newBotId : id)))];
      modified = true;
    }
  }
  return modified;
}

/** Normalize persisted teams on startup, pruning invalid/deleted/guest member IDs and duplicate teams. */
export function migrateBotTeams(
  rawTeams: readonly BotTeam[] | undefined,
  bots: readonly Bot[],
  knownRemoteBotIds?: ReadonlySet<string>,
): BotTeam[] {
  if (!Array.isArray(rawTeams)) return [];
  const validBotIds = new Set(bots.filter((b) => b.share?.role !== "guest").map((b) => b.id));
  if (knownRemoteBotIds) {
    for (const id of knownRemoteBotIds) validBotIds.add(id);
  }
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const result: BotTeam[] = [];
  for (const entry of rawTeams) {
    if (!entry || typeof entry.id !== "string" || !entry.id.trim()) continue;
    if (typeof entry.name !== "string" || !entry.name.trim()) continue;
    const id = entry.id.trim();
    const name = Array.from(entry.name.trim()).slice(0, TEAM_NAME_MAX_LENGTH).join("");
    const nameKey = name.toLowerCase();
    if (seenIds.has(id) || seenNames.has(nameKey)) continue;
    const memberList: string[] = Array.isArray(entry.memberBotIds)
      ? (entry.memberBotIds as unknown[]).filter((m): m is string => typeof m === "string" && validBotIds.has(m))
      : [];
    const members = [...new Set(memberList)];
    const createdAt = typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now();
    const updatedAt = typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : createdAt;
    seenIds.add(id);
    seenNames.add(nameKey);
    result.push({ id, name, memberBotIds: members, createdAt, updatedAt });
  }
  return result;
}

export function teamsOfBot(teams: readonly BotTeam[] | undefined, botId: string): BotTeam[] {
  return (teams ?? []).filter((t) => t.memberBotIds.includes(botId));
}

/**
 * Authorize cross-bot messaging between sender and target:
 * - Same team members can message each other symmetrically (bi-directional).
 * - A supervisor can message its assigned members (coexists without conflict).
 * - Non-team and non-supervisor pairs are rejected.
 */
export function resolveBotMessageAccess(
  bots: readonly Bot[],
  teams: readonly BotTeam[] | undefined,
  senderId: string,
  targetId: string,
  teamId?: string,
): BotMessageAccess {
  if (!targetId.trim()) throw new Error("目标 Bot 编号不能为空");
  if (senderId === targetId) throw new Error("不能给自己发送协作消息");
  const sender = bots.find((b) => b.id === senderId);
  if (!sender) throw new Error("发送方 Bot 不存在");
  if (sender.share?.role === "guest") throw new Error("共享访客 Bot 不能发起跨 Bot 协作消息");
  const target = bots.find((b) => b.id === targetId);
  if (!target) throw new Error(`找不到目标 Bot（${targetId}）`);
  if (target.share?.role === "guest") throw new Error(`「${target.name}」是共享访客 Bot，不能接收跨 Bot 协作消息`);

  const allTeams = teams ?? [];
  const sharedTeams = allTeams.filter(
    (t) => t.memberBotIds.includes(sender.id) && t.memberBotIds.includes(target.id),
  );

  if (teamId?.trim()) {
    const requested = sharedTeams.find((t) => t.id === teamId.trim());
    if (!requested) {
      throw new Error(`无法发送：你与「${target.name}」不在指定团队中`);
    }
    return { via: "team", team: requested, sharedTeams };
  }

  if (sharedTeams.length > 0) {
    return { via: "team", team: sharedTeams[0]!, sharedTeams };
  }

  if (sender.supervisor === true && (sender.memberBotIds ?? []).includes(target.id)) {
    return { via: "supervisor" };
  }

  throw new Error(`无权向「${target.name}」发送消息：仅支持向同团队成员或所管辖成员发消息`);
}

function dutyPreview(instructions?: string): string | undefined {
  const text = instructions?.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  const chars = Array.from(text);
  return chars.length > 80 ? `${chars.slice(0, 80).join("")}…` : text;
}

/** Enumerate all Bots that `botId` is currently authorized to message via team membership or supervisor role. */
export function listBotCollaborators(
  bots: readonly Bot[],
  teams: readonly BotTeam[] | undefined,
  botId: string,
): BotCollaborator[] {
  const self = bots.find((b) => b.id === botId);
  if (!self || self.share?.role === "guest") return [];
  const byId = new Map(bots.map((b) => [b.id, b]));
  const supervised = new Set(self.supervisor === true ? (self.memberBotIds ?? []) : []);
  const teamPeers = new Map<string, { id: string; name: string }[]>();

  for (const team of teams ?? []) {
    if (!team.memberBotIds.includes(botId)) continue;
    for (const memberId of team.memberBotIds) {
      if (memberId === botId) continue;
      let list = teamPeers.get(memberId);
      if (!list) {
        list = [];
        teamPeers.set(memberId, list);
      }
      list.push({ id: team.id, name: team.name });
    }
  }

  const candidateIds = new Set<string>([...teamPeers.keys(), ...supervised]);
  const result: BotCollaborator[] = [];
  for (const id of candidateIds) {
    if (id === botId) continue;
    const target = byId.get(id);
    if (!target || target.share?.role === "guest") continue;
    const shared = teamPeers.get(id) ?? [];
    const isSupervised = supervised.has(id);
    const relation: BotCollaborator["relation"] =
      shared.length > 0 && isSupervised ? "both" : shared.length > 0 ? "team" : "supervisor";
    const duty = dutyPreview(target.instructions);
    result.push({
      id: target.id,
      name: target.name,
      relation,
      teams: shared,
      ...(duty ? { duty } : {}),
    });
  }
  return result;
}

export function botRelayTextHash(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim().toLowerCase();
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/**
 * Multi-layer anti-loop guard for cross-bot messaging:
 * 1. Causal hop limit (`hop <= maxHops`).
 * 2. Duplicate identical message suppression within the same relay chain or short window.
 * 3. Pairwise sliding-window rate limit for both directions between two Bots.
 */
export function evaluateBotRelayGuard(params: {
  relayLog: readonly BotRelayRecord[] | undefined;
  activeRelay?: BotRelayContext;
  senderId: string;
  targetId: string;
  targetName: string;
  text: string;
  taskId: string;
  now: number;
  limits?: Partial<BotRelayLimits>;
}): { rootId: string; hop: number; maxHops: number; nextLog: BotRelayRecord[] } {
  const limits: BotRelayLimits = { ...DEFAULT_BOT_RELAY_LIMITS, ...params.limits };
  const maxHops = params.activeRelay?.maxHops ?? limits.maxHops;
  const rootId = params.activeRelay?.rootId ?? `relay:${params.taskId}`;
  const hop = params.activeRelay ? params.activeRelay.hop + 1 : 1;

  if (hop > maxHops) {
    throw new Error(
      `已达到 Bot 协作连续转发上限（${maxHops} 轮），为防止互发死循环已停止发送；请向用户汇报当前结论或直接结束本轮`,
    );
  }

  const cutoff = params.now - limits.windowMs;
  const recent = (params.relayLog ?? []).filter((entry) => entry.at >= cutoff);
  const hash = botRelayTextHash(params.text);

  const duplicate = recent.find(
    (entry) =>
      entry.fromBotId === params.senderId &&
      entry.toBotId === params.targetId &&
      entry.textHash === hash &&
      (entry.rootId === rootId || params.now - entry.at < limits.duplicateMs),
  );
  if (duplicate) {
    throw new Error(`刚刚已向「${params.targetName}」发送过相同内容，为避免重复互发已拦截`);
  }

  const pairCount = recent.filter(
    (entry) =>
      (entry.fromBotId === params.senderId && entry.toBotId === params.targetId) ||
      (entry.fromBotId === params.targetId && entry.toBotId === params.senderId),
  ).length;
  if (pairCount >= limits.pairLimit) {
    throw new Error(`与「${params.targetName}」在短时间内互发消息过于频繁，已触发防循环保护，请暂停互发并向用户汇报`);
  }

  const nextLog = [
    ...recent,
    { at: params.now, rootId, fromBotId: params.senderId, toBotId: params.targetId, textHash: hash },
  ].slice(-BOT_RELAY_LOG_MAX_ENTRIES);

  return { rootId, hop, maxHops, nextLog };
}
