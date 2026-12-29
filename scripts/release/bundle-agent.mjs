// Bundles the Agent into a few JavaScript files for release packages.
// Development keeps running packages/agent/src directly.
import { strict as assert } from "node:assert";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { json } from "./common.mjs";

const root = resolve(import.meta.dirname, "../..");
const source = join(root, "packages/agent");

/** The entry file inside the bundled Agent folder. `sidecar.rs` starts the same path. */
// models.ts looks for .env files four levels above its own folder, src/runtime.
// The same depth here keeps that lookup inside the application folder.
export const agentEntry = join("dist", "app", "main.js");

function packageDirectory(from, name) {
  for (let folder = from; ; folder = dirname(folder)) {
    const path = join(folder, "node_modules", name);
    // pnpm links packages, and their own dependencies sit next to the real folder.
    if (existsSync(join(path, "package.json"))) return realpathSync(path);
    assert(folder !== dirname(folder), `Package not installed: ${name}`);
  }
}

// pi-ai loads these modules through variable specifiers, which bundlers cannot follow.
// Every specifier becomes an entry file next to the chunk that imports it.
function variableImports(file) {
  const names = [...readFileSync(file, "utf8").matchAll(/import(?:OAuthModule|NodeOnlyApi)\("\.\/([\w-]+)\.ts"\)/g)]
    .map(([, name]) => name);
  assert(names.length, `No variable imports found in ${file}`);
  return names.map((name) => join(dirname(file), `${name}.js`));
}

function licenses(inputs) {
  const folders = new Set();
  for (const input of inputs) {
    const path = resolve(root, input);
    const marker = `${sep}node_modules${sep}`;
    const index = path.lastIndexOf(marker);
    if (index < 0) continue;
    const parts = path.slice(index + marker.length).split(sep);
    folders.add(join(path.slice(0, index + marker.length), ...parts.slice(0, parts[0].startsWith("@") ? 2 : 1)));
  }
  const notices = new Map();
  for (const folder of folders) {
    const { name, version, license } = json(join(folder, "package.json"));
    const files = readdirSync(folder, { withFileTypes: true })
      .filter((file) => file.isFile() && /^(licen[cs]e|copying|notice)/i.test(file.name)).map((file) => file.name).sort();
    notices.set(`${name}@${version}`, [`${name} ${version} (${license ?? "see below"})`,
      ...files.map((file) => readFileSync(join(folder, file), "utf8").trim())].join("\n\n"));
  }
  return [...notices.keys()].sort().map((key) => notices.get(key)).join(`\n\n${"-".repeat(72)}\n\n`) + "\n";
}

export async function bundleAgent(output) {
  assert(!existsSync(output), `Output already exists: ${output}`);
  const manifest = json(join(source, "package.json"));
  for (const [name, expected] of Object.entries(manifest.dependencies)) {
    if (expected.startsWith("workspace:")) continue;
    assert.equal(json(join(packageDirectory(source, name), "package.json")).version, expected,
      `Run pnpm install. Unexpected installed version of ${name}`);
  }
  const ai = packageDirectory(source, "@earendil-works/pi-ai");
  const codemode = packageDirectory(source, "@earendil-works/pi-codemode");
  const durable = packageDirectory(source, "@earendil-works/pi-durable");
  const entries = [
    join(source, "src/main.ts"),
    // Worker threads load these files by name, next to the chunk that starts them.
    join(codemode, "dist/runtime/worker.js"),
    join(durable, "dist/images/node-worker.js"),
    ...variableImports(join(ai, "dist/auth/oauth/load.js")),
    ...variableImports(join(ai, "dist/api/bedrock-converse-stream.lazy.js")),
  ];
  const names = entries.map((entry) => basename(entry).replace(/\.[jt]s$/, ""));
  assert.equal(new Set(names).size, names.length, "Duplicate entry names");

  const outdir = join(output, dirname(agentEntry));
  const { metafile, warnings } = await build({
    absWorkingDir: root,
    entryPoints: entries.map((entry, index) => ({ in: entry, out: names[index] })),
    outdir,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "node26",
    chunkNames: "[name]-[hash]",
    keepNames: true,
    minifySyntax: true,
    minifyWhitespace: true,
    legalComments: "none",
    metafile: true,
    logLevel: "warning",
    // Bundled CommonJS packages still call require() for Node built-ins.
    banner: { js: 'import{createRequire as __createRequire}from"node:module";const require=__createRequire(import.meta.url);' },
  });
  assert.deepEqual(warnings, []);

  // These two are read from disk through require.resolve().
  const assets = [
    [packageDirectory(codemode, "quickjs-wasi"), "quickjs.wasm"],
    [packageDirectory(durable, "@silvia-odwyer/photon"), "photon_rs_bg.wasm"],
  ];
  for (const [folder, file] of assets) {
    const target = join(output, "node_modules", json(join(folder, "package.json")).name);
    mkdirSync(target, { recursive: true });
    copyFileSync(join(folder, "package.json"), join(target, "package.json"));
    copyFileSync(join(folder, file), join(target, file));
  }
  writeFileSync(join(output, "package.json"), JSON.stringify({
    name: manifest.name, version: manifest.version, private: true, license: manifest.license, type: "module",
    main: agentEntry.split(sep).join("/"), dependencies: manifest.dependencies,
  }, null, 2) + "\n");
  writeFileSync(join(output, "LICENSES-THIRD-PARTY.txt"),
    licenses([...Object.keys(metafile.inputs), ...assets.map(([folder, file]) => join(folder, file))]));

  // Resolve from the output, so a renamed package file fails here and not in an installed app.
  const require = createRequire(join(outdir, "main.js"));
  for (const [folder, file] of assets) {
    const name = json(join(folder, "package.json")).name;
    assert(require.resolve(`${name}/${file}`).startsWith(output + sep), `${name}/${file} was not bundled`);
  }
  return { inputs: Object.keys(metafile.inputs).length, files: Object.keys(metafile.outputs).length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = resolve(process.argv[2] || "dist/release-agent");
  console.log(JSON.stringify({ output, ...await bundleAgent(output) }));
}
