#!/usr/bin/env node
// DeepBot verification CLI. stdout is always exactly one JSON object; progress goes to stderr.
// Usage: `pnpm --silent verify --help` (or `node tools/verify/cli.mjs --help`).
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { MODEL_ID } from './model.mjs';
import { alive, cmdline, desktopTestEntry, readState, repo, root, runPaths, validRunId, VerifyError } from './paths.mjs';
import { releasePaths } from './release.mjs';
import { binScenarios, desktopFileJobs, missingTests, selectWork, suiteJobs, SUITES } from './plan.mjs';
import { compileSteps, loadScenario, scenarioDir, withVars } from './scenario.mjs';

const HELP = `DeepBot 验证 CLI（stdout 只输出一个 JSON 对象）

实例
  env start [--run <id>] [--no-display]   建立隔离实例：独立数据目录、HOME、假模型、无头 gnome-shell
  env doctor --run <id>                   只读体检：守护进程、假模型、显示、数据锁、源码版本
  env list                                列出实例和证据目录
  env stop --run <id> [--keep-data]       停止本实例启动的进程并删除实例目录；证据保留
  env prune [--keep <n>] [--dry-run]      只保留最近 n 份证据（默认 10，按最后使用时间），仍存在的实例的证据不删也不计数；
                                          --dry-run 只列出将删除的内容

界面（真实 App.tsx + 真实 sidecar，默认原生 GTK，在隔离的无头显示里）
  ui scenarios                            列出 tools/verify/scenarios 下的场景
  ui run <场景名|场景.json> --run <id> [--headless]
                                          执行场景，截图、屏幕文字、日志写入证据目录
  ui suite --run <id> [--feature a,b] [--headless] [--jobs <n>]
                                          按 order 执行全部场景（或指定功能的场景），汇总结果；
                                          --jobs n 把场景分到 n 个隔离实例上并行（本实例 + n-1 个临时实例，用完自动停）
  ui steps --run <id> [--headless] [--name <n>]
                                          从 stdin 读 nsh/test 步骤脚本（app.press(...) 等）直接执行

后台协议（直接驱动 sidecar，不经界面；不能与界面同时运行）
  api snapshot --run <id> [--pick <a.b.c>]
  api call <命令类型> --run <id> [--wait-ms <n>]
                                          stdin 给命令其余字段的 JSON，例如 {"botId":"…","text":"…"}

证据
  model requests --run <id> [--tail <n>]  假模型收到的请求（证明 Bot 真的调用了模型）
  logs --run <id> [--source agent|compositor|daemon] [--tail <n>]

离线测试
  test [all|agent|agent-types|desktop|mobile|verify]... [--jobs <n>]
                                          运行仓库测试套件：按文件（大文件按测试）拆成任务并行跑，
                                          汇总每个套件的状态和失败任务的日志；--jobs 1 为串行

快速验证（日常开发用）
  quick [--run <id>] [--since <ref>] [--all] [--scenario a,b] [--no-tests] [--no-ui]
        [--jobs <n>] [--ui-jobs <n>] [--headless]
                                          只验证上次全绿以来改过的文件：挑出相关离线套件和原生场景，
                                          两者同时跑；场景在临时隔离实例上截图（加 --run 则第一组用该实例），
                                          全绿后记为新基线。--all 全部跑；--scenario 追加场景

公共
  --help                                  本帮助。实例与证据根目录：${root}`;

function out(value, code = 0) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  process.exitCode = code;
}
const log = message => process.stderr.write(`[verify] ${message}\n`);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const [key, inline] = arg.slice(2).split(/=(.*)/s, 2);
    if (inline !== undefined) flags[key] = inline;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[key] = argv[++i];
    else flags[key] = true;
  }
  return { positional, flags };
}

function requireRun(flags) {
  const id = flags.run ?? process.env.DEEPBOT_VERIFY_RUN;
  if (!id || id === true) throw new VerifyError('RUN_REQUIRED', '缺少 --run <id>', '先执行 env start，再把返回的 run 传给 --run');
  const paths = runPaths(id);
  const state = readState(paths);
  if (!state) throw new VerifyError('RUN_NOT_FOUND', `实例 ${id} 不存在或未就绪`, '执行 env list 查看实例，或 env start 新建');
  return { paths, state };
}

function readStdin() {
  if (process.stdin.isTTY) return '';
  return readFileSync(0, 'utf8');
}

function git(args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function sourceVersion() {
  const head = git(['rev-parse', '--short', 'HEAD']);
  const dirty = git(['status', '--porcelain'])?.split('\n').filter(Boolean).length ?? 0;
  return { head, dirtyFiles: dirty };
}

/** Busy lock per run: UI drives and protocol calls share one data directory and must not overlap. */
function withRunLock(paths, label, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(paths.lock, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, label, at: new Date().toISOString() }));
      closeSync(fd);
      return Promise.resolve().then(body).finally(() => rmSync(paths.lock, { force: true }));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let holder;
      try { holder = JSON.parse(readFileSync(paths.lock, 'utf8')); } catch {}
      if (holder && alive(holder.pid)) {
        throw new VerifyError('RUN_BUSY', `实例正被另一条命令占用：${holder.label}（pid ${holder.pid}）`, '等它结束再重试；同一实例的界面与协议命令必须串行', holder);
      }
      rmSync(paths.lock, { force: true });
    }
  }
  throw new VerifyError('RUN_BUSY', '无法取得实例锁', '执行 env doctor 检查实例');
}

function writeNodeWrapper(paths) {
  // The desktop's Rust host starts the sidecar through DEEPBOT_NODE; this wrapper pins HOME and XDG
  // dirs into the run so the agent never reads or migrates the user's real ~/.deepbot, Codex auth or config.
  const q = value => `'${String(value).replaceAll("'", "'\\''")}'`;
  const home = paths.home;
  writeFileSync(paths.nodeWrapper, `#!/bin/sh
export HOME=${q(home)} XDG_CONFIG_HOME=${q(join(home, '.config'))} XDG_DATA_HOME=${q(join(home, '.local/share'))}
export XDG_STATE_HOME=${q(join(home, '.local/state'))} XDG_CACHE_HOME=${q(join(home, '.cache'))}
exec ${q(process.execPath)} "$@" 2>>${q(join(paths.logs, 'agent.log'))}
`, { mode: 0o700 });
}

