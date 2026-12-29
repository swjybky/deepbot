// The models a Claude Code session has been configured with, for the phone's
// model picker: what the `/model` aliases map to and which other model IDs
// the user set up. Someone who routes Claude Code to another provider
// (GLM, Kimi, DeepSeek…) points the aliases at that provider's models, or
// names one model outright, through the variables Claude Code honours:
//
//   ANTHROPIC_DEFAULT_{FABLE,OPUS,SONNET,HAIKU}_MODEL   what each alias runs
//   ANTHROPIC_MODEL, settings `model`, `--model`        the model it starts on
//   ANTHROPIC_CUSTOM_MODEL_OPTION                       an extra picker entry
//   ANTHROPIC_SMALL_FAST_MODEL                          its background model
//   settings `availableModels`                          the models it allows
//   `--effort`, CLAUDE_CODE_EFFORT_LEVEL, settings `effortLevel`  its effort
//
// They come from the Claude process's environment and from the `env` of its
// settings files, which Claude Code lays over that environment: user
// (<config>/settings.json), then project (.claude/settings.json), then local
// (.claude/settings.local.json), then managed policy, the later winning.

import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { liveClaudeSessions, samePath } from './claude-session';

export const MODEL_ALIASES = ['fable', 'opus', 'sonnet', 'haiku'] as const;
export type ModelAlias = (typeof MODEL_ALIASES)[number];

/** What `/model` takes as a name rather than an ID (Claude Code's own list, plus "default"). */
const ALIAS_NAMES = new Set(['default', 'best', 'opusplan', ...MODEL_ALIASES, ...MODEL_ALIASES.map(a => `${a}[1m]`)]);

export interface ClaudeModelConfig {
    /** The model each alias runs, where the user pointed it somewhere. */
    aliases: Partial<Record<ModelAlias, string>>;
    /** Other model IDs the user configured, none of them an alias or an alias's model. */
    configured: string[];
    /** What a session starts on (`--model`, ANTHROPIC_MODEL, settings `model`), an alias as the model it maps to. */
    default: string | null;
    /**
     * What a session starts on, an alias as is when the user didn't point it
     * elsewhere ("opus"): what the chat names until the first reply does. An
     * older Mac sends none.
     */
    start?: string | null;
    /** The effort it starts with (`--effort`, CLAUDE_CODE_EFFORT_LEVEL, settings `effortLevel`), until a reply or /effort says. */
    effort?: string | null;
}

type Json = Record<string, unknown>;

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function isModelAlias(name: string): boolean {
    return ALIAS_NAMES.has(name.trim().toLowerCase());
}

/**
 * The config from a Claude process's environment, its settings layers (lowest
 * first) and its `--model`; null when nothing is configured, so a session on
 * Claude's own models sends what it always has.
 */
