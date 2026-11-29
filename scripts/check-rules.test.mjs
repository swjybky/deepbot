import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { runAndroidReleaseCheck } from './check-android-release.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(repo, 'scripts/check-rules.mjs');
const run = root => spawnSync(process.execPath, [script, ...(root ? [root] : [])], { encoding: 'utf8' });

test('the rules check passes on the repository', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /防错规则检查通过/);
});

test('the rules check catches each converted mistake when it comes back', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepbot-rules-'));
  try {
    for (const path of ['.lint', 'rules/README.md', 'apps/desktop/ui', 'apps/desktop/App.tsx', 'packages/agent/src', 'scripts/install-codex-acp.sh']) {
      cpSync(join(repo, path), join(root, path), { recursive: true });
    }
    // ERR-013: a new button imported straight from nsh/base, across lines.
    writeFileSync(join(root, 'apps/desktop/ui/components/Plain.tsx'), 'import {\n  View,\n  Button,\n} from "nsh/base";\nexport const Plain = () => <Button />;\n');
    // ERR-008: a second default data path outside data-directory.ts.
    mkdirSync(join(root, 'packages/agent/src/extra'), { recursive: true });
    cpSync(join(repo, '.lint/fixtures/data-dir-default.txt'), join(root, 'packages/agent/src/extra/cache.ts'));
    const config = join(root, '.lint/source.json');
    const value = JSON.parse(readFileSync(config, 'utf8'));
    value.rules.find(rule => rule.id === 'data-dir-default').allow = [{ file: 'packages/agent/src/extra/cache.ts' }];
    writeFileSync(config, JSON.stringify(value));
    // Remove a valid entry and add references to a missing rule and test.
    const doc = join(root, 'rules/README.md');
    writeFileSync(doc, readFileSync(doc, 'utf8').replace('`lint:nsh-base-button`', '') + '\n`lint:no-such-rule`、`test:no such regression`\n');

    const result = run(root);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /apps\/desktop\/ui\/components\/Plain\.tsx:1\s+\[nsh-base-button\]/);
    assert.match(result.stderr, /packages\/agent\/src\/extra\/cache\.ts:2\s+\[data-dir-default\]/);
    assert.match(result.stderr, /data-dir-default 使用了逐行豁免/);
    assert.match(result.stderr, /rules\/README\.md 没有登记 `lint:nsh-base-button`/);
    assert.match(result.stderr, /`lint:no-such-rule`，但 \.lint\/ 里没有这条规则/);
    assert.match(result.stderr, /`test:no such regression`，但测试文件里找不到/);
    assert.doesNotMatch(result.stderr, /^apps\/desktop\/ui\/components\/Pressable\.tsx:\d+\s+\[nsh-base-button\]/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('source boundaries catch the original patterns in code and leave literals alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepbot-source-boundaries-'));
  try {
    for (const path of ['.lint', 'rules/README.md', 'scripts/install-codex-acp.sh']) {
      cpSync(join(repo, path), join(root, path), { recursive: true });
    }
    const fixtures = [
      ['apps/desktop/ui/features/Leak.tsx', [
        'import { sendCommand } from "../services/agent";',
        'import { Storage } from "nsh";',
        'import { Agent } from "deepbot/native";',
        'let value: any = read();',
        'const result = value as never;',
        '/* eslint-disable-next-line rule */',
        'export const Card = () => <View>{/* @ts-ignore */}</View>;',
      ], ['desktop-wire-transport', 'desktop-local-json', 'desktop-agent-modules', 'ts-explicit-any', 'ts-never-cast', 'lint-suppression']],
      ['packages/agent/src/connectors/leak.ts', [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "fs";',
        'import { DatabaseSync } from "node:sqlite";',
        'const config = await app.ledger();',
        'const event = JSON.parse(line) as HostMessage;',
        'const response = await fetch(url);',
        'l.data.memories.push(item);',
      ], ['connector-child-process', 'connector-config-write', 'agent-private-storage', 'agent-entrypoint-ledger', 'protocol-cast', 'agent-http', 'bot-library-write']],
      ['apps/desktop/ui/features/chat/Bypass.tsx', [
        'import { Switch as RawSwitch } from "nsh/base";',
        'export { ModelSettings } from "../settings/sections/ModelSettings";',
        'import { connect } from "websocket";',
        'const send = globalThis.fetch;',
        'globalThis["fetch"](url);',
        'new WebSocket(url);',
        'function Card({ name }: Props) { return <View>{name}</View>; }',
        'const Row = (props: Props) => { const { title } = props.item; return <View>{title}</View>; };',
      ], ['desktop-base-controls', 'desktop-ui-imports', 'desktop-network', 'nsh-component-props']],
      ['apps/desktop/ui/components/Bypass.tsx', [
        'import { Sidebar } from "../features/sidebar/Sidebar";',
      ], ['desktop-ui-imports']],
      ['apps/desktop/ui/features/chat/Allowed.tsx', [
        'import { AlertDialog } from "nsh/base";',
        'import { TextField } from "../../components";',
        'import { command } from "../../state/runtime";',
        'import { MessageBubble } from "./MessageBubble";',
        'function Card(props: Props) {',
        '  return <View onLayout={({ bounds }) => measure(bounds)} onPress={() => {',
        '    const { id } = props.item; command({ type: "work.cancel", workId: id });',
        '  }}>{props.title}</View>;',
        '}',
      ], []],
      ['packages/agent/src/runtime/app.ts', [
        'import { openSessionStorage } from "../storage/session.ts";',
        'import { LedgerDoc } from "../work/ledger.ts";',
        'import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";',
      ], ['agent-private-storage']],
      ['packages/agent/src/storage/session.ts', [
        'import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";',
      ], []],
      ['packages/agent/src/bot/bypass.ts', [
        'import { LedgerDoc as Doc } from "../work/ledger.ts";',
        'const store = await import("../storage/session.ts");',
      ], ['agent-private-ledger']],
      ['tools/control/worker.mjs', ['const models = read("models.json");'], ['verify-model-snapshot']],
      ['tools/control/ambiguous.mjs', ['/** @type {any} */', 'const data = parse();'], ['ts-explicit-any']],
      ['scripts/work.sh', ['# shellcheck disable=SC2034'], ['script-lint-suppression']],
      ['apps/desktop/src/leak.rs', ['#[allow(dead_code)]', 'fn loose() {}'], ['rust-lint-suppression']],
      ['apps/mobile/ui/Leak.tsx', [
        'import { Button } from "nsh/base";',
        'let value: any = 1;',
        'const msg = parsed as HostMessage;',
        'function Card({ name }: Props) { return <View>{name}</View>; }',
        'export const Row = () => <Button />;',
      ], ['nsh-base-button', 'ts-explicit-any', 'protocol-cast', 'nsh-component-props']],
      ['packages/agent/src/fine.ts', [
        'import type { Child } from "node:child_process";',
        'const token = AbortSignal.any([a, b]);',
        'const sample = "// @ts-ignore";',
        'const text = "any";',
      ], []],
    ];
    for (const [file, code] of fixtures) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), code.join('\n') + '\n');
    }
    const result = run(root);
    assert.equal(result.status, 1);
    for (const [file, , expected] of fixtures) {
      const hits = result.stderr.split('\n').filter(line => line.startsWith(file + ':'));
      const ids = hits.map(line => /\[([\w-]+)\]/.exec(line)?.[1]);
      assert.deepEqual([...new Set(ids)].sort(), [...expected].sort(), result.stderr);
      if (file.endsWith('features/Leak.tsx')) assert.equal(ids.filter(id => id === 'lint-suppression').length, 2, result.stderr);
      if (file.endsWith('/chat/Bypass.tsx')) {
        assert.equal(ids.filter(id => id === 'desktop-network').length, 4, result.stderr);
        assert.equal(ids.filter(id => id === 'nsh-component-props').length, 2, result.stderr);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const copiesScript = join(repo, 'scripts/check-source-copies.mjs');
const copiesRun = (...args) => spawnSync(process.execPath, [copiesScript, ...args], { encoding: 'utf8' });

test('source copies check rejects extra worktrees and repository copies', () => {
  assert.equal(copiesRun().status, 0);
  const root = mkdtempSync(join(tmpdir(), 'deepbot-copies-'));
  try {
    mkdirSync(join(root, '.git/worktrees/sidebar-fix'), { recursive: true });
    writeFileSync(join(root, '.git/worktrees/sidebar-fix/gitdir'), '/tmp/sidebar-fix/.git\n');
    for (const file of ['apps/desktop/App.tsx', 'packages/agent/package.json']) {
      mkdirSync(dirname(join(root, 'dist/local-1/project', file)), { recursive: true });
      writeFileSync(join(root, 'dist/local-1/project', file), '');
    }
    mkdirSync(join(root, 'test/mobile/final'), { recursive: true });
    writeFileSync(join(root, 'test/mobile/final/.git'), 'gitdir: /elsewhere\n');
    mkdirSync(join(root, 'apps/desktop'), { recursive: true });
    writeFileSync(join(root, 'apps/desktop/App.tsx'), '');

    const result = copiesRun(root);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /^\/tmp\/sidebar-fix\s+\[source-copies\] git 登记了附加工作树 sidebar-fix/m);
    assert.match(result.stderr, /^dist\/local-1\/project\s+\[source-copies\]/m);
    assert.match(result.stderr, /^test\/mobile\/final\s+\[source-copies\]/m);
    assert.doesNotMatch(result.stderr, /^apps\//m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('source copies check lists evidence patches missing from the working tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepbot-patches-'));
  try {
    const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q');
    writeFileSync(join(root, 'a.txt'), 'one\n');
    writeFileSync(join(root, 'b.txt'), 'one\n');
    mkdirSync(join(root, 'test/run/artifacts'), { recursive: true });
    const patch = name => `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-one\n+two\n`;
    writeFileSync(join(root, 'test/run/artifacts/fix.patch'), patch('a.txt') + patch('b.txt'));
    writeFileSync(join(root, 'b.txt'), 'two\n');

    const pending = copiesRun(root, '--patches');
    assert.equal(pending.status, 1, pending.stdout);
    assert.match(pending.stderr, /test\/run\/artifacts\/fix\.patch\n\s+仍可直接应用：a\.txt\n/);

    writeFileSync(join(root, 'a.txt'), 'two\n');
    assert.equal(copiesRun(root, '--patches').status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('source copies check flags conflicted evidence patches until explicitly resolved', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepbot-patch-conflict-'));
  try {
    const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q');
    writeFileSync(join(root, 'app.tsx'), 'line1\nold\nline3\n');
    mkdirSync(join(root, 'test/mobile/artifacts'), { recursive: true });
    mkdirSync(join(root, 'test/mobile/report'), { recursive: true });
    const patchContent = '--- a/app.tsx\n+++ b/app.tsx\n@@ -1,3 +1,3 @@\n line1\n-old\n+style\n line3\n';
    const patchPath = join(root, 'test/mobile/artifacts/style.patch');
    writeFileSync(patchPath, patchContent);
    const evidencePath = join(root, 'test/mobile/report/verify.md');
    writeFileSync(evidencePath, '# evidence\n');
    // Diverge the target file so both forward and reverse `git apply --check` fail.
    writeFileSync(join(root, 'app.tsx'), 'changed1\ndiverged\nchanged3\n');

    const conflicted = copiesRun(root, '--patches');
    assert.equal(conflicted.status, 1, conflicted.stdout);
    assert.match(conflicted.stderr, /冲突未核销：app\.tsx/);

    const resolutionPath = join(root, 'test/patches-resolution.json');
    const sha = createHash('sha256').update(patchContent).digest('hex');
    // Invalid resolution (wrong sha & missing owner) is rejected.
    writeFileSync(resolutionPath, JSON.stringify({
      resolutions: [{
        patch: 'test/mobile/artifacts/style.patch',
        patchSha256: '0'.repeat(64),
        status: 'merged-with-divergence',
        owner: '',
        rationale: 'merged',
        evidence: 'test/mobile/report/verify.md',
        files: ['app.tsx'],
      }],
    }));
    const invalid = copiesRun(root, '--patches');
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /核销无效：patchSha256 不匹配/);

    // Missing verify on merged-with-divergence is rejected.
    writeFileSync(resolutionPath, JSON.stringify({
      resolutions: [{
        patch: 'test/mobile/artifacts/style.patch',
        patchSha256: sha,
        status: 'merged-with-divergence',
        owner: 'mobile-team',
        rationale: '已手工合入并与后续增量融合',
        evidence: 'test/mobile/report/verify.md',
        files: ['app.tsx'],
      }],
    }));
    const noVerify = copiesRun(root, '--patches');
    assert.equal(noVerify.status, 1);
    assert.match(noVerify.stderr, /缺少行为验证断言 verify/);

    // Valid resolution with behavioral verify passes.
    writeFileSync(resolutionPath, JSON.stringify({
      resolutions: [{
        patch: 'test/mobile/artifacts/style.patch',
        patchSha256: sha,
        status: 'merged-with-divergence',
        owner: 'mobile-team',
        rationale: '已手工合入并与后续增量融合',
        evidence: 'test/mobile/report/verify.md',
        files: ['app.tsx'],
        verify: [{ kind: 'file-contains', file: 'app.tsx', substring: 'diverged' }],
      }],
    }));
    const resolved = copiesRun(root, '--patches');
    assert.equal(resolved.status, 0, resolved.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('source copies check enforces verify assertions, test-fixture-only scope, pending-followup strictness, and external patch scanning', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepbot-patch-strict-'));
  const extraDir = mkdtempSync(join(tmpdir(), 'deepbot-extra-archive-'));
  try {
    const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q');
    mkdirSync(join(root, 'apps/desktop/ui/features/sidebar'), { recursive: true });
    mkdirSync(join(root, 'apps/mobile/android-host'), { recursive: true });
    mkdirSync(join(root, 'tools/control'), { recursive: true });
    mkdirSync(join(root, 'test/sidebar/artifacts'), { recursive: true });
    mkdirSync(join(root, 'test/reports'), { recursive: true });
    writeFileSync(join(root, 'test/reports/ev.md'), '# ok\n');
    writeFileSync(join(root, 'apps/desktop/ui/features/sidebar/Sidebar.tsx'), 'export const s = 1;\n');
    writeFileSync(join(root, 'apps/mobile/android-host/AndroidManifest.xml'),
      '<manifest><activity android:name=".MainActivity" android:configChanges="keyboardHidden|orientation|screenSize|uiMode"/></manifest>\n');
    writeFileSync(join(root, 'tools/control/worker.mjs'), 'export const w = 2;\n');

    const pinPatch = '--- a/apps/desktop/ui/features/sidebar/Sidebar.tsx\n+++ b/apps/desktop/ui/features/sidebar/Sidebar.tsx\n@@ -1 +1 @@\n-export const s = 0;\n+export const s = 2;\n';
    const fixturePatch = '--- a/tools/control/worker.mjs\n+++ b/tools/control/worker.mjs\n@@ -1 +1 @@\n-export const w = 1;\n+export const w = 9;\n';
    const manifestPatch = '--- a/apps/mobile/android-host/AndroidManifest.xml\n+++ b/apps/mobile/android-host/AndroidManifest.xml\n@@ -1 +1 @@\n-old\n+new\n';
    writeFileSync(join(root, 'test/sidebar/artifacts/pin.patch'), pinPatch);
    writeFileSync(join(root, 'test/sidebar/artifacts/fixture.patch'), fixturePatch);
    writeFileSync(join(root, 'test/sidebar/artifacts/manifest.patch'), manifestPatch);

    const sha = text => createHash('sha256').update(text).digest('hex');
    const writeRes = (resolutions, externalPatches = []) => writeFileSync(
      join(root, 'test/patches-resolution.json'),
      JSON.stringify({ resolutions, externalPatches }, null, 2),
    );

    // 1. Failing android-config-changes verify blocks superseded resolution.
    writeRes([
      {
        patch: 'test/sidebar/artifacts/manifest.patch',
        patchSha256: sha(manifestPatch),
        status: 'superseded',
        owner: 'qa',
        rationale: 'merged',
        evidence: 'test/reports/ev.md',
        files: ['apps/mobile/android-host/AndroidManifest.xml'],
        verify: [{ kind: 'android-config-changes', file: 'apps/mobile/android-host/AndroidManifest.xml', flags: ['density', 'fontScale'] }],
      },
      {
        patch: 'test/sidebar/artifacts/fixture.patch',
        patchSha256: sha(fixturePatch),
        status: 'test-fixture-only',
        owner: 'qa',
        rationale: 'fixture only',
        evidence: 'test/reports/ev.md',
        files: ['tools/control/worker.mjs'],
      },
    ]);
    const badCfg = copiesRun(root, '--patches');
    assert.equal(badCfg.status, 1);
    assert.match(badCfg.stderr, /android-config-changes.*丢失 density\|fontScale/);

    // 2. test-fixture-only rejects product files.
    writeRes([
      {
        patch: 'test/sidebar/artifacts/manifest.patch',
        patchSha256: sha(manifestPatch),
        status: 'test-fixture-only',
        owner: 'qa',
        rationale: 'invalid',
        evidence: 'test/reports/ev.md',
        files: ['apps/mobile/android-host/AndroidManifest.xml'],
      },
    ]);
    const badFixture = copiesRun(root, '--patches');
    assert.equal(badFixture.status, 1);
    assert.match(badFixture.stderr, /test-fixture-only 禁止包含产品源码文件/);

    // 3. Fix manifest and test pending-followup under default vs --strict-scope mobile vs --strict-release.
    writeFileSync(join(root, 'apps/mobile/android-host/AndroidManifest.xml'),
      '<manifest><activity android:name=".MainActivity" android:configChanges="keyboard|keyboardHidden|navigation|orientation|screenSize|smallestScreenSize|screenLayout|density|fontScale|uiMode"/></manifest>\n');
    writeRes([
      {
        patch: 'test/sidebar/artifacts/manifest.patch',
        patchSha256: sha(manifestPatch),
        status: 'superseded',
        owner: 'qa',
        rationale: 'merged',
        evidence: 'test/reports/ev.md',
        files: ['apps/mobile/android-host/AndroidManifest.xml'],
        verify: [{ kind: 'android-config-changes', file: 'apps/mobile/android-host/AndroidManifest.xml', flags: ['density', 'fontScale'] }],
      },
      {
        patch: 'test/sidebar/artifacts/fixture.patch',
        patchSha256: sha(fixturePatch),
        status: 'test-fixture-only',
        owner: 'qa',
        rationale: 'fixture only',
        evidence: 'test/reports/ev.md',
        files: ['tools/control/worker.mjs'],
      },
      {
        patch: 'test/sidebar/artifacts/pin.patch',
        patchSha256: sha(pinPatch),
        status: 'pending-followup',
        followupScope: 'desktop-sidebar',
        owner: 'sidebar-team',
        rationale: 'deferred desktop interaction',
        evidence: 'test/reports/ev.md',
        files: ['apps/desktop/ui/features/sidebar/Sidebar.tsx'],
      },
    ]);
    assert.equal(copiesRun(root, '--patches').status, 0);
    assert.equal(copiesRun(root, '--patches', '--strict-scope', 'mobile').status, 0);
    const strictFail = copiesRun(root, '--patches', '--strict-release');
    assert.equal(strictFail.status, 1);
    assert.match(strictFail.stderr, /严格发布模式阻断未合入主工作树的 pending-followup/);

    // 4. --extra-dir flags unregistered external patches and external source copies.
    const extPatch = '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n';
    writeFileSync(join(extraDir, 'relay-extra.patch'), extPatch);
    const missingExt = copiesRun(root, '--patches', '--extra-dir', extraDir);
    assert.equal(missingExt.status, 1);
    assert.match(missingExt.stderr, /外部目录发现未登记到 externalPatches 的历史补丁/);

    writeRes([
      {
        patch: 'test/sidebar/artifacts/manifest.patch',
        patchSha256: sha(manifestPatch),
        status: 'superseded',
        owner: 'qa',
        rationale: 'merged',
        evidence: 'test/reports/ev.md',
        files: ['apps/mobile/android-host/AndroidManifest.xml'],
        verify: [{ kind: 'android-config-changes', file: 'apps/mobile/android-host/AndroidManifest.xml', flags: ['density', 'fontScale'] }],
      },
      {
        patch: 'test/sidebar/artifacts/fixture.patch',
        patchSha256: sha(fixturePatch),
        status: 'test-fixture-only',
        owner: 'qa',
        rationale: 'fixture only',
        evidence: 'test/reports/ev.md',
        files: ['tools/control/worker.mjs'],
      },
      {
        patch: 'test/sidebar/artifacts/pin.patch',
        patchSha256: sha(pinPatch),
        status: 'pending-followup',
        followupScope: 'desktop-sidebar',
        owner: 'sidebar-team',
        rationale: 'deferred desktop interaction',
        evidence: 'test/reports/ev.md',
        files: ['apps/desktop/ui/features/sidebar/Sidebar.tsx'],
      },
    ], [{
      id: 'relay-extra.patch',
      relativePath: 'relay-extra.patch',
      patchSha256: sha(extPatch),
      status: 'merged-with-divergence',
      owner: 'relay-team',
      rationale: 'merged',
      evidence: 'test/reports/ev.md',
      files: ['tools/control/worker.mjs'],
      verify: [{ kind: 'file-contains', file: 'tools/control/worker.mjs', substring: 'export const w = 2' }],
    }]);
    assert.equal(copiesRun(root, '--patches', '--extra-dir', extraDir).status, 0);

    mkdirSync(join(extraDir, 'frozen/source/.git'), { recursive: true });
    const extCopy = copiesRun(root, '--extra-dir', extraDir);
    assert.equal(extCopy.status, 1);
    assert.match(extCopy.stderr, /外部目录存在源码副本/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(extraDir, { recursive: true, force: true });
  }
});

function buildStoredZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const content = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = crc32(content) >>> 0;
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(content.length, 18);
    lfh.writeUInt32LE(content.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, content);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(content.length, 20);
    cdh.writeUInt32LE(content.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);
    offset += 30 + nameBuf.length + content.length;
  }
  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

function buildTestAxml({
  packageName,
  versionCode,
  versionName,
  minSdkVersion = 28,
  targetSdkVersion = 35,
  permissions = ['android.permission.INTERNET'],
  allowBackup = false,
  extractNativeLibs = false,
  networkSecurityConfig = true,
  activityName = '.MainActivity',
  activityExported = true,
  configChangesMask = 0x40001ff0,
  windowSoftInputMode = 0x10,
}) {
  const strings = [
    'name', 'exported', 'configChanges', 'minSdkVersion', 'versionCode',
    'versionName', 'windowSoftInputMode', 'targetSdkVersion', 'allowBackup',
    'extractNativeLibs', 'networkSecurityConfig', 'package',
    'manifest', 'uses-sdk', 'uses-permission', 'application', 'activity',
  ];
  const strMap = new Map(strings.map((s, i) => [s, i]));
  const strIdx = s => {
    if (!strMap.has(s)) {
      strMap.set(s, strings.length);
      strings.push(s);
    }
    return strMap.get(s);
  };
  strIdx(packageName);
  strIdx(versionName);
  strIdx(activityName);
  for (const p of permissions) strIdx(p);

  const encodedStrings = strings.map(str => {
    const body = Buffer.from(str, 'utf8');
    return Buffer.concat([Buffer.from([str.length, body.length]), body, Buffer.from([0])]);
  });
  let offset = 0;
  const offsets = encodedStrings.map(item => {
    const cur = offset;
    offset += item.length;
    return cur;
  });
  const poolData = Buffer.concat(encodedStrings);
  const poolPad = (4 - (poolData.length % 4)) % 4;
  const hdrSize = 28;
  const stringsStart = hdrSize + strings.length * 4;
  const poolSize = stringsStart + poolData.length + poolPad;
  const pool = Buffer.alloc(poolSize);
  pool.writeUInt16LE(0x0001, 0);
  pool.writeUInt16LE(hdrSize, 2);
  pool.writeUInt32LE(poolSize, 4);
  pool.writeUInt32LE(strings.length, 8);
  pool.writeUInt32LE(0x100, 16);
  pool.writeUInt32LE(stringsStart, 20);
  offsets.forEach((off, i) => pool.writeUInt32LE(off, hdrSize + i * 4));
  poolData.copy(pool, stringsStart);

  const resIdOrder = [
    0x01010003, 0x01010010, 0x0101001f, 0x0101020c, 0x0101021b,
    0x0101021c, 0x0101022b, 0x01010270, 0x01010280, 0x010104ea,
    0x01010527,
  ];
  const resMap = Buffer.alloc(8 + resIdOrder.length * 4);
  resMap.writeUInt16LE(0x0180, 0);
  resMap.writeUInt16LE(8, 2);
  resMap.writeUInt32LE(resMap.length, 4);
  resIdOrder.forEach((id, idx) => resMap.writeUInt32LE(id, 8 + idx * 4));

  const makeElem = (tag, attrs) => {
    const elemSize = 16 + 20 + attrs.length * 20;
    const elem = Buffer.alloc(elemSize);
    elem.writeUInt16LE(0x0102, 0);
    elem.writeUInt16LE(16, 2);
    elem.writeUInt32LE(elemSize, 4);
    elem.writeInt32LE(-1, 16);
    elem.writeInt32LE(strIdx(tag), 20);
    elem.writeUInt16LE(20, 24);
    elem.writeUInt16LE(20, 26);
    elem.writeUInt16LE(attrs.length, 28);
    attrs.forEach(([attrName, rawVal, valType, valData], i) => {
      const aOff = 36 + i * 20;
      elem.writeInt32LE(-1, aOff);
      elem.writeInt32LE(strIdx(attrName), aOff + 4);
      elem.writeInt32LE(rawVal, aOff + 8);
      elem.writeUInt16LE(8, aOff + 12);
      elem[aOff + 15] = valType;
      elem.writeUInt32LE(valData >>> 0, aOff + 16);
    });
    return elem;
  };

  const elements = [
    makeElem('manifest', [
      ['package', strIdx(packageName), 0x03, strIdx(packageName)],
      ['versionCode', -1, 0x10, versionCode],
      ['versionName', strIdx(versionName), 0x03, strIdx(versionName)],
    ]),
    makeElem('uses-sdk', [
      ['minSdkVersion', -1, 0x10, minSdkVersion],
      ['targetSdkVersion', -1, 0x10, targetSdkVersion],
    ]),
    ...permissions.map(p => makeElem('uses-permission', [['name', strIdx(p), 0x03, strIdx(p)]])),
    makeElem('application', [
      ['allowBackup', -1, 0x12, allowBackup ? 1 : 0],
      ['extractNativeLibs', -1, 0x12, extractNativeLibs ? 1 : 0],
      ...(networkSecurityConfig ? [['networkSecurityConfig', -1, 0x01, 0x7f020000]] : []),
    ]),
    makeElem('activity', [
      ['name', strIdx(activityName), 0x03, strIdx(activityName)],
      ['exported', -1, 0x12, activityExported ? 1 : 0],
      ['configChanges', -1, 0x11, configChangesMask >>> 0],
      ['windowSoftInputMode', -1, 0x11, windowSoftInputMode >>> 0],
    ]),
  ];

  const body = Buffer.concat([pool, resMap, ...elements]);
  const rootHeader = Buffer.alloc(8);
  rootHeader.writeUInt16LE(0x0003, 0);
  rootHeader.writeUInt16LE(8, 2);
  rootHeader.writeUInt32LE(8 + body.length, 4);
  return Buffer.concat([rootHeader, body]);
}

test('android release precheck catches version inversion, dropped baseline entries, and UI style regressions', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepbot-android-precheck-'));
  try {
    const baselineApk = join(root, 'baseline.apk');
    const regressedApk = join(root, 'regressed.apk');
    const validApk = join(root, 'valid.apk');
    const allowJson = join(root, 'allow.json');
    const baselineTokens = [
      'mobile-account', 'mobile-pinned', 'mobile-chat-config', 'mobile-chat-activity',
      'mobile-activity-list', 'mobile-reply-progress', 'linear-gradient', 'shadow-float',
    ].join('\n');
    writeFileSync(baselineApk, buildStoredZip([
      ['AndroidManifest.xml', buildTestAxml({ packageName: 'app.deepbot.mobile', versionCode: 8, versionName: '1.2.1-style.3' })],
      ['assets/nsh/bundle.nshc', baselineTokens],
      ['classes.dex', 'MainActivity'],
    ]));

    // 1. Regressed candidate APK (dropped entries + missing gradient).
    writeFileSync(regressedApk, buildStoredZip([
      ['AndroidManifest.xml', buildTestAxml({ packageName: 'app.deepbot.mobile', versionCode: 9, versionName: '1.3.0' })],
      ['assets/nsh/bundle.nshc', 'mobile-account\nmobile-pinned-bots\nmobile-message-menu'],
      ['classes.dex', 'applyEdgeToEdge'],
    ]));
    const regressed = runAndroidReleaseCheck({ baseline: baselineApk, candidate: regressedApk, noProvenance: true, noRepo: true, noRegistry: true });
    assert.equal(regressed.ok, false);
    assert.ok(regressed.missingTestIds.includes('mobile-chat-config'));
    assert.ok(regressed.missingTestIds.includes('mobile-chat-activity'));
    assert.ok(regressed.missingFeatures.some(f => f.includes('linear-gradient')));

    // 2. Working tree check catches versionCode inversion + border-b / bg-card pinned regressions.
    const repoDir = join(root, 'repo');
    mkdirSync(join(repoDir, 'apps/mobile/android-host/java/app/deepbot/mobile'), { recursive: true });
    mkdirSync(join(repoDir, 'apps/mobile/ui'), { recursive: true });
    writeFileSync(join(repoDir, 'apps/mobile/android-host/AndroidManifest.xml'), '<manifest package="app.deepbot.mobile" android:versionCode="3" android:versionName="1.2.0"></manifest>');
    writeFileSync(join(repoDir, 'apps/mobile/nsh.json'), JSON.stringify({ version: '1.2.0', build: 3 }));
    writeFileSync(join(repoDir, 'apps/mobile/App.tsx'), `
      function fade() { return "linear-gradient(to bottom, #FBFBFA, #FBFBFA00)"; }
      <View class="border-b border-edge" testID="mobile-pinned-bots">
        <Pressable class="border border-edge bg-card" testID={\`mobile-pinned-bot-\${b().id}\`} onPress={() => m.chat(b())}/>
      </View>
      <Each of={others()}/>
      <View testID="mobile-account"/><View testID="mobile-chat-config"/><View testID="mobile-chat-activity"/>
      <View testID="mobile-activity-list"/><View testID="mobile-reply-progress" class="shadow-float"/>
    `);
    const badTree = runAndroidReleaseCheck({ baseline: baselineApk, repo: repoDir, noRegistry: true });
    assert.equal(badTree.ok, false);
    assert.ok(badTree.errors.some(e => e.includes('versionCode 倒挂')), badTree.errors.join('\n'));
    assert.ok(badTree.errors.some(e => e.includes('border-b')), badTree.errors.join('\n'));
    assert.ok(badTree.errors.some(e => e.includes('bg-card')), badTree.errors.join('\n'));
    assert.ok(badTree.errors.some(e => e.includes('box-none')), badTree.errors.join('\n'));

    // 3. Valid APK + replacement allowance passes.
    writeFileSync(allowJson, JSON.stringify({
      removed: {
        'mobile-pinned': { replacement: 'mobile-pinned-bots', rationale: '置顶容器 testID 重命名为 mobile-pinned-bots' },
      },
    }));
    writeFileSync(validApk, buildStoredZip([
      ['AndroidManifest.xml', buildTestAxml({ packageName: 'app.deepbot.mobile', versionCode: 9, versionName: '1.3.0' })],
      ['assets/nsh/bundle.nshc', baselineTokens.replace('mobile-pinned', 'mobile-pinned-bots') + '\nmobile-message-menu\nmobile-file-view'],
      ['classes.dex', 'applyEdgeToEdge'],
    ]));
    const passed = runAndroidReleaseCheck({ baseline: baselineApk, candidate: validApk, allowRemoved: allowJson, noProvenance: true, noRepo: true, noRegistry: true });
    assert.equal(passed.ok, true, passed.errors.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('android release gate enforces trusted registry, configChanges bitmask, UTF-16LE forbidden text, resource hashes, FileViewer contract, and provenance', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepbot-android-gate-'));
  try {
    const sha = buf => createHash('sha256').update(buf).digest('hex');
    const repoDir = join(root, 'repo');
    const resPaths = [
      'res/drawable-anydpi-v26/deepbot.xml',
      'res/drawable/deepbot.png',
      'res/drawable/deepbot_background.xml',
      'res/drawable/deepbot_foreground.xml',
      'res/drawable/deepbot_monochrome.xml',
      'res/xml/network_security.xml',
    ];
    mkdirSync(join(repoDir, 'apps/mobile/android-host/java/app/deepbot/mobile'), { recursive: true });
    mkdirSync(join(repoDir, 'apps/mobile/ui'), { recursive: true });
    mkdirSync(join(repoDir, 'apps/desktop/ui/components'), { recursive: true });
    for (const r of resPaths) {
      const target = join(repoDir, 'apps/mobile/android-host', r);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `good:${r}`);
    }

    const fullCcFlags = [
      'keyboard', 'keyboardHidden', 'navigation', 'orientation',
      'screenSize', 'smallestScreenSize', 'screenLayout', 'density', 'fontScale', 'uiMode',
    ];
    writeFileSync(join(repoDir, 'apps/mobile/android-host/AndroidManifest.xml'), `<manifest package="app.deepbot.mobile" android:versionCode="10" android:versionName="1.3.1">
  <uses-sdk android:minSdkVersion="28" android:targetSdkVersion="35"/>
  <uses-permission android:name="android.permission.INTERNET"/>
  <application android:allowBackup="false" android:extractNativeLibs="false" android:networkSecurityConfig="@xml/network_security">
    <activity android:name=".MainActivity" android:exported="true" android:windowSoftInputMode="adjustResize" android:configChanges="${fullCcFlags.join('|')}"/>
  </application>
</manifest>`);
    const caps = { clipboard: true, picker: true, host: ['vault.read'] };
    const appJsonObj = { id: 'app.deepbot.mobile', version: '1.3.1', build: 10 };
    writeFileSync(join(repoDir, 'apps/mobile/nsh.json'), JSON.stringify({ ...appJsonObj, capabilities: caps }));
    const goodBundleTokens = [
      'mobile-account', 'mobile-pinned-bots', 'mobile-chat-config', 'mobile-chat-activity',
      'mobile-activity-list', 'mobile-reply-progress', 'mobile-thinking-dot', 'mobile-sending-dot',
      'mobile-message-menu', 'mobile-file-view', 'mobile-attention-', 'linear-gradient', 'shadow-float',
      '正在思考',
    ].join('\n');
    writeFileSync(join(repoDir, 'apps/mobile/App.tsx'), `
      function fade() { return "linear-gradient(to bottom, #FBFBFA, #FBFBFA00)"; }
      import { PulsingDots } from "../desktop/ui/components/PulsingDots";
      <View style={{ pointerEvents: "box-none" }}>
        <View testID="mobile-pinned-bots"><Each of={pinned()}><Pressable testID={\`mobile-pinned-bot-\${b().id}\`} /></Each></View>
        <Each of={others()}/>
        <PulsingDots testID="mobile-sending-dot" />
        <PeerPanel scope="s" tab="t" online={true} reader={r} openFile={f} />
        <FileViewer identity="1" start={fn} markdownImageSource={src} />
        ${goodBundleTokens.split('\n').map(id => `<View testID="${id}"/>`).join('')}
      </View>
    `);
    writeFileSync(join(repoDir, 'apps/mobile/ui/ReplyProgress.tsx'), 'export function ReplyProgress() { return <View accessibilityLabel="正在思考"><PulsingDots testID="mobile-thinking-dot" /></View>; }\n');
    writeFileSync(join(repoDir, 'apps/mobile/android-host/java/app/deepbot/mobile/MainActivity.java'), 'class MainActivity { String c = "vault.read"; String e = "applyEdgeToEdge"; String r = "RejectedExecutionException"; }\n');
    writeFileSync(join(repoDir, 'apps/desktop/ui/components/FileViewer.tsx'), 'export function FileViewer(p) { return <MarkdownImage source={p.markdownImageSource} />; }\n');
    writeFileSync(join(repoDir, 'apps/desktop/ui/components/PeerPanel.tsx'), 'export function PeerPanel(p) { return null; }\n');

    const bundleBuf = Buffer.from(goodBundleTokens, 'utf8');
    const appJsonBuf = Buffer.from(JSON.stringify(appJsonObj), 'utf8');
    const capBuf = Buffer.from(JSON.stringify(caps), 'utf8');
    const manifestAxml = buildTestAxml({ packageName: 'app.deepbot.mobile', versionCode: 10, versionName: '1.3.1' });
    const dexBuf = Buffer.from('applyEdgeToEdge\nRejectedExecutionException\nvault.read\n', 'utf8');
    const goodResEntries = resPaths.map(r => [r, Buffer.from(`good:${r}`, 'utf8')]);

    // Reference build dir for deterministic provenance tests.
    const refDir = join(root, 'ref-build');
    mkdirSync(join(refDir, 'bundle'), { recursive: true });
    mkdirSync(join(refDir, 'dex'), { recursive: true });
    writeFileSync(join(refDir, 'bundle/bundle.nshc'), bundleBuf);
    writeFileSync(join(refDir, 'bundle/app.json'), appJsonBuf);
    writeFileSync(join(refDir, 'bundle/capabilities.json'), capBuf);
    writeFileSync(join(refDir, 'dex/classes.dex'), dexBuf);
    writeFileSync(join(refDir, 'base.apk'), buildStoredZip([['AndroidManifest.xml', manifestAxml], ...goodResEntries]));

    const revokedApk = join(root, 'revoked.apk');
    writeFileSync(revokedApk, buildStoredZip([
      ['AndroidManifest.xml', buildTestAxml({ packageName: 'app.deepbot.mobile', versionCode: 9, versionName: '1.3.0', configChangesMask: 0x000006a0 })],
      ['assets/nsh/bundle.nshc', Buffer.concat([bundleBuf, Buffer.from('电脑正在回复', 'utf16le')])],
      ['assets/nsh/app.json', appJsonBuf],
      ['assets/nsh/capabilities.json', capBuf],
      ['classes.dex', dexBuf],
      ...goodResEntries,
    ]));

    const trustedApk = join(root, 'trusted-v8.apk');
    writeFileSync(trustedApk, buildStoredZip([
      ['AndroidManifest.xml', buildTestAxml({ packageName: 'app.deepbot.mobile', versionCode: 8, versionName: '1.2.1-style.3', configChangesMask: 0x40001ff0 })],
      ['assets/nsh/bundle.nshc', Buffer.from('mobile-account\nmobile-pinned\nlinear-gradient', 'utf8')],
      ['assets/nsh/app.json', appJsonBuf],
      ['assets/nsh/capabilities.json', capBuf],
      ['classes.dex', dexBuf],
      ...goodResEntries,
    ]));

    const registryPath = join(repoDir, 'apps/mobile/release-baseline.json');
    const badIconBytes = Buffer.from('old-right-peek-icon', 'utf8');
    writeFileSync(registryPath, JSON.stringify({
      schemaVersion: 1,
      packageName: 'app.deepbot.mobile',
      highestShippedVersionCode: 9,
      highestShippedVersionName: '1.3.0',
      requiredConfigChangesFlags: fullCcFlags,
      requiredManifestAttributes: {
        minSdkVersion: 28,
        minTargetSdkVersion: 35,
        allowBackup: false,
        extractNativeLibs: false,
        requireNetworkSecurityConfig: true,
        requiredPermissions: ['android.permission.INTERNET'],
        mainActivityExported: true,
        requireAdjustResize: true,
      },
      requiredResources: resPaths,
      rejectedResourceHashes: { 'res/drawable/deepbot.png': [sha(badIconBytes)] },
      requiredCapabilities: caps,
      requiredTestIds: ['mobile-account', 'mobile-pinned-bots', 'mobile-sending-dot'],
      requiredFeatures: [{ token: 'RejectedExecutionException', scope: 'dex', description: 'MainActivity guard' }],
      forbiddenBundleStrings: ['电脑正在回复', '正在回答', '发送中'],
      acceptedRenames: { 'mobile-pinned': { replacement: 'mobile-pinned-bots', rationale: 'renamed' } },
      trustedBaselines: [{ label: '1.2.1-style.3', versionCode: 8, sha256: sha(readFileSync(trustedApk)), status: 'accepted' }],
      revokedReleases: [{ label: 'RELEASE-1.3.0', versionCode: 9, sha256: sha(readFileSync(revokedApk)), status: 'rejected', reason: 'broken 1.3.0' }],
    }, null, 2));

    const validV10Apk = join(root, 'valid-v10.apk');
    writeFileSync(validV10Apk, buildStoredZip([
      ['AndroidManifest.xml', manifestAxml],
      ['assets/nsh/bundle.nshc', bundleBuf],
      ['assets/nsh/app.json', appJsonBuf],
      ['assets/nsh/capabilities.json', capBuf],
      ['classes.dex', dexBuf],
      ...goodResEntries,
    ]));

    // 1. Valid v10 passes cleanly with provenance verified.
    const okRes = runAndroidReleaseCheck({ deliveriesDir: root, candidate: validV10Apk, repo: repoDir, referenceBuildDir: refDir });
    assert.equal(okRes.ok, true, okRes.errors.join('\n'));
    assert.equal(okRes.baseline.versionCode, 8);
    assert.equal(okRes.provenance.bundle, 'verified');
    assert.equal(okRes.provenance.resources, 'verified');
    assert.equal(okRes.provenance.dex, 'verified');

    // 2. Revoked baseline is rejected even if explicitly requested.
    const revokedBaseRes = runAndroidReleaseCheck({ baseline: revokedApk, candidate: validV10Apk, repo: repoDir, referenceBuildDir: refDir });
    assert.equal(revokedBaseRes.ok, false);
    assert.ok(revokedBaseRes.errors.some(e => e.includes('revoked')), revokedBaseRes.errors.join('\n'));

    // 3. Same versionCode (9 == 9) blocked in release mode, allowed in dev mode.
    const devV9Apk = join(root, 'dev-v9.apk');
    const v9Manifest = buildTestAxml({ packageName: 'app.deepbot.mobile', versionCode: 9, versionName: '1.3.0' });
    writeFileSync(devV9Apk, buildStoredZip([
      ['AndroidManifest.xml', v9Manifest],
      ['assets/nsh/bundle.nshc', bundleBuf],
      ['assets/nsh/app.json', appJsonBuf],
      ['assets/nsh/capabilities.json', capBuf],
      ['classes.dex', dexBuf],
      ...goodResEntries,
    ]));
    const blockedV9 = runAndroidReleaseCheck({ baseline: trustedApk, candidate: devV9Apk, repo: repoDir, noProvenance: true });
    assert.equal(blockedV9.ok, false);
    assert.ok(blockedV9.errors.some(e => e.includes('未相对已发布版本（9）递增')), blockedV9.errors.join('\n'));
    const allowedDevV9 = runAndroidReleaseCheck({ baseline: trustedApk, candidate: devV9Apk, repo: repoDir, noProvenance: true, mode: 'dev' });
    assert.equal(allowedDevV9.ok, true, allowedDevV9.errors.join('\n'));

    // 4. Dropped configChanges, UTF-16LE forbidden string, rejected icon hash, and mismatched provenance are all caught.
    const rottenApk = join(root, 'rotten.apk');
    writeFileSync(rottenApk, buildStoredZip([
      ['AndroidManifest.xml', buildTestAxml({ packageName: 'app.deepbot.mobile', versionCode: 10, versionName: '1.3.1', configChangesMask: 0x000006a0 })],
      ['assets/nsh/bundle.nshc', Buffer.concat([bundleBuf, Buffer.from('发送中', 'utf16le')])],
      ['assets/nsh/app.json', appJsonBuf],
      ['assets/nsh/capabilities.json', capBuf],
      ['classes.dex', dexBuf],
      ...goodResEntries.map(([name, val]) => name === 'res/drawable/deepbot.png' ? [name, badIconBytes] : [name, val]),
    ]));
    const rottenRes = runAndroidReleaseCheck({ baseline: trustedApk, candidate: rottenApk, repo: repoDir, referenceBuildDir: refDir });
    assert.equal(rottenRes.ok, false);
    assert.ok(rottenRes.errors.some(e => e.includes('丢失必需 configChanges')), rottenRes.errors.join('\n'));
    assert.ok(rottenRes.errors.some(e => e.includes('禁止的过程回退文案（UTF-8/UTF-16LE）：发送中')), rottenRes.errors.join('\n'));
    assert.ok(rottenRes.errors.some(e => e.includes('命中已作废旧图标哈希')), rottenRes.errors.join('\n'));
    assert.ok(rottenRes.errors.some(e => e.includes('bundle.nshc')), rottenRes.errors.join('\n'));
    assert.ok(rottenRes.errors.some(e => e.includes('编译资源与当前工作树不一致')), rottenRes.errors.join('\n'));

    // 5. Working tree FileViewer missing markdownImageSource is caught.
    writeFileSync(join(repoDir, 'apps/mobile/App.tsx'), readFileSync(join(repoDir, 'apps/mobile/App.tsx'), 'utf8').replace(' markdownImageSource={src}', ''));
    const fvErr = runAndroidReleaseCheck({ baseline: trustedApk, repo: repoDir, mode: 'dev' });
    assert.equal(fvErr.ok, false);
    assert.ok(fvErr.errors.some(e => e.includes('共享组件契约回归：apps/mobile 调用 <FileViewer> 未提供 markdownImageSource')), fvErr.errors.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
