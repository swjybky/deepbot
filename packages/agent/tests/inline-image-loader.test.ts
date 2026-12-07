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
