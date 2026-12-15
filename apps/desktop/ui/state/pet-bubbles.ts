import type {
  PetBubbleKind,
  PetBubbleRenderState,
  PetNotificationEvent,
  PetNotificationKind,
} from "../services/desktop-pet";

export const BUBBLE_HOVER_LEAVE_MS = 2_000;
const MAX_PENDING_BUBBLES = 50;
const MAX_DISMISSED_IDS = 200;

const PRIORITY: Record<PetBubbleKind, number> = {
  approval: 4,
  work_failed: 3,
  work_done: 3,
  ask: 2,
  message: 1,
  voice_toast: 0,
};

const TTL_MS: Record<PetBubbleKind, number | null> = {
  approval: null,
  work_failed: 10_000,
  work_done: 6_000,
  ask: 10_000,
  message: 6_000,
  voice_toast: 2_500,
};

export interface PetBubbleReconcileContext {
  unreadBotIds: ReadonlySet<string>;
  openApprovalAttentionIds: ReadonlySet<string>;
  mutedBotIds: ReadonlySet<string>;
  /** Bot ID currently visible & active in the main window (empty when inactive/covered). */
  focusedBotId?: string;
  /** False before initial runtime snapshot hydrates so standalone unit tests don't drop approvals. */
  hydrated?: boolean;
  dnd: boolean;
}

interface BubbleEntry {
  id: string;
  kind: PetBubbleKind;
  botId: string;
  botName: string;
  botColor: string;
  badgeLabel?: string;
  body: string;
  fullBody?: string;
  count: number;
  workId?: string;
  attentionId?: string;
  createdAt: number;
  persistent: boolean;
  /** Tracks whether this bot was observed unread after arrival so read transitions withdraw reliably. */
  sawUnread: boolean;
}

export function bubblePriority(kind: PetBubbleKind): number {
  return PRIORITY[kind];
}

export function bubbleTtlMs(kind: PetBubbleKind): number | null {
  return TTL_MS[kind];
}

export function bubbleBadgeLabel(
  kind: PetNotificationKind,
  subtitle?: string | null,
): string | undefined {
  switch (kind) {
    case "approval":
      return subtitle?.trim() || "需要审批";
    case "work_failed":
      return "事项失败";
    case "work_done":
      return "事项完成";
    case "ask":
      return "需要确认";
    case "message":
      return undefined;
  }
}

function entryFromEvent(event: PetNotificationEvent): BubbleEntry {
  const badgeLabel = bubbleBadgeLabel(event.kind, event.payload.subtitle);
  const fullBody = event.fullBody?.trim();
  return {
    id: event.id,
    kind: event.kind,
    botId: event.botId,
    botName: event.botName,
    botColor: event.botColor,
    ...(badgeLabel ? { badgeLabel } : {}),
    body: event.payload.body,
    ...(fullBody && fullBody !== event.payload.body ? { fullBody } : {}),
    count: 1,
    ...(event.workId ? { workId: event.workId } : {}),
    ...(event.attentionId ? { attentionId: event.attentionId } : {}),
    createdAt: event.createdAt,
    persistent: event.kind === "approval",
    sawUnread: false,
  };
}

function formatMoreSummary(pending: readonly BubbleEntry[]): string | undefined {
  let extraCount = 0;
  const botNames: string[] = [];
  const seenNames = new Set<string>();
  for (const item of pending) {
    extraCount += item.count;
    const name = item.botName.trim();
    if (name && !seenNames.has(name)) {
      seenNames.add(name);
      botNames.push(name);
    }
  }
  if (extraCount <= 0) return undefined;
  if (botNames.length === 0) return `还有 ${extraCount} 条未读`;
  if (botNames.length <= 2) return `还有 ${extraCount} 条未读 · 来自 ${botNames.join("、")}`;
  return `还有 ${extraCount} 条未读 · 来自 ${botNames.slice(0, 2).join("、")} 等`;
}

/**
 * Pure, clock-driven state machine for the single desktop pet notification bubble.
 * Enforces priority preemption, same-bot coalescing, cross-bot summary merging,
 * hover countdown pause, persistent approvals, and read/resolved auto-withdrawal.
 */
export class PetBubbleQueue {
  private active: BubbleEntry | null = null;
  private pending: BubbleEntry[] = [];
  private hovered = false;
  private expiresAt: number | null = null;
  private dismissedIds = new Set<string>();

  private rememberDismissed(id: string) {
    if (this.dismissedIds.has(id)) return;
    if (this.dismissedIds.size >= MAX_DISMISSED_IDS) {
      const oldest = this.dismissedIds.values().next().value;
      if (oldest !== undefined) this.dismissedIds.delete(oldest);
    }
    this.dismissedIds.add(id);
  }

