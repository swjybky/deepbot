#!/usr/bin/env node
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";

const NODE_VERSION = "24.22.1";
const NODE_DIST_BASE = `https://nodejs.org/dist/v${NODE_VERSION}`;
const NODE_X64_TARBALL = `node-v${NODE_VERSION}-linux-x64.tar.xz`;
const NODE_X64_SHA256 = "6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6";
const NODE_X64_EXTRACT_DIR = `node-v${NODE_VERSION}-linux-x64`;

const BASE_IMAGE = {
  ref: "debian:bookworm-slim",
  platform: "linux/amd64",
  manifestDigest: "sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f",
  layerBlobDigest: "sha256:b1dd3d113aab1041fd80cc61d9db7ffbc058f756bf46fc149a0d9aa8b85935f4",
  layerDiffId: "sha256:606229031e76a82c486df00d2565c45a89bb848a4df0fb315d9c4c47b3682530",
  layerCompressedSize: 28247960,
  cacheFile: "debian-bookworm-slim-amd64-b1dd3d113aab.tar.gz",
};

const CONTAINER_UID = 10001;
const CONTAINER_GID = 10001;
const DETERMINISTIC_MTIME = "UTC 2026-11-26 00:00:00";

const FORBIDDEN_ARCHIVE_PATTERNS = [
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
  /(^|\/)(?:\.pnpm|\.modules\.yaml|\.bin)(\/|$)/,
  /^\/home\//,
  /^\/Users\//,
  /(^|\/)\.\.(\/|$)/,
];

function argValue(args, name) {
  const index = args.indexOf(name);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { stdio: "inherit", ...options });
}

