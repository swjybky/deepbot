import { computed, signal } from "nsh";
import type { ChatFile, ChatImage, MessageWorkRole } from "../../../../packages/agent/src/protocol";
import { guestViewerOwnsAttention, isViewerMessage } from "../../../../packages/agent/src/wire-values";
import type { AvatarMood } from "../components/BotAvatar";
import { resolveBotAvatarMood } from "../avatar/bloub-mood";
import {
  avatarStyleOf,
  DEFAULT_BLOUB_COLOR,
  DEFAULT_BLOUB_SHAPE,
  resolveBloubShape,
  type AvatarShapeId,
  type AvatarStyleId,
  type BloubExpressionId,
  type BloubMaterialId,
  type BloubViewId,
} from "../theme/avatar";
import type { Bot, ChatMessage } from "./types";
import {
  command,
  requestId,
  rtAccount,
  rtAttentionPlaceholders,
  rtAttentions,
  rtBots,
  rtChatActivity,
  rtErrors,
  rtHosts,
  rtLocalHost,
  rtMessagesByThread,
  rtRoutines,
  rtTyping,
  rtWorks,
  runtime,
  type Attention,
  type AttentionPlaceholder,
  type BotTeam,
  type Message,
  type RuntimeBot,
  type Work,
} from "./runtime";
import { threadOlderMessages } from "./history";
import { clientRequestId, pendingSendsForThread, rowKeyForMessage, sendSeqForMessage } from "./pending-sends";
import { showsDeviceBots } from "./preferences";
import { formatRoutineTime } from "./routine-time";
import { routineDisplay } from "./routine-display";
import { unseenDoneWorkIds } from "./work-seen";

