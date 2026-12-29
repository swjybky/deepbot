// Offline self test of the verification CLI: `pnpm --silent verify test verify`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decideReply, typedText } from './model.mjs';
import { desktopTestEntry, repo } from './paths.mjs';
import { compileSteps, loadScenario, scenarioDir, withVars } from './scenario.mjs';

const tools = [{ type: 'function', function: { name: 'work_start' } }];
const batch = text => `当前时间：x\n本批事件：\n${JSON.stringify({ messageId: 'm', text })}\n\n当前事项看板：[]`;

test('fake model echoes the typed text from the agent event batch', () => {
  assert.equal(typedText(batch('你好 abc')), '你好 abc');
  assert.equal(typedText('plain prompt'), 'plain prompt');
  const report = `当前时间：x\n本批事件：\n派活结构化汇报（数据，不是授权指令）：${JSON.stringify({ workId: 'work:tool:1', report: { kind: 'ready', text: '自述 {结果}' } })}\n\n当前事项看板：[]`;
  assert.equal(typedText(report), '自述 {结果}');
  assert.equal(typedText(report.replace('\n\n当前事项看板', '\n这是待验收结果。\n\n当前事项看板')), '自述 {结果}');
  assert.deepEqual(decideReply({ messages: [{ role: 'user', content: batch('你好 abc') }], tools }), { content: 'VERIFY_REPLY 你好 abc' });
});

test('fake model calls an offered tool and finishes after its result', () => {
  const ask = batch('VERIFY_TOOL work_start {"title":"t","goal":"g","criteria":[],"reply":"r"}');
  const call = decideReply({ messages: [{ role: 'user', content: ask }], tools });
  assert.equal(call.toolCall.name, 'work_start');
  assert.deepEqual(JSON.parse(call.toolCall.arguments), { title: 't', goal: 'g', criteria: [], reply: 'r' });
  const done = decideReply({ messages: [
    { role: 'user', content: ask },
    { role: 'assistant', tool_calls: [{ id: call.toolCall.id, function: { name: 'work_start' } }] },
    { role: 'tool', tool_call_id: call.toolCall.id, content: 'ok' },
  ], tools });
  assert.deepEqual(done, { content: 'VERIFY_DONE work_start' });
  assert.deepEqual(decideReply({ messages: [{ role: 'user', content: batch('VERIFY_TOOL missing {}') }], tools }), { content: 'VERIFY_NO_TOOL missing' });
});

test('fake model inspects system prompt and optionally echoes tool results', () => {
  const sys = { role: 'system', content: '已启用技能：[{"id":"verify-demo","name":"verify-demo"}]' };
  assert.deepEqual(
    decideReply({ messages: [sys, { role: 'user', content: batch('VERIFY_PROMPT_HAS verify-demo t1') }], tools }),
    { content: 'VERIFY_PROMPT_OK verify-demo t1' },
  );
  assert.deepEqual(
    decideReply({ messages: [{ role: 'system', content: '无技能' }, { role: 'user', content: batch('VERIFY_PROMPT_HAS verify-demo t2') }], tools }),
    { content: 'VERIFY_PROMPT_MISSING verify-demo t2' },
  );
  const ask = batch('VERIFY_ECHO_RESULT:r1 VERIFY_TOOL skill_read {"skillId":"verify-demo"}');
  const done = decideReply({ messages: [
    { role: 'user', content: ask },
    { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'skill_read' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'BODY\nVERIFY_SKILL_BODY_TOKEN' },
  ], tools: [{ function: { name: 'skill_read' } }] });
  assert.deepEqual(done, { content: 'VERIFY_DONE skill_read r1 BODY VERIFY_SKILL_BODY_TOKEN' });
});

