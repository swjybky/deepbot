import { machineOf } from './core-machine';

/**
 * Which herdr-core each terminal lives on, by that core's permanent id
 * (X: @Orz_C). Several computers whose hc's are connected to each other
 * (`hc machine add`) each list every terminal of the mesh: computer A's
 * Alma has B's `t7` as `box/t7`, B's own as `t7`. A phone paired with both
 * showed the same agent twice, under two titles. The name (`box`) is A's
 * own for the connection and means nothing to B, but each core has an id
 * of its own (hello's `core.id`) that every core connected to it knows
 * (`machine.list`'s `id`). Each pane is sent with the id of the core it
 * lives on (`machine_id`), so a phone paired with both reads the two rows
 * as one terminal and keeps the one B's own Alma serves.
 */
export interface CoreIds {
    /** This computer's core. */
    self: string | null;
    /** The other machines' cores, by this core's name for each. */
    machines: ReadonlyMap<string, string>;
}

const EMPTY: CoreIds = { self: null, machines: new Map() };

/** What `hello` and `machine.list` say; either may be missing (an older hc, a failed ask). */
export function readCoreIds(hello: unknown, listed: unknown): CoreIds {
    const id = (hello as { core?: { id?: unknown } } | null)?.core?.id;
    const machines = new Map<string, string>();
    const list = (listed as { machines?: unknown } | null)?.machines;
    if (Array.isArray(list)) {
        for (const m of list as { name?: unknown; id?: unknown }[]) {
            if (typeof m?.name === 'string' && m.name && typeof m.id === 'string' && m.id) machines.set(m.name, m.id);
        }
    }
    return { self: typeof id === 'string' && id ? id : null, machines };
}

/** The core a terminal address (`t7`, `box/t7`) lives on; null while unknown. */
export function machineIdOf(address: string, ids: CoreIds): string | null {
    const name = machineOf(address);
    return name ? (ids.machines.get(name) ?? null) : ids.self;
}

/**
 * A terminal as one key across the computers of a mesh, as the phone reads
 * its pane (`machine_id|t7`, HerdrPane.meshKey): the core it lives on and
 * its address there. `own` when it lives on this computer. Null while its
 * core is unknown.
 */
export function meshOf(address: string, core: string | null): { core: string; key: string; own: boolean } | null {
    if (!core) return null;
    const name = machineOf(address);
    return { core, key: `${core}|${name ? address.slice(name.length + 1) : address}`, own: !name };
}

function same(a: CoreIds, b: CoreIds): boolean {
    if (a.self !== b.self || a.machines.size !== b.machines.size) return false;
    for (const [k, v] of a.machines) if (b.machines.get(k) !== v) return false;
    return true;
}

/** How often the ids are asked again once known, and while one is missing. */
const KNOWN_MS = 60_000;
const MISSING_MS = 10_000;

/**
 * The ids, asked of hc in the background: reading one never waits, and a
 * change is reported so the snapshot is sent again with it.
 */
export class HerdrCoreIds {
    private ids: CoreIds = EMPTY;
    private askedAt = -Infinity;
    private asking: Promise<void> | null = null;

    constructor(
        private readonly call: (method: string, params: unknown, timeoutMs: number) => Promise<unknown>,
        private readonly changed: () => void,
        private readonly now: () => number = Date.now
    ) {}

    /** The core `address` lives on, as last read; asks again when due. */
    of(address: string): string | null {
        const id = machineIdOf(address, this.ids);
        if (!this.asking && this.now() - this.askedAt >= (id ? KNOWN_MS : MISSING_MS)) void this.refresh();
        return id;
    }

    refresh(): Promise<void> {
        if (this.asking) return this.asking;
        this.askedAt = this.now();
        this.asking = (async () => {
            const [hello, listed] = await Promise.all([
                this.call('hello', {}, 5_000).catch(() => null),
                this.call('machine.list', {}, 5_000).catch(() => null),
            ]);
            const read = readCoreIds(hello, listed);
            // A failed ask keeps what was known.
            const next: CoreIds = { self: read.self ?? this.ids.self, machines: listed ? read.machines : this.ids.machines };
            if (!same(next, this.ids)) {
                this.ids = next;
                this.changed();
            }
        })().finally(() => {
            this.asking = null;
        });
        return this.asking;
    }
}
