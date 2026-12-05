import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pruneDist } from '../../scripts/release/prune-dist.mjs';

function seedDir(root, name, content, mtimeSec) {
  const full = join(root, name);
  mkdirSync(full, { recursive: true });
  writeFileSync(join(full, 'artifact.bin'), content);
  if (mtimeSec !== undefined) {
    utimesSync(full, mtimeSec, mtimeSec);
  }
  return full;
}

test('pruneDist removes intermediate build dirs and older releases while preserving newest and tool dirs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deepbot-prune-dist-'));
  try {
    seedDir(dir, 'release-agent', 'a'.repeat(128));
    seedDir(dir, 'local-macos-nsh', 'b'.repeat(64));
    seedDir(dir, 'macos-tools', 'mkdmg');
    seedDir(dir, 'release-1.3.12', 'c'.repeat(256), 1_700_000_100);
    seedDir(dir, 'release-1.3.13', 'd'.repeat(256), 1_700_000_200);
    seedDir(dir, 'release-1.3.14', 'e'.repeat(256), 1_700_000_300);

    const preview = pruneDist({ dir, keep: 1, dryRun: true });
    assert.equal(preview.ok, true);
    assert.equal(preview.dryRun, true);
    assert.deepEqual(preview.kept, ['macos-tools', 'release-1.3.14']);
    assert.deepEqual(
      preview.removed.map((r) => r.name).sort(),
      ['local-macos-nsh', 'release-1.3.12', 'release-1.3.13', 'release-agent'],
    );
    assert.equal(existsSync(join(dir, 'release-agent')), true, 'dry-run does not delete files');

    const applied = pruneDist({ dir, keep: 1, dryRun: false });
    assert.equal(applied.freedBytes, preview.freedBytes);
    assert.equal(existsSync(join(dir, 'release-1.3.14')), true);
    assert.equal(existsSync(join(dir, 'macos-tools')), true);
    assert.equal(existsSync(join(dir, 'release-1.3.13')), false);
    assert.equal(existsSync(join(dir, 'release-1.3.12')), false);
    assert.equal(existsSync(join(dir, 'release-agent')), false);
    assert.equal(existsSync(join(dir, 'local-macos-nsh')), false);

    // Idempotent second run
    const second = pruneDist({ dir, keep: 1, dryRun: false });
    assert.deepEqual(second.removed, []);
    assert.equal(second.freedBytes, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
