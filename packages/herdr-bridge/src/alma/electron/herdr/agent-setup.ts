import os from 'os';
import path from 'path';
import { fetchJson, InstallError, runInstaller, type InstallErrorCode, type Installer, type InstallerSpec } from './installer';

/**
 * Coding agents installed for the user, each with its vendor's own
 * installer (installer.ts), so someone who has never used a terminal gets
 * Claude Code or Codex in a herdr tab with one click, or none at all when
 * they first open the agents (HerdrService.onboard).
 *
 * Only agents with a standalone installer are offered: one that needs
 * Node.js and npm first would leave a beginner stuck at step one.
 */

export interface AgentRecipe {
    kind: string;
    name: string;
    /** macOS and Linux: the installer and the shell it is written for. */
    sh?: { url: string; shell: 'sh' | 'bash' };
    /** Windows: the PowerShell installer. */
    ps1?: string;
    /** Folders the download lands in (besides the temp folder), under home. */
    watch?: (home: string) => string[];
    /** The download's size, when the release says. */
    size?: (platform: NodeJS.Platform, arch: string) => Promise<number | null>;
}

const CLAUDE_RELEASES = 'https://downloads.claude.ai/claude-code-releases';

/** Claude Code's binary size for this computer, from its release manifest. */
async function claudeSize(platform: NodeJS.Platform, arch: string): Promise<number | null> {
    if (platform !== 'darwin' && platform !== 'linux') return null;
    const res = await fetch(`${CLAUDE_RELEASES}/latest`).catch(() => null);
    const version = res?.ok ? (await res.text()).trim() : '';
    if (!/^\d+\.\d+\.\d+/.test(version)) return null;
    const m = (await fetchJson(`${CLAUDE_RELEASES}/${version}/manifest.json`)) as { platforms?: Record<string, { size?: number }> } | null;
    const key = `${platform}-${arch === 'arm64' ? 'arm64' : 'x64'}`;
    const size = m?.platforms?.[key]?.size;
    return typeof size === 'number' && size > 0 ? size : null;
}

/** The agents Alma can install, in the order they are offered (desktop-native herdr.AgentKinds). */
export const AGENT_RECIPES: AgentRecipe[] = [
    {
        kind: 'claude',
        name: 'Claude Code',
        sh: { url: 'https://claude.ai/install.sh', shell: 'bash' },
        ps1: 'https://claude.ai/install.ps1',
        watch: home => [path.join(home, '.claude', 'downloads')],
        size: claudeSize,
    },
    {
        kind: 'codex',
        name: 'Codex',
        sh: { url: 'https://chatgpt.com/codex/install.sh', shell: 'sh' },
        ps1: 'https://chatgpt.com/codex/install.ps1',
    },
    { kind: 'opencode', name: 'OpenCode', sh: { url: 'https://opencode.ai/install', shell: 'bash' } },
    { kind: 'amp', name: 'Amp', sh: { url: 'https://ampcode.com/install.sh', shell: 'bash' } },
    { kind: 'agy', name: 'Antigravity', sh: { url: 'https://antigravity.google/cli/install.sh', shell: 'bash' } },
];

/** The agent a first setup installs when the computer has none. */
export const DEFAULT_AGENT = 'claude';

/** The kinds Alma can install on this computer. */
export function installableKinds(platform: NodeJS.Platform = process.platform): string[] {
    return AGENT_RECIPES.filter(r => (platform === 'win32' ? !!r.ps1 : !!r.sh)).map(r => r.kind);
}

/**
 * One agent's install as the apps show it: `queued` (part of a setup, its
 * turn hasn't come), `installing` (step and progress as for Herdr Core),
 * `installed`, or `failed` with a message, a code and the run's output.
 */
export interface AgentInstallState {
    kind: string;
    name: string;
    phase: 'queued' | 'installing' | 'installed' | 'failed';
    step?: 'download' | 'install';
    progress?: number;
    error?: string;
    code?: InstallErrorCode;
    log?: string;
}

export interface AgentSetupOptions {
    platform?: NodeJS.Platform;
    arch?: string;
    home?: string;
    env?: NodeJS.ProcessEnv;
    installer?: Installer;
    /** The kinds a terminal here finds now (installed-agents.ts), read fresh. */
    installed?: () => Promise<string[] | null>;
    /** An agent was installed: the New Tab menus should list it. */
    onInstalled?: (kind: string) => void;
    onChange?: () => void;
}

export class HerdrAgentSetup {
    private readonly platform: NodeJS.Platform;
    private readonly arch: string;
    private readonly home: string;
    private readonly env: NodeJS.ProcessEnv;
    private readonly installer: Installer;
    private readonly installed: () => Promise<string[] | null>;
    private readonly onInstalled: (kind: string) => void;
    private readonly onChange: () => void;
    private readonly jobs = new Map<string, AgentInstallState>();
    private readonly running = new Map<string, Promise<boolean>>();

