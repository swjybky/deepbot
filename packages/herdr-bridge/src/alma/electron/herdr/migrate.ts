/**
 * Moving the old herdr's chats into Herdr Core. A program can't change
 * which server holds its terminal, so each agent is quit where it is and
 * its session opened again in a Herdr Core tab, as a restart does
 * (restart.ts): the conversation is the session file, and that carries
 * over whole. A plain shell moves as a new shell in the same folder. The
 * old tab closes once the new one runs, so nothing is in both places, and
 * nothing is lost when a move fails: the agent opens again where it was.
 *
 * What can't move without losing something stays in the old herdr:
 * an agent at work or waiting on the user, one still running background
 * work, a shell running a program, and agents that can't open a session
 * again (agy, or one with no session yet).
 */
import { HerdrRpcError } from './client';
import { isCoreId } from './core-snapshot';
import { isResumable, sleepAgent, startSession, type PaneLaunch, type RestartDeps } from './restart';

interface SnapPane {
    pane_id: string;
    tab_id: string;
    workspace_id: string;
    cwd?: string | null;
    foreground_cwd?: string | null;
    agent?: string | null;
    agent_status?: string | null;
    agent_session?: { agent?: string; kind?: string; value?: string } | null;
    terminal_title_stripped?: string | null;
    turn_title?: string | null;
    sleeping?: boolean;
}

interface SnapWorkspace {
    workspace_id: string;
    label?: string | null;
}

interface SnapTab {
    tab_id: string;
    workspace_id: string;
    label?: string | null;
    number?: number | null;
}

interface Snap {
    workspaces?: SnapWorkspace[];
    tabs?: SnapTab[];
    panes?: SnapPane[];
}

/** One old workspace and the panes in it, in herdr's order. */
export interface MoveWorkspace {
    workspace_id: string;
    label: string;
    panes: MovePane[];
}

export interface MovePane {
    pane_id: string;
    tab_id: string;
    workspace_id: string;
    /**
     * The name its Herdr Core tab takes: the old tab's, when it was given
     * one. Herdr Core holds one terminal a tab, so a split's panes each get
     * a tab, named after the old one: "pair", "pair 2".
     */
    tab_label: string;
    /** What the clients call the chat. */
    title: string;
    agent: string | null;
    status: string | null;
    session: string | null;
    cwd: string | null;
    sleeping: boolean;
    /** Another pane shares its tab (a split). */
    split: boolean;
}

/** Why a pane stayed in the old herdr. */
export type MigrateSkip = 'busy' | 'running' | 'unsupported' | 'failed';

export interface MigrateSkipped {
    pane_id: string;
    title: string;
    reason: MigrateSkip;
    message?: string;
}

/** A pane that moved: the old ids and the new ones, for pins and open views. */
export interface MigrateMoved {
    from_pane: string;
    from_tab: string;
    from_workspace: string;
    to_pane: string;
    to_tab: string | null;
    to_workspace: string;
}

/** Where a migration stands; the clients show it. */
export interface MigrateState {
    running: boolean;
    total: number;
    done: number;
    moved: number;
    /** The chat being moved now. */
    current?: string;
    skipped: MigrateSkipped[];
    finished_at?: number;
    /** Why the move stopped before it began (Herdr Core wouldn't start). */
    error?: string;
}

export interface MigrateDeps extends RestartDeps {
    /** The merged snapshot, as the hub has it now; `kick` asks for a fresh one. */
    snapshot(): unknown;
    kick(): void;
    /** What reopens a pane Alma put to sleep (sleep.ts), or null. */
    asleep(paneId: string): PaneLaunch | null;
    forgetAsleep(paneId: string): void;
    /** What the agent in a pane still runs in the background, which a quit would end. */
    background(paneId: string): Promise<string[]>;
    /** Keeps the sweeps off a pane while it moves. */
    holding(paneId: string, on: boolean): void;
    moved(m: MigrateMoved): void;
    progress(state: MigrateState): void;
}

/**
 * The old herdr's panes, as they would move. With `core`, Herdr Core's
 * instead, for the move back into the herdr TUI; `only` keeps the panes
 * picked (Discord: xy).
 */
