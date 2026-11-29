import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Bot } from "../src/protocol.ts";
import { DeepBotApp } from "../src/runtime/app.ts";

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-supervisor-"));
  const open = () => DeepBotApp.open({ dataDir, models: createModels(), provider: "test", modelId: "unused" });
  let app = await open();
  return {
    upsert: (id: string, patch: Partial<Bot> = {}) =>
      app.command({ type: "bot.upsert", requestId: randomUUID(), bot: { id, name: id, ...patch } }),
    command: (raw: unknown) => app.command(raw),
    remove: (botId: string) => app.command({ type: "bot.delete", requestId: randomUUID(), botId }),
    bots: async () => (await app.ledger()).data.bots,
    editLedger: (edit: (bot: Bot) => void) => app.mutate((l) => l.data.bots.forEach(edit)),
    restart: async () => { await app.close(); app = await open(); },
    close: async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); },
  };
}

test("supervisor identity and membership survive partial updates and SQLite restarts", async (t) => {
  const f = await fixture();
  t.after(f.close);
  const owner = async () => (await f.bots()).find((bot) => bot.id === "xiaocai");
  await f.upsert("research");
  await f.upsert("build");
  await f.upsert("xiaocai", { supervisor: true });
  assert.deepEqual((await owner())?.memberBotIds, []);
  await f.upsert("xiaocai", { memberBotIds: ["research", "research", "build"] });
  assert.deepEqual((await owner())?.memberBotIds, ["research", "build"]);
  await f.upsert("xiaocai", { memberBotIds: ["research"] });
  await f.upsert("xiaocai", { name: "改名后的主管" });
  await f.upsert("xiaocai", { name: "改名后的主管", pinned: false });
  await f.upsert("xiaocai", { name: "改名后的主管", pinned: true, instructions: "协调项目", maxConcurrent: 3 });
  await f.restart();
  assert.partialDeepStrictEqual(await owner(), {
    name: "改名后的主管", supervisor: true, memberBotIds: ["research"], pinned: true, instructions: "协调项目", maxConcurrent: 3,
  });
  await f.upsert("xiaocai", { memberBotIds: [] });
  await f.restart();
  assert.partialDeepStrictEqual(await owner(), { supervisor: true, memberBotIds: [] });
  await f.upsert("xiaocai", { memberBotIds: ["build"] });
  await f.upsert("xiaocai", { supervisor: false });
  assert.equal(Object.hasOwn(await owner() ?? {}, "supervisor"), false);
  assert.equal(Object.hasOwn(await owner() ?? {}, "memberBotIds"), false);
  await f.upsert("build", { supervisor: true });
});

test("legacy ledgers retain ordinary Bots and normalize supervisor lists in ledger order", async (t) => {
  const f = await fixture();
  t.after(f.close);
  for (const id of ["first", "second", "member", "extra", "legacy"]) await f.upsert(id);
  await f.editLedger((bot) => {
    if (bot.id === "first") Object.assign(bot, { supervisor: true, memberBotIds: ["first", "member", "second", "missing", "member", ""] });
    if (bot.id === "second") Object.assign(bot, { supervisor: true, memberBotIds: ["member", "extra", "extra"] });
    if (bot.id === "legacy") Object.assign(bot, { supervisor: false, memberBotIds: ["extra"] });
  });
  await f.restart();
  const bots = await f.bots();
  assert.deepEqual(bots.find((bot) => bot.id === "first")?.memberBotIds, ["member"]);
  assert.deepEqual(bots.find((bot) => bot.id === "second")?.memberBotIds, ["extra"]);
  for (const id of ["xiaocai", "member", "extra", "legacy"]) {
    const bot = bots.find((bot) => bot.id === id);
    assert.ok(bot);
    assert.equal(Object.hasOwn(bot, "supervisor"), false);
    assert.equal(Object.hasOwn(bot, "memberBotIds"), false);
  }
});

test("illegal supervisor updates roll back every field, even when submitted concurrently", async (t) => {
  const f = await fixture();
  t.after(f.close);
  await f.upsert("member");
  await f.upsert("free");
  await f.upsert("first", { supervisor: true, memberBotIds: ["member"] });
  await f.upsert("second", { supervisor: true });
  const before = await f.bots();
  for (const patch of [{ supervisor: "true" }, { memberBotIds: "member" }, { memberBotIds: [42] }]) {
    await assert.rejects(f.command({ type: "bot.upsert", requestId: randomUUID(), bot: { id: "second", name: "second", ...patch } }), /协议命令参数无效/);
  }
  const invalid: { id: string; patch: Partial<Bot>; error: RegExp }[] = [
    { id: "free", patch: { memberBotIds: ["member"] }, error: /非主管 Bot 不能配置成员/ },
    { id: "first", patch: { supervisor: false, memberBotIds: ["member"] }, error: /非主管 Bot 不能配置成员/ },
    { id: "second", patch: { memberBotIds: ["free", "second"] }, error: /主管不能将自己设为成员/ },
    { id: "second", patch: { memberBotIds: ["missing"] }, error: /所选成员 Bot 不存在/ },
    { id: "second", patch: { memberBotIds: ["first"] }, error: /「first」已是主管/ },
    { id: "second", patch: { memberBotIds: ["member"] }, error: /「member」已归属主管「first」/ },
    { id: "member", patch: { supervisor: true }, error: /目前是「first」的成员/ },
    { id: "second", patch: { memberBotIds: ["  "] }, error: /成员 Bot 编号无效/ },
  ];
  for (const { id, patch, error } of invalid) {
    await assert.rejects(f.upsert(id, { name: "不应写入", ...patch }), error);
    assert.deepEqual(await f.bots(), before);
  }
  const results = await Promise.allSettled([
    f.upsert("first", { memberBotIds: ["member", "free"] }),
    f.upsert("second", { memberBotIds: ["free"] }),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal((await f.bots()).filter((bot) => bot.memberBotIds?.includes("free")).length, 1);
});

test("deleting a member cleans its supervisor list and deleting a supervisor releases members", async (t) => {
  const f = await fixture();
  t.after(f.close);
  await f.upsert("one");
  await f.upsert("two");
  await f.upsert("xiaocai", { supervisor: true, memberBotIds: ["one", "two"] });
  await f.remove("one");
  assert.deepEqual((await f.bots()).find((bot) => bot.id === "xiaocai")?.memberBotIds, ["two"]);
  await f.remove("xiaocai");
  await f.upsert("next", { supervisor: true, memberBotIds: ["two"] });
  assert.deepEqual((await f.bots()).map((bot) => bot.id), ["two", "next"]);
});
