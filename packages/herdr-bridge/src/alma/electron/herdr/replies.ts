/**
 * The replies a finished turn suggests: the chips over a herdr chat's
 * composer, each sent with one tap. The tool model reads the agent's last
 * message (and what the user last asked) and writes what the user is likely
 * to send next, in the user's own words. They used to be cut out of the
 * reply by its "我可以…" / "Want me to…" phrases, which took any sentence
 * that merely held those words ("这一步不需要我们手动处理" gave "们手动处理");
 * clients still fall back to that when there is no tool model.
 *
 * POST /api/herdr/replies {reply, ask?, pane_id?} → {replies, made, reason?}:
 * made is true when the tool model answered, even with none (nothing follows
 * naturally), so a client shows none then and does not fall back. reason:
 * off (Settings → Chat → Auto suggestions is off), no_model, failed, short.
 *
 * Mirrored by server-go/internal/herdr/replies.go.
 */

import crypto from 'crypto';

/** How many replies a turn gets at most: a row, not a list. */
export const REPLIES_MAX = 3;
const REPLY_TAIL = 4000;
const ASK_TAIL = 1500;
const MIN_REPLY = 2;
const MAX_REPLY = 120;
const CACHE_SIZE = 256;

export const REPLIES_SYSTEM = `You suggest what the user of a coding agent is most likely to send next. Your suggestions appear as tap-to-send replies above the message box after the agent finishes its turn.

Write 0 to 3 replies. Each is a complete message the user could send as is, in the user's voice, addressed to the agent — for example "Run the tests", "Push it and open a PR", "Why did the first approach fail?", "好，提交吧", "改成用环境变量配置".

- Ground every reply in the agent's last message: answer the question it asked, accept what it offered to do, pick one of the options it listed, or ask for the obvious next step.
- When the agent asked a question or listed options, the replies answer it: one reply per option, the most likely first.
- Never copy a sentence or clause of the agent's message as a reply. A reply is what the user says back, not what the agent said.
- Short: at most about 12 words (about 20 characters in Chinese or Japanese). Plain text, no markdown, no quotes, no trailing period.
- No filler: no thanks, praise, "OK", or bare "continue" — unless the agent stopped mid-task and is waiting for the go-ahead.
- If nothing naturally follows (the agent answered and asked or offered nothing), return no replies.
- Write in the language the user writes in (their last message); if it is missing, the language of the agent's message.

Answer with JSON only: {"replies": ["...", "..."]}`;

function tail(s: string, n: number): string {
    const chars = Array.from(s);
    return chars.length <= n ? s : '…' + chars.slice(chars.length - n).join('');
}

/** What the user asked and the end of what the agent answered. */
export function repliesPrompt(ask: string, reply: string): string {
    let out = '';
    const a = ask.trim();
    if (a) out += `The user's last message:\n"""\n${tail(a, ASK_TAIL)}\n"""\n\n`;
    out += `The agent's last message:\n"""\n${tail(reply.trim(), REPLY_TAIL)}\n"""\n\nThe user's likely next replies, as JSON:`;
    return out;
}

const QUOTES = `"'“”‘’「」『』`;

/** One line of plain text, without the quotes, list mark, markdown or trailing period a model may add. */
export function cleanReply(t: string): string {
    let s = t.split(/\s+/).filter(Boolean).join(' ');
    s = s.replace(/^(?:[-*•>]\s*|\d+[.)、]\s*)/, '');
    s = s.replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, '$1');
    s = s.replace(/\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|`([^`\n]*)`/g, (_m, a, b, c, d) => a ?? b ?? c ?? d ?? '');
    let i = 0;
    let j = s.length;
    while (i < j && (QUOTES.includes(s[i]) || s[i] === ' ')) i++;
    while (j > i && (QUOTES.includes(s[j - 1]) || s[j - 1] === ' ')) j--;
    s = s.slice(i, j).replace(/[.。]+$/, '');
    return s.trim();
}

/** The model's answer as at most REPLIES_MAX plain, distinct replies. A missing or broken answer is none. */
export function parseReplies(raw: string): string[] {
    let s = raw.trim();
    const fence = /^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/.exec(s);
    if (fence) s = fence[1];
    const i = s.indexOf('{');
    const j = s.lastIndexOf('}');
    if (i >= 0 && j > i) s = s.slice(i, j + 1);
    let v: unknown;
    try {
        v = JSON.parse(s);
    } catch {
        return [];
    }
    const list = v && typeof v === 'object' && !Array.isArray(v) ? (v as { replies?: unknown }).replies : null;
    if (!Array.isArray(list)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const e of list) {
        if (typeof e !== 'string') continue;
        const t = cleanReply(e);
        const n = Array.from(t).length;
        if (n < MIN_REPLY || n > MAX_REPLY) continue;
        const k = t.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(t);
        if (out.length === REPLIES_MAX) break;
    }
    return out;
}

/** Asks the tool model: null when there is none (or it can't be built). Throws when the call fails. */
export type RepliesWriter = (prompt: string) => Promise<string | null>;

export type RepliesReason = 'off' | 'no_model' | 'failed' | 'short';
export interface RepliesResult {
    replies: string[];
    made: boolean;
    reason?: RepliesReason;
}

/** Settings → Chat → Auto suggestions (chat.autoSuggestions.enabled): on unless it is false, the same switch as an Alma chat's quick replies. */
export function repliesOn(settings: unknown): boolean {
    const s = settings as { chat?: { autoSuggestions?: { enabled?: unknown } } } | null | undefined;
    return s?.chat?.autoSuggestions?.enabled !== false;
}

/**
 * A turn's replies, written once: the phone, the iPad and the desktop open
 * the same chat, and the answer is kept by the turn's text so a second asker
 * (or a reopened chat) costs nothing.
 */
export class HerdrReplies {
    private readonly cache = new Map<string, string[]>();
    private readonly inflight = new Map<string, Promise<RepliesResult>>();

    constructor(
        private readonly write: RepliesWriter | null,
        private readonly on: () => boolean = () => true
    ) {}

    async repliesFor(ask: string, reply: string): Promise<RepliesResult> {
        if (!this.on()) return { replies: [], made: false, reason: 'off' };
        if (Array.from(reply.trim()).length < 2) return { replies: [], made: false, reason: 'short' };
        const write = this.write;
        if (!write) return { replies: [], made: false, reason: 'no_model' };
        const key = crypto
            .createHash('sha1')
            .update(ask.trim() + '\u0000' + reply.trim())
            .digest('hex');
        const hit = this.cache.get(key);
        if (hit) return { replies: hit, made: true };
        const going = this.inflight.get(key);
        if (going) return going;
        const call = (async (): Promise<RepliesResult> => {
            try {
                const raw = await write(repliesPrompt(ask, reply));
                if (raw == null) return { replies: [], made: false, reason: 'no_model' };
                const replies = parseReplies(raw);
                this.cache.set(key, replies);
                while (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value as string);
                return { replies, made: true };
            } catch (err) {
                console.warn('[herdr] writing replies failed:', err instanceof Error ? err.message : err);
                return { replies: [], made: false, reason: 'failed' };
            } finally {
                this.inflight.delete(key);
            }
        })();
        this.inflight.set(key, call);
        return call;
    }
}
