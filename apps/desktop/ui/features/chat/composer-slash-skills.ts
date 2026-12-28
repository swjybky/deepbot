import type { SkillEntry } from "../../state/runtime";

export interface SlashSkillItem {
  id: string;
  name: string;
  description: string;
}

export interface SlashSkillTrigger {
  /** Index of the leading `/` in the draft string. */
  start: number;
  /** End index of the active `/keyword` token (caret position). */
  end: number;
  /** Keyword typed after `/`, containing no whitespace or `/`. */
  query: string;
}

export interface SlashSkillPopupState {
  trigger: SlashSkillTrigger;
  items: readonly SlashSkillItem[];
}

const SLASH_SKILL_TOKEN_RE = /(^|\s)\/([^\s/]*)$/;

/** Mirrors agent runtime loading: only enabled skills whose directory health is ready. */
export function resolveBotEnabledSkills(
  skillIds: readonly string[] | undefined,
  allSkills: readonly SkillEntry[] | undefined,
): SlashSkillItem[] {
  if (!skillIds?.length || !allSkills?.length) return [];
  const readyById = new Map<string, SkillEntry>();
  for (const entry of allSkills) {
    if (entry.health === "ready") readyById.set(entry.id, entry);
  }
  const seen = new Set<string>();
  const items: SlashSkillItem[] = [];
  for (const id of skillIds) {
    if (seen.has(id)) continue;
    const entry = readyById.get(id);
    if (!entry) continue;
    seen.add(id);
    items.push({
      id: entry.id,
      name: entry.name.trim() || entry.id,
      description: entry.description.trim(),
    });
  }
  return items;
}

/** Infers caret position after a single text edit when native selection callbacks lag or omit. */
export function computeCursorAfterEdit(prev: string, next: string): number {
  const minLen = Math.min(prev.length, next.length);
  let prefix = 0;
  while (prefix < minLen && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    prev.charCodeAt(prev.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  return next.length - suffix;
}

/**
 * Detects an active `/keyword` trigger at start-of-input or right after whitespace.
 * Rejects URLs (`https://...`), paths (`/Users/me/file`), and mid-word slashes (`a/b`).
 */
export function parseSlashSkillTrigger(
  text: string,
  cursor?: number | null,
): SlashSkillTrigger | null {
  const pos = cursor == null ? text.length : Math.max(0, Math.min(text.length, cursor));
  const after = text.slice(pos);
  if (after.length > 0 && !/^\s/.test(after)) return null;
  const before = text.slice(0, pos);
  const match = SLASH_SKILL_TOKEN_RE.exec(before);
  if (!match) return null;
  const leading = match[1] ?? "";
  const query = match[2] ?? "";
  return {
    start: match.index + leading.length,
    end: pos,
    query,
  };
}

export function filterSlashSkills(
  skills: readonly SlashSkillItem[],
  query: string,
): SlashSkillItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...skills];
  const ranked: { item: SlashSkillItem; rank: number }[] = [];
  for (const item of skills) {
    const nameLower = item.name.toLowerCase();
    const idLower = item.id.toLowerCase();
    const descLower = item.description.toLowerCase();
    let rank = 3;
    if (
      nameLower.startsWith(q) ||
      nameLower.split(/[-_.:/\s]+/).some((part) => part.startsWith(q))
    ) {
      rank = 0;
    } else if (nameLower.includes(q) || idLower.includes(q)) {
      rank = 1;
    } else if (descLower.includes(q)) {
      rank = 2;
    }
    if (rank < 3) ranked.push({ item, rank });
  }
  ranked.sort((a, b) => a.rank - b.rank);
  return ranked.map((entry) => entry.item);
}

export function resolveSlashSkillPopup(input: {
  draft: string;
  cursor?: number | null;
  skills: readonly SlashSkillItem[];
  dismissedStart: number | null;
  disabled?: boolean;
}): SlashSkillPopupState | null {
  if (input.disabled || input.skills.length === 0) return null;
  const trigger = parseSlashSkillTrigger(input.draft, input.cursor);
  if (!trigger) return null;
  if (input.dismissedStart !== null && input.dismissedStart === trigger.start) return null;
  const items = filterSlashSkills(input.skills, trigger.query);
  if (items.length === 0) return null;
  return { trigger, items };
}

export function applySlashSkillSelection(
  draft: string,
  trigger: SlashSkillTrigger,
  skill: Pick<SlashSkillItem, "name">,
): { text: string; cursor: number } {
  const prefix = draft.slice(0, trigger.start);
  const suffix = draft.slice(trigger.end);
  const inserted = `/${skill.name} `;
  const tail = suffix.startsWith(" ") ? suffix.slice(1) : suffix;
  return {
    text: `${prefix}${inserted}${tail}`,
    cursor: prefix.length + inserted.length,
  };
}