/** Empty connection placeholder contains no fabricated conversation or execution state. */
const placeholder: Bot = { id: "", name: "DeepBot", shape: DEFAULT_BLOUB_SHAPE, color: DEFAULT_BLOUB_COLOR, tasks: [] };
function singleLinePreview(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
function sameStrings(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function sameImages(a?: readonly ChatImage[], b?: readonly ChatImage[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.name !== y.name || x.mimeType !== y.mimeType) return false;
  }
  return true;
}
function sameFiles(a?: readonly ChatFile[], b?: readonly ChatFile[]): boolean {
  return a === b || !!(a && b && a.length === b.length && a.every((file, i) =>
    file.id === b[i]?.id && file.name === b[i].name && file.size === b[i].size));
}
function sameCollaboration(a?: Message["collaboration"], b?: Message["collaboration"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.fromBotId === b.fromBotId &&
    a.fromBotName === b.fromBotName &&
    a.toBotId === b.toBotId &&
    a.toBotName === b.toBotName &&
    a.via === b.via &&
    a.hop === b.hop &&
    a.teamId === b.teamId &&
    a.teamName === b.teamName
  );
}
function sameRawMessage(a: Message, b: Message): boolean {
  return (
    a.id === b.id &&
    a.threadId === b.threadId &&
    a.author.kind === b.author.kind &&
    a.author.id === b.author.id &&
    (a.author.kind !== "person" || (b.author.kind === "person" && a.author.name === b.author.name)) &&
    a.kind === b.kind &&
    a.text === b.text &&
    a.createdAt === b.createdAt &&
    a.requestId === b.requestId &&
    a.replyTo === b.replyTo &&
    a.replyText === b.replyText &&
    a.workId === b.workId &&
    a.workTitle === b.workTitle &&
    a.workRole === b.workRole &&
    a.attentionId === b.attentionId &&
    sameStrings(a.reactions, b.reactions) &&
    sameImages(a.images, b.images) &&
    sameFiles(a.files, b.files) &&
    sameCollaboration(a.collaboration, b.collaboration)
  );
}
function sameChatMessage(a: ChatMessage, b: ChatMessage): boolean {
  return (
    a.id === b.id &&
    a.role === b.role &&
    a.authorName === b.authorName &&
    a.text === b.text &&
    a.requestId === b.requestId &&
    a.createdAt === b.createdAt &&
    a.workId === b.workId &&
    a.resultWorkId === b.resultWorkId &&
    a.workTitle === b.workTitle &&
    a.workRole === b.workRole &&
    a.attentionId === b.attentionId &&
    a.replyTo === b.replyTo &&
    a.replyText === b.replyText &&
    sameStrings(a.reactions, b.reactions) &&
    sameImages(a.images, b.images) &&
    sameFiles(a.files, b.files)
  );
}
function workDisplayTitle(work: Pick<Work, "title" | "goal">): string {
  return work.title.trim() || work.goal.trim().slice(0, 40);
}
function messageReplyText(message: Message, threadById: ReadonlyMap<string, Message>): string | undefined {
  if (message.replyText?.trim()) return singleLinePreview(message.replyText);
  if (!message.replyTo) return undefined;
  const target = threadById.get(message.replyTo);
  if (!target) return undefined;
  return singleLinePreview(target.text) || target.files?.[0]?.name || (target.images?.length ? "图片" : undefined);
}
function buildChatMessage(
  m: Message,
  workTitle: string | undefined,
  workRole: MessageWorkRole | undefined,
  replyText: string | undefined,
  guestAccountId?: string,
  threadBotId?: string,
): ChatMessage {
  const collab = m.collaboration;
  const isPeerBot = !!collab && collab.fromBotId !== threadBotId;
  const role = isPeerBot
    ? "participant"
    : m.author.kind !== "person"
      ? "assistant"
      : isViewerMessage(m.author, guestAccountId)
        ? "user"
        : "participant";
  const authorName = isPeerBot
    ? collab.teamName
      ? `${collab.fromBotName} · ${collab.teamName}`
      : `${collab.fromBotName} · 主管`
    : role === "participant" && m.author.kind === "person"
      ? m.author.name || "另一位参与者"
      : undefined;
  return {
    id: m.id, role, kind: "text", text: m.text,
    ...(authorName ? { authorName } : {}),
    requestId: clientRequestId(m), createdAt: m.createdAt,
    ...(m.workId !== undefined && guestAccountId === undefined ? { workId: m.workId } : {}),
    ...(m.workId !== undefined && m.kind === "result" ? { resultWorkId: m.workId } : {}),
    ...(workTitle?.trim() ? { workTitle } : {}),
    ...(workTitle?.trim() && workRole ? { workRole } : {}),
    ...(m.attentionId === undefined ? {} : { attentionId: m.attentionId }),
    ...(m.replyTo === undefined ? {} : { replyTo: m.replyTo }),
    ...(replyText ? { replyText } : {}),
    ...(m.reactions === undefined ? {} : { reactions: m.reactions }),
    ...(m.images === undefined ? {} : { images: m.images }),
    ...(m.files === undefined ? {} : { files: m.files }),
  };
}
export const shapeOf = (shape: string, seed?: string): AvatarShapeId => resolveBloubShape(shape, seed);
const workById = computed(() => {
  const map = new Map<string, Work>();
  for (const work of rtWorks()) map.set(work.id, work);
  return map;
});
const routinesByBot = computed(() => {
  const routines = rtRoutines();
  const works = workById();
  const map = new Map<string, Bot["tasks"]>();
  for (const r of routines) {
    // Keep "Upcoming" focused on active and manually paused routines; settled one-shots stay in Manage Routines & Work Detail.
    if (r.settlement) continue;
    let list = map.get(r.botId);
    if (!list) {
      list = [];
      map.set(r.botId, list);
    }
    const info = routineDisplay(r, works, "upcoming");
    list.push({
      id: r.id,
      name: r.name,
      enabled: r.enabled,
      schedule: r.trigger.kind === "schedule" ? formatRoutineTime(r.trigger.nextRunAt) : info.description,
      description: info.description,
      triggerKind: r.trigger.kind,
      canToggle: info.canToggle,
      ...(r.trigger.kind === "work_done" ? { workId: r.trigger.workId } : {}),
    });
  }
  return map;
});
const emptyTasks: Bot["tasks"] = [];
function samePreview(a?: Bot["preview"], b?: Bot["preview"]): boolean {
  return a === b || Boolean(a && b && a.text === b.text && a.time === b.time);
}
function sameBot(a: Bot, b: Bot): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.shape === b.shape &&
    a.avatarStyle === b.avatarStyle &&
    a.avatarExpression === b.avatarExpression &&
    a.avatarMaterial === b.avatarMaterial &&
    a.avatarView === b.avatarView &&
    a.avatarImage === b.avatarImage &&
    a.color === b.color &&
    a.pinned === b.pinned &&
    a.pinnedAt === b.pinnedAt &&
    a.hidden === b.hidden &&
    a.createdAt === b.createdAt &&
    a.lastReplyAt === b.lastReplyAt &&
    a.readAt === b.readAt &&
    a.markedUnread === b.markedUnread &&
    a.unreadCount === b.unreadCount &&
    samePreview(a.preview, b.preview) &&
    a.supervisor === b.supervisor &&
    sameStrings(a.memberBotIds, b.memberBotIds) &&
    a.threadId === b.threadId &&
    a.hostLabel === b.hostLabel &&
    a.isRemote === b.isRemote &&
    a.ownershipStatus === b.ownershipStatus &&
    a.migratable === b.migratable &&
    a.readOnlyReason === b.readOnlyReason &&
    a.share === b.share &&
    a.tasks === b.tasks
  );
}
function readOnlyReasonOf(rtBot: RuntimeBot, localHostId: string | undefined, reconnecting: boolean): string | undefined {
  const isRemote = Boolean(rtBot.homeHostId && localHostId && rtBot.homeHostId !== localHostId);
  switch (rtBot.ownershipStatus) {
    case "remote_offline":
      return reconnecting ? "本机正在自动重连协调服务，暂时只能查看已同步记录" : "所属电脑当前离线，仅可只读查看已同步记录";
    case "offline_unverified":
      return "尚未向协调服务核验权威归属，当前仅可只读查看；联网后请点击「重新核验」";
    case "frozen_migrating":
      return "正在确认 Bot 的所属电脑，暂时只能查看记录";
    case "fenced_out":
      return isRemote ? "此 Bot 在其他电脑运行，本机记录已封存" : "此 Bot 的本机记录已封存";
    case "promoted_superseded":
      return "此 Bot 的旧副本已封存";
    default:
      return undefined;
  }
}

