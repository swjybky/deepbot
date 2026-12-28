import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PI_LIVE_EXTENSION_NAME,
  PI_LIVE_MARKER,
  PiLiveFollow,
  piLiveDir,
  startHerdrBridge,
} from "@deepbot/herdr-bridge";

test("startHerdrBridge restores pi/omp alma-live.ts streaming extension without installing Alma skills", async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), "deepbot-pi-live-home-"));
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-pi-live-data-"));

  mkdirSync(join(tmpHome, ".pi", "agent"), { recursive: true });
  mkdirSync(join(tmpHome, ".omp", "agent"), { recursive: true });
  mkdirSync(join(tmpHome, ".claude", "skills"), { recursive: true });
  mkdirSync(join(tmpHome, ".agents", "skills"), { recursive: true });

  const bridge = await startHerdrBridge({ dataDir, piLiveHome: tmpHome });
  try {
    const piExt = join(tmpHome, ".pi", "agent", "extensions", PI_LIVE_EXTENSION_NAME);
    const ompExt = join(tmpHome, ".omp", "agent", "extensions", PI_LIVE_EXTENSION_NAME);
    assert.equal(existsSync(piExt), true, "expected ~/.pi/agent/extensions/alma-live.ts to be synced on bridge startup");
    assert.equal(existsSync(ompExt), true, "expected ~/.omp/agent/extensions/alma-live.ts to be synced on bridge startup");

    const piCode = readFileSync(piExt, "utf8");
    assert.ok(piCode.includes(PI_LIVE_MARKER), "expected managed marker in alma-live.ts");
    assert.ok(piCode.includes("EVERY_MS = 120"), "expected 120ms streaming cadence in alma-live.ts");
    assert.ok(piCode.includes("message_update"), "expected message_update hook for live streaming");

    // Alma skills must remain disabled (never written into user agent dirs)
    for (const skillName of ["alma-send-file", "alma-swarm", "alma-lead", "alma-legion"]) {
      assert.equal(existsSync(join(tmpHome, ".claude", "skills", skillName)), false, `unexpected Alma skill ${skillName} in .claude/skills`);
      assert.equal(existsSync(join(tmpHome, ".agents", "skills", skillName)), false, `unexpected Alma skill ${skillName} in .agents/skills`);
      assert.equal(existsSync(join(tmpHome, ".pi", "agent", "skills", skillName)), false, `unexpected Alma skill ${skillName} in .pi/agent/skills`);
    }
  } finally {
    await bridge.close();
    rmSync(tmpHome, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("startHerdrBridge preserves user-customized alma-live.ts without managed marker and supports piLiveExtensions: false", async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), "deepbot-pi-live-custom-home-"));
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-pi-live-custom-data-"));

  const piExtDir = join(tmpHome, ".pi", "agent", "extensions");
  mkdirSync(piExtDir, { recursive: true });
  const customPath = join(piExtDir, PI_LIVE_EXTENSION_NAME);
  const customContent = "// user custom pi extension\nexport default function () {}\n";
  writeFileSync(customPath, customContent, "utf8");

  const bridge = await startHerdrBridge({ dataDir, piLiveHome: tmpHome });
  try {
    assert.equal(readFileSync(customPath, "utf8"), customContent);
  } finally {
    await bridge.close();
  }

  const tmpHomeOff = mkdtempSync(join(tmpdir(), "deepbot-pi-live-off-home-"));
  mkdirSync(join(tmpHomeOff, ".pi", "agent"), { recursive: true });
  const bridgeOff = await startHerdrBridge({ dataDir, piLiveExtensions: false, piLiveHome: tmpHomeOff });
  try {
    assert.equal(existsSync(join(tmpHomeOff, ".pi", "agent", "extensions", PI_LIVE_EXTENSION_NAME)), false);
  } finally {
    await bridgeOff.close();
    rmSync(tmpHome, { recursive: true, force: true });
    rmSync(tmpHomeOff, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("PiLiveFollow streams partial pi snapshots incrementally and suppresses stale file once transcript finishes", () => {
  const tmpHome = mkdtempSync(join(tmpdir(), "deepbot-pi-live-follow-"));
  try {
    const sessionId = "sess-stream-1";
    const transcriptFile = join(tmpHome, "2026-12-27_sess-stream-1.jsonl");
    writeFileSync(transcriptFile, "", "utf8");
    const liveDir = piLiveDir(tmpHome);
    mkdirSync(liveDir, { recursive: true });
    const liveFile = join(liveDir, `${sessionId}.json`);
    const ts = 1798300000000;

    const follow = new PiLiveFollow(transcriptFile, sessionId, tmpHome);
    const parse = (m: { timestamp?: number; content?: unknown }) => [
      {
        id: `pi:${m.timestamp}:0`,
        text: Array.isArray(m.content) ? String((m.content[0] as { text?: string })?.text ?? "") : "",
        streaming: true,
      },
    ];

    assert.equal(follow.next(parse), null);

    // 1st streaming chunk
    writeFileSync(
      liveFile,
      JSON.stringify({ at: Date.now(), message: { role: "assistant", timestamp: ts, content: [{ type: "text", text: "Hello" }] } }),
      "utf8"
    );
    const first = follow.next(parse);
    assert.deepEqual(first, [{ id: `pi:${ts}:0`, text: "Hello", streaming: true }]);
    // Unchanged stamp returns null (no duplicate spam)
    assert.equal(follow.next(parse), null);

    // 2nd streaming chunk (bigger size -> new stamp)
    writeFileSync(
      liveFile,
      JSON.stringify({
        at: Date.now() + 120,
        message: { role: "assistant", timestamp: ts, content: [{ type: "text", text: "Hello streaming world!" }] },
      }),
      "utf8"
    );
    const second = follow.next(parse);
    assert.deepEqual(second, [{ id: `pi:${ts}:0`, text: "Hello streaming world!", streaming: true }]);

    // Once the final message arrives in the transcript, a stale live file must never overwrite it
    follow.finished([{ id: `pi:${ts}:0` }]);
    writeFileSync(
      liveFile,
      JSON.stringify({
        at: Date.now() + 240,
        message: { role: "assistant", timestamp: ts, content: [{ type: "text", text: "stale partial" }] },
      }),
      "utf8"
    );
    assert.equal(follow.next(parse), null);
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});
