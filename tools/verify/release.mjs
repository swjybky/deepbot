// A pretend GitHub Release for the manual update. The package holds only an install.sh that leaves a
// marker in the run's own HOME, so a drive never touches ~/.local/opt/DeepBot of the user.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INSTALLED = '1.0.0';
const RELEASED = '1.1.0';
const TARGET = 'linux-x64';
const buildInfo = version => JSON.stringify({ version, target: TARGET });

export const releasePaths = dir => ({ buildInfo: join(dir, 'build-info.json'), archive: join(dir, 'release.tar.xz') });

export function prepareRelease(dir) {
  const paths = releasePaths(dir);
  writeFileSync(paths.buildInfo, buildInfo(INSTALLED));
  const name = `DeepBot-${RELEASED}-${TARGET}`;
  const staged = join(dir, 'release');
  mkdirSync(join(staged, name, 'app/deepbot-runtime'), { recursive: true });
  writeFileSync(join(staged, name, 'app/deepbot-runtime/build-info.json'), buildInfo(RELEASED));
  writeFileSync(join(staged, name, 'install.sh'), `mkdir -p "$HOME/.local/opt/DeepBot"\nprintf '%s' ${RELEASED} > "$HOME/.local/opt/DeepBot/verify-installed"\n`);
  // Real packages are large. Bytes that do not compress give the download a visible size.
  writeFileSync(join(staged, name, 'app/padding'), randomBytes(2_400_000));
  execFileSync('tar', ['-cJf', paths.archive, '-C', staged, name]);
  rmSync(staged, { recursive: true });
  const bytes = readFileSync(paths.archive);
  const asset = {
    name: `${name}.tar.xz`, state: 'uploaded', size: bytes.length,
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  };
  /** Answers `GET /verify/release…`, or returns false. */
  return (request, response) => {
    if (request.method !== 'GET') return false;
    if (request.url === '/verify/release') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        tag_name: `v${RELEASED}`, html_url: `https://github.com/swjybky/deepbot/releases/tag/v${RELEASED}`,
        assets: [{ ...asset, browser_download_url: `http://${request.headers.host}/verify/release/package` }],
      }));
      return true;
    }
    if (request.url === '/verify/release/package') { response.writeHead(200).end(bytes); return true; }
    return false;
  };
}
