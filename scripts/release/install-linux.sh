#!/bin/bash
set -euo pipefail

package_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || { echo 'DeepBot requires Linux x86_64.' >&2; exit 1; }
runtime="$package_dir/app/deepbot-runtime"
version=$("$runtime/node" -p 'require(process.argv[1]).version' "$runtime/build-info.json")
[[ "$version" =~ ^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$ ]] || { echo 'Invalid package version.' >&2; exit 1; }

base="$HOME/.local/opt/DeepBot"
app="$base/$version"
current="$base/current"
xdg_data="${XDG_DATA_HOME:-$HOME/.local/share}"
applications="$xdg_data/applications"
icons_dir="$xdg_data/icons"
hicolor_apps_dir="$icons_dir/hicolor/512x512/apps"
mkdir -p -- "$base" "$applications" "$hicolor_apps_dir"
exec 9>"$base/.install.lock"
flock 9
staged=$(mktemp -d "$base/.install.XXXXXXXX")
desktop_tmp=$(mktemp "$applications/.deepbot.XXXXXXXX.desktop")
icon_tmp=""
trap 'rm -f -- "$desktop_tmp" ${icon_tmp:+"$icon_tmp"}; rm -rf -- "$staged"' EXIT

prev_current=""
if [[ -L "$current" ]]; then
  prev_target=$(readlink -- "$current" || true)
  if [[ -n "$prev_target" && "$prev_target" != */* && "$prev_target" != "$version" && -d "$base/$prev_target" ]]; then
    prev_current="$prev_target"
  fi
fi

if [[ -e "$app" ]]; then
  cmp -s -- "$runtime/build-info.json" "$app/deepbot-runtime/build-info.json" ||
    { echo "A different build of DeepBot $version is already installed at $app." >&2; exit 1; }
else
  cp -a -- "$package_dir/app" "$staged/app"
  mv -T -- "$staged/app" "$app"
fi

# Atomically point ~/.local/opt/DeepBot/current -> <version> so the desktop entry's Exec=
# path stays stable across upgrades (GNOME Shell AppDisplay caches AppIcon per appId and
# can keep launching a stale version-pinned Exec= path across an entire desktop session).
ln -s -- "$version" "$staged/current"
mv -fT -- "$staged/current" "$current"

# Sync the themed icon into hicolor and remove any legacy top-level icon left by early dev
# launchers so icon-theme lookups never resolve a stale image.
app_icon="$app/com.example.deepbot.png"
if [[ -f "$app_icon" ]]; then
  icon_tmp=$(mktemp "$hicolor_apps_dir/.com.example.deepbot.XXXXXXXX.png")
  cp -- "$app_icon" "$icon_tmp"
  chmod 644 "$icon_tmp"
  mv -fT -- "$icon_tmp" "$hicolor_apps_dir/com.example.deepbot.png"
  icon_tmp=""
fi
legacy_icon="$icons_dir/com.example.deepbot.png"
if [[ -f "$legacy_icon" || -L "$legacy_icon" ]]; then
  rm -f -- "$legacy_icon"
fi

# Keep Exec= on the stable current symlink while pointing Icon= at the versioned path so
# upgrades change the Icon= string and invalidate GNOME Shell's StTextureCache.
"$app/deepbot-runtime/node" --input-type=module - "$current" "$app" > "$desktop_tmp" <<'JS'
const [currentPath, appPath] = process.argv.slice(2);
const value = (s) => s.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");
const execArg = (s) => value('"' + s.replace(/[\\"\x60$]/g, "\\$&").replaceAll("%", "%%") + '"');
console.log([
  "[Desktop Entry]",
  "Type=Application",
  "Name=DeepBot",
  "Exec=" + execArg(currentPath + "/DeepBot"),
  "Icon=" + value(appPath + "/com.example.deepbot.png"),
  "Terminal=false",
  "Categories=Utility;",
  "StartupNotify=true",
  "StartupWMClass=com.example.deepbot",
].join("\n"));
JS
if command -v desktop-file-validate >/dev/null; then
  desktop-file-validate "$desktop_tmp"
fi

desktop="$applications/com.example.deepbot.desktop"
old_exec=$(grep -m1 '^Exec=' "$desktop" 2>/dev/null || true)
new_exec=$(grep -m1 '^Exec=' "$desktop_tmp" 2>/dev/null || true)
old_icon=$(grep -m1 '^Icon=' "$desktop" 2>/dev/null || true)
new_icon=$(grep -m1 '^Icon=' "$desktop_tmp" 2>/dev/null || true)

# Briefly remove the old desktop file when Exec= or Icon= changes so GNOME Shell's
# ShellAppCache evicts the cached AppIcon and reloads the updated entry/icon.
# Same-version reinstalls keep identical Exec= and Icon= with no delay.
if [[ -e "$desktop" && ( "$old_exec" != "$new_exec" || "$old_icon" != "$new_icon" ) ]]; then
  rm -f -- "$desktop"
  refresh_delay="${DEEPBOT_DESKTOP_REFRESH_DELAY:-1.5}"
  if [[ "$refresh_delay" != "0" && "$refresh_delay" != "0.0" ]]; then
    sleep "$refresh_delay"
  fi
fi

chmod 644 "$desktop_tmp"
mv -fT -- "$desktop_tmp" "$desktop"
if command -v update-desktop-database >/dev/null; then
  update-desktop-database -q "$applications" 2>/dev/null || true
fi

# Clean up legacy launcher backups, stale DeepBot-owned duplicate desktop entries, and
# old version directories (always keeping the active version, any currently-running
# version, and up to DEEPBOT_KEEP_PREVIOUS=1 previous semver version for rollback).
"$app/deepbot-runtime/node" --input-type=module - "$base" "$version" "$prev_current" "$applications" "$desktop" <<'JS'
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const [base, activeVersion, prevCurrent, applications, canonicalDesktop] = process.argv.slice(2);
const baseResolved = (() => {
  try {
    return realpathSync(base);
  } catch {
    return resolve(base);
  }
})();
const keepPreviousRaw = Number.parseInt(process.env.DEEPBOT_KEEP_PREVIOUS ?? "1", 10);
const keepPrevious = Number.isFinite(keepPreviousRaw) && keepPreviousRaw >= 0 ? keepPreviousRaw : 1;
const semverPattern = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/;

const runningVersions = new Set();
try {
  for (const pid of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(pid)) continue;
    let exe;
    try {
      exe = readlinkSync(`/proc/${pid}/exe`);
    } catch {
      continue;
    }
    const cleanExe = exe.replace(/ \(deleted\)$/, "");
    const prefix = `${baseResolved}/`;
    if (cleanExe.startsWith(prefix)) {
      const topDir = cleanExe.slice(prefix.length).split("/")[0];
      if (topDir && topDir !== "current") runningVersions.add(topDir);
    }
  }
} catch {
  // Non-procfs or restricted /proc environment; skip running-process probe.
}

const keep = new Set([activeVersion, ...runningVersions]);
const entries = readdirSync(base);
const semverCandidates = [];
for (const name of entries) {
  if (name === "current" || name.startsWith(".")) continue;
  const full = join(base, name);
  let st;
  try {
    st = lstatSync(full);
  } catch {
    continue;
  }
  if (st.isFile() && /^launcher\..+\.desktop$/.test(name)) {
    rmSync(full, { force: true });
    continue;
  }
  if (!st.isDirectory() || keep.has(name)) continue;
  if (semverPattern.test(name)) {
    semverCandidates.push({ name, mtimeMs: st.mtimeMs });
  }
}

if (keepPrevious > 0) {
  let remaining = keepPrevious;
  if (prevCurrent && !keep.has(prevCurrent) && semverCandidates.some((c) => c.name === prevCurrent)) {
    keep.add(prevCurrent);
    remaining -= 1;
  }
  semverCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  for (const candidate of semverCandidates) {
    if (remaining <= 0) break;
    if (keep.has(candidate.name)) continue;
    keep.add(candidate.name);
    remaining -= 1;
  }
}

for (const name of entries) {
  if (name === "current" || name.startsWith(".") || keep.has(name)) continue;
  const full = join(base, name);
  try {
    const st = lstatSync(full);
    if (st.isDirectory()) {
      rmSync(full, { recursive: true, force: true });
    }
  } catch {
    // Ignore concurrent cleanup or permission errors.
  }
}

const canonicalResolved = resolve(canonicalDesktop);
const scanDesktops = (dir, depth) => {
  if (depth > 3) return;
  let items;
  try {
    items = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of items) {
    if (name.startsWith(".")) continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      scanDesktops(full, depth + 1);
      continue;
    }
    if (!name.endsWith(".desktop") || resolve(full) === canonicalResolved) continue;
    let content;
    try {
      content = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const execLine = content.match(/^Exec=(.*)$/m)?.[1] ?? "";
    const pointsIntoBase = execLine.includes(`${base}/`) || execLine.includes(`${baseResolved}/`);
    if (depth === 0 && pointsIntoBase) {
      rmSync(full, { force: true });
      continue;
    }
    if (/^Name=DeepBot\s*$/m.test(content)) {
      console.error(`Warning: found another DeepBot desktop entry at ${full} (${basename(full)}); remove it if it conflicts in your app menu.`);
    }
  }
};
scanDesktops(applications, 0);
JS

printf 'Installed DeepBot %s at %s (active: %s)\n' "$version" "$app" "$current"
