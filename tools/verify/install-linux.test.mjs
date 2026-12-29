import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const INSTALLER = resolve('scripts/release/install-linux.sh');

function buildMockPackage(root, version, commit = 'abc1234', iconBytes = `png-${version}-${commit}`) {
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
  writeFileSync(join(appDir, 'com.example.deepbot.png'), iconBytes);
  return pkgDir;
}

function runInstaller(pkgDir, env) {
  return spawnSync('bash', [join(pkgDir, 'install.sh')], {
    env: {
      PATH: process.env.PATH,
      DEEPBOT_DESKTOP_REFRESH_DELAY: '0',
      ...env,
    },
    encoding: 'utf8',
  });
}

test('install-linux.sh uses stable current Exec, versioned Icon, syncs/cleans icon dirs, migrates legacy entry, prunes stale versions, and protects running versions', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async () => {
  const work = mkdtempSync(join(tmpdir(), 'deepbot-install-linux-'));
  const home = join(work, 'home');
  const xdgData = join(home, '.local', 'share');
  const appsDir = join(xdgData, 'applications');
  const iconsDir = join(xdgData, 'icons');
  const hicolorIcon = join(iconsDir, 'hicolor', '512x512', 'apps', 'com.example.deepbot.png');
  const legacyIcon = join(iconsDir, 'com.example.deepbot.png');
  const baseDir = join(home, '.local', 'opt', 'DeepBot');
  mkdirSync(appsDir, { recursive: true });
  mkdirSync(iconsDir, { recursive: true });
  mkdirSync(baseDir, { recursive: true });

  const env = { HOME: home, XDG_DATA_HOME: xdgData };
  let runningChild = null;
  try {
    // Seed legacy icon left by early dev launchers directly under $XDG_DATA_HOME/icons/.
    writeFileSync(legacyIcon, 'legacy-dev-icon');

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
    const pkg19 = buildMockPackage(work, '1.3.19', 'c19', 'png-v19');
    const res1 = runInstaller(pkg19, env);
    assert.equal(res1.status, 0, res1.stderr);
    assert.equal(readlinkSync(join(baseDir, 'current')), '1.3.19');
    assert.equal(realpathSync(join(baseDir, 'current')), realpathSync(join(baseDir, '1.3.19')));

    const desktopContent19 = readFileSync(desktopPath, 'utf8');
    assert.ok(desktopContent19.includes(`Exec="${join(baseDir, 'current', 'DeepBot')}"\n`), desktopContent19);
    assert.ok(desktopContent19.includes(`Icon=${join(baseDir, '1.3.19', 'com.example.deepbot.png')}\n`), desktopContent19);
    assert.equal(readFileSync(hicolorIcon, 'utf8'), 'png-v19');
    assert.equal(statSync(hicolorIcon).mode & 0o777, 0o644);
    assert.equal(existsSync(legacyIcon), false, 'legacy $XDG_DATA_HOME/icons/com.example.deepbot.png must be removed');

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
    assert.equal(readFileSync(desktopPath, 'utf8'), desktopContent19);
    const pkg19Other = buildMockPackage(work, '1.3.19', 'c19-other');
    const res1Conflict = runInstaller(pkg19Other, env);
    assert.notEqual(res1Conflict.status, 0);
    assert.match(res1Conflict.stderr, /different build of DeepBot 1\.3\.19/);

    // 3. Stop the running 1.3.16 process, seed a dangling legacy icon symlink, then upgrade to 1.3.20:
    //    current flips atomically to 1.3.20, desktop Exec stays at current/DeepBot while Icon updates to 1.3.20,
    //    hicolor icon updates to 1.3.20 bytes, dangling legacy symlink is cleaned up,
    //    1.3.19 is kept as previous rollback, and 1.3.16 + 1.3.18 are pruned.
    const exited = new Promise((resolveExit) => runningChild.once('exit', resolveExit));
    runningChild.kill('SIGKILL');
    await exited;
    runningChild = null;

    symlinkSync(join(work, 'nonexistent-icon.png'), legacyIcon);

    const pkg20 = buildMockPackage(work, '1.3.20', 'c20', 'png-v20');
    const res2 = runInstaller(pkg20, env);
    assert.equal(res2.status, 0, res2.stderr);
    assert.equal(readlinkSync(join(baseDir, 'current')), '1.3.20');
    const desktopContent20 = readFileSync(desktopPath, 'utf8');
    assert.ok(desktopContent20.includes(`Exec="${join(baseDir, 'current', 'DeepBot')}"\n`), desktopContent20);
    assert.ok(desktopContent20.includes(`Icon=${join(baseDir, '1.3.20', 'com.example.deepbot.png')}\n`), desktopContent20);
    assert.equal(readFileSync(hicolorIcon, 'utf8'), 'png-v20');
    assert.equal(existsSync(legacyIcon), false);
    assert.throws(() => readlinkSync(legacyIcon), { code: 'ENOENT' });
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

test('install-linux.sh triggers desktop refresh when either Exec or Icon changes and skips it on unchanged reinstall', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, () => {
  const work = mkdtempSync(join(tmpdir(), 'deepbot-install-refresh-'));
  const home = join(work, 'home');
  const xdgData = join(home, '.local', 'share');
  const appsDir = join(xdgData, 'applications');
  const baseDir = join(home, '.local', 'opt', 'DeepBot');
  const desktopPath = join(appsDir, 'com.example.deepbot.desktop');
  const fakeBin = join(work, 'bin');
  const sleepLog = join(work, 'sleep.log');
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(appsDir, { recursive: true });

  // Intercept sleep to observe refresh invocations deterministically without waiting.
  writeFileSync(join(fakeBin, 'sleep'), [
    '#!/bin/sh',
    `if [ -e "${desktopPath}" ]; then state=present; else state=removed; fi`,
    `printf '%s %s\\n' "$1" "$state" >> "${sleepLog}"`,
  ].join('\n') + '\n');
  chmodSync(join(fakeBin, 'sleep'), 0o755);

  const env = {
    HOME: home,
    XDG_DATA_HOME: xdgData,
    PATH: `${fakeBin}:${process.env.PATH}`,
    DEEPBOT_DESKTOP_REFRESH_DELAY: '0.25',
  };
  const readLog = () => (existsSync(sleepLog) ? readFileSync(sleepLog, 'utf8').trim().split('\n').filter(Boolean) : []);

  try {
    const pkg19 = buildMockPackage(work, '1.3.19', 'c19', 'png-v19');
    const pkg20 = buildMockPackage(work, '1.3.20', 'c20', 'png-v20');

    // 1. Fresh install: no prior desktop file, so refresh is not triggered.
    assert.equal(runInstaller(pkg19, env).status, 0);
    assert.deepEqual(readLog(), []);

    // 2. Identical reinstall: Exec and Icon unchanged, so refresh is not triggered.
    assert.equal(runInstaller(pkg19, env).status, 0);
    assert.deepEqual(readLog(), []);

    // 3. Upgrade 1.3.19 -> 1.3.20: Exec stays current/DeepBot, only Icon changes -> must evict desktop and refresh.
    assert.equal(runInstaller(pkg20, env).status, 0);
    assert.deepEqual(readLog(), ['0.25 removed']);

    // 4. Only Exec differs while Icon already matches 1.3.20 -> must also evict desktop and refresh.
    writeFileSync(desktopPath, [
      '[Desktop Entry]',
      'Type=Application',
      'Name=DeepBot',
      `Exec="${join(baseDir, '1.3.20', 'DeepBot')}"`,
      `Icon=${join(baseDir, '1.3.20', 'com.example.deepbot.png')}`,
      'Terminal=false',
      'Categories=Utility;',
    ].join('\n') + '\n');
    assert.equal(runInstaller(pkg20, env).status, 0);
    assert.deepEqual(readLog(), ['0.25 removed', '0.25 removed']);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