export function claudeModelConfig(
    processEnv: Record<string, string | undefined>,
    layers: Json[],
    argvModel: string | null = null,
    argvEffort: string | null = null
): ClaudeModelConfig | null {
    const env: Record<string, string | undefined> = { ...processEnv };
    let settingsModel: string | null = null;
    let settingsEffort: string | null = null;
    let available: string[] | null = null;
    for (const layer of layers) {
        if (!layer || typeof layer !== 'object') continue;
        const e = layer.env;
        if (e && typeof e === 'object') for (const [k, v] of Object.entries(e as Json)) if (typeof v === 'string') env[k] = v;
        settingsModel = text(layer.model) ?? settingsModel;
        settingsEffort = text(layer.effortLevel) ?? settingsEffort;
        if (Array.isArray(layer.availableModels)) available = layer.availableModels.map(text).filter((m): m is string => !!m);
    }
    const aliases: Partial<Record<ModelAlias, string>> = {};
    for (const a of MODEL_ALIASES) {
        const m = text(env[`ANTHROPIC_DEFAULT_${a.toUpperCase()}_MODEL`]);
        if (m && !isModelAlias(m)) aliases[a] = m;
    }
    const resolve = (name: string | null): string | null => {
        if (!name) return null;
        const base = name.toLowerCase().replace(/\[1m\]$/, '') as ModelAlias;
        return (MODEL_ALIASES as readonly string[]).includes(base) ? (aliases[base] ?? name) : name;
    };
    const startOn = text(argvModel) ?? text(env.ANTHROPIC_MODEL) ?? settingsModel;
    const mapped = new Set(Object.values(aliases).map(m => m.toLowerCase()));
    const seen = new Set<string>();
    const configured: string[] = [];
    for (const m of [
        startOn,
        text(env.ANTHROPIC_MODEL),
        settingsModel,
        text(env.ANTHROPIC_CUSTOM_MODEL_OPTION),
        ...(available ?? []),
        text(env.ANTHROPIC_SMALL_FAST_MODEL),
    ]) {
        if (!m || isModelAlias(m)) continue;
        const key = m.toLowerCase();
        if (mapped.has(key) || seen.has(key)) continue;
        seen.add(key);
        configured.push(m);
    }
    const defaultModel = startOn && !(isModelAlias(startOn) && resolve(startOn) === startOn) ? resolve(startOn) : null;
    // "default" is the account's own model, which nothing here names.
    const start = startOn && startOn.toLowerCase() !== 'default' ? resolve(startOn) : null;
    const level = (v: string | null): string | null => (v && v.toLowerCase() !== 'unset' ? v.toLowerCase() : null);
    const effort = level(text(argvEffort)) ?? level(text(env.CLAUDE_CODE_EFFORT_LEVEL)) ?? level(settingsEffort);
    if (Object.keys(aliases).length === 0 && configured.length === 0 && !defaultModel && !start && !effort) return null;
    return { aliases, configured, default: defaultModel, start, effort };
}

function readJson(file: string): Json | null {
    try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        return j && typeof j === 'object' && !Array.isArray(j) ? (j as Json) : null;
    } catch {
        return null;
    }
}

export function managedSettingsPath(platform: NodeJS.Platform = process.platform): string | null {
    if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
    if (platform === 'linux') return '/etc/claude-code/managed-settings.json';
    if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
    return null;
}

/** A session's settings files, lowest first: user, project, local, managed. */
export function claudeSettingsLayers(configDir: string, projectDir: string | null, managed: string | null = managedSettingsPath()): Json[] {
    const files = [path.join(configDir, 'settings.json')];
    if (projectDir) files.push(path.join(projectDir, '.claude', 'settings.json'), path.join(projectDir, '.claude', 'settings.local.json'));
    if (managed) files.push(managed);
    return files.map(readJson).filter((j): j is Json => j !== null);
}

/** `<config>/projects/<folder>/<session>.jsonl` → `<config>`; null for a file elsewhere. */
export function configDirOfTranscript(file: string): string | null {
    const projects = path.dirname(path.dirname(file));
    return path.basename(projects) === 'projects' ? path.dirname(projects) : null;
}

export interface ClaudeProcess {
    env: Record<string, string>;
    model: string | null;
    /** Its `--effort`. */
    effort?: string | null;
}

/** Only the variables that name models or the effort: a key or token in the same environment is never kept. */
const MODEL_VAR = String.raw`(?:ANTHROPIC_(?:MODEL|SMALL_FAST_MODEL|CUSTOM_MODEL_OPTION|DEFAULT_[A-Z]+_MODEL)|CLAUDE_CODE_EFFORT_LEVEL)`;
const RE_ENV = new RegExp(String.raw`(?:^|\s)(${MODEL_VAR})=(\S*)`, 'g');
const RE_MODEL_VAR = new RegExp(`^${MODEL_VAR}$`);
const RE_ARGV_MODEL = /(?:^|\s)--model(?:=|\s+)(\S+)/;
const RE_ARGV_EFFORT = /(?:^|\s)--effort(?:=|\s+)(\S+)/;

