import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const hostDir = join(mobileDir, "android-host");
const javaDir = join(hostDir, "java/app/deepbot/mobile");

const REQUIRED_CONFIG_CHANGES = [
  "keyboard",
  "keyboardHidden",
  "navigation",
  "orientation",
  "screenSize",
  "smallestScreenSize",
  "screenLayout",
  "density",
  "fontScale",
  "uiMode",
];

test("AndroidManifest keeps all 10 configChanges flags to prevent Activity recreation", () => {
  const manifest = readFileSync(join(hostDir, "AndroidManifest.xml"), "utf8");
  const match = /<activity[^>]*android:name="\.MainActivity"[^>]*android:configChanges="([^"]+)"/.exec(manifest);
  assert.ok(match, "MainActivity must declare android:configChanges");
  const flags = new Set(match[1].split("|").map(s => s.trim()).filter(Boolean));
  for (const required of REQUIRED_CONFIG_CHANGES) {
    assert.ok(flags.has(required), `AndroidManifest.xml missing configChanges flag: ${required}`);
  }
  assert.match(manifest, /android\.permission\.RECORD_AUDIO/);
});

test("MainActivity, PreviewFiles, and VoiceRecorder guard host and lifecycle callbacks against teardown races", () => {
  const main = readFileSync(join(javaDir, "MainActivity.java"), "utf8");
  const previews = readFileSync(join(javaDir, "PreviewFiles.java"), "utf8");
  const voice = readFileSync(join(javaDir, "VoiceRecorder.java"), "utf8");

  // Configuration changes refresh edge-to-edge bars and re-apply insets in place.
  assert.match(main, /public void onConfigurationChanged\(Configuration newConfig\)[\s\S]*?applyEdgeToEdge\(\);[\s\S]*?view\.requestApplyInsets\(\);/);

  // PreviewFiles and all background executor work route through MainActivity.background() with shutdown/RejectedExecutionException protection.
  assert.match(main, /previews\.bind\(this,\s*view,\s*this::background\)/);
  assert.match(main, /private void background\(com\.longbridge\.nsh\.NshHostReply reply,\s*Runnable task\)[\s\S]*?isDestroyed\(\)\s*\|\|\s*storage\.isShutdown\(\)[\s\S]*?RejectedExecutionException/);
  const bareExecuteMatches = [...main.matchAll(/\bstorage\.execute\(/g)];
  assert.equal(bareExecuteMatches.length, 1, "Only MainActivity.background() may call storage.execute()");

  // composer.pasteText and onDestroy lifecycle cleanup.
  assert.match(main, /view\.handle\("composer\.pasteText"[\s\S]*?isDestroyed\(\)\s*\|\|\s*isFinishing\(\)/);
  assert.match(main, /protected void onDestroy\(\)[\s\S]*?voice\.onDestroy\(\)[\s\S]*?previews\.foreground\(false\)[\s\S]*?view\.destroy\(\)[\s\S]*?storage\.shutdown\(\)/);

  // PreviewFiles accepts BiConsumer<NshHostReply, Runnable> and has no bare .execute( call.
  assert.match(previews, /void bind\(Activity activity,\s*NshView view,\s*BiConsumer<NshHostReply,\s*Runnable> io\)/);
  assert.match(previews, /io\.accept\(reply,/);
  assert.doesNotMatch(previews, /\.execute\(/);

  // VoiceRecorder checks destroyed/finishing state across start, permission callback, settings, and limit notification.
  assert.match(voice, /private boolean isUnavailable\(\)\s*\{\s*return destroyed \|\| activity\.isDestroyed\(\) \|\| activity\.isFinishing\(\);/);
  assert.match(voice, /private void start\(NshHostReply reply\)\s*\{\s*if \(isUnavailable\(\)\)/);
  assert.match(voice, /void onPermissionResult\(int\[\] results\)[\s\S]*?if \(isUnavailable\(\)\)/);
  assert.match(voice, /"voice\.settings"[\s\S]*?if \(isUnavailable\(\)\)/);
  assert.match(voice, /void cancel\(\)[\s\S]*?waiting\s*=\s*null[\s\S]*?pending\.reject\("idle"\)[\s\S]*?halt\(\)/);
  assert.match(voice, /void onDestroy\(\)\s*\{\s*destroyed\s*=\s*true;\s*cancel\(\);/);
});

test("DownloadFiles dispatches all IO via MainActivity.background(), avoids onPause cleanup, and matches host capability allowlists", () => {
  const main = readFileSync(join(javaDir, "MainActivity.java"), "utf8");
  const downloads = readFileSync(join(javaDir, "DownloadFiles.java"), "utf8");
  const nshConfig = JSON.parse(readFileSync(join(mobileDir, "nsh.json"), "utf8"));
  const hostCaps = new Set(nshConfig.capabilities?.host ?? []);

  for (const op of ["download.begin", "download.append", "download.finish", "download.release"]) {
    assert.ok(hostCaps.has(op), `nsh.json missing host capability: ${op}`);
    assert.ok(main.includes(`\\"${op}\\"`), `MainActivity.setGrantedCapabilities missing: ${op}`);
    assert.ok(downloads.includes(`"${op}"`), `DownloadFiles missing handler: ${op}`);
  }

  assert.match(main, /downloads\s*=\s*new\s+DownloadFiles\(this,\s*getNoBackupFilesDir\(\)\)/);
  assert.match(main, /downloads\.bind\(view,\s*this::background\)/);
  assert.match(main, /requestCode == DownloadFiles\.REQUEST && downloads != null[\s\S]*?downloads\.onActivityResult\(/);
  assert.match(main, /protected void onDestroy\(\)[\s\S]*?downloads\.destroy\(\)/);
  const onPauseMatch = /protected void onPause\(\)[^}]*\}/.exec(main)?.[0] ?? "";
  assert.ok(onPauseMatch, "MainActivity.onPause must exist");
  assert.doesNotMatch(onPauseMatch, /downloads/);

  assert.match(downloads, /void bind\(NshView view,\s*BiConsumer<NshHostReply,\s*Runnable> io\)/);
  assert.match(downloads, /io\.accept\(reply,/);
  assert.match(downloads, /dispatcher\.accept\(pending\.reply,/);
  assert.doesNotMatch(downloads, /\.execute\(/);
  assert.match(downloads, /ACTION_CREATE_DOCUMENT/);
  assert.match(downloads, /MediaStore\.Downloads\.EXTERNAL_CONTENT_URI/);
  assert.match(downloads, /void destroy\(\)/);
});
