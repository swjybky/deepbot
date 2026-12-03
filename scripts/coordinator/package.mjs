#!/usr/bin/env node
import { strict as assert } from "node:assert";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  argValue,
  assertTarEntriesClean,
  ensureNodeBinary,
  inspectElfCompatibility,
  NODE_VERSION,
  readCoordinatorBuildContext,
  run,
  sha256File,
  stageCoordinatorApp,
  TARGET_SPECS,
} from "./package-common.mjs";

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`用法：node scripts/coordinator/package.mjs [选项]
  --version <版本>       发布版本号（默认读取 packages/coordinator/package.json）
  --targets <目标列表>   逗号分隔，默认 linux-x64,linux-arm64
  --out <输出目录>       默认 dist/coordinator-release/<版本>
  --node-cache <目录>    Node 官方包缓存目录，默认 ~/.cache/deepbot-coordinator-packager
  --source-dir <目录>    可选覆盖 Coordinator 源码目录（默认 packages/coordinator）`);
    return;
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const { repoRoot, sourceDir, pkgJson, version, gitHead, gitDirty, builtAt } = readCoordinatorBuildContext(args, scriptDir);

  const targets = (argValue(args, "--targets") ?? "linux-x64,linux-arm64")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  for (const target of targets) {
    assert(target in TARGET_SPECS, `Unsupported target: ${target}`);
  }

  const outDir = resolve(argValue(args, "--out") ?? join(repoRoot, "dist/coordinator-release", version));
  const nodeCacheDir = resolve(argValue(args, "--node-cache") ?? join(homedir(), ".cache/deepbot-coordinator-packager"));
  const workDir = mkdtempSync(join(tmpdir(), "deepbot-coord-pkg-"));

  try {
    const { stagedAppDir, appFiles, sourceDigest } = stageCoordinatorApp(repoRoot, sourceDir, workDir, pkgJson);

    const deployGuidePath = join(repoRoot, "packages/coordinator/DEPLOY.md");
    const deployGuideFallback = join(sourceDir, "DEPLOY.md");
    const guideSrc = existsSync(deployGuidePath) ? deployGuidePath : deployGuideFallback;
    assert(existsSync(guideSrc), `Missing deployment guide: ${guideSrc}`);

    const deployAssetDir = join(repoRoot, "packages/coordinator/deploy");

    mkdirSync(outDir, { recursive: true });
    const artifactRecords = [];
    const shaLines = [];

    for (const targetKey of targets) {
      const spec = TARGET_SPECS[targetKey];
      const { nodeBinary, licenseFile } = await ensureNodeBinary(targetKey, nodeCacheDir, workDir);
      const compatibility = inspectElfCompatibility(nodeBinary, spec.elfMachine);

      const folderName = `deepbot-coordinator-${version}-${targetKey}`;
      const pkgRoot = join(workDir, folderName);
      const relRoot = join(pkgRoot, "release");
      mkdirSync(join(relRoot, "runtime/bin"), { recursive: true });
      mkdirSync(join(relRoot, "bin"), { recursive: true });
      mkdirSync(join(relRoot, "deploy"), { recursive: true });

      copyFileSync(join(scriptDir, "deploy.sh"), join(pkgRoot, "deploy.sh"));
      chmodSync(join(pkgRoot, "deploy.sh"), 0o755);
      copyFileSync(join(scriptDir, "lib-common.sh"), join(pkgRoot, "lib-common.sh"));
      chmodSync(join(pkgRoot, "lib-common.sh"), 0o644);
      copyFileSync(guideSrc, join(pkgRoot, "README-DEPLOY.md"));

      copyFileSync(nodeBinary, join(relRoot, "runtime/bin/node"));
      chmodSync(join(relRoot, "runtime/bin/node"), 0o755);
      copyFileSync(licenseFile, join(relRoot, "LICENSE-Node"));
      copyFileSync(join(repoRoot, "LICENSE"), join(relRoot, "LICENSE-DeepBot"));

      cpSync(stagedAppDir, join(relRoot, "app"), { recursive: true, dereference: true });

      copyFileSync(join(scriptDir, "coordctl.sh"), join(relRoot, "bin/coordctl.sh"));
      chmodSync(join(relRoot, "bin/coordctl.sh"), 0o755);
      copyFileSync(join(scriptDir, "lib-common.sh"), join(relRoot, "bin/lib-common.sh"));
      chmodSync(join(relRoot, "bin/lib-common.sh"), 0o644);

      for (const name of [
        "Caddyfile",
        "nginx.conf.example",
        "deepbot-coordinator-user.service.template",
        "deepbot-coordinator-system.service.template",
      ]) {
        copyFileSync(join(deployAssetDir, name), join(relRoot, "deploy", name));
      }

      const releaseMetadata = {
        name: "@deepbot/coordinator",
        version,
        target: targetKey,
        arch: spec.arch,
        nodeVersion: NODE_VERSION,
        sourceDigest,
        gitHead,
        gitDirty,
        builtAt,
        compatibility,
        appFileCount: appFiles.length,
      };
      writeFileSync(join(relRoot, "release.json"), JSON.stringify(releaseMetadata, null, 2) + "\n");

      const archiveName = `${folderName}.tar.gz`;
      const archivePath = join(outDir, archiveName);
      run("tar", ["--numeric-owner", "--owner=0", "--group=0", "-czf", archivePath, "-C", workDir, folderName]);

      const entryCount = assertTarEntriesClean(archivePath, "-tzf").length;
      const digest = await sha256File(archivePath);
      const sizeBytes = statSync(archivePath).size;
      shaLines.push(`${digest}  ${archiveName}`);
      artifactRecords.push({
        target: targetKey,
        arch: spec.arch,
        file: archiveName,
        path: archivePath,
        sha256: digest,
        sizeBytes,
        entryCount,
        nodeVersion: NODE_VERSION,
        nodeTarballSha256: spec.nodeSha256,
        compatibility,
      });
    }

    writeFileSync(join(outDir, "SHA256SUMS"), shaLines.join("\n") + "\n");
    copyFileSync(guideSrc, join(outDir, "README-DEPLOY.md"));

    const manifest = {
      name: "@deepbot/coordinator",
      version,
      builtAt,
      gitHead,
      gitDirty,
      sourceDigest,
      nodeVersion: NODE_VERSION,
      artifacts: artifactRecords,
    };
    writeFileSync(join(outDir, "build-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    console.log(JSON.stringify(manifest, null, 2));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
