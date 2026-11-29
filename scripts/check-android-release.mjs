#!/usr/bin/env node
// Verifies Android release readiness against a trusted baseline registry and optional baseline APK,
// enforcing versionCode monotonicity, manifest configChanges & security attrs, resource & capability contracts,
// dual-encoding (UTF-8 + UTF-16LE) forbidden text detection, shared component contracts, and source provenance.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

export const CONFIG_CHANGE_BITS = {
  mcc: 0x0001,
  mnc: 0x0002,
  locale: 0x0004,
  touchscreen: 0x0008,
  keyboard: 0x0010,
  keyboardHidden: 0x0020,
  navigation: 0x0040,
  orientation: 0x0080,
  screenLayout: 0x0100,
  uiMode: 0x0200,
  screenSize: 0x0400,
  smallestScreenSize: 0x0800,
  density: 0x1000,
  layoutDirection: 0x2000,
  colorMode: 0x4000,
  fontScale: 0x40000000,
};

const DEFAULT_REQUIRED_FEATURES = [
  { token: 'linear-gradient', scope: 'bundle', description: '聊天页顶部渐隐遮罩' },
  { token: 'shadow-float', scope: 'bundle', description: '聊天悬浮顶栏阴影' },
  { token: 'mobile-chat-config', scope: 'bundle', description: '顶部中间 Bot 胶囊进入配置入口' },
  { token: 'mobile-chat-activity', scope: 'bundle', description: '聊天右上角「⋯」入口' },
  { token: 'mobile-activity-list', scope: 'bundle', description: '聊天页原地事项与例行列表' },
  { token: 'mobile-reply-progress', scope: 'bundle', description: '回复过程状态与工具进度' },
  { token: 'mobile-message-menu', scope: 'bundle', description: '消息长按引用复制菜单' },
  { token: 'mobile-file-view', scope: 'bundle', description: '内置只读文件预览' },
  { token: 'applyEdgeToEdge', scope: 'dex', description: 'Android Edge-to-Edge 全屏适配' },
];

const AXML_RES_IDS = {
  label: 0x01010001,
  name: 0x01010003,
  exported: 0x01010010,
  configChanges: 0x0101001f,
  minSdkVersion: 0x0101020c,
  versionCode: 0x0101021b,
  versionName: 0x0101021c,
  windowSoftInputMode: 0x0101022b,
  targetSdkVersion: 0x01010270,
  allowBackup: 0x01010280,
  extractNativeLibs: 0x010104ea,
  networkSecurityConfig: 0x01010527,
};

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function configChangesMaskToFlags(mask) {
  const unsigned = (mask ?? 0) >>> 0;
  return Object.entries(CONFIG_CHANGE_BITS)
    .filter(([, bit]) => (unsigned & bit) === bit)
    .map(([name]) => name);
}

export function parseConfigChangesAttr(value) {
  if (typeof value === 'number') return value >>> 0;
  if (typeof value !== 'string' || !value.trim()) return 0;
  let mask = 0;
  for (const part of value.split('|').map(s => s.trim()).filter(Boolean)) {
    const bit = CONFIG_CHANGE_BITS[part];
    if (bit) mask = (mask | bit) >>> 0;
  }
  return mask >>> 0;
}

function bufferContainsText(buf, text) {
  if (!text) return false;
  return buf.includes(Buffer.from(text, 'utf8')) || buf.includes(Buffer.from(text, 'utf16le'));
}

