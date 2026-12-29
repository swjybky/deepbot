// What to run, and how to split it: the pure half of `verify test` and `verify quick`.
// Offline suites become independent jobs (one per test file; large files one per test) that
// `cli.mjs` runs in a pool. `selectWork` maps changed paths to suites and native UI scenarios.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repo } from './paths.mjs';

/**
 * Files with at least this many top-level tests are split: desktop into one job per test, agent
 * into groups of NODE_GROUP tests. Tests of one file then run in parallel instead of one by one.
 */
export const SPLIT_MIN = { desktop: 16, agent: 10 };
const NODE_GROUP = 6;

/**
 * Names of the `test("…", …)` calls in a test file, for splitting it. A template name keeps its
 * literal prefix and `prefix: true` (it may expand to several tests). Returns null when the file
 * cannot be split safely: a name could not be read, or `describe` nests tests under suite names.
 */
export function testNames(source) {
  const calls = source.match(/^\s*test\(/gm)?.length ?? 0;
  if (calls === 0 || /^\s*describe\(/m.test(source)) return null;
  const names = [];
  const pattern = /^\s*test\(\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`([^`]*)`)/gm;
  for (const match of source.matchAll(pattern)) {
    if (match[3] !== undefined) {
      const prefix = match[3].split('${')[0];
      if (prefix.length < 8) return null;
      names.push({ name: prefix, prefix: match[3].includes('${') });
    } else {
      const raw = match[1] ?? match[2];
      try { names.push({ name: JSON.parse(`"${raw.replaceAll('\\\'', '\'')}"`), prefix: false }); } catch { return null; }
    }
  }
  return names.length === calls ? names : null;
}

const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const listTests = (dir, suffix) => existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith(suffix)).sort() : [];
const read = file => readFileSync(join(repo, file), 'utf8');

/**
 * Proof that a split job really ran each test it was given: nsh prints `✓ <file> › <name> (…)`,
 * node's spec reporter `✔ <name> (…)`. Returns the names that never appeared.
 */
export function missingTests(output, names, kind) {
  const ran = kind === 'nsh'
    ? [...output.matchAll(/^[✓✗] \S+ › (.+) \([^)]*\)$/gm)].map(m => m[1])
    : [...output.matchAll(/^\s*[✔✖] (.+) \([\d.]+ms\)/gm)].map(m => m[1]);
  return names.filter(({ name, prefix }) => !ran.some(r => prefix ? r.startsWith(name) : r === name));
}

/** Jobs of one suite. Each job: { key, suite, command, args, cwd?, names?, kind? }. */
export function suiteJobs(suite) {
  if (suite === 'agent-types') return [{ key: 'agent-types', suite, command: 'pnpm', args: ['--filter', '@deepbot/agent', 'typecheck'] }];
  if (suite === 'verify') return [{ key: 'verify', suite, command: 'node', args: ['--test', 'tools/verify/'] }];
  if (suite === 'mobile') {
    const nodeFiles = listTests(join(repo, 'apps/mobile/tests'), '.test.mjs');
    return [
      { key: 'mobile:check', suite, command: 'nsh', args: ['check', 'apps/mobile'] },
      { key: 'mobile:nsh-test', suite, command: 'nsh', args: ['test', 'apps/mobile'] },
      ...nodeFiles.map(f => ({ key: `mobile:${f}`, suite, command: 'node', args: ['--test', `apps/mobile/tests/${f}`] })),
    ];
  }
  if (suite === 'agent') {
    // Same files as packages/agent's `test` script: tests/*.test.ts and test/*.test.ts.
    const agent = join(repo, 'packages/agent');
    const files = ['tests', 'test'].flatMap(dir => listTests(join(agent, dir), '.test.ts').map(f => `${dir}/${f}`));
    const jobs = files.flatMap(file => {
      const names = testNames(read(`packages/agent/${file}`));
      if (!names || names.length < SPLIT_MIN.agent) return [{ key: `agent:${file}`, suite, command: 'node', args: ['--test', file], cwd: agent }];
      const groups = [];
      for (let i = 0; i < names.length; i += NODE_GROUP) groups.push(names.slice(i, i + NODE_GROUP));
      return groups.map((group, i) => {
        const pattern = `^(?:${group.map(n => escapeRegex(n.name) + (n.prefix ? '' : '$')).join('|')})`;
        return { key: `agent:${file}#${i + 1}`, suite, command: 'node', args: ['--test', '--test-reporter=spec', `--test-name-pattern=${pattern}`, file], cwd: agent, names: group, kind: 'node' };
      });
    });
    return jobs.concat(listTests(join(repo, 'packages/herdr-bridge/tests'), '.test.ts').map(file => ({
      key: 'agent:herdr-bridge/' + file, suite, command: 'node', args: ['--test', 'packages/herdr-bridge/tests/' + file],
    })));
  }
  if (suite === 'desktop') {
    const check = { key: 'desktop:check', suite, command: 'nsh', args: ['check', 'apps/desktop'] };
    const rust = rustTests(join(repo, 'apps/desktop/src'))
      ? [{ key: 'desktop:rust', suite, command: 'cargo', args: ['test', '--manifest-path', 'apps/desktop/Cargo.toml', '--lib'] }]
      : [];
    const files = listTests(join(repo, 'apps/desktop/tests'), '.test.tsx').map(f => `apps/desktop/tests/${f}`);
    return [check, ...rust, ...files.flatMap(file => desktopFileJobs(file))];
  }
  throw new Error(`unknown suite ${suite}`);
}