let prevBotsById = new Map<string, Bot>();
let prevBotsList: Bot[] = [];
export const bots = computed<Bot[]>(() => {
  const rawBots = rtBots();
  const routines = routinesByBot();
  const hostMap = new Map((rtHosts() ?? []).map((h) => [h.hostId, h.label]));
  const localHost = rtLocalHost();
  const localHostId = localHost?.hostId;
  const reconnecting = rtAccount()?.reconnecting === true;
  const nextList: Bot[] = [];
  const nextById = new Map<string, Bot>();
  for (const bot of rawBots) {
    if (!(bot.share?.role === "guest" || !bot.homeHostId || bot.homeHostId === localHostId || showsDeviceBots(bot.homeHostId))) continue;
    const isRemote = Boolean(bot.homeHostId && localHostId && bot.homeHostId !== localHostId);
    const homeHostLabel = bot.homeHostId ? hostMap.get(bot.homeHostId) : undefined;
    const guest = bot.share?.role === "guest" ? bot.share : undefined;
    const hostLabel = guest?.hostLabel ?? homeHostLabel ?? (isRemote ? undefined : localHost?.label);
    const readOnlyReason = readOnlyReasonOf(bot, localHostId, reconnecting);
    const candidate: Bot = {
      ...bot,
      shape: shapeOf(bot.shape, bot.id),
      avatarStyle: avatarStyleOf(bot.avatarStyle),
      ...(bot.avatarExpression ? { avatarExpression: bot.avatarExpression } : {}),
      ...(bot.avatarMaterial ? { avatarMaterial: bot.avatarMaterial } : {}),
      ...(bot.avatarView ? { avatarView: bot.avatarView } : {}),
      ...(bot.avatarImage ? { avatarImage: bot.avatarImage } : {}),
      ...(hostLabel ? { hostLabel } : {}),
      isRemote,
      ...(bot.ownershipStatus ? { ownershipStatus: bot.ownershipStatus } : {}),
      ...(bot.migratable !== undefined ? { migratable: bot.migratable } : {}),
      ...(readOnlyReason ? { readOnlyReason } : {}),
      tasks: routines.get(bot.id) ?? emptyTasks,
    };
    const prev = prevBotsById.get(bot.id);
    const stable = prev && sameBot(prev, candidate) ? prev : candidate;
    nextList.push(stable);
    nextById.set(bot.id, stable);
  }
  prevBotsById = nextById;
  if (nextList.length === prevBotsList.length && nextList.every((b, i) => b === prevBotsList[i])) {
    return prevBotsList;
  }
  prevBotsList = nextList;
  return nextList;
});