function parseCli(argv) {
  const opts = { json: false, mode: 'release' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--baseline') opts.baseline = argv[++i];
    else if (arg === '--deliveries-dir') opts.deliveriesDir = argv[++i];
    else if (arg === '--baseline-registry') opts.baselineRegistry = argv[++i];
    else if (arg === '--no-registry') opts.noRegistry = true;
    else if (arg === '--candidate') opts.candidate = argv[++i];
    else if (arg === '--allow-removed') opts.allowRemoved = argv[++i];
    else if (arg === '--repo') opts.repo = argv[++i];
    else if (arg === '--reference-build-dir') opts.referenceBuildDir = argv[++i];
    else if (arg === '--no-provenance') opts.noProvenance = true;
    else if (arg === '--mode') opts.mode = argv[++i];
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  if (opts.mode !== 'release' && opts.mode !== 'dev') {
    throw new Error(`--mode 必须为 release 或 dev，实际为：${opts.mode}`);
  }
  return opts;
}

export function readZipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('无效 APK：找不到 ZIP EOCD');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  let off = cdOffset;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('无效 APK：Central Directory 损坏');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const lfhOff = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    entries.set(name, { method, compSize, lfhOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: [...entries.keys()],
    get(name) {
      const entry = entries.get(name);
      if (!entry) return null;
      const lfhNameLen = buf.readUInt16LE(entry.lfhOff + 26);
      const lfhExtraLen = buf.readUInt16LE(entry.lfhOff + 28);
      const dataStart = entry.lfhOff + 30 + lfhNameLen + lfhExtraLen;
      const raw = buf.subarray(dataStart, dataStart + entry.compSize);
      if (entry.method === 0) return raw;
      if (entry.method === 8) return inflateRawSync(raw);
      throw new Error(`不支持的 ZIP 压缩方式 ${entry.method}（${name}）`);
    },
  };
}

export function parseAxmlManifest(buf) {
  if (buf.length < 8 || buf.readUInt16LE(0) !== 0x0003) {
    throw new Error('无效 AndroidManifest.xml：不是二进制 AXML');
  }
  let off = 8;
  const strings = [];
  const resIds = [];
  let versionCode = null;
  let versionName = null;
  let packageName = null;
  let minSdkVersion = null;
  let targetSdkVersion = null;
  const permissions = new Set();
  let allowBackup = null;
  let extractNativeLibs = null;
  let hasNetworkSecurityConfig = false;
  const activities = [];

  const readStringAttr = (rawValIdx, valType, valData) => {
    if (rawValIdx >= 0 && rawValIdx < strings.length) return strings[rawValIdx];
    if (valType === 0x03 && valData >= 0 && valData < strings.length) return strings[valData];
    return null;
  };
  const readBoolAttr = (rawValIdx, valType, valData) => {
    if (valType === 0x12) return valData !== 0;
    const str = readStringAttr(rawValIdx, valType, valData);
    if (str === 'true') return true;
    if (str === 'false') return false;
    return null;
  };

  while (off + 8 <= buf.length) {
    const type = buf.readUInt16LE(off);
    const hdrSize = buf.readUInt16LE(off + 2);
    const chunkSize = buf.readUInt32LE(off + 4);
    if (chunkSize < 8 || off + chunkSize > buf.length) break;
    if (type === 0x0001) {
      const strCount = buf.readUInt32LE(off + 8);
      const flags = buf.readUInt32LE(off + 16);
      const stringsStart = off + buf.readUInt32LE(off + 20);
      const utf8 = (flags & (1 << 8)) !== 0;
      for (let i = 0; i < strCount; i++) {
        const sOff = stringsStart + buf.readUInt32LE(off + hdrSize + i * 4);
        if (utf8) {
          let p = sOff;
          let u16 = buf[p++];
          if (u16 & 0x80) u16 = ((u16 & 0x7f) << 8) | buf[p++];
          let bLen = buf[p++];
          if (bLen & 0x80) bLen = ((bLen & 0x7f) << 8) | buf[p++];
          strings.push(buf.subarray(p, p + bLen).toString('utf8'));
        } else {
          let p = sOff;
          let len = buf.readUInt16LE(p);
          p += 2;
          if (len & 0x8000) {
            len = ((len & 0x7fff) << 16) | buf.readUInt16LE(p);
            p += 2;
          }
          strings.push(buf.subarray(p, p + len * 2).toString('utf16le'));
        }
      }
    } else if (type === 0x0180) {
      const count = Math.floor((chunkSize - hdrSize) / 4);
      for (let i = 0; i < count; i++) resIds.push(buf.readUInt32LE(off + hdrSize + i * 4));
    } else if (type === 0x0102) {
      const ext = off + hdrSize;
      const nameIdx = buf.readInt32LE(ext + 4);
      const attrStart = buf.readUInt16LE(ext + 8);
      const attrSize = buf.readUInt16LE(ext + 10);
      const attrCount = buf.readUInt16LE(ext + 12);
      const tagName = strings[nameIdx];
      let aOff = ext + attrStart;
      const attrs = [];
      for (let i = 0; i < attrCount; i++) {
        const aNameIdx = buf.readInt32LE(aOff + 4);
        const rawValIdx = buf.readInt32LE(aOff + 8);
        const valType = buf[aOff + 15];
        const valData = buf.readInt32LE(aOff + 16);
        const uValData = buf.readUInt32LE(aOff + 16);
        const resId = resIds[aNameIdx] ?? 0;
        const attrName = strings[aNameIdx];
        attrs.push({ resId, attrName, rawValIdx, valType, valData, uValData });
        aOff += attrSize;
      }

      if (tagName === 'manifest') {
        for (const a of attrs) {
          if (a.resId === AXML_RES_IDS.versionCode || a.attrName === 'versionCode') versionCode = a.valData;
          if (a.resId === AXML_RES_IDS.versionName || a.attrName === 'versionName') {
            versionName = readStringAttr(a.rawValIdx, a.valType, a.valData) ?? String(a.valData);
          }
          if (a.attrName === 'package') {
            packageName = readStringAttr(a.rawValIdx, a.valType, a.valData);
          }
        }
      } else if (tagName === 'uses-sdk') {
        for (const a of attrs) {
          if (a.resId === AXML_RES_IDS.minSdkVersion || a.attrName === 'minSdkVersion') minSdkVersion = a.valData;
          if (a.resId === AXML_RES_IDS.targetSdkVersion || a.attrName === 'targetSdkVersion') targetSdkVersion = a.valData;
        }
      } else if (tagName === 'uses-permission') {
        for (const a of attrs) {
          if (a.resId === AXML_RES_IDS.name || a.attrName === 'name') {
            const p = readStringAttr(a.rawValIdx, a.valType, a.valData);
            if (p) permissions.add(p);
          }
        }
      } else if (tagName === 'application') {
        for (const a of attrs) {
          if (a.resId === AXML_RES_IDS.allowBackup || a.attrName === 'allowBackup') {
            allowBackup = readBoolAttr(a.rawValIdx, a.valType, a.valData);
          }
          if (a.resId === AXML_RES_IDS.extractNativeLibs || a.attrName === 'extractNativeLibs') {
            extractNativeLibs = readBoolAttr(a.rawValIdx, a.valType, a.valData);
          }
          if (a.resId === AXML_RES_IDS.networkSecurityConfig || a.attrName === 'networkSecurityConfig') {
            hasNetworkSecurityConfig = a.uValData !== 0 || a.rawValIdx >= 0;
          }
        }
      } else if (tagName === 'activity') {
        const act = { name: null, exported: null, configChangesMask: 0, configChangesFlags: [], windowSoftInputMode: null };
        for (const a of attrs) {
          if (a.resId === AXML_RES_IDS.name || a.attrName === 'name') {
            act.name = readStringAttr(a.rawValIdx, a.valType, a.valData);
          }
          if (a.resId === AXML_RES_IDS.exported || a.attrName === 'exported') {
            act.exported = readBoolAttr(a.rawValIdx, a.valType, a.valData);
          }
          if (a.resId === AXML_RES_IDS.configChanges || a.attrName === 'configChanges') {
            if (a.valType === 0x10 || a.valType === 0x11) {
              act.configChangesMask = a.uValData >>> 0;
            } else {
              const str = readStringAttr(a.rawValIdx, a.valType, a.valData);
              act.configChangesMask = parseConfigChangesAttr(str);
            }
            act.configChangesFlags = configChangesMaskToFlags(act.configChangesMask);
          }
          if (a.resId === AXML_RES_IDS.windowSoftInputMode || a.attrName === 'windowSoftInputMode') {
            if (a.valType === 0x10 || a.valType === 0x11) {
              act.windowSoftInputMode = a.uValData >>> 0;
            } else {
              const str = readStringAttr(a.rawValIdx, a.valType, a.valData);
              if (str?.includes('adjustResize')) act.windowSoftInputMode = 0x10;
            }
          }
        }
        activities.push(act);
      }
    }
    off += chunkSize;
  }

  const mainActivity = activities.find(a => a.name === '.MainActivity' || (packageName && a.name === `${packageName}.MainActivity`))
    ?? activities[0]
    ?? null;

  return {
    packageName,
    versionCode,
    versionName,
    minSdkVersion,
    targetSdkVersion,
    permissions: [...permissions].sort(),
    allowBackup,
    extractNativeLibs,
    hasNetworkSecurityConfig,
    activities,
    mainActivity,
    configChangesMask: mainActivity ? mainActivity.configChangesMask : 0,
    configChangesFlags: mainActivity ? mainActivity.configChangesFlags : [],
  };
}

function parseXmlManifest(manifestXml) {
  const attr = (tagText, name) => new RegExp(`${name}="([^"]*)"`).exec(tagText)?.[1] ?? null;
  const manifestTag = /<manifest\b[\s\S]*?>/.exec(manifestXml)?.[0] ?? '';
  const usesSdkTag = /<uses-sdk\b[\s\S]*?>/.exec(manifestXml)?.[0] ?? '';
  const appTag = /<application\b[\s\S]*?>/.exec(manifestXml)?.[0] ?? '';

  const packageName = attr(manifestTag, 'package');
  const vc = attr(manifestTag, 'android:versionCode');
  const versionCode = vc && /^\d+$/.test(vc) ? Number(vc) : null;
  const versionName = attr(manifestTag, 'android:versionName');

  const minSdkStr = attr(usesSdkTag, 'android:minSdkVersion');
  const targetSdkStr = attr(usesSdkTag, 'android:targetSdkVersion');
  const minSdkVersion = minSdkStr && /^\d+$/.test(minSdkStr) ? Number(minSdkStr) : null;
  const targetSdkVersion = targetSdkStr && /^\d+$/.test(targetSdkStr) ? Number(targetSdkStr) : null;

  const permissions = [...new Set(
    [...manifestXml.matchAll(/<uses-permission\b[^>]*android:name="([^"]+)"/g)].map(m => m[1]),
  )].sort();

  const boolAttr = (tagText, name) => {
    const val = attr(tagText, name);
    if (val === 'true') return true;
    if (val === 'false') return false;
    return null;
  };

  const allowBackup = boolAttr(appTag, 'android:allowBackup');
  const extractNativeLibs = boolAttr(appTag, 'android:extractNativeLibs');
  const hasNetworkSecurityConfig = Boolean(attr(appTag, 'android:networkSecurityConfig'));

  const activities = [];
  for (const [actTag] of manifestXml.matchAll(/<activity\b[\s\S]*?>/g)) {
    const ccStr = attr(actTag, 'android:configChanges') ?? '';
    const configChangesMask = parseConfigChangesAttr(ccStr);
    const soft = attr(actTag, 'android:windowSoftInputMode') ?? '';
    const windowSoftInputMode = soft.includes('adjustResize') ? 0x10 : soft ? 0 : null;
    activities.push({
      name: attr(actTag, 'android:name'),
      exported: boolAttr(actTag, 'android:exported'),
      configChangesMask,
      configChangesFlags: configChangesMaskToFlags(configChangesMask),
      windowSoftInputMode,
    });
  }

  const mainActivity = activities.find(a => a.name === '.MainActivity' || (packageName && a.name === `${packageName}.MainActivity`))
    ?? activities[0]
    ?? null;

  return {
    packageName,
    versionCode,
    versionName,
    minSdkVersion,
    targetSdkVersion,
    permissions,
    allowBackup,
    extractNativeLibs,
    hasNetworkSecurityConfig,
    activities,
    mainActivity,
    configChangesMask: mainActivity ? mainActivity.configChangesMask : 0,
    configChangesFlags: mainActivity ? mainActivity.configChangesFlags : [],
  };
}

function collectFiles(dir, extFilter, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.nsh' || entry.name === 'tests') continue;
    const child = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(child, extFilter, out);
    else if (extFilter(entry.name)) out.push(child);
  }
  return out.sort();
}