export function migrationPlan(snapshot: unknown, o: { core?: boolean; only?: ReadonlySet<string> } = {}): MoveWorkspace[] {
    const s = (snapshot ?? {}) as Snap;
    const core = !!o.core;
    const panes = (s.panes ?? []).filter(p => p?.pane_id && isCoreId(p.pane_id) === core && (!o.only || o.only.has(p.pane_id)));
    const tabs = new Map((s.tabs ?? []).map(t => [t.tab_id, t]));
    const perTab = new Map<string, number>();
    for (const p of panes) perTab.set(p.tab_id, (perTab.get(p.tab_id) ?? 0) + 1);
    const seenInTab = new Map<string, number>();
    // The old herdr names an unnamed tab by its number; Herdr Core names its own.
    const given = (t: SnapTab | undefined) => {
        const label = t?.label?.trim() || '';
        return label && label !== String(t?.number ?? '') ? label : '';
    };
    const out: MoveWorkspace[] = [];
    for (const ws of s.workspaces ?? []) {
        if (!ws?.workspace_id || isCoreId(ws.workspace_id) !== core) continue;
        // Tabs in their order in the workspace, panes in theirs.
        const order = (s.tabs ?? []).filter(t => t.workspace_id === ws.workspace_id).map(t => t.tab_id);
        const mine = panes.filter(p => p.workspace_id === ws.workspace_id).sort((a, b) => order.indexOf(a.tab_id) - order.indexOf(b.tab_id));
        if (!mine.length) continue;
        out.push({
            workspace_id: ws.workspace_id,
            label: ws.label || '',
            panes: mine.map(p => {
                const nth = (seenInTab.get(p.tab_id) ?? 0) + 1;
                seenInTab.set(p.tab_id, nth);
                const label = given(tabs.get(p.tab_id));
                return {
                    pane_id: p.pane_id,
                    tab_id: p.tab_id,
                    workspace_id: p.workspace_id,
                    tab_label: label && nth > 1 ? `${label.slice(0, 56)} ${nth}` : label,
                    title: p.turn_title || p.terminal_title_stripped || tabs.get(p.tab_id)?.label || p.pane_id,
                    agent: p.agent || null,
                    status: p.agent_status || null,
                    session: p.agent_session?.value || null,
                    cwd: p.foreground_cwd || p.cwd || null,
                    sleeping: !!p.sleeping,
                    split: (perTab.get(p.tab_id) ?? 0) > 1,
                };
            }),
        });
    }
    // The old herdr opens a workspace of its own once its last one closes:
    // one bare shell, nothing to move. Counted, it kept the note up for good,
    // and moving it only had the old herdr open another.
    if (!core && !o.only && out.length === 1 && out[0].panes.length === 1) {
        const p = out[0].panes[0];
        const own = (s.tabs ?? []).filter(t => t.workspace_id === out[0].workspace_id);
        if (!p.agent && !p.sleeping && !p.tab_label && own.length <= 1) return [];
    }
    return out;
}

/** How many chats the old herdr holds. */
export function legacyCount(snapshot: unknown): number {
    return migrationPlan(snapshot).reduce((n, w) => n + w.panes.length, 0);
}

/**
 * The plan's chats that have settled, to move without asking again: none
 * at work, none open in a view, none used or written to for `quietMs`. A
 * chat that once couldn't move (`gaveUp`) isn't tried again by itself.
 */
export function settledPlan(
    plan: MoveWorkspace[],
    o: { now: number; quietMs: number; lastActive(paneId: string): number | null; inUse(paneId: string): boolean; gaveUp: ReadonlySet<string> }
): MoveWorkspace[] {
    return plan
        .map(w => ({
            ...w,
            panes: w.panes.filter(
                p =>
                    !o.gaveUp.has(p.pane_id) &&
                    p.status !== 'working' &&
                    p.status !== 'blocked' &&
                    !o.inUse(p.pane_id) &&
                    o.now - (o.lastActive(p.pane_id) ?? 0) >= o.quietMs
            ),
        }))
        .filter(w => w.panes.length);
}

/** The agent a pane's session opens with (omp's goes out as pi's). */
function resumableOf(p: MovePane, sessionAgent?: string): string | null {
    if (p.agent === 'omp') return 'omp';
    return sessionAgent ?? p.agent;
}

function firstPane(v: unknown): string | undefined {
    const o = v as { root_pane?: { pane_id?: string }; pane?: { pane_id?: string } } | null;
    return o?.root_pane?.pane_id ?? o?.pane?.pane_id;
}