export function accountLogin(input: { coordinatorUrl: string; email: string; password: string; inviteCode?: string; deviceLabel?: string }) {
  return command({ type: "account.login", ...input });
}
export function accountLogout() { return command({ type: "account.logout" }); }
export function hostRename(hostId: string, label: string) { return command({ type: "host.rename", hostId, label }); }
export function reverifyBot(botId?: string) { return command({ type: "bot.reverify", ...(botId ? { botId } : {}) }); }
/** Sidebar order: pinned (oldest pin first), then the rest by the owner's latest Bot reply, hidden Bots folded at the bottom. */
// A remote message window follows the open chat, so message times loaded for viewing never order the sidebar.
const activityAt = (bot: Bot) => Math.max(bot.createdAt ?? 0, bot.lastReplyAt ?? 0);
const byActivity = (a: Bot, b: Bot) => activityAt(b) - activityAt(a);
export const pinnedBots = computed(() => bots().filter((b) => b.pinned).sort((a, b) => (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0)));
export const otherBots = computed(() => bots().filter((b) => !b.pinned && !b.hidden).sort(byActivity));
export const hiddenBots = computed(() => bots().filter((b) => !b.pinned && b.hidden).sort(byActivity));
export const currentBotId = signal("xiaocai");
export const currentBot = computed<Bot>(() => bots().find((b) => b.id === currentBotId()) ?? [...pinnedBots(), ...otherBots(), ...hiddenBots()][0] ?? placeholder);
export const currentRuntimeBot = computed(() => rtBots().find((b) => b.id === currentBot().id));
let prevOwnerIdentity: { hostId: string; botId: string; epoch: number } = { hostId: "", botId: "", epoch: 0 };
export const currentBotOwner = computed(() => {
  const bot = currentRuntimeBot();
  const hostId = bot?.homeHostId || rtLocalHost()?.hostId || "";
  const botId = bot?.id ?? currentBot().id;
  const epoch = bot?.ownerEpoch ?? 0;
  if (prevOwnerIdentity.hostId === hostId && prevOwnerIdentity.botId === botId && prevOwnerIdentity.epoch === epoch) {
    return prevOwnerIdentity;
  }
  prevOwnerIdentity = { hostId, botId, epoch };
  return prevOwnerIdentity;
});
const currentThreadId = computed(() => currentBot().threadId ?? "");
const currentSelectedBotId = computed(() => currentBot().id);
const currentGuestAccountId = computed(() => currentBot().share?.role === "guest" ? (rtAccount()?.accountId ?? "") : undefined);
export const accentColor = computed(() => currentBot().color);
export const currentWorks = computed(() => {
  const tid = currentThreadId();
  return tid ? rtWorks().filter((w) => w.threadId === tid) : [];
});
let prevAttentionsThread = "";
let prevAttentionsList: readonly Attention[] = [];
const currentAttentions = computed(() => {
  const tid = currentThreadId();
  if (tid !== prevAttentionsThread) {
    prevAttentionsThread = tid;
    prevAttentionsList = [];
  }
  const next = tid ? rtAttentions().filter((a) => a.threadId === tid) : [];
  if (
    next.length === prevAttentionsList.length &&
    next.every((a, i) => a === prevAttentionsList[i] || (
      a.id === prevAttentionsList[i]!.id &&
      a.state === prevAttentionsList[i]!.state &&
      a.value === prevAttentionsList[i]!.value &&
      a.replyPending === prevAttentionsList[i]!.replyPending &&
      a.question === prevAttentionsList[i]!.question &&
      (a.remoteRequest === prevAttentionsList[i]!.remoteRequest ||
        JSON.stringify(a.remoteRequest) === JSON.stringify(prevAttentionsList[i]!.remoteRequest)) &&
      (a.answeredVia === prevAttentionsList[i]!.answeredVia ||
        JSON.stringify(a.answeredVia) === JSON.stringify(prevAttentionsList[i]!.answeredVia))
    ))
  ) {
    return prevAttentionsList;
  }
  prevAttentionsList = next;
  return next;
});
export function lastLine(bot: Bot) {
  const list = bot.threadId ? rtMessagesByThread().get(bot.threadId) : undefined;
  const last = list?.length ? list[list.length - 1] : undefined;
  if (last && (!bot.preview || bot.preview.time <= last.createdAt)) {
    return last.text || last.files?.[0]?.name || (last.images?.length ? "图片" : "");
  }
  return bot.preview?.text || "打个招呼，或交代一件事";
}

export function botDutySummary(bot: { instructions?: string }): string | undefined {
  const text = bot.instructions?.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  const characters = Array.from(text);
  return characters.length > 120 ? `${characters.slice(0, 120).join("")}…` : text;
}

export function supervisorOfBot(list: readonly RuntimeBot[], botId: string): RuntimeBot | undefined {
  return list.find((bot) => bot.supervisor === true && bot.memberBotIds?.includes(botId));
}

