import type { HerdrStatusChange } from './hub';

/** A pane this young is still starting its agent: what it flips through is no turn of the user's. */
export const PHONE_ALERT_STARTUP_MS = 20_000;
/** A blocked pane that last worked longer ago than this was redrawn, not stopped on a question. */
export const PHONE_ALERT_BLOCKED_AFTER_WORK_MS = 120_000;
/** A second Finished from the same pane this soon is the same turn settling. */
export const PHONE_ALERT_DONE_COOLDOWN_MS = 60_000;

/**
 * Which herdr status changes reach the phone as a push. A pane pushed as
 * it was being opened, before anyone asked it anything, idle panes pushed
 * Needs your input, and one turn could finish twice (Discord: xiangri1124).
 * Takes every change, `working` included, so it knows when each pane last
 * worked.
 */
export class PhoneAlertGate {
    private readonly born = new Map<string, number>();
    private readonly worked = new Map<string, number>();
    private readonly finished = new Map<string, number>();
    private started = false;

    /** The panes of a snapshot: a pane new since the first one was just opened. */
    seen(paneIds: string[], now: number): void {
        const live = new Set(paneIds);
        for (const id of paneIds) if (!this.born.has(id)) this.born.set(id, this.started ? now : 0);
        for (const map of [this.born, this.worked, this.finished]) for (const id of map.keys()) if (!live.has(id)) map.delete(id);
        this.started = true;
    }

    allow(change: HerdrStatusChange, now: number): boolean {
        const id = change.pane_id;
        if (!this.born.has(id)) this.born.set(id, this.started ? now : 0);
        if (change.to === 'working') {
            this.worked.set(id, now);
            return false;
        }
        if (change.to !== 'blocked' && !(change.to === 'done' && change.from === 'working')) return false;
        if (now - (this.born.get(id) ?? 0) < PHONE_ALERT_STARTUP_MS) return false;
        if (change.to === 'blocked') {
            const worked = this.worked.get(id);
            return change.from === 'working' || (worked !== undefined && now - worked <= PHONE_ALERT_BLOCKED_AFTER_WORK_MS);
        }
        const last = this.finished.get(id);
        if (last !== undefined && now - last < PHONE_ALERT_DONE_COOLDOWN_MS) return false;
        this.finished.set(id, now);
        return true;
    }
}