/** Jobs for desktop test files: one per file, or one per test (`--filter`) for large files. */
export function desktopFileJobs(file) {
  const short = file.replace('apps/desktop/tests/', '');
  const names = testNames(read(file));
  if (!names || names.length < SPLIT_MIN.desktop) return [{ key: `desktop:${short}`, suite: 'desktop', command: 'nsh', args: ['test', file] }];
  return names.map((n, i) => ({ key: `desktop:${short}#${i + 1}`, suite: 'desktop', command: 'nsh', args: ['test', file, '--filter', n.name], names: [n], kind: 'nsh' }));
}

function rustTests(dir) {
  if (!existsSync(dir)) return false;
  return readdirSync(dir, { withFileTypes: true }).some(entry => entry.isDirectory()
    ? rustTests(join(dir, entry.name))
    : entry.name.endsWith('.rs') && /#\[(?:test|cfg\(test\))\]/.test(readFileSync(join(dir, entry.name), 'utf8')));
}

export const SUITES = ['agent-types', 'agent', 'desktop', 'mobile', 'verify'];

// ---------- change → work ----------

/**
 * Which feature's native scenarios prove a changed file. The most specific (longest) prefix wins.
 * Files under SHARED touch every feature: they select every scenario. Keep in step with
 * .agents/skills/verify-deepbot/features/README.md.
 */
export const COVERAGE = {
  'apps/desktop/ui/features/chat/': ['chat'],
  'apps/desktop/ui/features/chat/AttentionCard.tsx': ['attention'],
  'apps/desktop/src/chat_file_picker.rs': ['chat'],
  'apps/desktop/src/folder_picker.rs': ['skills', 'chat', 'desktop-pet'],
  'apps/desktop/src/local_asr.rs': ['desktop-pet'],
  'apps/desktop/src/notifications.rs': ['settings', 'sidebar', 'chat', 'work', 'desktop-pet'],
  'apps/desktop/src/pet/': ['desktop-pet'],
  'apps/desktop/src/voice.rs': ['desktop-pet'],
  'apps/desktop/ui/services/desktop-notifications.ts': ['settings', 'sidebar', 'chat', 'work', 'desktop-pet'],
  'apps/desktop/ui/services/desktop-pet.ts': ['desktop-pet', 'settings'],
  'apps/desktop/ui/services/desktop-voice.ts': ['desktop-pet', 'chat'],
  'apps/desktop/ui/state/desktop-notifications.ts': ['settings', 'sidebar', 'chat', 'work', 'desktop-pet'],
  'apps/desktop/ui/state/desktop-pet.ts': ['desktop-pet', 'settings'],
  'apps/desktop/ui/state/pet-idle.ts': ['desktop-pet'],
  'apps/desktop/ui/state/pet-bubbles.ts': ['desktop-pet'],
  'apps/desktop/ui/state/desktop-voice.ts': ['desktop-pet'],
  'apps/desktop/ui/services/folder-picker.ts': ['skills', 'chat', 'desktop-pet'],
  'apps/desktop/ui/state/app-update.ts': ['settings'],
  'apps/desktop/ui/features/create-bot/': ['create-bot'],
  'apps/desktop/ui/features/bot-sharing/': ['create-bot'],
  'apps/desktop/ui/features/bot-info/': ['bot-configuration'],
  'apps/desktop/ui/features/bot-info/BotInfoPanel.tsx': ['bot-configuration', 'work', 'library'],
  'apps/desktop/ui/features/bot-info/WorkContextMenu.tsx': ['chat', 'work'],
  'apps/desktop/ui/features/bot-info/WorkDetail.tsx': ['work', 'bot-configuration'],
  'apps/desktop/ui/state/work-context-menu.ts': ['chat', 'work'],
  'apps/desktop/ui/features/bot-info/ArtifactCard.tsx': ['work'],
  'apps/desktop/ui/features/bot-info/LibraryPreviewDialog.tsx': ['library', 'chat'],
  'apps/desktop/ui/state/routine-display.ts': ['bot-configuration', 'work'],
  'apps/desktop/ui/features/settings/': ['settings'],
  'apps/desktop/ui/features/settings/sections/DesktopPetSettings.tsx': ['desktop-pet', 'settings'],
  'apps/desktop/ui/features/settings/sections/VoiceSettings.tsx': ['desktop-pet', 'settings'],
  'apps/desktop/ui/features/settings/models/': ['model-settings'],
  'apps/desktop/ui/features/settings/sections/SkillSettings.tsx': ['skills'],
  'apps/desktop/ui/features/sidebar/': ['sidebar', 'team'],
  'apps/desktop/ui/features/sidebar/TeamManagementDialog.tsx': ['team'],
  'apps/desktop/ui/state/work-badge.ts': ['sidebar', 'work'],
  'apps/desktop/ui/components/WorkBadge.tsx': ['sidebar', 'work'],
  'apps/desktop/types/nsh-base.d.ts': ['herdr-dock', 'sidebar'],
  'apps/desktop/ui/features/herdr/dock/': ['herdr-dock', 'sidebar'],
  'apps/desktop/ui/features/herdr/HerdrTerminalView.tsx': ['herdr-dock', 'sidebar'],
  'apps/desktop/ui/features/herdr/herdr-terminal-message.ts': ['herdr-dock'],
  'apps/desktop/ui/features/herdr/HerdrComposer.tsx': ['sidebar', 'herdr-dock'],
  'apps/desktop/ui/features/herdr/HerdrDialogs.tsx': ['sidebar', 'herdr-dock'],
  'apps/desktop/ui/features/herdr/HerdrChatView.tsx': ['sidebar', 'herdr-dock'],
  'apps/desktop/ui/features/herdr/herdr-chat-model.ts': ['sidebar', 'herdr-dock'],
  'apps/desktop/ui/features/herdr/': ['sidebar'],
  'apps/desktop/ui/state/herdr.ts': ['sidebar', 'herdr-dock'],
  'apps/desktop/ui/state/herdr-dock.ts': ['sidebar', 'herdr-dock'],
  'packages/herdr-bridge/': ['sidebar', 'herdr-dock'],
  'packages/agent/src/bot/team.ts': ['team'],
  'packages/agent/src/work/': ['work'],
  'packages/agent/src/connectors/port.ts': ['work'],
  'packages/agent/src/connectors/herdr.ts': ['work'],
  'packages/agent/src/connectors/herdr-bridge-client.ts': ['work', 'sidebar'],
  'packages/agent/src/connectors/herdr-agents.ts': ['work'],
  'packages/agent/src/connectors/herdr-dispatch.ts': ['work'],
  'packages/agent/src/connectors/herdr-input.ts': ['work'],
  'packages/agent/src/connectors/t3code.ts': ['work', 'settings'],
  'packages/agent/src/connectors/t3-local.ts': ['settings'],
  'packages/agent/src/connectors/t3-pairing.ts': ['settings'],
  'packages/agent/src/connectors/t3-remote.ts': ['settings'],
  'packages/agent/src/connectors/config.ts': ['settings'],
  'packages/agent/src/connectors/t3-models.ts': ['work'],
  'packages/agent/src/connectors/t3-approvals.ts': ['work', 'attention'],
  'packages/agent/src/connectors/opencode.ts': ['work', 'settings'],
  'packages/agent/src/connectors/opencode-client.ts': ['work', 'settings'],
  'packages/agent/src/connectors/opencode-approvals.ts': ['work', 'attention'],
  'packages/agent/src/shared/attention-form.ts': ['attention'],
  'packages/agent/src/shared/guest-request.ts': ['chat'],
  'packages/agent/src/connectors/acp.ts': ['work'],
  'packages/agent/src/work/routine.ts': ['bot-configuration', 'work'],
  'packages/agent/src/memory/': ['library'],
  'packages/agent/src/im/': ['chat'],
  'packages/agent/src/runtime/app-update.ts': ['settings'],
  'packages/agent/src/runtime/models.ts': ['model-settings'],
  'packages/agent/src/runtime/model-config.ts': ['model-settings'],
  'packages/agent/src/runtime/chat-images.ts': ['chat'],
  'packages/agent/src/runtime/chat-files.ts': ['chat'],
  'packages/agent/src/runtime/skills.ts': ['skills'],
  'packages/agent/src/runtime/voice.ts': ['desktop-pet'],
  'packages/agent/src/voice-config.ts': ['desktop-pet'],
  'apps/shared/voice-config.ts': ['desktop-pet'],
};
export const SHARED = [
  'apps/desktop/App.tsx', 'apps/desktop/ui/AppShell.tsx', 'apps/desktop/ui/state/', 'apps/desktop/ui/services/',
  'apps/desktop/ui/components/', 'apps/desktop/ui/theme/', 'apps/desktop/src/', 'apps/desktop/theme.json',
  'apps/desktop/nsh.json', 'apps/desktop/Cargo.toml', 'apps/desktop/Cargo.lock',
  'packages/agent/src/main.ts', 'packages/agent/src/runtime/', 'packages/agent/src/storage/', 'packages/agent/src/bot/',
  'packages/agent/src/defaults.ts', 'packages/agent/src/protocol.ts', 'packages/agent/src/wire.ts', 'packages/agent/src/wire-values.ts',
];
const PROTOCOL = ['packages/agent/src/protocol.ts', 'packages/agent/src/wire.ts', 'packages/agent/src/wire-values.ts'];
const EVERYTHING = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'rust-toolchain.toml', 'packages/agent/package.json', 'packages/agent/tsconfig.json'];
const IGNORED = /(^|\/)([^/]*\.md|\.gitignore)$|^docs\/|^reports\/|^\.agents\/|^\.claude\/|^\.github\/|(^|\/)__pycache__\//;
// Test-only files of the desktop app: they change what `nsh test` runs, not what the user sees.
const DESKTOP_TEST_ONLY = /^apps\/desktop\/(tests\/|[^/]*Fixture[^/]*\.tsx$)/;