function inspectApk(apkPath) {
  const rawApk = readFileSync(apkPath);
  const apkSha256 = sha256Buffer(rawApk);
  const zip = readZipEntries(rawApk);
  const manifestRaw = zip.get('AndroidManifest.xml');
  if (!manifestRaw) throw new Error(`${apkPath} 缺少 AndroidManifest.xml`);
  const manifest = parseAxmlManifest(manifestRaw);
  const bundleBuf = zip.get('assets/nsh/bundle.nshc');
  if (!bundleBuf) throw new Error(`${apkPath} 缺少 assets/nsh/bundle.nshc`);
  const appJsonRaw = zip.get('assets/nsh/app.json');
  const capJsonRaw = zip.get('assets/nsh/capabilities.json');
  let appJson = null;
  let capabilities = null;
  try { appJson = appJsonRaw ? JSON.parse(appJsonRaw.toString('utf8')) : null; } catch { appJson = null; }
  try { capabilities = capJsonRaw ? JSON.parse(capJsonRaw.toString('utf8')) : null; } catch { capabilities = null; }

  const bundleText = bundleBuf.toString('latin1');
  const dexBuffers = zip.names
    .filter(name => /^classes\d*\.dex$/.test(name))
    .sort()
    .map(name => ({ name, buf: zip.get(name) ?? Buffer.alloc(0) }));
  const dexText = dexBuffers.map(d => d.buf.toString('latin1')).join('\n');
  const testIds = [...new Set([...bundleText.matchAll(/mobile-[a-z0-9-]+/g)].map(m => m[0]))].sort();

  const resHashes = {};
  for (const name of zip.names.filter(n => n.startsWith('res/')).sort()) {
    const content = zip.get(name);
    if (content) resHashes[name] = sha256Buffer(content);
  }
  const dexHashes = {};
  for (const { name, buf } of dexBuffers) {
    dexHashes[name] = sha256Buffer(buf);
  }

  return {
    kind: 'apk',
    path: apkPath,
    sha256: apkSha256,
    manifestRawSha256: sha256Buffer(manifestRaw),
    bundleSha256: sha256Buffer(bundleBuf),
    appJsonSha256: appJsonRaw ? sha256Buffer(appJsonRaw) : null,
    capabilitiesSha256: capJsonRaw ? sha256Buffer(capJsonRaw) : null,
    appJson,
    capabilities,
    resHashes,
    dexHashes,
    manifest,
    packageName: manifest.packageName,
    versionCode: manifest.versionCode,
    versionName: manifest.versionName,
    configChangesMask: manifest.configChangesMask,
    configChangesFlags: manifest.configChangesFlags,
    testIds,
    hasBundleToken: token => bufferContainsText(bundleBuf, token),
    hasDexToken: token => dexBuffers.some(d => bufferContainsText(d.buf, token)),
    dexIncludesText: dexText,
  };
}

function inspectWorkingTree(repoRoot) {
  const manifestPath = join(repoRoot, 'apps/mobile/android-host/AndroidManifest.xml');
  const nshJsonPath = join(repoRoot, 'apps/mobile/nsh.json');
  const manifestXml = readFileSync(manifestPath, 'utf8');
  const manifest = parseXmlManifest(manifestXml);
  const nshJson = JSON.parse(readFileSync(nshJsonPath, 'utf8'));
  const nshBuild = typeof nshJson.build === 'number' ? nshJson.build : null;
  const nshVersion = typeof nshJson.version === 'string' ? nshJson.version : null;

  const uiFiles = [
    join(repoRoot, 'apps/mobile/App.tsx'),
    join(repoRoot, 'apps/mobile/nsh.json'),
    ...collectFiles(join(repoRoot, 'apps/mobile/ui'), name => /\.(ts|tsx)$/.test(name)),
  ].filter(file => existsSync(file));
  const bundleText = uiFiles.map(file => readFileSync(file, 'utf8')).join('\n');
  const javaFiles = collectFiles(join(repoRoot, 'apps/mobile/android-host/java'), name => name.endsWith('.java'));
  const dexText = javaFiles.map(file => readFileSync(file, 'utf8')).join('\n');
  const testIds = [...new Set([...bundleText.matchAll(/mobile-[a-z0-9-]+/g)].map(m => m[0]))].sort();

  const resDir = join(repoRoot, 'apps/mobile/android-host/res');
  const resFiles = collectFiles(resDir, () => true)
    .map(file => `res/${file.slice(resDir.length + 1).replace(/\\/g, '/')}`);

  return {
    kind: 'working-tree',
    path: repoRoot,
    manifest,
    nshJson,
    capabilities: nshJson.capabilities ?? null,
    resFiles,
    packageName: manifest.packageName,
    versionCode: manifest.versionCode,
    versionName: manifest.versionName,
    configChangesMask: manifest.configChangesMask,
    configChangesFlags: manifest.configChangesFlags,
    nshBuild,
    nshVersion,
    testIds,
    hasBundleToken: token => bundleText.includes(token),
    hasDexToken: token => dexText.includes(token),
  };
}

