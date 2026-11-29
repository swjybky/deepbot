#!/usr/bin/env node
// Development happens in the main working tree. Extra worktrees and repository copies kept
// accepted fixes out of main and out of the next package, so verify check rejects them.
// `--patches` classifies every evidence patch file across three states (applied / pending / conflict)
// and rejects unmerged or unresolved-conflict patches unless explicitly resolved with behavioral checks
// in test/patches-resolution.json.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function parseCli(argv) {
  const opts = {
    patches: false,
    json: false,
    strictRelease: false,
    strictScope: null,
    extraDirs: [],
    root: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--patches') opts.patches = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--strict-release') opts.strictRelease = true;
    else if (arg === '--strict-scope') opts.strictScope = argv[++i] ?? null;
    else if (arg === '--extra-dir') opts.extraDirs.push(argv[++i]);
    else if (!arg.startsWith('--') && !opts.root) opts.root = arg;
    else if (arg.startsWith('--')) throw new Error(`未知参数：${arg}`);
  }
  const envDirs = (process.env.DEEPBOT_EXTRA_SCAN_DIRS ?? '').split(':').map(s => s.trim()).filter(Boolean);
  opts.extraDirs = [...new Set([...opts.extraDirs.filter(Boolean), ...envDirs].map(d => resolve(d)))];
  if (opts.strictScope && !['mobile', 'desktop', 'all'].includes(opts.strictScope)) {
    throw new Error(`--strict-scope 必须为 mobile、desktop 或 all，实际为：${opts.strictScope}`);
  }
  return opts;
}

const cli = parseCli(process.argv.slice(2));
const root = resolve(cli.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
const skipDirs = new Set(['node_modules', '.nsh', 'target', '.git']);
const maxDepth = 6;

function worktrees() {
  const git = join(root, '.git');
  if (!existsSync(git)) return [];
  if (lstatSync(git).isFile()) return [{ path: '.', detail: '当前目录本身是附加工作树' }];
  const dir = join(git, 'worktrees');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().map(name => {
    let target = name;
    try { target = dirname(readFileSync(join(dir, name, 'gitdir'), 'utf8').trim()); } catch { /* Report the registration even when its gitdir is gone. */ }
    return { path: target, detail: `git 登记了附加工作树 ${name}` };
  });
}

function isCopy(path) {
  return existsSync(join(path, '.git')) ||
    (existsSync(join(path, 'apps/desktop/App.tsx')) && existsSync(join(path, 'packages/agent/package.json')));
}

function copies(path = root, depth = 0, out = [], externalBase = null) {
  if (depth > maxDepth) return out;
  let entries;
  try { entries = readdirSync(path, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (!entry.isDirectory() || skipDirs.has(entry.name)) continue;
    const child = join(path, entry.name);
    if (isCopy(child)) {
      const display = externalBase ? child : relative(root, child);
      out.push({ path: display, detail: externalBase ? `外部目录存在源码副本（${externalBase}）` : '仓库内有一份源码副本' });
    } else {
      copies(child, depth + 1, out, externalBase);
    }
  }
  return out;
}

function patchFiles(text) {
  const files = new Set();
  for (const [, file] of text.matchAll(/^\+\+\+ b\/(\S+)/gm)) files.add(file);
  for (const [, file] of text.matchAll(/^rename to (\S+)/gm)) files.add(file);
  return [...files];
}

function collectPatchesInDir(path, out = []) {
  let entries;
  try { entries = readdirSync(path, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() && skipDirs.has(entry.name)) continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) collectPatchesInDir(child, out);
    else if (/\.(patch|diff)$/.test(entry.name)) out.push(child);
  }
  return out.sort();
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function safeRelativeFile(rel) {
  if (typeof rel !== 'string' || !rel.trim()) return null;
  const norm = normalize(rel.trim()).replace(/^\.\//, '');
  if (!norm || isAbsolute(norm) || norm.startsWith('..')) return null;
  return norm;
}

function runVerifyChecks(verifyList) {
  if (!Array.isArray(verifyList) || verifyList.length === 0) {
    return '缺少行为验证断言 verify 数组（merged-with-divergence / superseded 必须提供非空 verify）';
  }
  for (const item of verifyList) {
    if (!item || typeof item !== 'object' || typeof item.kind !== 'string') {
      return 'verify 条目缺少有效的 kind 字段';
    }
    const rel = safeRelativeFile(item.file);
    if (!rel) return `verify 条目的 file 必须为仓库内相对路径：${String(item.file)}`;
    const abs = join(root, rel);
    if (item.kind === 'file-exists') {
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        return `行为断言失败（file-exists）：${rel} 不存在`;
      }
      continue;
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      return `行为断言失败：目标文件不存在 ${rel}`;
    }
    const content = readFileSync(abs, 'utf8');
    if (item.kind === 'file-contains') {
      const needles = Array.isArray(item.substrings) ? item.substrings : (typeof item.substring === 'string' ? [item.substring] : []);
      if (!needles.length) return `行为断言无效（file-contains）：${rel} 缺少 substring/substrings`;
      for (const needle of needles) {
        if (!content.includes(needle)) {
          return `行为断言失败（file-contains）：${rel} 缺少必需内容 ${JSON.stringify(needle)}`;
        }
      }
    } else if (item.kind === 'file-not-contains') {
      const needles = Array.isArray(item.substrings) ? item.substrings : (typeof item.substring === 'string' ? [item.substring] : []);
      if (!needles.length) return `行为断言无效（file-not-contains）：${rel} 缺少 substring/substrings`;
      for (const needle of needles) {
        if (content.includes(needle)) {
          return `行为断言失败（file-not-contains）：${rel} 仍包含禁止内容 ${JSON.stringify(needle)}`;
        }
      }
    } else if (item.kind === 'android-config-changes') {
      const flags = Array.isArray(item.flags) ? item.flags : [];
      if (!flags.length) return `行为断言无效（android-config-changes）：${rel} 缺少 flags 数组`;
      const rawAttr = /android:configChanges="([^"]*)"/.exec(content)?.[1] ?? '';
      const present = new Set(rawAttr.split('|').map(s => s.trim()).filter(Boolean));
      const missing = flags.filter(f => !present.has(f));
      if (missing.length) {
        return `行为断言失败（android-config-changes）：${rel} 丢失 ${missing.join('|')}`;
      }
    } else {
      return `未知 verify.kind：${item.kind}`;
    }
  }
  return null;
}

