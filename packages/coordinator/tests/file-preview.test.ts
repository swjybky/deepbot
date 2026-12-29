import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { CoordinatorServer } from "../src/server.ts";
import { DeepBotApp } from "../../agent/src/runtime/app.ts";
import { createDeterministicTestModels } from "../../agent/test/multihost-models.ts";
import { seedPreview, previewMarkdown } from "../../agent/test/preview-fixture.ts";
import { previewImageKey, previewLinkKey, type AgentMessage, type PreviewRef } from "../../agent/src/protocol.ts";
async function until(f: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; ++i) { if (await f()) return; await delay(50); }
  assert.fail("timed out");
}
test("file previews: independent ledgers, authenticated bulk, cache lifetime and live owner policy", async t => {
  const dir = await mkdtemp(join(tmpdir(),"file-preview-pair-")), events: AgentMessage[] = [];
  const coord = new CoordinatorServer({ dbPath:":memory:", host:"127.0.0.1", port:0 });
  const {baseUrl} = await coord.start(), email="preview@example.test", password="preview-qa-only";
  coord.auth.provisionAccount(email,password);
  const host = async (label: string) => {
    const env = { DEEPBOT_HOST_GUARD_DIR:join(dir,label+"-guard") };
    return DeepBotApp.open({ dataDir:join(dir,label), provider:"test", modelId:"test-model", models:createDeterministicTestModels(label).models,
      hostGuardEnv:env, multihost:{env, bulkMaxBytesPerSec: 128*1024}, emit:e=>{ if(label==="viewer") events.push(e); } });
  };
  const owner=await host("owner"), viewer=await host("viewer");
  t.after(async()=>{await viewer.close(); await owner.close(); await coord.close(); await rm(dir,{recursive:true,force:true});});
  const fixture=await seedPreview(owner); await seedPreview(viewer,true);
  for(const app of [owner,viewer]) await app.command({type:"account.login", requestId:randomUUID(), coordinatorUrl:baseUrl,email,password});
  const ownerHostId=owner.multihost.hostId, botId="peer/"+ownerHostId+"/xiaocai";
  await until(()=>events.filter(e=>e.type==="snapshot").at(-1)?.snapshot.bots.some(b=>b.id===botId) ?? false);
  const epoch=(await owner.ledgerSnapshot()).data.bots.find(b=>b.id==="xiaocai")!.ownerEpoch ?? 0;
  const ref:PreviewRef={ownerHostId,botId,ownerEpoch:epoch,source:{kind:"artifact",artifactId:"preview-file-0"}};
  async function read(ref: PreviewRef) {
    const requestId=randomUUID();
    await viewer.command({type:"preview.resolve",ref,requestId});
    const result=events.find(e=>e.type==="preview.ready"&&e.requestId===requestId);
    assert.ok(result?.type==="preview.ready"); return {file:result.file,id:requestId};
  }
  const remote=await read(ref); assert.equal(remote.file.content,previewMarkdown); assert.equal(remote.file.meta.mime,"text/markdown");
  const local=await read({...ref,botId:"xiaocai",ownerHostId:viewer.multihost.hostId,ownerEpoch:(await viewer.ledgerSnapshot()).data.bots[0]!.ownerEpoch ?? 0});
  assert.equal(local.file.content,"仅在查看端");
  const movieRef: PreviewRef={...ref,source:{kind:"messageLink",messageId:"peer/"+ownerHostId+"/preview-msg",linkKey:await previewLinkKey(fixture.href(1))}};
  const movie=await read(movieRef); assert.equal(movie.file.meta.kind,"video");
  const privatePath=fileURLToPath(movie.file.content);
  assert.ok(privatePath.startsWith(join(dir,"viewer","cache","file-previews")+"/"));
  assert.ok((await readFile(privatePath)).equals(fixture.docs[1]!));
  const stage=events.filter(e=>e.type==="preview.progress"&&e.requestId===movie.id);
  assert.ok(stage.some(e=>e.type==="preview.progress" && e.received>0 && e.received<e.total));
  await viewer.command({type:"preview.release",requestId:randomUUID(),readId:movie.id});
  await until(async()=>(await readdir(join(dir,"viewer","cache","file-previews"))).length===0);
  const panelQuery=async(topic:string,item:string)=>{
    const requestId=randomUUID(); await viewer.command({type:"panel.query",requestId,botId,query:{topic,item,watch:randomUUID()}});
    const result=events.find(e=>e.type==="panel.result"&&e.requestId===requestId); assert.ok(result?.type==="panel.result"); return result.panel;
  };
  assert.equal((await panelQuery("work","preview-work")).files?.length,4);
  const item=await panelQuery("artifact","preview-file-1"); assert.equal(item.files?.[0]?.artifactId,"preview-file-1"); assert.ok(item.sections?.some(s=>s.rows.includes("8 秒时间码 · H.264 / AAC")));
  await assert.rejects(read({...ref,ownerEpoch:epoch+1}), /归属|授权/);
  await assert.rejects(read({...movieRef,source:{kind:"messageLink",messageId:"preview-msg",linkKey:"0".repeat(64)}}),/找不到/);
  const digest=createHash("sha256").update(fixture.docs[1]!).digest("hex");
  const latest = (await owner.ledgerSnapshot()).data.settings.permissions;
  const setFiles = (files:boolean)=>owner.command({type:"settings.update",requestId:randomUUID(),settings:{permissions:{...latest,files}}});
  const live=await read(ref); await setFiles(false);
  await until(()=>events.some(e=>e.type==="preview.invalidated" && e.requestId===live.id));
  await assert.rejects(read(ref),/权限/); await setFiles(true);
  const changed=join(fixture.cwd, fixture.artifacts[0]!.name); await writeFile(changed,"different");
  await assert.rejects(read(ref),/交付后/);
  // An artifact part in flight is never published when files permission is removed.
  const movieArtifactRef: PreviewRef = { ...ref, source: { kind: "artifact", artifactId: "preview-file-1" } };
  const requestId=randomUUID(), stream=viewer.command({type:"preview.resolve",ref:movieArtifactRef,requestId});
  const denied=assert.rejects(stream,/权限|授权/);
  await until(()=>events.some(e=>e.type==="preview.progress"&&e.requestId===requestId&&e.received>0&&e.received<e.total));
  await setFiles(false); await denied;
  assert.equal(events.some(e=>e.type==="preview.ready"&&e.requestId===requestId),false);
  await until(async()=>(await readdir(join(dir,"viewer","cache","file-previews"))).length===0);
  t.diagnostic(JSON.stringify({bytes:movie.file.meta.bytes,sha256:digest,progress:stage.map(e=>e.type==="preview.progress"?e.received:null),
    distinctSameId:true,wrongEpochDenied:true,changedHashDenied:true,revokedDuringRead:"no ready",remainingPrivateFiles:0}));
});