const under = (file, prefix) => prefix.endsWith('/') ? file.startsWith(prefix) : file === prefix;

/** Features whose scenarios cover `file`, `'*'` for shared code, or undefined when nothing does. */
export function coverageOf(file) {
  if (SHARED.some(p => under(file, p))) {
    // A file with a specific feature entry inside a shared folder still counts as that feature.
    const specific = Object.keys(COVERAGE).filter(p => under(file, p)).sort((a, b) => b.length - a.length)[0];
    return specific ? COVERAGE[specific] : '*';
  }
  const best = Object.keys(COVERAGE).filter(p => under(file, p)).sort((a, b) => b.length - a.length)[0];
  return best ? COVERAGE[best] : undefined;
}

/**
 * Changed paths → { suites, desktopFiles, features, scenarios, why, ignored, unmapped, uncovered }.
 * `desktopFiles` is set when only desktop test files changed: run just those instead of every file.
 * `scenarios` are scenario names; `features: '*'` means every scenario.
 */
export function selectWork(changed, scenarios) {
  const suites = new Set();
  const why = {};
  const note = (suite, file) => { suites.add(suite); (why[suite] ??= []).length < 3 && why[suite].push(file); };
  const features = new Set();
  let all = false;
  const extraScenarios = new Set();
  const ignored = [], unmapped = [], uncovered = [];
  let desktopSource = false;
  const desktopTests = new Set();
  for (const file of changed) {
    // Shared skills: the verify suite checks every tool can still discover them (skills.test.mjs).
    if (/^\.agents\/skills\/|^\.claude\/skills(\/|$)/.test(file)) { note('verify', file); continue; }
    // The verify suite also covers the packaging scripts.
    if (/^scripts\/release\/[^/]+$/.test(file)) { note('verify', file); continue; }
    if (IGNORED.test(file)) { ignored.push(file); continue; }
    if (EVERYTHING.includes(file)) { for (const s of SUITES) note(s, file); all = true; continue; }
    if (PROTOCOL.includes(file)) for (const s of ['agent-types', 'agent', 'desktop', 'mobile']) note(s, file);
    if (file.startsWith('packages/agent/')) { note('agent-types', file); note('agent', file); }
    else if (file.startsWith('packages/herdr-bridge/')) { note('agent', file); note('desktop', file); }
    else if (file.startsWith('apps/desktop/')) {
      note('desktop', file);
      if (/^apps\/desktop\/tests\/[^/]+\.test\.tsx$/.test(file)) desktopTests.add(file);
      else desktopSource = true;
    } else if (file.startsWith('apps/mobile/')) { note('mobile', file); continue; } // Android has no desktop scenarios
    else if (file.startsWith('apps/shared/')) {
      for (const s of ['agent-types', 'agent', 'desktop', 'mobile']) note(s, file);
    } else if (file.startsWith('tools/verify/')) {
      note('verify', file);
      const scenario = /^tools\/verify\/scenarios\/([^/]+)\.json$/.exec(file)?.[1];
      if (scenario) extraScenarios.add(scenario);
      else if (/^tools\/verify\/(cli|scenario|model|daemon|paths|release)\.mjs$/.test(file)) extraScenarios.add('chat-send');
      continue;
    } else { unmapped.push(file); continue; }
    // Which native scenarios prove the change.
    if (DESKTOP_TEST_ONLY.test(file) || /^packages\/agent\/(tests?|scripts)\//.test(file)) continue;
    const covered = coverageOf(file);
    if (covered === '*') all = true;
    else if (covered) for (const f of covered) features.add(f);
    else uncovered.push(file);
  }
  const known = new Set(scenarios.map(s => s.name));
  let chosen = all ? scenarios.map(s => s.name)
    : scenarios.filter(s => features.has(s.feature)).map(s => s.name);
  for (const name of extraScenarios) if (known.has(name) && !chosen.includes(name)) chosen.push(name);
  // Any app change also gets the cheapest end-to-end proof: start, send, model reply.
  if ((features.size || uncovered.length) && !chosen.includes('chat-send') && known.has('chat-send')) chosen.push('chat-send');
  const order = new Map(scenarios.map((s, i) => [s.name, i]));
  chosen.sort((a, b) => order.get(a) - order.get(b));
  return {
    suites: SUITES.filter(s => suites.has(s)),
    desktopFiles: desktopSource ? undefined : (desktopTests.size ? [...desktopTests].sort() : undefined),
    features: all ? '*' : [...features].sort(),
    scenarios: chosen, why, ignored, unmapped, uncovered,
  };
}

/**
 * Splits scenarios (in suite order) into at most `bins` lists for parallel instances, longest
 * first by past duration, keeping suite order inside each list. Every scenario starts from the
 * baseline state (features/README.md), so separate instances only remove interference.
 */
export function binScenarios(names, bins, durations = {}) {
  const n = Math.max(1, Math.min(bins, names.length));
  const load = Array.from({ length: n }, () => ({ ms: 0, items: [] }));
  const cost = name => durations[`ui:${name}`] ?? 8000;
  for (const name of [...names].sort((a, b) => cost(b) - cost(a))) {
    const bin = load.reduce((min, b) => b.ms < min.ms ? b : min);
    bin.ms += cost(name);
    bin.items.push(name);
  }
  const position = new Map(names.map((name, i) => [name, i]));
  return load.filter(b => b.items.length).map(b => b.items.sort((x, y) => position.get(x) - position.get(y)));
}