function loadRegistry(opts, defaultRepo) {
  if (opts.noRegistry) return null;
  const explicit = opts.baselineRegistry ? resolve(opts.baselineRegistry) : null;
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`找不到可信基线台账：${explicit}`);
    return JSON.parse(readFileSync(explicit, 'utf8'));
  }
  const repoCandidate = opts.repo ? resolve(opts.repo) : defaultRepo;
  const autoPath = join(repoCandidate, 'apps/mobile/release-baseline.json');
  if (existsSync(autoPath)) return JSON.parse(readFileSync(autoPath, 'utf8'));
  const fallbackPath = join(defaultRepo, 'apps/mobile/release-baseline.json');
  return existsSync(fallbackPath) ? JSON.parse(readFileSync(fallbackPath, 'utf8')) : null;
}

function findLatestBaselineApk(deliveriesDir, registry) {
  const revokedSet = new Set((registry?.revokedReleases ?? []).map(item => item.sha256?.toLowerCase()).filter(Boolean));
  const trustedSet = new Set((registry?.trustedBaselines ?? []).map(item => item.sha256?.toLowerCase()).filter(Boolean));
  const candidates = [];
  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith('.apk') && !/(?:^|[-/])(base|aligned|.*fixture)\.apk$/.test(entry.name)) {
        try {
          const info = inspectApk(child);
          if (info.packageName === 'app.deepbot.mobile' && typeof info.versionCode === 'number') {
            candidates.push({ path: child, versionCode: info.versionCode, sha256: info.sha256, mtimeMs: statSync(child).mtimeMs });
          }
        } catch {
          // Ignore non-DeepBot or partial APKs during scan.
        }
      }
    }
  }
  walk(deliveriesDir);
  const nonRevoked = candidates.filter(c => !revokedSet.has(c.sha256));
  const trusted = trustedSet.size > 0 ? nonRevoked.filter(c => trustedSet.has(c.sha256)) : nonRevoked;
  trusted.sort((a, b) => b.versionCode - a.versionCode || b.mtimeMs - a.mtimeMs);
  if (!trusted.length) {
    throw new Error(`在 ${deliveriesDir} 下找不到通过验收且未作废的可信基线 APK（已跳过作废或未登记产物）`);
  }
  return trusted[0].path;
}

function loadAllowRemoved(filePath) {
  if (!filePath) return new Map();
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  const raw = parsed && typeof parsed === 'object' ? (parsed.removed ?? parsed) : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('--allow-removed 文件必须是包含 removed 映射的对象');
  }
  const map = new Map();
  for (const [marker, spec] of Object.entries(raw)) {
    if (!spec || typeof spec !== 'object' || typeof spec.rationale !== 'string' || !spec.rationale.trim()) {
      throw new Error(`--allow-removed 中的 ${marker} 必须包含非空 rationale`);
    }
    if (spec.replacement !== undefined && (typeof spec.replacement !== 'string' || !spec.replacement.trim())) {
      throw new Error(`--allow-removed 中的 ${marker} replacement 无效`);
    }
    map.set(marker, {
      rationale: spec.rationale.trim(),
      ...(spec.replacement ? { replacement: spec.replacement.trim() } : {}),
    });
  }
  return map;
}

