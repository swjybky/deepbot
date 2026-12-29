import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { createContext, Script } from "node:vm";
import type { Request } from "./shims/express.ts";

const MAX_HITS = 2000;
const MAX_BYTES = 1024 * 1024;
interface Hit { path: string; line: number; column: number; text: string }

function searchPattern(query: Request["query"]) {
  const q = query.q;
  if (typeof q !== "string" || !q || q.length > 512) throw new Error("请输入 1 至 512 个字符");
  const source = query.regex === "1" ? q : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = "[\\p{L}\\p{N}\\p{M}_]";
  const pattern = query.word === "1" ? `(?<!${word})(?:${source})(?!${word})` : source;
  try {
    return new RegExp(pattern, query.case === "1" ? "u" : "iu");
  } catch {
    throw new Error("正则表达式无效");
  }
}

function readText(full: string, buffer: Buffer) {
  const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return;
    const bytes = buffer.subarray(0, fs.readSync(fd, buffer, 0, stat.size, 0));
    if (!bytes.includes(0) && isUtf8(bytes)) return bytes.toString();
  } finally {
    fs.closeSync(fd);
  }
}

export async function searchWorkspace(
  req: Request,
  scan: () => Promise<{ entries: { type: string; path: string }[]; truncated: boolean }>,
  resolve: (rel: string) => string,
) {
  const pattern = searchPattern(req.query);
  const hits: Hit[] = [];
  const tree = await scan();
  const buffer = Buffer.allocUnsafe(MAX_BYTES);
  const batch: { path: string; content: string }[] = [];
  function match() {
    for (const { path, content } of batch) {
      if (req.query.regex !== "1" && !pattern.test(content)) continue;
      let line = 0;
      for (const text of content.split(/\r\n?|\n/)) {
        line++;
        const index = text.search(pattern);
        if (index < 0) continue;
        if (hits.length === MAX_HITS) return true;
        const start = Math.max(0, index - 80);
        hits.push({ path, line, column: index + 1, text: text.slice(start, start + 240) });
      }
    }
    return false;
  }
  // Only the fixed callback runs in the VM. A pathological user pattern must not
  // stall terminal I/O, and a timeout must not interrupt an open file handle.
  const timed = req.query.regex === "1" ? new Script("match()") : null;
  const context = timed ? createContext({ match }) : undefined;
  const deadline = Date.now() + 5000;
  let i = 0;
  while (i < tree.entries.length) {
    let size = 0;
    // Bound skipped entries too. A tree full of binaries still does disk I/O.
    const stop = Math.min(i + 64, tree.entries.length);
    while (i < stop && size < MAX_BYTES) {
      const item = tree.entries[i++]!;
      if (item.type !== "file") continue;
      try {
        const content = readText(resolve(item.path), buffer);
        if (content) {
          size += content.length;
          batch.push({ path: item.path, content });
        }
      } catch {
        // A file may have disappeared or become inaccessible since the tree scan.
      }
    }
    try {
      if (timed && context ? timed.runInContext(context, { timeout: 80 }) : match()) {
        return { hits, truncated: true };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new Error("正则匹配超时，请简化表达式");
      throw err;
    }
    if (Date.now() > deadline || req.rawReq?.socket.destroyed) return { hits, truncated: true };
    batch.length = 0;
    await yieldLoop();
  }
  return { hits, truncated: tree.truncated };
}