export function supervisorCandidates(list: readonly RuntimeBot[], supervisorId: string): RuntimeBot[] {
  const assignedElsewhere = new Set(list.filter((bot) => bot.supervisor === true && bot.id !== supervisorId)
    .flatMap((bot) => bot.memberBotIds ?? []));
  return list.filter((bot) => bot.id !== supervisorId && bot.supervisor !== true && !assignedElsewhere.has(bot.id));
}

export const teams = computed<BotTeam[]>(() =>
  [...(runtime().teams ?? [])].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
);

export function teamCandidates(list: readonly RuntimeBot[]): RuntimeBot[] {
  return list.filter((bot) => bot.share?.role !== "guest");
}

export function teamsOfBot(list: readonly BotTeam[], botId: string): BotTeam[] {
  return list.filter((team) => team.memberBotIds.includes(botId));
}

export function upsertTeam(input: { id?: string; name: string; memberBotIds: string[] }): string | undefined {
  const name = input.name.trim();
  if (!name) return undefined;
  return command({
    type: "team.upsert",
    team: {
      ...(input.id ? { id: input.id } : {}),
      name,
      memberBotIds: input.memberBotIds,
    },
  });
}

export function deleteTeam(teamId: string): string | undefined {
  if (!teamId.trim()) return undefined;
  return command({ type: "team.delete", teamId });
}
export function createBot(input: {
  name: string;
  shape: AvatarShapeId;
  color: string;
  avatarStyle?: AvatarStyleId;
  avatarExpression?: BloubExpressionId;
  avatarMaterial?: BloubMaterialId;
  avatarView?: BloubViewId;
  avatarImage?: string;
  instructions?: string;
  modelConfigId?: string;
  agentConfig?: import("../../../../packages/agent/src/protocol").BotAgentConfig | null;
  thinkingLevel?: import("../../../../packages/agent/src/protocol").ExecutorSettings["thinkingLevel"] | null;
}) {
  const id = `bot-${requestId()}`;
  command({ type: "bot.upsert", bot: { ...input, id } });
  currentBotId.set(id);
  return id;
}
/** Sidebar actions re-send the Bot's current name so `bot.upsert` stays a whole-Bot update. */
function updateBot(id: string, patch: { name?: string; pinned?: boolean; hidden?: boolean; supervisor?: boolean; memberBotIds?: string[] }): string | undefined {
  const bot = runtime().bots.find((b) => b.id === id);
  if (bot && bot.share?.role !== "guest") return command({ type: "bot.upsert", bot: { id, name: bot.name, ...patch } });
  return undefined;
}
export function setBotSupervisor(id: string, supervisor: boolean): string | undefined { return updateBot(id, { supervisor }); }
export function setSupervisorMembers(id: string, memberBotIds: string[]): string | undefined {
  return updateBot(id, { supervisor: true, memberBotIds });
}
export function setBotPinned(id: string, pinned: boolean) { updateBot(id, pinned ? { pinned, hidden: false } : { pinned }); }
export function setBotHidden(id: string, hidden: boolean) { updateBot(id, hidden ? { hidden, pinned: false } : { hidden }); }
export function renameBot(id: string, name: string) { if (name.trim()) updateBot(id, { name: name.trim() }); }
export function deleteBot(id: string) { command({ type: "bot.delete", botId: id }); }
export function setTaskEnabled(botId: string, taskId: string, enabled: boolean) {
  const state = runtime();
  const routine = state.routines.find((r) => r.id === taskId && r.botId === botId);
  if (!routine) return;
  if (routine.trigger.kind === "schedule") {
    const nextRunAt =
      enabled && routine.trigger.nextRunAt < Date.now()
        ? Date.now() + (routine.trigger.intervalMs ?? 60000)
        : routine.trigger.nextRunAt;
    command({
      type: "routine.upsert",
      routine: { ...routine, enabled, trigger: { ...routine.trigger, nextRunAt } },
      updateOnly: true,
    });
    return;
  }
  const targetWorkId = routine.trigger.workId;
  if (enabled) {
    const upstream = state.works.find((w) => w.id === targetWorkId && w.ownerBotId === botId);
    if (!upstream || upstream.state !== "open") return;
  }
  command({ type: "routine.upsert", routine: { ...routine, enabled }, updateOnly: true });
}

