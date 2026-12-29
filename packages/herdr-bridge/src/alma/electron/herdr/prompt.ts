/**
 * A yes/no permission question on an agent's screen (Claude Code's "Do you
 * want to proceed? ❯ 1. Yes … 3. No"), for a push the phone can answer
 * from the lock screen. The phone does the real parsing; this only decides
 * whether the push gets Allow/Deny buttons and what screen it was made on,
 * so the phone can check the question is still there before it answers.
 */
import { ompApprovalRow, parsePrompt } from '../../shared/lib/herdr/prompt';

export interface HerdrPermissionPrompt {
    question: string;
    /** The bottom of the screen the question was read from. */
    screen: string;
}

/** Bytes: the whole push must stay under APNs' 4 KiB. */
const SCREEN_MAX = 1_500;
const OPTION = /^(?:❯\s*)?(\d+)\.\s+(.*)$/;

/** Text between a box's side borders, without a side panel past a `│`. */
function inner(line: string): string {
    return line.replace(/^\s*│/, '').split('│')[0].trim();
}

export function permissionPrompt(screen: string): HerdrPermissionPrompt | null {
    const lines = screen.split(/\r?\n/).map(l => l.replace(/\s+$/, ''));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    const rows = lines.map(inner);
    const yes = rows.findIndex(r => OPTION.exec(r)?.[1] === '1' && /^Yes\b/.test(OPTION.exec(r)?.[2] ?? ''));
    let no = -1;
    if (yes > 0) {
        for (let i = yes + 1; i < rows.length; i++) {
            const m = OPTION.exec(rows[i]);
            if (!m) break;
            if (/^No\b/.test(m[2])) no = i;
        }
    }
    if (yes > 0 && no >= 0) {
        const question = rows[yes - 1];
        if (!question) return null;
        // As much above the question as fits; the question itself must.
        const fits = (from: number) => Buffer.byteLength(lines.slice(from).join('\n'), 'utf8') <= SCREEN_MAX;
        let from = Math.max(0, yes - 20);
        while (from < yes - 1 && !fits(from)) from++;
        return fits(from) ? { question, screen: lines.slice(from).join('\n') } : null;
    }
    const h = ompApprovalRow(lines);
    if (h < 0) return null;
    const p = parsePrompt(lines.join('\n'));
    if (!p?.question) return null;
    const end = Math.min(lines.length, h + 2);
    const fits = (k: number) => Buffer.byteLength(lines.slice(k, end).join('\n'), 'utf8') <= SCREEN_MAX;
    let from = Math.max(0, h - 20);
    while (from < h && !fits(from)) from++;
    if (!fits(from)) return null;
    const slice = lines.slice(from, end).join('\n');
    return parsePrompt(slice)?.question === p.question ? { question: p.question, screen: slice } : null;
}

/**
 * A "do you trust this folder?" screen, which an agent shows the first time
 * it opens in a folder (Claude Code: "Is this a project you created or one
 * you trust? ❯ 1. Yes, I trust this folder  2. No, exit"; Codex: "Do you
 * trust the contents of this directory? › 1. Yes, continue  2. No, quit";
 * Claude Code 2.1: "… one you trust? ❯ No, exit  Yes, I trust this folder",
 * with no numbers and No first).
 * Until someone answers it the agent takes no task, and typing a task into
 * it (Esc, Enter) answers it: "No" exits the agent. Returns its question.
 */
export function trustPrompt(screen: string): string | null {
    const rows = screen.split(/\r?\n/).map(l => inner(l.replace(/\s+$/, '')));
    const numbered = rows.some(r => /^(?:[❯›>]\s*)?1\.\s+Yes\b/.test(r));
    // Unnumbered rows count only as a choice with a cursor on it: a reply's
    // "Yes, …" lines are not one.
    if (!numbered && !parsePrompt(screen)?.options.some(o => /^Yes\b/.test(o.label))) return null;
    const asks = rows.filter(r => /\btrust\b/i.test(r) && /\b(folder|files|directory|contents|project|workspace)\b/i.test(r));
    if (!asks.length) return null;
    return asks.find(r => r.includes('?')) ?? asks[0];
}

/** The bottom line a screen shows: where a shell's cursor is when it waits. */
function lastLine(screen: string): string {
    const rows = screen.split(/\r?\n/).map(l => l.replace(/\s+$/, ''));
    while (rows.length && !rows[rows.length - 1].trim()) rows.pop();
    return rows[rows.length - 1] ?? '';
}

/**
 * A yes/no question a shell's startup waits on ("[oh-my-zsh] Would you
 * like to update? [Y/n]"). It reads one key, so a command typed at it loses
 * its first letter ("laude: command not found"). Returns the question.
 */
export function shellQuestion(screen: string): string | null {
    const line = lastLine(screen).trim();
    return /(\[(y\/n|yes\/no)\]|\((y\/n|yes\/no)\))\s*[:?]?$/i.test(line) ? line : null;
}

/**
 * The lines where the shell says it has no `command` ("zsh: command not
 * found: pi", "pi: command not found", fish's "Unknown command",
 * PowerShell's and cmd's "is not recognized"). A new tab on another machine
 * offers the agents this one has, and one missing there sat 30 s before
 * the phone gave up in silence.
 */
export function commandNotFound(screen: string, command: string): string[] {
    const esc = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const said = [
        new RegExp(`command not found:\\s*${esc}\\b`, 'i'),
        new RegExp(`\\b${esc}:\\s*(command )?not found\\b`, 'i'),
        new RegExp(`unknown command:?\\s*['"]?${esc}\\b`, 'i'),
        new RegExp(`['"]${esc}['"] is not recognized`, 'i'),
        new RegExp(`\\b${esc}\\b.*\\bis not recognized as (the name|an internal)`, 'i'),
    ];
    return screen
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(r => r && said.some(re => re.test(r)));
}

const ARG_CONFLICT_RE = /^error:\s+the argument\s+.+\bcannot be used with\b/i;

/**
 * Lines where a CLI (such as codex via clap) rejected mutually exclusive launch
 * flags, joining the immediately following non-empty line when an 80-column PTY
 * wraps right after "with".
 */
export function argConflict(screen: string): string[] {
    const lines = screen.split(/\r?\n/);
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        let r = lines[i].trim();
        if (!r || !ARG_CONFLICT_RE.test(r)) continue;
        if (r.toLowerCase().endsWith('with')) {
            for (let j = i + 1; j < lines.length; j++) {
                const next = lines[j].trim();
                if (next) {
                    r += ' ' + next;
                    break;
                }
            }
        }
        out.push(r);
    }
    return out;
}

/** Whether the bottom line ends like a shell's prompt (`%`, `$`, `❯`, `➜ dir`…). */
export function looksLikeShellPrompt(screen: string): boolean {
    const line = lastLine(screen).trim();
    return /[%$#>❯➜λ»→✗)\]]$/u.test(line) || /^[➜❯→λ]\s/u.test(line);
}
