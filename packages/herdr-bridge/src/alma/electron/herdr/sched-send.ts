/**
 * Scheduled send for a herdr chat: a message the user wrote that the server
 * types into the agent's chat by itself at a chosen time — the herdr
 * counterpart of a thread's scheduled send (../scheduledSend.ts).
 *
 * It is not a scheduled resume. A resume is the server's own "Continue" for a
 * usage limit: dropped when the agent is already working again and cancelled
 * the moment it starts. A scheduled send is the user's words, so it is never
 * dropped for that: a due send waits while the agent works or waits on the
 * user (a permission question would take the text as its answer) and goes out
 * once the agent is idle. One per chat; setting another replaces it. It is
 * cleared when sent or cancelled, kept on disk so it survives a restart, and
 * one that came due while Alma was off goes out when it starts. Panes carry it
 * as `scheduled_send`.
 *
 * Mirrored by server-go/internal/herdr/sched_send.go: change both together.
 */

import fs from 'node:fs';
import path from 'node:path';
import { MAX_AHEAD_MS, MAX_TEXT_LENGTH } from '../scheduledSend';

export type HerdrScheduledSend = {
    text: string;
    /** ms epoch when it goes out. */
    at: number;
    /** ms epoch when it was set. */
    created_at: number;
};

export const SCHED_SEND_HOLD_MS = 3_000;
export const SCHED_SEND_RETRY_MS = 30_000;
export const SCHED_SEND_MAX_TRIES = 20;
export const SCHED_SEND_BOOT_DELAY_MS = 5_000;
/** setTimeout's ceiling; a later send re-arms when it wakes. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** A request's `at`: ms epoch (number or numeric string) or an ISO 8601 time. */
export function parseSchedSendAt(v: unknown): number | null {
    if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v) : null;
    if (typeof v === 'string' && v.trim()) {
        const n = Number(v);
        if (Number.isFinite(n)) return n > 0 ? Math.round(n) : null;
        const t = Date.parse(v);
        return Number.isFinite(t) ? t : null;
    }
    return null;
}

type Entry = { send: HerdrScheduledSend; timer: ReturnType<typeof setTimeout> | null; tries: number };

export type HerdrSendSchedulerOptions = {
    /** Types text into the chat and submits it. */
    send: (paneId: string, text: string) => Promise<unknown>;
    /** The chat cannot take a message now: its agent works or waits on the user, or herdr is offline. */
    hold: (paneId: string) => boolean;
    redecorate: () => void;
    file: string | null;
    now?: () => number;
};

export class HerdrSendScheduler {
    private readonly items = new Map<string, Entry>();
    constructor(private readonly o: HerdrSendSchedulerOptions) {}

    private now(): number {
        return this.o.now ? this.o.now() : Date.now();
    }

    private arm(paneId: string, e: Entry, delayMs: number): void {
        if (e.timer) clearTimeout(e.timer);
        const d = Math.min(Math.max(delayMs, 0), MAX_TIMEOUT_MS);
        e.timer = setTimeout(() => void this.fire(paneId, e), d);
        e.timer.unref?.();
    }

    get(paneId: string): HerdrScheduledSend | null {
        const e = this.items.get(paneId);
        return e ? { ...e.send } : null;
    }

    /** Schedules text for the chat at `at`; a time already past is now. */
    set(paneId: string, rawText: unknown, at: number): { send: HerdrScheduledSend } | { error: string } {
        const text = String(rawText ?? '').trim();
        if (!text) return { error: 'text is required' };
        if ([...text].length > MAX_TEXT_LENGTH) return { error: `text is longer than ${MAX_TEXT_LENGTH} characters` };
        const now = this.now();
        if (at - now > MAX_AHEAD_MS) return { error: 'at is more than 30 days ahead' };
        const send = { text, at: Math.max(at, now), created_at: now };
        const prev = this.items.get(paneId);
        if (prev?.timer) clearTimeout(prev.timer);
        const e: Entry = { send, timer: null, tries: 0 };
        this.items.set(paneId, e);
        this.arm(paneId, e, send.at - now);
        this.save();
        this.o.redecorate();
        return { send: { ...send } };
    }

    cancel(paneId: string): boolean {
        const e = this.items.get(paneId);
        if (!e) return false;
        if (e.timer) clearTimeout(e.timer);
        this.items.delete(paneId);
        this.save();
        this.o.redecorate();
        return true;
    }

    private async fire(paneId: string, e: Entry): Promise<void> {
        if (this.items.get(paneId) !== e) return;
        const left = e.send.at - this.now();
        if (left > 1_000) return this.arm(paneId, e, left); // past setTimeout's ceiling
        if (this.o.hold(paneId)) return this.arm(paneId, e, SCHED_SEND_HOLD_MS);
        this.items.delete(paneId);
        this.save();
        this.o.redecorate();
        try {
            await this.o.send(paneId, e.send.text);
        } catch (err) {
            e.tries++;
            const why = err instanceof Error ? err.message : String(err);
            if (e.tries >= SCHED_SEND_MAX_TRIES) {
                console.warn(`[herdr] scheduled send ${paneId} given up after ${e.tries} tries: ${why}`);
                return;
            }
            console.warn(`[herdr] scheduled send ${paneId} failed (try ${e.tries}): ${why}`);
            if (this.items.has(paneId)) return; // the user set another meanwhile
            this.items.set(paneId, e);
            this.arm(paneId, e, SCHED_SEND_RETRY_MS);
            this.save();
            this.o.redecorate();
        }
    }

    private save(): void {
        if (!this.o.file) return;
        const items = [...this.items.entries()].map(([pane_id, e]) => ({ pane_id, ...e.send }));
        try {
            fs.mkdirSync(path.dirname(this.o.file), { recursive: true });
            const tmp = `${this.o.file}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify({ items }), { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(tmp, this.o.file);
        } catch {
            /* persistence is best-effort */
        }
    }

    /** Restores the sends kept on disk; one already due goes out shortly after boot. */
    load(): void {
        if (!this.o.file || !fs.existsSync(this.o.file)) return;
        try {
            const raw = JSON.parse(fs.readFileSync(this.o.file, 'utf8')) as { items?: Array<Record<string, unknown>> };
            const now = this.now();
            for (const it of raw.items ?? []) {
                const paneId = typeof it.pane_id === 'string' ? it.pane_id : '';
                const text = typeof it.text === 'string' ? it.text.trim() : '';
                const at = typeof it.at === 'number' && Number.isFinite(it.at) ? it.at : 0;
                if (!paneId || !text || at <= 0) continue;
                const created = typeof it.created_at === 'number' && it.created_at > 0 ? it.created_at : at;
                const e: Entry = { send: { text, at, created_at: created }, timer: null, tries: 0 };
                this.items.set(paneId, e);
                this.arm(paneId, e, Math.max(at - now, SCHED_SEND_BOOT_DELAY_MS));
            }
        } catch {
            /* ignore a corrupt file */
        }
    }

    stopAll(): void {
        for (const e of this.items.values()) if (e.timer) clearTimeout(e.timer);
        this.items.clear();
    }
}
