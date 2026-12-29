// Minimal unique-names-generator shim for worktree branch naming.
export const adjectives = [
  "amber", "brisk", "calm", "clear", "crisp", "eager", "fresh", "gentle",
  "keen", "lively", "mellow", "nimble", "quiet", "rapid", "steady", "swift",
];
export const animals = [
  "badger", "crane", "falcon", "finch", "fox", "heron", "lynx", "otter",
  "owl", "panda", "robin", "seal", "swift", "tiger", "whale", "wren",
];

export function uniqueNamesGenerator(opts: {
  dictionaries: string[][];
  separator?: string;
  length?: number;
}): string {
  const sep = opts.separator ?? "_";
  const count = opts.length ?? opts.dictionaries.length;
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const dict = opts.dictionaries[i % opts.dictionaries.length] ?? adjectives;
    parts.push(dict[Math.floor(Math.random() * dict.length)] ?? "work");
  }
  return parts.join(sep);
}