let prevLiveThread = "";
let prevLiveById = new Map<string, Message>();
let prevLiveArray: readonly Message[] = [];
const currentLiveMessages = computed<readonly Message[]>(() => {
  const tid = currentThreadId();
  if (tid !== prevLiveThread) {
    prevLiveThread = tid;
    prevLiveById = new Map();
    prevLiveArray = [];
  }
  if (!tid) return prevLiveArray;
  const source = rtMessagesByThread().get(tid);
  if (!source?.length) {
    if (prevLiveArray.length === 0) return prevLiveArray;
    prevLiveById = new Map();
    prevLiveArray = [];
    return prevLiveArray;
  }
  const nextList: Message[] = [];
  const nextById = new Map<string, Message>();
  for (const m of source) {
    const prev = prevLiveById.get(m.id);
    const stable = prev && sameRawMessage(prev, m) ? prev : m;
    nextList.push(stable);
    nextById.set(m.id, stable);
  }
  prevLiveById = nextById;
  if (nextList.length === prevLiveArray.length && nextList.every((m, i) => m === prevLiveArray[i])) {
    return prevLiveArray;
  }
  prevLiveArray = nextList;
  return nextList;
});

let prevTitlesThread = "";
let prevWorkTitles: ReadonlyMap<string, string> = new Map();
const currentWorkTitles = computed<ReadonlyMap<string, string>>(() => {
  const tid = currentThreadId();
  if (tid !== prevTitlesThread) {
    prevTitlesThread = tid;
    prevWorkTitles = new Map();
  }
  const next = new Map<string, string>();
  if (tid) {
    for (const work of rtWorks()) {
      if (work.threadId !== tid) continue;
      const title = workDisplayTitle(work);
      if (title) next.set(`${work.ownerBotId}:${work.id}`, title);
    }
  }
  if (next.size === prevWorkTitles.size) {
    let same = true;
    for (const [k, v] of next) {
      if (prevWorkTitles.get(k) !== v) {
        same = false;
        break;
      }
    }
    if (same) return prevWorkTitles;
  }
  prevWorkTitles = next;
  return next;
});

function mergeRawThreadMessages(older: readonly Message[], live: readonly Message[]): readonly Message[] {
  if (!older.length) return live;
  const liveIds = new Set(live.map((m) => m.id));
  const prefix = older.filter((m) => !liveIds.has(m.id));
  return prefix.length ? [...prefix, ...live] : live;
}

let prevChatThread = "";
let prevChatById = new Map<string, ChatMessage>();
let prevChatArray: ChatMessage[] = [];
export const currentMessages = computed<ChatMessage[]>(() => {
  const tid = currentThreadId();
  if (tid !== prevChatThread) {
    prevChatThread = tid;
    prevChatById = new Map();
    prevChatArray = [];
  }
  if (!tid) return prevChatArray;
  const older = threadOlderMessages(tid);
  const live = currentLiveMessages();
  const raw = mergeRawThreadMessages(older, live);
  const titles = currentWorkTitles();
  const guestAccountId = currentGuestAccountId();
  const threadBotId = currentSelectedBotId();
  const byId = new Map<string, Message>();
  for (const m of raw) byId.set(m.id, m);
  const nextList: ChatMessage[] = [];
  const nextById = new Map<string, ChatMessage>();
  for (const m of raw) {
    const workTitle = m.author.kind === "bot" && m.kind !== "ask" && m.kind !== "work"
      ? (m.workTitle?.trim() || (m.workId ? titles.get(`${m.author.id}:${m.workId}`) : undefined))
      : undefined;
    const workRole: MessageWorkRole | undefined = workTitle
      ? (m.workRole ?? (m.kind === "result" ? "delivery" : "receipt"))
      : undefined;
    const candidate = buildChatMessage(m, workTitle, workRole, messageReplyText(m, byId), guestAccountId, threadBotId);
    const prev = prevChatById.get(m.id);
    const stable = prev && sameChatMessage(prev, candidate) ? prev : candidate;
    nextList.push(stable);
    nextById.set(m.id, stable);
  }
  prevChatById = nextById;
  if (nextList.length === prevChatArray.length && nextList.every((m, i) => m === prevChatArray[i])) {
    return prevChatArray;
  }
  prevChatArray = nextList;
  return nextList;
});

type ConversationItem =
  | { id: string; time: number; message: ChatMessage; attention?: undefined; placeholder?: undefined }
  | { id: string; time: number; attention: Attention; message?: undefined; placeholder?: undefined }
  | { id: string; time: number; placeholder: AttentionPlaceholder; message?: undefined; attention?: undefined };
