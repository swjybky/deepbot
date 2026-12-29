import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, symlink, rm, readFile, readdir, open, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { DeepBotApp } from "../src/runtime/app.ts";
import { createDeterministicTestModels } from "../test/multihost-models.ts";
import { seedPreview } from "../test/preview-fixture.ts";
import { FilePreviews } from "../src/multihost/file-previews.ts";
import { PreviewOwner } from "../src/multihost/preview-owner.ts";
import { PreviewReceiver } from "../src/multihost/preview-receiver.ts";
import { PreviewCache } from "../src/runtime/preview-cache.ts";
import { checkPreviewMp4 } from "../src/runtime/preview-mp4.ts";
import { messageLinkPath, markdownImagePath, openPreviewSource } from "../src/runtime/preview-source.ts";
import { PREVIEW_LIMIT, SystemPreviewRequired, parseMarkdownImageTarget, previewImageKey, type PreviewMeta, type PreviewRef } from "../src/preview.ts";
import { CHAT_RECENT_WINDOW, isFileHref, linkPath, previewLinkKey } from "../src/protocol.ts";

test("only actual Markdown links authorize a message preview, including table cells and local file:// links", async()=>{
  const path="/工作/报告 copy.md", ref=await previewLinkKey(path);
  assert.equal(messageLinkPath("| 文件 | 正文 |\n|---|---|\n| [文件](</工作/报告 copy.md:12:3>) | 说明 |",ref),path);
  assert.equal(messageLinkPath("[副本](/工作/报告%20copy.md)",ref),path);
  assert.equal(messageLinkPath("[file 链接](file:///%E5%B7%A5%E4%BD%9C/%E6%8A%A5%E5%91%8A%20copy.md#L10-L20)",ref),path);
  assert.equal(messageLinkPath("[localhost 链接](file://localhost/%E5%B7%A5%E4%BD%9C/%E6%8A%A5%E5%91%8A%20copy.md:12:3)",ref),path);
  assert.equal(messageLinkPath("<file:///%E5%B7%A5%E4%BD%9C/%E6%8A%A5%E5%91%8A%20copy.md>",ref),path);
  assert.equal(linkPath("file:///C:/Users/alice/report.md:8:2"), "C:/Users/alice/report.md");
  assert.equal(linkPath("file:///Users/alice/dir/"), "/Users/alice/dir/");
  for (const bad of ["file://", "file://localhost", "file://other-host/share/a.md", "file://user:pass@localhost/tmp/a.md", "file:////tmp/a.md", "file:///tmp/%E0%A4%A", "file:///tmp/a%00b"]) {
    assert.equal(linkPath(bad), "");
    assert.equal(isFileHref(bad), false);
  }
  for (const text of [path, "`[不是链接](<"+path+">)`", "```md\n[x](<"+path+">)\n```","    [x](<"+path+">)", "![图](<"+path+">)", "<!-- [x](<"+path+">) -->", "[远程](file://other-host/%E5%B7%A5%E4%BD%9C/%E6%8A%A5%E5%91%8A%20copy.md)"]) {
    assert.throws(()=>messageLinkPath(text,ref),/找不到/);
  }
});
test("checked owner descriptor: UTF-8 boundaries, private image membership, roots, file type & version",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"preview-local-")),env={DEEPBOT_HOST_GUARD_DIR:join(dir,"guard")};
  const app=await DeepBotApp.open({dataDir:dir,provider:"test",modelId:"test-model",models:createDeterministicTestModels("local").models,
    hostGuardEnv:env,multihost:{env}});
  t.after(async()=>{await app.close(); await rm(dir,{recursive:true,force:true});});
  const f=await seedPreview(app), ref:PreviewRef={ownerHostId:app.multihost.hostId,botId:f.bot.id,ownerEpoch:f.bot.ownerEpoch??0,source:{kind:"artifact",artifactId:"preview-file-3"}};
  const images=await createNodePhotonImages(), source=async(ref_:PreviewRef=ref)=>openPreviewSource({ref:ref_,hostId:app.multihost.hostId,dataDir:dir,images,active:()=>true,
    ledger:()=>app.ledgerSnapshot(),message:(id,thread)=>app.findMessage(id,thread),roots:(b,l)=>app.rootsOf(b,l),assertOwner:b=>app.multihost.assertBotExecutable(b)});
  await app.mutate(l=>{delete l.data.artifacts.find(a=>a.id==="preview-file-3")!.hash;});
  const textPath=join(f.cwd,f.artifacts[3]!.name);
  await writeFile(textPath,Buffer.concat([Buffer.alloc(PREVIEW_LIMIT.text-1,97),Buffer.from("中")]));
  let file=await source(); assert.ok(file.meta.truncated); assert.equal(file.meta.bytes,PREVIEW_LIMIT.text-1); await file.close();
  await writeFile(textPath,"\uFEFF"); file=await source(); assert.equal(file.meta.bytes,0); await file.close();
  await writeFile(textPath,"");file=await source(); assert.equal(file.meta.bytes,0); await file.close();
  await writeFile(textPath,Buffer.from([0xc0,0xff]));await assert.rejects(source(),/UTF-8/);
  const external=join(dir,"outside");await mkdir(external);await writeFile(join(external,"note"),"private");
  const link=join(f.cwd,"linked");await symlink(join(external,"note"),link);
  await app.mutate(l=>{l.data.artifacts.find(a=>a.id==="preview-file-3")!.path=link;});
  await assert.rejects(source(),/路径不在/);
  await app.mutate(l=>{l.data.settings.connectedFolders=[external];});
  file=await source();
  await app.mutate(l=>{l.data.settings.connectedFolders=[];});
  await assert.rejects(file.check(),/路径不在/);await file.close();
  await assert.rejects(source({...ref,botId:"wrong"}),/授权/);
  const mp4=join(f.cwd,f.artifacts[1]!.name), videoRef={...ref,source:{kind:"artifact" as const,artifactId:"preview-file-1"}};
  const fd=await open(mp4,"r+"); await fd.truncate(PREVIEW_LIMIT.video+1); await fd.close();
  await assert.rejects(source(videoRef),/64 MiB/);
  await app.mutate(l=>{const a=l.data.artifacts.find(a=>a.id==="preview-file-3")!; a.path=textPath;});
  const hostile=Buffer.from(f.docs[2]!); hostile.writeUInt32BE(36_000_001,16); await writeFile(textPath,hostile); await assert.rejects(source(),/尺寸/);
  // An immutable, previously sent chat image is not a workspace file read.
  const id=createHash("sha256").update(f.docs[2]!).digest("hex");await mkdir(join(dir,"chat-images"),{recursive:true});await writeFile(join(dir,"chat-images",id),f.docs[2]!);
  await app.mutate(l=>{l.data.settings.permissions.files=false;l.data.messages.find(m=>m.id==="preview-msg")!.images=[{id,mimeType:"image/png",name:"已发送图片"}];});
  const img=await source({...ref,source:{kind:"chatImage",messageId:"preview-msg",imageId:id}});assert.equal(img.meta.kind,"image");
  await app.mutate(l=>{delete l.data.messages.find(m=>m.id==="preview-msg")!.images;});
  await assert.rejects(img.check(),/变化/); await img.close();
  await assert.rejects(source({...ref,source:{kind:"chatImage",messageId:"absent",imageId:id}}),/消息/);
  // A real history page, not just the current window or the client's snapshot.
  await app.mutate(l=>{l.data.settings.permissions.files=true;
    const m=l.data.messages.find(m=>m.id==="preview-msg")!;
    for(let n=0;n<=CHAT_RECENT_WINDOW;n++)l.data.messages.push({...m,id:"new-"+n,text:"新消息",createdAt:m.createdAt+n+1});
  });
  assert.ok(!(await app.ledgerSnapshot()).data.messages.some(m=>m.id==="preview-msg"));
  const archived=await source({...ref,source:{kind:"messageLink",messageId:"preview-msg",linkKey:await previewLinkKey(f.href(0))}});
  assert.equal(archived.meta.mime,"text/markdown");await archived.check();await archived.close();
});
test("MP4 preview keeps its portable subset and accepts additional Linux sample entries", async t => {
  const root = await mkdtemp(join(tmpdir(), "preview-codecs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const valid = await readFile(new URL("./fixtures/preview-clock.mp4", import.meta.url));
  assert.ok(valid.indexOf("mdat") < valid.indexOf("moov"));
  const linuxCodecs = ["High 10 profile", "video codec", "audio codec"];
  for (const variant of ["valid", ...linuxCodecs, "encrypted video", "external data reference", "missing index", "short box"]) {
    let b = Buffer.from(valid);
    // Edit just the sample descriptions. Native playback tests cover actual encoded frames.
    if (variant === "High 10 profile") b[b.indexOf("avcC") + 5] = 110;
    if (variant === "video codec") b.write("hvc1", b.lastIndexOf("avc1"));
    if (variant === "audio codec") b.write("ac-3", b.lastIndexOf("mp4a"));
    if (variant === "encrypted video") b.write("encv", b.lastIndexOf("avc1"));
    if (variant === "external data reference") b.writeUInt32BE(0, b.indexOf("url ") + 4);
    if (variant === "missing index") b = b.subarray(0, b.indexOf("moov") - 4);
    if (variant === "short box") b = b.subarray(0, 4);
    const path = join(root, variant);
    await writeFile(path, b);
    const file = await open(path);
    try {
      if (variant === "valid") await checkPreviewMp4(file, b.length);
      else await assert.rejects(checkPreviewMp4(file, b.length), /H\.264/, variant);
      if (variant === "valid" || linuxCodecs.includes(variant)) await checkPreviewMp4(file, b.length, "linux");
      else await assert.rejects(checkPreviewMp4(file, b.length, "linux"), /MP4 的视频轨道/, variant);
    } finally { await file.close(); }
  }
});

test("Linux profile resolves WebM by its EBML DocType and delivers the unchanged file with the right suffix", async t => {
  const dir = await mkdtemp(join(tmpdir(), "preview-webm-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
  let ready: Extract<import("../src/protocol.ts").AgentMessage, { type: "preview.ready" }> | undefined;
  const app = await DeepBotApp.open({
    dataDir: dir, provider: "test", modelId: "test-model", models: createDeterministicTestModels("local").models,
    hostGuardEnv: env, multihost: { env }, emit: event => { if (event.type === "preview.ready") ready = event; },
  });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const f = await seedPreview(app);
  const artifact = f.artifacts[1]!;
  const sourcePath = join(f.cwd, artifact.name); // The `.mp4` display name is deliberately misleading.
  const ref: PreviewRef = {
    ownerHostId: app.multihost.hostId, botId: f.bot.id, ownerEpoch: f.bot.ownerEpoch ?? 0,
    source: { kind: "artifact", artifactId: artifact.id },
  };
  const webm = await readFile(new URL("./fixtures/preview-vp9.webm", import.meta.url));
  await writeFile(sourcePath, webm);
  await app.mutate(l => { l.data.artifacts.find(a => a.id === artifact.id)!.hash = createHash("sha256").update(webm).digest("hex"); });
  await assert.rejects(app.command({ type: "preview.resolve", requestId: randomUUID(), ref }), /UTF-8|格式/);
  const linux = { ...ref, videoProfile: "linux" as const };
  const requestId = randomUUID();
  await app.command({ type: "preview.resolve", requestId, ref: linux });
  assert.equal(ready?.requestId, requestId);
  assert.ok(ready);
  assert.equal(ready.file.meta.mime, "video/webm");
  assert.equal(ready.file.meta.name, artifact.name);
  assert.match(ready.file.content, /^file:.*\.webm$/);
  assert.deepEqual(await readFile(new URL(ready.file.content)), webm);
  await app.command({ type: "preview.release", requestId: randomUUID(), readId: requestId });

  const otherDocType = Buffer.from(webm);
  otherDocType.write("fake", otherDocType.indexOf("webm"));
  await writeFile(sourcePath, otherDocType);
  await assert.rejects(app.command({ type: "preview.resolve", requestId: randomUUID(), ref: linux }), /UTF-8|格式/);
  await writeFile(sourcePath, webm);
  const fd = await open(sourcePath, "r+");
  try { await fd.truncate(PREVIEW_LIMIT.video + 1); } finally { await fd.close(); }
  await assert.rejects(app.command({ type: "preview.resolve", requestId: randomUUID(), ref: linux }), /64 MiB/);
});
test("receiver rejects missing meta, invalid receipts, duplicate/unsolicited blocks; no partial cache is delivered",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"preview-wire-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const ref:PreviewRef={ownerHostId:"owner",botId:"bot",ownerEpoch:1,source:{kind:"artifact",artifactId:"a"}};
  const meta:PreviewMeta={name:"../remote-path",kind:"text",mime:"text/plain",version:"v",bytes:3,originalBytes:3,truncated:false};
  const bytes=Buffer.from("abc"),sha256=createHash("sha256").update(bytes).digest("hex"),cache=new PreviewCache(dir);
  for(const mode of ["late-meta","missing-chunk","duplicate","wrong-sha","success"]) {
    const id=randomUUID();
    let credit=-1;
    const r=new PreviewReceiver("owner",id,{sink:m=>cache.begin(m),progress(){},invalidated(){},
      send(_,p){if(p.kind==="preview.credit")credit=p.next;}});
    const task=r.start(ref), rejection=mode==="success"?null:assert.rejects(task);
    r.chunk("other",id,0,1,bytes);r.chunk("owner","old",0,1,bytes);
    if(mode==="late-meta") r.chunk("owner",id,0,1,bytes);
    await r.control("owner",{kind:"preview.meta",requestId:id,meta});
    if(mode==="missing-chunk") await r.control("owner",{kind:"preview.done",requestId:id,sha256});
    else if(!r.closed) {
      assert.equal(credit,0);r.chunk("owner",id,0,1,bytes);
      if(mode==="duplicate")r.chunk("owner",id,0,1,bytes);
      if(!r.closed) {
        for(let n=0;n<50&&Number(credit)!==1;n++)await new Promise(resolve=>setTimeout(resolve,2));
        await r.control("owner",{kind:"preview.done",requestId:id,sha256:mode==="success"?sha256:"0".repeat(64)});
      }
    }
    if(rejection)await rejection;else assert.equal((await task).content,"abc");r.close();
  }
  const cachePath=join(dir,"cache","file-previews");
  for(let n=0;n<50&&(await readdir(cachePath)).length;n++)await new Promise(resolve=>setTimeout(resolve,2));
  assert.deepEqual(await readdir(cachePath),[]);
});

test("parseMarkdownImageTarget and markdownImagePath handle relative, absolute, web, and unsafe schemes", async () => {
  assert.deepEqual(parseMarkdownImageTarget("screenshots/two-platform.png"), { kind: "file", path: "screenshots/two-platform.png" });
  assert.deepEqual(parseMarkdownImageTarget("<./dir/中文 截图.png>"), { kind: "file", path: "./dir/中文 截图.png" });
  assert.deepEqual(parseMarkdownImageTarget("dir/shot%20copy.png"), { kind: "file", path: "dir/shot copy.png" });
  assert.deepEqual(parseMarkdownImageTarget("/abs/path/img.png"), { kind: "file", path: "/abs/path/img.png" });
  assert.deepEqual(parseMarkdownImageTarget("C:\\Users\\alice\\img.png"), { kind: "file", path: "C:\\Users\\alice\\img.png" });
  assert.deepEqual(parseMarkdownImageTarget("file:///tmp/my%20pic.png"), { kind: "file", path: "/tmp/my pic.png" });
  assert.deepEqual(parseMarkdownImageTarget("file://localhost/tmp/pic.png"), { kind: "file", path: "/tmp/pic.png" });
  assert.deepEqual(parseMarkdownImageTarget("file:///C:/imgs/pic.png"), { kind: "file", path: "C:/imgs/pic.png" });
  assert.deepEqual(parseMarkdownImageTarget("https://example.com/a.png?v=1"), { kind: "web", url: "https://example.com/a.png?v=1" });
  assert.deepEqual(parseMarkdownImageTarget("http://127.0.0.1:8080/a.png"), { kind: "web", url: "http://127.0.0.1:8080/a.png" });

  for (const bad of ["", "  ", "<>", "https://user:pass@example.com/a.png", "file://other-host/share/a.png", "//cdn.example.com/a.png", "javascript:alert(1)", "data:image/png;base64,AAAA", "ftp://example.com/a.png", "a\0b.png"]) {
    assert.equal(parseMarkdownImageTarget(bad).kind, "invalid", bad);
  }
  assert.equal(await previewImageKey("https://example.com/a.png"), "");

  const md = [
    "![首图](<./dir/中文 截图.png>)",
    "[![链接图](nested%20shot.png)](https://example.com)",
    "![引用图][img-ref]",
    "| 表格 |",
    "| --- |",
    "| ![表内图](/abs/table.png) |",
    "`![行内代码](code.png)`",
    "```md\n![代码块](fenced.png)\n```",
    "<!-- ![注释图](comment.png) -->",
    "",
    "[img-ref]: ../other/ref.webp",
  ].join("\n\n");

  for (const expected of ["./dir/中文 截图.png", "nested shot.png", "../other/ref.webp", "/abs/table.png"]) {
    assert.equal(markdownImagePath(md, await previewImageKey(expected)), expected);
  }
  for (const ignored of ["code.png", "fenced.png", "comment.png"]) {
    const key = await previewImageKey(ignored);
    assert.throws(() => markdownImagePath(md, key), /找不到/);
  }
  const absKey = await previewLinkKey("/abs/table.png");
  assert.throws(() => messageLinkPath("![alt](/abs/table.png)", absKey), /找不到/);
});

test("openPreviewSource authorizes messageImage and markdownImage while preserving root and permission boundaries", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-md-images-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
  const app = await DeepBotApp.open({
    dataDir: dir, provider: "test", modelId: "test-model", models: createDeterministicTestModels("local").models,
    hostGuardEnv: env, multihost: { env },
  });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const f = await seedPreview(app);
  const shotsDir = join(f.cwd, "screenshots");
  await mkdir(shotsDir, { recursive: true });
  const pngBytes = f.docs[2]!;
  const relShot = join(shotsDir, "two-platform.png");
  await writeFile(relShot, pngBytes);
  const absShot = join(f.cwd, "abs-shot.png");
  await writeFile(absShot, pngBytes);
  const nonImage = join(shotsDir, "not-an-image.txt");
  await writeFile(nonImage, "plain text");

  const outsideDir = join(dir, "outside");
  await mkdir(outsideDir, { recursive: true });
  const outsidePng = join(outsideDir, "secret.png");
  await writeFile(outsidePng, pngBytes);
  const symlinkShot = join(shotsDir, "escaped.png");
  await symlink(outsidePng, symlinkShot);

  const reportMdPath = join(f.cwd, "report.md");
  const reportContent = [
    "# 报告",
    "![相对路径](screenshots/two-platform.png)",
    `![绝对路径](<${absShot}>)`,
    "![越界](../../../../outside/secret.png)",
    "![符号链接](screenshots/escaped.png)",
    "![非图片](screenshots/not-an-image.txt)",
    "![缺失](screenshots/missing.png)",
    "![网页](https://example.com/chart.png)",
  ].join("\n\n");
  await writeFile(reportMdPath, reportContent);

  const reportLink = encodeURI(reportMdPath);
  const deliveryMsgId = "delivery-img-msg";
  const inlineArtifactId = "inline-md-artifact";
  const diskArtifactId = "disk-md-artifact";
  await app.mutate((l) => {
    l.data.artifacts.push(
      { id: diskArtifactId, workId: "preview-work", name: "report.md", path: reportMdPath, hash: createHash("sha256").update(reportContent).digest("hex"), createdAt: 10 },
      { id: inlineArtifactId, workId: "preview-work", name: "inline.md", text: "![内联相对](screenshots/two-platform.png)", createdAt: 11 },
    );
    l.data.messages.push({
      id: deliveryMsgId,
      threadId: f.bot.threadId,
      author: { kind: "bot", id: f.bot.id },
      kind: "text",
      workId: "preview-work",
      text: `交付完成 [报告](${reportLink})\n\n![对比图](${encodeURI(absShot)})`,
      createdAt: Date.now(),
      requestId: "delivery-seed",
    });
  });

  const images = await createNodePhotonImages();
  const base = { ownerHostId: app.multihost.hostId, botId: f.bot.id, ownerEpoch: f.bot.ownerEpoch ?? 0 };
  const openSource = (source: PreviewRef["source"]) => openPreviewSource({
    ref: { ...base, source }, hostId: app.multihost.hostId, dataDir: dir, images, active: () => true,
    ledger: () => app.ledgerSnapshot(), message: (id, thread) => app.findMessage(id, thread),
    roots: (b, l) => app.rootsOf(b, l), assertOwner: (b) => app.multihost.assertBotExecutable(b),
  });

  const msgImg = await openSource({ kind: "messageImage", messageId: deliveryMsgId, imageKey: await previewImageKey(absShot) });
  assert.equal(msgImg.meta.kind, "image");
  assert.equal(msgImg.oneShot, true);
  await msgImg.close();

  const linkParent = { kind: "messageLink" as const, messageId: deliveryMsgId, linkKey: await previewLinkKey(reportLink) };
  const relFromLink = await openSource({ kind: "markdownImage", parent: linkParent, imageKey: await previewImageKey("screenshots/two-platform.png") });
  assert.equal(relFromLink.meta.kind, "image");
  assert.equal(relFromLink.oneShot, true);
  await relFromLink.close();

  const absFromDiskArtifact = await openSource({
    kind: "markdownImage", parent: { kind: "artifact", artifactId: diskArtifactId }, imageKey: await previewImageKey(absShot),
  });
  assert.equal(absFromDiskArtifact.meta.kind, "image");
  await absFromDiskArtifact.close();

  const relFromInlineArtifact = await openSource({
    kind: "markdownImage", parent: { kind: "artifact", artifactId: inlineArtifactId }, imageKey: await previewImageKey("screenshots/two-platform.png"),
  });
  assert.equal(relFromInlineArtifact.meta.kind, "image");
  await relFromInlineArtifact.close();

  const outsideFromLink = await openSource({ kind: "markdownImage", parent: linkParent, imageKey: await previewImageKey("../../../../outside/secret.png") });
  assert.equal(outsideFromLink.meta.kind, "image");
  await outsideFromLink.close();
  const symlinkFromLink = await openSource({ kind: "markdownImage", parent: linkParent, imageKey: await previewImageKey("screenshots/escaped.png") });
  assert.equal(symlinkFromLink.meta.kind, "image");
  await symlinkFromLink.close();
  await assert.rejects(openSource({ kind: "markdownImage", parent: { kind: "artifact", artifactId: diskArtifactId }, imageKey: await previewImageKey("../../../../outside/secret.png") }), /路径不在/);
  await assert.rejects(openSource({ kind: "markdownImage", parent: { kind: "artifact", artifactId: diskArtifactId }, imageKey: await previewImageKey("screenshots/escaped.png") }), /路径不在/);
  await assert.rejects(openSource({ kind: "markdownImage", parent: linkParent, imageKey: await previewImageKey("screenshots/not-an-image.txt") }), /支持的图片格式/);
  await assert.rejects(openSource({ kind: "markdownImage", parent: linkParent, imageKey: await previewImageKey("screenshots/missing.png") }), /找不到文件/);
  await assert.rejects(openSource({ kind: "markdownImage", parent: linkParent, imageKey: "0".repeat(64) }), /找不到该文档中的图片引用/);

  await app.mutate((l) => { l.data.settings.permissions.files = false; });
  const msgImgPermsOff = await openSource({ kind: "messageImage", messageId: deliveryMsgId, imageKey: await previewImageKey(absShot) });
  assert.equal(msgImgPermsOff.meta.kind, "image");
  await msgImgPermsOff.close();
  const linkImgPermsOff = await openSource({ kind: "markdownImage", parent: linkParent, imageKey: await previewImageKey("screenshots/two-platform.png") });
  assert.equal(linkImgPermsOff.meta.kind, "image");
  await linkImgPermsOff.close();
  await assert.rejects(openSource({ kind: "markdownImage", parent: { kind: "artifact", artifactId: diskArtifactId }, imageKey: await previewImageKey(absShot) }), /权限/);

  // PreviewCache immediately releases temp files for text and data-delivery images on finish().
  await app.mutate((l) => { l.data.settings.permissions.files = true; });
  const cache = new PreviewCache(dir);
  const sink = await cache.begin({ name: "inline.png", kind: "image", mime: "image/png", version: "1", bytes: pngBytes.length, originalBytes: pngBytes.length, truncated: false }, "data");
  await sink.append(pngBytes);
  const dataUri = await sink.finish(createHash("sha256").update(pngBytes).digest("hex"));
  assert.ok(dataUri.startsWith("data:image/png;base64,"));
  assert.deepEqual(await readdir(join(dir, "cache", "file-previews")), []);
});

test("local chat links and inline images use OS read access while remote and artifact previews use Bot policy", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-local-manual-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
  const events: import("../src/protocol.ts").AgentMessage[] = [];
  const app = await DeepBotApp.open({
    dataDir: dir, provider: "test", modelId: "test-model", models: createDeterministicTestModels("local").models,
    hostGuardEnv: env, multihost: { env }, emit: (e) => { events.push(e); },
  });
  const lockedPaths: string[] = [];
  t.after(async () => {
    for (const p of lockedPaths) await chmod(p, 0o600).catch(() => {});
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const f = await seedPreview(app);
  const outsideDir = join(dir, "outside-manual");
  await mkdir(outsideDir, { recursive: true });
  const outsideTxt = join(outsideDir, "outside note.txt");
  const outsideMd = join(outsideDir, "outside-doc.md");
  const outsidePng = join(outsideDir, "outside.png");
  const outsideMp4 = join(outsideDir, "outside.mp4");
  const outsidePdf = join(outsideDir, "outside.pdf");
  const outsideDenied = join(outsideDir, "denied.txt");
  const outsideMissing = join(outsideDir, "missing.txt");
  const outsideLink = join(outsideDir, "symlink.txt");
  const outsideDangling = join(outsideDir, "dangling.txt");
  const outsideSubdir = join(outsideDir, "subdir");
  await mkdir(outsideSubdir, { recursive: true });

  await writeFile(outsideTxt, "工作区外普通文本");
  await writeFile(outsideMd, "# 外部文档\n\n![内嵌图](outside.png)\n");
  await writeFile(outsidePng, f.docs[2]!);
  await writeFile(outsideMp4, f.docs[1]!);
  await writeFile(outsidePdf, "%PDF-1.7\n");
  await writeFile(outsideDenied, "不可读内容");
  await chmod(outsideDenied, 0o000);
  lockedPaths.push(outsideDenied);
  await symlink(outsideTxt, outsideLink);
  await symlink(join(outsideDir, "no-such-target.txt"), outsideDangling);

  const linkTargets = [outsideTxt, outsideMd, outsidePng, outsideMp4, outsidePdf, outsideDenied, outsideMissing, outsideLink, outsideDangling, outsideSubdir];
  const msgId = "manual-outside-links";
  const outsideArtifactId = "outside-artifact";
  await app.mutate((l) => {
    l.data.artifacts.push({ id: outsideArtifactId, workId: "preview-work", name: "outside.txt", path: outsideTxt, createdAt: 99 });
    l.data.messages.push({
      id: msgId,
      threadId: f.bot.threadId,
      author: { kind: "bot", id: f.bot.id },
      kind: "text",
      text: [
        ...linkTargets.map((target, idx) => `[文件${idx}](<${target}>)`),
        `![自动内嵌外图](<${outsidePng}>)`,
        `普通文字 ${outsideMissing}`,
        `\`[代码块链接](<${outsideTxt}>)\``,
      ].join("\n\n"),
      createdAt: Date.now(),
      requestId: "manual-outside-seed",
    });
  });

  const images = await createNodePhotonImages();
  const base = { ownerHostId: app.multihost.hostId, botId: f.bot.id, ownerEpoch: f.bot.ownerEpoch ?? 0 };
  const openSource = (source: PreviewRef["source"], local: boolean) => openPreviewSource({
    ref: { ...base, source }, local, hostId: app.multihost.hostId, dataDir: dir, images, active: () => true,
    ledger: () => app.ledgerSnapshot(), message: (id, thread) => app.findMessage(id, thread),
    roots: (b, l) => app.rootsOf(b, l), assertOwner: (b) => app.multihost.assertBotExecutable(b),
  });
  const linkSource = async (target: string): Promise<Extract<PreviewRef["source"], { kind: "messageLink" }>> => ({
    kind: "messageLink", messageId: msgId, linkKey: await previewLinkKey(target),
  });
  const inlineSource = { kind: "messageImage" as const, messageId: msgId, imageKey: await previewImageKey(outsidePng) };

  // 1. Local manual messageLink opens outside-root supported files (txt, md, png, mp4, valid symlink).
  for (const [target, expectedKind] of [[outsideTxt, "text"], [outsideMd, "text"], [outsidePng, "image"], [outsideMp4, "video"], [outsideLink, "text"]] as const) {
    const reader = await openSource(await linkSource(target), true);
    assert.equal(reader.meta.kind, expectedKind);
    await reader.check();
    await reader.close();
  }

  // 2. End-to-end local DeepBotApp command preview.resolve opens outside file even with permissions.files = false & connectedFolders = [].
  await app.mutate((l) => {
    l.data.settings.permissions.files = false;
    l.data.settings.connectedFolders = [];
  });
  const cmdReqId = randomUUID();
  await app.command({ type: "preview.resolve", requestId: cmdReqId, ref: { ...base, source: await linkSource(outsideTxt) } });
  const cmdReady = events.find((e) => e.type === "preview.ready" && e.requestId === cmdReqId);
  assert.ok(cmdReady?.type === "preview.ready");
  assert.equal(cmdReady.file.content, "工作区外普通文本");
  await app.command({ type: "preview.release", requestId: randomUUID(), readId: cmdReqId });
  const imageReader = await openSource(inlineSource, true);
  assert.equal(imageReader.meta.mime, "image/png");
  await imageReader.check();
  await imageReader.close();
  await assert.rejects(openSource({ ...inlineSource, imageKey: await previewImageKey(outsidePdf) }, true), /找不到该回复中的图片引用/);

  // 3. Live lease re-check catches OS permission revocation and target changes.
  if (process.getuid?.() !== 0) {
    await assert.rejects(openSource(await linkSource(outsideDenied), true), /没有权限读取文件/);
    const revocable = join(outsideDir, "revocable.txt");
    await writeFile(revocable, "临时可读");
    lockedPaths.push(revocable);
    await app.mutate((l) => {
      l.data.messages.push({
        id: "revocable-msg", threadId: f.bot.threadId, author: { kind: "bot", id: f.bot.id }, kind: "text",
        text: `[可撤权限](<${revocable}>)`, createdAt: Date.now(), requestId: "revocable-seed",
      });
    });
    const reader = await openSource({ kind: "messageLink", messageId: "revocable-msg", linkKey: await previewLinkKey(revocable) }, true);
    await chmod(revocable, 0o000);
    await assert.rejects(reader.check(), /授权已变化/);
    await reader.close();
  }

  // 4. Local manual open still validates file type, missing target, dangling symlink, format limits, and link membership.
  await assert.rejects(openSource(await linkSource(outsideSubdir), true), SystemPreviewRequired);
  await assert.rejects(openSource(await linkSource(outsideMissing), true), /找不到文件/);
  await assert.rejects(openSource(await linkSource(outsideDangling), true), /悬空/);
  await assert.rejects(openSource(await linkSource(outsidePdf), true), SystemPreviewRequired);
  await assert.rejects(app.command({ type: "preview.resolve", requestId: randomUUID(), ref: { ...base, source: await linkSource(outsidePdf) } }), SystemPreviewRequired);
  await assert.rejects(openSource({ kind: "messageLink", messageId: msgId, linkKey: "0".repeat(64) }, true), /找不到该回复中的文件链接/);

  // Remote chat previews and markdown images inside chat links also bypass Bot roots/permissions, while artifacts keep Bot policy.
  const remotePermsOffLink = await openSource(await linkSource(outsideTxt), false);
  assert.equal(remotePermsOffLink.meta.kind, "text");
  await remotePermsOffLink.close();
  const remotePermsOffInline = await openSource(inlineSource, false);
  assert.equal(remotePermsOffInline.meta.kind, "image");
  await remotePermsOffInline.close();
  await app.mutate((l) => { l.data.settings.permissions.files = true; });
  const remoteOutsideLink = await openSource(await linkSource(outsideTxt), false);
  assert.equal(remoteOutsideLink.meta.kind, "text");
  await remoteOutsideLink.close();
  const remoteOutsideInline = await openSource(inlineSource, false);
  assert.equal(remoteOutsideInline.meta.kind, "image");
  await remoteOutsideInline.close();
  await assert.rejects(openSource({ kind: "artifact", artifactId: outsideArtifactId }, true), /路径不在/);
  const outsideMdImg = await openSource({
    kind: "markdownImage", parent: await linkSource(outsideMd), imageKey: await previewImageKey("outside.png"),
  }, false);
  assert.equal(outsideMdImg.meta.kind, "image");
  await outsideMdImg.close();
});

test("preview.release suppresses active-cancel errors, blocks overtaken preview.resolve, and revoke keeps authorization error", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-release-semantics-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
  const events: import("../src/protocol.ts").AgentMessage[] = [];
  const app = await DeepBotApp.open({
    dataDir: dir,
    provider: "test",
    modelId: "test-model",
    models: createDeterministicTestModels("local").models,
    hostGuardEnv: env,
    multihost: { env },
    emit: (event) => { events.push(event); },
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const f = await seedPreview(app);
  const ref: PreviewRef = {
    ownerHostId: app.multihost.hostId,
    botId: f.bot.id,
    ownerEpoch: f.bot.ownerEpoch ?? 0,
    source: { kind: "artifact", artifactId: f.artifacts[0]!.id },
  };

  // 1. Overtaken preview.release arrives before queued preview.resolve: must not reject or emit preview.ready.
  const overtakenId = randomUUID();
  await app.command({ type: "preview.release", requestId: randomUUID(), readId: overtakenId });
  await app.command({ type: "preview.resolve", requestId: overtakenId, ref });
  assert.equal(events.some((e) => e.type === "preview.ready" && e.requestId === overtakenId), false);
  assert.equal(events.some((e) => e.type === "error" && e.requestId === overtakenId), false);

  // 2. Active preview.release cancels an in-flight FilePreviews.resolve without surfacing a protocol error.
  let openCount = 0;
  const previews = new FilePreviews({
    host: "local-host",
    dataDir: join(dir, "fp"),
    relay: () => undefined,
    online: () => true,
    visible: () => true,
    open: async () => {
      openCount++;
      return new Promise(() => {});
    },
    inspect: async () => {
      throw new Error("unused");
    },
  });
  t.after(() => previews.clear());

  const localRef: PreviewRef = {
    ownerHostId: "local-host",
    botId: "bot-1",
    ownerEpoch: 0,
    source: { kind: "messageImage", messageId: "m-1", imageKey: "a".repeat(64) },
  };

  // 2a. Pre-released ui skips open() entirely (no orphan read).
  previews.release("overtaken-ui");
  await assert.rejects(previews.resolve("overtaken-ui", localRef, () => {}, () => {}), /预览已关闭/);
  assert.equal(openCount, 0);

  // 2b. In-flight preview.resolve via app.command settles cleanly when preview.release cancels it mid-flight.
  const origOpen = app.multihost["filePreviews"]["h"].open;
  let releaseGate!: () => void;
  const entered = new Promise<void>((resolve) => { releaseGate = resolve; });
  app.multihost["filePreviews"]["h"].open = async () => {
    releaseGate();
    return new Promise(() => {});
  };
  try {
    const activeId = randomUUID();
    const resolveTask = app.command({ type: "preview.resolve", requestId: activeId, ref });
    await entered;
    await app.command({ type: "preview.release", requestId: randomUUID(), readId: activeId });
    await resolveTask;
    assert.equal(events.some((e) => e.type === "preview.ready" && e.requestId === activeId), false);
    assert.equal(events.some((e) => e.type === "error" && e.requestId === activeId), false);
  } finally {
    app.multihost["filePreviews"]["h"].open = origOpen;
  }

  // 3. revoke(peer) rejects in-flight inline preview with authorization message rather than release message.
  const remotePreviews = new FilePreviews({
    host: "viewer-host",
    dataDir: join(dir, "fp-remote"),
    relay: () => ({
      shareHostId: () => undefined,
      ensureBulkConnected: async () => {},
      sendControlPacket: () => {},
    } as unknown as import("../src/multihost/relay-client.ts").RelayClient),
    online: () => true,
    visible: () => true,
    open: async () => new Promise(() => {}),
    inspect: async () => { throw new Error("unused"); },
  });
  remotePreviews.capable.add("owner-host");
  t.after(() => remotePreviews.clear());
  const remoteInlineRef: PreviewRef = {
    ownerHostId: "owner-host",
    botId: "bot-1",
    ownerEpoch: 0,
    source: { kind: "messageImage", messageId: "m-2", imageKey: "b".repeat(64) },
  };
  const revokedTask = remotePreviews.resolve("remote-inline-ui", remoteInlineRef, () => {}, () => {});
  remotePreviews.revoke("owner-host");
  await assert.rejects(revokedTask, /共享查看授权已结束/);
});

test("PreviewOwner distinguishes peer read timeout from lease revocation and staggers timeout beyond PreviewReceiver", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1000 });
  const dir = await mkdtemp(join(tmpdir(), "preview-timeouts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cache = new PreviewCache(dir);

  // 1. Owner timeout reports "对端读取超时" (not "预览租约已失效") and stays alive past 30s (Receiver idle).
  const owner = new PreviewOwner();
  t.after(() => owner.clear());
  const ownerErrors: string[] = [];
  const reqId = randomUUID();
  const ref: PreviewRef = { ownerHostId: "owner", botId: "bot-1", ownerEpoch: 0, source: { kind: "artifact", artifactId: "a-1" } };
  owner.control("viewer", { kind: "preview.req", requestId: reqId, ref }, {
    authorized: () => true,
    open: async () => ({
      meta: { name: "img.png", kind: "image", mime: "image/png", bytes: 4, originalBytes: 4, truncated: false, version: "v1" },
      read: async () => Buffer.from("1234"),
      check: async () => {},
      close: async () => {},
    }),
    send: (pkt) => { if (pkt.kind === "preview.error") ownerErrors.push(pkt.message); },
    chunk: async () => {},
  });
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(35_000);
  assert.deepEqual(ownerErrors, [], "Owner idle timeout must be strictly longer than Receiver's 30s idle window");
  t.mock.timers.tick(15_000);
  assert.equal(ownerErrors.length, 1);
  assert.match(ownerErrors[0]!, /对端读取超时/);
  assert.doesNotMatch(ownerErrors[0]!, /租约已失效/);

  // 1b. Owner reports "预览租约已失效" ONLY when !authorized().
  const unauthOwner = new PreviewOwner();
  t.after(() => unauthOwner.clear());
  let auth = true;
  const unauthErrors: string[] = [];
  let unauthClosed = false;
  unauthOwner.control("viewer", { kind: "preview.req", requestId: randomUUID(), ref }, {
    authorized: () => auth,
    open: async () => ({
      meta: { name: "img.png", kind: "image", mime: "image/png", bytes: 4, originalBytes: 4, truncated: false, version: "v1" },
      read: async () => Buffer.from("1234"),
      check: async () => {},
      close: async () => { unauthClosed = true; },
    }),
    send: (pkt) => { if (pkt.kind === "preview.error") unauthErrors.push(pkt.message); },
    chunk: async () => {},
  });
  await Promise.resolve();
  await Promise.resolve();
  auth = false;
  t.mock.timers.tick(2_000);
  assert.equal(unauthClosed, true, "Owner closes session immediately when authorization becomes false");
  assert.deepEqual(unauthErrors, [], "revoked session does not transmit preview.error over unauthorized peer");

  // 2. Receiver survives >15s idle pause and times out at 30s; bulk pre-connect time is excluded from idle timer.
  let releaseConnect!: () => void;
  const connectGate = new Promise<void>((resolve) => { releaseConnect = resolve; });
  const preconnectReceiver = new PreviewReceiver("owner", randomUUID(), {
    oneShot: true,
    sink: (m) => cache.begin(m, "data"),
    progress: () => {},
    invalidated: () => {},
    send: async (_peer, pkt) => {
      if (pkt.kind === "preview.req") await connectGate;
    },
  });
  const pending = preconnectReceiver.start(ref);
  t.mock.timers.tick(20_000); // Bulk connect takes 20s before preview.req is sent.
  releaseConnect();
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(20_000); // 20s after preview.req (< 30s receiver idle): must still be alive.
  assert.equal(preconnectReceiver.closed, false, "Receiver must exclude pre-connect time and survive 20s idle");
  t.mock.timers.tick(15_000); // Past 30s idle: must time out cleanly.
  await assert.rejects(pending, /文件读取超时/);
});

test("hosted image snapshots skip redundant images.prepare decode while workspace images still invoke images.prepare", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-hosted-skip-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
  const app = await DeepBotApp.open({
    dataDir: dir, provider: "test", modelId: "test-model", models: createDeterministicTestModels("local").models,
    hostGuardEnv: env, multihost: { env },
  });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const f = await seedPreview(app);
  const pngBytes = f.docs[2]!;
  const hostedId = createHash("sha256").update(pngBytes).digest("hex");
  await mkdir(join(dir, "chat-images"), { recursive: true });
  await writeFile(join(dir, "chat-images", hostedId), pngBytes);

  const wsShot = join(f.cwd, "ws-shot.png");
  await writeFile(wsShot, pngBytes);
  const wsHref = encodeURI(wsShot);
  const hostedKey = await previewImageKey("hosted-shot.png");
  const wsKey = await previewImageKey(wsHref);
  await app.mutate((l) => {
    const m = l.data.messages.find((msg) => msg.id === "preview-msg")!;
    m.images = [{ id: hostedId, mimeType: "image/png", name: "chat.png" }];
    m.text = `${m.text}\n\n![托管图](hosted-shot.png)\n\n![工作区图](${wsHref})`;
    m.hostedImages = { [hostedKey]: { id: hostedId, mimeType: "image/png", name: "hosted-shot.png", source: "roots" } };
  });

  const realImages = await createNodePhotonImages();
  let prepareCalls = 0;
  const spyImages = {
    prepare: async (...args: Parameters<typeof realImages.prepare>) => {
      prepareCalls += 1;
      return realImages.prepare(...args);
    },
  };
  const base = { ownerHostId: app.multihost.hostId, botId: f.bot.id, ownerEpoch: f.bot.ownerEpoch ?? 0 };
  const openSource = (source: PreviewRef["source"]) => openPreviewSource({
    ref: { ...base, source }, hostId: app.multihost.hostId, dataDir: dir, images: spyImages, active: () => true,
    ledger: () => app.ledgerSnapshot(), message: (id, thread) => app.findMessage(id, thread),
    roots: (b, l) => app.rootsOf(b, l), assertOwner: (b) => app.multihost.assertBotExecutable(b),
  });

  // 1. Hosted chatImage skips images.prepare.
  const chatReader = await openSource({ kind: "chatImage", messageId: "preview-msg", imageId: hostedId });
  assert.equal(prepareCalls, 0, "hosted chatImage must skip redundant decode/resize");
  assert.deepEqual(await chatReader.read(0, chatReader.meta.bytes), pngBytes);
  await chatReader.close();

  // 2. Hosted messageImage snapshot skips images.prepare.
  const hostedReader = await openSource({ kind: "messageImage", messageId: "preview-msg", imageKey: hostedKey });
  assert.equal(prepareCalls, 0, "hosted messageImage snapshot must skip redundant decode/resize");
  assert.deepEqual(await hostedReader.read(0, hostedReader.meta.bytes), pngBytes);
  await hostedReader.close();

  // 3. Unhosted workspace messageImage still runs images.prepare.
  const wsReader = await openSource({ kind: "messageImage", messageId: "preview-msg", imageKey: wsKey });
  assert.equal(prepareCalls, 1, "unhosted workspace image must still run images.prepare");
  await wsReader.close();
});

test("FilePreviews bounds concurrent remote inline loads per peer and excludes pre-connect from receiver idle timer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-peer-cap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sentReqs: string[] = [];
  const mockRelay = {
    shareHostId: () => undefined,
    ensureBulkConnected: async () => {},
    sendControlPacket: (_peer: string, pkt: import("../src/multihost/types.ts").ControlPacket) => {
      if (pkt.kind === "preview.req") sentReqs.push(pkt.requestId);
    },
  } as unknown as import("../src/multihost/relay-client.ts").RelayClient;
  const previews = new FilePreviews({
    host: "viewer-host",
    dataDir: dir,
    relay: () => mockRelay,
    online: () => true,
    visible: () => true,
    open: async () => { throw new Error("unused"); },
    inspect: async () => { throw new Error("unused"); },
  });
  previews.capable.add("owner-host");
  t.after(() => previews.clear());

  const makeRef = (idx: number): PreviewRef => ({
    ownerHostId: "owner-host",
    botId: "bot-1",
    ownerEpoch: 0,
    source: { kind: "messageImage", messageId: "m-1", imageKey: String(idx).padStart(64, "0") },
  });

  const tasks = [0, 1, 2, 3].map((idx) => previews.resolve(`ui-${idx}`, makeRef(idx), () => {}, () => {}, "data"));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sentReqs.length, 2, "remote inline previews to the same peer must be capped at 2 concurrent streams");

  // Releasing a queued item immediately cancels it without ever hitting the wire.
  previews.release("ui-3");
  await assert.rejects(tasks[3]!, /预览已关闭/);
  previews.clear();
  await Promise.allSettled(tasks);
});