function agentEnv(paths, state) {
  const env = { ...process.env };
  // T3CODE_HOME is set in a shell that T3 Code opened, and would point one-click setup at the user's own T3 Code.
  for (const key of Object.keys(env)) if (/^(DEEPBOT|T3CODE)_/.test(key)) delete env[key];
  Object.assign(env, {
    DEEPBOT_DATA_DIR: paths.data,
    DEEPBOT_NODE: paths.nodeWrapper,
    DEEPBOT_PROVIDER: 'openai', DEEPBOT_API: 'openai-completions', DEEPBOT_MODEL: MODEL_ID,
    DEEPBOT_BASE_URL: state.modelUrl, DEEPBOT_API_KEY: 'deepbot-verify-fixture',
    DEEPBOT_BUILD_INFO: releasePaths(paths.dir).buildInfo, DEEPBOT_RELEASE_API: state.modelUrl.replace(/\/v1$/, '/verify/release'),
  });
  return env;
}

function displayEnv(env, state, headless) {
  if (headless) return env;
  if (!state.display) throw new VerifyError('DISPLAY_MISSING', '该实例没有隔离显示（以 --no-display 启动）', '加 --headless 只做无截图驱动，或重新 env start');
  const next = {
    ...env,
    WAYLAND_DISPLAY: state.display.waylandSocket,
    GDK_BACKEND: 'wayland',
    XDG_RUNTIME_DIR: state.display.runtimeDir,
    DBUS_SESSION_BUS_ADDRESS: state.display.dbus,
    ...(state.display.configHome ? { XDG_CONFIG_HOME: state.display.configHome, GSETTINGS_BACKEND: 'keyfile' } : {}),
  };
  delete next.DISPLAY;
  return next;
}

// ---------- env ----------

/** Starts (or reuses) an instance and waits until its model and display answer. */
async function startInstance(id, { noDisplay = false } = {}) {
  const paths = runPaths(id);
  const existing = readState(paths);
  if (existing?.status === 'ready' && alive(existing.daemonPid)) return { paths, state: existing, reused: true };
  if (existsSync(paths.dir)) rmSync(paths.dir, { recursive: true, force: true });
  if (existsSync(paths.runtime)) rmSync(paths.runtime, { recursive: true, force: true });
  for (const dir of [paths.dir, paths.data, paths.home, paths.runtime, paths.logs, paths.evidence]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(paths.runtime, 0o700);
  writeNodeWrapper(paths);
  writeFileSync(join(paths.dir, 'source.json'), JSON.stringify(sourceVersion()));
  const logFd = openSync(join(paths.logs, 'daemon.log'), 'a');
  const args = [join(repo, 'tools/verify/daemon.mjs'), id, ...(noDisplay ? ['--no-display'] : [])];
  const daemon = spawn(process.execPath, args, { cwd: repo, detached: true, stdio: ['ignore', logFd, logFd] });
  daemon.unref();
  closeSync(logFd);
  log(`启动实例 ${id}（守护进程 ${daemon.pid}）`);
  for (let i = 0; i < 250; i++) {
    const state = readState(paths);
    if (state?.status === 'ready') return { paths, state };
    if (state?.status === 'failed') throw new VerifyError('START_FAILED', state.error, `查看 ${paths.logs}/compositor.log 与 daemon.log，再 env stop --run ${id}`);
    await delay(100);
  }
  throw new VerifyError('START_TIMEOUT', '实例 25 秒内未就绪', `查看 ${paths.logs}/daemon.log，然后 env stop --run ${id}`);
}

async function envStart(flags) {
  const id = typeof flags.run === 'string' ? flags.run
    : `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${randomBytes(2).toString('hex')}`;
  const { paths, state, reused } = await startInstance(id, { noDisplay: flags['no-display'] === true });
  out({ ok: true, ...(reused ? { reused: true } : {}), ...summary(paths, state) });
}

function summary(paths, state) {
  return {
    run: paths.id, dir: paths.dir, runtime: paths.runtime, evidence: paths.evidence, data: paths.data,
    modelUrl: state.modelUrl, display: state.display ? state.display.waylandSocket : null,
    next: `pnpm --silent verify env doctor --run ${paths.id}`,
  };
}

async function envDoctor(flags) {
  const { paths, state } = requireRun(flags);
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  const daemonCmd = cmdline(state.daemonPid).join(' ');
  check('daemon', alive(state.daemonPid) && daemonCmd.includes('tools/verify/daemon.mjs') && daemonCmd.includes(paths.id), { pid: state.daemonPid });
  try {
    const identity = await (await fetch(state.modelUrl.replace(/\/v1$/, '/verify/identity'), { signal: AbortSignal.timeout(2000) })).json();
    check('model', identity.runId === paths.id && identity.pid === state.daemonPid, identity);
  } catch (error) { check('model', false, String(error.message)); }
  if (state.display) {
    const ok = alive(state.display.compositorPid) && existsSync(state.display.waylandSocket);
    check('display', ok, { socket: state.display.waylandSocket });
  } else check('display', true, 'disabled (--no-display): only --headless drives');
  let lockHolder = null;
  const agentLock = join(paths.data, 'agent.lock');
  if (existsSync(agentLock)) {
    const pid = Number(readFileSync(agentLock, 'utf8'));
    lockHolder = alive(pid) ? { pid, cmd: cmdline(pid).join(' ') } : { pid, stale: true };
  }
  check('data-dir', !lockHolder || lockHolder.stale === true || lockHolder.cmd.includes(paths.id) || lockHolder.cmd.includes('packages/agent'), { dir: paths.data, agentLock: lockHolder });
  const started = JSON.parse(readFileSync(join(paths.dir, 'source.json'), 'utf8'));
  const now = sourceVersion();
  check('source', true, { atStart: started, now, changedSinceStart: started.head !== now.head || started.dirtyFiles !== now.dirtyFiles });
  const nsh = spawnSync('nsh', ['--version'], { encoding: 'utf8' });
  check('nsh', nsh.status === 0, nsh.stdout?.trim() || nsh.error?.message);
  const ok = checks.every(c => c.ok);
  out({ ok, run: paths.id, checks, ...(ok ? {} : { next: `env stop --run ${paths.id} 后重新 env start` }) }, ok ? 0 : 1);
}

function envList() {
  const runsDir = join(root, 'runs');
  const runs = existsSync(runsDir) ? readdirSync(runsDir).filter(validRunId).map(id => {
    const paths = runPaths(id);
    const state = readState(paths);
    return { run: id, status: state?.status ?? 'unknown', alive: alive(state?.daemonPid), startedAt: state?.startedAt };
  }) : [];
  const evidenceDir = join(root, 'evidence');
  const evidence = existsSync(evidenceDir) ? readdirSync(evidenceDir) : [];
  out({ ok: true, root, runs, evidence });
}

function dirBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += dirBytes(path);
    else if (entry.isFile()) total += statSync(path).size;
  }
  return total;
}

