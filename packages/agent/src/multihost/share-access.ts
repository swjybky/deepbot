import type { Attention, Bot, HostMessage, Message, MessageAuthor, PersonId, ShareAttentionPlaceholder, ShareGrant, Work } from "../protocol.ts";
import type { PreviewSource } from "../preview.ts";
import { CoordinatorHttpError } from "./http-client.ts";
export { guestViewerMayAnswer } from "../wire-values.ts";
export { grantPeer } from "./control-wire.ts";

const GUEST_COMMAND_TYPES = ["message.history", "message.send", "message.send-images", "message.send-files", "attention.reply"] as const;
export type GuestCommand = Extract<HostMessage, { type: typeof GUEST_COMMAND_TYPES[number] }>;
export type GuestWriteCommand = Exclude<GuestCommand, { type: "message.history" }>;
export type GuestPrincipal = {
  kind: "guest";
  grantId: string;
  botId: string;
  guestAccountId: string;
  guestName: string;
  ownerName: string;
  active: () => boolean;
};

export function isGuestCommand(command: { type: string }): command is GuestCommand {
  return GUEST_COMMAND_TYPES.some(type => type === command.type);
}

export function ownerOnly(): CoordinatorHttpError {
  return new CoordinatorHttpError(403, "SHARE_OWNER_ONLY", "此操作仅限所有者");
}

export function shareUnavailable(): CoordinatorHttpError {
  return new CoordinatorHttpError(403, "SHARE_UNAVAILABLE", "共享已停止或当前不可用");
}

export function assertGuestThread(principal: GuestPrincipal, botId: string, threadId: string): void {
  if (!principal.active()) throw shareUnavailable();
  if (principal.botId !== botId || threadId !== `dm:${principal.botId}`) throw ownerOnly();
}

export function shareWorkBelongsToBot(work: Work, bot: Pick<Bot, "id" | "threadId">): boolean {
  return work.ownerBotId === bot.id && work.threadId === bot.threadId;
}

export function isExecutorPermissionAttention(
  attention: Pick<Attention, "kind" | "assignmentId" | "remoteRequest">,
): boolean {
  return (
    attention.kind === "approval" &&
    (Boolean(attention.assignmentId) ||
      attention.remoteRequest?.kind === "approval" ||
      attention.remoteRequest?.kind === "external")
  );
}

export function isShareAnswerableAttention(
  attention: Pick<Attention, "kind" | "remoteRequest">,
): boolean {
  return attention.kind !== "external" && attention.remoteRequest?.kind !== "external";
}

export function guestMayAnswer(principal: GuestPrincipal | undefined, attention: Attention): boolean {
  return Boolean(
    principal?.active() &&
    principal.botId === attention.botId &&
    attention.threadId === `dm:${principal.botId}` &&
    isShareAnswerableAttention(attention),
  );
}

export function triggerRequester(messages: readonly (Message | undefined)[]): { requestedBy: PersonId; requestedByName?: string } {
  const first = messages[0]?.author;
  if (first?.kind !== "person" || messages.some(m => m?.author.kind !== "person" || m.author.id !== first.id)) return { requestedBy: "me" };
  return { requestedBy: first.id, ...(first.name ? { requestedByName: first.name } : {}) };
}

export function personAuthor(principal?: GuestPrincipal): Extract<MessageAuthor, { kind: "person" }> {
  return principal ? { kind: "person", id: `acct:${principal.guestAccountId}`, name: principal.guestName } : { kind: "person", id: "me" };
}

export function messageVisibleToGuest(principal: GuestPrincipal, message: Message, attentions: readonly Attention[]): boolean {
  if (message.threadId !== `dm:${principal.botId}` || message.kind === "notice") return false;
  const answerTo = message.attentionReplyTo ?? (message.requestId.startsWith("bot-answer-receipt:")
    ? message.requestId.slice("bot-answer-receipt:".length) : undefined);
  if (!answerTo) return !/^(attention-answer:|bot-answer-error:)/.test(message.requestId);
  const attention = attentions.find(a => a.id === answerTo);
  return !!attention && guestMayAnswer(principal, attention);
}

export function guestCanReadAttachment(principal: GuestPrincipal, message: Message, attentions: readonly Attention[]): boolean {
  if (!principal.active() || !messageVisibleToGuest(principal, message, attentions)) return false;
  if (!message.attentionId) return true;
  const attention = attentions.find(a => a.id === message.attentionId);
  return !!attention && guestMayAnswer(principal, attention);
}

export function sharedPreviewMessageId(source: PreviewSource): string | undefined {
  if (source.kind === "artifact") return;
  if (source.kind === "markdownImage") return source.parent.kind === "messageLink" ? source.parent.messageId : undefined;
  return source.messageId;
}

export function projectShareHistory(principal: GuestPrincipal, messages: readonly Message[], attentions: readonly Attention[]) {
  const allowed = new Set<string>();
  const cards: Attention[] = [], placeholders: ShareAttentionPlaceholder[] = [];
  for (const attention of attentions) {
    if (attention.botId !== principal.botId || attention.threadId !== `dm:${principal.botId}`) continue;
    if (guestMayAnswer(principal, attention)) {
      allowed.add(attention.id);
      const { workId: _work, assignmentId: _assignment, ...card } = attention;
      cards.push({ ...card, viewerMayAnswer: true });
    } else {
      const { id, kind, state } = attention;
      const requestedByName = attention.requestedByName || (attention.requestedBy === `acct:${principal.guestAccountId}` ? principal.guestName : principal.ownerName);
      const resolution = state === "resolved"
        ? (/^(拒绝|不同意|取消|no|deny|reject|rejected)$/i.test(attention.value?.trim() ?? "") || /已取消|请求失效/.test(attention.value ?? "")
          ? "rejected" : "confirmed") : undefined;
      placeholders.push({ id, kind, state, requestedByName, ...(resolution ? { resolution } : {}) });
    }
  }
  const visible = messages.filter(m => messageVisibleToGuest(principal, m, attentions)).map((m): Message => {
    const author = m.author.kind === "person" && m.author.id === "me"
      ? { ...m.author, name: principal.ownerName } : m.author;
    const base = { id: m.id, threadId: m.threadId, author, kind: m.kind, createdAt: m.createdAt,
      requestId: m.requestId, ...(m.attentionId ? { attentionId: m.attentionId } : {}) };
    // The ask message itself contains the question in the ledger. Mask its body as well as the card.
    if (m.attentionId && !allowed.has(m.attentionId)) return { ...base, text: "" };
    return { ...base, text: m.text, ...(m.images ? { images: m.images } : {}), ...(m.files ? { files: m.files } : {}), ...(m.workTitle ? { workTitle: m.workTitle } : {}),
      ...(m.workRole ? { workRole: m.workRole } : {}),
      // The owner's delivery ID also identifies the completion in the guest's own read state.
      ...(m.kind === "result" && m.author.kind === "bot" && m.author.id === principal.botId && m.workId ? { workId: m.workId } : {}),
      ...(m.reactions ? { reactions: m.reactions } : {}), ...(m.replyTo ? { replyTo: m.replyTo } : {}) };
  });
  return { messages: visible, attentions: cards, attentionPlaceholders: placeholders };
}

export function guestPrincipal(grant: ShareGrant, active: () => boolean): GuestPrincipal {
  return { kind: "guest", grantId: grant.grantId, botId: grant.botId, guestAccountId: grant.guestAccountId,
    guestName: grant.guestName, ownerName: grant.ownerName, active };
}