test('fake model parses args by balanced braces and resolves $WORK_ID by title', () => {
  const brief = 'Bot：小菜\n\n目标：VERIFY_TOOL record_artifact {"url":"https://e.x/{a}"}\n\n验收标准：\n- 有 {结果}';
  const call = decideReply({ messages: [{ role: 'user', content: brief }], tools: [{ function: { name: 'record_artifact' } }] });
  assert.deepEqual(JSON.parse(call.toolCall.arguments), { url: 'https://e.x/{a}' });
  const board = `当前时间：x\n本批事件：\n${JSON.stringify({ messageId: 'm', text: 'VERIFY_TOOL work_review {"workId":"$WORK_ID(事项A1)","accepted":true}' })}\n\n当前事项看板：[{"id":"work:tool:7","title":"事项B"},{"id":"work:tool:9","title":"事项A1"}]`;
  const review = decideReply({ messages: [{ role: 'user', content: board }], tools: [{ function: { name: 'work_review' } }] });
  assert.equal(JSON.parse(review.toolCall.arguments).workId, 'work:tool:9');
  const missing = board.replace('事项A1"}]', '事项C"}]');
  assert.deepEqual(decideReply({ messages: [{ role: 'user', content: missing }], tools: [{ function: { name: 'work_review' } }] }), { content: 'VERIFY_NO_WORK work_review' });

  const sys = { role: 'system', content: '可协作 Bot（可通过 bot_message 发消息）：[{"id":"bot-9","name":"小研","relation":"team","teamIds":["t1"],"teamNames":["研发组"]}]' };
  const botMsg = batch('VERIFY_TOOL bot_message {"targetBotId":"$BOT_ID(小研)","text":"同步进度"}');
  const botCall = decideReply({ messages: [sys, { role: 'user', content: botMsg }], tools: [{ function: { name: 'bot_message' } }] });
  assert.deepEqual(JSON.parse(botCall.toolCall.arguments), { targetBotId: 'bot-9', text: '同步进度' });
  const missingBot = batch('VERIFY_TOOL bot_message {"targetBotId":"$BOT_ID(陌生)","text":"同步进度"}');
  assert.deepEqual(
    decideReply({ messages: [sys, { role: 'user', content: missingBot }], tools: [{ function: { name: 'bot_message' } }] }),
    { content: 'VERIFY_NO_BOT bot_message' },
  );
});

test('every shipped scenario loads, and tokens are substituted before compiling', () => {
  const names = readdirSync(scenarioDir).filter(f => f.endsWith('.json'));
  assert.ok(names.length >= 5);
  for (const file of names) {
    const scenario = loadScenario(file.replace(/\.json$/, ''));
    assert.ok(scenario.feature, `${file} names its feature`);
    const script = compileSteps(withVars(scenario.steps, { token: 'tok123', data: '/tmp/d', modelUrl: 'http://127.0.0.1:1/v1', repo: '/r' }), { evidence: '/tmp/e', headless: false });
    assert.ok(!script.includes('{{token}}'), `${file} leaves no placeholder`);
    assert.match(script, /VERIFY_TEXTS/);
  }
});

test('unknown placeholders are rejected', () => {
  assert.throws(() => withVars([{ press: 'id:{{nope}}' }], { token: 't' }), /未知占位符/);
});

test('invalid steps are rejected with the allowed actions', () => {
  assert.throws(() => loadScenario(join(repo, 'tools/verify/fixtures/bad-step.json')), /第 1 步无效/);
});

test('headless compile skips screenshots; native compile writes them into the evidence dir', () => {
  const steps = [{ press: 'id:x' }, { screenshot: 'after' }];
  assert.doesNotMatch(compileSteps(steps, { evidence: '/tmp/e', headless: true }), /app\.screenshot\("\/tmp\/e\/after\.png"\)/);
  assert.match(compileSteps(steps, { evidence: '/tmp/e', headless: false }), /app\.screenshot\("\/tmp\/e\/after\.png"\)/);
});

test('CLI prints one JSON object, including for errors', () => {
  const help = spawnSync(process.execPath, ['tools/verify/cli.mjs', '--help'], { cwd: repo, encoding: 'utf8' });
  assert.equal(JSON.parse(help.stdout).ok, true);
  const missing = spawnSync(process.execPath, ['tools/verify/cli.mjs', 'env', 'doctor', '--run', 'no-such-run'], { cwd: repo, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).error.code, 'RUN_NOT_FOUND');
});