/** Evidence is never deleted by `env stop`; this trims it to the newest `--keep` runs. Live instances are never touched. */
function envPrune(flags) {
  const keep = flags.keep === undefined ? 10 : Number(flags.keep);
  if (!Number.isInteger(keep) || keep < 0) throw new VerifyError('KEEP_INVALID', `--keep 必须是非负整数：${flags.keep}`, '例如 env prune --keep 10');
  const dryRun = flags['dry-run'] === true;
  const runsDir = join(root, 'runs');
  const instances = existsSync(runsDir) ? readdirSync(runsDir).filter(validRunId) : [];
  const evidenceDir = join(root, 'evidence');
  const entries = existsSync(evidenceDir)
    ? readdirSync(evidenceDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && validRunId(e.name))
      .map(e => ({ run: e.name, path: join(evidenceDir, e.name), mtimeMs: statSync(join(evidenceDir, e.name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    : [];
  // Evidence of an instance that still exists stays, and does not count against --keep.
  const protectedRuns = entries.filter(e => instances.includes(e.run)).map(e => e.run);
  const candidates = entries.filter(e => !instances.includes(e.run));
  const removed = candidates.slice(keep).map(e => {
    const bytes = dirBytes(e.path);
    if (!dryRun) rmSync(e.path, { recursive: true, force: true });
    return { run: e.run, bytes, lastUsed: new Date(e.mtimeMs).toISOString() };
  });
  const staleRuns = instances.filter(id => !alive(readState(runPaths(id))?.daemonPid));
  out({
    ok: true, dryRun, keep,
    kept: candidates.slice(0, keep).map(e => e.run),
    protected: protectedRuns,
    removed,
    freedBytes: removed.reduce((sum, r) => sum + r.bytes, 0),
    ...(staleRuns.length ? { staleRuns, next: `守护进程已退出的实例：${staleRuns.join(', ')}；逐个执行 env stop --run <id> 清理` } : {}),
  });
}

/** Ends the processes this instance started (checked by run id, never by name) and, unless kept, its directory. */
async function stopInstance(paths, { keepData = false } = {}) {
  const state = readState(paths);
  const killed = [];
  if (state?.daemonPid && alive(state.daemonPid) && cmdline(state.daemonPid).join(' ').includes(paths.id)) {
    process.kill(state.daemonPid, 'SIGTERM');
    for (let i = 0; i < 50 && alive(state.daemonPid); i++) await delay(100);
    if (alive(state.daemonPid)) try { process.kill(state.daemonPid, 'SIGKILL'); } catch {}
    killed.push(state.daemonPid);
  }
  // A sidecar left behind by an interrupted drive still holds this run's data dir lock.
  const agentLock = join(paths.data, 'agent.lock');
  if (existsSync(agentLock)) {
    const pid = Number(readFileSync(agentLock, 'utf8'));
    const cmd = cmdline(pid).join(' ');
    if (alive(pid) && cmd.includes('packages/agent/src/main.ts')) {
      const env = (() => { try { return readFileSync(`/proc/${pid}/environ`, 'utf8'); } catch { return ''; } })();
      if (env.includes(`DEEPBOT_DATA_DIR=${paths.data}`)) { process.kill(pid, 'SIGTERM'); killed.push(pid); }
    }
  }
  if (!keepData) {
    rmSync(paths.dir, { recursive: true, force: true });
    rmSync(paths.runtime, { recursive: true, force: true });
    rmSync(join(repo, 'apps/desktop', `verify-entry.${paths.id}.tsx`), { force: true });
  }
  return { killed, removed: !keepData, evidenceKept: existsSync(paths.evidence) ? paths.evidence : null };
}

async function envStop(flags) {
  const paths = runPaths(flags.run);
  out({ ok: true, run: paths.id, ...await stopInstance(paths, { keepData: flags['keep-data'] === true }) });
}

// ---------- ui ----------

function nextEvidenceDir(paths, name) {
  mkdirSync(paths.evidence, { recursive: true });
  const seq = String(readdirSync(paths.evidence).length + 1).padStart(2, '0');
  const dir = join(paths.evidence, `${seq}-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The entry a drive opens: a one-line module per instance that imports the production App.tsx.
 * `nsh test <entry>` writes the stdin steps to `.nsh/test/<entry>.steps.test.ts`; with one shared
 * `App.tsx` entry, drives of two instances at once overwrote each other's steps and both ran the
 * last one. One entry per instance (each instance drives one at a time) keeps them apart.
 */
function driveEntry(paths) {
  const dir = join(repo, 'apps/desktop');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `verify-entry.${paths.id}.tsx`);
  const body = '// Written by tools/verify: opens the production App.tsx unchanged.\nimport "./App";\n';
  if (!existsSync(file) || readFileSync(file, 'utf8') !== body) writeFileSync(file, body);
  return `verify-entry.${paths.id}.tsx`;
}

async function runNsh({ paths, state, headless, script, evidence, label, piDir }) {
  const desktop = join(repo, 'apps/desktop');
  const env = displayEnv(agentEnv(paths, state), state, headless);
  if (piDir) {
    // Pi only contacts the loopback model. Node rejects inherited SOCKS proxy URLs at startup.
    for (const key of Object.keys(env)) if (/^(https?|all)_proxy$/i.test(key)) delete env[key];
    env.PI_CODING_AGENT_DIR = piDir;
    env.PI_OFFLINE = '1';
  }
  const args = ['test', driveEntry(paths), ...(headless ? [] : ['--target', 'linux'])];
  writeFileSync(join(evidence, 'steps.js'), script);
  const logPath = join(evidence, 'nsh.log');
  const agentLogStart = existsSync(join(paths.logs, 'agent.log')) ? statSync(join(paths.logs, 'agent.log')).size : 0;
  const modelLogStart = existsSync(join(paths.logs, 'model-requests.jsonl')) ? statSync(join(paths.logs, 'model-requests.jsonl')).size : 0;
  log(`${label}：nsh ${args.join(' ')}（首次需构建原生宿主，约 30 秒）`);
  const started = Date.now();
  const child = spawn('nsh', args, { cwd: desktop, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(script);
  let output = '';
  const collect = chunk => { output += chunk; appendFileSync(logPath, chunk); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const timer = setTimeout(() => child.kill('SIGTERM'), 10 * 60 * 1000);
  const [code, signal] = await new Promise(resolveExit => child.on('exit', (c, s) => resolveExit([c, s])));
  clearTimeout(timer);
  const texts = [...output.matchAll(/^VERIFY_TEXTS (.*)$/gm)].map(m => { try { return JSON.parse(m[1]); } catch { return m[1]; } });
  if (texts.length) writeFileSync(join(evidence, 'texts.json'), JSON.stringify(texts.at(-1), null, 2));
  const slice = (file, from) => existsSync(file) ? readFileSync(file).subarray(from).toString('utf8') : '';
  writeFileSync(join(evidence, 'agent.log'), slice(join(paths.logs, 'agent.log'), agentLogStart));
  writeFileSync(join(evidence, 'model-requests.jsonl'), slice(join(paths.logs, 'model-requests.jsonl'), modelLogStart));
  const failure = /✗[^\n]*\n([\s\S]*?)(?:\nerror |\n✓ \d+ test|$)/.exec(output)?.[1]?.trim();
  return {
    passed: code === 0, exitCode: code, signal, durationMs: Date.now() - started,
    failure: code === 0 ? undefined : (failure ?? output.split('\n').slice(-15).join('\n')),
  };
}

async function driveScenario(paths, state, scenario, headless) {
  const evidence = nextEvidenceDir(paths, scenario.name);
  const token = randomBytes(3).toString('hex');
  const browser = scenario.name === 'herdr-browser';
  const richFiles = scenario.name === 'herdr-workspace-preview' || browser;
  const gitWorkspace = scenario.name === 'herdr-dock-changes' || scenario.name === 'herdr-diff-review';
  const outputs = scenario.name === 'herdr-outputs';
  const piWorkspace = gitWorkspace || richFiles || outputs || scenario.name === 'herdr-code-viewer' || scenario.name === 'herdr-dock-terminal';
  if (scenario.name === 'herdr-dock-files' || piWorkspace) {
    // File actions must never target the checkout or the sidecar's own files.
    const project = join(paths.data, 'workspace-' + token);
    mkdirSync(join(project, 'src'), { recursive: true });
    if (outputs) writeFileSync(join(project, '.verify-pi-outputs'), '');
    if (richFiles) {
      writeFileSync(join(project, 'README.md'), '# Workspace guide\n\nPreview **Markdown** with inline formatting.\n\n## Getting started\n\n- Review the source\n- Run the tests\n');
      writeFileSync(join(project, 'table.csv'), 'Name,Value\nDeepBot,42\n');
      writeFileSync(join(project, 'image.png'), readFileSync(join(repo, 'apps/desktop/tests/fixtures/bot-avatar-sample.png')));
      writeFileSync(join(project, 'demo.html'), '<title>Preview</title><h1>DeepBot HTML</h1>');
    }
    if (browser) {
      writeFileSync(join(project, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Workspace demo</title>
        <link rel="stylesheet" href="src/site.css"><h2>Workspace preview</h2>
        <p>Selected page text</p><button id="apply">Apply changes</button>
        <script src="src/demo.js"></script>`);
      writeFileSync(join(project, 'src', 'site.css'), `body{margin:24px;font:16px sans-serif;color:#18364c}
        button{padding:15px 32px;border:0;border-radius:8px;background:#16636e;color:white}`);
      writeFileSync(join(project, 'src', 'demo.js'), `window.getSelection().selectAllChildren(document.querySelector("p"));`);
    }
    const code = piWorkspace
      ? Array.from({ length: richFiles ? 100 : 40 }, (_, i) => `export const item${i + 1} = "code ${i + 1}";`).join('\n')
      : 'export const greeting = "Hello DeepBot";';
    writeFileSync(join(project, 'src', 'main.ts'), code);
    writeFileSync(join(project, '.hidden'), 'hidden');
    if (gitWorkspace) {
      const runGit = (...args) => {
        const result = spawnSync('git', args, {
          cwd: project, timeout: 10000, encoding: 'utf8',
          env: { ...process.env, HOME: paths.home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
        });
        if (result.status !== 0) throw new Error(result.stderr || '无法创建隔离 Git 样例');
      };
      runGit('init', '-b', 'main');
      runGit('config', 'user.name', 'Review');
      runGit('config', 'user.email', 'review@example.invalid');
      runGit('add', 'src/main.ts', '.hidden');
      runGit('commit', '-m', 'Initial version');
      writeFileSync(join(project, 'src/main.ts'), code.replace('code 4', 'review 4').replace('code 37', 'review 37'));
      writeFileSync(join(project, 'src/new.ts'), 'export const one = 1;\nexport const two = 2;\nexport const sum = one + two;\n');
      writeFileSync(join(project, 'scratch.txt'), 'discard me');
    }
  }
  let piDir;
  if (piWorkspace) {
    piDir = join(paths.home, '.pi', 'agent');
    mkdirSync(piDir, { recursive: true });
    writeFileSync(join(piDir, 'models.json'), JSON.stringify({
      providers: { verify: { baseUrl: state.modelUrl, api: 'openai-completions', apiKey: 'verify', models: [{ id: MODEL_ID }] } },
    }));
    writeFileSync(join(piDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'verify', defaultModel: MODEL_ID,
      ...(outputs ? { extensions: [join(repo, 'tools/verify/fixtures/pi-outputs.js')] } : {}),
    }));
  }
  const script = compileSteps(withVars(scenario.steps, { token, data: paths.data, modelUrl: state.modelUrl, repo }), { evidence, headless });
  const result = await runNsh({ paths, state, headless, script, evidence, piDir, label: `场景 ${scenario.name}` });
  const shots = readdirSync(evidence).filter(f => f.endsWith('.png')).map(f => join(evidence, f));
  // A pass without its screenshots is not evidence: fail it (this is how crossed drives showed up).
  const missing = headless ? [] : scenario.steps.filter(s => 'screenshot' in s).map(s => `${s.screenshot}.png`).filter(f => !existsSync(join(evidence, f)));
  if (result.passed && missing.length) Object.assign(result, { passed: false, failure: `场景通过但缺少截图：${missing.join('、')}` });
  const record = { scenario: scenario.name, feature: scenario.feature, token, target: headless ? 'headless' : 'linux', source: sourceVersion(), ...result, screenshots: shots, evidence };
  writeFileSync(join(evidence, 'result.json'), JSON.stringify(record, null, 2));
  return record;
}

async function uiRun(positional, flags) {
  const { paths, state } = requireRun(flags);
  const name = positional[0];
  if (!name) throw new VerifyError('SCENARIO_REQUIRED', '缺少场景名', '执行 ui scenarios 查看可用场景');
  const scenario = loadScenario(name);
  const headless = flags.headless === true;
  if (headless && scenario.steps.some(step => 'screenshot' in step)) log('--headless 下跳过截图步骤（无头引擎不绘制界面）');
  await withRunLock(paths, `ui run ${scenario.name}`, async () => {
    const record = await driveScenario(paths, state, scenario, headless);
    out({ ok: record.passed, run: paths.id, ...record,
      ...(record.passed ? {} : { next: `打开 ${record.evidence}/failed.png 与 texts.json 对照最后一步；nsh 输出在 nsh.log，sidecar 日志在 agent.log` }) },
    record.passed ? 0 : 1);
  });
}

/** Every scenario, in `order` (then name). Some scenarios change shared state that later ones assume. */
function allScenarios() {
  return readdirSync(scenarioDir).filter(f => f.endsWith('.json')).map(f => loadScenario(f.replace(/\.json$/, '')))
    .sort((x, y) => (x.order ?? 50) - (y.order ?? 50) || x.name.localeCompare(y.name));
}

async function uiSuite(flags) {
  const main = requireRun(flags);
  const { paths } = main;
  const headless = flags.headless === true;
  const only = typeof flags.feature === 'string' ? flags.feature.split(',') : undefined;
  const list = allScenarios().filter(s => !only || only.includes(s.feature)).map(s => s.name);
  // --jobs N spreads the scenarios over N instances (this one plus N-1 temporary ones).
  const bins = binScenarios(list, jobCount(flags.jobs, 1), readDurations());
  const started = Date.now();
  const { runs, records } = await driveBins(bins, { main, headless, prefix: `${paths.id.slice(0, 50)}-p` });
  const order = new Map(list.map((name, i) => [name, i]));
  const results = records.sort((a, b) => order.get(a.scenario) - order.get(b.scenario)).map(scenarioSummary);
  const ok = results.every(r => r.passed);
  const summary = { run: paths.id, runs, target: headless ? 'headless' : 'linux', source: sourceVersion(), wallMs: Date.now() - started,
    passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed).length, results };
  mkdirSync(paths.evidence, { recursive: true });
  writeFileSync(join(paths.evidence, `suite-${Date.now()}.json`), JSON.stringify(summary, null, 2));
  out({ ok, ...summary }, ok ? 0 : 1);
}

async function uiSteps(flags) {
  const { paths, state } = requireRun(flags);
  const body = readStdin();
  if (!body.trim()) throw new VerifyError('STEPS_REQUIRED', 'stdin 没有步骤', '例如：echo \'await app.press("id:sidebar-create");\' | verify ui steps --run <id>');
  const headless = flags.headless === true;
  const label = typeof flags.name === 'string' ? flags.name.replace(/[^a-z0-9-]/g, '-') : 'steps';
  await withRunLock(paths, `ui steps ${label}`, async () => {
    const evidence = nextEvidenceDir(paths, label);
    const script = compileSteps([{ raw: body }], { evidence, headless });
    const result = await runNsh({ paths, state, headless, script, evidence, label: `步骤 ${label}` });
    const shots = readdirSync(evidence).filter(f => f.endsWith('.png')).map(f => join(evidence, f));
    const record = { steps: label, target: headless ? 'headless' : 'linux', source: sourceVersion(), ...result, screenshots: shots };
    writeFileSync(join(evidence, 'result.json'), JSON.stringify(record, null, 2));
    out({ ok: result.passed, run: paths.id, evidence, ...record }, result.passed ? 0 : 1);
  });
}

function uiScenarios() {
  const list = allScenarios().map(s => ({ name: s.name, feature: s.feature, order: s.order ?? 50, description: s.description }));
  out({ ok: true, dir: scenarioDir, scenarios: list });
}

// ---------- api ----------

async function agentSession(paths, state, body) {
  const child = spawn(paths.nodeWrapper, [join(repo, 'packages/agent/src/main.ts')], { cwd: repo, env: agentEnv(paths, state), stdio: ['pipe', 'pipe', 'inherit'] });
  const events = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    events.push(event);
    for (const waiter of [...waiters]) if (waiter.match(event)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(event); }
  });
  const exited = new Promise(r => child.on('exit', (code, signal) => r({ code, signal })));
  const waitFor = (match, ms, what) => {
    const found = events.find(match);
    if (found) return Promise.resolve(found);
    return new Promise((res, rej) => {
      const waiter = { match, resolve: event => { clearTimeout(timer); res(event); } };
      const timer = setTimeout(() => { waiters.splice(waiters.indexOf(waiter), 1); rej(new VerifyError('API_TIMEOUT', `${ms} ms 内没等到 ${what}`, '查看 logs --source agent')); }, ms);
      waiters.push(waiter);
      exited.then(() => { if (waiters.includes(waiter)) { clearTimeout(timer); waiters.splice(waiters.indexOf(waiter), 1); rej(new VerifyError('API_AGENT_EXITED', `sidecar 在 ${what} 前退出：${events.find(e => e.type === 'fatal')?.message ?? '见 agent.log'}`, '若提示数据目录被占用，等界面命令结束；否则查看 logs --source agent')); } });
    });
  };
  const send = command => child.stdin.write(JSON.stringify(command) + '\n');
  try {
    await waitFor(e => e.type === 'ready' || e.type === 'fatal', 30000, 'ready');
    const fatal = events.find(e => e.type === 'fatal');
    if (fatal) throw new VerifyError('API_AGENT_FATAL', fatal.message, '若提示数据目录被占用，等界面命令结束后重试');
    return await body({ send, waitFor, events });
  } finally {
    child.stdin.end();
    const timeout = delay(8000).then(() => 'timeout');
    if (await Promise.race([exited, timeout]) === 'timeout') child.kill('SIGTERM');
    await exited;
  }
}

