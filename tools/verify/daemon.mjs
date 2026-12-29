// Per-run supervisor, started detached by `env start`. Owns two things for the run:
// the deterministic model server and an invisible headless gnome-shell (own Wayland socket and
// own D-Bus session), so native GTK drives never touch the user's desktop or session bus.
// SIGTERM tears both down. State is published to state.json once everything answers.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startModelServer } from './model.mjs';
import { runPaths } from './paths.mjs';
import { prepareRelease } from './release.mjs';

const paths = runPaths(process.argv[2]);
const noDisplay = process.argv.includes('--no-display');
const waylandName = 'deepbot-verify-0';
const busFile = join(paths.runtime, 'bus-address');

function publish(extra) {
  const tmp = paths.state + '.tmp';
  writeFileSync(tmp, JSON.stringify({ run: paths.id, daemonPid: process.pid, ...extra }, null, 2));
  renameSync(tmp, paths.state);
}

let compositor;
let server;
let stopping = false;

async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  if (compositor?.pid) {
    try { process.kill(-compositor.pid, 'SIGTERM'); } catch {}
    for (let i = 0; i < 30 && compositor.exitCode === null && compositor.signalCode === null; i++) await delay(100);
    try { process.kill(-compositor.pid, 'SIGKILL'); } catch {}
  }
  server?.close();
  process.exit(code);
}
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));

try {
  server = await startModelServer({ requestLog: join(paths.logs, 'model-requests.jsonl'), runId: paths.id, respond: prepareRelease(paths.dir) });
  const modelPort = server.address().port;
  let display;
  if (!noDisplay) {
    // Isolate desktop animation settings per verify run so GTK exposes reduceMotion() = true and
    // continuous avatar rAF loops settle at 0 fps instead of stalling every nsh/test action.
    const configHome = join(paths.home, '.config');
    mkdirSync(join(configHome, 'glib-2.0/settings'), { recursive: true });
    mkdirSync(join(configHome, 'gtk-4.0'), { recursive: true });
    writeFileSync(join(configHome, 'glib-2.0/settings/keyfile'), '[org/gnome/desktop/interface]\nenable-animations=false\n');
    writeFileSync(join(configHome, 'gtk-4.0/settings.ini'), '[Settings]\ngtk-enable-animations=0\n');
    // dbus-run-session gives the compositor (and, through bus-address, the app) a private session bus.
    const script = `printf %s "$DBUS_SESSION_BUS_ADDRESS" > '${busFile}'; exec gnome-shell --headless --wayland --no-x11 ` +
      `--wayland-display ${waylandName} --virtual-monitor 1280x800 --mode=user`;
    const env = {
      ...process.env,
      XDG_RUNTIME_DIR: paths.runtime,
      XDG_CONFIG_HOME: configHome,
      GSETTINGS_BACKEND: 'keyfile',
      HOME: process.env.HOME,
    };
    delete env.WAYLAND_DISPLAY; delete env.DISPLAY; delete env.DBUS_SESSION_BUS_ADDRESS;
    const log = openSync(join(paths.logs, 'compositor.log'), 'a');
    compositor = spawn('dbus-run-session', ['--', 'sh', '-c', script], { env, detached: true, stdio: ['ignore', log, log] });
    compositor.on('exit', (code, signal) => {
      if (!stopping) {
        writeFileSync(join(paths.logs, 'daemon.log'), `compositor exited code=${code} signal=${signal}\n`, { flag: 'a' });
        stop(1);
      }
    });
    const socket = join(paths.runtime, waylandName);
    for (let i = 0; i < 150 && !(existsSync(socket) && existsSync(busFile)); i++) await delay(100);
    if (!existsSync(socket) || !existsSync(busFile)) throw new Error('headless gnome-shell did not open its Wayland socket in 15 s (see logs/compositor.log)');
    display = { compositorPid: compositor.pid, waylandSocket: socket, dbus: readFileSync(busFile, 'utf8').trim(), runtimeDir: paths.runtime, configHome };
  }
  publish({ status: 'ready', startedAt: new Date().toISOString(), modelUrl: `http://127.0.0.1:${modelPort}/v1`, modelPort, display: display ?? null });
} catch (error) {
  publish({ status: 'failed', error: String(error?.message ?? error) });
  await stop(1);
}