  private scheduleExpiry(entry: BubbleEntry | null, now: number) {
    if (!entry || entry.persistent || this.hovered) {
      this.expiresAt = null;
      return;
    }
    const ttl = bubbleTtlMs(entry.kind);
    this.expiresAt = ttl === null ? null : now + ttl;
  }

  private addToPending(entry: BubbleEntry) {
    if (entry.kind === "voice_toast") return;
    if (entry.kind === "message") {
      const idx = this.pending.findIndex((p) => p.kind === "message" && p.botId === entry.botId);
      if (idx >= 0) {
        const existing = this.pending[idx]!;
        this.pending.splice(idx, 1);
        this.pending.unshift({
          ...entry,
          count: existing.count + entry.count,
          sawUnread: existing.sawUnread || entry.sawUnread,
        });
        return;
      }
    }
    const dupIdx = this.pending.findIndex(
      (p) => p.id === entry.id || (entry.attentionId && p.attentionId === entry.attentionId),
    );
    if (dupIdx >= 0) {
      this.pending.splice(dupIdx, 1);
    }
    this.pending.unshift(entry);
    if (this.pending.length > MAX_PENDING_BUBBLES) {
      // Drop the oldest non-persistent item first so open approvals are never evicted.
      let dropIdx = -1;
      for (let i = this.pending.length - 1; i >= 0; i--) {
        if (!this.pending[i]!.persistent) {
          dropIdx = i;
          break;
        }
      }
      this.pending.splice(dropIdx >= 0 ? dropIdx : this.pending.length - 1, 1);
    }
  }

  private promoteNextPending(now: number) {
    if (this.pending.length === 0) {
      this.active = null;
      this.expiresAt = null;
      this.hovered = false;
      return;
    }
    let bestIdx = 0;
    for (let i = 1; i < this.pending.length; i++) {
      if (bubblePriority(this.pending[i]!.kind) > bubblePriority(this.pending[bestIdx]!.kind)) {
        bestIdx = i;
      }
    }
    const [next] = this.pending.splice(bestIdx, 1);
    this.active = next ?? null;
    this.scheduleExpiry(this.active, now);
  }

  enqueue(event: PetNotificationEvent, now: number): boolean {
    if (this.dismissedIds.has(event.id)) return false;
    const incoming = entryFromEvent(event);

    if (!this.active) {
      this.active = incoming;
      this.scheduleExpiry(this.active, now);
      return true;
    }

    if (this.active.kind === "voice_toast") {
      this.active = incoming;
      this.scheduleExpiry(this.active, now);
      return true;
    }

    // Same-Bot consecutive ordinary messages coalesce in place with (+k) without jumping.
    if (
      this.active.kind === "message" &&
      incoming.kind === "message" &&
      this.active.botId === incoming.botId
    ) {
      const { fullBody: _oldFull, ...activeBase } = this.active;
      this.active = {
        ...activeBase,
        id: incoming.id,
        body: incoming.body,
        ...(incoming.fullBody ? { fullBody: incoming.fullBody } : {}),
        createdAt: incoming.createdAt,
        count: this.active.count + 1,
      };
      this.scheduleExpiry(this.active, now);
      return true;
    }

    // Duplicate of currently active approval/item: update text in place without duplicating into pending.
    if (
      this.active.id === incoming.id ||
      (incoming.attentionId && this.active.attentionId === incoming.attentionId)
    ) {
      this.active = {
        ...this.active,
        ...incoming,
        count: this.active.count,
        sawUnread: this.active.sawUnread,
      };
      this.scheduleExpiry(this.active, now);
      return true;
    }

    const incomingPrio = bubblePriority(incoming.kind);
    const activePrio = bubblePriority(this.active.kind);

    if (incomingPrio < activePrio) {
      // Lower-priority notification never preempts a higher-priority active bubble (e.g. approval).
      this.addToPending(incoming);
      return true;
    }

    // Same or higher priority becomes the primary bubble; previous active moves into pending summary.
    const previous = this.active;
    this.pending = this.pending.filter(
      (p) => p.id !== incoming.id && (!incoming.attentionId || p.attentionId !== incoming.attentionId),
    );
    this.addToPending(previous);
    this.active = incoming;
    this.scheduleExpiry(this.active, now);
    return true;
  }

