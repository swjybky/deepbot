/**
 * A recap of where a chat stands, for when the user comes back to it.
 *
 * Claude Code writes one of its own (`away_summary`, shown as kind `recap`)
 * when its user returns to an idle session at the terminal. From Alma the
 * user never returns to that terminal, and Codex, pi, agy, OpenCode, Grok…
 * have no recap at all. So Alma writes one for every agent: when a chat comes
 * into view and its agent has been idle for a while, the tool model sums up
 * the latest turns in a sentence or two, as the agent: what was done, and
 * what is next or waiting on the user.
 *
 * A recap is kept beside the transcript, never in it: it hangs after the
 * chat item that was the last one when it was written (`after`), and the
 * clients place it there when they draw the chat. One recap per idle spell:
 * the same last item never gets a second, and a chat with nothing new since
 * its last recap gets none.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { HerdrChatItem } from './transcript';
import { isAlmaNote } from './turn-title';

/** Writes a recap from the conversation's text, or null when it can't. */
export type RecapWriter = (conversation: string) => Promise<string | null>;

export interface HerdrRecap {
    id: string;
    text: string;
    /** When it was written (ISO). */
    time: string;
    /** The chat item it follows. */
    after: string;
}

export type RecapSkip = 'busy' | 'recent' | 'nothing_new' | 'native' | 'no_model' | 'failed' | 'no_transcript' | 'off';

/** How long an agent has to have been quiet before its chat gets a recap. */
export const RECAP_AWAY_MS = 5 * 60_000;
/** Items read from the end of a transcript to write a recap from. */
export const RECAP_TAIL_ITEMS = 160;
const RECAP_TIMEOUT_MS = 45_000;
/** User turns a recap looks back over. */
const LOOKBACK_TURNS = 6;
/** Characters of conversation the model is given, the latest kept. */
const INPUT_CHARS = 12_000;
const PER_SESSION = 20;
const SESSIONS = 400;
const SAVE_DELAY_MS = 1_000;

export type RecapPlan = { due: true; after: string; conversation: string } | { due: false; reason: RecapSkip };

function timeOf(it: HerdrChatItem | undefined): number {
    const t = it?.time ? Date.parse(it.time) : NaN;
    return Number.isFinite(t) ? t : 0;
}

function said(it: HerdrChatItem): boolean {
    return !!it.text?.trim();
}

function isAsk(it: HerdrChatItem): boolean {
    return it.kind === 'user' && said(it) && !isAlmaNote(it.text);
}

/**
 * Whether `items` (the end of a chat) should get a recap now, and what it is
 * written from. `lastActivity` is when the transcript last changed (ms, 0 for
 * unknown); `status` the pane's agent status; `prev` the chat's latest recap.
 */
export function planRecap(items: HerdrChatItem[], opts: { now: number; lastActivity: number; status: string | null; prev?: HerdrRecap }): RecapPlan {
    const live = items.filter(it => it.id && !it.streaming);
    const last = live[live.length - 1];
    if (!last) return { due: false, reason: 'nothing_new' };
    if (opts.status === 'working') return { due: false, reason: 'busy' };
    const quietSince = Math.max(opts.lastActivity, timeOf(last));
    if (quietSince && opts.now - quietSince < RECAP_AWAY_MS) return { due: false, reason: 'recent' };
    if (opts.prev?.after === last.id) return { due: false, reason: 'nothing_new' };

    // Claude Code's own recap already says it.
    let lastAsk = -1;
    for (let i = live.length - 1; i >= 0; i--) {
        if (isAsk(live[i])) {
            lastAsk = i;
            break;
        }
    }
    if (live.slice(lastAsk + 1).some(it => it.kind === 'recap')) return { due: false, reason: 'native' };

    // Something new since the last recap: the agent said or did something.
    const prevAt = opts.prev ? live.findIndex(it => it.id === opts.prev!.after) : -1;
    const since = live.slice(prevAt + 1);
    if (!since.some(it => (it.kind === 'assistant' && said(it)) || it.kind === 'tool')) return { due: false, reason: 'nothing_new' };
    // A one-line exchange needs no recap: it is all on screen.
    const asks = live.filter(isAsk).length;
    const tools = live.filter(it => it.kind === 'tool').length;
    if (asks < 2 && tools < 1) return { due: false, reason: 'nothing_new' };

    return { due: true, after: last.id, conversation: recapConversation(live, opts.prev) };
}

function clip(s: string, n: number): string {
    const t = s.trim().replace(/\n{3,}/g, '\n\n');
    return t.length > n ? `${t.slice(0, n)}…` : t;
}

function oneLine(s: string, n: number): string {
    return clip(s.replace(/\s+/g, ' '), n);
}

