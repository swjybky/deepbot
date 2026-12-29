import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { userInfo } from 'node:os';

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/** Everything a run creates lives here; nothing is written to the repository or to ~/.deepbot. */
export const root = process.env.DEEPBOT_VERIFY_ROOT ?? `/var/tmp/deepbot-verify-${userInfo().uid}`;

// NSH truncates .nsh/test/build/{1,2}.nshc on every invocation. It resolves a
// symlinked test back to the original root, so only the import entry is private.
export function desktopTestEntry(scratch, file) {
  const app = join(repo, 'apps/desktop');
  const tests = join(scratch, 'tests');
  if (!existsSync(tests)) {
    mkdirSync(tests, { recursive: true });
    // NSH resolves open("./fixtures/…") from the private test entry.
    symlinkSync(join(app, 'tests', 'fixtures'), join(tests, 'fixtures'));
    for (const name of readdirSync(app)) {
      if (name === 'nsh.json' || name.endsWith('.tsx')) symlinkSync(join(app, name), join(scratch, name));
    }
  }
  const entry = join(tests, basename(file));
  writeFileSync(entry, `import ${JSON.stringify(join(repo, file))};\n`);
  return entry;
}

export class VerifyError extends Error {
  constructor(code, message, next, details) {
    super(message);
    this.code = code;
    this.next = next;
    this.details = details;
  }
}

export function validRunId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9-]{2,63}$/.test(id);
}

/** Layout of one run. `evidence` is outside `dir` so `env stop` can delete the instance and keep the proof. */
export function runPaths(id) {
  if (!validRunId(id)) throw new VerifyError('RUN_ID_INVALID', `无效的 run id：${id}`, 'run id 只能含小写字母、数字和连字符，长度 3–64');
  const dir = join(root, 'runs', id);
  // Keep XDG_RUNTIME_DIR outside /var/tmp so WebKitGTK's bwrap sandbox (--symlink /tmp /var/tmp)
  // does not abort when native UI scenarios mount a <WebView>.
  const runtime = root.startsWith('/var/tmp/')
    ? join('/tmp', `deepbot-verify-rt-${userInfo().uid}`, id)
    : join(dir, 'rt');
  return {
    id, dir,
    state: join(dir, 'state.json'),
    data: join(dir, 'data'),
    home: join(dir, 'home'),
    runtime,
    logs: join(dir, 'logs'),
    nodeWrapper: join(dir, 'node.sh'),
    lock: join(dir, 'busy.lock'),
    evidence: join(root, 'evidence', id),
  };
}

export function readState(paths) {
  if (!existsSync(paths.state)) return undefined;
  try { return JSON.parse(readFileSync(paths.state, 'utf8')); } catch { return undefined; }
}

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/** Command line of a pid, to prove a pid is still ours before signalling it. */
export function cmdline(pid) {
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { return []; }
}