test("FilePreviews fast-fails viewer on bulk error/disconnect and transparently retries inline image once with bulk reset", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-bulk-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const payload = Buffer.from("89504e470d0a1a0a", "hex");
  const sha = createHash("sha256").update(payload).digest("hex");
  const meta: PreviewMeta = {
    name: "retry.png",
    kind: "image",
    mime: "image/png",
    version: "v1",
    bytes: payload.length,
    originalBytes: payload.length,
    truncated: false,
  };

  let bulkGen = 1;
  let resetCalls = 0;
  let connectCalls = 0;
  let attemptSeen = 0;
  let viewerReqId = "";

  const mockRelay = {
    get currentBulkGeneration() { return bulkGen; },
    shareHostId: () => undefined,
    ensureBulkConnected: async () => { connectCalls += 1; },
    resetBulk: (_reason?: string, expectedGen?: number) => {
      if (expectedGen === undefined || expectedGen === bulkGen) {
        resetCalls += 1;
        bulkGen += 1;
      }
    },
    sendControlPacket: (_peer: string, pkt: import("../src/multihost/types.ts").ControlPacket) => {
      if (pkt.kind === "preview.req") {
        if (pkt.ref.source.kind === "artifact") {
          viewerReqId = pkt.requestId;
          return;
        }
        attemptSeen += 1;
        if (attemptSeen === 1) {
          // Simulate Owner receiving TARGET_BULK_OFFLINE and failing the stream immediately.
          queueMicrotask(() => previews.receive("owner-host", { kind: "preview.error", requestId: pkt.requestId, message: "数据通道已断开，请重试" }));
        } else if (attemptSeen === 2) {
          // Second attempt after bulk reset succeeds.
          queueMicrotask(() => previews.receive("owner-host", { kind: "preview.meta", requestId: pkt.requestId, meta }));
        } else {
          // For exhausted-retry test, fail every attempt.
          queueMicrotask(() => previews.bulkError("TARGET_BULK_OFFLINE", pkt.requestId));
        }
      } else if (pkt.kind === "preview.credit") {
        if (pkt.next === 0) {
          queueMicrotask(() => previews.chunk("owner-host", pkt.requestId, 0, 1, payload));
        } else if (pkt.next === 1) {
          queueMicrotask(() => previews.receive("owner-host", { kind: "preview.done", requestId: pkt.requestId, sha256: sha }));
        }
      }
    },
  } as unknown as import("../src/multihost/relay-client.ts").RelayClient;

  const previews = new FilePreviews({
    host: "viewer-host",
    dataDir: dir,
    relay: () => mockRelay,
    online: () => true,
    visible: () => true,
    open: async () => { throw new Error("unused"); },
    inspect: async () => { throw new Error("unused"); },
  });
  previews.capable.add("owner-host");
  t.after(() => previews.clear());

  // 1. Inline image recovers transparently on first bulk failure via resetBulk + single retry.
  const inlineRef: PreviewRef = {
    ownerHostId: "owner-host",
    botId: "bot-1",
    ownerEpoch: 0,
    source: { kind: "messageImage", messageId: "m-1", imageKey: "c".repeat(64) },
  };
  const recovered = await previews.resolve("inline-retry-ok", inlineRef, () => {}, () => {}, "data");
  assert.equal(recovered.meta.name, "retry.png");
  assert.equal(attemptSeen, 2, "inline image retried once");
  assert.equal(resetCalls, 1, "stale bulk generation was reset once before retry");
  assert.equal(connectCalls, 2, "ensureBulkConnected called for initial attempt and retry");

  // 2. Inline image that fails on BOTH attempts surfaces the error fast without infinite loop.
  await assert.rejects(
    previews.resolve("inline-retry-fail", inlineRef, () => {}, () => {}, "data"),
    /数据通道已断开/,
  );
  assert.equal(attemptSeen, 4, "exactly 2 attempts for failed inline retry");

  // 3. Non-inline viewer fails fast on bulkError / bulkDisconnected without waiting for idle timeout.
  const viewerRef: PreviewRef = {
    ownerHostId: "owner-host",
    botId: "bot-1",
    ownerEpoch: 0,
    source: { kind: "artifact", artifactId: "art-1" },
  };
  const viewerTask = previews.resolve("viewer-fast-fail", viewerRef, () => {}, () => {}, "data");
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(viewerReqId);
  previews.bulkDisconnected("数据通道心跳超时");
  await assert.rejects(viewerTask, /数据通道已断开/);
});

