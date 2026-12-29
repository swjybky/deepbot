// Topology deltas on /ws/herdr?delta=1. herdr's snapshot is ~170 KB on a
// busy computer (100+ panes) and changes several times a minute, usually in
// one pane; another computer watching through the relay got all of it every
// time. A client that asks for deltas gets the whole snapshot first, then only
// the list entries and fields that changed, numbered by `seq`. Anything that
// breaks the chain (a skipped frame, herdr going offline, a reconnect) is
// followed by a whole snapshot again. The server is electron/herdr/index.ts;
// the native app applies them in desktop-native/internal/herdr/delta.go.

/** The lists sent entry by entry, and the field naming each entry. */
export const DELTA_LISTS: Record<string, string> = {
    workspaces: 'workspace_id',
    tabs: 'tab_id',
    panes: 'pane_id',
    layouts: 'tab_id',
    agents: 'pane_id',
};

export interface ListDelta {
    /** Entries new or changed, whole. */
    upsert?: Record<string, unknown>[];
    /** Ids of entries gone. */
    remove?: string[];
    /** Every id in its new order, when the order or the membership changed. */
    order?: string[];
}

export interface SnapshotDelta {
    /** Top-level fields with new values (a list that can't go entry by entry comes whole here). */
    set?: Record<string, unknown>;
    /** Top-level fields gone. */
    unset?: string[];
    lists?: Record<string, ListDelta>;
}

export interface SnapshotDeltaMessage extends SnapshotDelta {
    type: 'snapshot_delta';
    /** One more than the `seq` of the message it applies to. */
    seq: number;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** Ids of a list in order, or null when an entry has no id or one repeats. */
function idsOf(list: unknown[], key: string): string[] | null {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const item of list) {
        const id = isObj(item) ? item[key] : undefined;
        if (typeof id !== 'string' || seen.has(id)) return null;
        seen.add(id);
        ids.push(id);
    }
    return ids;
}

const sameOrder = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

/** What turns `prev` into `next`; null when nothing changed. */
export function diffSnapshot(prev: Obj, next: Obj): SnapshotDelta | null {
    const set: Obj = {};
    const unset: string[] = [];
    const lists: Record<string, ListDelta> = {};
    for (const key of Object.keys(prev)) if (!(key in next)) unset.push(key);
    for (const [key, value] of Object.entries(next)) {
        const before = prev[key];
        const idKey = DELTA_LISTS[key];
        if (idKey && Array.isArray(value) && Array.isArray(before)) {
            const nextIds = idsOf(value, idKey);
            const prevIds = idsOf(before, idKey);
            if (nextIds && prevIds) {
                const old = new Map<string, string>();
                before.forEach((item, i) => old.set(prevIds[i], JSON.stringify(item)));
                const upsert = value.filter((item, i) => old.get(nextIds[i]) !== JSON.stringify(item)) as Obj[];
                const keep = new Set(nextIds);
                const remove = prevIds.filter(id => !keep.has(id));
                const d: ListDelta = {};
                if (upsert.length) d.upsert = upsert;
                if (remove.length) d.remove = remove;
                if (!sameOrder(prevIds, nextIds)) d.order = nextIds;
                if (d.upsert || d.remove || d.order) lists[key] = d;
                continue;
            }
        }
        if (JSON.stringify(value) !== JSON.stringify(before)) set[key] = value;
    }
    const delta: SnapshotDelta = {};
    if (Object.keys(set).length) delta.set = set;
    if (unset.length) delta.unset = unset;
    if (Object.keys(lists).length) delta.lists = lists;
    return delta.set || delta.unset || delta.lists ? delta : null;
}

/** `prev` with `delta` applied, as a new object; null when it doesn't fit (the caller asks for a whole snapshot). */
export function applySnapshotDelta(prev: Obj, delta: SnapshotDelta): Obj | null {
    const next: Obj = { ...prev };
    for (const key of delta.unset ?? []) delete next[key];
    Object.assign(next, delta.set ?? {});
    for (const [key, d] of Object.entries(delta.lists ?? {})) {
        const idKey = DELTA_LISTS[key];
        const before = prev[key];
        if (!idKey || !Array.isArray(before)) return null;
        const ids = idsOf(before, idKey);
        if (!ids) return null;
        const byId = new Map<string, unknown>(before.map((item, i) => [ids[i], item]));
        for (const id of d.remove ?? []) byId.delete(id);
        for (const item of d.upsert ?? []) {
            const id = item?.[idKey];
            if (typeof id !== 'string') return null;
            byId.set(id, item);
        }
        const order = d.order ?? ids.filter(id => byId.has(id));
        // Every entry placed exactly once: a new one needs an order naming it.
        if (order.length !== byId.size || new Set(order).size !== order.length) return null;
        const list: unknown[] = [];
        for (const id of order) {
            if (!byId.has(id)) return null;
            list.push(byId.get(id));
        }
        next[key] = list;
    }
    return next;
}

/**
 * The server's side for one socket: `sendJson` sends a message, or returns
 * false when it skipped it (the socket is backed up). Snapshots after the
 * first go out as deltas against the last one sent; a skipped one, or herdr
 * going offline, makes the next one whole again.
 */
export function snapshotSender(sendJson: (message: unknown) => boolean): (message: { type: string; snapshot?: unknown }) => void {
    let sent: Obj | null = null;
    let seq = 0;
    return message => {
        if (message.type === 'herdr') sent = null;
        if (message.type !== 'snapshot' || !isObj(message.snapshot)) return void sendJson(message);
        const next = message.snapshot;
        const delta = sent ? diffSnapshot(sent, next) : undefined;
        if (delta === null) return;
        seq++;
        const out = delta ? { type: 'snapshot_delta', seq, ...delta } : { type: 'snapshot', snapshot: next, seq };
        sent = sendJson(out) ? next : null;
    };
}