const snapshotOf = async ({ send, waitFor, events }) => {
  const id = `verify-sync-${Date.now()}`;
  const before = events.length;
  send({ type: 'sync', requestId: id });
  await waitFor(e => events.indexOf(e) >= before && e.type === 'snapshot', 15000, 'snapshot');
  return events.slice(before).filter(e => e.type === 'snapshot').at(-1).snapshot;
};

function pick(value, path) {
  if (typeof path !== 'string') return value;
  return path.split('.').reduce((v, key) => v == null ? v : Array.isArray(v) && /^\d+$/.test(key) ? v[Number(key)] : v[key], value);
}

async function apiSnapshot(flags) {
  const { paths, state } = requireRun(flags);
  await withRunLock(paths, 'api snapshot', async () => {
    const snapshot = await agentSession(paths, state, snapshotOf);
    const file = join(nextEvidenceDir(paths, 'snapshot'), 'snapshot.json');
    writeFileSync(file, JSON.stringify(snapshot, null, 2));
    out({ ok: true, run: paths.id, file, value: pick(snapshot, flags.pick) });
  });
}

async function apiCall(positional, flags) {
  const { paths, state } = requireRun(flags);
  const type = positional[0];
  if (!type) throw new VerifyError('COMMAND_REQUIRED', '缺少命令类型', '例如 api call bot.upsert --run <id>，字段从 stdin 传入；类型见 packages/agent/src/protocol.ts 的 Command');
  const raw = readStdin().trim();
  let payload = {};
  try { payload = raw ? JSON.parse(raw) : {}; } catch { throw new VerifyError('PAYLOAD_INVALID', 'stdin 不是 JSON', '传入命令其余字段的 JSON 对象'); }
  const waitMs = Number(flags['wait-ms'] ?? 0);
  await withRunLock(paths, `api call ${type}`, async () => {
    const result = await agentSession(paths, state, async session => {
      const requestId = `verify-${Date.now()}`;
      const before = session.events.length;
      session.send({ ...payload, type, requestId });
      const answer = await session.waitFor(e => e.requestId === requestId, 60000, `${type} 的回应`);
      if (waitMs > 0) await delay(waitMs);
      const emitted = session.events.slice(before).filter(e => e.type !== 'snapshot');
      const snapshot = await snapshotOf(session);
      return { answer, emitted, snapshot };
    });
    const dir = nextEvidenceDir(paths, `api-${type.replace(/[^a-z0-9]/gi, '-')}`);
    writeFileSync(join(dir, 'call.json'), JSON.stringify({ type, payload, ...result }, null, 2));
    const ok = result.answer.type !== 'error';
    out({ ok, run: paths.id, evidence: dir, answer: result.answer, emittedTypes: result.emitted.map(e => e.type) }, ok ? 0 : 1);
  });
}