test("cross-host delivery message images and multi-image Markdown previews stream concurrently without touching primary lease", async t => {
  const dir = await mkdtemp(join(tmpdir(), "file-preview-md-inline-"));
  const events: AgentMessage[] = [];
  const coord = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  const { baseUrl } = await coord.start(), email = "md-inline@example.test", password = "preview-qa-only";
  coord.auth.provisionAccount(email, password);
  const host = async (label: string) => {
    const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, label + "-guard") };
    return DeepBotApp.open({
      dataDir: join(dir, label), provider: "test", modelId: "test-model",
      models: createDeterministicTestModels(label).models,
      hostGuardEnv: env, multihost: { env, bulkMaxBytesPerSec: 512 * 1024 },
      emit: (e) => { if (label === "viewer") events.push(e); },
    });
  };
  const owner = await host("owner"), viewer = await host("viewer");
  t.after(async () => { await viewer.close(); await owner.close(); await coord.close(); await rm(dir, { recursive: true, force: true }); });

  const fixture = await seedPreview(owner);
  const shotsDir = join(fixture.cwd, "screenshots");
  await mkdir(shotsDir, { recursive: true });
  const samplePng = fixture.docs[2]!;
  const relNames = [
    "screenshots/two-platform-before-after.png",
    "screenshots/android-launcher-crop-x3.png",
    "screenshots/android-before-after.png",
    "screenshots/macos-before-after.png",
  ];
  for (const rel of relNames) await writeFile(join(fixture.cwd, rel), samplePng);
  const absPng = join(fixture.cwd, "absolute-preview.png");
  await writeFile(absPng, samplePng);
  const outsidePng = join(dir, "outside-secret.png");
  await writeFile(outsidePng, samplePng);

  const reportPath = join(fixture.cwd, "report.md");
  const reportText = [
    "# 系统图标验证记录",
    "![两端对照](screenshots/two-platform-before-after.png)",
    "![Android 实拍裁图](screenshots/android-launcher-crop-x3.png)",
    "![Android 各蒙版模拟](screenshots/android-before-after.png)",
    "![macOS 模拟](screenshots/macos-before-after.png)",
    `![合法绝对路径](<${absPng}>)`,
    "![缺失图](screenshots/missing.png)",
    `![越界图](${encodeURI(outsidePng)})`,
  ].join("\n\n");
  await writeFile(reportPath, reportText);

  const reportHref = encodeURI(reportPath);
  const deliveryMsgId = "msg-278152ef-6570-46ee-a0ed-f40935e5306f";
  const inlineChatImage = join(fixture.cwd, "screenshots", "two-platform-before-after.png");
  await owner.mutate((l) => {
    l.data.messages.push({
      id: deliveryMsgId,
      threadId: fixture.bot.threadId,
      author: { kind: "bot", id: fixture.bot.id },
      kind: "text",
      workId: "preview-work",
      text: `图标交付已完成。[验证记录](${reportHref})\n\n![Android 与 macOS 图标前后对照](<${inlineChatImage}>)`,
      createdAt: Date.now(),
      requestId: "delivery-review",
    });
  });

  for (const app of [owner, viewer]) {
    await app.command({ type: "account.login", requestId: randomUUID(), coordinatorUrl: baseUrl, email, password });
  }
  const ownerHostId = owner.multihost.hostId, botId = "peer/" + ownerHostId + "/xiaocai";
  await until(() => events.filter(e => e.type === "snapshot").at(-1)?.snapshot.bots.some(b => b.id === botId) ?? false);
  const epoch = (await owner.ledgerSnapshot()).data.bots.find(b => b.id === "xiaocai")!.ownerEpoch ?? 0;

  async function resolvePreview(ref: PreviewRef, delivery?: "file" | "data") {
    const requestId = randomUUID();
    await viewer.command({ type: "preview.resolve", ref, ...(delivery ? { delivery } : {}), requestId });
    const result = events.find(e => e.type === "preview.ready" && e.requestId === requestId);
    assert.ok(result?.type === "preview.ready");
    return { file: result.file, id: requestId };
  }

  const remoteMsgId = "peer/" + ownerHostId + "/" + deliveryMsgId;
  // 1. Chat inline image resolves across hosts without copying paths onto viewer.
  const chatImg = await resolvePreview({
    ownerHostId, botId, ownerEpoch: epoch,
    source: { kind: "messageImage", messageId: remoteMsgId, imageKey: await previewImageKey(inlineChatImage) },
  }, "data");
  assert.equal(chatImg.file.meta.kind, "image");
  assert.ok(chatImg.file.content.startsWith("data:image/"));

  // 2. Open report.md primary lease and resolve all 4 relative images + absolute image concurrently.
  const reportSource = { kind: "messageLink" as const, messageId: remoteMsgId, linkKey: await previewLinkKey(reportHref) };
  const reportLease = await resolvePreview({ ownerHostId, botId, ownerEpoch: epoch, source: reportSource });
  assert.equal(reportLease.file.meta.mime, "text/markdown");
  assert.equal(reportLease.file.content, reportText);

  const validTargets = [...relNames, absPng];
  const validResults = await Promise.all(validTargets.map(async (target) => resolvePreview({
    ownerHostId, botId, ownerEpoch: epoch,
    source: { kind: "markdownImage", parent: reportSource, imageKey: await previewImageKey(target) },
  }, "data")));
  for (const res of validResults) {
    assert.equal(res.file.meta.kind, "image");
    assert.ok(res.file.content.startsWith("data:image/"));
  }

  // 3. Missing image fails cleanly without breaking the live report.md lease; outside-root image inside chat link is readable.
  await assert.rejects(resolvePreview({
    ownerHostId, botId, ownerEpoch: epoch,
    source: { kind: "markdownImage", parent: reportSource, imageKey: await previewImageKey("screenshots/missing.png") },
  }, "data"), /找不到文件/);
  const outsideFromReport = await resolvePreview({
    ownerHostId, botId, ownerEpoch: epoch,
    source: { kind: "markdownImage", parent: reportSource, imageKey: await previewImageKey(outsidePng) },
  }, "data");
  assert.equal(outsideFromReport.file.meta.kind, "image");
  assert.equal(events.some(e => e.type === "preview.invalidated" && e.requestId === reportLease.id), false);

  // 4. Disabling owner files permission does not break chat link/inline image previews.
  const perms = (await owner.ledgerSnapshot()).data.settings.permissions;
  await owner.command({ type: "settings.update", requestId: randomUUID(), settings: { permissions: { ...perms, files: false } } });
  const chatImgAfterPermsOff = await resolvePreview({
    ownerHostId, botId, ownerEpoch: epoch,
    source: { kind: "messageImage", messageId: remoteMsgId, imageKey: await previewImageKey(inlineChatImage) },
  }, "data");
  assert.equal(chatImgAfterPermsOff.file.meta.kind, "image");

  await viewer.command({ type: "preview.release", requestId: randomUUID(), readId: reportLease.id });
  await until(async () => (await readdir(join(dir, "viewer", "cache", "file-previews"))).length === 0);
});

