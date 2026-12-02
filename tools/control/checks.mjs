import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, cpSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { buildLockWait, ControlError, processTimeout } from './isolation.mjs';

const target = '/work/target';
const lockName = '.deepbot-verify.lock';
export const buildCacheLog = 'build-cache.log';
export const buildCacheLimit = 24 * 1024 ** 3;

// Both flock calls lock the same inherited open file description. The shell keeps the
// descriptor alive until the worker closes stdin, including while NSH runs the binary.
const holdBuildLock = `
exec 9>>"$1"
flock -xn -E 75 9 || {
  status=$?
  [ "$status" -eq 75 ] || exit "$status"
  printf 'waiting\\n'
  flock -x -w "$2" -E 75 9 || exit "$?"
}
printf 'ready\\n'
cat >/dev/null
`;

function trimBuildCache() {
  const result = spawnSync('du', ['-sxB1', target], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('无法读取验证构建缓存的占用');
  if (Number(result.stdout.split('\t', 1)[0]) <= buildCacheLimit) return;
  for (const name of readdirSync(target)) {
    if (name !== lockName) rmSync(join(target, name), { recursive: true, force: true });
  }
}

export async function withBuildLock(lockPath, action, report, waitMs = buildLockWait) {
  const holder = spawn('/bin/sh', ['-c', holdBuildLock, 'verify-build-lock', lockPath, String(waitMs / 1000)],
    { stdio: ['pipe', 'pipe', 'ignore'] });
  holder.stdin.on('error', () => {});
  let started;
  let heartbeat;
  const elapsed = () => `${((performance.now() - started) / 1000).toFixed(1)} 秒`;
  try {
    await new Promise((resolve, reject) => {
      let buffer = '';
      holder.stdout.setEncoding('utf8');
      holder.stdout.on('data', chunk => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          if (line === 'waiting') {
            started = performance.now();
            report('正在等待共享 Rust 构建锁；其他任务正在占用缓存，不要复制仓库另起构建。');
            heartbeat = setInterval(() => report(`仍在等待共享 Rust 构建锁（已等待 ${elapsed()}）。`), 10_000);
          } else if (line === 'ready') {
            clearInterval(heartbeat);
            if (started !== undefined) report(`已取得共享 Rust 构建锁（等待 ${elapsed()}），继续执行。`);
            resolve();
          }
        }
      });
      holder.once('error', reject);
      holder.once('close', status => {
        if (status === 75 && started !== undefined) {
          const message = `等待共享 Rust 构建锁超时（已等待 ${elapsed()}）。`;
          report(message);
          reject(new ControlError('BUILD_CACHE_BUSY', message,
            '等占用缓存的命令结束后，按原命令重试（原命令有 --run 就沿用它）；不要复制仓库另起构建'));
        } else {
          reject(new ControlError('BUILD_CACHE_LOCK_FAILED', `无法取得共享 Rust 构建锁（退出码 ${status}）`,
            '检查测试机的 flock 与共享缓存目录权限'));
        }
      });
    });
    return await action();
  } finally {
    clearInterval(heartbeat);
    holder.stdin.end();
  }
}

export async function withBuildCache(action) {
  const fd = openSync(join('/logs', buildCacheLog), constants.O_WRONLY | constants.O_APPEND |
    constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    return await withBuildLock(join(target, lockName), async () => {
      trimBuildCache();
      try { return await action(); }
      finally { trimBuildCache(); }
    }, message => {
      try { writeSync(fd, `${new Date().toISOString()} ${message}\n`); }
      catch { /* A failed diagnostic write must not interrupt the build lock. */ }
    });
  } finally { closeSync(fd); }
}

export function prepareWorkspace(path = '/work/source', source = '/project', dependencies = source) {
  rmSync(path, { recursive: true, force: true });
  cpSync(source, path, { recursive: true, filter: file => !file.endsWith('/node_modules') });
  for (const name of ['node_modules', 'packages/agent/node_modules', 'packages/coordinator/node_modules']) {
    symlinkSync(join(dependencies, name), join(path, name));
  }
  return path;
}