// ---------- evidence ----------

function tail(file, n) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-n);
}

function modelRequests(flags) {
  const { paths } = requireRun(flags);
  const lines = tail(join(paths.logs, 'model-requests.jsonl'), Number(flags.tail ?? 20)).map(l => JSON.parse(l));
  out({ ok: true, run: paths.id, count: lines.length, requests: lines });
}

function logs(flags) {
  const { paths } = requireRun(flags);
  const source = flags.source ?? 'agent';
  const file = join(paths.logs, `${source}.log`);
  out({ ok: true, run: paths.id, file, lines: tail(file, Number(flags.tail ?? 60)) });
}

// ---------- offline tests ----------

/** Past durations (ms) of test jobs (`<suite>:<file>[#n]`) and scenarios (`ui:<name>`): longest go first. */
const durationsFile = join(root, 'durations.json');
function readDurations() {
  try { return JSON.parse(readFileSync(durationsFile, 'utf8')); } catch { return {}; }
}
function saveDurations(update) {
  mkdirSync(root, { recursive: true });
  writeFileSync(durationsFile, JSON.stringify({ ...readDurations(), ...update }, null, 1));
}

const defaultJobs = () => Math.max(2, availableParallelism() - 2);
// Each native instance is a headless gnome-shell plus a GTK app and a sidecar; past ~8 they slow each other down.
const defaultUiJobs = () => Math.max(1, Math.min(8, Math.floor(availableParallelism() / 4)));

