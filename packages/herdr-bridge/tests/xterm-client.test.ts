import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";
import { fileLinks, lineHeight, terminalQuote } from "../src/xterm-content.ts";
import { TerminalUnicodeAddon } from "../src/xterm-unicode.ts";
import { terminalOutput } from "../src/xterm-output.ts";
import { legacyInput, renderScreen } from "../src/xterm-screen.ts";

// The xterm 5.5 UMD entry is CommonJS on Node. It can parse the same byte
// stream and expose the real cells without creating a DOM renderer.
const require = createRequire(import.meta.url);
function createTerminal(t: TestContext, cols = 40) {
  const { Terminal } = require("@xterm/xterm") as typeof import("@xterm/xterm");
  const term = new Terminal({ cols, rows: 4, allowProposedApi: true, scrollback: 10_000 });
  t.after(() => term.dispose());
  term.loadAddon(new TerminalUnicodeAddon());
  return term;
}
function write(term: Terminal, text: string) {
  return new Promise<void>(resolve => term.write(text, resolve));
}

test("xterm parser controls credit across split UTF-8, ANSI and 50,000 lines of scrollback", { timeout: 15_000 }, async t => {
  const term = createTerminal(t);
  const lines = Array.from({ length: 50_000 }, (_, i) => "\x1b[33m中文🙂 " + (i + 1) + "\x1b[0m");
  const data = new TextEncoder().encode(lines.join("\r\n"));
  const done = Promise.withResolvers<void>();
  let credited = 0;
  let parsed = 0;
  let largest = 0;
  const output = terminalOutput((chunk, parsedCallback) => {
    largest = Math.max(largest, chunk.length);
    term.write(chunk, () => {
      parsed += chunk.length;
      parsedCallback();
    });
  }, bytes => {
    credited += bytes;
    if (credited > parsed) done.reject(new Error("credit returned before parsing"));
    if (credited === data.length) done.resolve();
  });
  for (let i = 0; i < data.length; i += 17011) output(data.subarray(i, i + 17011));
  assert.equal(credited, 0);
  await done.promise;
  assert.ok(largest <= 16 * 1024);
  const buffer = term.buffer.normal;
  assert.equal(buffer.baseY, 10_000);
  for (let i = 0; i < buffer.length; i++) {
    assert.equal(buffer.getLine(i)?.translateToString(true), "中文🙂 " + (50_001 - buffer.length + i));
  }
});

test("modern emoji, joined sequences and Chinese each fill exactly two cells", async t => {
  const term = createTerminal(t);
  for (const glyph of ["中", "🫶", "🪿", "🙂", "👩🏽‍💻", "🇨🇳", "❤️", "👩‍👧‍👦", "🫶🏻"]) {
    await write(term, "\r\x1b[2K" + glyph + "a");
    assert.equal(term.buffer.active.cursorX, 3, glyph);
    assert.equal(term.buffer.active.getLine(0)?.translateToString(true), glyph + "a");
  }
});

test("file links follow wrapped cells after Chinese and composite emoji, excluding URL ports and times", async t => {
  const term = createTerminal(t, 16);
  await write(term, "终端 👩🏽‍💻 (src/代码.ts:12:3)\r\nhttp://127.0.0.1:8080 12:34:56\r\nC:\\tmp\\main.rs:9");
  const buffer = term.buffer.active;
  const opened: [string, number][] = [];
  const links = (y: number) => fileLinks(buffer, term.cols, y, (path, line) => opened.push([path, line]));
  const link = links(1)[0]!;
  assert.equal(link.text, "src/代码.ts:12:3");
  assert.deepEqual(link.range, { start: { x: 10, y: 1 }, end: { x: 10, y: 2 } });
  assert.deepEqual(links(2)[0]?.range, link.range);
  link.activate({} as MouseEvent, link.text);
  assert.deepEqual(opened, [["src/代码.ts", 12]]);
  assert.deepEqual(links(3), []);
  assert.deepEqual(links(4), []);
  assert.equal(links(5)[0]?.text, "C:\\tmp\\main.rs:9");
});

test("quote is the current viewport or up to 200 selected lines, preserving wrapped text", async t => {
  const term = createTerminal(t, 12);
  await write(term, "first wrapped line\r\nline 0\r\nline 1");
  assert.equal(terminalQuote(term), "first wrapped line\nline 0\nline 1");
  await write(term, "\r\n" + Array.from({ length: 250 }, (_, i) => "line " + i).join("\r\n"));
  assert.equal(terminalQuote(term), "line 246\nline 247\nline 248\nline 249");
  // SelectionService is attached only after term.open on the actual GTK WebView.
  const quote = terminalQuote({ rows: term.rows, buffer: term.buffer, getSelection: () => Array.from({ length: 210 }, (_, i) => i).join("\r\n") });
  assert.equal(quote.split("\n").length, 200);
  assert.ok(quote.endsWith("\n199"));
});

test("fractional scale aligns both renderer device pixels and CSS row edges", () => {
  for (const dpr of [1, 1.25, 1.5, 1.75, 2]) {
    for (const glyph of [14, 17, 21, 29, 35]) {
      const height = Math.floor(glyph * lineHeight(glyph, dpr));
      assert.ok(height >= glyph);
      assert.equal(Number.isInteger(height / dpr), true);
    }
  }
});

test("legacy snapshots still redraw in place and route text and named keys in order", async t => {
  const term = createTerminal(t);
  const calls: unknown[] = [];
  const done = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (path: string, req: RequestInit) => {
    assert.equal(path, "/api/herdr/rpc");
    calls.push(JSON.parse(String(req.body)));
    if (calls.length === 3) done.resolve();
    return new Response("");
  });
  const send = legacyInput("old", "");
  send("中文");
  send("\r");
  send("\x03");
  await done.promise;
  assert.deepEqual(calls, [
    { method: "pane.send_text", params: { pane_id: "old", text: "中文" } },
    { method: "pane.send_keys", params: { pane_id: "old", keys: ["Enter"] } },
    { method: "pane.send_keys", params: { pane_id: "old", keys: ["Ctrl+c"] } },
  ]);
  renderScreen(term, "first\nold");
  renderScreen(term, "new", { row: 1, col: 3 });
  await write(term, "X");
  assert.equal(term.buffer.active.getLine(0)?.translateToString(true), "new");
  assert.equal(term.buffer.active.getLine(1)?.translateToString(true), "   X");
});
