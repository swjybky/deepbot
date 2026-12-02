import { computed, signal } from "nsh";
import type { ChatFile, ChatImage } from "../../../../packages/agent/src/protocol";
import { guestViewerOwnsAttention, isViewerMessage } from "../../../../packages/agent/src/wire-values";
import { avatarShapes, botColors, type AvatarShapeId } from "../theme/avatar";
import type { Bot, ChatMessage } from "./types";
import { command, requestId, runtime, type Attention, type AttentionPlaceholder, type BotTeam, type Message, type RuntimeBot, type Work } from "./runtime";
import { threadMessages, threadOlderMessages } from "./history";
import { pendingSendsForThread, rowKeyForMessage } from "./pending-sends";
import { showsDeviceBots } from "./preferences";
import { formatRoutineTime } from "./routine-time";
import { routineDisplay } from "./routine-display";

/** Empty connection placeholder contains no fabricated conversation or execution state. */
const placeholder: Bot = { id: "", name: "DeepBot", shape: "flower", color: botColors[2].hex, messages: [], tasks: [], library: [] };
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
    a.attentionId === b.attentionId &&
    sameStrings(a.reactions, b.reactions) &&
    sameImages(a.images, b.images) &&
    sameFiles(a.files, b.files) &&
    sameCollaboration(a.collaboration, b.collaboration)
  );
}
function sameChatMessage(a: ChatMessage, b: ChatMessage): boolean {
  if (a.kind !== "text" || b.kind !== "text") return a.id === b.id && a.kind === b.kind;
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
function messageWorkTitle(message: Message, worksById: ReadonlyMap<string, Work>) {
  if (message.author.kind !== "bot") return undefined;
  if (message.workTitle?.trim()) return message.workTitle;
  if (!message.workId) return undefined;
  // Older deliveries and linked say messages already have the association in the ledger.
  if (message.kind === "result" || (message.kind === "text" && message.requestId.startsWith("say:"))) {
    const work = worksById.get(message.workId);
    if (work && work.threadId === message.threadId && work.ownerBotId === message.author.id) {
      return workDisplayTitle(work);
    }
  }
  return undefined;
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
    requestId: m.requestId, createdAt: m.createdAt,
    ...(m.workId !== undefined && guestAccountId === undefined ? { workId: m.workId } : {}),
    ...(m.workId !== undefined && m.kind === "result" ? { resultWorkId: m.workId } : {}),
    ...(workTitle?.trim() ? { workTitle } : {}),
    ...(m.attentionId === undefined ? {} : { attentionId: m.attentionId }),
    ...(m.replyTo === undefined ? {} : { replyTo: m.replyTo }),
    ...(replyText ? { replyText } : {}),
    ...(m.reactions === undefined ? {} : { reactions: m.reactions }),
    ...(m.images === undefined ? {} : { images: m.images }),
    ...(m.files === undefined ? {} : { files: m.files }),
  };
}
function projectMessages(rawMessages: readonly Message[], worksById: ReadonlyMap<string, Work>, guestAccountId?: string, threadBotId?: string): ChatMessage[] {
  const byId = new Map<string, Message>();
  for (const m of rawMessages) byId.set(m.id, m);
  return rawMessages.map((m) => buildChatMessage(m, messageWorkTitle(m, worksById), messageReplyText(m, byId), guestAccountId, threadBotId));
}
export const shapeOf = (shape: string): AvatarShapeId => avatarShapes.find((s) => s.id === shape)?.id ?? "flower";
let prevWorksRef: SnapshotViewWorks | undefined;
let prevWorkById: Map<string, Work> = new Map();
type SnapshotViewWorks = ReturnType<typeof runtime>["works"];
const workById = computed(() => {
  const works = runtime().works;
  if (works === prevWorksRef) return prevWorkById;
  prevWorksRef = works;
  const map = new Map<string, Work>();
  for (const work of works) map.set(work.id, work);
  prevWorkById = map;
  return map;
});
type SnapshotViewRoutines = ReturnType<typeof runtime>["routines"];
let prevRoutinesRef: SnapshotViewRoutines | undefined;
let prevRoutinesWorksRef: SnapshotViewWorks | undefined;
let prevRoutinesByBot: Map<string, Bot["tasks"]> = new Map();
const routinesByBot = computed(() => {
  const state = runtime();
  const routines = state.routines;
  const works = workById();
  if (routines === prevRoutinesRef && state.works === prevRoutinesWorksRef) return prevRoutinesByBot;
  prevRoutinesRef = routines;
  prevRoutinesWorksRef = state.works;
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
  prevRoutinesByBot = map;
  return map;
});
type SnapshotViewArtifacts = ReturnType<typeof runtime>["artifacts"];
let prevArtifactsRef: SnapshotViewArtifacts | undefined;
let prevLibraryWorkRef: SnapshotViewWorks | undefined;
let prevLibraryByBot: Map<string, Bot["library"]> = new Map();
const libraryByBot = computed(() => {
  const state = runtime();
  const works = workById();
  if (state.artifacts === prevArtifactsRef && state.works === prevLibraryWorkRef) return prevLibraryByBot;
  prevArtifactsRef = state.artifacts;
  prevLibraryWorkRef = state.works;
  const map = new Map<string, Bot["library"]>();
  for (const a of state.artifacts) {
    const owner = works.get(a.workId)?.ownerBotId;
    if (!owner) continue;
    let list = map.get(owner);
    if (!list) {
      list = [];
      map.set(owner, list);
    }
    list.push({ name: a.name, meta: a.path ?? a.url ?? a.text ?? "" });
  }
  prevLibraryByBot = map;
  return map;
});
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

