import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, Model } from "@earendil-works/pi-ai";
import { DeepBotApp } from "../src/runtime/app.ts";
import { BOT_AVATAR_STYLES } from "../src/protocol.ts";
import { compactDirectory, directoryBot } from "../src/multihost/peer-directory.ts";

const samplePngPath = resolve(import.meta.dirname, "../../../apps/desktop/tests/fixtures/bot-avatar-sample.png");
const samplePngDataUri = `data:image/png;base64,${readFileSync(samplePngPath).toString("base64")}`;

function mockModels() {
  const model: Model<Api> = {
    id: "test-model",
    name: "Test",
    api: "openai-completions",
    provider: "test",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };
  const stream = () => new AssistantMessageEventStream();
  const models = createModels();
  models.setProvider(
    createProvider({
      id: "test",
      models: [model],
      api: { stream, streamSimple: stream },
      auth: {
        apiKey: {
          name: "test",
          login: async () => ({ type: "api_key", key: "test" }),
          resolve: async () => ({ auth: { apiKey: "test" } }),
        },
      },
    }),
  );
  return models;
}

async function openTestApp(dataDir: string) {
  return DeepBotApp.open({
    dataDir,
    models: mockModels(),
    provider: "test",
    modelId: "test-model",
    debounceMs: 10,
    tickMs: 20,
    emit: () => {},
  });
}

test("bot.upsert persists built-in 2D avatarStyle and custom avatarImage, preserves on unrelated updates, and clears back to built-in 2D", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-bot-avatar-"));
  let app = await openTestApp(dataDir);
  try {
    // Create a bot with a no-eye built-in 2D style and a custom local image.
    await app.command({
      type: "bot.upsert",
      requestId: "avatar-create",
      bot: {
        id: "custom-bot",
        name: "小团子",
        shape: "cloud",
        color: "#8B5CF6",
        avatarStyle: "blush",
        avatarImage: samplePngDataUri,
      },
    });

    let snap = (await app.ledgerSnapshot()).data;
    let bot = snap.bots.find((b) => b.id === "custom-bot");
    assert.ok(bot, "bot should exist after create");
    assert.equal(bot.avatarStyle, "blush");
    assert.equal(bot.avatarImage, samplePngDataUri);

    // Unrelated update (rename) preserves both avatarStyle and avatarImage.
    await app.command({
      type: "bot.upsert",
      requestId: "avatar-rename",
      bot: {
        id: "custom-bot",
        name: "小团子 Pro",
      },
    });
    snap = (await app.ledgerSnapshot()).data;
    bot = snap.bots.find((b) => b.id === "custom-bot");
    assert.equal(bot?.name, "小团子 Pro");
    assert.equal(bot?.avatarStyle, "blush");
    assert.equal(bot?.avatarImage, samplePngDataUri);

    // Multi-host directory projection carries both avatarStyle and avatarImage for mobile/peers.
    const dirBot = directoryBot(bot!);
    assert.equal(dirBot.avatarStyle, "blush");
    assert.equal(dirBot.avatarImage, samplePngDataUri);
    const page = compactDirectory(
      {
        hostId: "h1",
        hostLabel: "dev",
        seq: 1,
        bots: [bot!],
        threads: [],
        messages: [],
        works: [],
        assignments: [],
        attentions: [],
        artifacts: [],
        rules: [],
        routines: [],
        memories: [],
        typing: {},
        errors: {},
      },
      "req-dir",
    );
    assert.equal(page.bots[0]?.avatarStyle, "blush");
    assert.equal(page.bots[0]?.avatarImage, samplePngDataUri);

    // Switch back to built-in 2D style by setting avatarImage: null and changing avatarStyle.
    await app.command({
      type: "bot.upsert",
      requestId: "avatar-reset",
      bot: {
        id: "custom-bot",
        name: "小团子 Pro",
        avatarStyle: "minimal",
        avatarImage: null,
      },
    });
    snap = (await app.ledgerSnapshot()).data;
    bot = snap.bots.find((b) => b.id === "custom-bot");
    assert.equal(bot?.avatarStyle, "minimal");
    assert.equal(bot?.avatarImage, undefined);

    // Reopen from disk to prove persistence across sidecar restart.
    await app.close();
    app = await openTestApp(dataDir);
    const restored = (await app.ledgerSnapshot()).data.bots.find((b) => b.id === "custom-bot");
    assert.equal(restored?.avatarStyle, "minimal");
    assert.equal(restored?.avatarImage, undefined);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("bot.upsert rejects unsupported avatarStyle and invalid non-image avatarImage payloads at the boundary", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-bot-avatar-err-"));
  const app = await openTestApp(dataDir);
  try {
    for (const style of BOT_AVATAR_STYLES) {
      await app.command({
        type: "bot.upsert",
        requestId: `style-${style}`,
        bot: { id: "xiaocai", name: "小菜", avatarStyle: style },
      });
    }
    await assert.rejects(
      app.command({
        type: "bot.upsert",
        requestId: "bad-style",
        bot: { id: "xiaocai", name: "小菜", avatarStyle: "scary-3d-eyeball" },
      }),
      /头像款式/,
    );
    await assert.rejects(
      app.command({
        type: "bot.upsert",
        requestId: "bad-svg-image",
        bot: { id: "xiaocai", name: "小菜", avatarImage: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" },
      }),
      /头像图片格式无效/,
    );
    await assert.rejects(
      app.command({
        type: "bot.upsert",
        requestId: "bad-magic-image",
        bot: { id: "xiaocai", name: "小菜", avatarImage: `data:image/png;base64,${Buffer.from("not-a-png").toString("base64")}` },
      }),
      /无法读取图片/,
    );
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
