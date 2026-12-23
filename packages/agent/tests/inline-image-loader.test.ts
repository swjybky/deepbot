import test from "node:test";
import assert from "node:assert/strict";
import { createMarkdownImageLoader } from "../src/shared/inline-image-loader.ts";
import type { PreviewRef, PreviewUpdate } from "../src/preview.ts";

const parentRef: PreviewRef = {
  ownerHostId: "host-1",
  botId: "bot-1",
  ownerEpoch: 0,
  source: { kind: "artifact", artifactId: "art-1" },
};

test("batch cancelling active and queued inline image jobs does not cascade-start queued jobs", async () => {
  const started: string[] = [];
  const disposed: string[] = [];
  const loader = createMarkdownImageLoader((ref: PreviewRef, _update: PreviewUpdate) => {
    const key = ref.source.kind === "markdownImage" ? ref.source.imageKey : "";
    started.push(key);
    return () => {
      disposed.push(key);
    };
  }, 2);
  const source = loader.sourceForParent(parentRef);
  assert.ok(source);

  const stops = ["k1", "k2", "k3", "k4", "k5", "k6"].map((key) => source.load(key, () => {}));
  assert.deepEqual(started, ["k1", "k2"]);

  // Synchronously unmount active jobs first, then queued jobs (typical UI subtree unmount order).
  for (const stop of stops) stop();
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(started, ["k1", "k2"]);
  assert.deepEqual(disposed, ["k1", "k2"]);
});

test("cancelling one active job still starts remaining uncancelled queued job on microtask", async () => {
  const started: string[] = [];
  const loader = createMarkdownImageLoader((ref: PreviewRef) => {
    const key = ref.source.kind === "markdownImage" ? ref.source.imageKey : "";
    started.push(key);
    return () => {};
  }, 2);
  const source = loader.sourceForParent(parentRef);
  assert.ok(source);

  const stop1 = source.load("k1", () => {});
  const stop2 = source.load("k2", () => {});
  const stop3 = source.load("k3", () => {});
  assert.deepEqual(started, ["k1", "k2"]);

  stop1();
  assert.deepEqual(started, ["k1", "k2"]);
  await Promise.resolve();
  assert.deepEqual(started, ["k1", "k2", "k3"]);

  stop2();
  stop3();
});

test("deferDrain prioritizes newest messages first regardless of top-to-bottom mount order", async () => {
  const started: string[] = [];
  const finishQueue: Array<() => void> = [];
  const loader = createMarkdownImageLoader(
    (ref: PreviewRef, update: PreviewUpdate) => {
      const id = ref.source.kind === "messageImage" ? `${ref.source.messageId}:${ref.source.imageKey}` : "";
      started.push(id);
      finishQueue.push(() => {
        update({
          status: "ready",
          file: {
            meta: { name: "ok.png", kind: "image", mime: "image/png", bytes: 4, originalBytes: 4, truncated: false, version: "1" },
            content: "file:///tmp/ok.png",
          },
        });
      });
      return () => {};
    },
    { maxConcurrent: 2, localMaxConcurrent: 2, isLocal: (ref) => ref.ownerHostId === "host-local", deferDrain: true },
  );

  // Mount oldest -> newest in chronological order; newest must win the initial slots.
  const stops = [
    { messageId: "m-1", priority: 100 },
    { messageId: "m-2", priority: 200 },
    { messageId: "m-3", priority: 300 },
    { messageId: "m-4", priority: 400 },
    { messageId: "m-5", priority: 500 },
  ].map(({ messageId, priority }) =>
    loader
      .sourceForMessage({ ownerHostId: "host-local", botId: "b1", ownerEpoch: 0, messageId, priority })
      .load(`k-${messageId}`, () => {}),
  );

  assert.deepEqual(started, []);
  await Promise.resolve();
  assert.deepEqual(started, ["m-5:k-m-5", "m-4:k-m-4"]);

  finishQueue.shift()!();
  assert.deepEqual(started, ["m-5:k-m-5", "m-4:k-m-4", "m-3:k-m-3"]);

  finishQueue.shift()!();
  assert.deepEqual(started, ["m-5:k-m-5", "m-4:k-m-4", "m-3:k-m-3", "m-2:k-m-2"]);

  for (const stop of stops) stop();
});

test("separate local and remote pools allow higher local concurrency without being blocked by remote loads, and manage release semantics", async () => {
  const started: string[] = [];
  const released: string[] = [];
  const updates = new Map<string, PreviewUpdate>();
  const loader = createMarkdownImageLoader(
    (ref: PreviewRef, update: PreviewUpdate) => {
      const tag = `${ref.ownerHostId}:${ref.source.kind === "messageImage" ? ref.source.imageKey : ""}`;
      started.push(tag);
      updates.set(tag, update);
      return () => {
        released.push(tag);
      };
    },
    { maxConcurrent: 2, localMaxConcurrent: 6, isLocal: (ref) => ref.ownerHostId === "local", deferDrain: true },
  );

  const remoteSrc = loader.sourceForMessage({ ownerHostId: "remote", botId: "rb", ownerEpoch: 0, messageId: "rm1", priority: 10 });
  const localSrc = loader.sourceForMessage({ ownerHostId: "local", botId: "lb", ownerEpoch: 0, messageId: "lm1", priority: 10 });
  assert.equal(remoteSrc.persistentFileUrls, undefined);
  assert.equal(localSrc.persistentFileUrls, true);

  const remoteStops = ["r1", "r2", "r3", "r4"].map((k) => remoteSrc.load(k, () => {}));
  const localStops = ["l1", "l2", "l3", "l4", "l5", "l6", "l7"].map((k) => localSrc.load(k, () => {}));
  await Promise.resolve();

  // Remote stays capped at 2 while local starts 6 concurrently in its own pool.
  assert.deepEqual(started.filter((s) => s.startsWith("remote:")), ["remote:r1", "remote:r2"]);
  assert.deepEqual(started.filter((s) => s.startsWith("local:")), [
    "local:l1",
    "local:l2",
    "local:l3",
    "local:l4",
    "local:l5",
    "local:l6",
  ]);

  const readyFile = {
    status: "ready" as const,
    file: {
      meta: { name: "x.png", kind: "image" as const, mime: "image/png", bytes: 4, originalBytes: 4, truncated: false, version: "1" },
      content: "file:///tmp/x.png",
    },
  };
  // Settle l1 and r1, then unmount both plus in-flight l2.
  updates.get("local:l1")!(readyFile);
  updates.get("remote:r1")!(readyFile);
  localStops[0]!(); // Settled local -> no redundant preview.release
  localStops[1]!(); // In-flight local -> must still cancel
  remoteStops[0]!(); // Settled remote -> must still release remote PreviewCache temp file

  assert.equal(released.includes("local:l1"), false, "settled local persistent image skips redundant release");
  assert.equal(released.includes("local:l2"), true, "in-flight local image still cancels on unmount");
  assert.equal(released.includes("remote:r1"), true, "settled remote image still releases temp preview cache");

  for (const stop of [...remoteStops.slice(1), ...localStops.slice(2)]) stop();
});