/** macOS `ps -E` prints the command line, then the environment, space-joined: model IDs hold no spaces. */
export function parseProcessLine(line: string): ClaudeProcess {
    const env: Record<string, string> = {};
    const first = line.search(/\s[A-Za-z_][A-Za-z0-9_]*=/);
    for (const m of line.matchAll(RE_ENV)) env[m[1]] = m[2];
    const argv = first < 0 ? line : line.slice(0, first);
    const out: ClaudeProcess = { env, model: RE_ARGV_MODEL.exec(argv)?.[1] ?? null };
    const effort = RE_ARGV_EFFORT.exec(argv)?.[1];
    if (effort) out.effort = effort;
    return out;
}

/** Linux's `/proc/<pid>/environ` and `cmdline`, NUL-separated. */
export function parseProcFiles(environ: string, cmdline: string): ClaudeProcess {
    const env: Record<string, string> = {};
    for (const kv of environ.split('\0')) {
        const i = kv.indexOf('=');
        if (i > 0 && RE_MODEL_VAR.test(kv.slice(0, i))) env[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const argv = cmdline.split('\0');
    let model: string | null = null;
    let effort: string | null = null;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--model' && argv[i + 1]) model = argv[i + 1];
        else if (argv[i].startsWith('--model=')) model = argv[i].slice(8) || null;
        else if (argv[i] === '--effort' && argv[i + 1]) effort = argv[i + 1];
        else if (argv[i].startsWith('--effort=')) effort = argv[i].slice(9) || null;
    }
    return effort ? { env, model, effort } : { env, model };
}

async function readProcess(pid: number): Promise<ClaudeProcess | null> {
    if (process.platform === 'darwin') {
        const out = await new Promise<string>(resolve =>
            execFile('ps', ['-ww', '-E', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2_000, maxBuffer: 4 * 1024 * 1024 }, (_e, o) =>
                resolve(String(o ?? ''))
            )
        );
        return out.trim() ? parseProcessLine(out.trim()) : null;
    }
    if (process.platform === 'linux') {
        try {
            const [environ, cmdline] = await Promise.all([
                fs.promises.readFile(`/proc/${pid}/environ`, 'utf8'),
                fs.promises.readFile(`/proc/${pid}/cmdline`, 'utf8'),
            ]);
            return parseProcFiles(environ, cmdline);
        } catch {
            return null;
        }
    }
    return null;
}

const TTL_MS = 10_000;

/**
 * Reads a session's model config, at most every ten seconds per session. A
 * process's environment never changes, so it is read once per pid.
 */
export class ClaudeModelConfigReader {
    private bySession = new Map<string, { at: number; config: ClaudeModelConfig | null }>();
    private byPid = new Map<number, Promise<ClaudeProcess | null>>();

    constructor(private readonly readProc: (pid: number) => Promise<ClaudeProcess | null> = readProcess) {}

    async get(transcriptPath: string, sessionId: string, cwd: string | null): Promise<ClaudeModelConfig | null> {
        const now = Date.now();
        const hit = this.bySession.get(sessionId);
        if (hit && now - hit.at < TTL_MS) return hit.config;
        const configDir = configDirOfTranscript(transcriptPath);
        let config: ClaudeModelConfig | null = null;
        if (configDir) {
            // Claude names its session file by the session it started in; after a
            // /clear it is the one Claude in the session's folder.
            const all = liveClaudeSessions([configDir]);
            const inFolder = cwd ? all.filter(s => s.cwd === samePath(cwd)) : [];
            const live = all.find(s => s.id === sessionId) ?? (inFolder.length === 1 ? inFolder[0] : undefined);
            let proc: ClaudeProcess | null = null;
            if (live?.pid) {
                let p = this.byPid.get(live.pid);
                if (!p) {
                    p = this.readProc(live.pid).catch(() => null);
                    this.byPid.set(live.pid, p);
                    if (this.byPid.size > 64) this.byPid.delete(this.byPid.keys().next().value as number);
                }
                proc = await p;
            }
            config = claudeModelConfig(proc?.env ?? {}, claudeSettingsLayers(configDir, live?.cwd ?? cwd), proc?.model ?? null, proc?.effort ?? null);
        }
        this.bySession.set(sessionId, { at: now, config });
        if (this.bySession.size > 64) this.bySession.delete(this.bySession.keys().next().value as string);
        return config;
    }
}