function readResolutions() {
  const resolutionPath = join(root, 'test/patches-resolution.json');
  if (!existsSync(resolutionPath)) return { exists: false, map: new Map(), external: [], globalErrors: [] };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(resolutionPath, 'utf8'));
  } catch (error) {
    return { exists: true, map: new Map(), external: [], globalErrors: [`test/patches-resolution.json 解析失败：${error.message}`] };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.resolutions)) {
    return { exists: true, map: new Map(), external: [], globalErrors: ['test/patches-resolution.json 必须包含 resolutions 数组'] };
  }
  const map = new Map();
  const globalErrors = [];
  for (const entry of parsed.resolutions) {
    if (!entry || typeof entry !== 'object' || typeof entry.patch !== 'string' || !entry.patch.trim()) {
      globalErrors.push('test/patches-resolution.json 存在缺少 patch 路径的记录');
      continue;
    }
    const patch = normalize(entry.patch).replace(/^\.\//, '');
    if (map.has(patch)) {
      globalErrors.push(`test/patches-resolution.json 中 ${patch} 重复登记`);
      continue;
    }
    map.set(patch, entry);
  }
  const external = Array.isArray(parsed.externalPatches) ? parsed.externalPatches : [];
  return { exists: true, map, external, globalErrors };
}

function isTestOnlyPath(file) {
  return /^(?:tools\/control\/|test\/|(?:apps|packages)\/[^/]+\/tests?\/)/.test(file);
}

function scopeMatches(strictScope, files, followupScope) {
  if (!strictScope || strictScope === 'all') return true;
  if (strictScope === 'mobile') {
    if (typeof followupScope === 'string' && /(?:mobile|cross-end|shared|all)/i.test(followupScope)) return true;
    return files.some(f => /^(?:apps\/mobile\/|packages\/agent\/|packages\/coordinator\/|apps\/desktop\/ui\/components\/)/.test(f));
  }
  if (strictScope === 'desktop') {
    if (typeof followupScope === 'string' && /(?:desktop|cross-end|shared|all)/i.test(followupScope)) return true;
    return files.some(f => /^(?:apps\/desktop\/|packages\/agent\/|packages\/coordinator\/)/.test(f));
  }
  return true;
}

const VALID_STATUSES = new Set(['merged-with-divergence', 'superseded', 'test-fixture-only', 'pending-followup']);