  enqueueVoiceToast(
    bot: { id: string; name: string; color: string },
    body: string,
    now: number,
    options?: { idPrefix?: string; ttlMs?: number; badgeLabel?: string },
  ): boolean {
    if (this.active && this.active.kind !== "voice_toast") return false;
    const prefix = options?.idPrefix ?? "voice";
    this.active = {
      id: `${prefix}:${bot.id}:${now}`,
      kind: "voice_toast",
      botId: bot.id,
      botName: bot.name,
      botColor: bot.color,
      ...(options?.badgeLabel ? { badgeLabel: options.badgeLabel } : {}),
      body,
      count: 1,
      createdAt: now,
      persistent: false,
      sawUnread: false,
    };
    if (this.hovered) {
      this.expiresAt = null;
    } else {
      const ttl = options?.ttlMs ?? bubbleTtlMs("voice_toast");
      this.expiresAt = ttl === null ? null : now + ttl;
    }
    return true;
  }

  setHovered(hovered: boolean, now: number): boolean {
    if (this.hovered === hovered) return false;
    this.hovered = hovered;
    if (!this.active || this.active.persistent) return false;
    if (hovered) {
      this.expiresAt = null;
    } else {
      this.expiresAt = now + BUBBLE_HOVER_LEAVE_MS;
    }
    return true;
  }

  tick(now: number): boolean {
    if (!this.active || this.active.persistent || this.hovered) return false;
    if (this.expiresAt === null || now < this.expiresAt) return false;
    // Non-persistent bubble expired: keep only open persistent approvals in pending (if any).
    this.pending = this.pending.filter((item) => item.persistent);
    this.promoteNextPending(now);
    return true;
  }

  /**
   * Dismisses the current bubble (e.g. clicking × or clicking the bubble to jump).
   * Never marks any Bot read; callers decide whether to navigate/markRead.
   */
  dismiss(bubbleId?: string): boolean {
    if (!this.active) return false;
    if (bubbleId && this.active.id !== bubbleId) return false;
    this.rememberDismissed(this.active.id);
    this.active = null;
    this.pending = [];
    this.expiresAt = null;
    this.hovered = false;
    return true;
  }

  reconcile(context: PetBubbleReconcileContext, now: number): boolean {
    if (context.dnd) {
      if (!this.active && this.pending.length === 0) return false;
      this.active = null;
      this.pending = [];
      this.expiresAt = null;
      this.hovered = false;
      return true;
    }

    const keepEntry = (entry: BubbleEntry): boolean => {
      if (entry.kind === "voice_toast") return true;
      if (entry.kind === "approval") {
        if (entry.attentionId && context.hydrated !== false) {
          return context.openApprovalAttentionIds.has(entry.attentionId);
        }
        return true;
      }
      if (context.mutedBotIds.has(entry.botId)) return false;
      if (context.focusedBotId && context.focusedBotId === entry.botId) return false;
      if (context.unreadBotIds.has(entry.botId)) {
        entry.sawUnread = true;
        return true;
      }
      if (entry.sawUnread) return false;
      return true;
    };

    const prevKey = this.snapshotKey();
    this.pending = this.pending.filter(keepEntry);
    if (this.active && !keepEntry(this.active)) {
      this.promoteNextPending(now);
    }
    return this.snapshotKey() !== prevKey;
  }

  clear() {
    this.active = null;
    this.pending = [];
    this.expiresAt = null;
    this.hovered = false;
    this.dismissedIds.clear();
  }

  isHovered(): boolean {
    return this.hovered;
  }

  nextExpiryAt(): number | null {
    return this.expiresAt;
  }

  activeEntry(): Readonly<BubbleEntry> | null {
    return this.active;
  }

  renderState(): PetBubbleRenderState | undefined {
    const cur = this.active;
    if (!cur) return undefined;
    const moreSummary = formatMoreSummary(this.pending);
    return {
      id: cur.id,
      kind: cur.kind,
      botId: cur.botId,
      botName: cur.botName,
      botColor: cur.botColor,
      ...(cur.badgeLabel ? { badgeLabel: cur.badgeLabel } : {}),
      body: cur.body,
      ...(cur.fullBody ? { fullBody: cur.fullBody } : {}),
      count: cur.count,
      ...(moreSummary ? { moreSummary } : {}),
      ...(cur.workId ? { workId: cur.workId } : {}),
      ...(cur.attentionId ? { attentionId: cur.attentionId } : {}),
      persistent: cur.persistent,
    };
  }

  private snapshotKey(): string {
    const state = this.renderState();
    if (!state) return "";
    return [
      state.id,
      state.kind,
      state.botId,
      state.botName,
      state.botColor,
      state.badgeLabel ?? "",
      state.body,
      state.fullBody ?? "",
      state.count,
      state.moreSummary ?? "",
      state.workId ?? "",
      state.attentionId ?? "",
      state.persistent ? 1 : 0,
    ].join("\u001f");
  }
}
