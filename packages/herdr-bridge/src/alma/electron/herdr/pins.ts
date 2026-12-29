import fs from 'fs';
import path from 'path';

/**
 * The chats and workspaces pinned to the top of the agents list, in the order
 * they were pinned (tab ids and workspace ids). Kept on this computer, so every
 * client of it (the desktop, the phone) shows the same pins.
 */
export class HerdrPins {
    private tabs: string[];
    private workspaces: string[];
    private readonly workspacesFile: string;

    constructor(
        private readonly file: string,
        workspacesFile = path.join(path.dirname(file), 'pinned-workspaces.json')
    ) {
        this.workspacesFile = workspacesFile;
        this.tabs = HerdrPins.read(file);
        this.workspaces = HerdrPins.read(workspacesFile);
    }

    list(): string[] {
        return [...this.tabs];
    }

    listWorkspaces(): string[] {
        return [...this.workspaces];
    }

    /** Pins a tab last (one already pinned keeps its place) or unpins it. */
    set(tabId: string, pinned: boolean): string[] {
        if (pinned && this.tabs.includes(tabId)) return this.list();
        if (!pinned && !this.tabs.includes(tabId)) return this.list();
        return this.save(pinned ? [...this.tabs, tabId] : this.tabs.filter(id => id !== tabId));
    }

    /** The whole tab list, in a new order or with tabs that are gone left out. */
    setAll(tabs: unknown[]): string[] {
        return this.save(HerdrPins.clean(tabs));
    }

    /** Pins a workspace last (one already pinned keeps its place) or unpins it. */
    setWorkspace(workspaceId: string, pinned: boolean): string[] {
        if (pinned && this.workspaces.includes(workspaceId)) return this.listWorkspaces();
        if (!pinned && !this.workspaces.includes(workspaceId)) return this.listWorkspaces();
        return this.saveWorkspaces(pinned ? [...this.workspaces, workspaceId] : this.workspaces.filter(id => id !== workspaceId));
    }

    /** The whole workspace list, in a new order or with workspaces that are gone left out. */
    setAllWorkspaces(workspaces: unknown[]): string[] {
        return this.saveWorkspaces(HerdrPins.clean(workspaces));
    }

    /**
     * go-bridge: the lists the Go server just wrote to the files; Node keeps
     * them to send to sockets that connect.
     */
    replace(tabs: string[], workspaces?: string[]): void {
        this.tabs = HerdrPins.clean(tabs);
        if (workspaces !== undefined) this.workspaces = HerdrPins.clean(workspaces);
    }

    private save(tabs: string[]): string[] {
        this.tabs = tabs;
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify(this.tabs));
        } catch {
            /* the pins only last this run */
        }
        return this.list();
    }

    private saveWorkspaces(workspaces: string[]): string[] {
        this.workspaces = workspaces;
        try {
            fs.mkdirSync(path.dirname(this.workspacesFile), { recursive: true });
            fs.writeFileSync(this.workspacesFile, JSON.stringify(this.workspaces));
        } catch {
            /* the pins only last this run */
        }
        return this.listWorkspaces();
    }

    /** Strings only, each once, none empty. */
    static clean(tabs: unknown[]): string[] {
        const out: string[] = [];
        for (const t of tabs) if (typeof t === 'string' && t && !out.includes(t)) out.push(t);
        return out;
    }

    private static read(file: string): string[] {
        try {
            const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
            return Array.isArray(v) ? HerdrPins.clean(v) : [];
        } catch {
            return [];
        }
    }
}