export const bots = computed<Bot[]>(() => {
  const state = runtime();
  const works = workById();
  const routines = routinesByBot();
  const libraries = libraryByBot();
  const hostMap = new Map((state.hosts ?? []).map((h) => [h.hostId, h.label]));
  const localHostId = state.localHost?.hostId;
  const messagesByThread = new Map<string, Message[]>();
  for (const m of state.messages) {
    let list = messagesByThread.get(m.threadId);
    if (!list) {
      list = [];
      messagesByThread.set(m.threadId, list);
    }
    list.push(m);
  }
  return state.bots.filter(bot => bot.share?.role === "guest" || !bot.homeHostId || bot.homeHostId === localHostId || showsDeviceBots(bot.homeHostId)).map((bot) => {
    const isRemote = Boolean(bot.homeHostId && localHostId && bot.homeHostId !== localHostId);
    const homeHostLabel = bot.homeHostId ? hostMap.get(bot.homeHostId) : undefined;
    const guest = bot.share?.role === "guest" ? bot.share : undefined;
    const hostLabel = guest?.hostLabel ?? homeHostLabel ?? (isRemote ? undefined : state.localHost?.label);
    const readOnlyReason = readOnlyReasonOf(bot, localHostId, state.account?.reconnecting === true);
    return {
      ...bot,
      shape: shapeOf(bot.shape),
      ...(hostLabel ? { hostLabel } : {}),
      isRemote,
      ...(bot.ownershipStatus ? { ownershipStatus: bot.ownershipStatus } : {}),
      ...(bot.migratable !== undefined ? { migratable: bot.migratable } : {}),
      ...(readOnlyReason ? { readOnlyReason } : {}),
      messages: projectMessages(messagesByThread.get(bot.threadId) ?? [], works, guest ? state.account?.accountId ?? "" : undefined, bot.id),
      tasks: routines.get(bot.id) ?? [],
      library: libraries.get(bot.id) ?? [],
    };
  });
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
export const currentRuntimeBot = computed(() => runtime().bots.find((b) => b.id === currentBot().id));
const currentThreadId = computed(() => currentBot().threadId ?? "");
export const accentColor = computed(() => currentBot().color);
export const currentWorks = computed(() => {
  const tid = currentThreadId();
  return tid ? runtime().works.filter((w) => w.threadId === tid) : [];
});
let prevAttentionsThread = "";
let prevAttentionsList: readonly Attention[] = [];
export const currentAttentions = computed(() => {
  const tid = currentThreadId();
  if (tid !== prevAttentionsThread) {
    prevAttentionsThread = tid;
    prevAttentionsList = [];
  }
  const next = tid ? runtime().attentions.filter((a) => a.threadId === tid) : [];
  if (
    next.length === prevAttentionsList.length &&
    next.every((a, i) => a === prevAttentionsList[i] || JSON.stringify(a) === JSON.stringify(prevAttentionsList[i]))
  ) {
    return prevAttentionsList;
  }
  prevAttentionsList = next;
  return next;
});
export function lastLine(bot: Bot) { const last = bot.messages[bot.messages.length - 1]; return last ? last.kind === "text" ? last.text || last.files?.[0]?.name || (last.images?.length ? "图片" : "") : last.url : "打个招呼，或交代一件事"; }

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
  const nextList: Message[] = [];
  const nextById = new Map<string, Message>();
  for (const m of runtime().messages) {
    if (m.threadId !== tid) continue;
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
    for (const work of runtime().works) {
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
  const guestAccountId = currentBot().share?.role === "guest" ? runtime().account?.accountId ?? "" : undefined;
  const threadBotId = currentBot().id;
  const byId = new Map<string, Message>();
  for (const m of raw) byId.set(m.id, m);
  const nextList: ChatMessage[] = [];
  const nextById = new Map<string, ChatMessage>();
  for (const m of raw) {
    const workTitle = m.author.kind === "bot"
      ? (m.workTitle?.trim() || (
        m.workId && (m.kind === "result" || (m.kind === "text" && m.requestId.startsWith("say:")))
          ? titles.get(`${m.author.id}:${m.workId}`)
          : undefined
      ))
      : undefined;
    const candidate = buildChatMessage(m, workTitle, messageReplyText(m, byId), guestAccountId, threadBotId);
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
  const items: ConversationItem[] = [];
  const nextById = new Map<string, ConversationItem>();
  for (const message of currentMessages()) {
    const source = rawById.get(message.id);
    if (source && (source.kind === "work" || source.kind === "ask")) continue;
    const id = source ? rowKeyForMessage(source) : `message:${message.id}`;
    const time = source?.createdAt ?? 0;
    const prev = prevItemsById.get(id);
    const item = prev && prev.time === time && prev.message === message && prev.attention === undefined
      ? prev
      : { id, time, message };
    items.push(item);
    nextById.set(id, item);
  }
  for (const pending of pendingSendsForThread(tid)) {
    if (persistedRequestIds.has(pending.requestId)) continue;
    const id = `send:${pending.clientKey}`;
    const message: ChatMessage = {
      id: `pending-${pending.requestId}`,
      role: "user",
      kind: "text",
      text: pending.text,
      requestId: pending.requestId,
      createdAt: pending.createdAt,
      images: pending.images.map(({ id: imgId, name, mimeType }) => ({ id: imgId, name, mimeType })),
      files: pending.files.map(({ id, name, size }) => ({ id, name, size })),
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
      prev.message.kind === "text" &&
      prev.message.pendingStatus === message.pendingStatus &&
      prev.message.pendingError === message.pendingError &&
      sameChatMessage(prev.message, message)
        ? prev
        : { id, time: pending.createdAt, message };
    items.push(item);
    nextById.set(id, item);
  }
  const share = currentBot().share;
  for (const attention of currentAttentions()) {
    if (share?.role === "guest" && !guestViewerOwnsAttention(runtime().account?.accountId, attention)) continue;
    const id = `attention:${attention.id}`;
    const time = attentionTimes.get(attention.id) ?? attention.createdAt;
    const prev = prevItemsById.get(id);
    const item = prev && prev.time === time && prev.attention === attention && prev.message === undefined
      ? prev
      : { id, time, attention };
    items.push(item);
    nextById.set(id, item);
  }
  if (share?.role === "guest") {
    for (const placeholder of runtime().attentionPlaceholders ?? []) {
      const time = attentionTimes.get(placeholder.id);
      if (time === undefined) continue;
      const id = `held-attention:${placeholder.id}`;
      const prev = prevItemsById.get(id);
      const item = prev?.time === time && JSON.stringify(prev.placeholder) === JSON.stringify(placeholder)
        ? prev : { id, time, placeholder };
      items.push(item);
      nextById.set(id, item);
    }
  }
  items.sort((a, b) => a.time - b.time);
  prevItemsById = nextById;
  if (items.length === prevItemsArray.length && items.every((item, i) => item === prevItemsArray[i])) {
    return prevItemsArray;
  }
  prevItemsArray = items;
  return items;
});