let prevItemsThread = "";
let prevItemsById = new Map<string, ConversationItem>();
let prevItemsArray: ConversationItem[] = [];
/** Messages and question cards in order. Works live in the info panel; the Bot acknowledges them in a message. */
export const conversationItems = computed(() => {
  const tid = currentThreadId();
  if (tid !== prevItemsThread) {
    prevItemsThread = tid;
    prevItemsById = new Map();
    prevItemsArray = [];
  }
  if (!tid) return prevItemsArray;
  const raw = mergeRawThreadMessages(threadOlderMessages(tid), currentLiveMessages());
  const rawById = new Map<string, Message>();
  const persistedRequestIds = new Set<string>();
  const attentionTimes = new Map<string, number>();
  for (const m of raw) {
    rawById.set(m.id, m);
    if (m.requestId) persistedRequestIds.add(m.requestId);
    if (m.attentionId && !attentionTimes.has(m.attentionId)) attentionTimes.set(m.attentionId, m.createdAt);
  }
  type SortableItem = { item: ConversationItem; sortTime: number; sortSeq: number; idx: number };
  const sortable: SortableItem[] = [];
  const nextById = new Map<string, ConversationItem>();
  const confirmedClientTimes: { seq: number; time: number }[] = [];
  for (const message of currentMessages()) {
    const source = rawById.get(message.id);
    if (source && (source.kind === "work" || source.kind === "ask")) continue;
    const id = source ? rowKeyForMessage(source) : `message:${message.id}`;
    const time = source?.createdAt ?? 0;
    const sendSeq = source ? sendSeqForMessage(source) : undefined;
    if (sendSeq !== undefined) confirmedClientTimes.push({ seq: sendSeq, time });
    const prev = prevItemsById.get(id);
    const item = prev && prev.time === time && prev.message === message && prev.attention === undefined
      ? prev
      : { id, time, message };
    sortable.push({ item, sortTime: time, sortSeq: sendSeq ?? 0, idx: sortable.length });
    nextById.set(id, item);
  }
  let prevPendingSortTime = 0;
  for (const pending of pendingSendsForThread(tid)) {
    if (persistedRequestIds.has(pending.persistedRequestId)) continue;
    const id = `send:${pending.clientKey}`;
    const message: ChatMessage = {
      id: `pending-${pending.requestId}`,
      role: "user",
      kind: "text",
      text: pending.text,
      requestId: pending.requestId,
      createdAt: pending.createdAt,
      ...(pending.images.length ? { images: pending.images.map(({ id: imgId, name, mimeType }) => ({ id: imgId, name, mimeType })) } : {}),
      ...(pending.files.length ? { files: pending.files.map(({ id, name, size }) => ({ id, name, size })) } : {}),
      ...(pending.replyTo === undefined ? {} : { replyTo: pending.replyTo }),
      ...(pending.replyText === undefined ? {} : { replyText: pending.replyText }),
      ...(pending.workId === undefined ? {} : { workId: pending.workId }),
      pendingStatus: pending.status,
      ...(pending.error === undefined ? {} : { pendingError: pending.error }),
    };
    const prev = prevItemsById.get(id);
    const item =
      prev &&
      prev.time === pending.createdAt &&
      prev.message &&
      prev.message.pendingStatus === message.pendingStatus &&
      prev.message.pendingError === message.pendingError &&
      sameChatMessage(prev.message, message)
        ? prev
        : { id, time: pending.createdAt, message };
    let earlierConfirmedMax = 0;
    for (const confirmed of confirmedClientTimes) {
      if (confirmed.seq < pending.clientSeq && confirmed.time > earlierConfirmedMax) {
        earlierConfirmedMax = confirmed.time;
      }
    }
    const sortTime = Math.max(pending.createdAt, earlierConfirmedMax, prevPendingSortTime);
    prevPendingSortTime = sortTime;
    sortable.push({ item, sortTime, sortSeq: pending.clientSeq, idx: sortable.length });
    nextById.set(id, item);
  }
  const guestAccountId = currentGuestAccountId();
  for (const attention of currentAttentions()) {
    if (guestAccountId !== undefined && !guestViewerOwnsAttention(guestAccountId, attention)) continue;
    const id = `attention:${attention.id}`;
    const time = attentionTimes.get(attention.id) ?? attention.createdAt;
    const prev = prevItemsById.get(id);
    const item = prev && prev.time === time && prev.attention === attention && prev.message === undefined
      ? prev
      : { id, time, attention };
    sortable.push({ item, sortTime: time, sortSeq: 0, idx: sortable.length });
    nextById.set(id, item);
  }
  if (guestAccountId !== undefined) {
    for (const placeholder of rtAttentionPlaceholders() ?? []) {
      const time = attentionTimes.get(placeholder.id);
      if (time === undefined) continue;
      const id = `held-attention:${placeholder.id}`;
      const prev = prevItemsById.get(id);
      const item = prev?.time === time &&
        prev.placeholder?.id === placeholder.id &&
        prev.placeholder?.state === placeholder.state &&
        prev.placeholder?.resolution === placeholder.resolution &&
        prev.placeholder?.kind === placeholder.kind &&
        prev.placeholder?.requestedByName === placeholder.requestedByName
        ? prev : { id, time, placeholder };
      sortable.push({ item, sortTime: time, sortSeq: 0, idx: sortable.length });
      nextById.set(id, item);
    }
  }
  sortable.sort((a, b) => a.sortTime - b.sortTime || a.sortSeq - b.sortSeq || a.idx - b.idx);
  const items = sortable.map((entry) => entry.item);
  prevItemsById = nextById;
  if (items.length === prevItemsArray.length && items.every((item, i) => item === prevItemsArray[i])) {
    return prevItemsArray;
  }
  prevItemsArray = items;
  return items;
});

