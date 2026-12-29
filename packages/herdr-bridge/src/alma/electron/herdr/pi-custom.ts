import type { HerdrChatImage, HerdrChatItem, HerdrChatTool } from './transcript';

// eslint-disable-next-line no-control-regex
const RE_ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78]/g;
const RE_ATTR = /([a-zA-Z_][\w-]*)="([^"]*)"/g;
const RE_SYSTEM_NOTICE_WRAP = /^<system-notice>\s*([\s\S]*?)\s*<\/system-notice>$/;
const RE_IRC_WRAP = /^<irc>\s*([\s\S]*?)\s*<\/irc>$/;
const RE_IRC_FROM = /^Incoming IRC message from agent `([^`]+)`[^\n]*:/;
const RE_HARNESS_ESCAPED = /&lt;(\s*\/?\s*(?:irc|system-[a-z][a-z-]*))([^a-zA-Z0-9_-]|$)/gi;
const RE_ASYNC_SINGLE_HEAD = /^Background job (\S+)(?: \(([^\n]+)\))? has completed\.$/;
const RE_ASYNC_SINGLE_MULTI_HEAD = /^Background job (\S+) \(([\s\S]*?)\) has completed\.(?:\r?\n|$)/;
const RE_ASYNC_MULTI_HEAD = /^── Job (\S+)(?: \(([^\n]+)\))? ──$/;
const RE_IDLE_LINE = /^\S+ is now idle — message it via /;
const RE_AGENT_URL_LINE = /^Agent:\s*(?:agent|history):\/\//;

const IRC_TYPES: Record<string, true> = {
    'irc:incoming': true,
    'irc:autoreply': true,
    'irc:relay': true,
    'irc:workpool': true,
};

function asObj(v: unknown): Record<string, unknown> | null {
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(obj: Record<string, unknown> | null, key: string): string {
    const v = obj?.[key];
    return typeof v === 'string' ? v : '';
}

function finiteInt(v: unknown): number | undefined {
    return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : undefined;
}

function truncateText(s: string, n: number): string {
    if (s.length <= n) return s;
    let cut = n;
    const code = s.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
    return s.slice(0, cut) + '\n…';
}

function truncateInline(s: string, n: number): string {
    if (s.length <= n) return s;
    let cut = n;
    const code = s.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
    return s.slice(0, cut) + '…';
}

function firstNonEmpty(...candidates: string[]): string {
    for (const c of candidates) {
        const s = truncateInline(c.split(/\s+/).filter(Boolean).join(' ').replace(/"/g, "'"), 200);
        if (s) return s;
    }
    return '';
}

function unescapeHarnessTags(s: string): string {
    return s.replace(RE_HARNESS_ESCAPED, '<$1$2');
}

function unwrapSystemNotice(raw: string): string {
    const trimmed = raw.trim();
    const m = RE_SYSTEM_NOTICE_WRAP.exec(trimmed);
    return m ? m[1].trim() : trimmed;
}

function isoFromDuration(endIso: string | undefined, durationMs: unknown): string | undefined {
    const dur = typeof durationMs === 'number' && Number.isFinite(durationMs) ? durationMs : undefined;
    if (!endIso || dur === undefined || dur <= 0) return undefined;
    const end = Date.parse(endIso);
    if (!Number.isFinite(end)) return undefined;
    const start = Math.trunc(end - dur);
    if (Math.abs(start) > 8.64e15) return undefined;
    return new Date(start).toISOString();
}

function isoFromEpochMs(v: unknown): string | undefined {
    const ms = typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    if (ms === undefined || ms <= 0 || Math.abs(ms) > 8.64e15) return undefined;
    return new Date(Math.trunc(ms)).toISOString();
}

function baseName(p: string): string {
    let end = p.length;
    while (end > 0 && (p[end - 1] === '/' || p[end - 1] === '\\')) end--;
    const s = p.slice(0, end);
    const slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return slash >= 0 ? s.slice(slash + 1) : s;
}

function stripTrailingAgentBoilerplate(text: string): string {
    const lines = text.split('\n');
    let end = lines.length;
    while (end > 0) {
        const l = lines[end - 1].replace(/\r$/, '').trim();
        if (l === '' || RE_IDLE_LINE.test(l) || RE_AGENT_URL_LINE.test(l)) {
            end--;
            continue;
        }
        break;
    }
    return lines.slice(0, end).join('\n').trim();
}

interface AsyncSection {
    jobId: string;
    headerLabel: string;
    body: string;
}

function stripResumeLead(body: string): string {
    if (body === 'Resume your work using the result below.') return '';
    if (body.startsWith('Resume your work using the result below.\r\n')) {
        return body.slice('Resume your work using the result below.\r\n'.length).trim();
    }
    if (body.startsWith('Resume your work using the result below.\n')) {
        return body.slice('Resume your work using the result below.\n'.length).trim();
    }
    return body.trim();
}

function splitAsyncSections(rawText: string): AsyncSection[] {
    const unwrapped = unwrapSystemNotice(rawText);
    const rawLines = unwrapped.split('\n');
    const multi: { jobId: string; headerLabel: string; lines: string[] }[] = [];
    for (const rawLine of rawLines) {
        const line = rawLine.replace(/\r$/, '');
        const m = RE_ASYNC_MULTI_HEAD.exec(line);
        if (m) {
            multi.push({ jobId: m[1], headerLabel: m[2] ? unescapeHarnessTags(m[2]) : '', lines: [] });
        } else if (multi.length > 0) {
            multi[multi.length - 1].lines.push(rawLine);
        }
    }
    if (multi.length > 0) {
        return multi.map(s => ({ jobId: s.jobId, headerLabel: s.headerLabel, body: s.lines.join('\n').trim() }));
    }
    if (rawLines.length > 0) {
        const first = rawLines[0].replace(/\r$/, '');
        const m = RE_ASYNC_SINGLE_HEAD.exec(first);
        if (m) {
            return [
                {
                    jobId: m[1],
                    headerLabel: m[2] ? unescapeHarnessTags(m[2]) : '',
                    body: stripResumeLead(rawLines.slice(1).join('\n')),
                },
            ];
        }
        if (unwrapped.startsWith('Background job ')) {
            const mm = RE_ASYNC_SINGLE_MULTI_HEAD.exec(unwrapped);
            if (mm) {
                return [
                    {
                        jobId: mm[1],
                        headerLabel: unescapeHarnessTags(mm[2]),
                        body: stripResumeLead(unwrapped.slice(mm[0].length)),
                    },
                ];
            }
        }
    }
    return [{ jobId: '', headerLabel: '', body: unwrapped }];
}

function findTagOpen(s: string, tag: string): { openStart: number; openEnd: number } | null {
    const prefix = '<' + tag;
    let from = 0;
    while (from < s.length) {
        const idx = s.indexOf(prefix, from);
        if (idx < 0) return null;
        const after = idx + prefix.length;
        if (after < s.length) {
            const ch = s[after];
            if (ch === '>' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
                const gt = s.indexOf('>', after);
                if (gt < 0) return null;
                return { openStart: idx, openEnd: gt };
            }
        }
        from = after;
    }
    return null;
}

function extractXmlSection(s: string, tag: string, useLastClose: boolean): string {
    const open = findTagOpen(s, tag);
    if (!open) return '';
    const start = open.openEnd + 1;
    const closeTag = `</${tag}>`;
    const closeIdx = useLastClose ? s.lastIndexOf(closeTag) : s.indexOf(closeTag, start);
    if (closeIdx < start) return '';
    return s.slice(start, closeIdx).trim();
}

interface ParsedTaskResult {
    agent: string;
    status: string;
    model: string;
    report: string;
}

function parseTaskResult(body: string): ParsedTaskResult {
    const open = findTagOpen(body, 'task-result');
    const closeIdx = open ? body.lastIndexOf('</task-result>') : -1;
    if (!open || closeIdx <= open.openEnd) {
        return {
            agent: '',
            status: '',
            model: '',
            report: unescapeHarnessTags(stripTrailingAgentBoilerplate(body)).replace(RE_ANSI, '').trim(),
        };
    }
    const attrStr = body.slice(open.openStart + '<task-result'.length, open.openEnd);
    const attrs: Record<string, string> = {};
    for (const a of attrStr.matchAll(RE_ATTR)) attrs[a[1]] = a[2];
    const inner = body.slice(open.openEnd + 1, closeIdx);
    const abortReason = extractXmlSection(inner, 'abort-reason', false);
    const errText = extractXmlSection(inner, 'error', false);
    const output = extractXmlSection(inner, 'output', true) || extractXmlSection(inner, 'preview', true);
    const mergeSummary = extractXmlSection(inner, 'merge-summary', false);
    const handedOff = extractXmlSection(inner, 'handed-off-jobs', false);

    const parts: string[] = [];
    if (abortReason) parts.push(`Aborted: ${abortReason}`);
    if (errText) parts.push(`Error: ${errText}`);
    const emptyNoOutput = output === '(no output)' || output.startsWith('(no output) after ');
    if (output && !((abortReason || errText) && emptyNoOutput)) parts.push(output);
    if (mergeSummary) parts.push(`Merge summary:\n${mergeSummary}`);
    if (handedOff) parts.push(`Handed-off jobs:\n${handedOff}`);

    const after = stripTrailingAgentBoilerplate(body.slice(closeIdx + '</task-result>'.length));
    if (after.startsWith('Structured output:')) parts.push(after);

    return {
        agent: (attrs.agent ?? '').trim(),
        status: (attrs.status ?? '').trim(),
        model: (attrs.model ?? '').trim(),
        report: unescapeHarnessTags(parts.join('\n\n')).replace(RE_ANSI, '').trim(),
    };
}

function asyncResultItems(
    uuid: string,
    time: string | undefined,
    rawText: string,
    images: HerdrChatImage[],
    details: Record<string, unknown> | null
): HerdrChatItem[] {
    const sections = splitAsyncSections(rawText);
    let jobs: Record<string, unknown>[] = [];
    if (Array.isArray(details?.jobs)) {
        for (const j of details.jobs) {
            const o = asObj(j);
            if (o) jobs.push(o);
        }
    }
    if (jobs.length === 0 && details && str(details, 'jobId')) {
        jobs = [details];
    }
    if (jobs.length === 0 && sections.length > 0 && sections[0].jobId) {
        jobs = sections.map(s => ({ jobId: s.jobId }));
    }
    if (jobs.length === 0) return [];

    const used = new Set<number>();
    const matchSection = (jobId: string, idx: number): AsyncSection => {
        if (sections.length === jobs.length) return sections[idx];
        if (jobId) {
            for (let i = 0; i < sections.length; i++) {
                if (!used.has(i) && sections[i].jobId === jobId) {
                    used.add(i);
                    return sections[i];
                }
            }
        }
        if (idx < sections.length && !used.has(idx)) {
            used.add(idx);
            return sections[idx];
        }
        return { jobId: '', headerLabel: '', body: '' };
    };

    const out: HerdrChatItem[] = [];
    for (let idx = 0; idx < jobs.length; idx++) {
        const j = jobs[idx];
        const jobId = str(j, 'jobId');
        const section = matchSection(jobId, idx);
        let type = str(j, 'type');
        if (!type) {
            if (section.body.includes('<task-result')) type = 'task';
            else if (section.headerLabel) type = 'bash';
        }
        let status = str(j, 'status');
        const exitCode = finiteInt(j.exitCode);
        const startedAt = isoFromDuration(time, j.durationMs);
        const itemId = idx === 0 ? uuid : `${uuid}:${idx}`;
        const imgs = idx === 0 && images.length > 0 ? images : undefined;

        if (type === 'task') {
            const parsed = parseTaskResult(section.body);
            if (!status && parsed.status) {
                const lower = parsed.status.toLowerCase();
                if (lower === 'cancelled' || lower === 'aborted') status = 'cancelled';
                else if (lower.includes('fail') || lower.includes('error')) status = 'failed';
            }
            const failed = status === 'failed' || (exitCode !== undefined && exitCode !== 0);
            const cancelled = !failed && status === 'cancelled';
            const verb = failed ? (exitCode !== undefined ? `failed (exit code ${exitCode})` : 'failed') : cancelled ? 'stopped' : 'finished';
            const name = firstNonEmpty(str(j, 'agentId'), jobId, str(j, 'label'), 'subagent');
            const input: Record<string, unknown> = {};
            if (parsed.agent) input.agent = truncateText(parsed.agent, 4000);
            if (parsed.model) input.model = truncateText(parsed.model, 4000);
            const tool: HerdrChatTool = {
                id: jobId || str(j, 'agentId') || itemId,
                name: 'Agent',
                input: Object.keys(input).length > 0 ? input : undefined,
                result: truncateText(parsed.report, 6000) || undefined,
                result_images: imgs,
                is_error: failed || undefined,
                done: true,
                started_at: startedAt,
            };
            out.push({ id: itemId, kind: 'notice', time, text: `Agent "${name}" ${verb}`, tool });
            continue;
        }

        const failed = status === 'failed' || (exitCode !== undefined && exitCode !== 0);
        const cancelled = !failed && status === 'cancelled';
        const verb = failed ? (exitCode !== undefined ? `failed (exit code ${exitCode})` : 'failed') : cancelled ? 'stopped' : 'completed';
        const output = unescapeHarnessTags(stripTrailingAgentBoilerplate(section.body)).replace(RE_ANSI, '').trim();

        if (type === 'bash') {
            const title = firstNonEmpty(str(j, 'intent'), str(j, 'label'), jobId, 'bash');
            const command = (section.headerLabel || str(j, 'label')).trim();
            const tool: HerdrChatTool = {
                id: jobId || itemId,
                name: 'Bash',
                input: command ? { command: truncateText(command, 4000) } : undefined,
                result: truncateText(output, 6000) || undefined,
                result_images: imgs,
                is_error: failed || undefined,
                done: true,
                started_at: startedAt,
            };
            out.push({ id: itemId, kind: 'notice', time, text: `Background command "${title}" ${verb}`, tool });
            continue;
        }

        const title = firstNonEmpty(str(j, 'intent'), str(j, 'label'), jobId, 'job');
        const tool: HerdrChatTool = {
            id: jobId || itemId,
            name: type === 'eval' ? 'Eval' : 'Task',
            result: truncateText(output, 6000) || undefined,
            result_images: imgs,
            is_error: failed || undefined,
            done: true,
            started_at: startedAt,
        };
        out.push({ id: itemId, kind: 'notice', time, text: `Background task "${title}" ${verb}`, tool });
    }
    return out;
}

function ircCustomItems(uuid: string, time: string | undefined, customType: string, rawText: string, details: Record<string, unknown> | null): HerdrChatItem[] {
    let from = (str(details, 'fromLabel') || str(details, 'from') || str(details, 'pool')).trim();
    let body = (customType === 'irc:incoming' ? str(details, 'message') || str(details, 'body') : str(details, 'body') || str(details, 'message')).trim();
    if (!body) {
        const trimmed = rawText.trim();
        const m = RE_IRC_WRAP.exec(trimmed);
        let inner = m ? m[1].trim() : trimmed;
        const fm = RE_IRC_FROM.exec(inner);
        if (fm) {
            if (!from) from = fm[1].trim();
            inner = inner.slice(fm[0].length).trim();
        }
        body = unescapeHarnessTags(inner);
    }
    body = body.replace(RE_ANSI, '').trim();
    if (!body) return [];
    return [{ id: uuid, kind: 'teammate', time, from: from || undefined, text: truncateText(body, 8000) }];
}

function launchCompletionItems(uuid: string, time: string | undefined, details: Record<string, unknown> | null): HerdrChatItem[] {
    if (!Array.isArray(details?.daemons) || details.daemons.length === 0) return [];
    const out: HerdrChatItem[] = [];
    for (let idx = 0; idx < details.daemons.length; idx++) {
        const d = asObj(details.daemons[idx]);
        if (!d) continue;
        const itemId = idx === 0 ? uuid : `${uuid}:${idx}`;
        const name = firstNonEmpty(str(d, 'key'), str(d, 'label'), str(d, 'name'), 'process');
        const exitCode = finiteInt(d.exitCode);
        const failed = str(d, 'state') === 'failed' || (exitCode !== undefined && exitCode !== 0);
        const verb = failed
            ? exitCode !== undefined
                ? `failed (exit code ${exitCode})`
                : 'failed'
            : exitCode !== undefined
              ? `completed (exit code ${exitCode})`
              : 'completed';
        const command = str(d, 'command').trim();
        const tool: HerdrChatTool = {
            id: str(d, 'id') || str(d, 'key') || itemId,
            name: 'Bash',
            input: command ? { command: truncateText(command, 4000) } : undefined,
            is_error: failed || undefined,
            done: true,
            started_at: isoFromEpochMs(d.startedAt),
        };
        out.push({ id: itemId, kind: 'notice', time, text: `Background command "${name}" ${verb}`, tool });
    }
    return out;
}

function lateDiagnosticItems(uuid: string, time: string | undefined, rawText: string, details: Record<string, unknown> | null): HerdrChatItem[] {
    if (!Array.isArray(details?.files) || details.files.length === 0) return [];
    const names: string[] = [];
    const summaries: string[] = [];
    const messages: string[] = [];
    let errored = false;
    for (const f of details.files) {
        const o = asObj(f);
        if (!o) continue;
        const p = str(o, 'path').trim();
        if (p) {
            const b = baseName(p);
            if (b) names.push(b);
        }
        const sum = str(o, 'summary').trim();
        if (sum) summaries.push(sum);
        if (o.errored === true) errored = true;
        if (Array.isArray(o.messages)) {
            for (const m of o.messages) {
                if (typeof m === 'string' && m.trim()) messages.push(m.replace(RE_ANSI, ''));
            }
        }
    }
    let head = 'Late diagnostics';
    if (names.length === 1) {
        head = `Late diagnostics: ${names[0]}`;
    } else if (names.length > 1) {
        head = `Late diagnostics: ${names.slice(0, 2).join(', ')}${names.length > 2 ? ` +${names.length - 2}` : ''}`;
    }
    if (summaries.length > 0) head += ` (${summaries.join(', ')})`;
    const title = firstNonEmpty(head, 'Late diagnostics');
    const resultText = messages.length > 0 ? messages.join('\n') : unescapeHarnessTags(unwrapSystemNotice(rawText)).replace(RE_ANSI, '').trim();
    const tool: HerdrChatTool = {
        id: uuid,
        name: 'Diagnostics',
        result: truncateText(resultText, 6000) || undefined,
        is_error: errored || undefined,
        done: true,
    };
    return [{ id: uuid, kind: 'notice', time, text: `Monitor "${title}" ${errored ? 'failed' : 'finished'}`, tool }];
}

function asyncNotifyItems(uuid: string, time: string | undefined, details: Record<string, unknown> | null): HerdrChatItem[] {
    if (!Array.isArray(details?.reports) || details.reports.length === 0) return [];
    const out: HerdrChatItem[] = [];
    for (let idx = 0; idx < details.reports.length; idx++) {
        const r = asObj(details.reports[idx]);
        if (!r) continue;
        const itemId = idx === 0 ? uuid : `${uuid}:${idx}`;
        const rid = str(r, 'id').trim() || 'job';
        const pat = str(r, 'pattern').trim();
        const title = firstNonEmpty(pat ? `${rid} /${pat}/` : rid, 'job');
        const lines: string[] = [];
        if (Array.isArray(r.lines)) {
            for (const l of r.lines) {
                if (typeof l === 'string') lines.push(l.replace(RE_ANSI, ''));
            }
        }
        const omittedRaw = finiteInt(r.omitted);
        const omitted = omittedRaw !== undefined && omittedRaw > 0 ? omittedRaw : 0;
        const total = lines.length + omitted;
        const verb = total > 0 ? `matched ${total} ${total === 1 ? 'line' : 'lines'}` : 'completed';
        const bodyLines = [...lines];
        if (omitted > 0) bodyLines.push(`… ${omitted} more`);
        if (r.stopped === true) bodyLines.push('Matched too often: notify is off for it');
        const tool: HerdrChatTool = {
            id: rid,
            name: 'Monitor',
            result: truncateText(bodyLines.join('\n'), 6000) || undefined,
            done: true,
        };
        out.push({ id: itemId, kind: 'notice', time, text: `Monitor "${title}" ${verb}`, tool });
    }
    return out;
}

function tanResultItems(uuid: string, time: string | undefined, rawText: string, details: Record<string, unknown> | null): HerdrChatItem[] {
    if (!details) return [];
    const agentId = str(details, 'agentId');
    const jobId = str(details, 'jobId');
    const name = firstNonEmpty(agentId, jobId, 'tan');
    const failed = Boolean(details.failed);
    const work = (str(details, 'work') || rawText).trim();
    const report = str(details, 'report').replace(RE_ANSI, '').trim();
    const tool: HerdrChatTool = {
        id: jobId || agentId || uuid,
        name: 'Agent',
        input: work ? { prompt: truncateText(work, 4000) } : undefined,
        result: truncateText(report, 6000) || undefined,
        is_error: failed || undefined,
        done: true,
        started_at: isoFromDuration(time, details.durationMs),
    };
    return [{ id: uuid, kind: 'notice', time, text: `Agent "${name}" ${failed ? 'failed' : 'finished'}`, tool }];
}

function advisorItems(uuid: string, time: string | undefined, details: Record<string, unknown> | null): HerdrChatItem[] {
    if (!Array.isArray(details?.notes) || details.notes.length === 0) return [];
    const sources = new Set<string>();
    const rawNotes: { advisor: string; severity: string; note: string }[] = [];
    for (const item of details.notes) {
        const o = asObj(item);
        if (!o) continue;
        const note = str(o, 'note').replace(RE_ANSI, '').trim();
        if (!note) continue;
        const adv = str(o, 'advisor').trim();
        const source = adv && adv !== 'default' ? adv : '';
        sources.add(source);
        rawNotes.push({ advisor: source, severity: str(o, 'severity').trim(), note });
    }
    if (rawNotes.length === 0) return [];
    const attribute = sources.size > 1;
    const sole = sources.size === 1 ? [...sources][0] : '';
    const labels: Record<string, string> = { blocker: '[Blocker] ', concern: '[Concern] ', nit: '[Nit] ' };
    const formatted = rawNotes.map(n => {
        const prefix = (labels[n.severity] ?? '') + (attribute && n.advisor ? `${n.advisor} · ` : '');
        return prefix + n.note;
    });
    return [{ id: uuid, kind: 'teammate', time, from: sole || 'Advisor', text: truncateText(formatted.join('\n\n'), 8000) }];
}

/**
 * Turns a displayed pi / omp custom_message (or `role: "custom"`) into clean
 * chat items: background jobs as expandable notice events with their command
 * or Markdown report, IRC messages as teammate cards, and any generic
 * `<system-notice>` unwrapped of its XML shell.
 */
export function piCustomItems(
    uuid: string,
    time: string | undefined,
    customType: string,
    rawText: string,
    images: HerdrChatImage[],
    rawDetails: unknown
): HerdrChatItem[] {
    const details = asObj(rawDetails);
    if (customType === 'async-result') {
        const items = asyncResultItems(uuid, time, rawText, images, details);
        if (items.length > 0) return items;
    } else if (IRC_TYPES[customType]) {
        const items = ircCustomItems(uuid, time, customType, rawText, details);
        if (items.length > 0) return items;
    } else if (customType === 'launch-completion') {
        const items = launchCompletionItems(uuid, time, details);
        if (items.length > 0) return items;
    } else if (customType === 'lsp-late-diagnostic') {
        const items = lateDiagnosticItems(uuid, time, rawText, details);
        if (items.length > 0) return items;
    } else if (customType === 'async-notify') {
        const items = asyncNotifyItems(uuid, time, details);
        if (items.length > 0) return items;
    } else if (customType === 'tan-result') {
        const items = tanResultItems(uuid, time, rawText, details);
        if (items.length > 0) return items;
    } else if (customType === 'advisor') {
        const items = advisorItems(uuid, time, details);
        if (items.length > 0) return items;
    }
    const trimmed = rawText.trim();
    const unwrapped = RE_SYSTEM_NOTICE_WRAP.exec(trimmed);
    const text = unwrapped ? unescapeHarnessTags(unwrapped[1]).trim() : trimmed;
    if (!text) return [];
    return [{ id: uuid, kind: 'notice', time, text: truncateText(text, 2000) }];
}
