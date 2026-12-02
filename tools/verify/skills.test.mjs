// Shared skills live once in .agents/skills/. Codex, Pi and Antigravity read that
// directory directly; Claude Code only reads .claude/skills/, which is a symlink to it.
// This keeps the layout and frontmatter usable by all four.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { repo } from './paths.mjs';

const root = join(repo, '.agents', 'skills');
const skills = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();

function frontmatter(name) {
  const raw = readFileSync(join(root, name, 'SKILL.md'), 'utf8');
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw);
  assert.ok(fm, `${name}/SKILL.md starts with a --- frontmatter block`);
  const fields = {};
  const lines = fm[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([a-z][a-z0-9-]*):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][-+]?$/.test(value)) { // block scalar: indented continuation lines
      const block = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) block.push(lines[++i].trim());
      value = block.join(' ');
    }
    fields[kv[1]] = value.replace(/^(['"])(.*)\1$/, '$2');
  }
  return fields;
}

test('.claude/skills is a relative symlink to .agents/skills', () => {
  const link = join(repo, '.claude', 'skills');
  assert.ok(lstatSync(link).isSymbolicLink(), '.claude/skills must be a symlink, not a copy');
  assert.equal(readlinkSync(link), '../.agents/skills');
  assert.equal(realpathSync(link), realpathSync(root));
});

test('no tool-specific skill copies that would shadow .agents/skills', () => {
  for (const dir of ['.agent/skills', '_agents/skills', '_agent/skills', '.pi/skills', '.codex/skills', '.gemini/skills'])
    assert.ok(!existsSync(join(repo, dir)), `${dir} duplicates .agents/skills; keep one source`);
});

test('every skill has portable Agent Skills frontmatter', () => {
  assert.ok(skills.length > 0);
  for (const name of skills) {
    const fm = frontmatter(name);
    assert.equal(fm.name, name, `${name}: name must equal the directory name`);
    assert.match(name, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${name}: lowercase letters, digits and single hyphens`);
    assert.ok(name.length <= 64, `${name}: name is at most 64 characters`);
    assert.ok(fm.description, `${name}: description is required`);
    assert.ok(fm.description.length <= 1024, `${name}: description is at most 1024 characters`);
  }
});

test('relative links inside skills resolve', () => {
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.md') ? [join(dir, e.name)] : []);
  for (const file of skills.flatMap(name => walk(join(root, name)))) {
    for (const [, target] of readFileSync(file, 'utf8').matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue;
      assert.ok(existsSync(join(file, '..', target)), `${file.slice(repo.length + 1)} links to missing ${target}`);
    }
  }
});
