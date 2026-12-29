import fs from 'fs';
import path from 'path';

export interface HerdrMuteList {
    workspaces: string[];
    tabs: string[];
}

/**
 * Workspaces and tabs the phone asked not to be buzzed about. Kept in a
 * file so a restart doesn't bring the noise back.
 */
export class HerdrMutes {
    private workspaces: Set<string>;
    private tabs: Set<string>;

    constructor(private readonly file: string) {
        const saved = HerdrMutes.read(file);
        this.workspaces = new Set(saved.workspaces);
        this.tabs = new Set(saved.tabs);
    }

    /** Muted by its own tab or by the workspace it is in. */
    has(workspaceId: string | undefined, tabId?: string): boolean {
        return (!!workspaceId && this.workspaces.has(workspaceId)) || (!!tabId && this.tabs.has(tabId));
    }

    list(): HerdrMuteList {
        return { workspaces: [...this.workspaces].sort(), tabs: [...this.tabs].sort() };
    }

    set(workspaceId: string, muted: boolean): HerdrMuteList {
        return this.toggle(this.workspaces, workspaceId, muted);
    }

    setTab(tabId: string, muted: boolean): HerdrMuteList {
        return this.toggle(this.tabs, tabId, muted);
    }

    /**
     * go-bridge(b77): the list the Go server just wrote to the file; Node
     * keeps deciding each alert from it.
     */
    replace(list: HerdrMuteList): void {
        this.workspaces = new Set(list.workspaces);
        this.tabs = new Set(list.tabs);
    }

    private toggle(ids: Set<string>, id: string, muted: boolean): HerdrMuteList {
        if (muted) ids.add(id);
        else ids.delete(id);
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify(this.list()));
        } catch {
            /* the choice only lasts this run */
        }
        return this.list();
    }

    private static read(file: string): HerdrMuteList {
        const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
        try {
            const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
            // Before tabs could be muted the file was the workspaces alone.
            if (Array.isArray(v)) return { workspaces: strings(v), tabs: [] };
            const o = (v ?? {}) as Partial<Record<keyof HerdrMuteList, unknown>>;
            return { workspaces: strings(o.workspaces), tabs: strings(o.tabs) };
        } catch {
            return { workspaces: [], tabs: [] };
        }
    }
}
