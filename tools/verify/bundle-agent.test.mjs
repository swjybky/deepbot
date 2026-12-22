// The release bundle of the Agent must start and find its workers, wasm files and lazy modules.
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { agentEntry, bundleAgent } from '../../scripts/release/bundle-agent.mjs';
import { repo } from './paths.mjs';

const work = mkdtempSync(join(tmpdir(), 'deepbot-bundle-'));
const agent = join(work, 'agent');
const app = join(agent, 'dist', 'app');
const installed = name => pathToFileURL(join(repo, 'packages/agent/node_modules/@earendil-works', name)).href;

before(() => bundleAgent(agent));
after(() => rmSync(work, { recursive: true, force: true }));

test('bundle holds no source maps, type files or packages with code', () => {
  const files = readdirSync(agent, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => f.name);
  assert(files.length < 120, `Expected a small bundle, got ${files.length} files`);
  assert.deepEqual(files.filter(name => /\.(map|ts|mts|cts)$/.test(name)), []);
  assert.deepEqual(readdirSync(join(agent, 'node_modules')).sort(), ['@silvia-odwyer', 'quickjs-wasi']);
  assert.match(readFileSync(join(agent, 'LICENSES-THIRD-PARTY.txt'), 'utf8'), /^@anthropic-ai\/sdk .+ \(MIT\)$/m);
});

test('bundled Agent answers sync from isolated data', async () => {
  const child = spawn(process.execPath, [join(agent, agentEntry)], {
    cwd: agent, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: join(work, 'home'), DEEPBOT_DATA_DIR: join(work, 'data') },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  child.stdin.end('{"type":"sync","requestId":"bundle"}\n');
  const [code] = await once(child, 'close');
  const events = stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(code, 0, stderr);
  assert(events.some(event => event.type === 'ready' && event.version === 2), stdout.slice(0, 500));
  assert(events.filter(event => event.type === 'snapshot').length >= 2);
  assert.deepEqual(events.filter(event => ['error', 'fatal'].includes(event.type)), []);
  assert(existsSync(join(work, 'data', 'session.sqlite')));
});

test('modules behind variable imports load from the bundle', async () => {
  const load = readFileSync(join(repo, 'packages/agent/node_modules/@earendil-works/pi-ai/dist/auth/oauth/load.js'), 'utf8');
  const expected = [...load.matchAll(/importOAuthModule\("\.\/([\w-]+)\.ts"\)\)\.(\w+)/g)].map(match => match.slice(1));
  assert(expected.length >= 9);
  for (const [file, name] of expected) {
    assert(name in await import(pathToFileURL(join(app, `${file}.js`)).href), `${file}.js does not export ${name}`);
  }
  const bedrock = await import(pathToFileURL(join(app, 'bedrock-converse-stream.js')).href);
  assert.equal(typeof bedrock.stream, 'function');
});

test('bundled script worker runs code with the bundled wasm', async () => {
  const { CodemodeSandbox } = await import(`${installed('pi-codemode')}/dist/index.js`);
  const sandbox = new CodemodeSandbox({
    workerUrl: pathToFileURL(join(app, 'worker.js')),
    wasm: WebAssembly.compile(readFileSync(join(agent, 'node_modules/quickjs-wasi/quickjs.wasm'))),
  });
  const result = await sandbox.execute('return [1, 2, 3].map(n => n * 2)');
  assert.deepEqual(result.value ?? result, [2, 4, 6]);
});

test('bundled image worker prepares a picture', async () => {
  const worker = new Worker(join(app, 'node-worker.js'));
  try {
    const bytes = new Uint8Array(readFileSync(join(repo, 'apps/desktop/assets/deepbot-macos.png')));
    worker.postMessage({ id: 1, bytes, mimeType: 'image/png', limits: { maxWidth: 64, maxHeight: 64, maxBytes: 1 << 20 } });
    const [reply] = await once(worker, 'message');
    assert.equal(reply.error, undefined);
    assert(reply.result, 'No prepared image');
  } finally { await worker.terminate(); }
});