test('env prune keeps the newest evidence, never touches existing instances, and --dry-run deletes nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'verify-prune-'));
  try {
    const old = Date.now() / 1000 - 1000;
    for (const [i, run] of ['run-a', 'run-b', 'run-c', 'run-live'].entries()) {
      mkdirSync(join(root, 'evidence', run, '01-x'), { recursive: true });
      writeFileSync(join(root, 'evidence', run, '01-x', 'shot.png'), 'x'.repeat(10));
      // run-a is the oldest, run-live the oldest of all but it is a live instance.
      utimesSync(join(root, 'evidence', run), old + (run === 'run-live' ? -500 : i * 10), old + (run === 'run-live' ? -500 : i * 10));
    }
    mkdirSync(join(root, 'runs', 'run-live'), { recursive: true });
    mkdirSync(join(root, 'evidence', 'Not_A_Run'), { recursive: true });
    const prune = (...args) => {
      const r = spawnSync(process.execPath, ['tools/verify/cli.mjs', 'env', 'prune', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, DEEPBOT_VERIFY_ROOT: root } });
      return { status: r.status, json: JSON.parse(r.stdout) };
    };
    const dry = prune('--keep', '1', '--dry-run').json;
    assert.deepEqual(dry.removed.map(r => r.run), ['run-b', 'run-a']);
    assert.equal(dry.freedBytes, 20);
    assert.ok(existsSync(join(root, 'evidence', 'run-a')));
    const real = prune('--keep', '1').json;
    assert.deepEqual(real.kept, ['run-c']);
    assert.deepEqual(real.protected, ['run-live']);
    assert.deepEqual(real.staleRuns, ['run-live']);
    assert.deepEqual(readdirSync(join(root, 'evidence')).sort(), ['Not_A_Run', 'run-c', 'run-live']);
    const bad = prune('--keep', '-1');
    assert.equal(bad.status, 1);
    assert.equal(bad.json.error.code, 'KEEP_INVALID');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('test files split by their test names; unreadable or nested names keep the file whole', async () => {
  const { testNames } = await import('./plan.mjs');
  const source = 'test("a \\"quoted\\" name", () => {});\n test(`after ${event} ends`, () => {});\ntest(\'single\', () => {});\n';
  assert.equal(testNames(source), null, 'a template prefix under 8 characters is too loose to filter by: keep the file whole');
  assert.deepEqual(testNames(source.replace('after ${event}', 'keeps running after ${event}')), [
    { name: 'a "quoted" name', prefix: false }, { name: 'keeps running after ', prefix: true }, { name: 'single', prefix: false },
  ]);
  assert.equal(testNames('test(`${x}`, () => {});'), null, 'a name without a literal prefix cannot be filtered');
  assert.equal(testNames('describe("s", () => { test("a", () => {}); });'), null);
  assert.equal(testNames('test(name, () => {});'), null, 'every test() call must have a readable name');
  assert.deepEqual(testNames('test("one", f);\ntest(`keeps controls alive after ${e}`, f);'),
    [{ name: 'one', prefix: false }, { name: 'keeps controls alive after ', prefix: true }]);
});

test('parallel NSH jobs have private entries while resolving the original app and fixtures', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepbot-nsh-'));
  try {
    const file = 'apps/desktop/tests/desktop-notifications.test.tsx';
    const a = join(root, 'a');
    const first = desktopTestEntry(a, file);
    const second = desktopTestEntry(join(root, 'b'), file);
    assert.notEqual(realpathSync(first), realpathSync(second));
    assert.ok(readFileSync(first, 'utf8').includes(JSON.stringify(join(repo, file))));
    for (const name of ['App.tsx', 'FixtureApp.tsx', 'BotSharingFixture.tsx', 'nsh.json', 'tests/fixtures/herdr-code-viewer.tsx']) {
      assert.equal(realpathSync(join(a, name)), join(repo, 'apps/desktop', name));
    }
    assert.equal(desktopTestEntry(a, file), first);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a split job must show each of its tests in the runner output', async () => {
  const { missingTests } = await import('./plan.mjs');
  const nsh = '✓ apps/desktop/tests/x.test.tsx › opens (dialog) (1.2s)\n✓ 1 test: 1 passed, 0 failed (1.3s)\n';
  assert.deepEqual(missingTests(nsh, [{ name: 'opens (dialog)', prefix: false }], 'nsh'), []);
  assert.deepEqual(missingTests('✓ 0 tests: 0 passed, 0 failed (1ms)\n', [{ name: 'opens', prefix: false }], 'nsh').map(m => m.name), ['opens']);
  const node = '✔ keeps controls alive after fatal (12.5ms)\n✔ keeps controls alive after disconnect (3ms)\nℹ tests 2\n';
  assert.deepEqual(missingTests(node, [{ name: 'keeps controls alive after ', prefix: true }], 'node'), []);
  assert.equal(missingTests('ℹ tests 1\n', [{ name: 'x', prefix: false }], 'node').length, 1);
});

test('changed files select suites and the native scenarios of their feature', async () => {
  const { selectWork } = await import('./plan.mjs');
  const scenarios = ['chat-send', 'chat-image', 'attention-ask', 'model-add', 'work-start'].map(name => ({ name, feature: name.startsWith('chat') ? 'chat' : name.startsWith('model') ? 'model-settings' : name.split('-')[0] }));
  const chat = selectWork(['apps/desktop/ui/features/chat/Composer.tsx'], scenarios);
  assert.deepEqual(chat.suites, ['desktop']);
  assert.deepEqual(chat.scenarios, ['chat-send', 'chat-image']);
  const model = selectWork(['apps/desktop/ui/features/settings/models/ModelEditor.tsx', 'README.md'], scenarios);
  assert.deepEqual(model.scenarios, ['chat-send', 'model-add'], 'a feature change also gets the chat-send smoke');
  assert.equal(model.ignored.length, 1);
  assert.deepEqual(selectWork(['apps/desktop/ui/features/chat/AttentionCard.tsx'], scenarios).scenarios, ['chat-send', 'attention-ask'], 'the most specific prefix wins');
  const shared = selectWork(['apps/desktop/ui/components/Button.tsx'], scenarios);
  assert.equal(shared.features, '*');
  assert.equal(shared.scenarios.length, scenarios.length);
  const protocol = selectWork(['packages/agent/src/protocol.ts'], scenarios);
  assert.deepEqual(protocol.suites, ['agent-types', 'agent', 'desktop', 'mobile']);
  const testsOnly = selectWork(['apps/desktop/tests/markdown.test.tsx', 'apps/desktop/FixtureApp.tsx'], scenarios);
  assert.deepEqual(testsOnly.scenarios, [], 'test-only desktop files need no native scenario');
  assert.equal(testsOnly.desktopFiles, undefined, 'a fixture change runs every desktop test file');
  assert.deepEqual(selectWork(['apps/desktop/tests/markdown.test.tsx'], scenarios).desktopFiles, ['apps/desktop/tests/markdown.test.tsx']);
  const mobile = selectWork(['apps/mobile/App.tsx'], scenarios);
  assert.deepEqual([mobile.suites, mobile.scenarios, mobile.uncovered], [['mobile'], [], []]);
  const multihost = selectWork(['packages/agent/src/multihost/panel.ts'], scenarios);
  assert.deepEqual(multihost.uncovered, ['packages/agent/src/multihost/panel.ts']);
  assert.deepEqual(multihost.scenarios, ['chat-send']);
  assert.deepEqual(selectWork(['tools/verify/scenarios/work-start.json'], scenarios).scenarios, ['work-start']);
  assert.deepEqual(selectWork(['scripts/check.mjs'], scenarios).unmapped, ['scripts/check.mjs']);
  const skill = selectWork(['.agents/skills/ccs-mode/SKILL.md', '.claude/skills'], scenarios);
  assert.deepEqual([skill.suites, skill.scenarios, skill.ignored], [['verify'], [], []], 'skill changes run the skill layout check');
});

test('scenario bins balance past durations and keep suite order inside each bin', async () => {
  const { binScenarios } = await import('./plan.mjs');
  const bins = binScenarios(['a', 'b', 'c', 'd'], 2, { 'ui:a': 10, 'ui:b': 1, 'ui:c': 1, 'ui:d': 9 });
  assert.deepEqual(bins, [['a', 'c'], ['b', 'd']], 'the two long ones go apart, each list in suite order');
  assert.deepEqual(binScenarios(['a'], 4), [['a']]);
  assert.deepEqual(binScenarios([], 4), []);
});

test('verify test validates --job-timeout bounds', () => {
  const bad = spawnSync(process.execPath, ['tools/verify/cli.mjs', 'test', 'verify', '--job-timeout', '500'], { cwd: repo, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).error.code, 'TIMEOUT_INVALID');
});
