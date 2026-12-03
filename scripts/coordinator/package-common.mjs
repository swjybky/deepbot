import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";

export const NODE_VERSION = "24.22.1";
export const NODE_DIST_BASE = `https://nodejs.org/dist/v${NODE_VERSION}`;

export const TARGET_SPECS = {
  "linux-x64": {
    arch: "x64",
    elfMachine: "Advanced Micro Devices X86-64",
    nodeTarball: `node-v${NODE_VERSION}-linux-x64.tar.xz`,
    nodeSha256: "6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6",
    nodeExtractDir: `node-v${NODE_VERSION}-linux-x64`,
  },
  "linux-arm64": {
    arch: "arm64",
    elfMachine: "AArch64",
    nodeTarball: `node-v${NODE_VERSION}-linux-arm64.tar.xz`,
    nodeSha256: "dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e",
    nodeExtractDir: `node-v${NODE_VERSION}-linux-arm64`,
  },
};

export const FORBIDDEN_ARCHIVE_PATTERNS = [
  /\.sqlite($|[-.])/i,
  /\.db$/i,
  /(^|\/)\.env(\.|$)/i,
  /coordinator\.env$/i,
  /host-identity\.json$/i,
  /host-guard\.json$/i,
  /account\.json$/i,
  /\.pem$/i,
  /\.key$/i,
  /(^|\/)id_rsa/i,
  /(^|\/)id_ed25519/i,
  /(^|\/)tests(\/|$)/i,
  /^\/home\//,
  /^\/Users\//,
  /(^|\/)\.\.(\/|$)/,
];