export function runProcess(command, args, { cwd, env = process.env, input, log, logDir = '/logs', filterLine }) {
  return new Promise((resolve, reject) => {
    const fd = openSync(join(logDir, log), constants.O_WRONLY | constants.O_CREAT |
      constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    const child = spawn(command, args, {
      cwd, env, detached: true, stdio: [input ? 'pipe' : 'ignore', ...(filterLine ? ['pipe', 'pipe'] : [fd, fd])],
    });
    if (filterLine) {
      for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', line => {
        const output = filterLine(line);
        if (output !== undefined) writeSync(fd, output + '\n');
      });
    } else closeSync(fd);
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }, processTimeout);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('close', (status, signal) => {
      clearTimeout(timeout);
      if (filterLine) closeSync(fd);
      resolve(timedOut ? { status, signal, timedOut } : { status, signal });
    });
    if (input) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

export function logViolations(output, rules) {
  const text = output.toLowerCase();
  return rules.filter(rule => text.includes(rule.pattern.toLowerCase()));
}

export function logRules(root) {
  return JSON.parse(readFileSync(join(root, '.lint/verify.json'), 'utf8')).rules;
}

export async function runCheck(step, logDir) {
  const { id, scope, kind, command, args, cwd, log, rules = [], env } = step;
  const start = Date.now();
  const result = { id, scope, kind, log };
  try {
    const processResult = await runProcess(command, args, { cwd, log, logDir, env });
    const output = readFileSync(join(logDir, log), 'utf8');
    const violations = logViolations(output, rules);
    const skipped = kind === 'test' ? [...output.matchAll(/(?:^ℹ skipped (\d+)|\b(\d+) skipped)/gm)]
      .reduce((sum, [, node, native]) => sum + Number(node ?? native), 0) : 0;
    const problems = output.match(/\berror TS\d+:|^error\[E\d+\]:/gm)?.length ?? 0;
    const failed = processResult.status !== 0 || violations.length > 0;
    const nextAction = violations[0]?.nextAction ?? (processResult.timedOut ? '查看日志定位超时的构建或测试' :
      failed ? step.nextAction : skipped ? '根据日志补齐跳过用例所需的依赖并重跑' : undefined);
    return {
      ...result, status: failed ? 'failed' : skipped ? 'blocked' : 'passed',
      exitCode: processResult.status, signal: processResult.signal, timedOut: processResult.timedOut,
      durationMs: Date.now() - start, diagnostics: kind === 'typecheck' ? problems : undefined,
      skipped: kind === 'test' ? skipped : undefined, rules: violations.map(rule => rule.id), nextAction,
    };
  } catch (error) {
    return { ...result, status: 'blocked', exitCode: null, durationMs: Date.now() - start,
      diagnostic: error.message, nextAction: `核对 ${command} 和检查目录后重跑` };
  }
}

