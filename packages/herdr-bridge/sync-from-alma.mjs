// Syncs the pure Herdr engine modules from a local Alma checkout into src/alma/.
// Re-run `node sync-from-alma.mjs [alma-path]` to pull upstream Alma fixes without rewriting logic.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const pkgRoot = import.meta.dirname;
const almaRoot = resolve(process.argv[2] || join(pkgRoot, "../../../alama"));
const destRoot = join(pkgRoot, "src/alma");

if (!existsSync(join(almaRoot, "electron/herdr/index.ts"))) {
  throw new Error(`Alma checkout not found at ${almaRoot}`);
}

const copy = (rel) => {
  const src = join(almaRoot, rel);
  const dst = join(destRoot, rel);
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
};

// Clear previous copied alma files (keep stubs untouched in src/stubs)
if (existsSync(destRoot)) rmSync(destRoot, { recursive: true, force: true });

// 1. Copy LICENSE as THIRD_PARTY_LICENSE
copyFileSync(join(almaRoot, "LICENSE"), join(pkgRoot, "THIRD_PARTY_LICENSE"));

// 2. Copy all non-test TS files in electron/herdr/
for (const entry of readdirSync(join(almaRoot, "electron/herdr"), { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
  if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".etest.ts")) continue;
  copy(`electron/herdr/${entry.name}`);
}

// 3. Copy shared/lib/herdr/{prompt,terminal}.ts
copy("shared/lib/herdr/prompt.ts");
copy("shared/lib/herdr/terminal.ts");

// 4. Copy the small standalone utility files that electron/herdr/ and the workspace dock import
for (const rel of [
  "electron/acp-launch.ts",
  "electron/acp-session-model.ts",
  "electron/codex-model-catalog.ts",
  "electron/gitService.ts",
  "electron/pathContainment.ts",
  "electron/title-quotes.ts",
  "electron/windows-spawn-utils.ts",
  "electron/workspaceResolvePath.ts",
  "electron/worktrees-dir.ts",
]) {
  if (existsSync(join(almaRoot, rel))) copy(rel);
}

console.log(`Synced Alma Herdr modules from ${almaRoot} -> ${destRoot}`);