export function argValue(args, name) {
  const index = args.indexOf(name);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

export function run(command, args, options = {}) {
  return execFileSync(command, args, { stdio: "inherit", ...options });
}

export function capture(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

export async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function compareSemverTuple(a, b) {
  const ap = a.split(".").map((n) => Number(n));
  const bp = b.split(".").map((n) => Number(n));
  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i += 1) {
    const av = ap[i] ?? 0;
    const bv = bp[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

export function maxSymbolVersions(versionLines) {
  const maxByPrefix = {};
  for (const token of versionLines) {
    const match = /^(GLIBC|GLIBCXX|CXXABI|GCC)_([0-9]+(?:\.[0-9]+)*)$/.exec(token);
    if (!match) continue;
    const [, prefix, ver] = match;
    if (!prefix || !ver) continue;
    if (!maxByPrefix[prefix] || compareSemverTuple(ver, maxByPrefix[prefix].slice(prefix.length + 1)) > 0) {
      maxByPrefix[prefix] = token;
    }
  }
  return maxByPrefix;
}

export function inspectElfCompatibility(nodeBinaryPath, expectedMachine, { includeAbiTag = false } = {}) {
  const cEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
  const headerOut = capture("readelf", ["-h", nodeBinaryPath], { env: cEnv });
  const machineLine = headerOut.split("\n").find((line) => line.includes("Machine:"));
  assert(
    machineLine && machineLine.includes(expectedMachine),
    `ELF architecture mismatch for ${nodeBinaryPath}: expected "${expectedMachine}", got "${machineLine ?? "unknown"}"`,
  );

  let elfAbiTag;
  if (includeAbiTag) {
    const notesOut = capture("readelf", ["-n", nodeBinaryPath], { env: cEnv });
    const abiMatch = /OS:\s+Linux,\s+ABI:\s+([0-9.]+)/.exec(notesOut);
    elfAbiTag = abiMatch?.[1] ?? "unknown";
  }

  const dynamicOut = capture("readelf", ["-d", nodeBinaryPath], { env: cEnv });
  const neededLibs = [];
  for (const line of dynamicOut.split("\n")) {
    const match = /\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]/.exec(line);
    if (match?.[1]) neededLibs.push(match[1]);
  }
  assert(!neededLibs.includes("libatomic.so.1"), `Unexpected libatomic.so.1 dependency in ${nodeBinaryPath}`);

  const versionOut = capture("readelf", ["-V", nodeBinaryPath], { env: cEnv });
  const symbols = new Set();
  for (const line of versionOut.split("\n")) {
    for (const match of line.matchAll(/Name:\s+((?:GLIBC|GLIBCXX|CXXABI|GCC)_[0-9.]+)/g)) {
      if (match[1]) symbols.add(match[1]);
    }
  }
  const maxSymbols = maxSymbolVersions([...symbols]);
  return {
    elfMachine: expectedMachine,
    ...(includeAbiTag ? { elfAbiTag } : {}),
    neededLibs,
    maxSymbols,
    minimumRequirements: {
      os: "Linux",
      glibc: (maxSymbols.GLIBC ?? "GLIBC_2.28").replace("GLIBC_", ""),
      libstdcxx: maxSymbols.GLIBCXX ?? "GLIBCXX_3.4.21",
      cxxabi: maxSymbols.CXXABI ?? "CXXABI_1.3.11",
    },
  };
}

export async function ensureNodeBinary(targetKey, cacheDir, unpackDir) {
  const spec = TARGET_SPECS[targetKey];
  mkdirSync(cacheDir, { recursive: true });
  const cachedArchive = join(cacheDir, spec.nodeTarball);
  let needDownload = true;
  if (existsSync(cachedArchive)) {
    const actual = await sha256File(cachedArchive);
    if (actual === spec.nodeSha256) {
      needDownload = false;
    } else {
      rmSync(cachedArchive, { force: true });
    }
  }
  if (needDownload) {
    const tmpArchive = `${cachedArchive}.tmp.${process.pid}`;
    run("curl", [
      "--fail",
      "--location",
      "--silent",
      "--show-error",
      "--retry",
      "3",
      "--output",
      tmpArchive,
      `${NODE_DIST_BASE}/${spec.nodeTarball}`,
    ]);
    const actual = await sha256File(tmpArchive);
    if (actual !== spec.nodeSha256) {
      rmSync(tmpArchive, { force: true });
      throw new Error(`Node tarball SHA-256 mismatch for ${spec.nodeTarball}: expected ${spec.nodeSha256}, got ${actual}`);
    }
    execFileSync("mv", ["-f", tmpArchive, cachedArchive]);
  }

  const targetExtractRoot = join(unpackDir, `node-${targetKey}`);
  mkdirSync(targetExtractRoot, { recursive: true });
  run("tar", ["-xJf", cachedArchive, "-C", targetExtractRoot]);
  const extractedBase = join(targetExtractRoot, spec.nodeExtractDir);
  return {
    nodeBinary: join(extractedBase, "bin", "node"),
    licenseFile: join(extractedBase, "LICENSE"),
  };
}

export function walkFiles(dir, base = dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in packaged app tree: ${full}`);
    }
    const rel = relative(base, full).replace(/\\/g, "/");
    if (st.isDirectory()) {
      walkFiles(full, base, out);
    } else {
      if (rel.endsWith(".node")) {
        throw new Error(`Unexpected native .node addon in coordinator package: ${rel}`);
      }
      out.push({ full, rel });
    }
  }
  return out;
}

export function computeSourceDigest(appDir) {
  const hash = createHash("sha256");
  const files = walkFiles(join(appDir, "src")).concat([{ full: join(appDir, "package.json"), rel: "package.json" }]);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  for (const file of files) {
    hash.update(file.rel + "\0");
    hash.update(readFileSync(file.full));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function deployProdDependencies(repoRoot, deployDir, coordinatorPkgJson) {
  const args = [
    "--filter",
    "@deepbot/coordinator",
    "deploy",
    "--prod",
    "--legacy",
    "--config.node-linker=hoisted",
    deployDir,
  ];
  try {
    run("pnpm", [...args.slice(0, 4), "--offline", ...args.slice(4)], { cwd: repoRoot });
  } catch {
    run("pnpm", args, { cwd: repoRoot });
  }

  const deployedPkg = JSON.parse(readFileSync(join(deployDir, "package.json"), "utf8"));
  assert.deepEqual(deployedPkg.dependencies, coordinatorPkgJson.dependencies);

  const nmDir = join(deployDir, "node_modules");
  assert(existsSync(nmDir), "Missing deployed node_modules directory");
  for (const devPkg of Object.keys(coordinatorPkgJson.devDependencies ?? {})) {
    assert(!existsSync(join(nmDir, devPkg)), `devDependency leaked into production deploy: ${devPkg}`);
  }
  for (const [dep, expectedRange] of Object.entries(coordinatorPkgJson.dependencies ?? {})) {
    const depPkgPath = join(nmDir, dep, "package.json");
    assert(existsSync(depPkgPath), `Missing production dependency: ${dep}`);
    const depPkg = JSON.parse(readFileSync(depPkgPath, "utf8"));
    assert.equal(depPkg.version, expectedRange, `Unexpected version for ${dep}`);
  }
}

export function stageCoordinatorApp(repoRoot, sourceDir, workDir, pkgJson, { stripPnpmArtifacts = false } = {}) {
  const prodDeployDir = join(workDir, "prod-deploy");
  deployProdDependencies(repoRoot, prodDeployDir, pkgJson);

  const stagedAppDir = join(workDir, "staged-app");
  mkdirSync(stagedAppDir, { recursive: true });
  cpSync(join(sourceDir, "src"), join(stagedAppDir, "src"), { recursive: true, dereference: true });
  copyFileSync(join(sourceDir, "package.json"), join(stagedAppDir, "package.json"));
  cpSync(join(prodDeployDir, "node_modules"), join(stagedAppDir, "node_modules"), {
    recursive: true,
    dereference: true,
    ...(stripPnpmArtifacts
      ? { filter: (p) => ![".pnpm", ".modules.yaml", ".bin"].includes(basename(p)) }
      : {}),
  });
  const appFiles = walkFiles(stagedAppDir);
  const sourceDigest = computeSourceDigest(stagedAppDir);
  return { stagedAppDir, appFiles, sourceDigest };
}

export function assertTarEntriesClean(archivePath, tarFlags, extraPatterns = []) {
  const patterns = extraPatterns.length ? [...FORBIDDEN_ARCHIVE_PATTERNS, ...extraPatterns] : FORBIDDEN_ARCHIVE_PATTERNS;
  const entries = capture("tar", [tarFlags, archivePath])
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  assert(entries.length > 0, `Empty archive: ${archivePath}`);
  for (const entry of entries) {
    for (const pattern of patterns) {
      if (pattern.test(entry)) {
        throw new Error(`Archive hygiene check failed on ${archivePath}: forbidden entry "${entry}" matched ${pattern}`);
      }
    }
  }
  return entries;
}

export function readCoordinatorBuildContext(args, scriptDir) {
  const repoRoot = resolve(scriptDir, "../..");
  const sourceDir = resolve(argValue(args, "--source-dir") ?? join(repoRoot, "packages/coordinator"));
  const pkgJson = JSON.parse(readFileSync(join(sourceDir, "package.json"), "utf8"));
  assert.equal(pkgJson.name, "@deepbot/coordinator", `Unexpected package name in ${sourceDir}`);

  const version = (argValue(args, "--version") ?? String(pkgJson.version)).trim();
  if (!/^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z]+)*$/.test(version)) {
    throw new Error(`Invalid release version "${version}". Expected semver like 0.1.0 or 0.1.1-rc1.`);
  }

  let gitHead = "unknown";
  let gitDirty = false;
  try {
    gitHead = capture("git", ["rev-parse", "HEAD"], { cwd: repoRoot });
    gitDirty =
      capture("git", ["status", "--porcelain", "--", "packages/coordinator", "scripts/coordinator"], {
        cwd: repoRoot,
      }).length > 0;
  } catch {
    // Git metadata is informational only.
  }

  return { repoRoot, sourceDir, pkgJson, version, gitHead, gitDirty, builtAt: new Date().toISOString() };
}