function capture(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function compareSemverTuple(a, b) {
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

function maxSymbolVersions(versionLines) {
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

function inspectElfCompatibility(nodeBinaryPath) {
  const cEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
  const headerOut = capture("readelf", ["-h", nodeBinaryPath], { env: cEnv });
  const machineLine = headerOut.split("\n").find((line) => line.includes("Machine:"));
  assert(
    machineLine && machineLine.includes("Advanced Micro Devices X86-64"),
    `ELF architecture mismatch for ${nodeBinaryPath}: ${machineLine ?? "unknown"}`,
  );

  const notesOut = capture("readelf", ["-n", nodeBinaryPath], { env: cEnv });
  const abiMatch = /OS:\s+Linux,\s+ABI:\s+([0-9.]+)/.exec(notesOut);
  const elfAbiTag = abiMatch?.[1] ?? "unknown";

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
    elfMachine: "Advanced Micro Devices X86-64",
    elfAbiTag,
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

async function ensureNodeX64Binary(cacheDir, unpackDir) {
  mkdirSync(cacheDir, { recursive: true });
  const cachedArchive = join(cacheDir, NODE_X64_TARBALL);
  let needDownload = true;
  if (existsSync(cachedArchive)) {
    const actual = await sha256File(cachedArchive);
    if (actual === NODE_X64_SHA256) {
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
      `${NODE_DIST_BASE}/${NODE_X64_TARBALL}`,
    ]);
    const actual = await sha256File(tmpArchive);
    if (actual !== NODE_X64_SHA256) {
      rmSync(tmpArchive, { force: true });
      throw new Error(`Node tarball SHA-256 mismatch: expected ${NODE_X64_SHA256}, got ${actual}`);
    }
    execFileSync("mv", ["-f", tmpArchive, cachedArchive]);
  }

  const targetExtractRoot = join(unpackDir, "node-linux-x64");
  mkdirSync(targetExtractRoot, { recursive: true });
  run("tar", ["-xJf", cachedArchive, "-C", targetExtractRoot]);
  const extractedBase = join(targetExtractRoot, NODE_X64_EXTRACT_DIR);
  return {
    nodeBinary: join(extractedBase, "bin", "node"),
    licenseFile: join(extractedBase, "LICENSE"),
  };
}

async function ensureBaseLayer(cacheDir, workDir) {
  mkdirSync(cacheDir, { recursive: true });
  const cachedGz = join(cacheDir, BASE_IMAGE.cacheFile);
  const expectedCompressedHex = BASE_IMAGE.layerBlobDigest.replace(/^sha256:/, "");
  let needDownload = true;
  if (existsSync(cachedGz)) {
    const actual = await sha256File(cachedGz);
    if (actual === expectedCompressedHex) {
      needDownload = false;
    } else {
      rmSync(cachedGz, { force: true });
    }
  }
  if (needDownload) {
    const tokenJson = capture("curl", [
      "--fail",
      "--silent",
      "--show-error",
      "--retry",
      "3",
      "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/debian:pull",
    ]);
    const token = JSON.parse(tokenJson).token;
    assert(typeof token === "string" && token.length > 0, "Failed to obtain anonymous Docker Hub pull token");
    const tmpGz = `${cachedGz}.tmp.${process.pid}`;
    run("curl", [
      "--fail",
      "--location",
      "--silent",
      "--show-error",
      "--retry",
      "3",
      "-H",
      `Authorization: Bearer ${token}`,
      "--output",
      tmpGz,
      `https://registry-1.docker.io/v2/library/debian/blobs/${BASE_IMAGE.layerBlobDigest}`,
    ]);
    const actual = await sha256File(tmpGz);
    if (actual !== expectedCompressedHex) {
      rmSync(tmpGz, { force: true });
      throw new Error(`Base layer SHA-256 mismatch: expected ${expectedCompressedHex}, got ${actual}`);
    }
    execFileSync("mv", ["-f", tmpGz, cachedGz]);
  }

  const layer1Tar = join(workDir, "layer1.tar");
  await pipeline(createReadStream(cachedGz), createGunzip(), createWriteStream(layer1Tar));
  const actualDiffId = `sha256:${await sha256File(layer1Tar)}`;
  assert.equal(
    actualDiffId,
    BASE_IMAGE.layerDiffId,
    `Uncompressed base layer diff_id mismatch: expected ${BASE_IMAGE.layerDiffId}, got ${actualDiffId}`,
  );
  return layer1Tar;
}

function inspectBaseLayerEntries(layer1Tar, workDir) {
  const entries = capture("tar", ["-tf", layer1Tar])
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const findEntry = (suffix) =>
    entries.find((entry) => entry === suffix || entry === `./${suffix}`);

  const passwdEntry = findEntry("etc/passwd");
  const groupEntry = findEntry("etc/group");
  const libcEntry = findEntry("usr/lib/x86_64-linux-gnu/libc.so.6");
  const libstdcxxEntry = entries.find(
    (entry) =>
      /^(\.\/)?usr\/lib\/x86_64-linux-gnu\/libstdc\+\+\.so\.6\.0\.[0-9]+$/.test(entry),
  );
  assert(passwdEntry, "Missing etc/passwd in base image layer");
  assert(groupEntry, "Missing etc/group in base image layer");
  assert(libcEntry, "Missing usr/lib/x86_64-linux-gnu/libc.so.6 in base image layer");
  assert(libstdcxxEntry, "Missing libstdc++.so.6 in base image layer");

  const probeDir = join(workDir, "base-probe");
  mkdirSync(probeDir, { recursive: true });
  run("tar", ["-xf", layer1Tar, "-C", probeDir, passwdEntry, groupEntry, libcEntry, libstdcxxEntry]);

  const cEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
  const libcPath = join(probeDir, libcEntry.replace(/^\.\//, ""));
  const libstdcxxPath = join(probeDir, libstdcxxEntry.replace(/^\.\//, ""));

  const libcNotes = capture("readelf", ["-n", libcPath], { env: cEnv });
  const libcAbiMatch = /OS:\s+Linux,\s+ABI:\s+([0-9.]+)/.exec(libcNotes);
  const libcVersionOut = capture("readelf", ["-V", libcPath], { env: cEnv });
  const libcSymbols = new Set();
  for (const line of libcVersionOut.split("\n")) {
    for (const match of line.matchAll(/Name:\s+(GLIBC_[0-9.]+)/g)) {
      if (match[1]) libcSymbols.add(match[1]);
    }
  }
  const libcMax = maxSymbolVersions([...libcSymbols]);

  const cxxVersionOut = capture("readelf", ["-V", libstdcxxPath], { env: cEnv });
  const cxxSymbols = new Set();
  for (const line of cxxVersionOut.split("\n")) {
    for (const match of line.matchAll(/Name:\s+((?:GLIBCXX|CXXABI)_[0-9.]+)/g)) {
      if (match[1]) cxxSymbols.add(match[1]);
    }
  }
  const cxxMax = maxSymbolVersions([...cxxSymbols]);
  assert(cxxSymbols.has("GLIBCXX_3.4.21"), "Base image libstdc++ lacks GLIBCXX_3.4.21");
  assert(cxxSymbols.has("CXXABI_1.3.11"), "Base image libstdc++ lacks CXXABI_1.3.11");

  return {
    passwdContent: readFileSync(join(probeDir, passwdEntry.replace(/^\.\//, "")), "utf8"),
    groupContent: readFileSync(join(probeDir, groupEntry.replace(/^\.\//, "")), "utf8"),
    baseCompatibility: {
      glibcMaxSymbol: libcMax.GLIBC ?? "unknown",
      libcAbiTag: libcAbiMatch?.[1] ?? "unknown",
      libstdcxxMaxSymbol: cxxMax.GLIBCXX ?? "unknown",
      cxxabiMaxSymbol: cxxMax.CXXABI ?? "unknown",
    },
  };
}

function walkFiles(dir, base = dir, out = []) {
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

function computeSourceDigest(appDir) {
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

function deployProdDependencies(repoRoot, deployDir, coordinatorPkgJson) {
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

function assertTarEntriesClean(archivePath, tarFlags) {
  const entries = capture("tar", [tarFlags, archivePath])
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  assert(entries.length > 0, `Empty archive: ${archivePath}`);
  for (const entry of entries) {
    for (const pattern of FORBIDDEN_ARCHIVE_PATTERNS) {
      if (pattern.test(entry)) {
        throw new Error(`Archive hygiene check failed on ${archivePath}: forbidden entry "${entry}" matched ${pattern}`);
      }
    }
  }
  return entries;
}

function buildPasswdAndGroup(basePasswd, baseGroup) {
  const passwdLines = basePasswd.split("\n").filter((line) => line.length > 0);
  if (!passwdLines.some((line) => line.startsWith("deepbot:") || line.includes(`:${CONTAINER_UID}:`))) {
    passwdLines.push(
      `deepbot:x:${CONTAINER_UID}:${CONTAINER_GID}:DeepBot Coordinator:/opt/deepbot-coordinator:/usr/sbin/nologin`,
    );
  }
  const groupLines = baseGroup.split("\n").filter((line) => line.length > 0);
  if (!groupLines.some((line) => line.startsWith("deepbot:") || line.endsWith(`:${CONTAINER_GID}:`))) {
    groupLines.push(`deepbot:x:${CONTAINER_GID}:`);
  }
  return {
    passwd: `${passwdLines.join("\n")}\n`,
    group: `${groupLines.join("\n")}\n`,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`用法：node scripts/coordinator/package-docker.mjs [选项]
  --version <版本>       发布版本号（默认读取 packages/coordinator/package.json）
  --out <输出目录>       默认 dist/coordinator-release/<版本>/docker
  --node-cache <目录>    上游制品缓存目录，默认 ~/.cache/deepbot-coordinator-packager
  --source-dir <目录>    可选覆盖 Coordinator 源码目录（默认 packages/coordinator）`);
    return;
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "../..");
  const sourceDir = resolve(argValue(args, "--source-dir") ?? join(repoRoot, "packages/coordinator"));
  const pkgJson = JSON.parse(readFileSync(join(sourceDir, "package.json"), "utf8"));
  assert.equal(pkgJson.name, "@deepbot/coordinator", `Unexpected package name in ${sourceDir}`);

  const version = (argValue(args, "--version") ?? String(pkgJson.version)).trim();
  if (!/^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z]+)*$/.test(version)) {
    throw new Error(`Invalid release version "${version}". Expected semver like 0.1.0 or 0.1.1-rc1.`);
  }

  const outDir = resolve(argValue(args, "--out") ?? join(repoRoot, "dist/coordinator-release", version, "docker"));
  const nodeCacheDir = resolve(argValue(args, "--node-cache") ?? join(homedir(), ".cache/deepbot-coordinator-packager"));
  const workDir = mkdtempSync(join(tmpdir(), "deepbot-coord-docker-"));

  try {
    const prodDeployDir = join(workDir, "prod-deploy");
    deployProdDependencies(repoRoot, prodDeployDir, pkgJson);

    const stagedAppDir = join(workDir, "staged-app");
    mkdirSync(stagedAppDir, { recursive: true });
    cpSync(join(sourceDir, "src"), join(stagedAppDir, "src"), { recursive: true, dereference: true });
    copyFileSync(join(sourceDir, "package.json"), join(stagedAppDir, "package.json"));
    cpSync(join(prodDeployDir, "node_modules"), join(stagedAppDir, "node_modules"), {
      recursive: true,
      dereference: true,
      filter: path => ![".pnpm", ".modules.yaml", ".bin"].includes(basename(path)),
    });
    const appFiles = walkFiles(stagedAppDir);
    const sourceDigest = computeSourceDigest(stagedAppDir);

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

    const dockerGuidePath = join(repoRoot, "packages/coordinator/DEPLOY-DOCKER.md");
    assert(existsSync(dockerGuidePath), `Missing Docker deployment guide: ${dockerGuidePath}`);
    const deployAssetDir = join(repoRoot, "packages/coordinator/deploy");
    const builtAt = new Date().toISOString();

    const { nodeBinary, licenseFile } = await ensureNodeX64Binary(nodeCacheDir, workDir);
    const nodeCompat = inspectElfCompatibility(nodeBinary);

    const layer1Tar = await ensureBaseLayer(nodeCacheDir, workDir);
    const { passwdContent, groupContent, baseCompatibility } = inspectBaseLayerEntries(layer1Tar, workDir);
    const { passwd: nextPasswd, group: nextGroup } = buildPasswdAndGroup(passwdContent, groupContent);

    const imageRepo = "deepbot-coordinator";
    const imageTag = version;
    const imageRef = `${imageRepo}:${imageTag}`;
    const imageTarName = `deepbot-coordinator-${version}-linux-amd64.image.tar`;

    const releaseMetadata = {
      format: "docker-image-v1",
      name: "@deepbot/coordinator",
      version,
      target: "linux-amd64",
      arch: "amd64",
      imageRepo,
      imageTag,
      imageRef,
      imageFile: imageTarName,
      nodeVersion: NODE_VERSION,
      sourceDigest,
      gitHead,
      gitDirty,
      builtAt,
      baseImage: {
        ref: BASE_IMAGE.ref,
        platform: BASE_IMAGE.platform,
        manifestDigest: BASE_IMAGE.manifestDigest,
        layerBlobDigest: BASE_IMAGE.layerBlobDigest,
        layerDiffId: BASE_IMAGE.layerDiffId,
        compatibility: baseCompatibility,
      },
      nodeCompatibility: nodeCompat,
      appFileCount: appFiles.length,
    };

    // Layer 2: runtime binary, licenses, non-root user entry, and writable mountpoints (10001:10001).
    // Never create top-level bin/lib/lib64/sbin here because debian:bookworm-slim is usrmerge.
    const layer2Root = join(workDir, "layer2-root");
    mkdirSync(join(layer2Root, "etc"), { recursive: true, mode: 0o755 });
    mkdirSync(join(layer2Root, "opt/deepbot-coordinator/runtime/bin"), { recursive: true, mode: 0o755 });
    writeFileSync(join(layer2Root, "etc/passwd"), nextPasswd, { mode: 0o644 });
    writeFileSync(join(layer2Root, "etc/group"), nextGroup, { mode: 0o644 });
    chmodSync(join(layer2Root, "etc/passwd"), 0o644);
    chmodSync(join(layer2Root, "etc/group"), 0o644);
    copyFileSync(nodeBinary, join(layer2Root, "opt/deepbot-coordinator/runtime/bin/node"));
    chmodSync(join(layer2Root, "opt/deepbot-coordinator/runtime/bin/node"), 0o755);
    copyFileSync(licenseFile, join(layer2Root, "opt/deepbot-coordinator/LICENSE-Node"));
    chmodSync(join(layer2Root, "opt/deepbot-coordinator/LICENSE-Node"), 0o644);
    copyFileSync(join(repoRoot, "LICENSE"), join(layer2Root, "opt/deepbot-coordinator/LICENSE-DeepBot"));
    chmodSync(join(layer2Root, "opt/deepbot-coordinator/LICENSE-DeepBot"), 0o644);

    const layer2UidRoot = join(workDir, "layer2-uid");
    mkdirSync(join(layer2UidRoot, "data"), { recursive: true, mode: 0o700 });
    mkdirSync(join(layer2UidRoot, "backups"), { recursive: true, mode: 0o700 });
    chmodSync(join(layer2UidRoot, "data"), 0o700);
    chmodSync(join(layer2UidRoot, "backups"), 0o700);

    const layer2Tar = join(workDir, "layer2.tar");
    run("tar", [
      "--sort=name",
      "--numeric-owner",
      "--owner=0",
      "--group=0",
      `--mtime=${DETERMINISTIC_MTIME}`,
      "-cf",
      layer2Tar,
      "-C",
      layer2Root,
      "etc",
      "opt",
    ]);
    run("tar", [
      "--sort=name",
      "--numeric-owner",
      `--owner=${CONTAINER_UID}`,
      `--group=${CONTAINER_GID}`,
      `--mtime=${DETERMINISTIC_MTIME}`,
      "-rf",
      layer2Tar,
      "-C",
      layer2UidRoot,
      "data",
      "backups",
    ]);
    assertTarEntriesClean(layer2Tar, "-tf");
    const layer2DiffIdHex = await sha256File(layer2Tar);

    // Layer 3: Coordinator application code, production deps (ws), and release metadata.
    const layer3Root = join(workDir, "layer3-root");
    mkdirSync(join(layer3Root, "opt/deepbot-coordinator"), { recursive: true, mode: 0o755 });
    cpSync(stagedAppDir, join(layer3Root, "opt/deepbot-coordinator/app"), {
      recursive: true,
      dereference: true,
    });
    writeFileSync(
      join(layer3Root, "opt/deepbot-coordinator/release.json"),
      JSON.stringify(releaseMetadata, null, 2) + "\n",
      { mode: 0o644 },
    );

    const layer3Tar = join(workDir, "layer3.tar");
    run("tar", [
      "--sort=name",
      "--numeric-owner",
      "--mode=u+rwX,go+rX,go-w",
      "--owner=0",
      "--group=0",
      `--mtime=${DETERMINISTIC_MTIME}`,
      "-cf",
      layer3Tar,
      "-C",
      layer3Root,
      "opt/deepbot-coordinator/app",
      "opt/deepbot-coordinator/release.json",
    ]);
    assertTarEntriesClean(layer3Tar, "-tf");
    const layer3DiffIdHex = await sha256File(layer3Tar);

    const layer1DiffIdHex = BASE_IMAGE.layerDiffId.replace(/^sha256:/, "");
    const imageConfigObj = {
      architecture: "amd64",
      os: "linux",
      created: "2026-11-26T00:00:00Z",
      config: {
        User: `${CONTAINER_UID}:${CONTAINER_GID}`,
        ExposedPorts: { "8787/tcp": {} },
        Env: [
          "PATH=/opt/deepbot-coordinator/runtime/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          "DEEPBOT_COORDINATOR_DB=/data/coordinator.sqlite",
          "DEEPBOT_COORDINATOR_HOST=0.0.0.0",
          "DEEPBOT_COORDINATOR_PORT=8787",
          "DEEPBOT_COORDINATOR_SINGLE_ACCOUNT=1",
          `DEEPBOT_COORDINATOR_RELEASE_VERSION=${version}`,
        ],
        Entrypoint: [
          "/opt/deepbot-coordinator/runtime/bin/node",
          "/opt/deepbot-coordinator/app/src/cli.ts",
        ],
        Cmd: ["serve"],
        Volumes: { "/data": {} },
        WorkingDir: "/opt/deepbot-coordinator/app",
        StopSignal: "SIGTERM",
        Healthcheck: {
          Test: [
            "CMD",
            "/opt/deepbot-coordinator/runtime/bin/node",
            "/opt/deepbot-coordinator/app/src/cli.ts",
            "healthcheck",
            "--host",
            "127.0.0.1",
            "--port",
            "8787",
            "--timeout-ms",
            "2500",
            "--expect-release",
            version,
          ],
          Interval: 15_000_000_000,
          Timeout: 5_000_000_000,
          StartPeriod: 5_000_000_000,
          Retries: 3,
        },
        Labels: {
          "org.opencontainers.image.title": "DeepBot Coordinator",
          "org.opencontainers.image.version": version,
          "org.opencontainers.image.source": "packages/coordinator",
          "org.opencontainers.image.licenses": "Apache-2.0",
        },
      },
      rootfs: {
        type: "layers",
        diff_ids: [
          `sha256:${layer1DiffIdHex}`,
          `sha256:${layer2DiffIdHex}`,
          `sha256:${layer3DiffIdHex}`,
        ],
      },
      history: [
        {
          created: "2026-11-23T00:00:00Z",
          created_by: `${BASE_IMAGE.ref}@${BASE_IMAGE.manifestDigest}`,
        },
        {
          created: "2026-11-26T00:00:00Z",
          created_by: `Node.js v${NODE_VERSION} linux-x64 + non-root user deepbot (${CONTAINER_UID}:${CONTAINER_GID})`,
        },
        {
          created: "2026-11-26T00:00:00Z",
          created_by: `DeepBot Coordinator @deepbot/coordinator ${version}`,
        },
      ],
    };

    const configBuf = Buffer.from(JSON.stringify(imageConfigObj) + "\n", "utf8");
    const configSha256 = sha256Buffer(configBuf);
    const configFileName = `${configSha256}.json`;

    const imageStagingDir = join(workDir, "docker-image-save");
    mkdirSync(join(imageStagingDir, layer1DiffIdHex), { recursive: true });
    mkdirSync(join(imageStagingDir, layer2DiffIdHex), { recursive: true });
    mkdirSync(join(imageStagingDir, layer3DiffIdHex), { recursive: true });
    writeFileSync(join(imageStagingDir, configFileName), configBuf, { mode: 0o644 });
    copyFileSync(layer1Tar, join(imageStagingDir, layer1DiffIdHex, "layer.tar"));
    copyFileSync(layer2Tar, join(imageStagingDir, layer2DiffIdHex, "layer.tar"));
    copyFileSync(layer3Tar, join(imageStagingDir, layer3DiffIdHex, "layer.tar"));

    const dockerManifestJson = [
      {
        Config: configFileName,
        RepoTags: [imageRef],
        Layers: [
          `${layer1DiffIdHex}/layer.tar`,
          `${layer2DiffIdHex}/layer.tar`,
          `${layer3DiffIdHex}/layer.tar`,
        ],
      },
    ];
    writeFileSync(
      join(imageStagingDir, "manifest.json"),
      JSON.stringify(dockerManifestJson, null, 2) + "\n",
      { mode: 0o644 },
    );
    writeFileSync(
      join(imageStagingDir, "repositories"),
      JSON.stringify({ [imageRepo]: { [imageTag]: layer3DiffIdHex } }, null, 2) + "\n",
      { mode: 0o644 },
    );

    const bundleName = `deepbot-coordinator-${version}-docker-linux-amd64`;
    const bundleRoot = join(workDir, bundleName);
    mkdirSync(join(bundleRoot, "bin"), { recursive: true });
    mkdirSync(join(bundleRoot, "deploy"), { recursive: true });
    mkdirSync(join(bundleRoot, "image"), { recursive: true });

    const imageTarPath = join(bundleRoot, "image", imageTarName);
    run("tar", [
      "--sort=name",
      "--numeric-owner",
      "--owner=0",
      "--group=0",
      `--mtime=${DETERMINISTIC_MTIME}`,
      "-cf",
      imageTarPath,
      "-C",
      imageStagingDir,
      configFileName,
      layer1DiffIdHex,
      layer2DiffIdHex,
      layer3DiffIdHex,
      "manifest.json",
      "repositories",
    ]);
    const imageTarSha256 = await sha256File(imageTarPath);
    const imageTarSizeBytes = statSync(imageTarPath).size;
    writeFileSync(join(bundleRoot, "image", "IMAGE.sha256"), `${imageTarSha256}  ${imageTarName}\n`, { mode: 0o644 });

    releaseMetadata.imageTarSha256 = imageTarSha256;
    releaseMetadata.imageTarSizeBytes = imageTarSizeBytes;
    releaseMetadata.imageConfigDigest = `sha256:${configSha256}`;

    copyFileSync(join(scriptDir, "deploy-docker.sh"), join(bundleRoot, "deploy-docker.sh"));
    chmodSync(join(bundleRoot, "deploy-docker.sh"), 0o755);
    copyFileSync(dockerGuidePath, join(bundleRoot, "README-DOCKER.md"));
    chmodSync(join(bundleRoot, "README-DOCKER.md"), 0o644);
    copyFileSync(join(dirname(dockerGuidePath), "UPGRADE-DOCKER.md"), join(bundleRoot, "UPGRADE-DOCKER.md"));
    copyFileSync(join(scriptDir, "check-gateway.mjs"), join(bundleRoot, "check-gateway.mjs"));
    writeFileSync(join(bundleRoot, "release.json"), JSON.stringify(releaseMetadata, null, 2) + "\n", { mode: 0o644 });
    copyFileSync(join(scriptDir, "coordctl-docker.sh"), join(bundleRoot, "bin/coordctl-docker.sh"));
    chmodSync(join(bundleRoot, "bin/coordctl-docker.sh"), 0o755);
    for (const name of ["Caddyfile", "nginx.conf.example", "Dockerfile"]) {
      copyFileSync(join(deployAssetDir, name), join(bundleRoot, "deploy", name));
      chmodSync(join(bundleRoot, "deploy", name), 0o644);
    }

    mkdirSync(outDir, { recursive: true });
    const bundleArchiveName = `${bundleName}.tar.gz`;
    const bundleArchivePath = join(outDir, bundleArchiveName);
    run("tar", [
      "--numeric-owner",
      "--owner=0",
      "--group=0",
      "-czf",
      bundleArchivePath,
      "-C",
      workDir,
      bundleName,
    ]);

    const outerEntries = assertTarEntriesClean(bundleArchivePath, "-tzf");
    const bundleSha256 = await sha256File(bundleArchivePath);
    const bundleSizeBytes = statSync(bundleArchivePath).size;

    writeFileSync(join(outDir, "SHA256SUMS"), `${bundleSha256}  ${bundleArchiveName}\n`);
    copyFileSync(dockerGuidePath, join(outDir, "README-DOCKER.md"));
    copyFileSync(join(bundleRoot, "UPGRADE-DOCKER.md"), join(outDir, "UPGRADE-DOCKER.md"));

    const manifest = {
      format: "docker-bundle-v1",
      name: "@deepbot/coordinator",
      version,
      builtAt,
      gitHead,
      gitDirty,
      sourceDigest,
      nodeVersion: NODE_VERSION,
      artifact: {
        target: "linux-amd64",
        arch: "amd64",
        file: bundleArchiveName,
        path: bundleArchivePath,
        sha256: bundleSha256,
        sizeBytes: bundleSizeBytes,
        entryCount: outerEntries.length,
        imageRef,
        imageFile: imageTarName,
        imageTarSha256,
        imageTarSizeBytes,
        imageConfigDigest: `sha256:${configSha256}`,
        layerDiffIds: [
          `sha256:${layer1DiffIdHex}`,
          `sha256:${layer2DiffIdHex}`,
          `sha256:${layer3DiffIdHex}`,
        ],
        baseImage: releaseMetadata.baseImage,
        nodeCompatibility: nodeCompat,
        defaultSecurityOptions: {
          user: `${CONTAINER_UID}:${CONTAINER_GID}`,
          readOnlyRootfs: true,
          tmpfs: "/tmp:rw,noexec,nosuid,size=64m",
          capDrop: ["ALL"],
          noNewPrivileges: true,
          seccompProfile: "docker-default",
          pidsLimit: 256,
          pullPolicy: "never",
        },
      },
    };
    writeFileSync(join(outDir, "docker-build-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    console.log(JSON.stringify(manifest, null, 2));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