async function checkWorkspace(scope) {
  const cwd = prepareWorkspace();
  let rules = [];
  try { rules = logRules(cwd); }
  catch { /* source-rules reports the configuration error. Other checks can still run. */ }
  const agent = join(cwd, 'packages/agent');
  const coordinator = join(cwd, 'packages/coordinator');
  const steps = [
    { id: 'feature-map', scope: 'shared', kind: 'lint', command: 'node',
      args: ['scripts/check-feature-map.mjs'], log: 'map-check.log',
      nextAction: '根据日志更新 references/features 下的覆盖行和场景引用' },
    { id: 'source-rules', scope: 'shared', kind: 'lint', command: 'node',
      args: ['scripts/check-rules.mjs'], log: 'source-rules.log',
      nextAction: '按日志的文件、行号和处理提示修复规则违规或登记问题' },
    { id: 'source-copies', scope: 'shared', kind: 'lint', command: 'node',
      args: ['scripts/check-source-copies.mjs'], log: 'source-copies.log',
      nextAction: '把附加工作树或副本里的改动合回主工作树并验收，再删除副本' },
    { id: 'rules-tests', scope: 'shared', kind: 'test', command: 'node',
      args: ['--test', 'scripts/check-rules.test.mjs'], log: 'rules-test.log',
      nextAction: '查看失败的规则回归和断言' },
  ];
  if (scope !== 'ui') {
    steps.push(
      { id: 'agent-types', scope: 'agent', kind: 'typecheck', command: 'node',
        args: ['node_modules/typescript/bin/tsc', '--noEmit', '--pretty', 'false'], cwd: agent, log: 'agent-types.log',
        nextAction: '按 Agent TypeScript 诊断修复源码或测试' },
      { id: 'agent-tests', scope: 'agent', kind: 'test', command: 'node',
        args: ['--test', 'tests/*.test.ts', 'test/*.test.ts'], cwd: agent, log: 'agent-test.log',
        nextAction: '查看 Agent 失败用例和断言' },
      { id: 'coordinator-types', scope: 'agent', kind: 'typecheck', command: 'node',
        args: ['node_modules/typescript/bin/tsc', '--noEmit', '--pretty', 'false'], cwd: coordinator, log: 'coordinator-types.log',
        nextAction: '按协调服务 TypeScript 诊断修复源码或测试' },
      { id: 'coordinator-tests', scope: 'agent', kind: 'test', command: 'node',
        args: ['--test', 'tests/*.test.ts'], cwd: coordinator, log: 'coordinator-test.log',
        nextAction: '查看协调服务失败用例和断言' },
    );
  }
  if (scope !== 'agent') {
    steps.push(
      { id: 'desktop-clippy', scope: 'ui', kind: 'lint', command: 'cargo',
        args: ['clippy', '--manifest-path', 'apps/desktop/Cargo.toml', '--all-targets', '--no-deps', '--', '-D', 'warnings'],
        log: 'ui-clippy.log', nextAction: '查看 Rust lint 并核对项目指定的 Clippy 工具链' },
      { id: 'desktop-types', scope: 'ui', kind: 'typecheck', command: 'nsh',
        args: ['check', 'apps/desktop', '--', '--pretty', 'false'], log: 'ui-types.log', rules,
        nextAction: '查看桌面 TypeScript 或 Rust 诊断，并核对 NSH 和 Rust 工具链' },
      { id: 'desktop-tests', scope: 'ui', kind: 'test', command: 'nsh',
        args: ['test', 'apps/desktop'], log: 'ui-test.log', rules,
        nextAction: '查看桌面失败用例及 NSH 日志' },
      { id: 'mobile-types', scope: 'ui', kind: 'typecheck', command: 'nsh',
        args: ['check', 'apps/mobile', '--', '--pretty', 'false'], log: 'mobile-types.log', rules,
        nextAction: '查看移动端 TypeScript 诊断并修复 apps/mobile' },
      { id: 'mobile-tests', scope: 'ui', kind: 'test', command: 'node',
        args: ['--test', 'apps/mobile/tests/*.test.mjs'], log: 'mobile-tests.log',
        nextAction: '查看移动端单元测试失败用例和断言' },
      { id: 'mobile-nsh-tests', scope: 'ui', kind: 'test', command: 'nsh',
        args: ['test', 'apps/mobile'], log: 'mobile-nsh-tests.log', rules,
        nextAction: '查看移动端 NSH 测试用例及日志' },
      { id: 'android-release-precheck', scope: 'ui', kind: 'lint', command: 'node',
        args: ['scripts/check-android-release.mjs', '--mode', 'dev', '--repo', '.'], log: 'android-release-precheck.log',
        nextAction: '查看 Android 发布预检失败明细，修复 Manifest、资源、组件契约或禁用文案回归' },
    );
  }
  const checks = [];
  for (const step of steps) checks.push(await runCheck({ cwd, ...step }, '/logs'));
  return { checks };
}

export async function runChecks(scope) {
  const check = async () => {
    try { return await checkWorkspace(scope); }
    finally { rmSync('/work/source', { recursive: true, force: true }); }
  };
  return scope === 'agent' ? check() : withBuildCache(check);
}

if (process.argv[1] === import.meta.filename) {
  try {
    console.log(JSON.stringify({ ok: true, result: await runChecks('all') }));
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    const { code, message, nextAction, details } = error;
    console.log(JSON.stringify({ ok: false, error: { code, message, nextAction, details } }));
  }
}
