// A T3 Code MCP server in miniature: bearer auth, sessions, and the project/thread tools DeepBot uses.
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

export async function startT3Fixture({
  token = 'secret',
  root,
  projects,
  defaultModelSelection = null,
  serverDefaultModelSelection = null,
  fallbackModelSelection = null,
  exhaustedProviders = [],
  callerModelSelection = null,
  providers = undefined,
  extraSearchModels = {},
  inheritedSelection = null,
  sendBehavior = {},
  label = undefined,
  initialAccess = 'full-access',
  omitTools = [],
  host = '127.0.0.1',
  port = 0,
}) {
  const initialProjects = projects
    ? projects.map((project) => ({ ...project }))
    : [{ id: 'p1', workspaceRoot: root, ...(defaultModelSelection !== null ? { defaultModelSelection } : {}) }];
  const state = {
    environmentId: randomUUID(),
    initializes: 0,
    launches: 0,
    sends: 0,
    waits: 0,
    launchRequests: [],
    sendRequests: [],
    waitRequests: [],
    readRequests: [],
    exhaustedProviders: new Set(exhaustedProviders),
    interrupts: [],
    threads: [],
    projects: initialProjects,
    requests: new Map(),
    approvals: [],
    cliCodes: 0,
    replies: [],
  };
  const DISPATCH = ['orchestration:read', 'orchestration:operate'];
  const FULL = [...DISPATCH, 'settings:write', 'source-control:write'];
  /** One-time pairing codes and device sessions, each with the scopes it grants. */
  const pairing = new Map();
  const devices = new Map();
  const authorizationCodes = new Map();
  const mintCode = (scopes) => {
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const code = Array.from(randomBytes(12), (byte) => alphabet[byte % 32]).join('');
    pairing.set(code, scopes);
    return code;
  };
  const clientTokens = new Map([[token, initialAccess]]);
  const modes = ['read-only', 'approval-required', 'auto-accept-edits', 'auto', 'full-access'];
  const omitted = new Set(omitTools);
  const baseTools = ['t3_project_list', 't3_project_create', 't3_thread_launch', 't3_thread_send', 't3_thread_interrupt', 't3_thread_read', 't3_thread_wait', 't3_pending_request', 'orchestrator_capabilities'];
  const extraTools = providers !== undefined ? ['t3_queue', 't3_thread_configure'] : [];
  const tools = [...baseTools, ...extraTools]
    .filter((name) => !omitted.has(name))
    .map((name) => ({ name, description: `fixture ${name}`, inputSchema: { type: 'object' } }));
  const thread = (id) => state.threads.find((t) => t.thread.threadId === id);
  const once = (key, make) => { if (!state.requests.has(key)) state.requests.set(key, make()); return state.requests.get(key); };
  const resolveQuestion = (t, requestId, answers) => {
    const questions = t.questions.get(requestId);
    if (!questions) throw new Error('request no longer pending');
    t.questions.delete(requestId);
    const reqItemId = `turn-item:runtime-request:${encodeURIComponent(requestId)}`;
    const reqItem = t.items.find((item) => item.itemId === reqItemId);
    if (reqItem) reqItem.status = 'completed';
    t.items.push({
      type: 'dynamic_tool',
      itemId: `turn-item:dynamic:${requestId}`,
      runId: t.thread.activeRunId ?? t.thread.latestRunId,
      status: 'completed',
      text: JSON.stringify({ toolName: 'AskUserQuestion', input: { questions }, output: { questions, answers } }),
    });
    t.thread.itemCount = t.items.length;
    t.thread.pendingRequestCount = t.questions.size;
    if (t.questions.size === 0) {
      Object.assign(t.thread, { activeRunId: null, status: 'completed' });
      if (t.runs.length) t.runs.at(-1).status = 'completed';
    }
  };
  const call = (name, args, access) => {
    if (name === 'orchestrator_capabilities') {
      const search = typeof args.search === 'string' ? args.search.trim().toLowerCase() : '';
      const mappedProviders = providers
        ? providers.map((p) => {
            if (!search) return structuredClone(p);
            const allModels = [...(p.models ?? []), ...(extraSearchModels[p.providerInstanceId] ?? [])];
            const filtered = allModels.filter(
              (m) => m.id.toLowerCase().includes(search) || (m.label && m.label.toLowerCase().includes(search)),
            );
            return { ...structuredClone(p), models: filtered, omittedModels: 0 };
          })
        : undefined;
      return {
        runtimeMode: access,
        ...(inheritedSelection
          ? {
              inheritedProviderInstanceId: inheritedSelection.instanceId,
              inheritedModel: inheritedSelection.model,
              inheritedOptions: inheritedSelection.options ?? [],
            }
          : {}),
        ...(mappedProviders ? { providers: mappedProviders } : {}),
      };
    }
    if (name === 't3_queue') {
      const t = thread(args.threadId);
      if (!t) throw new Error('thread not found');
      if (args.action === 'list') {
        const queued = t.runs
          .filter((r) => r.status === 'queued')
          .map((r) => ({ runId: r.runId, status: r.status, text: r.queuedText ?? '' }));
        return { items: queued, nextCursor: null };
      }
      throw new Error(`unsupported queue action ${args.action}`);
    }
    if (name === 't3_thread_configure') {
      const t = thread(args.threadId);
      if (!t) throw new Error('thread not found');
      return {
        threadId: t.thread.threadId,
        modelSelection: t.thread.modelSelection ?? null,
        runtimeMode: t.thread.runtimeMode,
        interactionMode: 'default',
      };
    }
    if (name === 't3_project_list') return { projects: state.projects, nextCursor: null };
    if (name === 't3_project_create') { const project = { id: `p${state.projects.length + 1}`, workspaceRoot: args.workspaceRoot }; state.projects.push(project); return project; }
    if (name === 't3_thread_launch') return once(args.clientRequestId, () => {
      const project = state.projects.find(candidate => candidate.id === args.projectId);
      if (!project) throw new Error('unknown project');
      if (!args.runtimeMode || modes.indexOf(args.runtimeMode) > modes.indexOf(access)) throw new Error(`requested runtime mode ${args.runtimeMode} exceeds ${access}`);
      if (providers && args.modelSelection?.options?.length) {
        const provider = providers.find((p) => p.providerInstanceId === args.modelSelection.instanceId);
        const allModels = provider ? [...(provider.models ?? []), ...(extraSearchModels[provider.providerInstanceId] ?? [])] : [];
        const model = allModels.find((m) => m.id === args.modelSelection.model);
        if (model) {
          const descriptors = model.options ?? [];
          const invalid = [];
          const seen = new Set();
          for (const opt of args.modelSelection.options) {
            if (seen.has(opt.id)) {
              invalid.push(`Option ${opt.id} was specified more than once.`);
              continue;
            }
            seen.add(opt.id);
            const descriptor = descriptors.find((d) => d.id === opt.id);
            if (!descriptor) {
              const known = descriptors.map((d) => d.id).join(', ');
              invalid.push(`Unknown option ${opt.id}; supported options: ${known || 'none'}.`);
              continue;
            }
            if (!descriptor.values.includes(opt.value)) {
              invalid.push(`Option ${opt.id} must be one of: ${descriptor.values.join(', ')}.`);
            }
          }
          if (invalid.length > 0) {
            throw new Error(JSON.stringify({
              _tag: 'OrchestratorMcpFailure',
              code: 'invalid_request',
              message: `Model ${args.modelSelection.model} on provider ${args.modelSelection.instanceId} rejected options: ${invalid.join(' ')}`,
            }));
          }
        }
      }
      state.launches++;
      state.launchRequests.push(structuredClone(args));
      let modelSelection = args.modelSelection ?? callerModelSelection ?? null;
      if (!modelSelection) {
        const configured = project.defaultModelSelection ?? serverDefaultModelSelection;
        if (configured && state.exhaustedProviders.has(configured.instanceId) && fallbackModelSelection) {
          modelSelection = structuredClone(fallbackModelSelection);
        } else if (configured) {
          modelSelection = structuredClone(configured);
        }
      }
      const id = `thread-${state.launches}`, run = `run-${state.launches}`, question = args.message.includes('WAIT_QUESTION');
      const human = args.message.includes('WAIT_HUMAN');
      const waiting = question || human;
      const status = question ? 'running' : human ? 'waiting' : args.message.includes('LONG_RUNNING') ? 'running' : 'completed';
      const defaultQuestions = [{ id: 'branch', question: '使用哪个分支？', options: [{ label: '开发分支', value: 'dev', description: '用于验收' }], allowCustomAnswer: false }];
      const items = [{ type: 'user_message', runId: run, text: args.message }, { type: 'assistant_message', runId: run, text: 'T3 Code fixture 中文结果' }];
      if (question) items.push({ type: 'user_input_request', itemId: `turn-item:runtime-request:${encodeURIComponent(`q-${id}`)}`, runId: run, status: 'waiting', text: JSON.stringify(defaultQuestions) });
      const runs = [{ runId: run, status }];
      const t = { thread: { threadId: id, title: args.title, runtimeMode: args.runtimeMode, ...(modelSelection ? { modelSelection } : {}), status, latestRunId: run, activeRunId: status === 'completed' ? null : run, pendingRequestCount: waiting ? 1 : 0, blockedOnThreadWait: false, pendingBackgroundTasks: [], itemCount: items.length, link: `https://t3.example/thread/${id}` },
        questions: new Map(question ? [[`q-${id}`, defaultQuestions]] : []),
        delegated: new Map(),
        items, runs };
      state.threads.push(t);
      return { threadId: id, runId: run, link: t.thread.link, ...(modelSelection ? { modelSelection } : {}) };
    });
    if (name === 't3_pending_request') {
      const t = thread(args.threadId);
      if (args.action === 'list') return { requestIds: [...t.questions.keys()] };
      const questions = t.questions.get(args.requestId);
      if (!questions) throw new Error('request no longer pending');
      if (args.action === 'read') return { requestId: args.requestId, questions };
      state.replies.push(args);
      resolveQuestion(t, args.requestId, args.answers ?? {});
      return { sequence: state.replies.length };
    }
    if (name === 't3_thread_send') return once(args.clientRequestId, () => {
      const t = thread(args.threadId); state.sends++;
      state.sendRequests.push(structuredClone(args));
      const run = `sent-${state.sends}`, long = args.message.includes('LONG_RUNNING');
      const messageId = `message-${state.sends}`;
      const active = t.thread.activeRunId;
      if (args.mode === 'steer') {
        if (!active && sendBehavior.rejectSteerWhenIdle) {
          throw new Error('Cannot steer an idle thread');
        }
        if (active && sendBehavior.steerUnsupported) {
          throw new Error('Provider does not support steering active turns');
        }
        if (active && sendBehavior.steerReturnsQueued) {
          t.thread.latestRunId = run;
          t.runs.push({ runId: run, status: 'queued', startedAt: null, queuedText: args.message });
          return { threadId: args.threadId, messageId, runId: run, delivery: 'queued', status: 'queued' };
        }
      }
      if (args.mode === 'queue' && sendBehavior.queueUnsupported) {
        throw new Error('Queue mode is not supported on this thread');
      }
      if (active && args.mode !== 'queue' && t.thread.status === 'running' && !sendBehavior.forceQueueOnAuto) {
        t.items.push({ type: 'user_message', runId: active, messageId, text: args.message });
        t.thread.itemCount = t.items.length;
        return { threadId: args.threadId, messageId, runId: active, delivery: 'steered', status: 'running' };
      }
      if (active) {
        t.thread.latestRunId = run;
        t.runs.push({ runId: run, status: 'queued', startedAt: null, queuedText: args.message });
        return { threadId: args.threadId, messageId, runId: run, delivery: 'queued', status: 'queued' };
      }
      Object.assign(t.thread, { latestRunId: run, status: long ? 'running' : 'completed', activeRunId: long ? run : null, pendingRequestCount: 0 });
      t.items.push({ type: 'user_message', runId: run, messageId, text: args.message }, { type: 'assistant_message', runId: run, text: '补充处理完成' });
      t.runs.push({ runId: run, status: long ? 'running' : 'completed' });
      t.thread.itemCount = t.items.length;
      return { threadId: args.threadId, messageId, runId: run, delivery: 'started', status: t.thread.status };
    });
    if (name === 't3_thread_interrupt') {
      const t = thread(args.threadId); state.interrupts.push(args);
      Object.assign(t.thread, { status: 'interrupted', activeRunId: null });
      return { ok: true };
    }
    if (name === 't3_thread_read') {
      state.readRequests.push(structuredClone(args));
      const t = thread(args.threadId);
      if (!t) throw new Error('thread not found');
      const normalized = t.items.map((item, idx) => ({
        ...item,
        position: item.position ?? idx,
        itemId: item.itemId ?? `turn-item:${t.thread.threadId}:${item.position ?? idx}`,
        status: item.status ?? 'completed',
      }));
      const maxChars = typeof args.maxCharsPerItem === 'number' && args.maxCharsPerItem > 0
        ? Math.min(args.maxCharsPerItem, 20000)
        : 20000;
      const sliceItem = (item, offset = 0) => {
        const full = typeof item.text === 'string' ? item.text : '';
        const start = Math.max(0, offset);
        const chunk = full.slice(start, start + maxChars);
        const truncated = start + chunk.length < full.length;
        return {
          ...item,
          text: chunk,
          textTruncated: truncated,
          ...(truncated ? { nextTextOffset: start + chunk.length } : {}),
        };
      };
      if (typeof args.itemId === 'string' && args.itemId) {
        const found = normalized.find((item) => item.itemId === args.itemId);
        return {
          thread: t.thread,
          items: found ? [sliceItem(found, typeof args.textOffset === 'number' ? args.textOffset : 0)] : [],
          recentRuns: [],
          nextPosition: found ? found.position : null,
          hasMore: false,
        };
      }
      const view = args.view ?? 'messages';
      let visible = view === 'messages'
        ? normalized.filter((item) => item.type === 'user_message' || item.type === 'assistant_message')
        : normalized;
      const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : 100;
      let pageItems;
      let hasMore;
      if (typeof args.afterPosition === 'number') {
        const after = visible.filter((item) => item.position > args.afterPosition);
        hasMore = after.length > limit;
        pageItems = after.slice(0, limit).map((item) => sliceItem(item, 0));
      } else {
        hasMore = visible.length > limit;
        pageItems = visible.slice(-limit).map((item) => sliceItem(item, 0));
      }
      const nextPosition = pageItems.length ? pageItems.at(-1).position : null;
      return { thread: t.thread, items: pageItems, recentRuns: t.runs.toReversed(), hasMore, nextPosition };
    }
    if (name === 't3_thread_wait') {
      state.waits++;
      state.waitRequests.push(structuredClone(args));
      const t = thread(args.threadId);
      if (!t) throw new Error('thread not found');
      const targetRunId = args.runId ?? t.thread.latestRunId;
      const run = t.runs.find((r) => r.runId === targetRunId);
      if (!run) throw new Error(`run not found: ${targetRunId}`);
      if (args.untilDelegatedWorkSettled) {
        let cursor = targetRunId;
        const visited = new Set();
        while (cursor && !visited.has(cursor)) {
          visited.add(cursor);
          const info = t.delegated.get(cursor);
          if (!info) break;
          if (info.pending) {
            return { threadId: args.threadId, runId: targetRunId, status: run.status, timedOut: true };
          }
          if (info.nextRunId) {
            cursor = info.nextRunId;
            continue;
          }
          break;
        }
        const finalRun = t.runs.find((r) => r.runId === cursor) ?? run;
        const effectiveStatus = (t.thread.activeRunId === null && t.thread.latestRunId === finalRun.runId && t.thread.status !== 'waiting' && finalRun.status === 'running')
          ? t.thread.status
          : finalRun.status;
        if (['starting', 'running', 'queued', 'waiting'].includes(effectiveStatus) || t.thread.activeRunId === finalRun.runId || ((t.thread.pendingRequestCount ?? 0) > 0 && effectiveStatus !== 'completed')) {
          return { threadId: args.threadId, runId: targetRunId, status: run.status, timedOut: true };
        }
        return { threadId: args.threadId, runId: targetRunId, status: run.status, timedOut: false, resultRun: { runId: finalRun.runId, status: effectiveStatus } };
      }
      if (['starting', 'running', 'queued', 'waiting'].includes(run.status) || t.thread.activeRunId === run.runId) {
        return { threadId: args.threadId, runId: targetRunId, status: run.status, timedOut: true };
      }
      return { threadId: args.threadId, runId: targetRunId, status: run.status, timedOut: false, resultRun: { runId: run.runId, status: run.status } };
    }
    throw new Error(`unknown tool ${name}`);
  };
  const sessions = new Set();
  const server = createServer(async (req, res) => {
    if (req.url === '/.well-known/t3/environment') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ environmentId: state.environmentId, ...(label ? { label } : {}) }));
      return;
    }
    if (req.url === '/fixture/pair') {
      let body = ''; for await (const chunk of req) body += chunk;
      state.cliCodes++;
      res.end(JSON.stringify({ credential: mintCode(JSON.parse(body)) }));
      return;
    }
    if (req.url === '/oauth/token' || req.url?.startsWith('/api/auth/')) {
      const reply = (status, value = {}) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      let body = ''; for await (const chunk of req) body += chunk;
      if (req.url === '/oauth/token') {
        const form = new URLSearchParams(body);
        const granted = pairing.get(form.get('subject_token'));
        if (!granted) return reply(400);
        pairing.delete(form.get('subject_token'));
        const scopes = form.get('scope').split(' ').filter((scope) => granted.includes(scope));
        const access_token = `device-${randomUUID()}`;
        devices.set(access_token, scopes);
        return reply(200, { access_token, token_type: 'Bearer', scope: scopes.join(' ') });
      }
      const scopes = devices.get(req.headers.authorization?.replace(/^Bearer /, ''));
      if (req.url === '/api/auth/session') return reply(200, scopes ? { authenticated: true, scopes } : { authenticated: false });
      const requested = req.url === '/api/auth/pairing-token' ? JSON.parse(body).scopes : undefined;
      if (!scopes?.includes('access:write') || !requested?.length || !requested.every((scope) => scopes.includes(scope))) return reply(403);
      return reply(200, { credential: mintCode(requested) });
    }
    if (req.url?.startsWith('/oauth/mcp/')) {
      const json = (value) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
      const reject = () => { res.writeHead(400); res.end(); };
      let body = ''; for await (const chunk of req) body += chunk;
      if (req.url === '/oauth/mcp/register') {
        const {client_name, redirect_uris} = JSON.parse(body);
        if (client_name !== 'DeepBot' || !redirect_uris?.length) return reject();
        return json({client_id: 'deepbot-fixture'});
      }
      if (req.url === '/oauth/mcp/decision') {
        const { authorization, decision } = JSON.parse(body);
        if (authorization.client_id !== 'deepbot-fixture' || authorization.code_challenge_method !== 'S256' ||
          decision._tag !== 'pairing-code' ||
          !(decision.access === 'full-access' ? FULL : DISPATCH).every((scope) => pairing.get(decision.code)?.includes(scope))) return reject();
        pairing.delete(decision.code);
        state.approvals.push(decision.access);
        const code = randomUUID();
        authorizationCodes.set(code, { ...authorization, access: decision.access });
        const redirect = new URL(authorization.redirect_uri);
        redirect.search = new URLSearchParams({ code, state: authorization.state }).toString();
        return json({ redirectTo: redirect.href });
      }
      const form = new URLSearchParams(body);
      const grant = authorizationCodes.get(form.get('code'));
      if (!grant || form.get('grant_type') !== 'authorization_code' ||
        ['client_id', 'redirect_uri', 'resource'].some(key => form.get(key) !== grant[key]) ||
        createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== grant.code_challenge) return reject();
      authorizationCodes.delete(form.get('code'));
      const access_token = randomUUID();
      clientTokens.set(access_token, grant.access);
      return json({ access_token, token_type: 'Bearer' });
    }
    const access = clientTokens.get(req.headers.authorization?.replace(/^Bearer /, ''));
    if (!access) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"invalid_mcp_credential"}'); return; }
    if (req.method === 'DELETE') { sessions.delete(req.headers['mcp-session-id']); res.writeHead(204); res.end(); return; }
    let body = ''; for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    if (message.method === 'initialize') {
      state.initializes++;
      const session = randomUUID(); sessions.add(session);
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': session });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 't3-fixture', version: '0' } } }));
      return;
    }
    if (!sessions.has(req.headers['mcp-session-id'])) { res.writeHead(404); res.end(); return; }
    if (message.id === undefined) { res.writeHead(202); res.end(); return; }
    let result;
    if (message.method === 'tools/list') result = {
      tools: access === 'read-only'
        ? tools.filter(tool => ['t3_project_list', 't3_thread_read'].includes(tool.name))
        : tools,
    };
    else {
      try { const value = call(message.params.name, message.params.arguments ?? {}, access); result = { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }; }
      catch (error) { result = { content: [{ type: 'text', text: error.message }], isError: true }; }
    }
    // Answer as an event stream, as T3 does.
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
  const hostname = host.includes(':') ? `[${host}]` : host;
  const url = `http://${hostname}:${server.address().port}/mcp`;
  const startDelegatedWait = (threadId, runId, options = {}) => {
    const t = thread(threadId);
    if (!t) throw new Error('thread not found');
    const run = t.runs.find((r) => r.runId === runId);
    if (!run) throw new Error('run not found');
    run.status = 'completed';
    if (options.assistantText !== undefined) {
      if (options.assistantText === null) {
        t.items = t.items.filter((item) => !(item.runId === runId && item.type === 'assistant_message'));
      } else {
        t.items.push({ type: 'assistant_message', runId, text: options.assistantText });
      }
    }
    const taskId = options.taskId ?? `subtask-${t.delegated.size + 1}`;
    const childThreadId = options.childThreadId ?? `thread:delegated-task:${taskId}`;
    t.delegated.set(runId, { pending: true, taskId, childThreadId });
    t.thread.status = options.threadStatus ?? 'waiting';
    t.thread.activeRunId = null;
    t.thread.blockedOnThreadWait = Boolean(options.blockedOnThreadWait);
    t.thread.pendingBackgroundTasks = options.pendingBackgroundTasks ?? [{ taskId, kind: 'subagent', description: 'Fixture child', childThreadId }];
    t.thread.itemCount = t.items.length;
  };
  const clearBackgroundTasksBeforeWakeup = (threadId) => {
    const t = thread(threadId);
    if (!t) throw new Error('thread not found');
    t.thread.status = 'completed';
    t.thread.blockedOnThreadWait = false;
    t.thread.pendingBackgroundTasks = [];
  };
  const wakeDelegatedRun = (threadId, fromRunId, nextRunId, options = {}) => {
    const t = thread(threadId);
    if (!t) throw new Error('thread not found');
    const info = t.delegated.get(fromRunId) ?? {};
    t.delegated.set(fromRunId, { ...info, pending: false, nextRunId });
    const status = options.status ?? 'running';
    t.runs.push({ runId: nextRunId, status });
    Object.assign(t.thread, {
      latestRunId: nextRunId,
      activeRunId: status === 'running' ? nextRunId : null,
      status,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
    });
    if (options.assistantText) {
      t.items.push({ type: 'assistant_message', runId: nextRunId, text: options.assistantText });
    }
    if (options.questionId) {
      const qs = options.questions ?? [{ id: 'branch', question: '子智能体后续确认？', options: [{ label: '继续', value: 'go' }], allowCustomAnswer: false }];
      t.questions.set(options.questionId, qs);
      t.items.push({ type: 'user_input_request', itemId: `turn-item:runtime-request:${encodeURIComponent(options.questionId)}`, runId: nextRunId, status: 'waiting', text: JSON.stringify(qs) });
      t.thread.pendingRequestCount = t.questions.size;
    }
    t.thread.itemCount = t.items.length;
  };
  const finishDelegatedRun = (threadId, runId, options = {}) => {
    const t = thread(threadId);
    if (!t) throw new Error('thread not found');
    const run = t.runs.find((r) => r.runId === runId);
    if (!run) throw new Error('run not found');
    const status = options.status ?? 'completed';
    run.status = status;
    if (options.assistantText) {
      t.items.push({ type: 'assistant_message', runId, text: options.assistantText });
    }
    Object.assign(t.thread, {
      status,
      activeRunId: null,
      latestRunId: runId,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
      itemCount: t.items.length,
    });
  };
  const addManualRun = (threadId, runId, userText, assistantText) => {
    const t = thread(threadId);
    if (!t) throw new Error('thread not found');
    t.runs.push({ runId, status: 'completed' });
    t.items.push({ type: 'user_message', runId, messageId: `manual-${runId}`, text: userText });
    t.items.push({ type: 'assistant_message', runId, text: assistantText });
    Object.assign(t.thread, { status: 'completed', activeRunId: null, latestRunId: runId, itemCount: t.items.length });
  };
  const pairLink = (scopes = [...FULL, 'access:write']) => `${new URL('/pair', url).href}#token=${mintCode(scopes)}`;
  /** Look like the T3 Code installed under `home`: its runtime file, and a `t3` command that issues codes for this server. */
  const installLocal = async (home) => {
    await mkdir(join(home, 'userdata'), { recursive: true });
    await mkdir(join(home, 'bin'), { recursive: true });
    await writeFile(join(home, 'userdata', 'server-runtime.json'), JSON.stringify({ version: 1, pid: process.pid, port: server.address().port }));
    await writeFile(join(home, 'bin', 't3'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.slice(0, 5).join(' ') !== ${JSON.stringify(`auth pairing create --base-dir ${home}`)}) process.exit(2);
fetch(${JSON.stringify(new URL('/fixture/pair', url).href)}, { method: 'POST', body: JSON.stringify(args.filter((_, i) => args[i - 1] === '--scope')) })
  .then(async (response) => console.log(await response.text()));
`, { mode: 0o755 });
  };
  return { url, state, pairLink, installLocal, expireSessions: () => sessions.clear(), answerQuestionInUi: (threadId, requestId, answers) => { const t = thread(threadId); if (!t) throw new Error('thread not found'); resolveQuestion(t, requestId, answers); }, startDelegatedWait, clearBackgroundTasksBeforeWakeup, wakeDelegatedRun, finishDelegatedRun, addManualRun, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}