export { resolveBotAvatarMood };

const OFFLINE_OWNERSHIP: ReadonlySet<string> = new Set([
  "remote_offline",
  "offline_unverified",
  "frozen_migrating",
  "fenced_out",
]);

/**
 * Reactive live avatar mood for a desktop Bot based on real-time business state:
 * offline, thread/work errors, open approvals/questions, active speaking/thinking/tool/review work,
 * unseen completions, unread replies, active selection, muted sleep, and calm idle resting.
 */
export function botAvatarMood(
  bot: Pick<Bot, "id" | "threadId" | "ownershipStatus" | "readAt">,
  opts?: { selected?: boolean; unread?: boolean; muted?: boolean },
): AvatarMood {
  const offline = !!bot.ownershipStatus && OFFLINE_OWNERSHIP.has(bot.ownershipStatus);
  if (offline) return "offline";

  const rtBot = rtBots().find((b) => b.id === bot.id);
  const tid = bot.threadId;
  const activityMap = rtChatActivity();
  const chatActivity = tid && activityMap ? activityMap[tid] : undefined;
  const typing = !!tid && !!rtTyping()[tid];
  const threadError = !!tid && Boolean(rtErrors()[tid]?.trim());

  const botWorks = rtWorks().filter((w) => w.ownerBotId === bot.id);
  const activeWorks = botWorks.filter((w) => w.state === "open");
  const readCursor = bot.readAt ?? 0;
  let latestEndedWork: Work | undefined;
  for (const w of botWorks) {
    if (w.state !== "ended") continue;
    if (!latestEndedWork || w.updatedAt > latestEndedWork.updatedAt) latestEndedWork = w;
  }
  const hasUnreadFailure =
    activeWorks.some((w) => w.phase === "failed") ||
    (!!latestEndedWork && latestEndedWork.outcome === "failed" && latestEndedWork.updatedAt > readCursor);

  const openAttentions = tid ? rtAttentions().filter((a) => a.threadId === tid && a.state === "open") : [];
  const hasApproval = openAttentions.some((a) => a.kind === "approval" || a.kind === "rule");
  const hasQuestion =
    openAttentions.some((a) => a.kind === "decision" || a.kind === "external") ||
    activeWorks.some((w) => w.phase === "waiting");

  const speaking = chatActivity === "reply";
  const thinking = chatActivity === "thinking" || chatActivity === "processing" || (typing && !chatActivity);
  const reviewing = activeWorks.some((w) => w.phase === "review");
  const working =
    chatActivity === "tool" ||
    chatActivity === "dispatch" ||
    (rtBot?.runningWorkCount ?? 0) > 0 ||
    activeWorks.some((w) => w.phase === "queued" || w.phase === "running");

  const celebrate = unseenDoneWorkIds(bot.id).size > 0;

  return resolveBotAvatarMood({
    offline: false,
    error: threadError || hasUnreadFailure,
    approval: hasApproval,
    question: hasQuestion,
    speaking,
    thinking,
    reviewing,
    working,
    celebrate,
    attention: !!opts?.unread,
    selected: !!opts?.selected,
    muted: !!opts?.muted,
  });
}