function jobCount(value, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new VerifyError('JOBS_INVALID', `并行数必须是正整数：${value}`, '例如 --jobs 8；--jobs 1 等于串行');
  return n;
}

const DEFAULT_JOB_TIMEOUT_MS = 180_000;

function resolveJobTimeoutMs(flagValue) {
  const raw = flagValue ?? process.env.DEEPBOT_VERIFY_JOB_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_JOB_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1000) throw new VerifyError('TIMEOUT_INVALID', `任务超时必须是 >= 1000 的整数毫秒：${raw}`, '例如 --job-timeout 120000');
  return n;
}

function killJobGroup(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try { child.kill(signal); } catch {}
  }
}

/** Runs independent jobs, `concurrency` at a time, longest (by past runs) first. Logs one file per job. */
async function runPool(jobs, { concurrency, dir, jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS }) {
  mkdirSync(dir, { recursive: true });
  const past = readDurations();
  const queue = jobs.map((job, index) => ({ ...job, index })).sort((a, b) => (past[b.key] ?? 5000) - (past[a.key] ?? 5000));
  const results = [];
  let next = 0;
  const worker = async (scratch) => {
    while (next < queue.length) {
      const job = queue[next++];
      const args = [...job.args];
      if (job.suite === 'desktop' && job.command === 'nsh' && args[0] === 'test') {
        args[1] = desktopTestEntry(scratch, args[1]);
      }
      const file = join(dir, `${String(job.index + 1).padStart(3, '0')}-${job.key.replace(/[^a-zA-Z0-9.#-]+/g, '_')}.log`);
      const started = Date.now();
      const fd = openSync(file, 'w');
      let timedOut = false;
      const status = await new Promise(r => {
        const child = spawn(job.command, args, { cwd: job.cwd ?? repo, detached: process.platform !== 'win32', stdio: ['ignore', fd, fd] });
        let killTimer;
        const timer = setTimeout(() => {
          timedOut = true;
          killJobGroup(child, 'SIGTERM');
          killTimer = setTimeout(() => killJobGroup(child, 'SIGKILL'), 2000);
          killTimer.unref?.();
        }, jobTimeoutMs);
        timer.unref?.();
        const done = code => {
          clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          r(code);
        };
        child.on('exit', (code, sig) => done(timedOut ? 124 : (code ?? (sig ? 1 : 0))));
        child.on('error', () => done(127));
      });
      closeSync(fd);
      const entry = {
        key: job.key,
        suite: job.suite,
        command: `${job.command} ${job.args.join(' ')}`,
        passed: !timedOut && status === 0,
        exitCode: status,
        durationMs: Date.now() - started,
        log: file,
        ...(timedOut ? { error: `任务超时（${jobTimeoutMs} ms），疑似测试未释放子进程或句柄` } : {}),
      };
      // A split job must prove that its filter really ran every test it was given.
      if (entry.passed && job.names) {
        const missing = missingTests(readFileSync(file, 'utf8'), job.names, job.kind);
        if (missing.length) Object.assign(entry, { passed: false, error: `拆分后没跑到的测试：${missing.map(m => m.name).join('；')}` });
      }
      if (!entry.passed) entry.tail = tail(file, 25);
      results.push(entry);
      if (!entry.passed) log(`失败 ${job.key}（${entry.durationMs} ms${timedOut ? '，超时终止' : ''}）`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    const scratch = mkdtempSync(join(dir, 'worker-'));
    try { await worker(scratch); }
    finally { rmSync(scratch, { recursive: true, force: true }); }
  }));
  saveDurations(Object.fromEntries(results.filter(r => r.passed).map(r => [r.key, r.durationMs])));
  return results.sort((a, b) => a.log.localeCompare(b.log));
}