function validateCommonFields(entry, expectedSha, pendingFiles, conflictFiles, allTargets) {
  if (expectedSha && (typeof entry.patchSha256 !== 'string' || entry.patchSha256.toLowerCase() !== expectedSha)) {
    return `patchSha256 不匹配（期望 ${expectedSha}）`;
  }
  if (!VALID_STATUSES.has(entry.status)) {
    return `status 必须为 merged-with-divergence、superseded、test-fixture-only 或 pending-followup（实际 ${String(entry.status)}）`;
  }
  if (typeof entry.owner !== 'string' || !entry.owner.trim()) return '缺少非空 owner 归属';
  if (typeof entry.rationale !== 'string' || !entry.rationale.trim()) return '缺少非空 rationale 处理依据';
  if (typeof entry.evidence !== 'string' || !entry.evidence.trim()) return '缺少 evidence 证据路径';

  const evidenceRel = safeRelativeFile(entry.evidence);
  if (!evidenceRel) return `evidence 必须为仓库内相对路径：${entry.evidence}`;
  const evidenceAbs = join(root, evidenceRel);
  if (!existsSync(evidenceAbs) || !statSync(evidenceAbs).isFile()) {
    return `evidence 路径不存在或不是文件：${entry.evidence}`;
  }
  if (!Array.isArray(entry.files) || entry.files.length === 0 || entry.files.some(f => typeof f !== 'string' || !f.trim())) {
    return 'files 必须为非空文件路径数组';
  }
  const covered = new Set(entry.files);

  if (entry.status === 'merged-with-divergence') {
    if (pendingFiles.length > 0) {
      return `status 为 merged-with-divergence 时不允许存在仍可直接应用的 pending 文件：${pendingFiles.join('、')}`;
    }
    const missing = conflictFiles.filter(f => !covered.has(f));
    if (missing.length > 0) return `files 未覆盖冲突文件：${missing.join('、')}`;
    const verifyErr = runVerifyChecks(entry.verify);
    if (verifyErr) return verifyErr;
  } else if (entry.status === 'superseded') {
    const unresolved = [...pendingFiles, ...conflictFiles];
    const missing = unresolved.filter(f => !covered.has(f));
    if (missing.length > 0) return `files 未覆盖待核销文件：${missing.join('、')}`;
    const verifyErr = runVerifyChecks(entry.verify);
    if (verifyErr) return verifyErr;
  } else if (entry.status === 'test-fixture-only') {
    const unresolved = [...pendingFiles, ...conflictFiles];
    const missing = unresolved.filter(f => !covered.has(f));
    if (missing.length > 0) return `files 未覆盖测试替身补丁文件：${missing.join('、')}`;
    const nonTest = [...allTargets, ...entry.files].filter(f => !isTestOnlyPath(f));
    if (nonTest.length > 0) {
      return `test-fixture-only 禁止包含产品源码文件：${[...new Set(nonTest)].join('、')}`;
    }
  } else if (entry.status === 'pending-followup') {
    const unresolved = [...pendingFiles, ...conflictFiles];
    const missing = unresolved.filter(f => !covered.has(f));
    if (missing.length > 0) return `files 未覆盖待后续合入文件：${missing.join('、')}`;
    if (typeof entry.followupScope !== 'string' || !entry.followupScope.trim()) {
      return 'pending-followup 必须声明非空 followupScope';
    }
    const blockedByStrict = cli.strictRelease || (cli.strictScope && scopeMatches(cli.strictScope, allTargets, entry.followupScope));
    if (blockedByStrict) {
      return `严格发布模式阻断未合入主工作树的 pending-followup 补丁（范围 ${entry.followupScope}）：${entry.rationale}`;
    }
  }
  return null;
}

function classifyFile(patchPath, target) {
  const reverse = spawnSync('git', ['apply', '--reverse', '--check', `--include=${target}`, patchPath], { cwd: root, encoding: 'utf8' });
  if (reverse.status === 0) return 'applied';
  const forward = spawnSync('git', ['apply', '--check', `--include=${target}`, patchPath], { cwd: root, encoding: 'utf8' });
  if (forward.status === 0) return 'pending';
  return 'conflict';
}