function checkAppSourceStyles(repoRoot, errors) {
  const appPath = join(repoRoot, 'apps/mobile/App.tsx');
  if (!existsSync(appPath)) return;
  const appSource = readFileSync(appPath, 'utf8');
  const pinnedSection = /<View[^>]*testID="mobile-pinned(?:-bots)?"[^>]*>[\s\S]*?(?=<Each of=\{others\(\)\}|<\/Scroll>)/.exec(appSource)?.[0];
  if (!pinnedSection) {
    errors.push('源码样式回归：找不到首页置顶区（mobile-pinned-bots）');
  } else {
    const containerLine = /<View[^>]*testID="mobile-pinned(?:-bots)?"[^>]*>/.exec(pinnedSection)?.[0] ?? '';
    if (/\bborder-b\b/.test(containerLine)) {
      errors.push('源码样式回归：首页置顶区容器包含禁止的横线 border-b');
    }
    const pinnedItemsBlock = /<Each of=\{pinned\(\)\}[\s\S]*?<\/Each>/.exec(pinnedSection)?.[0] ?? pinnedSection;
    if (/\bbg-card\b/.test(pinnedItemsBlock) || /\bborder(?:-edge)?\b/.test(pinnedItemsBlock.replace(/\bborder-b\b/g, ''))) {
      errors.push('源码样式回归：首页置顶 Bot 项包含禁止的常态白底或边框（bg-card / border）');
    }
  }
  if (!/function\s+fade\s*\(/.test(appSource) || !appSource.includes('linear-gradient')) {
    errors.push('源码样式回归：聊天页缺少顶部渐隐函数 fade() / linear-gradient');
  }
  if (!appSource.includes('pointerEvents: "box-none"')) {
    errors.push('源码样式回归：聊天页缺少悬浮顶栏 pointerEvents: "box-none"');
  }

  // Status indicator checks: PulsingDots only, no visible process text in ReplyProgress or send button.
  if (appSource.includes('发送中')) {
    errors.push('源码样式回归：apps/mobile/App.tsx 包含禁止的发送中可见过程文字');
  }
  if (/电脑正在回复|正在回答/.test(appSource)) {
    errors.push('源码样式回归：apps/mobile/App.tsx 包含禁止的电脑正在回复/正在回答过程文字');
  }
  if (!appSource.includes('mobile-sending-dot') || !appSource.includes('PulsingDots')) {
    errors.push('源码样式回归：apps/mobile/App.tsx 缺少发送中三点动效（mobile-sending-dot / PulsingDots）');
  }

  const replyProgressPath = join(repoRoot, 'apps/mobile/ui/ReplyProgress.tsx');
  if (existsSync(replyProgressPath)) {
    const replySource = readFileSync(replyProgressPath, 'utf8');
    if (/<Text\b/.test(replySource)) {
      errors.push('源码样式回归：apps/mobile/ui/ReplyProgress.tsx 禁止渲染可见 <Text> 过程文案');
    }
    if (!replySource.includes('PulsingDots') || !replySource.includes('accessibilityLabel')) {
      errors.push('源码样式回归：apps/mobile/ui/ReplyProgress.tsx 缺少 PulsingDots 或无障碍语义');
    }
  }
}

function checkSharedComponentContracts(repoRoot, errors) {
  const appPath = join(repoRoot, 'apps/mobile/App.tsx');
  if (!existsSync(appPath)) return;
  const mobileTsxFiles = [
    appPath,
    ...collectFiles(join(repoRoot, 'apps/mobile/ui'), name => /\.(ts|tsx)$/.test(name)),
  ].filter(file => existsSync(file));

  const fileViewerPath = join(repoRoot, 'apps/desktop/ui/components/FileViewer.tsx');
  if (existsSync(fileViewerPath)) {
    const fvSource = readFileSync(fileViewerPath, 'utf8');
    const usesMarkdownImage = fvSource.includes('<MarkdownImage');
    const passesMarkdownSource = fvSource.includes('source={p.markdownImageSource}');
    const guardsMissingSource = /(?:p\.markdownImageSource\s*\?|p\.markdownImageSource\s*&&|!\s*p\.markdownImageSource)/.test(fvSource);
    if (usesMarkdownImage && passesMarkdownSource && !guardsMissingSource) {
      for (const file of mobileTsxFiles) {
        const text = readFileSync(file, 'utf8');
        for (const [tag] of text.matchAll(/<FileViewer\b[\s\S]*?\/>/g)) {
          if (!/\bmarkdownImageSource\s*=/.test(tag)) {
            errors.push('共享组件契约回归：apps/mobile 调用 <FileViewer> 未提供 markdownImageSource 且 FileViewer 未对缺省 source 安全降级');
          }
        }
      }
    }
  }

  const appSource = readFileSync(appPath, 'utf8');
  const peerPanelPath = join(repoRoot, 'apps/desktop/ui/components/PeerPanel.tsx');
  if (existsSync(peerPanelPath)) {
    for (const [tag] of appSource.matchAll(/<PeerPanel\b[\s\S]*?\/>/g)) {
      for (const prop of ['scope', 'tab', 'online', 'reader', 'openFile']) {
        if (!new RegExp(`\\b${prop}\\s*=`).test(tag)) {
          errors.push(`共享组件契约回归：apps/mobile 调用 <PeerPanel> 缺少必需属性 ${prop}`);
        }
      }
    }
  }

  const mainActivityPath = join(repoRoot, 'apps/mobile/android-host/java/app/deepbot/mobile/MainActivity.java');
  if (existsSync(mainActivityPath)) {
    const mainJava = readFileSync(mainActivityPath, 'utf8');
    if (!mainJava.includes('RejectedExecutionException')) {
      errors.push('Java 宿主回归：MainActivity.java 缺少 RejectedExecutionException 线程池销毁防护');
    }
  }
}

function findTool(candidates) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function findExecutableOnPath(name) {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir) continue;
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

function findJdk17Plus() {
  const candidates = [
    process.env.JAVA_HOME,
    '/usr/lib/jvm/java-17-openjdk-amd64',
    '/usr/lib/jvm/java-21-openjdk-amd64',
    '/usr/lib/jvm/default-java',
  ].filter(Boolean);
  const pathJavac = findExecutableOnPath('javac');
  if (pathJavac) candidates.push(dirname(dirname(pathJavac)));
  for (const home of [...new Set(candidates)]) {
    const javac = join(home, 'bin', 'javac');
    const jar = join(home, 'bin', 'jar');
    if (!existsSync(javac) || !existsSync(jar)) continue;
    const res = spawnSync(javac, ['-version'], { encoding: 'utf8' });
    const verText = `${res.stdout ?? ''} ${res.stderr ?? ''}`;
    const major = Number(/javac\s+(\d+)/.exec(verText)?.[1] ?? '0');
    if (major >= 17) return home;
  }
  return null;
}

function checkCandidateProvenance(candidate, repoRoot, opts, errors) {
  const report = { bundle: 'unverified', manifest: 'unverified', resources: 'unverified', dex: 'unverified' };

  // 1. Compare Manifest high-level fields with working tree AndroidManifest.xml.
  const wt = inspectWorkingTree(repoRoot);
  if (candidate.packageName !== wt.packageName
      || candidate.versionCode !== wt.versionCode
      || candidate.versionName !== wt.versionName
      || ((candidate.configChangesMask >>> 0) !== (wt.configChangesMask >>> 0))
      || JSON.stringify(candidate.manifest.permissions) !== JSON.stringify(wt.manifest.permissions)
      || candidate.manifest.allowBackup !== wt.manifest.allowBackup
      || candidate.manifest.extractNativeLibs !== wt.manifest.extractNativeLibs) {
    errors.push(
      `同源校验失败：候选 APK Manifest（${candidate.versionName}/v${candidate.versionCode}, configChanges=0x${candidate.configChangesMask.toString(16).padStart(8, '0')}）与当前工作树（${wt.versionName}/v${wt.versionCode}, configChanges=0x${wt.configChangesMask.toString(16).padStart(8, '0')}）不一致`,
    );
    report.manifest = 'mismatch';
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'deepbot-android-prov-'));
  try {
    const refDir = opts.referenceBuildDir ? resolve(opts.referenceBuildDir) : null;
    const refBundleDir = refDir && existsSync(join(refDir, 'bundle/bundle.nshc')) ? join(refDir, 'bundle') : null;
    const bundleDir = refBundleDir ?? join(tmpDir, 'bundle');

    if (!refBundleDir) {
      const nshBin = findExecutableOnPath('nsh') ?? findTool([join(homedir(), '.nsh/bin/nsh')]);
      if (!nshBin) {
        errors.push('同源校验失败：找不到 nsh CLI，无法编译当前工作树以核对 bundle.nshc');
        report.bundle = 'missing-tool';
        return report;
      }
      const built = spawnSync(nshBin, ['build', join(repoRoot, 'apps/mobile'), '--release', '--out', bundleDir], { encoding: 'utf8' });
      if (built.status !== 0) {
        errors.push(`同源校验失败：nsh build apps/mobile --release 失败（${built.stderr?.trim() || built.stdout?.trim()}）`);
        report.bundle = 'build-failed';
        return report;
      }
    }

    const expectedBundle = sha256Buffer(readFileSync(join(bundleDir, 'bundle.nshc')));
    const expectedAppJson = sha256Buffer(readFileSync(join(bundleDir, 'app.json')));
    const expectedCapJson = sha256Buffer(readFileSync(join(bundleDir, 'capabilities.json')));
    const bundleMismatches = [];
    if (candidate.bundleSha256 !== expectedBundle) {
      bundleMismatches.push(`bundle.nshc (${candidate.bundleSha256.slice(0, 12)} != ${expectedBundle.slice(0, 12)})`);
    }
    if (candidate.appJsonSha256 !== expectedAppJson) {
      bundleMismatches.push(`app.json (${candidate.appJsonSha256?.slice(0, 12)} != ${expectedAppJson.slice(0, 12)})`);
    }
    if (candidate.capabilitiesSha256 !== expectedCapJson) {
      bundleMismatches.push(`capabilities.json (${candidate.capabilitiesSha256?.slice(0, 12)} != ${expectedCapJson.slice(0, 12)})`);
    }
    if (bundleMismatches.length) {
      errors.push(`同源校验失败：候选 APK NSH 产物与当前工作树不一致（可能使用了旧构建或缓存 APK）：${bundleMismatches.join('、')}`);
      report.bundle = 'mismatch';
    } else {
      report.bundle = 'verified';
    }

    // 2. Resources & compiled AndroidManifest provenance.
    const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), 'Android/Sdk');
    const btDir = join(sdk, 'build-tools', process.env.ANDROID_BUILD_TOOLS || '36.0.0');
    const aapt2 = findTool([join(btDir, 'aapt2')]);
    const platformJar = findTool([join(sdk, 'platforms/android-36/android.jar')]);
    const refBaseApk = refDir && existsSync(join(refDir, 'base.apk')) ? join(refDir, 'base.apk') : null;
    let refResourceApkBuf = refBaseApk ? readFileSync(refBaseApk) : null;

    if (!refResourceApkBuf && aapt2 && platformJar) {
      const assetsDir = join(tmpDir, 'assets/nsh');
      mkdirSync(assetsDir, { recursive: true });
      for (const name of ['app.json', 'bundle.nshc', 'capabilities.json']) {
        writeFileSync(join(assetsDir, name), readFileSync(join(bundleDir, name)));
      }
      const resZip = join(tmpDir, 'res.zip');
      const compiledRes = spawnSync(aapt2, ['compile', '--dir', join(repoRoot, 'apps/mobile/android-host/res'), '-o', resZip], { encoding: 'utf8' });
      if (compiledRes.status === 0) {
        const linkedApk = join(tmpDir, 'ref-base.apk');
        const linked = spawnSync(
          aapt2,
          ['link', '--manifest', join(repoRoot, 'apps/mobile/android-host/AndroidManifest.xml'), '-I', platformJar, '-A', join(tmpDir, 'assets'), '-o', linkedApk, resZip],
          { encoding: 'utf8' },
        );
        if (linked.status === 0) refResourceApkBuf = readFileSync(linkedApk);
      }
    }

    if (refResourceApkBuf) {
      const refZip = readZipEntries(refResourceApkBuf);
      const refManifestRaw = refZip.get('AndroidManifest.xml');
      if (refManifestRaw) {
        const refManifestSha = sha256Buffer(refManifestRaw);
        if (candidate.manifestRawSha256 !== refManifestSha) {
          errors.push(`同源校验失败：候选 APK 编译后 AndroidManifest.xml（${candidate.manifestRawSha256.slice(0, 12)}）与当前工作树（${refManifestSha.slice(0, 12)}）不一致`);
          report.manifest = 'mismatch';
        } else if (report.manifest !== 'mismatch') {
          report.manifest = 'verified';
        }
      }
      const refResNames = refZip.names.filter(n => n.startsWith('res/')).sort();
      const candResNames = Object.keys(candidate.resHashes).sort();
      const resMismatches = [];
      for (const name of new Set([...refResNames, ...candResNames])) {
        const expected = refZip.get(name);
        const expectedSha = expected ? sha256Buffer(expected) : null;
        const actualSha = candidate.resHashes[name] ?? null;
        if (expectedSha !== actualSha) {
          resMismatches.push(`${name} (${actualSha?.slice(0, 12) ?? 'missing'} != ${expectedSha?.slice(0, 12) ?? 'missing'})`);
        }
      }
      if (resMismatches.length) {
        errors.push(`同源校验失败：候选 APK 编译资源与当前工作树不一致：${resMismatches.join('、')}`);
        report.resources = 'mismatch';
      } else {
        report.resources = 'verified';
      }
    } else if (opts.mode === 'release') {
      errors.push('同源校验失败：缺少 Android SDK aapt2 / android-36，release 模式下禁止跳过资源同源校验');
      report.resources = 'skipped-tool-missing';
    } else {
      report.resources = 'skipped-tool-missing';
    }

    // 3. Java classes*.dex provenance.
    const refDexFile = refDir && existsSync(join(refDir, 'dex/classes.dex')) ? join(refDir, 'dex/classes.dex') : null;
    let expectedDexMap = null;
    if (refDexFile) {
      expectedDexMap = {};
      for (const name of readdirSync(join(refDir, 'dex')).filter(n => /^classes\d*\.dex$/.test(n)).sort()) {
        expectedDexMap[name] = sha256Buffer(readFileSync(join(refDir, 'dex', name)));
      }
    } else {
      const jdkHome = findJdk17Plus();
      const d8 = findTool([join(btDir, 'd8')]);
      const aar = findTool([process.env.NSH_ANDROID_AAR, join(homedir(), '.nsh/embed/android/nsh.aar')]);
      if (jdkHome && d8 && platformJar && aar) {
        const aarZip = readZipEntries(readFileSync(aar));
        const nshClasses = aarZip.get('classes.jar');
        if (nshClasses) {
          const nshJar = join(tmpDir, 'nsh.jar');
          writeFileSync(nshJar, nshClasses);
          const clsDir = join(tmpDir, 'classes');
          const dexDir = join(tmpDir, 'dex');
          mkdirSync(clsDir, { recursive: true });
          mkdirSync(dexDir, { recursive: true });
          const javaFiles = collectFiles(join(repoRoot, 'apps/mobile/android-host/java/app/deepbot/mobile'), n => n.endsWith('.java'));
          const jc = spawnSync(join(jdkHome, 'bin/javac'), ['--release', '11', '-cp', `${platformJar}:${nshJar}`, '-d', clsDir, ...javaFiles], { encoding: 'utf8' });
          if (jc.status === 0) {
            const hostJar = join(tmpDir, 'host.jar');
            const jr = spawnSync(join(jdkHome, 'bin/jar'), ['cf', hostJar, '-C', clsDir, '.'], { encoding: 'utf8' });
            if (jr.status === 0) {
              const d8Res = spawnSync(d8, ['--release', '--min-api', '28', '--lib', platformJar, '--output', dexDir, hostJar, nshJar], {
                encoding: 'utf8',
                env: { ...process.env, JAVA_HOME: jdkHome },
              });
              if (d8Res.status === 0) {
                expectedDexMap = {};
                for (const name of readdirSync(dexDir).filter(n => /^classes\d*\.dex$/.test(n)).sort()) {
                  expectedDexMap[name] = sha256Buffer(readFileSync(join(dexDir, name)));
                }
              }
            }
          }
        }
      }
    }

    if (expectedDexMap) {
      if (JSON.stringify(candidate.dexHashes) !== JSON.stringify(expectedDexMap)) {
        errors.push(`同源校验失败：候选 APK classes.dex 与当前工作树 Java 源码编译产物不一致`);
        report.dex = 'mismatch';
      } else {
        report.dex = 'verified';
      }
    } else if (opts.mode === 'release') {
      errors.push('同源校验失败：缺少 JDK 17+ / d8 / nsh.aar，release 模式下禁止跳过 dex 同源校验');
      report.dex = 'skipped-tool-missing';
    } else {
      report.dex = 'skipped-tool-missing';
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  return report;
}