/** Plans and runs offline suites in parallel. `desktopFiles` narrows the desktop suite to those test files. */
async function testSuites(names, { concurrency, desktopFiles, jobTimeoutMs } = {}) {
  const jobs = names.flatMap(name => name === 'desktop' && desktopFiles
    ? [{ key: 'desktop:check', suite: 'desktop', command: 'nsh', args: ['check', 'apps/desktop'] }, ...desktopFiles.flatMap(desktopFileJobs)]
    : suiteJobs(name));
  const dir = join(root, 'tests', new Date().toISOString().replace(/[:.]/g, '-'));
  log(`离线测试：${names.join(' ')}，${jobs.length} 个任务，并行 ${concurrency}`);
  const started = Date.now();
  const results = await runPool(jobs, { concurrency, dir, jobTimeoutMs: jobTimeoutMs ?? resolveJobTimeoutMs() });
  const suites = names.map(suite => {
    const mine = results.filter(r => r.suite === suite);
    const failed = mine.filter(r => !r.passed).map(({ key, command, exitCode, error, log: file, tail: lines }) => ({ key, command, exitCode, ...(error ? { error } : {}), log: file, tail: lines }));
    return { suite, passed: failed.length === 0, jobs: mine.length, busyMs: mine.reduce((s, r) => s + r.durationMs, 0), ...(failed.length ? { failed } : {}) };
  });
  return { ok: suites.every(s => s.passed), wallMs: Date.now() - started, concurrency, logs: dir, suites };
}

async function runTests(positional, flags) {
  const names = positional.length === 0 || positional.includes('all') ? SUITES : positional;
  for (const name of names) if (!SUITES.includes(name)) throw new VerifyError('SUITE_UNKNOWN', `未知测试套件 ${name}`, `可选：${SUITES.join('、')}、all`);
  const result = await testSuites(names, { concurrency: jobCount(flags.jobs, defaultJobs()), jobTimeoutMs: resolveJobTimeoutMs(flags['job-timeout']) });
  out(result, result.ok ? 0 : 1);
}

// ---------- quick ----------

/**
 * Content hashes of every file git knows or would add (tracked and untracked, not ignored).
 * `verify quick` compares them with the ones stored after its last green run to find what changed.
 */