function auditPatches() {
  const { map: resolutions, external, globalErrors } = readResolutions();
  const seenResolutions = new Set();
  const reports = [];
  const pendingFollowups = [];

  for (const file of collectPatchesInDir(join(root, 'test'))) {
    const patchRel = relative(root, file);
    const sha = sha256File(file);
    const targets = patchFiles(readFileSync(file, 'utf8'));
    const applied = [];
    const pending = [];
    const conflict = [];
    for (const target of targets) {
      const state = classifyFile(file, target);
      if (state === 'applied') applied.push(target);
      else if (state === 'pending') pending.push(target);
      else conflict.push(target);
    }
    const entry = resolutions.get(patchRel);
    if (entry) seenResolutions.add(patchRel);

    let resolutionError = null;
    let resolved = false;
    if (pending.length === 0 && conflict.length === 0) {
      resolved = true;
    } else if (entry) {
      resolutionError = validateCommonFields(entry, sha, pending, conflict, targets);
      if (!resolutionError) {
        resolved = true;
        if (entry.status === 'pending-followup') {
          pendingFollowups.push({ patch: patchRel, followupScope: entry.followupScope, owner: entry.owner });
        }
      }
    }

    reports.push({
      patch: patchRel,
      patchSha256: sha,
      applied,
      pending,
      conflict,
      resolution: entry ? {
        status: entry.status,
        owner: entry.owner,
        rationale: entry.rationale,
        evidence: entry.evidence,
        ...(entry.followupScope ? { followupScope: entry.followupScope } : {}),
      } : null,
      resolutionError,
      resolved,
    });
  }

  for (const patchRel of resolutions.keys()) {
    if (!seenResolutions.has(patchRel)) {
      globalErrors.push(`test/patches-resolution.json 指向不存在的补丁：${patchRel}`);
    }
  }

  // Validate externalPatches behavioral assertions against the main working tree.
  const externalReports = [];
  const extBySha = new Map();
  for (const ext of external) {
    if (!ext || typeof ext !== 'object' || typeof ext.relativePath !== 'string') {
      globalErrors.push('test/patches-resolution.json externalPatches 存在缺少 relativePath 的记录');
      continue;
    }
    if (typeof ext.patchSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(ext.patchSha256)) {
      externalReports.push({
        patch: `external:${ext.relativePath}`,
        relativePath: ext.relativePath,
        patchSha256: ext.patchSha256 ?? null,
        resolution: null,
        resolutionError: 'externalPatches 条目缺少有效 64 位 patchSha256',
        resolved: false,
      });
      continue;
    }
    extBySha.set(ext.patchSha256.toLowerCase(), ext);
    const err = validateCommonFields(ext, null, [], ext.files ?? [], ext.files ?? []);
    const resolved = !err;
    if (!err && ext.status === 'pending-followup') {
      pendingFollowups.push({ patch: `external:${ext.relativePath}`, followupScope: ext.followupScope, owner: ext.owner });
    }
    externalReports.push({
      patch: `external:${ext.relativePath}`,
      relativePath: ext.relativePath,
      patchSha256: ext.patchSha256 ?? null,
      resolution: { status: ext.status, owner: ext.owner, rationale: ext.rationale, evidence: ext.evidence },
      resolutionError: err,
      resolved,
    });
  }

  // When --extra-dir is specified, verify every discovered external .patch/.diff is registered.
  for (const extraDir of cli.extraDirs) {
    if (!existsSync(extraDir)) continue;
    for (const file of collectPatchesInDir(extraDir)) {
      const sha = sha256File(file);
      const reg = extBySha.get(sha);
      if (!reg) {
        externalReports.push({
          patch: file,
          patchSha256: sha,
          resolution: null,
          resolutionError: `外部目录发现未登记到 externalPatches 的历史补丁：${file}（SHA-256 ${sha}）`,
          resolved: false,
        });
      }
    }
  }

  const allItems = [...reports, ...externalReports];
  const blocking = allItems.filter(item => !item.resolved);
  return {
    ok: globalErrors.length === 0 && blocking.length === 0,
    strictRelease: cli.strictRelease,
    strictScope: cli.strictScope,
    globalErrors,
    patches: reports,
    externalPatches: externalReports,
    pendingFollowups,
    blocking,
  };
}

if (cli.patches) {
  const audit = auditPatches();
  if (cli.json) {
    console.log(JSON.stringify(audit, null, 2));
  }
  if (!audit.ok) {
    for (const err of audit.globalErrors) console.error(err);
    for (const item of audit.blocking) {
      console.error(item.patch);
      if (item.pending?.length) console.error(`  仍可直接应用：${item.pending.join('、')}`);
      if (item.conflict?.length) console.error(`  冲突未核销：${item.conflict.join('、')}`);
      if (item.resolutionError) console.error(`  核销无效：${item.resolutionError}`);
    }
    console.error('以上证据补丁存在未合入、行为断言未通过或未核销的冲突改动。先合入主工作树并验收，或在 test/patches-resolution.json 登记归属、处理依据、证据路径与 verify 行为断言后再打包。');
    process.exit(1);
  }
  if (!cli.json) {
    for (const item of audit.pendingFollowups) {
      console.log(`已挂账待后续合入（pending-followup, ${item.followupScope}）：${item.patch}`);
    }
    console.log('test/ 与外部登记补丁均已合入工作区、行为校验通过或已如实登记处置。');
  }
} else {
  const hits = [...worktrees(), ...copies()];
  for (const extraDir of cli.extraDirs) {
    if (existsSync(extraDir)) copies(extraDir, 0, hits, extraDir);
  }
  if (hits.length) {
    for (const hit of hits) console.error(`${hit.path}  [source-copies] ${hit.detail}`);
    console.error('处理：把副本里的改动合回主工作树并验收，再用 git worktree remove 或删除副本目录。开发只在主工作树进行，见 .agents/skills/ccs-mode/SKILL.md。');
    process.exit(1);
  }
  console.log('没有附加工作树或仓库副本。');
}