export function runAndroidReleaseCheck(opts) {
  const defaultRepo = join(dirname(fileURLToPath(import.meta.url)), '..');
  const mode = opts.mode ?? 'release';
  const registry = loadRegistry(opts, defaultRepo);
  const baselinePath = opts.baseline
    ? resolve(opts.baseline)
    : opts.deliveriesDir
      ? findLatestBaselineApk(resolve(opts.deliveriesDir), registry)
      : null;

  if (!baselinePath && !registry) {
    throw new Error('必须指定 --baseline <prev.apk>、--deliveries-dir <dir> 或有效的 release-baseline.json');
  }

  const allowRemoved = loadAllowRemoved(opts.allowRemoved ? resolve(opts.allowRemoved) : null);
  if (registry?.acceptedRenames) {
    for (const [marker, spec] of Object.entries(registry.acceptedRenames)) {
      if (!allowRemoved.has(marker)) allowRemoved.set(marker, spec);
    }
  }

  const baseline = baselinePath ? inspectApk(baselinePath) : null;
  const repoRoot = opts.repo ? resolve(opts.repo) : (opts.noRepo ? null : defaultRepo);
  const candidate = opts.candidate
    ? inspectApk(resolve(opts.candidate))
    : inspectWorkingTree(repoRoot ?? defaultRepo);

  const errors = [];
  const acceptedRemovals = [];

  // 0. Revoked release checks (both baseline and candidate).
  const revokedBySha = new Map((registry?.revokedReleases ?? []).map(r => [r.sha256.toLowerCase(), r]));
  if (baseline && revokedBySha.has(baseline.sha256)) {
    const rev = revokedBySha.get(baseline.sha256);
    errors.push(`基线 APK 已被标记为缺陷发包（revoked：${rev.label ?? baseline.versionName}），禁止作为可信基线：${rev.reason}`);
  }
  if (candidate.kind === 'apk' && revokedBySha.has(candidate.sha256)) {
    const rev = revokedBySha.get(candidate.sha256);
    errors.push(`候选 APK 命中已作废缺陷发包（revoked：${rev.label ?? candidate.versionName}）：${rev.reason}`);
  }

  // 1. VersionCode monotonicity & consistency.
  if (baseline) {
    if (baseline.versionCode == null) {
      errors.push(`基线 APK 缺少 android:versionCode：${baselinePath}`);
    } else if (candidate.versionCode == null || candidate.versionCode < baseline.versionCode) {
      errors.push(`Android versionCode 倒挂：基线为 ${baseline.versionCode}（${baseline.versionName ?? ''}），候选为 ${candidate.versionCode}（${candidate.versionName ?? ''}）`);
    } else if (mode === 'release' && candidate.versionCode <= baseline.versionCode) {
      errors.push(`Android versionCode 未递增：release 模式要求严格大于基线（基线 ${baseline.versionCode}，候选 ${candidate.versionCode}）`);
    }
  }

  const minShipped = registry?.highestShippedVersionCode;
  if (typeof minShipped === 'number') {
    if (candidate.versionCode == null || candidate.versionCode < minShipped) {
      errors.push(`Android versionCode 低于已发布版本（${minShipped}）：候选为 ${candidate.versionCode}（${candidate.versionName ?? ''}）`);
    } else if (mode === 'release' && candidate.versionCode <= minShipped) {
      errors.push(`Android versionCode 未相对已发布版本（${minShipped}）递增：release 模式要求 > ${minShipped}，候选为 ${candidate.versionCode}`);
    }
  }

  if (candidate.kind === 'working-tree') {
    if (candidate.nshBuild !== candidate.versionCode || candidate.nshVersion !== candidate.versionName) {
      errors.push(`工作树版本不一致：AndroidManifest.xml (${candidate.versionName}/${candidate.versionCode}) 与 apps/mobile/nsh.json (${candidate.nshVersion}/${candidate.nshBuild}) 必须一致`);
    }
  } else if (candidate.appJson && candidate.appJson.id !== candidate.packageName) {
    errors.push(`APK 包名不一致：AndroidManifest.xml (${candidate.packageName}) 与 assets/nsh/app.json (${candidate.appJson.id}) 必须一致`);
  }

  // 2. Manifest configChanges bitmask & security attributes.
  const registryCcFlags = registry?.requiredConfigChangesFlags ?? [];
  const registryCcMask = parseConfigChangesAttr(registryCcFlags.join('|'));
  const requiredCcMask = ((baseline?.configChangesMask ?? 0) | registryCcMask) >>> 0;
  if (requiredCcMask !== 0) {
    const actualMask = (candidate.configChangesMask ?? 0) >>> 0;
    const missingMask = (requiredCcMask & (~actualMask >>> 0)) >>> 0;
    if (missingMask !== 0) {
      const missingFlags = configChangesMaskToFlags(missingMask);
      errors.push(`AndroidManifest.xml 丢失必需 configChanges 标志（期望 0x${requiredCcMask.toString(16).padStart(8, '0')}，实际 0x${actualMask.toString(16).padStart(8, '0')}）：${missingFlags.join('|') || `0x${missingMask.toString(16)}`}`);
    }
  }

  const reqAttrs = registry?.requiredManifestAttributes;
  if (reqAttrs) {
    const m = candidate.manifest;
    if (typeof reqAttrs.minSdkVersion === 'number' && m.minSdkVersion !== reqAttrs.minSdkVersion) {
      errors.push(`Manifest minSdkVersion 必须为 ${reqAttrs.minSdkVersion}，实际为 ${m.minSdkVersion}`);
    }
    if (typeof reqAttrs.minTargetSdkVersion === 'number' && (m.targetSdkVersion == null || m.targetSdkVersion < reqAttrs.minTargetSdkVersion)) {
      errors.push(`Manifest targetSdkVersion 不得低于 ${reqAttrs.minTargetSdkVersion}，实际为 ${m.targetSdkVersion}`);
    }
    if (reqAttrs.allowBackup === false && m.allowBackup !== false) {
      errors.push(`Manifest application android:allowBackup 必须为 false，实际为 ${String(m.allowBackup)}`);
    }
    if (reqAttrs.extractNativeLibs === false && m.extractNativeLibs !== false) {
      errors.push(`Manifest application android:extractNativeLibs 必须为 false，实际为 ${String(m.extractNativeLibs)}`);
    }
    if (reqAttrs.requireNetworkSecurityConfig && !m.hasNetworkSecurityConfig) {
      errors.push('Manifest application 缺少 android:networkSecurityConfig');
    }
    for (const perm of reqAttrs.requiredPermissions ?? []) {
      if (!m.permissions.includes(perm)) errors.push(`Manifest 缺少必需权限：${perm}`);
    }
    if (reqAttrs.mainActivityExported && m.mainActivity?.exported !== true) {
      errors.push('Manifest MainActivity 必须声明 android:exported="true"');
    }
    if (reqAttrs.requireAdjustResize && ((m.mainActivity?.windowSoftInputMode ?? 0) & 0x30) !== 0x10) {
      errors.push('Manifest MainActivity 必须配置 android:windowSoftInputMode="adjustResize"');
    }
  }

  // 3. Required testIDs (union of baseline APK + registry).
  const expectedTestIds = new Set([
    ...(baseline?.testIds ?? []),
    ...(registry?.requiredTestIds ?? []),
  ]);
  const candidateIdSet = new Set(candidate.testIds);
  const missingTestIds = [];
  for (const id of [...expectedTestIds].sort()) {
    if (candidateIdSet.has(id)) continue;
    const spec = allowRemoved.get(id);
    if (spec) {
      if (spec.replacement && !candidateIdSet.has(spec.replacement) && !candidate.hasBundleToken(spec.replacement)) {
        errors.push(`--allow-removed 中 ${id} 声明的替代标记 ${spec.replacement} 在候选包中不存在`);
      } else {
        acceptedRemovals.push({ marker: id, ...spec });
      }
    } else {
      missingTestIds.push(id);
    }
  }
  if (missingTestIds.length) {
    errors.push(`相对可信基线丢失既有入口 testID：${missingTestIds.join('、')}`);
  }

  // 4. Required feature markers (bundle & dex).
  const featureDefs = new Map();
  for (const item of [...DEFAULT_REQUIRED_FEATURES, ...(registry?.requiredFeatures ?? [])]) {
    featureDefs.set(`${item.scope}:${item.token}`, item);
  }
  const missingFeatures = [];
  for (const feature of featureDefs.values()) {
    const baselineHas = baseline
      ? (feature.scope === 'dex' ? baseline.hasDexToken(feature.token) : baseline.hasBundleToken(feature.token))
      : false;
    const inRegistry = Boolean(registry?.requiredFeatures?.some(f => f.token === feature.token && f.scope === feature.scope));
    if (!baselineHas && !inRegistry) continue;
    const candidateHas = feature.scope === 'dex'
      ? candidate.hasDexToken(feature.token)
      : candidate.hasBundleToken(feature.token);
    if (candidateHas) continue;
    const spec = allowRemoved.get(feature.token);
    if (spec) {
      acceptedRemovals.push({ marker: feature.token, ...spec });
    } else {
      missingFeatures.push(`${feature.token}（${feature.description}）`);
    }
  }
  if (missingFeatures.length) {
    errors.push(`相对可信基线丢失既有特性标记：${missingFeatures.join('、')}`);
  }

  // 5. Forbidden strings (UTF-8 + UTF-16LE in APK bundle, source literal in working tree).
  const forbiddenStrings = registry?.forbiddenBundleStrings ?? [];
  if (candidate.kind === 'apk') {
    for (const token of forbiddenStrings) {
      if (candidate.hasBundleToken(token)) {
        errors.push(`APK 字节码包包含禁止的过程回退文案（UTF-8/UTF-16LE）：${token}`);
      }
    }
  }

  // 6. Capabilities contract (capabilities.json & dex host handlers).
  if (registry?.requiredCapabilities) {
    const reqCaps = registry.requiredCapabilities;
    const actualCaps = candidate.capabilities;
    if (!actualCaps || typeof actualCaps !== 'object') {
      errors.push('缺少 capabilities.json / nsh.json capabilities 配置');
    } else {
      if (reqCaps.clipboard && actualCaps.clipboard !== true) errors.push('capabilities 缺少 clipboard: true');
      if (reqCaps.picker && actualCaps.picker !== true) errors.push('capabilities 缺少 picker: true');
      const actualHosts = new Set(Array.isArray(actualCaps.host) ? actualCaps.host : []);
      for (const h of reqCaps.host ?? []) {
        if (!actualHosts.has(h)) errors.push(`capabilities.host 缺少必需宿主能力：${h}`);
      }
      if (candidate.kind === 'apk') {
        for (const h of actualHosts) {
          if (!candidate.hasDexToken(h)) {
            errors.push(`APK classes.dex 缺少 capabilities.host 声明的处理器标识：${h}`);
          }
        }
      }
    }
  }

  // 7. Resources & rejected icon hash checks.
  const requiredRes = new Set(registry?.requiredResources ?? []);
  if (candidate.kind === 'apk') {
    for (const r of requiredRes) {
      if (!Object.hasOwn(candidate.resHashes, r)) {
        errors.push(`APK 缺少必需资源文件：${r}`);
      }
    }
    if (baseline && Object.hasOwn(baseline.resHashes, 'res/drawable-anydpi-v26/deepbot.xml')
        && !Object.hasOwn(candidate.resHashes, 'res/drawable-anydpi-v26/deepbot.xml')) {
      errors.push('APK 丢失自适应图标资源 res/drawable-anydpi-v26/deepbot.xml');
    }
    for (const [resPath, badHashes] of Object.entries(registry?.rejectedResourceHashes ?? {})) {
      const actual = candidate.resHashes[resPath];
      if (actual && badHashes.map(h => h.toLowerCase()).includes(actual)) {
        errors.push(`APK 资源 ${resPath} 命中已作废旧图标哈希（${actual.slice(0, 12)}），疑似图标回退`);
      }
    }
  } else {
    for (const r of requiredRes) {
      if (!candidate.resFiles.includes(r)) {
        errors.push(`工作树缺少必需 Android 资源文件：apps/mobile/android-host/${r}`);
      }
    }
  }

  // 8. Working-tree source style & shared component contract checks (always run when repoRoot is available).
  const repoForStyle = repoRoot ?? (candidate.kind === 'working-tree' ? candidate.path : null);
  if (repoForStyle) {
    checkAppSourceStyles(repoForStyle, errors);
    checkSharedComponentContracts(repoForStyle, errors);
  }

  // 9. Source provenance verification when checking a candidate APK against a working tree.
  let provenance = null;
  if (candidate.kind === 'apk' && repoForStyle && !opts.noProvenance) {
    provenance = checkCandidateProvenance(candidate, repoForStyle, { ...opts, mode }, errors);
  }

  return {
    ok: errors.length === 0,
    mode,
    baseline: baseline ? {
      path: baseline.path,
      sha256: baseline.sha256,
      packageName: baseline.packageName,
      versionCode: baseline.versionCode,
      versionName: baseline.versionName,
      configChangesMask: `0x${baseline.configChangesMask.toString(16).padStart(8, '0')}`,
      testIds: baseline.testIds,
    } : null,
    registry: registry ? {
      packageName: registry.packageName,
      highestShippedVersionCode: registry.highestShippedVersionCode,
      trustedCount: (registry.trustedBaselines ?? []).length,
      revokedCount: (registry.revokedReleases ?? []).length,
    } : null,
    candidate: {
      kind: candidate.kind,
      path: candidate.path,
      ...(candidate.sha256 ? { sha256: candidate.sha256 } : {}),
      packageName: candidate.packageName,
      versionCode: candidate.versionCode,
      versionName: candidate.versionName,
      configChangesMask: `0x${candidate.configChangesMask.toString(16).padStart(8, '0')}`,
      configChangesFlags: candidate.configChangesFlags,
      testIds: candidate.testIds,
    },
    provenance,
    acceptedRemovals,
    missingTestIds,
    missingFeatures,
    errors,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const opts = parseCli(process.argv.slice(2));
    if (opts.help) {
      console.log('用法: node scripts/check-android-release.mjs [--baseline <prev.apk> | --deliveries-dir <dir>] [--baseline-registry <json> | --no-registry] [--candidate <new.apk>] [--repo <dir>] [--reference-build-dir <dir>] [--no-provenance] [--mode release|dev] [--allow-removed <json>] [--json]');
      process.exit(0);
    }
    const result = runAndroidReleaseCheck(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      const baseText = result.baseline
        ? `基线 ${result.baseline.versionName} (v${result.baseline.versionCode})`
        : `可信台账 (已发布 v${result.registry?.highestShippedVersionCode ?? 0})`;
      console.log(`Android 发布预检通过（${result.mode}）：${result.candidate.versionName} (v${result.candidate.versionCode}) 对照 ${baseText}，保留全部既有入口、配置、资源与同源性。`);
    }
    if (!result.ok) {
      for (const err of result.errors) console.error(`- ${err}`);
      process.exit(1);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