function blobSha1(buf) {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

function workingTreeHashes() {
  const stage = spawnSync('git', ['ls-files', '-s', '-z'], { cwd: repo, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (stage.status !== 0) throw new VerifyError('GIT_FAILED', 'git ls-files 失败', '在仓库根目录运行');
  const hashes = {};
  for (const entry of stage.stdout.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const hash = entry.slice(0, tab).split(' ')[1];
    const file = entry.slice(tab + 1);
    if (hash && file) hashes[file] = hash;
  }
  const dirty = spawnSync('git', ['diff-files', '--name-only', '-z'], { cwd: repo, encoding: 'utf8', maxBuffer: 64 << 20 });
  const others = spawnSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], { cwd: repo, encoding: 'utf8', maxBuffer: 64 << 20 });
  const toRead = new Set([
    ...(dirty.status === 0 ? dirty.stdout.split('\0') : []),
    ...(others.status === 0 ? others.stdout.split('\0') : []),
  ].filter(Boolean));
  for (const file of toRead) {
    try { hashes[file] = blobSha1(readFileSync(join(repo, file))); } catch { delete hashes[file]; }
  }
  return hashes;
}
const baselineFile = join(root, 'quick-baseline.json');

function changedFiles(flags, hashes) {
  if (typeof flags.since === 'string') {
    const diff = git(['diff', '--name-only', flags.since]);
    if (diff === undefined) throw new VerifyError('SINCE_INVALID', `无法和 ${flags.since} 比较`, '传一个存在的提交、分支或 tag');
    const untracked = git(['ls-files', '--others', '--exclude-standard']) ?? '';
    return { since: flags.since, files: [...new Set([...diff.split('\n'), ...untracked.split('\n')].filter(Boolean))].sort() };
  }
  let baseline;
  try { baseline = JSON.parse(readFileSync(baselineFile, 'utf8')); } catch {}
  if (!baseline?.files) {
    const status = git(['status', '--porcelain', '--untracked-files=all']) ?? '';
    const files = status.split('\n').filter(Boolean).map(line => line.slice(3).split(' -> ').at(-1).replace(/^"|"$/g, ''));
    return { since: 'HEAD（还没有全绿的 quick 记录）', files: [...new Set(files)].sort() };
  }
  const files = new Set();
  for (const [file, hash] of Object.entries(hashes)) if (baseline.files[file] !== hash) files.add(file);
  for (const file of Object.keys(baseline.files)) if (!(file in hashes)) files.add(file);
  return { since: `上次全绿 ${baseline.at}`, files: [...files].sort() };
}

/**
 * Runs scenario bins concurrently, one instance per bin. Bin 0 uses `main` when given; the others
 * get fresh instances that are stopped afterwards (their evidence stays).
 */
async function driveBins(bins, { main, headless, prefix }) {
  const started = [];
  try {
    const instances = await Promise.all(bins.map(async (_, i) => {
      if (i === 0 && main) return main;
      const id = `${prefix}-${i + 1}`;
      const instance = await startInstance(id, { noDisplay: headless });
      started.push(instance.paths);
      return instance;
    }));
    const records = await Promise.all(bins.map((names, i) => withRunLock(instances[i].paths, `ui bin ${i + 1}`, async () => {
      const done = [];
      for (const name of names) {
        const record = await driveScenario(instances[i].paths, instances[i].state, loadScenario(name), headless);
        log(`${record.passed ? '通过' : '失败'} ${name}（${record.durationMs} ms，实例 ${instances[i].paths.id}）`);
        done.push(record);
      }
      return done;
    })));
    const flat = records.flat();
    saveDurations(Object.fromEntries(flat.filter(r => r.passed).map(r => [`ui:${r.scenario}`, r.durationMs])));
    return { runs: instances.map(x => x.paths.id), records: flat };
  } finally {
    for (const paths of started) await stopInstance(paths);
  }
}

const scenarioSummary = r => ({
  scenario: r.scenario, feature: r.feature, passed: r.passed, token: r.token, durationMs: r.durationMs,
  evidence: r.evidence, screenshots: r.screenshots.map(s => s.slice(r.evidence.length + 1)),
  ...(r.passed ? {} : { failure: r.failure?.split('\n').slice(0, 3).join('\n') }),
});

async function quick(flags) {
  const started = Date.now();
  const hashes = workingTreeHashes();
  const scenarios = allScenarios();
  const { since, files } = changedFiles(flags, hashes);
  const plan = flags.all === true
    ? { suites: SUITES, features: '*', scenarios: scenarios.map(s => s.name), why: { all: ['--all'] }, ignored: [], unmapped: [], uncovered: [] }
    : selectWork(files, scenarios);
  for (const name of typeof flags.scenario === 'string' ? flags.scenario.split(',') : []) {
    loadScenario(name);
    if (!plan.scenarios.includes(name)) plan.scenarios.push(name);
  }
  if (flags['no-tests']) plan.suites = [];
  if (flags['no-ui']) plan.scenarios = [];
  const headless = flags.headless === true;
  const main = typeof flags.run === 'string' ? requireRun(flags) : undefined;
  const bins = binScenarios(plan.scenarios, jobCount(flags['ui-jobs'], defaultUiJobs()), readDurations());
  log(`改动 ${files.length} 个文件（对比 ${since}）；离线：${plan.suites.join(' ') || '无'}；原生场景：${plan.scenarios.join(' ') || '无'}（${bins.length} 个实例）`);
  const prefix = `quick-${new Date().toISOString().replace(/[-:T]/g, '').slice(4, 14)}-${randomBytes(2).toString('hex')}`;
  const [tests, ui] = await Promise.all([
    plan.suites.length ? testSuites(plan.suites, { concurrency: jobCount(flags.jobs, defaultJobs()), desktopFiles: plan.desktopFiles, jobTimeoutMs: resolveJobTimeoutMs(flags['job-timeout']) }) : undefined,
    bins.length ? (async () => {
      const at = Date.now();
      const { runs, records } = await driveBins(bins, { main, headless, prefix });
      return { ok: records.every(r => r.passed), wallMs: Date.now() - at, target: headless ? 'headless' : 'linux', runs, results: records.map(scenarioSummary) };
    })() : undefined,
  ]);
  const ok = (tests?.ok ?? true) && (ui?.ok ?? true);
  if (ok) {
    mkdirSync(root, { recursive: true });
    writeFileSync(baselineFile, JSON.stringify({ at: new Date().toISOString(), head: git(['rev-parse', '--short', 'HEAD']), files: hashes }));
  }
  const nothing = !tests && !ui;
  out({
    ok, wallMs: Date.now() - started, source: sourceVersion(),
    changed: { since, count: files.length, files: files.slice(0, 40) },
    plan: { suites: plan.suites, ...(plan.desktopFiles ? { desktopFiles: plan.desktopFiles } : {}), features: plan.features, scenarios: plan.scenarios, why: plan.why,
      ignored: plan.ignored.length, unmapped: plan.unmapped, uncovered: plan.uncovered },
    ...(tests ? { tests } : {}), ...(ui ? { ui } : {}),
    next: !ok ? '先看失败项的 tail / failure，再看日志或证据目录里的 failed.png 与 texts.json；修好后再跑 quick，失败的部分会被重新选中'
      : plan.uncovered.length ? 'uncovered 里的改动没有现成场景：用 ui steps 或新场景截图证明它，再在 plan.mjs 的 COVERAGE 里登记'
      : nothing ? '没有需要验证的改动' : '已记为全绿基线；提交或发布前跑一次 quick --all',
  }, ok ? 0 : 1);
}

// ---------- main ----------

const { positional, flags } = parseArgs(process.argv.slice(2));
const [group, action, ...rest] = positional;
try {
  if (!group || flags.help) out({ ok: true, help: HELP });
  else if (group === 'env' && action === 'start') await envStart(flags);
  else if (group === 'env' && action === 'doctor') await envDoctor(flags);
  else if (group === 'env' && action === 'list') envList();
  else if (group === 'env' && action === 'prune') envPrune(flags);
  else if (group === 'env' && action === 'stop') {
    if (typeof flags.run !== 'string') throw new VerifyError('RUN_REQUIRED', '缺少 --run <id>', '执行 env list 查看实例');
    await envStop(flags);
  }
  else if (group === 'ui' && action === 'run') await uiRun(rest, flags);
  else if (group === 'ui' && action === 'steps') await uiSteps(flags);
  else if (group === 'ui' && action === 'scenarios') uiScenarios();
  else if (group === 'ui' && action === 'suite') await uiSuite(flags);
  else if (group === 'api' && action === 'snapshot') await apiSnapshot(flags);
  else if (group === 'api' && action === 'call') await apiCall(rest, flags);
  else if (group === 'model' && action === 'requests') modelRequests(flags);
  else if (group === 'logs') logs(flags);
  else if (group === 'test') await runTests([action, ...rest].filter(Boolean), flags);
  else if (group === 'quick') await quick(flags);
  else throw new VerifyError('COMMAND_UNKNOWN', `未知命令：${positional.join(' ')}`, '执行 --help 查看命令');
} catch (error) {
  out({ ok: false, error: { code: error.code ?? 'UNEXPECTED', message: error.message, next: error.next ?? '查看 stderr 与 logs 后重试', ...(error.details ? { details: error.details } : {}) } }, 1);
}