    constructor(opts: AgentSetupOptions = {}) {
        this.platform = opts.platform ?? process.platform;
        this.arch = opts.arch ?? process.arch;
        this.home = opts.home ?? os.homedir();
        this.env = opts.env ?? process.env;
        this.installer = opts.installer ?? runInstaller;
        this.installed = opts.installed ?? (async () => null);
        this.onInstalled = opts.onInstalled ?? (() => {});
        this.onChange = opts.onChange ?? (() => {});
    }

    recipe(kind: string): AgentRecipe | undefined {
        const r = AGENT_RECIPES.find(x => x.kind === kind);
        return r && (this.platform === 'win32' ? r.ps1 : r.sh) ? r : undefined;
    }

    installable(): string[] {
        return installableKinds(this.platform);
    }

    /** The installs of this run, in the order they were asked for. */
    states(): AgentInstallState[] {
        return [...this.jobs.values()].map(j => ({ ...j }));
    }

    /** Whether any install is waiting or under way. */
    busy(): boolean {
        return [...this.jobs.values()].some(j => j.phase === 'queued' || j.phase === 'installing');
    }

    /** Puts kinds in the list as waiting their turn (a setup's agents, before Herdr Core is up). */
    queue(kinds: string[]): void {
        let changed = false;
        for (const kind of kinds) {
            const r = this.recipe(kind);
            if (!r || this.running.has(kind)) continue;
            this.jobs.set(kind, { kind, name: r.name, phase: 'queued' });
            changed = true;
        }
        if (changed) this.onChange();
    }

    /** Takes a finished or failed install off the list. */
    dismiss(kind: string): void {
        const j = this.jobs.get(kind);
        if (j && j.phase !== 'installing' && this.jobs.delete(kind)) this.onChange();
    }

    /** Drops queued installs (the setup before them failed). */
    unqueue(): void {
        let changed = false;
        for (const [k, j] of this.jobs) {
            if (j.phase === 'queued') {
                this.jobs.delete(k);
                changed = true;
            }
        }
        if (changed) this.onChange();
    }

    /** Installs one agent; true once a terminal here can start it. */
    install(kind: string): Promise<boolean> {
        const running = this.running.get(kind);
        if (running) return running;
        const r = this.recipe(kind);
        if (!r) return Promise.reject(new InstallError(`Alma can't install "${kind}" on this computer`, 'unsupported', ''));
        const job: AgentInstallState = { kind, name: r.name, phase: 'installing' };
        this.jobs.delete(kind); // to the end: the order is the order asked
        this.jobs.set(kind, job);
        this.onChange();
        const p = this.run(r, job).finally(() => {
            this.running.delete(kind);
            this.onChange();
        });
        this.running.set(kind, p);
        return p;
    }

    private async run(r: AgentRecipe, job: AgentInstallState): Promise<boolean> {
        try {
            // Already there (installed by hand, or a first look that timed out).
            const have = await this.installed().catch(() => null);
            if (have?.includes(r.kind)) {
                Object.assign(job, { phase: 'installed', step: undefined, progress: undefined });
                return true;
            }
            const spec: InstallerSpec =
                this.platform === 'win32'
                    ? { name: r.name, script: r.ps1!, shell: 'ps1', env: this.env }
                    : { name: r.name, script: r.sh!.url, shell: r.sh!.shell, env: this.env };
            spec.watch = r.watch?.(this.home);
            if (r.size) spec.size = () => r.size!(this.platform, this.arch);
            await this.installer(spec, p => {
                // Whole percents: the bar moves no finer, and every change goes out on /ws/herdr.
                const progress = p.progress === undefined ? undefined : Math.round(p.progress * 100) / 100;
                if (job.step === p.step && job.progress === progress) return;
                job.step = p.step;
                job.progress = progress;
                this.onChange();
            });
            const now = await this.installed().catch(() => null);
            if (now && !now.includes(r.kind)) {
                throw new InstallError(`${r.name} was installed, but a terminal on this computer can't find it yet`, 'failed', '');
            }
            Object.assign(job, { phase: 'installed', step: undefined, progress: undefined });
            this.onInstalled(r.kind);
            return true;
        } catch (err) {
            const e = err instanceof InstallError ? err : new InstallError(err instanceof Error ? err.message : String(err), 'failed', '');
            Object.assign(job, { phase: 'failed', step: undefined, progress: undefined, error: e.message, code: e.code, log: e.log || undefined });
            console.warn(`[herdr] installing ${r.name} failed (${e.code}):`, e.message);
            return false;
        }
    }
}