/**
 * The tab a new pane landed in, once the snapshot has it. Until Herdr Core's
 * layout holds the terminal, the snapshot gives it a stand-in tab
 * (`hc:new-<address>`, core-snapshot.ts) that nothing can rename or pin.
 */
async function tabOf(deps: MigrateDeps, pane: string): Promise<string | null> {
    let seen: string | null = null;
    for (let i = 0; i < 30; i++) {
        const found = ((deps.snapshot() as Snap | null)?.panes ?? []).find(p => p.pane_id === pane);
        if (found && !STAND_IN.test(found.tab_id)) return found.tab_id;
        seen = found?.tab_id ?? seen;
        deps.kick();
        await deps.sleep(200);
    }
    return seen;
}

const STAND_IN = /^hc:new-/;

/** Names the tab, again a few times while Herdr Core's layout catches up. */
async function nameTab(deps: MigrateDeps, tab: string, label: string): Promise<void> {
    for (let i = 0; i < 5; i++) {
        try {
            await deps.call('tab.rename', { tab_id: tab, label: label.slice(0, 60) });
            return;
        } catch {
            deps.kick();
            await deps.sleep(300);
        }
    }
}

/** A shell with nothing running in front of it. */
async function idleShell(deps: MigrateDeps, pane: string): Promise<boolean> {
    const info = (
        (await deps.call('pane.process_info', { pane_id: pane }, 5_000).catch(() => null)) as {
            process_info?: { shell_pid?: number; foreground_process_group_id?: number };
        } | null
    )?.process_info;
    if (!info) return false;
    return !info.foreground_process_group_id || info.foreground_process_group_id === info.shell_pid;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Moves the plan's panes into Herdr Core, one at a time. Each workspace
 * opens once in Herdr Core, under its name, when its first pane moves.
 * With `to` 'herdr' they move back into the herdr TUI the same way.
 */
export async function migrate(deps: MigrateDeps, plan: MoveWorkspace[], to: 'hc' | 'herdr' = 'hc'): Promise<MigrateState> {
    const intoCore = to === 'hc';
    const where = intoCore ? 'Herdr Core' : 'herdr';
    const log = deps.log ?? (() => {});
    const state: MigrateState = { running: true, total: plan.reduce((n, w) => n + w.panes.length, 0), done: 0, moved: 0, skipped: [] };
    const report = () => deps.progress({ ...state, skipped: [...state.skipped] });
    const skip = (p: MovePane, reason: MigrateSkip, message?: string) => {
        state.skipped.push({ pane_id: p.pane_id, title: p.title, reason, ...(message ? { message } : {}) });
        log(`migrate ${p.pane_id}: stays (${reason}${message ? `: ${message}` : ''})`);
    };
    report();

    for (const ws of plan) {
        let target: string | null = null;
        // The shell a new workspace opens with, until a pane takes it.
        let spare: string | null = null;
        let movedHere = 0;
        /** Panes of this workspace that moved or closed meanwhile. */
        const handled = new Set<string>();

        const place = async (cwd: string | null): Promise<string> => {
            if (spare) {
                const p = spare;
                spare = null;
                return p;
            }
            const name = ws.label || cwd?.split('/').pop() || 'workspace';
            if (!target) {
                // Moved before: its chats join the workspace that move made.
                // Of several by that name, the one holding the most tabs.
                const snap = deps.snapshot() as Snap | null;
                const size = (id: string) => (snap?.tabs ?? []).filter(t => t.workspace_id === id).length;
                const found = (snap?.workspaces ?? [])
                    .filter(w => isCoreId(w.workspace_id) === intoCore && w.label === name)
                    .sort((a, b) => size(b.workspace_id) - size(a.workspace_id))[0];
                if (found) target = found.workspace_id;
            }
            if (!target) {
                const made = await deps.call('workspace.create', {
                    label: name,
                    cwd: cwd ?? undefined,
                    focus: false,
                    backend: to,
                });
                target = (made as { workspace?: { workspace_id?: string } })?.workspace?.workspace_id ?? null;
                const root = firstPane(made);
                if (!target || !root) throw new HerdrRpcError('open_failed', `${where} opened no workspace`);
                return root;
            }
            const pane = firstPane(await deps.call('tab.create', { workspace_id: target, cwd: cwd ?? undefined, focus: false }));
            if (!pane) throw new HerdrRpcError('open_failed', `${where} opened no tab`);
            return pane;
        };

        for (const planned of ws.panes) {
            // As it is now: the plan was made before the panes ahead of it moved.
            const live = ((deps.snapshot() as Snap | null)?.panes ?? []).find(x => x.pane_id === planned.pane_id);
            if (!live) {
                // Closed in the meantime.
                state.done++;
                handled.add(planned.pane_id);
                continue;
            }
            const p: MovePane = {
                ...planned,
                agent: live.agent || null,
                status: live.agent_status || null,
                session: live.agent_session?.value || null,
                sleeping: !!live.sleeping,
            };
            state.current = p.title;
            report();
            deps.holding(p.pane_id, true);
            try {
                let launch: PaneLaunch | null = null;
                let quitHere = false;
                if (p.sleeping) {
                    launch = deps.asleep(p.pane_id);
                    if (!launch) {
                        skip(p, 'unsupported');
                        continue;
                    }
                } else if (p.agent) {
                    if (p.status === 'working' || p.status === 'blocked') {
                        skip(p, 'busy');
                        continue;
                    }
                    const agent = resumableOf(p);
                    if (!isResumable(agent) || !p.session) {
                        skip(p, 'unsupported');
                        continue;
                    }
                    const left = await deps.background(p.pane_id);
                    if (left.length) {
                        skip(p, 'busy', left.join('; ').slice(0, 200));
                        continue;
                    }
                } else if (!(await idleShell(deps, p.pane_id))) {
                    skip(p, 'running');
                    continue;
                }

                if (p.agent && !p.sleeping) {
                    try {
                        launch = await sleepAgent(deps, p.pane_id);
                        quitHere = true;
                    } catch (err) {
                        skip(p, err instanceof HerdrRpcError && err.code === 'unsupported_agent' ? 'unsupported' : 'failed', errText(err));
                        continue;
                    }
                }

                let pane: string | null = null;
                try {
                    pane = await place(launch?.cwd ?? p.cwd);
                    if (launch) await startSession(deps, pane, launch);
                } catch (err) {
                    // Opened again where it was: a failed move loses nothing.
                    if (pane) spare = pane;
                    if (launch && quitHere)
                        await startSession(deps, p.pane_id, launch).catch(e => log(`migrate ${p.pane_id}: reopening here failed: ${errText(e)}`));
                    skip(p, 'failed', errText(err));
                    continue;
                }

                const tab = await tabOf(deps, pane);
                if (tab && p.tab_label) await nameTab(deps, tab, p.tab_label);
                deps.moved({ from_pane: p.pane_id, from_tab: p.tab_id, from_workspace: p.workspace_id, to_pane: pane, to_tab: tab, to_workspace: target! });
                if (p.sleeping) deps.forgetAsleep(p.pane_id);
                // The old tab goes with its last pane; a split's other panes keep it.
                const others = ((deps.snapshot() as Snap | null)?.panes ?? []).filter(x => x.tab_id === p.tab_id && x.pane_id !== p.pane_id);
                await deps
                    .call(others.length ? 'pane.close' : 'tab.close', others.length ? { pane_id: p.pane_id } : { tab_id: p.tab_id })
                    .catch(err => log(`migrate ${p.pane_id}: closing the old one failed: ${errText(err)}`));
                state.moved++;
                movedHere++;
                handled.add(p.pane_id);
                log(`migrate ${p.pane_id} → ${pane}`);
            } catch (err) {
                skip(p, 'failed', errText(err));
            } finally {
                deps.holding(p.pane_id, false);
                state.done++;
                deps.kick();
                report();
            }
        }

        // A workspace opened for panes that then failed: its shell is closed.
        if (spare && target) {
            const tab = await tabOf(deps, spare);
            const method = movedHere ? 'tab.close' : 'workspace.close';
            await deps.call(method, movedHere ? { tab_id: tab } : { workspace_id: target }).catch(() => {});
        }
        // Every pane moved: the old workspace goes too. Asked by the
        // workspace as it is now, not the plan: a plan of the settled chats
        // only (settledPlan) leaves others in it.
        const stays = ((deps.snapshot() as Snap | null)?.panes ?? []).some(x => x.workspace_id === ws.workspace_id && !handled.has(x.pane_id));
        if (movedHere && !stays) await deps.call('workspace.close', { workspace_id: ws.workspace_id }).catch(() => {});
    }

    state.running = false;
    state.current = undefined;
    state.finished_at = Date.now();
    report();
    return state;
}
