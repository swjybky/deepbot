// Observe the isolated native sidecar's public projection while forwarding its protocol intact.
import { spawn } from 'node:child_process';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { arrayOf, oneOf, shape, string } from '../../packages/agent/src/wire-values.ts';

const [mode, target, ...rest] = process.argv.slice(2);
const sharing = mode === 'share';
const argv = sharing ? rest : [target, ...rest];
const model = shape({ id: string, name: string });
const snapshot = shape({ type: oneOf('snapshot'), snapshot: shape({ modelConfigs: arrayOf(model) }) });
const peer = spawn(process.execPath, argv, { stdio: ['pipe', 'pipe', 'inherit'] });
const observe = (direction, event) => {
  if (event.type.startsWith('share.') || event.type === 'panel.query' || event.type === 'panel.result' ||
      event.type === 'attention.reply' || event.type === 'attention.resolved' ||
      event.type === 'message.image.loaded' || event.type === 'error') {
    if (event.link) event.link = event.link.split('#', 1)[0] + '#[redacted]';
    if (event.file) delete event.file;
    appendFileSync('/logs/protocol.jsonl', JSON.stringify({ scenario: target, direction, ...event }) + '\n');
  }
};
if (sharing) createInterface({ input: process.stdin }).on('line', line => {
  peer.stdin.write(line + '\n');
  observe('command', JSON.parse(line));
}).on('close', () => peer.stdin.end());
else process.stdin.pipe(peer.stdin);
peer.stdin.on('error', error => {
  if (error.code !== 'EPIPE') process.stderr.write(error.message + '\n');
});
peer.on('error', error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
  process.stdin.pause();
});
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => peer.kill(signal));

createInterface({ input: peer.stdout }).on('line', line => {
  try {
    const event = JSON.parse(line);
    if (sharing) {
      if (snapshot(event)) {
        const file = `/logs/${target}-latest.json`;
        writeFileSync(file + '.tmp', JSON.stringify(event));
        renameSync(file + '.tmp', file);
      } else observe('event', event);
    } else if (snapshot(event)) writeFileSync(mode, JSON.stringify(event.snapshot.modelConfigs.map(({ id, name }) => ({ id, name }))));
  } catch (error) {
    process.stderr.write('无法采集原生快照：' + error.message + '\n');
  }
  process.stdout.write(line + '\n');
});
peer.on('close', code => {
  process.exitCode = code ?? 1;
  process.stdin.pause();
});
