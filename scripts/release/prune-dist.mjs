#!/usr/bin/env node
import { existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const INTERMEDIATE_NAMES = new Set([
  "release-agent",
  "release-retry",
  "local-macos-agent",
  "local-macos-nsh",
  "local-macos-dmg",
]);

const VERSIONED_DIR_RE = /^(?:release|local|macos)-\d+\.\d+\.\d+/;

function dirSize(target) {
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !st.isDirectory()) return st.size;
  let total = 0;
  for (const entry of readdirSync(target)) {
    total += dirSize(join(target, entry));
  }
  return total;
}

export function pruneDist({ dir = "dist", keep = 1, dryRun = false } = {}) {
  const root = resolve(dir);
  if (!Number.isInteger(keep) || keep < 0) {
    throw new Error(`Invalid --keep value: ${keep}`);
  }
  if (!existsSync(root)) {
    return { ok: true, dir: root, keep, dryRun, kept: [], removed: [], freedBytes: 0 };
  }

  const entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  const toRemove = [];
  const versioned = [];
  const kept = [];

  for (const entry of entries) {
    const full = join(root, entry.name);
    if (INTERMEDIATE_NAMES.has(entry.name)) {
      toRemove.push({ name: entry.name, path: full, reason: "intermediate" });
    } else if (VERSIONED_DIR_RE.test(entry.name)) {
      const mtimeMs = statSync(full).mtimeMs;
      versioned.push({ name: entry.name, path: full, mtimeMs });
    } else {
      kept.push(entry.name);
    }
  }

  versioned.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  for (const item of versioned.slice(0, keep)) {
    kept.push(item.name);
  }
  for (const item of versioned.slice(keep)) {
    toRemove.push({ name: item.name, path: item.path, reason: "old-release" });
  }

  let freedBytes = 0;
  const removed = [];
  for (const item of toRemove) {
    const bytes = dirSize(item.path);
    freedBytes += bytes;
    if (!dryRun) {
      rmSync(item.path, { recursive: true, force: true });
    }
    removed.push({ name: item.name, reason: item.reason, bytes });
  }

  return { ok: true, dir: root, keep, dryRun, kept: kept.sort(), removed, freedBytes };
}

function parseCli(argv) {
  let dir = "dist";
  let keep = 1;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--dir") {
      dir = argv[++i] ?? "";
    } else if (arg === "--keep") {
      keep = Number(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dir, keep, dryRun };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = pruneDist(parseCli(process.argv.slice(2)));
  console.log(JSON.stringify(result, null, 2));
}