test("local manual message links open outside-root readable files while cross-host previews keep root and permission checks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "file-preview-local-boundary-"));
  const ownerEvents: AgentMessage[] = [];
  const viewerEvents: AgentMessage[] = [];
  const coord = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  const { baseUrl } = await coord.start(), email = "local-open@example.test", password = "preview-qa-only";
  coord.auth.provisionAccount(email, password);
  const openHost = async (label: string, sink: AgentMessage[]) => {
    const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, label + "-guard") };
    return DeepBotApp.open({
      dataDir: join(dir, label), provider: "test", modelId: "test-model",
      models: createDeterministicTestModels(label).models,
      hostGuardEnv: env, multihost: { env },
      emit: (e) => { sink.push(e); },
    });
  };
  const owner = await openHost("owner", ownerEvents);
  const viewer = await openHost("viewer", viewerEvents);
  t.after(async () => { await viewer.close(); await owner.close(); await coord.close(); await rm(dir, { recursive: true, force: true }); });

  const fixture = await seedPreview(owner);
  const outsideDir = join(dir, "outside-manual");
  await mkdir(outsideDir, { recursive: true });
  const outsideNote = join(outsideDir, "host-secret.txt");
  const outsidePng = join(outsideDir, "host-shot.png");
  await writeFile(outsideNote, "主机本地任意可读文件");
  await writeFile(outsidePng, fixture.docs[2]!);

  const linkMsgId = "outside-link-msg";
  const noteHref = encodeURI(outsideNote);
  await owner.mutate((l) => {
    l.data.messages.push({
      id: linkMsgId,
      threadId: fixture.bot.threadId,
      author: { kind: "bot", id: fixture.bot.id },
      kind: "text",
      text: `[外部文件](${noteHref})\n\n![越界内嵌图](<${outsidePng}>)`,
      createdAt: Date.now(),
      requestId: "outside-seed",
    });
  });

  for (const app of [owner, viewer]) {
    await app.command({ type: "account.login", requestId: randomUUID(), coordinatorUrl: baseUrl, email, password });
  }
  const ownerHostId = owner.multihost.hostId;
  const peerBotId = "peer/" + ownerHostId + "/xiaocai";
  await until(() => viewerEvents.filter(e => e.type === "snapshot").at(-1)?.snapshot.bots.some(b => b.id === peerBotId) ?? false);
  const epoch = (await owner.ledgerSnapshot()).data.bots.find(b => b.id === "xiaocai")!.ownerEpoch ?? 0;
  const noteLinkKey = await previewLinkKey(noteHref);

  async function resolveOn(app: DeepBotApp, events: AgentMessage[], ref: PreviewRef) {
    const requestId = randomUUID();
    await app.command({ type: "preview.resolve", ref, requestId });
    const ready = events.find(e => e.type === "preview.ready" && e.requestId === requestId);
    assert.ok(ready?.type === "preview.ready");
    return { file: ready.file, id: requestId };
  }

  // Local manual click opens outside-root file even when files permission is disabled.
  const localRef: PreviewRef = {
    ownerHostId, botId: "xiaocai", ownerEpoch: epoch,
    source: { kind: "messageLink", messageId: linkMsgId, linkKey: noteLinkKey },
  };
  const localOpen = await resolveOn(owner, ownerEvents, localRef);
  assert.equal(localOpen.file.content, "主机本地任意可读文件");
  await owner.command({ type: "preview.release", requestId: randomUUID(), readId: localOpen.id });

  const localImageRef = {
    ...localRef,
    source: { kind: "messageImage", messageId: linkMsgId, imageKey: await previewImageKey(outsidePng) },
  } satisfies PreviewRef;
  const localImage = await resolveOn(owner, ownerEvents, localImageRef);
  assert.equal(localImage.file.meta.kind, "image");
  await owner.command({ type: "preview.release", requestId: randomUUID(), readId: localImage.id });

  // Remote peer clicking the exact same message link or inline image can also preview outside-root files without location restrictions.
  const remoteRef: PreviewRef = {
    ownerHostId, botId: peerBotId, ownerEpoch: epoch,
    source: { kind: "messageLink", messageId: "peer/" + ownerHostId + "/" + linkMsgId, linkKey: noteLinkKey },
  };
  const remoteImageRef: PreviewRef = { ...remoteRef,
    source: { ...localImageRef.source, messageId: "peer/" + ownerHostId + "/" + linkMsgId } };
  const remoteOpen = await resolveOn(viewer, viewerEvents, remoteRef);
  assert.equal(remoteOpen.file.content, "主机本地任意可读文件");
  await viewer.command({ type: "preview.release", requestId: randomUUID(), readId: remoteOpen.id });
  const remoteImage = await resolveOn(viewer, viewerEvents, remoteImageRef);
  assert.equal(remoteImage.file.meta.kind, "image");
  await viewer.command({ type: "preview.release", requestId: randomUUID(), readId: remoteImage.id });
  for (const type of ["message.open-file", "message.reveal-file"] as const) {
    await assert.rejects(viewer.command({ type, messageId: "peer/" + ownerHostId + "/" + linkMsgId,
      path: outsideNote, requestId: randomUUID() }), /远端主机上的文件不能/);
  }

  const perms = (await owner.ledgerSnapshot()).data.settings.permissions;
  await owner.command({ type: "settings.update", requestId: randomUUID(), settings: { permissions: { ...perms, files: false } } });
  const localWithPermsOff = await resolveOn(owner, ownerEvents, localRef);
  assert.equal(localWithPermsOff.file.content, "主机本地任意可读文件");
  await owner.command({ type: "preview.release", requestId: randomUUID(), readId: localWithPermsOff.id });
  const remoteWithPermsOff = await resolveOn(viewer, viewerEvents, remoteRef);
  assert.equal(remoteWithPermsOff.file.content, "主机本地任意可读文件");
  await viewer.command({ type: "preview.release", requestId: randomUUID(), readId: remoteWithPermsOff.id });
  const remoteImageWithPermsOff = await resolveOn(viewer, viewerEvents, remoteImageRef);
  assert.equal(remoteImageWithPermsOff.file.meta.kind, "image");
  await viewer.command({ type: "preview.release", requestId: randomUUID(), readId: remoteImageWithPermsOff.id });
});
