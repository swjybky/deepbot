const apiCommands = Object.freeze({
  sync: {},
  'bot.upsert': {},
  'bot.delete': { requiresApply: true },
  'model.upsert': {},
  'model.add-many': {},
  'model.list': { reply: 'model.result' },
  'model.test': { reply: 'model.result' },
  'model.default': {},
  'model.delete': { requiresApply: true },
  'settings.update': {},
  'rule.upsert': {},
  'routine.upsert': {},
  'routine.delete': { requiresApply: true },
  'memory.upsert': {},
  'memory.delete': { requiresApply: true },
  'message.send': {},
  'message.history': {},
  'message.history.close': {},
  'attention.reply': {},
  'work.cancel': { requiresApply: true },
  'work.reassign': {},
  'connector.t3.configure': {},
  'preview.resolve': { reply: 'preview.ready' },
  'preview.release': {},
  'artifact.preview': { reply: 'artifact.previewed' },
  'artifact.open': { requiresApply: true },
});

export function apiPolicy(type) {
  return typeof type === 'string' && Object.hasOwn(apiCommands, type) ? apiCommands[type] : undefined;
}

// The HTTP bridge forwards all sidecar events. A synchronous CLI call needs one terminal reply.
export function matchesApiReply(command, event) {
  const policy = apiPolicy(command.type);
  if (!policy) return false;
  if (command.type === 'sync') return event.type === 'snapshot'; // Snapshots need not carry a request ID.
  return event.requestId === command.requestId && (event.type === 'error' || event.type === (policy.reply ?? 'ack'));
}
