import type {
  PetBubbleKind,
  PetBubbleRenderState,
  PetNotificationEvent,
  PetNotificationKind,
} from "../services/desktop-pet";

export const MAX_VISIBLE_BUBBLES = 4;
export const BUBBLE_HOVER_LEAVE_MS = 2_000;
export const TASK_REMINDER_INTERVAL_MS = 11_000;
export const TASK_REMINDER_DURATION_MS = 7_000;
export const TASK_REMINDER_HOVER_LEAVE_MS = 2_000;
const MAX_OVERFLOW_BUBBLES = 50;
const MAX_DISMISSED_IDS = 200;

const PRIORITY: Record<PetBubbleKind, number> = {
  approval: 4,
  work_failed: 3,
  work_done: 3,
  ask: 2,
  message: 1,
  voice_toast: 0,
  task_reminder_running: 0,
  task_reminder_unseen: 0,
};

const TTL_MS: Record<PetBubbleKind, number | null> = {
  approval: null,
  work_failed: 10_000,
  work_done: 8_000,
  ask: 10_000,
  message: 8_000,
  voice_toast: 4_000,
  task_reminder_running: TASK_REMINDER_DURATION_MS,
  task_reminder_unseen: TASK_REMINDER_DURATION_MS,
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

export interface PetBubbleStackRenderState {
  bubbles: PetBubbleRenderState[];
  overflowCount: number;
  overflowSummary?: string;
}

export interface PetBubbleQueueOptions {
  /** Maximum simultaneously visible stacked bubbles (default 4, clamped to 1..=4). */
  maxVisible?: number;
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
  arrivedAt: number;
  persistent: boolean;
  /** Independent auto-dismiss deadline (ms epoch), or null when persistent or hover-paused. */
  expiresAt: number | null;
  /** Remaining TTL captured when hover paused this bubble so leaving resumes smoothly. */
  pausedRemainingMs: number | null;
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

function computeExpiry(kind: PetBubbleKind, now: number, ttlOverride?: number | null): number | null {
  const ttl = ttlOverride !== undefined ? ttlOverride : bubbleTtlMs(kind);
  return ttl === null ? null : now + ttl;
}

function entryFromEvent(event: PetNotificationEvent, now: number): BubbleEntry {
  const badgeLabel = bubbleBadgeLabel(event.kind, event.payload.subtitle);
  const fullBody = event.fullBody?.trim();
  const persistent = event.kind === "approval";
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
    arrivedAt: now,
    persistent,
    expiresAt: persistent ? null : computeExpiry(event.kind, now),
    pausedRemainingMs: null,
    sawUnread: false,
  };
}

function toRenderState(entry: BubbleEntry): PetBubbleRenderState {
  return {
    id: entry.id,
    kind: entry.kind,
    botId: entry.botId,
    botName: entry.botName,
    botColor: entry.botColor,
    ...(entry.badgeLabel ? { badgeLabel: entry.badgeLabel } : {}),
    body: entry.body,
    ...(entry.fullBody ? { fullBody: entry.fullBody } : {}),
    count: entry.count,
    ...(entry.workId ? { workId: entry.workId } : {}),
    ...(entry.attentionId ? { attentionId: entry.attentionId } : {}),
    persistent: entry.persistent,
  };
}

function formatOverflowSummary(overflow: readonly BubbleEntry[]): { count: number; summary?: string } {
  let count = 0;
  const botNames: string[] = [];
  const seenNames = new Set<string>();
  for (const item of overflow) {
    count += item.count;
    const name = item.botName.trim();
    if (name && !seenNames.has(name)) {
      seenNames.add(name);
      botNames.push(name);
    }
  }
  if (count <= 0) return { count: 0 };
  if (botNames.length === 0) return { count, summary: `还有 ${count} 条更早通知` };
  if (botNames.length <= 2) {
    return { count, summary: `还有 ${count} 条更早通知 · 来自 ${botNames.join("、")}` };
  }
  return { count, summary: `还有 ${count} 条更早通知 · 来自 ${botNames.slice(0, 2).join("、")} 等` };
}

function isSameNotification(a: Pick<BubbleEntry, "id" | "attentionId">, b: Pick<BubbleEntry, "id" | "attentionId">): boolean {
  return a.id === b.id || Boolean(b.attentionId && a.attentionId === b.attentionId);
}

/**
 * Pure, clock-driven state machine for stacked desktop pet notification bubbles.
 * - Stacks up to `maxVisible` (default 4) bubbles from the pet upward without preempting/flickering.
 * - Keeps persistent approvals pinned near the pet anchor and never evicts them on overflow.
 * - Tracks independent TTL expiry and per-bubble hover pause/resume for each bubble.
 * - Folds earliest non-persistent bubbles into an overflow summary when exceeding the stack cap.
 */
export class PetBubbleQueue {
  private readonly maxVisible: number;
  private visible: BubbleEntry[] = [];
  private overflow: BubbleEntry[] = [];
  private hoveredIds = new Set<string>();
  private dismissedIds = new Set<string>();

  constructor(options?: PetBubbleQueueOptions) {
    const raw = options?.maxVisible ?? MAX_VISIBLE_BUBBLES;
    this.maxVisible = Math.max(1, Math.min(MAX_VISIBLE_BUBBLES, Math.floor(raw)));
  }

  private rememberDismissed(id: string) {
    if (this.dismissedIds.has(id)) return;
    if (this.dismissedIds.size >= MAX_DISMISSED_IDS) {
      const oldest = this.dismissedIds.values().next().value;
      if (oldest !== undefined) this.dismissedIds.delete(oldest);
    }
    this.dismissedIds.add(id);
  }

  private pauseEntry(entry: BubbleEntry, now: number) {
    if (entry.persistent) return;
    if (entry.expiresAt !== null) {
      entry.pausedRemainingMs = Math.max(0, entry.expiresAt - now);
      entry.expiresAt = null;
    }
  }

  private resumeEntry(entry: BubbleEntry, now: number) {
    if (entry.persistent) {
      entry.pausedRemainingMs = null;
      entry.expiresAt = null;
      return;
    }
    const baseRemaining = entry.pausedRemainingMs ?? 0;
    entry.pausedRemainingMs = null;
    entry.expiresAt = now + Math.max(baseRemaining, BUBBLE_HOVER_LEAVE_MS);
  }

  private insertVisible(entry: BubbleEntry) {
    if (entry.persistent) {
      this.visible.unshift(entry);
    } else {
      // Keep persistent approvals pinned closest to the pet; stack newer non-persistent bubbles immediately above them.
      let insertAt = 0;
      while (insertAt < this.visible.length && this.visible[insertAt]!.persistent) {
        insertAt += 1;
      }
      this.visible.splice(insertAt, 0, entry);
    }
  }

  private pushOverflow(entry: BubbleEntry) {
    if (entry.kind === "voice_toast") return;
    this.hoveredIds.delete(entry.id);
    if (entry.pausedRemainingMs !== null && !entry.persistent) {
      entry.expiresAt = entry.arrivedAt + (bubbleTtlMs(entry.kind) ?? BUBBLE_HOVER_LEAVE_MS);
      entry.pausedRemainingMs = null;
    }
    this.overflow.unshift(entry);
    if (this.overflow.length > MAX_OVERFLOW_BUBBLES) {
      // Drop oldest non-persistent overflow entry first so approvals are never lost.
      let dropIdx = -1;
      for (let i = this.overflow.length - 1; i >= 0; i--) {
        if (!this.overflow[i]!.persistent) {
          dropIdx = i;
          break;
        }
      }
      this.overflow.splice(dropIdx >= 0 ? dropIdx : this.overflow.length - 1, 1);
    }
  }

  private enforceVisibleCap() {
    while (this.visible.length > this.maxVisible) {
      // Fold the oldest non-persistent visible bubble first (top of stack) so approvals remain visible.
      let evictIdx = -1;
      for (let i = this.visible.length - 1; i >= 0; i--) {
        if (!this.visible[i]!.persistent) {
          evictIdx = i;
          break;
        }
      }
      const idx = evictIdx >= 0 ? evictIdx : this.visible.length - 1;
      const [evicted] = this.visible.splice(idx, 1);
      if (evicted) this.pushOverflow(evicted);
    }
  }

  private refillFromOverflow(now: number) {
    this.pruneExpiredOverflow(now);
    while (this.visible.length < this.maxVisible && this.overflow.length > 0) {
      // Prefer persistent approvals first, otherwise newest unexpired folded bubble.
      let bestIdx = 0;
      for (let i = 1; i < this.overflow.length; i++) {
        if (this.overflow[i]!.persistent && !this.overflow[bestIdx]!.persistent) {
          bestIdx = i;
        }
      }
      const [promoted] = this.overflow.splice(bestIdx, 1);
      if (!promoted) break;
      if (promoted.persistent) {
        let insertAt = 0;
        while (insertAt < this.visible.length && this.visible[insertAt]!.persistent) {
          insertAt += 1;
        }
        this.visible.splice(insertAt, 0, promoted);
      } else {
        // Place promoted earlier bubble at the oldest visible position (top of stack).
        this.visible.push(promoted);
      }
    }
  }

  private pruneExpiredOverflow(now: number): boolean {
    const before = this.overflow.length;
    this.overflow = this.overflow.filter(
      (entry) => entry.persistent || entry.expiresAt === null || now < entry.expiresAt,
    );
    return this.overflow.length !== before;
  }

  enqueue(event: PetNotificationEvent, now: number): boolean {
    if (this.dismissedIds.has(event.id)) return false;
    this.pruneExpiredOverflow(now);

    const incoming = entryFromEvent(event, now);

    // Replace any transient voice_toast once a real notification arrives.
    const toastIds = this.visible.filter((v) => v.kind === "voice_toast").map((v) => v.id);
    if (toastIds.length > 0) {
      this.visible = this.visible.filter((v) => v.kind !== "voice_toast");
      for (const id of toastIds) this.hoveredIds.delete(id);
    }

    // Update duplicate notification/approval in place without creating a second stacked card.
    const existingVisIdx = this.visible.findIndex((item) => isSameNotification(item, incoming));
    if (existingVisIdx >= 0) {
      const existing = this.visible[existingVisIdx]!;
      const wasHovered = this.hoveredIds.has(existing.id);
      const updated: BubbleEntry = {
        ...incoming,
        count: existing.count,
        sawUnread: existing.sawUnread,
      };
      if (wasHovered) {
        this.hoveredIds.delete(existing.id);
        this.hoveredIds.add(updated.id);
        this.pauseEntry(updated, now);
      }
      this.visible[existingVisIdx] = updated;
      return true;
    }

    // Remove matching entry from overflow if an update re-surfaces it.
    this.overflow = this.overflow.filter((item) => !isSameNotification(item, incoming));

    this.insertVisible(incoming);
    this.enforceVisibleCap();
    return true;
  }

  enqueueVoiceToast(
    bot: { id: string; name: string; color: string },
    body: string,
    now: number,
    options?: { idPrefix?: string; ttlMs?: number; badgeLabel?: string },
  ): boolean {
    // Low-priority voice feedback never competes with active business/approval notifications.
    if (this.visible.some((item) => item.kind !== "voice_toast")) return false;
    const prefix = options?.idPrefix ?? "voice";
    const id = `${prefix}:${bot.id}:${now}`;
    const entry: BubbleEntry = {
      id,
      kind: "voice_toast",
      botId: bot.id,
      botName: bot.name,
      botColor: bot.color,
      ...(options?.badgeLabel ? { badgeLabel: options.badgeLabel } : {}),
      body,
      count: 1,
      createdAt: now,
      arrivedAt: now,
      persistent: false,
      expiresAt: computeExpiry("voice_toast", now, options?.ttlMs),
      pausedRemainingMs: null,
      sawUnread: false,
    };
    const wasHovered = this.visible.some((item) => this.hoveredIds.has(item.id));
    this.hoveredIds.clear();
    if (wasHovered) {
      this.hoveredIds.add(id);
      this.pauseEntry(entry, now);
    }
    this.visible = [entry];
    return true;
  }

  /**
   * Pauses or resumes auto-dismiss countdown.
   * - When `bubbleId` is provided: pauses only that bubble (and resumes any previously hovered sibling).
   * - When `bubbleId` is omitted: applies hover pause/resume across all visible bubbles.
   */
  setHovered(hovered: boolean, now: number, bubbleId?: string): boolean {
    if (hovered) {
      if (bubbleId) {
        const target = this.visible.find((item) => item.id === bubbleId);
        if (!target) return false;
        let changed = false;
        for (const item of this.visible) {
          if (item.id === bubbleId) {
            if (!this.hoveredIds.has(item.id)) {
              this.hoveredIds.add(item.id);
              this.pauseEntry(item, now);
              changed = true;
            }
          } else if (this.hoveredIds.delete(item.id)) {
            this.resumeEntry(item, now);
            changed = true;
          }
        }
        return changed;
      }

      if (this.visible.length === 0) return false;
      let changed = false;
      for (const item of this.visible) {
        if (!this.hoveredIds.has(item.id)) {
          this.hoveredIds.add(item.id);
          this.pauseEntry(item, now);
          changed = true;
        }
      }
      return changed;
    }

    if (bubbleId) {
      if (!this.hoveredIds.delete(bubbleId)) return false;
      const target = this.visible.find((item) => item.id === bubbleId);
      if (target) this.resumeEntry(target, now);
      return true;
    }

    if (this.hoveredIds.size === 0) return false;
    const prevIds = [...this.hoveredIds];
    this.hoveredIds.clear();
    for (const id of prevIds) {
      const target = this.visible.find((item) => item.id === id);
      if (target) this.resumeEntry(target, now);
    }
    return true;
  }

  tick(now: number): boolean {
    let changed = this.pruneExpiredOverflow(now);
    const remaining: BubbleEntry[] = [];
    for (const entry of this.visible) {
      const hovered = this.hoveredIds.has(entry.id);
      if (!entry.persistent && !hovered && entry.expiresAt !== null && now >= entry.expiresAt) {
        this.hoveredIds.delete(entry.id);
        changed = true;
        continue;
      }
      remaining.push(entry);
    }
    if (remaining.length !== this.visible.length) {
      this.visible = remaining;
      this.refillFromOverflow(now);
    }
    return changed;
  }

  /**
   * Dismisses one specific bubble (or clears all when `bubbleId` is omitted).
   * Never marks any Bot read; callers decide whether to navigate/markRead.
   */
  dismiss(bubbleId?: string, now = Date.now()): boolean {
    if (this.visible.length === 0 && this.overflow.length === 0) return false;
    if (!bubbleId) {
      for (const item of this.visible) this.rememberDismissed(item.id);
      this.visible = [];
      this.overflow = [];
      this.hoveredIds.clear();
      return true;
    }

    const visIdx = this.visible.findIndex((item) => item.id === bubbleId);
    if (visIdx >= 0) {
      this.visible.splice(visIdx, 1);
      this.hoveredIds.delete(bubbleId);
      this.rememberDismissed(bubbleId);
      this.refillFromOverflow(now);
      return true;
    }

    const overIdx = this.overflow.findIndex((item) => item.id === bubbleId);
    if (overIdx >= 0) {
      this.overflow.splice(overIdx, 1);
      this.rememberDismissed(bubbleId);
      return true;
    }
    return false;
  }

  reconcile(context: PetBubbleReconcileContext, now: number): boolean {
    if (context.dnd) {
      if (this.visible.length === 0 && this.overflow.length === 0) return false;
      this.visible = [];
      this.overflow = [];
      this.hoveredIds.clear();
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
    this.overflow = this.overflow.filter(keepEntry);
    this.visible = this.visible.filter((entry) => {
      const kept = keepEntry(entry);
      if (!kept) this.hoveredIds.delete(entry.id);
      return kept;
    });
    this.refillFromOverflow(now);
    return this.snapshotKey() !== prevKey;
  }

  clear() {
    this.visible = [];
    this.overflow = [];
    this.hoveredIds.clear();
    this.dismissedIds.clear();
  }

  isHovered(bubbleId?: string): boolean {
    if (bubbleId) return this.hoveredIds.has(bubbleId);
    return this.hoveredIds.size > 0;
  }

  nextExpiryAt(): number | null {
    let earliest: number | null = null;
    const consider = (entry: BubbleEntry, skipHovered: boolean) => {
      if (entry.persistent || entry.expiresAt === null) return;
      if (skipHovered && this.hoveredIds.has(entry.id)) return;
      if (earliest === null || entry.expiresAt < earliest) {
        earliest = entry.expiresAt;
      }
    };
    for (const entry of this.visible) consider(entry, true);
    for (const entry of this.overflow) consider(entry, false);
    return earliest;
  }

  activeEntry(): Readonly<BubbleEntry> | null {
    return this.visible[0] ?? null;
  }

  renderStack(): PetBubbleStackRenderState {
    const bubbles = this.visible.map(toRenderState);
    const { count, summary } = formatOverflowSummary(this.overflow);
    return {
      bubbles,
      overflowCount: count,
      ...(summary ? { overflowSummary: summary } : {}),
    };
  }

  renderState(): PetBubbleRenderState | undefined {
    return this.renderStack().bubbles[0];
  }

  private snapshotKey(): string {
    const stack = this.renderStack();
    const parts = stack.bubbles.map((state) =>
      [
        state.id,
        state.kind,
        state.botId,
        state.botName,
        state.botColor,
        state.badgeLabel ?? "",
        state.body,
        state.fullBody ?? "",
        state.count,
        state.workId ?? "",
        state.attentionId ?? "",
        state.persistent ? 1 : 0,
      ].join("\u001f"),
    );
    return `${stack.overflowCount}|${stack.overflowSummary ?? ""}|${parts.join("\u001e")}`;
  }
}

export type PetTaskReminderKind = "running" | "unseen";

export interface PetTaskReminderSyncInput {
  active: boolean;
  dnd: boolean;
  /** True while real notifications, voice capture, or the pet task list are already open. */
  suppressed: boolean;
  runningCount: number;
  unseenCount: number;
}

export function isTaskReminderBubbleId(bubbleId: string): boolean {
  return bubbleId.startsWith("task_reminder:");
}

export function taskReminderKindFromBubbleId(bubbleId: string): PetTaskReminderKind | null {
  if (bubbleId.startsWith("task_reminder:running:")) return "running";
  if (bubbleId.startsWith("task_reminder:unseen:")) return "unseen";
  return null;
}

export function formatTaskReminderBody(kind: PetTaskReminderKind, count: number): string {
  const n = Math.max(0, Math.floor(count));
  return kind === "running"
    ? `正在进行 ${n} 个任务`
    : `有 ${n} 个任务已完成未看`;
}

/**
 * Pure, clock-driven state machine for periodic proactive desktop pet task reminders:
 * - Shows a lightweight clickable bubble for `durationMs` (default 7s), then waits `intervalMs`
 *   (default 11s) quietly before the next reminder so the cadence stays calm and clickable.
 * - Pauses auto-dismiss while hovered and resumes cleanly after the pointer leaves.
 * - Alternates between "running" and "unseen" when both are non-zero.
 * - Stays completely silent (and immediately withdraws any active reminder) when both counts are 0,
 *   or while DND / voice / higher-priority notifications / pet task list are active.
 */
export class PetTaskReminderController {
  private readonly intervalMs: number;
  private readonly durationMs: number;
  private phase: "quiet" | "showing" = "quiet";
  private activeKind: PetTaskReminderKind | null = null;
  private activeId: string | null = null;
  private lastShownKind: PetTaskReminderKind | null = null;
  private runningCount = 0;
  private unseenCount = 0;
  private eligible = false;
  private hideAt: number | null = null;
  private nextTriggerAt: number | null = null;
  private hovered = false;
  private pausedRemainingMs: number | null = null;
  private seq = 0;

  constructor(options?: { intervalMs?: number; durationMs?: number }) {
    this.intervalMs = Math.max(1_000, options?.intervalMs ?? TASK_REMINDER_INTERVAL_MS);
    this.durationMs = Math.max(500, options?.durationMs ?? TASK_REMINDER_DURATION_MS);
  }

  private countFor(kind: PetTaskReminderKind): number {
    return kind === "running" ? this.runningCount : this.unseenCount;
  }

  private pickNextKind(): PetTaskReminderKind | null {
    const hasRunning = this.runningCount > 0;
    const hasUnseen = this.unseenCount > 0;
    if (hasRunning && hasUnseen) {
      return this.lastShownKind === "running" ? "unseen" : "running";
    }
    if (hasRunning) return "running";
    if (hasUnseen) return "unseen";
    return null;
  }

  private hideToQuiet(nextTriggerAt: number | null): boolean {
    const wasShowing = this.phase === "showing";
    this.phase = "quiet";
    this.activeKind = null;
    this.activeId = null;
    this.hideAt = null;
    this.hovered = false;
    this.pausedRemainingMs = null;
    this.nextTriggerAt = nextTriggerAt;
    return wasShowing;
  }

  sync(input: PetTaskReminderSyncInput, now: number): boolean {
    const prevKey = this.snapshotKey();
    this.runningCount = Math.max(0, Math.floor(input.runningCount));
    this.unseenCount = Math.max(0, Math.floor(input.unseenCount));
    const hasAny = this.runningCount > 0 || this.unseenCount > 0;
    this.eligible = input.active && !input.dnd && !input.suppressed && hasAny;

    if (!input.active || input.dnd || !hasAny) {
      this.hideToQuiet(null);
      if (!hasAny) this.lastShownKind = null;
      return this.snapshotKey() !== prevKey;
    }

    if (input.suppressed) {
      this.hideToQuiet(null);
      return this.snapshotKey() !== prevKey;
    }

    if (this.phase === "showing") {
      if (!this.activeKind || this.countFor(this.activeKind) <= 0) {
        this.hideToQuiet(now + this.intervalMs);
      }
      return this.snapshotKey() !== prevKey;
    }

    if (this.nextTriggerAt === null) {
      this.nextTriggerAt = now + this.intervalMs;
    }
    return this.snapshotKey() !== prevKey;
  }

  tick(now: number): boolean {
    if (!this.eligible) return false;
    if (this.phase === "showing") {
      if (!this.hovered && this.hideAt !== null && now >= this.hideAt) {
        return this.hideToQuiet(now + this.intervalMs);
      }
      return false;
    }

    if (this.nextTriggerAt !== null && now >= this.nextTriggerAt) {
      const nextKind = this.pickNextKind();
      if (!nextKind) {
        this.nextTriggerAt = null;
        return false;
      }
      this.seq += 1;
      this.phase = "showing";
      this.activeKind = nextKind;
      this.activeId = `task_reminder:${nextKind}:${this.seq}`;
      this.lastShownKind = nextKind;
      this.hideAt = now + this.durationMs;
      this.nextTriggerAt = null;
      this.hovered = false;
      this.pausedRemainingMs = null;
      return true;
    }
    return false;
  }

  setHovered(hovered: boolean, now: number, bubbleId?: string): boolean {
    if (this.phase !== "showing" || !this.activeId) return false;
    if (bubbleId && bubbleId !== this.activeId) return false;
    if (hovered) {
      if (this.hovered) return false;
      this.hovered = true;
      if (this.hideAt !== null) {
        this.pausedRemainingMs = Math.max(0, this.hideAt - now);
        this.hideAt = null;
      }
      return true;
    }
    if (!this.hovered) return false;
    this.hovered = false;
    const base = this.pausedRemainingMs ?? 0;
    this.pausedRemainingMs = null;
    this.hideAt = now + Math.max(base, TASK_REMINDER_HOVER_LEAVE_MS);
    return true;
  }

  dismiss(bubbleId?: string, now = Date.now()): boolean {
    if (this.phase !== "showing" || !this.activeId) return false;
    if (bubbleId && bubbleId !== this.activeId) return false;
    const nextAt = this.eligible ? now + this.intervalMs : null;
    return this.hideToQuiet(nextAt);
  }

  nextTickAt(): number | null {
    if (!this.eligible) return null;
    if (this.phase === "showing") {
      return this.hovered ? null : this.hideAt;
    }
    return this.nextTriggerAt;
  }

  renderBubble(): PetBubbleRenderState | undefined {
    if (this.phase !== "showing" || !this.activeKind || !this.activeId) return undefined;
    const count = this.countFor(this.activeKind);
    if (count <= 0) return undefined;
    const isRunning = this.activeKind === "running";
    return {
      id: this.activeId,
      kind: isRunning ? "task_reminder_running" : "task_reminder_unseen",
      botId: "__task_reminder__",
      botName: isRunning ? "进行中" : "已完成未看",
      botColor: isRunning ? "#6A2CF0" : "#10B981",
      badgeLabel: isRunning ? "进行中" : "已完成未看",
      body: formatTaskReminderBody(this.activeKind, count),
      count: 1,
      persistent: false,
    };
  }

  clear() {
    this.phase = "quiet";
    this.activeKind = null;
    this.activeId = null;
    this.lastShownKind = null;
    this.runningCount = 0;
    this.unseenCount = 0;
    this.eligible = false;
    this.hideAt = null;
    this.nextTriggerAt = null;
    this.hovered = false;
    this.pausedRemainingMs = null;
  }

  private snapshotKey(): string {
    const b = this.renderBubble();
    return b ? `${b.id}|${b.kind}|${b.body}` : "";
  }
}