/** A tool call in a few words: its summary, else what it ran or touched. */
function toolLine(tool: NonNullable<HerdrChatItem['tool']>): string {
    const input = tool.input ?? {};
    const pick = ['command', 'cmd', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt']
        .map(k => input[k])
        .find(v => typeof v === 'string' && v.trim()) as string | undefined;
    const what = tool.summary?.trim() || pick || '';
    return `Tool ${tool.name}${what ? `: ${oneLine(what, 200)}` : ''}${tool.is_error ? ' (failed)' : ''}`;
}

/** The latest turns as plain text for the model, oldest first. */
export function recapConversation(items: HerdrChatItem[], prev?: HerdrRecap): string {
    let start = 0;
    let turns = 0;
    for (let i = items.length - 1; i >= 0; i--) {
        if (isAsk(items[i]) && ++turns >= LOOKBACK_TURNS) {
            start = i;
            break;
        }
    }
    const lines: string[] = [];
    let skipping = false;
    for (const it of items.slice(start)) {
        if (it.kind === 'user' && said(it)) skipping = isAlmaNote(it.text);
        if (skipping) continue;
        switch (it.kind) {
            case 'user':
                if (said(it)) lines.push(`User: ${clip(it.text!, 1_500)}`);
                break;
            case 'assistant':
                if (said(it)) lines.push(`Agent: ${clip(it.text!, 1_500)}`);
                break;
            case 'tool':
                if (it.tool) lines.push(toolLine(it.tool));
                break;
            case 'recap':
                if (said(it)) lines.push(`Earlier recap: ${oneLine(it.text!, 400)}`);
                break;
            case 'teammate':
                if (said(it)) lines.push(`Teammate ${it.from ?? ''}: ${oneLine(it.summary || it.text!, 300)}`);
                break;
            case 'notice':
                if (said(it)) lines.push(`Notice: ${oneLine(it.text!, 200)}`);
                break;
        }
    }
    let text = lines.join('\n\n');
    if (text.length > INPUT_CHARS) text = `…${text.slice(text.length - INPUT_CHARS)}`;
    return prev ? `Earlier recap: ${prev.text}\n\n${text}` : text;
}

export const RECAP_SYSTEM = `You write the recap a coding agent shows its user when they come back to an idle session.
Speak as the agent, in the first person. One or two short sentences, at most about 40 words (about 80 characters in Chinese or Japanese): where things stand — what was done or found — then what comes next, or what you are waiting on from the user.
Use only what the conversation says; never invent progress, files or results. If the last turn failed or stopped, say so.
Plain text: no markdown, no lists, no heading, no lead-in like "Recap:".
Write in the language the user writes in.`;

/** A model's answer as a recap: one paragraph, no label, or null. */
export function cleanRecap(raw: string | null | undefined): string | null {
    if (!raw) return null;
    const t = raw
        .replace(/<\/?[a-z][^>]*>/gi, ' ')
        .replace(/[*_`#]+/g, '')
        .replace(/^\s*(recap|summary|回顾|总结|概要|振り返り)\s*[:：]\s*/i, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!t) return null;
    return t.length > 600 ? `${t.slice(0, 600).trimEnd()}…` : t;
}

/** The recaps of each session, kept in a file, and the writing of new ones. */
export class HerdrRecaps {
    private readonly bySession = new Map<string, HerdrRecap[]>();
    private readonly writing = new Map<string, Promise<{ made: boolean; reason?: RecapSkip }>>();
    private saveTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(
        private readonly write: RecapWriter | null,
        private readonly file: string | null = null,
        private readonly timeoutMs = RECAP_TIMEOUT_MS
    ) {
        if (file) this.load(file);
    }

    of(session: string): HerdrRecap[] {
        return this.bySession.get(session) ?? [];
    }

    /**
     * Writes the session's recap when one is due (planRecap); one at a time
     * per session, so two clients opening the chat get the same one.
     */
    async ensure(
        session: string,
        items: HerdrChatItem[],
        opts: { now: number; lastActivity: number; status: string | null }
    ): Promise<{ made: boolean; reason?: RecapSkip }> {
        const running = this.writing.get(session);
        if (running) return running;
        const list = this.of(session);
        const plan = planRecap(items, { ...opts, prev: list[list.length - 1] });
        if (!plan.due) return { made: false, reason: plan.reason };
        if (!this.write) return { made: false, reason: 'no_model' };
        const job = this.run(session, plan.after, plan.conversation).finally(() => this.writing.delete(session));
        this.writing.set(session, job);
        return job;
    }

    private async run(session: string, after: string, conversation: string): Promise<{ made: boolean; reason?: RecapSkip }> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<null>(resolve => (timer = setTimeout(() => resolve(null), this.timeoutMs)));
        const text = await Promise.race([this.write!(conversation).then(cleanRecap), late])
            .catch(err => {
                console.warn(`[herdr] writing a recap failed: ${err}`);
                return null;
            })
            .finally(() => clearTimeout(timer));
        if (!text) return { made: false, reason: 'failed' };
        const recap: HerdrRecap = {
            id: `recap-${crypto.createHash('sha1').update(`${session}\u0000${after}`).digest('hex').slice(0, 16)}`,
            text,
            time: new Date().toISOString(),
            after,
        };
        const list = [...this.of(session).filter(r => r.after !== after), recap].slice(-PER_SESSION);
        this.bySession.delete(session);
        this.bySession.set(session, list);
        while (this.bySession.size > SESSIONS) this.bySession.delete(this.bySession.keys().next().value!);
        this.scheduleSave();
        return { made: true };
    }

    private load(file: string): void {
        try {
            const saved: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!saved || typeof saved !== 'object') return;
            for (const [session, list] of Object.entries(saved as Record<string, unknown>)) {
                if (!Array.isArray(list)) continue;
                const ok = list.filter(
                    (r): r is HerdrRecap =>
                        !!r && typeof r.id === 'string' && typeof r.text === 'string' && typeof r.time === 'string' && typeof r.after === 'string'
                );
                if (ok.length) this.bySession.set(session, ok.slice(-PER_SESSION));
            }
        } catch {
            /* none written yet */
        }
    }

    private scheduleSave(): void {
        if (!this.file || this.saveTimer) return;
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.save();
        }, SAVE_DELAY_MS);
        this.saveTimer.unref?.();
    }

    /** Writes the recaps now (tests, and a quit that shouldn't lose the last one). */
    save(): void {
        if (!this.file) return;
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            const tmp = `${this.file}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.bySession)));
            fs.renameSync(tmp, this.file);
        } catch (err) {
            console.warn(`[herdr] saving recaps failed: ${err}`);
        }
    }
}
