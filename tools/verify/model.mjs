// Deterministic OpenAI-compatible model for verification runs. No network, no real provider.
//
// Reply rules, decided from the last message the agent sends:
// - last message is a tool result            -> plain text `VERIFY_DONE <tool name>`
// - user text contains `VERIFY_TOOL <name> <json args>` and the request offers that tool
//                                             -> one call of that tool with those args; `$WORK_ID(<title>)`
//                                                in the args becomes that work's id (VERIFY_NO_WORK if unknown)
// - VERIFY_TOOL names a tool not offered      -> `VERIFY_NO_TOOL <name>`; args not JSON -> `VERIFY_BAD_ARGS <name>`
// - otherwise                                 -> plain text `VERIFY_REPLY <first 80 chars of the user text>`
// "User text" is what the person typed (the newest event of the foreground's event batch), or the whole
// last user message otherwise (e.g. the background self's brief, which carries the work goal verbatim).
// Every request is appended to `requests.jsonl` in the run's log directory, so a proof can show
// what the agent actually asked the model.
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

export const MODEL_ID = 'verify-model';

export function messageText(message) {
  const { content } = message ?? {};
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part?.text === 'string' ? part.text : '').join('');
  return '';
}

export function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === 'user') return messageText(messages[index]);
  }
  return '';
}

/**
 * The foreground agent wraps what the person typed in an event batch: lines of JSON after `本批事件：`,
 * ending before `当前事项看板：`. Return the `text` of the newest event that has one; any other prompt
 * (the background self's brief, for example) is returned whole.
 */
export function typedText(prompt) {
  const start = prompt.indexOf('本批事件：\n');
  if (start < 0) return prompt;
  const end = prompt.indexOf('\n\n当前事项看板：', start);
  const lines = prompt.slice(start + '本批事件：\n'.length, end < 0 ? undefined : end).split('\n');
  // A line is an event object (`{"messageId":…,"text":…}`), `<label>：{json}` (a work report: its
  // `report.text` is what the self said), or a plain note.
  // Typed text wins over a work report, which wins over plain lines (the agent's own notes).
  const found = { typed: [], report: [], plain: [] };
  for (const line of lines) {
    const brace = line.indexOf('{');
    let value;
    try { value = brace < 0 ? undefined : JSON.parse(brace === 0 ? line : balancedObject(line, brace) ?? ''); } catch {}
    if (typeof value?.text === 'string' && value.text) found.typed.push(value.text);
    else if (typeof value?.report?.text === 'string' && value.report.text) found.report.push(value.report.text);
    else if (line.trim()) found.plain.push(line.trim());
  }
  return found.typed.at(-1) ?? found.report.at(-1) ?? found.plain.at(-1) ?? prompt;
}

/** The first balanced `{…}` at or after `from` (strings and escapes respected), or undefined. */
export function balancedObject(text, from) {
  const open = text.indexOf('{', from);
  if (open < 0) return undefined;
  let depth = 0; let inString = false; let escaped = false;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (inString) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') inString = false; continue; }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(open, i + 1);
  }
  return undefined;
}

/**
 * `$WORK_ID(<title>)` inside VERIFY_TOOL args becomes the id of the work with that title, found in the
 * prompt the agent sent (its work board lists ids next to titles). Lets a scenario review or cancel a
 * work whose id is only known at run time.
 */
export function resolveWorkIds(args, context) {
  return args.replace(/\$WORK_ID\(([^)]+)\)/g, (whole, title) => {
    const quoted = JSON.stringify(title).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // A flat JSON object (board or recent-ended entry) carrying both the exact title and a work id.
    for (const object of context.matchAll(new RegExp(`\\{[^{}]*"title":${quoted}[^{}]*\\}`, 'g'))) {
      const id = /"(?:id|workId)":"(work:[^"]+)"/.exec(object[0]);
      if (id) return id[1];
    }
    return whole;
  });
}

export function toolNames(tools) {
  return (Array.isArray(tools) ? tools : []).map(tool => tool?.function?.name ?? tool?.name).filter(Boolean);
}

/** Pure reply decision; exported for the CLI's self test. */
export function decideReply({ messages = [], tools = [] }) {
  const last = messages.at(-1);
  if (last?.role === 'tool') {
    const call = messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === last.tool_call_id);
    return { content: `VERIFY_DONE ${call?.function?.name ?? 'tool'}` };
  }
  const text = typedText(lastUserText(messages));
  const match = /VERIFY_TOOL\s+([A-Za-z0-9_.-]+)/.exec(text);
  if (match && last?.role === 'user') {
    const name = match[1];
    if (!toolNames(tools).includes(name)) return { content: `VERIFY_NO_TOOL ${name}` };
    const rest = text.slice(match.index + match[0].length);
    const raw = /^\s*\{/.test(rest) ? balancedObject(rest, 0) : undefined;
    let args = {};
    try {
      args = raw ? JSON.parse(resolveWorkIds(raw, messages.map(messageText).join('\n'))) : {};
    } catch { return { content: `VERIFY_BAD_ARGS ${name}` }; }
    if (JSON.stringify(args).includes('$WORK_ID(')) return { content: `VERIFY_NO_WORK ${name}` };
    return { toolCall: { id: `call_${randomUUID().replaceAll('-', '')}`, name, arguments: JSON.stringify(args) } };
  }
  return { content: `VERIFY_REPLY ${text.replace(/\s+/g, ' ').trim().slice(0, 80)}` };
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (error) { reject(error); }
    });
    request.on('error', reject);
  });
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

export function startModelServer({ requestLog, runId }) {
  const server = createServer(async (request, response) => {
    const url = request.url ?? '';
    if (request.method === 'GET' && url === '/v1/models') {
      return sendJson(response, 200, { object: 'list', data: [{ id: MODEL_ID, object: 'model', owned_by: 'deepbot-verify' }] });
    }
    if (request.method === 'GET' && url === '/verify/identity') return sendJson(response, 200, { runId, pid: process.pid });
    if (request.method !== 'POST' || url !== '/v1/chat/completions') return sendJson(response, 404, { error: { message: 'not a verification endpoint' } });
    let input;
    try { input = await readBody(request); } catch { return sendJson(response, 400, { error: { message: 'invalid JSON' } }); }
    const reply = decideReply(input);
    appendFileSync(requestLog, JSON.stringify({
      at: new Date().toISOString(), lastUser: lastUserText(input.messages ?? []).slice(0, 2000),
      lastRole: input.messages?.at(-1)?.role, tools: toolNames(input.tools), reply,
    }) + '\n');
    const delta = reply.toolCall
      ? { tool_calls: [{ index: 0, id: reply.toolCall.id, type: 'function', function: { name: reply.toolCall.name, arguments: reply.toolCall.arguments } }] }
      : { content: reply.content };
    const finish = reply.toolCall ? 'tool_calls' : 'stop';
    if (!input.stream) {
      return sendJson(response, 200, { id: 'verify', object: 'chat.completion', model: MODEL_ID,
        choices: [{ index: 0, message: { role: 'assistant', ...delta }, finish_reason: finish }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    }
    const chunk = (d, finishReason) => JSON.stringify({ id: 'verify', object: 'chat.completion.chunk', model: MODEL_ID,
      choices: [{ index: 0, delta: d, finish_reason: finishReason }] });
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    response.write(`data: ${chunk({ role: 'assistant', ...delta }, null)}\n\n`);
    response.end(`data: ${chunk({}, finish)}\n\ndata: [DONE]\n\n`);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}
