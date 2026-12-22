import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage, Snapshot } from "../src/protocol.ts";
import { EventWriter } from "../src/runtime/event-writer.ts";

const snapshot = (text: string, seq: number, extra: object = {}): AgentMessage =>
  ({ type: "snapshot", snapshot: { messages: [{ text }] } as unknown as Snapshot, seq, ...extra });

function writer() {
  let output = "";
  const log: string[] = [];
  const events = new EventWriter(chunk => { output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(); }, line => log.push(line));
  return { events, log, lines: () => output.split("\n").filter(Boolean).map(line => JSON.parse(line) as AgentMessage) };
}

test("event writer keeps every field of a snapshot line", () => {
  const w = writer();
  const event = snapshot("第一行\n第二行 \u2028", 7, { requestId: "sync-1" });
  w.events.emit(event);
  assert.deepEqual(w.lines(), [event]);
  w.events.close();
});

test("event writer skips only an exact repeat that nothing asked for", () => {
  const w = writer();
  w.events.emit(snapshot("a", 1));
  w.events.emit(snapshot("a", 2));
  w.events.emit(snapshot("a", 3));
  assert.deepEqual(w.lines().map(e => e.seq), [1]);

  w.events.emit(snapshot("b", 4));
  assert.deepEqual(w.lines().map(e => e.seq), [1, 4]);

  // A command such as sync must get its snapshot.
  w.events.commandReceived();
  w.events.emit(snapshot("b", 5));
  assert.deepEqual(w.lines().map(e => e.seq), [1, 4, 5]);

  // After any other event the desktop no longer shows exactly that snapshot.
  w.events.emit({ type: "ack", requestId: "x", seq: 6 });
  w.events.emit(snapshot("b", 7));
  assert.deepEqual(w.lines().map(e => e.seq), [1, 4, 5, 6, 7]);
  w.events.close();
});

test("event writer reports sizes without content", () => {
  const w = writer();
  w.events.emit(snapshot("秘密内容", 1));
  w.events.emit(snapshot("秘密内容", 2));
  w.events.report();
  assert.equal(w.log.length, 1);
  assert.match(w.log[0]!, /snapshot 1× 0\.0 MB.*repeated snapshots skipped 1/);
  assert.doesNotMatch(w.log[0]!, /秘密/);
  w.events.report();
  assert.equal(w.log.length, 1);
  w.events.close();
});