test("local inline static images return direct persistent file URLs without temp cache or images.prepare while preserving GIF, checksum, cancel, and remote boundaries", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-local-direct-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
  const events: import("../src/protocol.ts").AgentMessage[] = [];
  const app = await DeepBotApp.open({
    dataDir: dir,
    provider: "test",
    modelId: "test-model",
    models: createDeterministicTestModels("local").models,
    hostGuardEnv: env,
    multihost: { env },
    emit: (event) => { events.push(event); },
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const f = await seedPreview(app);
  const pngBytes = f.docs[2]!;
  const localPng = join(f.cwd, "direct-shot.png");
  await writeFile(localPng, pngBytes);
  // Minimal valid 1x1 GIF89a image.
  const gifBytes = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const localGif = join(f.cwd, "anim.gif");
  await writeFile(localGif, gifBytes);

  const hostedId = createHash("sha256").update(pngBytes).digest("hex");
  await mkdir(join(dir, "chat-images"), { recursive: true });
  const hostedPath = join(dir, "chat-images", hostedId);
  await writeFile(hostedPath, pngBytes);

  const pngKey = await previewImageKey(localPng);
  const gifKey = await previewImageKey(localGif);
  const hostedKey = await previewImageKey("hosted-direct.png");
  const msgId = "local-direct-msg";
  await app.mutate((l) => {
    l.data.messages.push({
      id: msgId,
      threadId: f.bot.threadId,
      author: { kind: "bot", id: f.bot.id },
      kind: "text",
      text: `![直出图](<${localPng}>)\n\n![托管直出](hosted-direct.png)\n\n![动图](<${localGif}>)`,
      createdAt: Date.now(),
      requestId: "local-direct-seed",
      hostedImages: {
        [hostedKey]: { id: hostedId, mimeType: "image/png", name: "hosted-direct.png", source: "roots" },
      },
    });
  });

  const base = { ownerHostId: app.multihost.hostId, botId: f.bot.id, ownerEpoch: f.bot.ownerEpoch ?? 0 };
  const resolveCmd = async (source: PreviewRef["source"], delivery: "file" | "data" = "file") => {
    const reqId = randomUUID();
    await app.command({ type: "preview.resolve", requestId: reqId, ref: { ...base, source }, delivery });
    const ready = events.find((e) => e.type === "preview.ready" && e.requestId === reqId);
    assert.ok(ready?.type === "preview.ready");
    return { reqId, file: ready.file };
  };

  // 1. Local static PNG returns direct file:// URL to original file, leaving cache/file-previews empty.
  const directPng = await resolveCmd({ kind: "messageImage", messageId: msgId, imageKey: pngKey }, "file");
  assert.equal(directPng.file.meta.mime, "image/png");
  assert.equal(fileURLToPath(directPng.file.content), localPng);
  const cacheEntries = await readdir(join(dir, "cache", "file-previews")).catch(() => []);
  assert.deepEqual(cacheEntries, [], "direct local inline image must not copy temp .img into PreviewCache");

  // 2. Local hosted snapshot returns direct file:// URL to chat-images/<sha256> and stays valid after preview.release.
  const directHosted = await resolveCmd({ kind: "messageImage", messageId: msgId, imageKey: hostedKey }, "file");
  assert.equal(fileURLToPath(directHosted.file.content), hostedPath);
  await app.command({ type: "preview.release", requestId: randomUUID(), readId: directHosted.reqId });
  assert.deepEqual(await readFile(hostedPath), pngBytes);

  // 3. Local delivery="data" still returns base64 data URI directly without temp files.
  const dataPng = await resolveCmd({ kind: "messageImage", messageId: msgId, imageKey: pngKey }, "data");
  assert.ok(dataPng.file.content.startsWith("data:image/png;base64,"));
  assert.deepEqual(Buffer.from(dataPng.file.content.split(",")[1]!, "base64"), pngBytes);

  // 4. Local GIF still runs images.prepare conversion (never raw image/gif) and returns static data URI.
  const staticGif = await resolveCmd({ kind: "messageImage", messageId: msgId, imageKey: gifKey }, "file");
  assert.notEqual(staticGif.file.meta.mime, "image/gif");
  assert.ok(staticGif.file.content.startsWith(`data:${staticGif.file.meta.mime};base64,`));

  // 5. Local direct openPreviewSource skips images.prepare while remote (local=false) still invokes it.
  const realImages = await createNodePhotonImages();
  let prepareCalls = 0;
  const spyImages = {
    prepare: async (...args: Parameters<typeof realImages.prepare>) => {
      prepareCalls += 1;
      return realImages.prepare(...args);
    },
  };
  const openWith = (source: PreviewRef["source"], local: boolean) => openPreviewSource({
    ref: { ...base, source }, local, hostId: app.multihost.hostId, dataDir: dir, images: spyImages, active: () => true,
    ledger: () => app.ledgerSnapshot(), message: (id, thread) => app.findMessage(id, thread),
    roots: (b, l) => app.rootsOf(b, l), assertOwner: (b) => app.multihost.assertBotExecutable(b),
  });
  const localReader = await openWith({ kind: "messageImage", messageId: msgId, imageKey: pngKey }, true);
  assert.equal(prepareCalls, 0, "local static inline image must skip images.prepare");
  assert.equal(localReader.directFilePath, localPng);
  await localReader.close();

  const remoteReader = await openWith({ kind: "messageImage", messageId: msgId, imageKey: pngKey }, false);
  assert.equal(prepareCalls, 1, "remote unhosted image must still run images.prepare");
  assert.equal(remoteReader.directFilePath, undefined);
  await remoteReader.close();

  // 6. Tampered hosted snapshot is caught even on local direct path (stat version changes -> cache miss -> sha mismatch).
  const tampered = Buffer.from(pngBytes);
  tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
  await writeFile(hostedPath, tampered);
  await assert.rejects(
    openWith({ kind: "messageImage", messageId: msgId, imageKey: hostedKey }, true),
    /校验未通过/,
  );

  // 7. In-flight local inline resolve cancels cleanly on preview.release and closes any late reader.
  let closeCalled = false;
  let resolveLateOpen!: (reader: import("../src/runtime/preview-source.ts").PreviewReader) => void;
  const cancelPreviews = new FilePreviews({
    host: "local-host",
    dataDir: join(dir, "fp-cancel"),
    relay: () => undefined,
    online: () => true,
    visible: () => true,
    open: () => new Promise((resolve) => { resolveLateOpen = resolve; }),
    inspect: async () => { throw new Error("unused"); },
  });
  t.after(() => cancelPreviews.clear());
  const localRef: PreviewRef = {
    ownerHostId: "local-host",
    botId: "b1",
    ownerEpoch: 0,
    source: { kind: "messageImage", messageId: "m1", imageKey: "d".repeat(64) },
  };
  const pendingLocal = cancelPreviews.resolve("cancel-local-ui", localRef, () => {}, () => {}, "file");
  cancelPreviews.release("cancel-local-ui");
  await assert.rejects(pendingLocal, /预览已关闭/);
  resolveLateOpen({
    meta: { name: "late.png", kind: "image", mime: "image/png", bytes: 4, originalBytes: 4, truncated: false, version: "1" },
    directFilePath: localPng,
    read: async () => Buffer.from("1234"),
    check: async () => {},
    close: async () => { closeCalled = true; },
  });
  await Promise.resolve();
  assert.equal(closeCalled, true, "late reader opened after cancellation must be closed immediately");
});
