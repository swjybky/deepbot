/**
 * A workspace outlives its chats (Discord: edc). herdr drops a workspace
 * whose last tab closes, so archiving or deleting the last chat in it took
 * the workspace off the list, and with it the Past chats row that opens the
 * archived ones again. Before that tab closes, a plain terminal tab opens in
 * the workspace, in its folder, so it stays as a freshly made one would.
 */

type Snap = {
    tabs?: { tab_id: string; workspace_id?: string }[];
    panes?: { tab_id: string; workspace_id?: string; cwd?: string | null; foreground_cwd?: string | null }[];
} | null;

/**
 * The tab.create params that keep `tabId`'s workspace once that tab
 * closes, or null when the workspace has another tab (or isn't known).
 */
export function keepWorkspaceParams(snapshot: unknown, tabId: string, folder: string | null): Record<string, unknown> | null {
    const s = (snapshot as Snap) ?? {};
    const tabs = s.tabs ?? [];
    const panes = s.panes ?? [];
    const wid = tabs.find(t => t.tab_id === tabId)?.workspace_id ?? panes.find(p => p.tab_id === tabId)?.workspace_id;
    if (!wid) return null;
    const ids = new Set<string>();
    for (const t of tabs) if (t.workspace_id === wid) ids.add(t.tab_id);
    for (const p of panes) if (p.workspace_id === wid) ids.add(p.tab_id);
    ids.delete(tabId);
    if (ids.size) return null;
    const params: Record<string, unknown> = { workspace_id: wid, focus: false };
    if (folder) params.cwd = folder;
    return params;
}
