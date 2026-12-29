import fs from 'fs';
import path from 'path';

export interface HerdrThreadGroup {
    id: string;
    name: string;
}

const GROUP_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const GROUP_NAME_MAX = 80;

export function cleanThreadGroupName(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    // Replace Unicode control characters with space, trim, cap at 80 code points.
    const cleaned = raw.replace(/\p{Cc}/gu, ' ').trim();
    if (!cleaned) return '';
    const chars = Array.from(cleaned);
    return (chars.length > GROUP_NAME_MAX ? chars.slice(0, GROUP_NAME_MAX).join('') : cleaned).trim();
}

export function cleanThreadGroup(v: unknown): HerdrThreadGroup | null {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const rec = v as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!GROUP_ID_RE.test(id)) return null;
    const name = cleanThreadGroupName(rec.name);
    if (!name) return null;
    return { id, name };
}

/**
 * User- or agent-defined thread groups on this computer (tabId -> {id, name}).
 * Kept on disk so desktop, iOS and Android show the same groups.
 */
export class HerdrGroups {
    private byTab: Record<string, HerdrThreadGroup>;

    constructor(private readonly file: string) {
        this.byTab = HerdrGroups.read(file);
    }

    list(): Record<string, HerdrThreadGroup> {
        const out: Record<string, HerdrThreadGroup> = {};
        for (const k of Object.keys(this.byTab).sort()) {
            out[k] = { ...this.byTab[k] };
        }
        return out;
    }

    get(tabId: string): HerdrThreadGroup | null {
        const g = this.byTab[tabId];
        return g ? { ...g } : null;
    }

    set(tabId: string, group: HerdrThreadGroup | null): Record<string, HerdrThreadGroup> {
        return this.setMany([tabId], group);
    }

    setMany(tabIds: string[], group: HerdrThreadGroup | null): Record<string, HerdrThreadGroup> {
        const next: Record<string, HerdrThreadGroup> = { ...this.byTab };
        if (group === null) {
            for (const tid of tabIds) {
                if (tid) delete next[tid];
            }
        } else {
            const clean = cleanThreadGroup(group);
            if (!clean) return this.list();
            for (const tid of Object.keys(next)) {
                if (next[tid].id === clean.id) next[tid] = clean;
            }
            for (const tid of tabIds) {
                if (tid) next[tid] = clean;
            }
        }
        return this.save(next);
    }

    rename(id: string, name: string): Record<string, HerdrThreadGroup> {
        const clean = cleanThreadGroup({ id, name });
        if (!clean) return this.list();
        const next: Record<string, HerdrThreadGroup> = { ...this.byTab };
        for (const tid of Object.keys(next)) {
            if (next[tid].id === clean.id) next[tid] = clean;
        }
        return this.save(next);
    }

    dissolve(id: string): Record<string, HerdrThreadGroup> {
        const gid = id.trim();
        if (!gid) return this.list();
        const next: Record<string, HerdrThreadGroup> = { ...this.byTab };
        for (const tid of Object.keys(next)) {
            if (next[tid].id === gid) delete next[tid];
        }
        return this.save(next);
    }

    setAll(raw: unknown): Record<string, HerdrThreadGroup> {
        return this.save(HerdrGroups.cleanMap(raw));
    }

    /** go-bridge: the map the Go server just wrote; Node keeps it for /ws/herdr. */
    replace(raw: unknown): void {
        this.byTab = HerdrGroups.cleanMap(raw);
    }

    private save(next: Record<string, HerdrThreadGroup>): Record<string, HerdrThreadGroup> {
        const sorted: Record<string, HerdrThreadGroup> = {};
        for (const k of Object.keys(next).sort()) sorted[k] = next[k];
        this.byTab = sorted;
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify(this.byTab));
        } catch {
            /* groups only last this run */
        }
        return this.list();
    }

    static cleanMap(raw: unknown): Record<string, HerdrThreadGroup> {
        const out: Record<string, HerdrThreadGroup> = {};
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
            const tab = k.trim();
            if (!tab) continue;
            const g = cleanThreadGroup(v);
            if (g) out[tab] = g;
        }
        return out;
    }

    private static read(file: string): Record<string, HerdrThreadGroup> {
        try {
            return HerdrGroups.cleanMap(JSON.parse(fs.readFileSync(file, 'utf8')));
        } catch {
            return {};
        }
    }
}
