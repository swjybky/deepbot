import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const INSTALLER = resolve('scripts/release/install-linux.sh');

function buildMockPackage(root, version, commit = 'abc1234') {
  const pkgDir = join(root, `pkg-${version}-${commit}`);
  const appDir = join(pkgDir, 'app');
  const runtimeDir = join(appDir, 'deepbot-runtime');
  mkdirSync(runtimeDir, { recursive: true });
  copyFileSync(INSTALLER, join(pkgDir, 'install.sh'));
  chmodSync(join(pkgDir, 'install.sh'), 0o755);
  // Symlink the host node binary into the mock bundle so install.sh can execute "$runtime/node".
  symlinkSync(process.execPath, join(runtimeDir, 'node'));
  writeFileSync(join(runtimeDir, 'build-info.json'), JSON.stringify({ version, commit }, null, 2) + '\n');
  writeFileSync(join(appDir, 'DeepBot'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(appDir, 'DeepBot'), 0o755);
  writeFileSync(join(appDir, 'com.example.deepbot.png'), 'png');
  return pkgDir;
}

function runInstaller(pkgDir, env) {
  return spawnSync('bash', [join(pkgDir, 'install.sh')], {
    env: {
      PATH: process.env.PATH,
      ...env,
      DEEPBOT_DESKTOP_REFRESH_DELAY: '0',
    },
    encoding: 'utf8',
  });
}

test('install-linux.sh uses stable current symlink, migrates legacy versioned desktop entry, prunes stale versions, and protects running versions', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async () => {
  const work = mkdtempSync(join(tmpdir(), 'deepbot-install-linux-'));
  const home = join(work, 'home');
  const xdgData = join(home, '.local', 'share');
  const appsDir = join(xdgData, 'applications');
  const baseDir = join(home, '.local', 'opt', 'DeepBot');
  mkdirSync(appsDir, { recursive: true });
  mkdirSync(baseDir, { recursive: true });

  const env = { HOME: home, XDG_DATA_HOME: xdgData };
  let runningChild = null;
  try {
    // Seed legacy accumulated versions, rollback dirs, old launcher backup, duplicate DeepBot-owned .desktop,
    // and an unrelated Wine .desktop with Name=DeepBot.
    const seedOld = (name, mtimeSec) => {
      const dir = join(baseDir, name);
      mkdirSync(join(dir, 'deepbot-runtime'), { recursive: true });
      writeFileSync(join(dir, 'DeepBot'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(dir, 'DeepBot'), 0o755);
      utimesSync(dir, mtimeSec, mtimeSec);
      return dir;
    };
    seedOld('1.0.0-20261126.221609', 1_700_000_100);
    seedOld('1.3.15', 1_700_000_200);
    const liveDir = seedOld('1.3.16', 1_700_000_300);
    seedOld('1.3.16-rollback-deadbeef', 1_700_000_350);
    seedOld('1.3.18', 1_700_000_400);
    writeFileSync(join(baseDir, 'launcher.old123.desktop'), '[Desktop Entry]\nName=DeepBot\n');

    // Legacy version-pinned canonical desktop entry + stale duplicate DeepBot-owned desktop entry.
    const desktopPath = join(appsDir, 'com.example.deepbot.desktop');
    writeFileSync(desktopPath, [
      '[Desktop Entry]',
      'Type=Application',
      'Name=DeepBot',
      `Exec="${join(baseDir, '1.3.16', 'DeepBot')}"`,
      `Icon=${join(baseDir, '1.3.16', 'com.example.deepbot.png')}`,
      'Terminal=false',
      'Categories=Utility;',
    ].join('\n') + '\n');
    const dupOwnDesktop = join(appsDir, 'deepbot-legacy.desktop');
    writeFileSync(dupOwnDesktop, `[Desktop Entry]\nType=Application\nName=DeepBot\nExec="${join(baseDir, '1.3.15', 'DeepBot')}"\n`);

    const wineDir = join(appsDir, 'wine', 'Programs');
    mkdirSync(wineDir, { recursive: true });
    const wineDesktop = join(wineDir, 'DeepBot.desktop');
    writeFileSync(wineDesktop, '[Desktop Entry]\nType=Application\nName=DeepBot\nExec=wine-stable DeepBot.lnk\n');

    // Start a real process whose /proc/<pid>/exe lives inside 1.3.16/ so installer must not delete it.
    const liveBin = join(liveDir, 'deepbot-runtime', 'node');
    copyFileSync(process.execPath, liveBin);
    chmodSync(liveBin, 0o755);
    runningChild = spawn(liveBin, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    // Wait until /proc/<pid>/exe resolves into liveDir (exec completed).
    const expectedExe = realpathSync(liveBin);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        if (readlinkSync(`/proc/${runningChild.pid}/exe`) === expectedExe) break;
      } catch {
        // Wait for spawn to finish execve.
      }
    }

    // 1. Upgrade to 1.3.19 from legacy layout.
    const pkg19 = buildMockPackage(work, '1.3.19', 'c19');
    const res1 = runInstaller(pkg19, env);
    assert.equal(res1.status, 0, res1.stderr);
    assert.equal(readlinkSync(join(baseDir, 'current')), '1.3.19');
    assert.equal(realpathSync(join(baseDir, 'current')), realpathSync(join(baseDir, '1.3.19')));

    const desktopContent = readFileSync(desktopPath, 'utf8');
    assert.ok(desktopContent.includes(`Exec="${join(baseDir, 'current', 'DeepBot')}"\n`), desktopContent);
    assert.ok(desktopContent.includes(`Icon=${join(baseDir, 'current', 'com.example.deepbot.png')}\n`), desktopContent);

    // Active (1.3.19), newest rollback (1.3.18), and live running process dir (1.3.16) are kept;
    // ancient versions, rollback suffix dirs, launcher backups, and duplicate DeepBot-owned .desktop are pruned.
    assert.equal(existsSync(join(baseDir, '1.3.19')), true);
    assert.equal(existsSync(join(baseDir, '1.3.18')), true);
    assert.equal(existsSync(join(baseDir, '1.3.16')), true, 'running version directory must not be deleted');
    assert.equal(existsSync(join(baseDir, '1.3.15')), false);
    assert.equal(existsSync(join(baseDir, '1.0.0-20261126.221609')), false);
    assert.equal(existsSync(join(baseDir, '1.3.16-rollback-deadbeef')), false);
    assert.equal(existsSync(join(baseDir, 'launcher.old123.desktop')), false);
    assert.equal(existsSync(dupOwnDesktop), false);

    // Unrelated Wine .desktop is preserved and reported as a warning.
    assert.equal(existsSync(wineDesktop), true);
    assert.match(res1.stderr, /Warning: found another DeepBot desktop entry.*wine\/Programs\/DeepBot\.desktop/);

    // 2. Repeat install of identical 1.3.19 is idempotent; mismatched build of 1.3.19 fails.
    const res1Repeat = runInstaller(pkg19, env);
    assert.equal(res1Repeat.status, 0, res1Repeat.stderr);
    const pkg19Other = buildMockPackage(work, '1.3.19', 'c19-other');
    const res1Conflict = runInstaller(pkg19Other, env);
    assert.notEqual(res1Conflict.status, 0);
    assert.match(res1Conflict.stderr, /different build of DeepBot 1\.3\.19/);

    // 3. Stop the running 1.3.16 process, then upgrade to 1.3.20:
    //    current flips atomically to 1.3.20, desktop Exec stays unchanged at current/DeepBot,
    //    1.3.19 is kept as previous rollback, and 1.3.16 + 1.3.18 are pruned.
    const exited = new Promise((resolveExit) => runningChild.once('exit', resolveExit));
    runningChild.kill('SIGKILL');
    await exited;
    runningChild = null;

    const pkg20 = buildMockPackage(work, '1.3.20', 'c20');
    const res2 = runInstaller(pkg20, env);
    assert.equal(res2.status, 0, res2.stderr);
    assert.equal(readlinkSync(join(baseDir, 'current')), '1.3.20');
    assert.equal(readFileSync(desktopPath, 'utf8'), desktopContent, 'Exec/Icon stay stable across upgrades');
    assert.equal(existsSync(join(baseDir, '1.3.20')), true);
    assert.equal(existsSync(join(baseDir, '1.3.19')), true);
    assert.equal(existsSync(join(baseDir, '1.3.18')), false);
    assert.equal(existsSync(join(baseDir, '1.3.16')), false);
  } finally {
    if (runningChild) {
      try { runningChild.kill('SIGKILL'); } catch {}
    }
    rmSync(work, { recursive: true, force: true });
  }
});
