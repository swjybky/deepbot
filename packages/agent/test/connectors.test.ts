import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ACPConnector, type ACPOptions } from "../src/connectors/acp.ts";
import {
  normalizeT3ModelSelection,
  resolveExplicitT3ConnectorModel,
  resolveT3LaunchModelSelection,
  T3CodeConnector,
  T3_DISPATCH_TOOLS,
  type T3Options,
} from "../src/connectors/t3code.ts";
import { T3ApprovalClient, canAutoApprove, liveApprovals } from "../src/connectors/t3-approvals.ts";
import { McpClient } from "../src/connectors/mcp.ts";
import { parseT3Link, redeemT3Code, remoteT3Endpoint } from "../src/connectors/t3-pairing.ts";
import { remoteT3Candidate, remoteT3Connector } from "../src/connectors/t3-remote.ts";
import { McpToolConnector } from "../src/connectors/mcp-tools.ts";
import { type RemoteT3Config, readConnectorsConfig } from "../src/connectors/config.ts";
import { briefText, type DispatchPort } from "../src/connectors/port.ts";
import { formatBriefPrompt } from "../src/bot/self.ts";
import { DurableRecords } from "../src/connectors/support.ts";
import type { Brief, Report, SessionRef } from "../src/protocol.ts";
import { startT3Fixture } from "./fixtures/t3-mcp.mjs";

const acpFixture = resolve(import.meta.dirname, "fixtures/acp-peer.mjs");
const stdioFixture = resolve(import.meta.dirname, "fixtures/mcp-stdio.mjs");
function setup(goal = "测试任务") {
 const directory=mkdtempSync(join(tmpdir(),"deepbot-adapter-test-"));
 const brief: Brief={workId:'work1',botId:'bot1',botName:'小菜',threadId:'dm:bot1',goal,criteria:['有实际结果'],scope:'仅测试目录',cwd:directory,instructions:'真实执行',model:'test',provider:'test',permissions:{files:true,browser:true,confirmPublish:true,deleteFiles:false},connectedFolders:[directory],context:''};
 return {directory,brief};
}

test("only remote T3 dispatch allows literal private HTTP IPs", () => {
  for (const host of ["127.0.0.1", "localhost", "[::1]", "10.77.0.2", "172.16.0.1", "172.31.255.254", "192.168.0.2", "[fd12::2]"]) {
    assert.equal(remoteT3Endpoint(`http://${host}:3773/mcp/`), `http://${host}:3773/mcp`);
  }
  assert.equal(remoteT3Endpoint(" https://t3.example:3773/ "), "https://t3.example:3773/mcp");
  for (const host of ["8.8.8.8", "172.32.0.2", "100.64.0.2", "t3.local", "0.0.0.0", "[::ffff:192.168.0.2]", "[2001:db8::2]"]) {
    assert.throws(() => remoteT3Endpoint(`http://${host}:3773/mcp`), /派活连接.*HTTPS/);
  }
  for (const input of ["http://10.77.0.2@t3.example/mcp", "http://10.77.0.2/mcp?token=x", "http://10.77.0.2/mcp#", "http://10.77.0.2/other"]) {
    assert.throws(() => remoteT3Endpoint(input), /环境地址或 MCP 地址/);
  }
  assert.throws(() => new McpClient({ url: "http://10.77.0.2/mcp" }, "普通 MCP"), /必须使用 HTTPS/);
  assert.throws(() => new McpClient({ url: "http://8.8.8.8/mcp" }, "T3 Code", { allowPrivateHttp: true }), /必须使用 HTTPS/);
});

test("one T3 Code link carries the address and the code, in every form T3 Code hands out", () => {
  const code = "ABCD2345WXYZ";
  for (const [link, expected] of [
    [` http://localhost:3773/pair#token=${code} `, { endpoint: "http://localhost:3773/mcp", local: true, code }],
    [`http://10.77.0.2:3773/pair#token=${code}`, { endpoint: "http://10.77.0.2:3773/mcp", local: false, code }],
    [`https://app.t3.codes/pair?host=https%3A%2F%2Fmac.example%2F#token=${code}`, { endpoint: "https://mac.example/mcp", local: false, code }],
    [`t3code://pair?pairingUrl=${encodeURIComponent(`https://mac.example/pair#token=${code}`)}`, { endpoint: "https://mac.example/mcp", local: false, code }],
    [`https://mac.example/mcp?token=${code}`, { endpoint: "https://mac.example/mcp", local: false, code }],
    ["http://127.0.0.1:3773/mcp", { endpoint: "http://127.0.0.1:3773/mcp", local: true }],
  ] as const) assert.deepEqual(parseT3Link(link), expected, link);
  for (const input of ["", "3773", code, "ftp://mac.example/pair", "https://mac.example/settings", `https://user:pw@mac.example/pair#token=${code}`])
    assert.throws(() => parseT3Link(input), /请粘贴 T3 Code 的配对链接/, input);
  for (const link of ["https://mac.example/pair", "https://mac.example/pair#token=short", "https://mac.example/mcp#token=not.a.code"])
    assert.throws(() => parseT3Link(link), /缺少有效配对码/, link);
  assert.throws(() => parseT3Link(`http://8.8.8.8/pair#token=${code}`), /请使用 HTTPS/);
});

test("LAN T3 dispatch pairs without an approval credential and checks identity before using its session", async t => {
  const { directory } = setup();
  const fixture = await startT3Fixture({ root: "/isolated/lan-project", label: "客厅电脑" });
  t.after(() => fixture.close());
  const url = new URL(fixture.url);
  url.hostname = "10.77.0.2";
  const fetch = globalThis.fetch;
  const requests = t.mock.method(globalThis, "fetch", (input: string | URL, init?: RequestInit) => {
    const target = new URL(input);
    assert.equal(target.origin, url.origin);
    assert.equal(init?.redirect, "error");
    target.hostname = "127.0.0.1";
    return fetch(target, init);
  });
  const paths = (from: number) => requests.mock.calls.slice(from).map(({ arguments: [target] }) =>
    new URL(target instanceof Request ? target.url : target).pathname);
  const signal = AbortSignal.timeout(5000);
  const link = fixture.pairLink().replace("127.0.0.1", "10.77.0.2");
  const config = await remoteT3Candidate({ type: "connector.t3.link", requestId: "lan", link }, "lan", [], [], signal);
  assert.equal(config.name, "客厅电脑");
  assert.equal(config.approvalToken, undefined);
  assert.deepEqual(fixture.state.approvals, ["full-access"]);
  assert.ok(!paths(0).includes("/oauth/token"), "a session that can mint codes must not cross plain HTTP");
  const connector = remoteT3Connector(directory, config);
  await connector.validateRemote(signal);
  const status = await connector.status();
  assert.equal(status.t3?.approvalAvailable, false);
  assert.equal(status.t3?.desktopLocal, false);
  fixture.state.environmentId = "different-environment";
  const before = requests.mock.callCount();
  await assert.rejects(connector.validateRemote(signal), /与已配对的电脑不匹配/);
  await connector.close();
  assert.deepEqual(paths(before), ["/.well-known/t3/environment", "/.well-known/t3/environment"]);
});

test("a T3 link names a new computer and renews a known one in place", async t => {
  const fixture = await startT3Fixture({ root: "/isolated/mac", label: "Mac" });
  t.after(() => fixture.close());
  const signal = AbortSignal.timeout(5000);
  const link = (requestId: string, saved: RemoteT3Config[] = [], names: { id: string; name: string }[] = []) =>
    remoteT3Candidate({ type: "connector.t3.link", requestId, link: fixture.pairLink() }, requestId, saved, names, signal);
  const first = await link("first", [], [{ id: "acp:mac", name: "mac" }]);
  assert.equal(first.name, "Mac 2");
  assert.equal(first.runtimeMode, "approval-required");
  assert.ok(first.token && first.approvalToken);
  const renewed = await link("second", [{ ...first, name: "书房", runtimeMode: "auto", enabled: false }]);
  assert.deepEqual([renewed.id, renewed.name, renewed.runtimeMode, renewed.enabled], [first.id, "书房", "auto", true]);
  assert.notEqual(renewed.token, first.token);

  const launches = fixture.state.approvals.length;
  const narrow = fixture.pairLink(["orchestration:read", "orchestration:operate"]);
  await assert.rejects(remoteT3Candidate({ type: "connector.t3.link", requestId: "narrow", link: narrow }, "narrow", [], [], signal), /权限不够/);
  await assert.rejects(remoteT3Candidate({ type: "connector.t3.link", requestId: "bare", link: "https://mac.example/mcp" }, "bare", [], [], signal), /没有授权码/);
  assert.equal(fixture.state.approvals.length, launches);
});

const acp=(directory:string,args:string[],extra:Partial<ACPOptions>={})=>new ACPConnector({dataDir:directory,id:"acp:test",name:"ACP 测试",command:process.execPath,args,...extra});
async function reports(port:DispatchPort,ref:SessionRef,cursor?:string){const result:Report[]=[];for await(const report of port.events(ref,cursor))result.push(report);return result;}
async function waitReport(port:DispatchPort,ref:SessionRef,kind:Report['kind'],timeout=5000){const deadline=Date.now()+timeout;while(Date.now()<deadline){const found=(await reports(port,ref)).findLast(report=>report.kind===kind);if(found)return found;await delay(20);}throw new Error(`timed out waiting ${kind}`);}
async function t3(t:{after(fn:()=>unknown):void},goal?:string){
 const {directory,brief}=setup(goal);const fixture=await startT3Fixture({root:directory});t.after(()=>fixture.close());
 const make=(options: Partial<T3Options> = {})=>{const c=new T3CodeConnector({dataDir:directory,url:fixture.url,token:"secret",pollMs:0,...options});t.after(()=>c.close());return c;};
 return {directory,brief,fixture,make};
}

test("durable connector records dedupe keyed reports and resume from a cursor after restart",()=>{
 const {directory}=setup();type Rec={assignmentId:string;reports:Report[]};
 const a=new DurableRecords<Rec>(directory,"records");const record:Rec={assignmentId:'a',reports:[]};
 a.report(record,{kind:'question',text:'q'},'ask');a.report(record,{kind:'ready',text:'done'},'answer:reply');a.report(record,{kind:'ready',text:'done'},'answer:reply');
 const b=new DurableRecords<Rec>(directory,"records");const restored=b.get('a')!;
 assert.deepEqual(restored.reports.map(r=>r.kind),['question','ready']);
 assert.equal(b.after(restored,restored.reports[1]!.id).length,0);assert.deepEqual(b.after(restored,restored.reports[0]!.id).map(r=>r.kind),['ready']);
});

test("ACP relays a single-use permission before executing a real fixture file write",async(t)=>{
 const {directory,brief}=setup('NEED_PERMISSION');const a=acp(directory,[acpFixture,join(directory,'peer.json')]);t.after(()=>a.close());
 const ref=await a.start({assignmentId:'a',brief});const permission=await waitReport(a,ref,'permission');assert.equal(existsSync(join(directory,'artifact.txt')),false);
 await a.respondPermission(ref,permission.id,true);await a.respondPermission(ref,permission.id,true);
 const result=await waitReport(a,ref,'ready');assert.match(result.text,/写入产物/);assert.equal(readFileSync(join(directory,'artifact.txt'),'utf8'),'真实的中文产物');
});

test("ACP permission uses latest settings and cannot bypass delete switch",async(t)=>{
 const {directory,brief}=setup('NEED_PERMISSION DELETE_OPERATION');const a=acp(directory,[acpFixture,join(directory,'peer.json')],{policy:async()=>({permissions:brief.permissions,connectedFolders:[directory]})});t.after(()=>a.close());
 const ref=await a.start({assignmentId:'a',brief});const result=await waitReport(a,ref,'ready');assert.match(result.text,/权限拒绝/);assert.equal(existsSync(join(directory,'artifact.txt')),false);assert.equal((await reports(a,ref)).some(r=>r.kind==='permission'),false);
});

test("ACP queues steering, deduplicates input, restores supported sessions and suppresses replayed history",async(t)=>{
 const {directory,brief}=setup('SLOW');const args=[acpFixture,join(directory,'peer.json')];const a=acp(directory,args);t.after(()=>a.close());
 const ref=await a.start({assignmentId:'a',brief});await a.send(ref,{inputId:'i1',text:'下一轮'});await a.send(ref,{inputId:'i1',text:'下一轮'});
 await waitReport(a,ref,'ready');for(let i=0;i<80&&(await reports(a,ref)).filter(r=>r.kind==='ready').length<2;i++)await delay(20);
 assert.equal((await reports(a,ref)).filter(r=>r.kind==='ready').length,2);
 await a.close();const b=acp(directory,args);t.after(()=>b.close());assert.equal(await b.reattach(ref),'alive');await b.send(ref,{inputId:'i2',text:'重启后继续'});
 for(let i=0;i<80&&(await reports(b,ref)).filter(r=>r.kind==='ready').length<3;i++)await delay(20);
 assert.equal((await reports(b,ref)).filter(r=>r.kind==='ready').length,3);assert.equal((await reports(b,ref)).some(r=>r.text.includes('old history')),false);
 assert.equal(JSON.parse(readFileSync(join(directory,'peer.json'),'utf8')).prompts,3);
});

test("ACP marks non-loadable sessions lost and rejects bypass-approval modes",async(t)=>{
 const {directory,brief}=setup();const args=[acpFixture,join(directory,'peer.json'),'no-load'];const a=acp(directory,args);t.after(()=>a.close());
 const ref=await a.start({assignmentId:'a',brief});await waitReport(a,ref,'ready');await a.close();const b=acp(directory,args);t.after(()=>b.close());assert.equal(await b.reattach(ref),'lost');
 const unsafe=acp(directory,[acpFixture,join(directory,'unsafe.json'),'unsafe'],{id:'acp:unsafe'});t.after(()=>unsafe.close());await assert.rejects(()=>unsafe.start({assignmentId:'unsafe',brief}),/绕过审批/);
});

test("ACP cancellation targets one assignment while another keeps running",async(t)=>{
 const {directory,brief}=setup('SLOW');const a=acp(directory,[acpFixture,join(directory,'peer.json')]);t.after(()=>a.close());
 const first=await a.start({assignmentId:'first',brief});const second=await a.start({assignmentId:'second',brief});
 await a.cancel(first,'只取消 A');await waitReport(a,second,'ready');
 assert.equal((await reports(a,first)).some(r=>r.kind==='ready'),false);assert.equal((await reports(a,second)).some(r=>r.kind==='ready'),true);
 await assert.rejects(()=>a.send(first,{inputId:'after-cancel',text:'继续'}),/取消/);
});

test("ACP a settings change invalidates an outstanding permission before it can execute",async(t)=>{
 const {directory,brief}=setup('NEED_PERMISSION');let files=true;
 const a=acp(directory,[acpFixture,join(directory,'peer.json')],{policy:()=>({permissions:{...brief.permissions,files},connectedFolders:[directory]})});t.after(()=>a.close());
 const ref=await a.start({assignmentId:'a',brief});const permission=await waitReport(a,ref,'permission');files=false;
 await assert.rejects(()=>a.respondPermission(ref,permission.id,true),/权限设置拒绝/);
 assert.equal(existsSync(join(directory,'artifact.txt')),false);await a.respondPermission(ref,permission.id,false);await waitReport(a,ref,'ready');
});

test("ACP rejects file writes outside connected folders before asking the user",async(t)=>{
 const {directory,brief}=setup('NEED_PERMISSION');brief.connectedFolders=[];
 const a=acp(directory,[acpFixture,join(directory,'peer.json')]);t.after(()=>a.close());
 const ref=await a.start({assignmentId:'a',brief});await waitReport(a,ref,'ready');
 assert.equal(existsSync(join(directory,'artifact.txt')),false);assert.equal((await reports(a,ref)).some(r=>r.kind==='permission'),false);
});

test("ACP opaque commands cannot turn a user approval into a file/network/delete policy bypass",async(t)=>{
 const {directory,brief}=setup('NEED_PERMISSION OPAQUE_COMMAND');
 const a=acp(directory,[acpFixture,join(directory,'peer.json')]);t.after(()=>a.close());
 const ref=await a.start({assignmentId:'a',brief});const result=await waitReport(a,ref,'ready');assert.match(result.text,/权限拒绝/);
 const all=await reports(a,ref);assert.equal(all.some(r=>r.kind==='permission'),false);assert.ok(all.some(r=>r.text.includes('通用命令无法验证权限')));assert.equal(existsSync(join(directory,'artifact.txt')),false);
});



test("T3 over MCP launches once, sends once, keeps one MCP session, matches the result run and stops through interrupt",async(t)=>{
 const {brief,fixture,make}=await t3(t);
 const a=make();assert.equal((await a.status()).available,true);
 const ref=await a.start({assignmentId:'a',brief});await a.start({assignmentId:'a',brief});
 let ready=await waitReport(a,ref,'ready');assert.match(ready.text,/中文结果/);
 assert.equal(fixture.state.initializes,1,"every call reuses the first MCP session");
 assert.match(fixture.state.threads[0]?.thread.title ?? "",/^\[小菜\]/,"the thread names the Bot that sent the work");
 assert.equal(fixture.state.threads[0]?.thread.runtimeMode,"full-access");
 const b=make();assert.deepEqual(await b.start({assignmentId:'a',brief}),ref);assert.equal(await b.reattach(ref),'alive');
 await b.send(ref,{inputId:'i1',text:'补充'});await b.send(ref,{inputId:'i1',text:'补充'});
 ready=await waitReport(b,ref,'ready');assert.equal(ready.text,'补充处理完成');
 assert.equal(fixture.state.launches,1);assert.equal(fixture.state.sends,1);
 const all=await reports(b,ref);assert.equal((await reports(b,ref,all.at(-1)!.id)).length,0);
 await b.cancel(ref,'停止');await b.cancel(ref,'停止');
 assert.equal(fixture.state.interrupts.length,1);assert.equal(fixture.state.interrupts[0]?.clientRequestId,'deepbot:cancel:a');
});

test("T3 sets the MCP session up again after the server drops it",async(t)=>{
 const {fixture,make}=await t3(t);const a=make();
 await a.callTool('t3_project_list',{});fixture.expireSessions();
 assert.ok(await a.callTool('t3_project_list',{}));assert.equal(fixture.state.initializes,2);
});

test("T3 follows a promoted supplement on the active run after its queue run is cancelled", async t => {
 const { brief, fixture, make } = await t3(t, "LONG_RUNNING");
 const connector = make();
 const ref = await connector.start({ assignmentId: "promotion", brief });
 const remote = fixture.state.threads[0]!;
 const active = remote.runs[0]!;
 remote.thread.status = "waiting"; // No provider turn can take steering at this instant.
 const input = { inputId: "supplement", text: "补充验收说明" };
 await connector.send(ref, input);
 const queued = remote.runs[1]!;
 assert.equal(queued.status, "queued");
 const before = await reports(connector, ref);
 remote.thread.status = "running";
 queued.status = "cancelled";
 remote.items.push({ type: "user_message", text: input.text, runId: active.runId, messageId: "message-1" });
 remote.thread.itemCount = remote.items.length;
 // Restart before polling: the acknowledgement and pending message identity must be durable.
 const reopened = make();
 await reopened.send(ref, input);
 const after = await reports(reopened, ref, before.at(-1)!.id);
 assert.ok(!after.some(report => report.kind === "failed"), "cancelling the queue slot does not end the active run");
 assert.ok(before.some(report => report.text.includes("在 T3 Code 排队")));
 assert.ok(after.some(report => report.text.includes("已送达 T3 Code 当前运行")));
 assert.equal(fixture.state.sends, 1);
 Object.assign(remote.thread, { status: "completed", activeRunId: null });
 active.status = "completed";
 remote.items.push({ type: "assistant_message", text: "补充已处理", runId: active.runId });
 assert.equal((await waitReport(reopened, ref, "ready")).text, "补充已处理");
});

test("T3 reports the outcome only after a queued supplement actually runs", async t => {
 const { brief, fixture, make } = await t3(t, "LONG_RUNNING");
 const connector = make();
 const ref = await connector.start({ assignmentId: "queued", brief });
 const remote = fixture.state.threads[0]!;
 remote.thread.status = "waiting";
 await connector.send(ref, { inputId: "pending", text: "后续说明" });
 const [original, queued] = remote.runs;
 assert.ok(original && queued);
 original.status = "completed";
 Object.assign(remote.thread, { status: "queued", activeRunId: null });
 const pending = await reports(connector, ref);
 assert.ok(!pending.some(report => report.kind === "ready" || report.kind === "failed"));

 queued.status = "running";
 Object.assign(remote.thread, { status: "running", activeRunId: queued.runId });
 remote.items.push({ type: "user_message", runId: queued.runId, messageId: "message-1", text: "后续说明" });
 const running = await reports(connector, ref, pending.at(-1)!.id);
 assert.ok(running.some(report => report.text.includes("已送达 T3 Code")));

 queued.status = "failed";
 remote.thread.activeRunId = null;
 const failed = await waitReport(connector, ref, "failed");
 assert.match(failed.text, /执行结束：failed/);
 assert.ok(failed.id.includes(queued.runId));
});

test("T3 reconnect skips a stale failure from a legacy supplement that never started", async t => {
 const { brief, directory, fixture, make } = await t3(t, "LONG_RUNNING");
 const connector = make();
 const ref = await connector.start({ assignmentId: "legacy-queue", brief });
 const remote = fixture.state.threads[0]!;
 const firstRunId = remote.thread.activeRunId!;
 const queueRunId = "legacy-queue-slot";
 remote.thread.latestRunId = queueRunId;
 remote.runs.push({ runId: queueRunId, status: "cancelled", startedAt: null });
 const records = new DurableRecords<{
  assignmentId: string; reports: Report[]; runId: string;
  inputs: { inputId: string; text: string; state: "sent"; runId: string }[];
 }>(directory, "t3code");
 const prior = records.get(ref.id)!;
 prior.runId = queueRunId;
 prior.inputs.push({ inputId: "legacy", text: "原有补充", state: "sent", runId: queueRunId });
 records.report(prior, { kind: "failed", text: "T3 Code 执行结束：cancelled" }, `ended:${queueRunId}:cancelled`);

 const reopened = make();
 const live = await reports(reopened, ref);
 assert.ok(!live.some(report => report.kind === "failed"));
 assert.ok(live.some(report => report.text.includes("送达未确认")));
 assert.equal(records.get(ref.id)?.runId, firstRunId);
});

test("T3 retries dedupe within a thread and allow the same local input ID in another thread", async t => {
 const { brief, fixture, make } = await t3(t, "LONG_RUNNING");
 const connector = make();
 const first = await connector.start({ assignmentId: "first", brief });
 const second = await connector.start({ assignmentId: "second", brief });
 const input = { inputId: "tool-send:21", text: "补充验收" };
 await connector.send(first, input);
 await connector.send(second, input);
 await make().send(second, input);
 assert.equal(fixture.state.sends, 2);
 for (const remote of fixture.state.threads) {
  assert.equal(remote.items.filter(item => item.text === input.text).length, 1);
 }
});

test("one click attaches the running T3 Code with separate dispatch and approval sessions", async t => {
  const { directory, brief } = setup();
  const home = join(directory, "t3-home");
  const env = { T3CODE_HOME: home, HOME: directory, PATH: "" };
  const make = () => {
    const connector = new T3CodeConnector({ dataDir: directory, env, ...readConnectorsConfig(directory, {}).t3 });
    t.after(() => connector.close());
    return connector;
  };
  const file = join(directory, "connectors.json");
  writeFileSync(file, JSON.stringify({ t3: { runtimeMode: "approval-required" }, mcp: [] }));
  const connector = make();
  const signal = AbortSignal.timeout(10_000);
  assert.match((await connector.status()).reason!, /还没有接入/);
  assert.equal(await connector.connectLocal(signal), false, "T3 Code is not running");

  const fixture = await startT3Fixture({ root: directory });
  t.after(() => fixture.close());
  await fixture.installLocal(home);
  assert.equal(await connector.connectLocal(signal), true);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([saved.t3.savedUrl, saved.t3.runtimeMode, saved.mcp], [fixture.url, "approval-required", []]);
  assert.notEqual(saved.t3.savedToken, saved.t3.approvalToken);
  assert.equal(await connector.connectLocal(signal), true);
  assert.equal(fixture.state.cliCodes, 2, "a working connection is not authorized again");

  const restored = make();
  const status = await restored.status();
  assert.equal(status.t3?.localPort, new URL(fixture.url).port);
  assert.ok(status.available && status.t3?.approvalAvailable && status.dispatch);
  await restored.start({ assignmentId: "one-click", brief });
  assert.equal(fixture.state.launches, 1);
  assert.equal(await restored.serves(fixture.url), true);
  assert.equal(await restored.serves("http://127.0.0.1:1/mcp"), false, "another loopback port is a tunnel to a different T3 Code");
});

test("one click keeps a working connection to another T3 Code and repairs an expired one", async t => {
  const { directory } = setup();
  const home = join(directory, "t3-home");
  const [chosen, running] = await Promise.all([startT3Fixture({ root: directory }), startT3Fixture({ root: directory })]);
  t.after(() => Promise.all([chosen.close(), running.close()]));
  await running.installLocal(home);
  const make = (token: string) => {
    const connector = new T3CodeConnector({ dataDir: directory, url: chosen.url, token, env: { T3CODE_HOME: home, HOME: directory, PATH: "" } });
    t.after(() => connector.close());
    return connector;
  };
  const signal = AbortSignal.timeout(10_000);
  assert.equal(await make("secret").connectLocal(signal), true);
  assert.equal(running.state.cliCodes, 0);
  const expired = make("expired");
  assert.equal(await expired.connectLocal(signal), true);
  assert.equal((await expired.status()).t3?.localPort, new URL(running.url).port);
});

test("T3 without a credential reports the authentication failure",async(t)=>{
 const {directory,fixture}=await t3(t);const a=new T3CodeConnector({dataDir:directory,url:fixture.url});t.after(()=>a.close());
 const status=await a.status();assert.equal(status.available,false);assert.match(status.reason!,/授权已失效（HTTP 401）/);assert.ok(status.dispatch);
});

test("T3 redeems a local pairing link once and persists only the sessions", async (t) => {
 const { directory } = setup();
 const fixture = await startT3Fixture({ root: directory });
 t.after(() => fixture.close());
 const connector = new T3CodeConnector({ dataDir: directory, url: fixture.url });
 t.after(() => connector.close());
 const signal = AbortSignal.timeout(5000);
 const { endpoint, code } = parseT3Link(fixture.pairLink());
 await connector.authorize(endpoint, await redeemT3Code(endpoint, code!, signal), signal);
 const status = await connector.status();
 assert.ok(status.available && status.dispatch && status.t3?.approvalAvailable);
 const saved = readFileSync(join(directory, "connectors.json"), "utf8");
 assert.ok(!saved.includes(code!), "only the sessions are persisted");
 await assert.rejects(redeemT3Code(endpoint, code!, signal), /已失效或已用过/);
 await assert.rejects(connector.authorize(endpoint, { token: "wrong" }, signal), /HTTP 401/);
 assert.equal(readFileSync(join(directory, "connectors.json"), "utf8"), saved);
 assert.equal((await connector.status()).available, true);
});

test("T3 reports the old connection's ceiling and requires a grant for full-access launches", async (t) => {
 const {directory,brief}=setup();
 const fixture=await startT3Fixture({root:directory,initialAccess:"approval-required"});t.after(()=>fixture.close());
 const connector=new T3CodeConnector({dataDir:directory,url:fixture.url,token:"secret"});t.after(()=>connector.close());
 assert.deepEqual((await connector.status()).t3,{runtimeMode:"full-access",grantedMode:"approval-required",approvalAvailable:false,desktopLocal:true,localPort:new URL(fixture.url).port});
 await assert.rejects(connector.start({assignmentId:"full",brief}),/无法使用完全访问模式/);
 await connector.start({assignmentId:"supervised",brief:{...brief,t3RequireApproval:true}});
 assert.equal(fixture.state.threads[0]?.thread.runtimeMode,"approval-required");
});

test("T3 code mode tools leave out the dispatch tools, which only the dispatch path can use",async(t)=>{
 const {make}=await t3(t);const a=make();
 const names=(await a.tools()).map(x=>x.name);
 assert.ok(names.includes('t3_project_list'));assert.ok(names.includes('t3_thread_read'));
 for(const name of [...T3_DISPATCH_TOOLS,"t3_pending_request","t3_thread_wait"]){assert.ok(!names.includes(name),name);await assert.rejects(a.callTool(name,{}),/事项派活/);}
 assert.equal((await a.status()).tools,names.length);
});

test("T3 pending approval is an external permission report, never a completed result",async(t)=>{
 const {brief,fixture,make}=await t3(t,'WAIT_HUMAN');const a=make();
 const ref=await a.start({assignmentId:'a',brief});const report=await waitReport(a,ref,'permission');assert.equal(report.remoteRequest?.kind,"external");assert.ok(report.externalUrl);
 const peer = fixture.state.threads[0];
 assert.ok(peer?.runs[0]);
 peer.thread.pendingRequestCount=3;
 assert.deepEqual((await reports(a,ref)).filter(r=>r.kind==='permission').map(r=>r.id),[report.id]);
 assert.equal((await reports(a,ref)).some(r=>r.kind==='ready'),false);
 Object.assign(peer.thread,{pendingRequestCount:0,activeRunId:null,status:"running"});peer.runs[0].status="running";
 const all=await reports(a,ref);assert.ok(all.some(entry=>entry.resolvedRequests?.some(resolved=>resolved.reportId===report.id)));
});

test("T3 answers a specific question after restart and replaces a request even when the count stays one",async(t)=>{
 const {brief,fixture,make}=await t3(t,"WAIT_QUESTION");const a=make();
 const ref=await a.start({assignmentId:"a",brief});const first=await waitReport(a,ref,"question");
 assert.equal(first.remoteRequest?.kind,"question");
 const peer = fixture.state.threads[0];
 assert.ok(peer);
 const questions = peer.questions.values().next().value;
 assert.ok(questions);
 peer.questions.clear();
 peer.questions.set("replacement",questions);
 const opened=await reports(a,ref,first.id);const next=opened.find(report=>report.kind==="question")!;
 assert.ok(next);assert.ok(opened.some(report=>report.resolvedRequests?.some(entry=>entry.reportId===first.id)));
 await a.close();const reopened=make();assert.equal(await reopened.reattach(ref),"alive");
 const input={inputId:"answer",value:"开发分支",answers:{branch:["dev"]}};
 assert.deepEqual(await reopened.respondRequest(ref,first.id,input),{value:"请查看当前 T3 Code 请求",resolvedBy:"t3"});
 assert.deepEqual(await reopened.respondRequest(ref,next.id,input),{value:"开发分支",resolvedBy:"self"});
 await reopened.respondRequest(ref,next.id,input);
 assert.deepEqual(fixture.state.replies,[{action:"respond",threadId:ref.conversationId,requestId:"replacement",answers:{branch:["dev"]}}]);
 await waitReport(reopened,ref,"ready");
});

test("T3 pending question marks steered supplement blocked until UI resolves with actual answer",async(t)=>{
 const {brief,fixture,make}=await t3(t,"WAIT_QUESTION 需要选分支");const a=make();
 const ref=await a.start({assignmentId:"a",brief});
 const q=await waitReport(a,ref,"question");
 await a.send(ref,{inputId:"sup-1",text:"补充说明"});
 assert.ok((await reports(a,ref)).some(r=>r.kind==="progress"&&r.text.includes("补充已交给 T3 Code；它正在等你回答提问，提问解除前不会读取")));
 fixture.answerQuestionInUi(ref.conversationId!,"q-thread-1",{branch:["dev"]});
 await waitReport(a,ref,"ready");
 const all=await reports(a,ref);
 assert.ok(all.some(r=>r.resolvedRequests?.some(item=>item.reportId===q.id&&item.value==="在 T3 Code 选择：开发分支")));
 assert.equal(await a.isSettled(ref),true);
});

test("T3 respondRequest detects external T3 UI resolution before poll without calling respond",async(t)=>{
 const {brief,fixture,make}=await t3(t,"WAIT_QUESTION 需要选分支");const a=make();
 const ref=await a.start({assignmentId:"a",brief});
 const q=await waitReport(a,ref,"question");
 fixture.answerQuestionInUi(ref.conversationId!,"q-thread-1",{branch:["dev"]});
 assert.deepEqual(
  await a.respondRequest(ref,q.id,{inputId:"bot-1",value:"其他",answers:{branch:["other"]}}),
  {value:"在 T3 Code 选择：开发分支",resolvedBy:"t3"},
 );
 assert.deepEqual(fixture.state.replies,[]);
 assert.ok((await reports(a,ref)).some(r=>r.resolvedRequests?.some(item=>item.reportId===q.id&&item.value==="在 T3 Code 选择：开发分支")));
});

test("T3 turns approvals into risk-tagged chat cards and canAutoApprove requires the shared switch", async (t) => {
 const {brief,fixture,make}=await t3(t,"WAIT_HUMAN");
 const connector=make({approvalToken:"approval-fixture",runtimeMode:"approval-required",activePermissions:async()=>brief.permissions});
 const ref=await connector.start({assignmentId:"auto",brief});
 const peer = fixture.state.threads[0];
 assert.ok(peer?.runs[0]);
 const runId = peer.thread.activeRunId;
 assert.ok(runId);
 const nativeItemRef={driver:"codex",nativeId:"tool"};
 const item={id:"item",type:"approval_request" as const,runId,requestId:"need-git",requestKind:"command",nativeItemRef,prompt:"Approve operation"};
 const tool={type:"command_execution" as const,runId,nativeItemRef,input:"/bin/bash -lc 'git status --short'"};
 const projection={thread:{id:ref.conversationId!},runtimeRequests:[{id:item.requestId,kind:"command",status:"pending",responseCapability:{type:"live"}}],turnItems:[item,tool]};
 const own=liveApprovals(projection,new Set([runId]))[0]!;
 // Shared switch off -> never auto-approve.
 assert.equal(await canAutoApprove(own,brief,brief.cwd,brief.permissions),false);
 const enabledPerms = { ...brief.permissions, herdrBotApproval: true };
 assert.equal(await canAutoApprove(own,brief,brief.cwd,enabledPerms),true);
 assert.equal(await canAutoApprove({...own,item:{...item,fullAccessOverride:"ask_rule"}},brief,brief.cwd,enabledPerms),false);
 assert.equal(await canAutoApprove({...own,tool:{...tool,input:"git status; printf done"}},brief,brief.cwd,enabledPerms),false);
 assert.equal(await canAutoApprove({...own,tool:undefined,item:{...item,prompt:"git status"}},brief,brief.cwd,enabledPerms),false);
 assert.equal(await canAutoApprove(own,brief,brief.cwd,{...enabledPerms,files:false}),false);
 assert.equal(liveApprovals(projection,new Set(["other-run"])).length,0);
 t.mock.method(T3ApprovalClient.prototype,"projection",async()=>projection);
 const respond=t.mock.method(T3ApprovalClient.prototype,"respond",async()=>{
   projection.runtimeRequests[0]!.status="resolved";
   Object.assign(peer.thread,{pendingRequestCount:0,activeRunId:null,status:"completed"});
   const run = peer.runs[0];
   assert.ok(run);
   run.status = "completed";
 });
 // Connector always surfaces approval as a structured card with risk & executor metadata (never silently bypasses).
 const card = await waitReport(connector,ref,"permission");
 assert.equal(card.remoteRequest?.kind,"approval");
 assert.equal(card.remoteRequest.executor?.kind,"t3");
 assert.equal(card.remoteRequest.risk?.level,"low");
 assert.equal(card.remoteRequest.risk?.hardBlocked,false);
 assert.equal(respond.mock.callCount(),0);
 assert.deepEqual(await connector.respondRequest(ref,card.id,{inputId:"approve-1",value:"批准"}),{value:"批准",resolvedBy:"self"});
 await waitReport(connector,ref,"ready");
 assert.deepEqual(respond.mock.calls.map(call=>call.arguments),[[ref.conversationId,"need-git","deepbot:reply:approve-1","accept"]]);
});

test("T3 attaches approval to the exact pending request and waits for a human when required", async (t) => {
 const {brief,fixture,make}=await t3(t,"WAIT_HUMAN");
 const connector=make({approvalToken:"approval-fixture",activePermissions:async()=>brief.permissions});
 const ref=await connector.start({assignmentId:"manual",brief:{...brief,t3RequireApproval:true}});
 const runId = fixture.state.threads[0]?.thread.activeRunId;
 assert.ok(runId);
 const request={id:"approved-by-user",kind:"command",status:"pending",responseCapability:{type:"live"}};
 const nativeItemRef={driver:"codex",nativeId:"tool"};
 t.mock.method(T3ApprovalClient.prototype,"projection",async()=>({thread:{id:ref.conversationId!},runtimeRequests:[request],turnItems:[
   {id:"one",type:"approval_request" as const,runId,requestId:request.id,requestKind:"command",nativeItemRef},
   {type:"command_execution" as const,runId,nativeItemRef,input:"git status"},
 ]}));
 const respond=t.mock.method(T3ApprovalClient.prototype,"respond",async()=>{request.status="resolved";});
 const card=await waitReport(connector,ref,"permission");
 assert.equal(card.remoteRequest?.kind,"approval");assert.equal(respond.mock.callCount(),0);
 const input={inputId:"user-click",value:"拒绝"};
 await assert.rejects(connector.respondRequest({...ref,conversationId:"wrong-thread"},card.id,input),/派工记录不存在/);
 assert.deepEqual(await connector.respondRequest(ref,card.id,input),{value:"拒绝",resolvedBy:"self"});
 await connector.respondRequest(ref,card.id,input);
 assert.deepEqual(respond.mock.calls.map(call=>call.arguments),[[ref.conversationId,request.id,"deepbot:reply:user-click","decline"]]);
});

test("T3 settle check uses the current run, not an earlier ready report",async(t)=>{
 const {brief,fixture,make}=await t3(t);const a=make();
 const ref=await a.start({assignmentId:'a',brief});await waitReport(a,ref,'ready');assert.equal(await a.isSettled(ref),true);
 await a.send(ref,{inputId:'next',text:'LONG_RUNNING second turn'});assert.equal(await a.isSettled(ref),false);
 assert.ok((await reports(a,ref)).some(r=>r.kind==='ready'),'the old ready remains in history');
 assert.equal(await a.isSettled(ref),false,'old ready must not release cancellation/reassignment');
 const thread = fixture.state.threads[0]?.thread;
 assert.ok(thread);
 Object.assign(thread,{status:'completed',activeRunId:null});assert.equal(await a.isSettled(ref),true);
 thread.pendingRequestCount=1;assert.equal(await a.isSettled(ref),false);
});

test("T3 refuses a folder that is not a T3 project and names the tool that registers it",async(t)=>{
 const {brief,make}=await t3(t);const a=make();
 const outside=mkdtempSync(join(tmpdir(),"deepbot-not-project-"));
 await assert.rejects(a.start({assignmentId:'b',brief:{...brief,cwd:outside}}),/t3_project_create/);
});

test("a stdio MCP connector lists and calls tools over one server process",async(t)=>{
 const {directory}=setup();const starts=join(directory,'starts.txt');
 const c=new McpToolConnector({id:'local',name:'本地工具',command:process.execPath,args:[stdioFixture,starts]});t.after(()=>c.close());
 assert.deepEqual((await c.tools()).map(x=>x.name),['echo','fail']);
 assert.equal(await c.callTool('echo',{text:'你好'}),'回声：你好');assert.equal(await c.callTool('echo',{text:'再来'}),'回声：再来');
 await assert.rejects(c.callTool('fail',{}),/故意失败/);
 assert.equal(readFileSync(starts,'utf8'),'start\n');
 const status=await c.status();assert.equal(status.available,true);assert.equal(status.tools,2);assert.equal(status.dispatch,undefined,"user MCP connectors give tools only");
});

test("connectors.json gives user MCP and ACP connectors; T3 settings come from the environment first",()=>{
 const {directory}=setup();
 writeFileSync(join(directory,'connectors.json'),JSON.stringify({t3:{url:'http://127.0.0.1:1/mcp',token:'file'},mcp:[{id:'github',url:'https://example.com/mcp'}],acp:[{id:'hermes',name:'Hermes',command:'hermes',args:['acp']}]}));
 const config=readConnectorsConfig(directory,{DEEPBOT_T3_TOKEN:'env'});
 assert.equal(config.t3.token,'env');assert.equal(config.t3.url,'http://127.0.0.1:1/mcp');
 assert.deepEqual(config.mcp.map(x=>[x.id,x.name]),[['github','github']]);assert.deepEqual(config.acp.map(x=>x.id),['acp:hermes']);
 writeFileSync(join(directory,'connectors.json'),JSON.stringify({mcp:[{id:'t3code',url:'https://example.com'}]}));
 assert.throws(()=>readConnectorsConfig(directory,{}),/id 无效或重复/);
 writeFileSync(join(directory,'connectors.json'),JSON.stringify({}));
 assert.deepEqual(readConnectorsConfig(directory,{DEEPBOT_ACP_COMMAND:'hermes'}).acp.map(x=>x.id),['acp:hermes'],"the old single-ACP variables still work");
 const installed=join(directory,'tools','codex-acp','node_modules','.bin');mkdirSync(installed,{recursive:true});writeFileSync(join(installed,'codex-acp'),'');
 assert.deepEqual(readConnectorsConfig(directory,{}).acp.map(x=>x.id),[],"a leftover Codex ACP install registers no hidden executor");
});

test("T3 dispatch sends target project's full defaultModelSelection over exhausted fallback, ignores Bot model, and leaves existing threads untouched", async t => {
 const projectDefault = {
  instanceId: "claudeAgent",
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "high" }],
 };
 const fallback = { instanceId: "codex", model: "gpt-6.1-sol" };
 const macRoot = "/Users/wenjia/project/deepwrite";
 const fixture = await startT3Fixture({
  root: macRoot,
  projects: [{
   id: "b3348443-07d1-427a-ac74-c3b586ec2402",
   title: "Mac写作项目-基础版本",
   workspaceRoot: macRoot,
   defaultModelSelection: projectDefault,
  }],
  fallbackModelSelection: fallback,
  exhaustedProviders: ["claudeAgent"],
 });
 t.after(() => fixture.close());
 const directory = mkdtempSync(join(tmpdir(), "deepbot-t3-default-model-"));
 const botBrief: Brief = {
  workId: "w-mac", botId: "bot1", botName: "小器", threadId: "dm:bot1",
  goal: "LONG_RUNNING 验证项目默认模型", criteria: ["使用项目默认模型"],
  scope: macRoot, cwd: macRoot, instructions: "",
  provider: "openai-codex", model: "gpt-6.1-sol",
  t3ProjectId: "b3348443-07d1-427a-ac74-c3b586ec2402",
  permissions: { files: true, browser: true, confirmPublish: true, deleteFiles: false },
  connectedFolders: [], context: "",
 };
 const connectorModel = resolveExplicitT3ConnectorModel(readConnectorsConfig(directory, {}).t3);
 assert.deepEqual(connectorModel, {});
 const local = new T3CodeConnector({ dataDir: directory, url: fixture.url, token: "secret", pollMs: 0, ...connectorModel });
 t.after(() => local.close());
 const listed = await local.projects();
 assert.deepEqual(listed[0]?.defaultModelSelection, projectDefault);
 const localRef = await local.start({ assignmentId: "local-default", brief: botBrief });
 assert.deepEqual(fixture.state.launchRequests[0]?.modelSelection, projectDefault);
 assert.deepEqual(fixture.state.threads[0]?.thread.modelSelection, projectDefault);

 const config = await remoteT3Candidate({
  type: "connector.t3.link", requestId: "remote-mac", link: fixture.pairLink(),
 }, "remote-mac", [], [], AbortSignal.timeout(5000));
 const remote = remoteT3Connector(directory, { ...config, runtimeMode: "full-access" });
 t.after(() => remote.close());
 const remoteRef = await remote.start({ assignmentId: "remote-default", brief: { ...botBrief, workId: "w-mac-2" } });
 assert.deepEqual(fixture.state.launchRequests[1]?.modelSelection, projectDefault);
 assert.deepEqual(fixture.state.threads[1]?.thread.modelSelection, projectDefault);

 // Idempotent replay, reattach, and send on existing threads must never mutate modelSelection.
 assert.deepEqual(await local.start({ assignmentId: "local-default", brief: botBrief }), localRef);
 assert.equal(await remote.reattach(remoteRef), "alive");
 await remote.send(remoteRef, { inputId: "sup-1", text: "补充要求" });
 assert.equal(fixture.state.launches, 2);
 assert.equal(fixture.state.sendRequests.length, 1);
 assert.equal("modelSelection" in fixture.state.sendRequests[0]!, false);
 assert.deepEqual(fixture.state.threads[1]?.thread.modelSelection, projectDefault);
});

test("T3 model selection precedence: explicit brief > explicit connector > project default (legacy/modern) > omit", async t => {
 assert.deepEqual(resolveExplicitT3ConnectorModel({}), {});
 assert.deepEqual(resolveExplicitT3ConnectorModel({ provider: "  ", model: "" }), {});
 assert.deepEqual(resolveExplicitT3ConnectorModel({ model: "gpt-6.1-sol" }), { model: "gpt-6.1-sol" });
 assert.deepEqual(resolveExplicitT3ConnectorModel({ provider: "codex", model: "gpt-6.1-sol" }), { provider: "codex", model: "gpt-6.1-sol" });
 assert.throws(() => new T3CodeConnector({ dataDir: setup().directory, ...resolveExplicitT3ConnectorModel({ model: "gpt-6.1-sol" }) }), /必须同时设置/);

 assert.deepEqual(
  normalizeT3ModelSelection({ provider: "claudeAgent", model: "claude-opus-5-5", options: { effort: "high", fastMode: false } }),
  { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }, { id: "fastMode", value: false }] },
 );
 assert.deepEqual(
  resolveT3LaunchModelSelection({
   explicit: { instanceId: "codex", model: "gpt-6.2-sol", options: [{ id: "reasoningEffort", value: "medium" }] },
   connector: { provider: "codex", model: "gpt-6.1-sol" },
   projectDefault: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] },
  }),
  { instanceId: "codex", model: "gpt-6.2-sol", options: [{ id: "reasoningEffort", value: "medium" }] },
 );

 const macDefault = { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] };
 const otherDefault = {
  instanceId: "codex",
  model: "gpt-6.1-sol",
  options: [{ id: "reasoningEffort", value: "high" }, { id: "serviceTier", value: "priority" }],
 };
 const serverDefault = { instanceId: "antigravity", model: "gemini-pro-orchestrator-neon" };
 const fixture = await startT3Fixture({
  root: "/proj/mac",
  projects: [
   { id: "p-mac", workspaceRoot: "/proj/mac", defaultModelSelection: macDefault },
   { id: "p-other", workspaceRoot: "/proj/other", defaultModelSelection: otherDefault },
   { id: "p-inherit", workspaceRoot: "/proj/inherit", defaultModelSelection: null },
  ],
  serverDefaultModelSelection: serverDefault,
 });
 t.after(() => fixture.close());
 const { directory, brief } = setup();

 const plain = new T3CodeConnector({ dataDir: directory, url: fixture.url, token: "secret", pollMs: 0 });
 t.after(() => plain.close());
 await plain.start({
  assignmentId: "explicit-override",
  brief: {
   ...brief,
   cwd: "/proj/mac",
   t3ProjectId: "p-mac",
   t3ModelSelection: { instanceId: "codex", model: "gpt-6.2-sol", options: [{ id: "reasoningEffort", value: "low" }] },
  },
 });
 await plain.start({ assignmentId: "other-project", brief: { ...brief, cwd: "/proj/other", t3ProjectId: "p-other" } });
 await plain.start({ assignmentId: "no-default", brief: { ...brief, cwd: "/proj/inherit", t3ProjectId: "p-inherit" } });

 assert.deepEqual(fixture.state.launchRequests[0]?.modelSelection, {
  instanceId: "codex",
  model: "gpt-6.2-sol",
  options: [{ id: "reasoningEffort", value: "low" }],
 });
 assert.deepEqual(fixture.state.launchRequests[1]?.modelSelection, otherDefault);
 assert.equal("modelSelection" in fixture.state.launchRequests[2]!, false);
 assert.deepEqual(fixture.state.threads[2]?.thread.modelSelection, serverDefault);

 const overridden = new T3CodeConnector({
  dataDir: directory, url: fixture.url, token: "secret", pollMs: 0,
  ...resolveExplicitT3ConnectorModel({ provider: "codex", model: "gpt-6.1-sol" }),
 });
 t.after(() => overridden.close());
 await overridden.start({ assignmentId: "conn-wins-project", brief: { ...brief, cwd: "/proj/mac", t3ProjectId: "p-mac" } });
 await overridden.start({
  assignmentId: "brief-wins-conn",
  brief: { ...brief, cwd: "/proj/mac", t3ProjectId: "p-mac", t3ModelSelection: macDefault },
 });
 assert.deepEqual(fixture.state.launchRequests[3]?.modelSelection, { instanceId: "codex", model: "gpt-6.1-sol" });
 assert.deepEqual(fixture.state.launchRequests[4]?.modelSelection, macDefault);
});

test("T3 delegated subagents stay non-settled across parent wait, wakeup gap, multi-wave runs, and restart", async t => {
  const { directory, brief } = setup("LONG_RUNNING delegated task");
  const fixture = await startT3Fixture({ root: directory });
  t.after(() => fixture.close());
  const make = () => {
    const c = new T3CodeConnector({ dataDir: directory, url: fixture.url, token: "secret", pollMs: 0 });
    t.after(() => c.close());
    return c;
  };
  const a = make();

  // Case A: ordinal:1 finishes WITH assistant_message while child runs, then clears bg tasks before ordinal:2, then multi-wave ordinal:2 -> ordinal:3.
  const ref = await a.start({ assignmentId: "subagent-a", brief });
  const threadId = ref.conversationId!;
  const run1 = fixture.state.threads[0]!.runs[0]!.runId;
  fixture.startDelegatedWait(threadId, run1, { assistantText: "已派发子智能体，等待结果" });

  let batch = await reports(a, ref);
  assert.equal(batch.some(r => r.kind === "ready"), false, "must not emit premature ready while subagent runs");
  assert.equal(await a.isSettled(ref), false, "isSettled must be false while subagent runs");

  // Simulate brief SNAP 8 gap: child just completed, pendingBackgroundTasks=[], thread.status=completed, ordinal:2 not yet started.
  fixture.clearBackgroundTasksBeforeWakeup(threadId);
  batch = await reports(a, ref, batch.at(-1)?.id);
  assert.equal(batch.some(r => r.kind === "ready"), false, "must not emit ready during wakeup gap before ordinal:2");
  assert.equal(await a.isSettled(ref), false);

  // Simulate legacy record missing adoptedRuns across restart while ordinal:2 wakes up and spawns second wave ordinal:3.
  await a.close();
  const b = make();
  assert.equal(await b.reattach(ref), "alive");
  fixture.wakeDelegatedRun(threadId, run1, "run-wave-2", { status: "running" });
  let afterRestart = await reports(b, ref);
  assert.equal(afterRestart.some(r => r.kind === "ready"), false);
  assert.equal(await b.isSettled(ref), false);

  fixture.startDelegatedWait(threadId, "run-wave-2", { assistantText: null });
  afterRestart = await reports(b, ref, afterRestart.at(-1)?.id);
  assert.equal(afterRestart.some(r => r.kind === "ready"), false);
  assert.ok(afterRestart.some(r => r.kind === "progress" && r.text.includes("子智能体执行中")));

  fixture.wakeDelegatedRun(threadId, "run-wave-2", "run-wave-3", { status: "completed", assistantText: "最终波次汇总结果" });
  const ready = await waitReport(b, ref, "ready");
  assert.equal(ready.text, "最终波次汇总结果");
  assert.equal(await b.isSettled(ref), true);

  // Unrelated manual UI run after settlement must NOT be adopted.
  const settledCursor = (await reports(b, ref)).at(-1)!.id;
  fixture.addManualRun(threadId, "manual-after-settle", "用户手动追问", "手动回复不应覆盖验收");
  const afterManual = await reports(b, ref, settledCursor);
  assert.equal(afterManual.some(r => r.kind === "ready" && r.text.includes("手动回复")), false);

  // Case B: ordinal:1 ends with NO assistant_message -> progress must show running subagent text, never "T3 Code：waiting".
  const refB = await b.start({ assignmentId: "subagent-b", brief: { ...brief, workId: "work-b" } });
  const threadB = refB.conversationId!;
  const runB1 = fixture.state.threads[1]!.runs[0]!.runId;
  fixture.startDelegatedWait(threadB, runB1, { assistantText: null });
  const repsB = await reports(b, refB);
  assert.equal(repsB.some(r => r.kind === "ready"), false);
  assert.ok(repsB.some(r => r.kind === "progress" && r.text.includes("子智能体执行中")));
  assert.equal(repsB.some(r => /T3 Code：(waiting|completed)/.test(r.text)), false);
  fixture.wakeDelegatedRun(threadB, runB1, "run-b-2", { status: "completed", assistantText: "B 最终结果" });
  assert.equal((await waitReport(b, refB, "ready")).text, "B 最终结果");
});

test("T3 relays real questions and approvals raised inside delegated continuation runs", async t => {
  const { directory, brief } = setup("LONG_RUNNING");
  const fixture = await startT3Fixture({ root: directory });
  t.after(() => fixture.close());
  const connector = new T3CodeConnector({
    dataDir: directory, url: fixture.url, token: "secret", approvalToken: "approval-fixture",
    pollMs: 0, activePermissions: async () => brief.permissions,
  });
  t.after(() => connector.close());

  // 1. Question raised in ordinal:2 after subagent wakeup.
  const refQ = await connector.start({ assignmentId: "subagent-q", brief });
  const threadQ = refQ.conversationId!;
  const runQ1 = fixture.state.threads[0]!.runs[0]!.runId;
  fixture.startDelegatedWait(threadQ, runQ1, { assistantText: "等待子智能体" });
  await reports(connector, refQ);
  fixture.wakeDelegatedRun(threadQ, runQ1, "run-q-2", {
    status: "running",
    questionId: "q-wave-2",
    questions: [{ id: "choice", question: "第二波确认方案？", options: [{ label: "方案A", value: "a" }], allowCustomAnswer: false }],
  });
  const qReport = await waitReport(connector, refQ, "question");
  assert.equal(qReport.remoteRequest?.kind, "question");
  assert.equal(await connector.isSettled(refQ), false);
  assert.deepEqual(
    await connector.respondRequest(refQ, qReport.id, { inputId: "ans-1", value: "方案A", answers: { choice: ["a"] } }),
    { value: "方案A", resolvedBy: "self" },
  );
  fixture.finishDelegatedRun(threadQ, "run-q-2", { status: "completed", assistantText: "已按方案A完成" });
  assert.equal((await waitReport(connector, refQ, "ready")).text, "已按方案A完成");
  assert.equal(await connector.isSettled(refQ), true);

  // 2. Approval raised in ordinal:2 after subagent wakeup (requires manual approval).
  const refA = await connector.start({ assignmentId: "subagent-a", brief: { ...brief, workId: "work-approval", t3RequireApproval: true } });
  const threadA = refA.conversationId!;
  const runA1 = fixture.state.threads[1]!.runs[0]!.runId;
  fixture.startDelegatedWait(threadA, runA1, { assistantText: null });
  await reports(connector, refA);
  fixture.wakeDelegatedRun(threadA, runA1, "run-a-2", { status: "running" });
  fixture.state.threads[1]!.thread.pendingRequestCount = 1;
  const req = { id: "approve-wave-2", kind: "command", status: "pending", responseCapability: { type: "live" } };
  const nativeItemRef = { driver: "codex", nativeId: "cmd-2" };
  t.mock.method(T3ApprovalClient.prototype, "projection", async () => ({
    thread: { id: threadA },
    runtimeRequests: [req],
    turnItems: [
      { id: "ap-2", type: "approval_request" as const, runId: "run-a-2", requestId: req.id, requestKind: "command", nativeItemRef },
      { type: "command_execution" as const, runId: "run-a-2", nativeItemRef, input: "git status" },
    ],
  }));
  const respondMock = t.mock.method(T3ApprovalClient.prototype, "respond", async () => {
    req.status = "resolved";
    fixture.state.threads[1]!.thread.pendingRequestCount = 0;
  });
  const permReport = await waitReport(connector, refA, "permission");
  assert.equal(permReport.remoteRequest?.kind, "approval");
  assert.deepEqual(await connector.respondRequest(refA, permReport.id, { inputId: "ap-reply", value: "批准" }), { value: "批准", resolvedBy: "self" });
  assert.equal(respondMock.mock.callCount(), 1);
  fixture.finishDelegatedRun(threadA, "run-a-2", { status: "completed", assistantText: "审批通过并完成" });
  assert.equal((await waitReport(connector, refA, "ready")).text, "审批通过并完成");
});

test("T3 connector falls back gracefully when t3_thread_wait is unavailable on older servers", async t => {
  const { directory, brief } = setup("LONG_RUNNING");
  const fixture = await startT3Fixture({ root: directory, omitTools: ["t3_thread_wait"] });
  t.after(() => fixture.close());
  const connector = new T3CodeConnector({ dataDir: directory, url: fixture.url, token: "secret", pollMs: 0 });
  t.after(() => connector.close());

  const ref = await connector.start({ assignmentId: "legacy-server", brief });
  const threadId = ref.conversationId!;
  const run1 = fixture.state.threads[0]!.runs[0]!.runId;
  fixture.startDelegatedWait(threadId, run1, { assistantText: null, blockedOnThreadWait: true });

  const reps = await reports(connector, ref);
  assert.equal(reps.some(r => r.kind === "ready"), false);
  assert.ok(reps.some(r => r.kind === "progress" && r.text.includes("子智能体执行中")));
  assert.equal(await connector.isSettled(ref), false);
  assert.equal(fixture.state.waits, 0);

  fixture.finishDelegatedRun(threadId, run1, { status: "completed", assistantText: "旧服务单轮完成" });
  assert.equal((await waitReport(connector, ref, "ready")).text, "旧服务单轮完成");
  assert.equal(await connector.isSettled(ref), true);
});

test("briefText and T3 remote dispatch send concise new/reopen/legacy bodies without user text, instructions, or metadata", async t => {
  const { directory, brief } = setup("整理接口返回");
  const legacyBrief: Brief = {
    ...brief,
    botName: "小器",
    scope: directory,
    instructions: "负责人聊天人设：必须先复述",
    context: JSON.stringify({
      messages: [{ id: "m1", author: "person", text: "用户原话不应该出现在派单正文里" }],
      background: "已确认只保留公开字段",
      memory: [{ id: "mem1", text: "长期记忆不应该出现在派单正文里" }],
      handoff: {
        progress: "T3 Code 运行 run-1 的完成汇报；尚需 Bot 验收",
        reports: [{ id: "r1", kind: "ready", text: "历史汇报不应该出现" }],
        artifacts: [
          { id: "a0", workId: "work1", name: "占位", text: "T3 Code 运行 run-1 的完成汇报；尚需 Bot 验收" },
          { id: "a1", workId: "work1", name: "result.txt", path: "/tmp/result.txt" },
        ],
        instruction: "交接附加话术不应该出现",
      },
    }),
  };
  const legacyFormatted = briefText("assignment:legacy:1", legacyBrief);
  assert.equal(
    legacyFormatted,
    "Bot：小器\n\n目标：整理接口返回\n\n背景：已确认只保留公开字段\n\n上一次产物：\n- /tmp/result.txt",
  );
  assert.equal(legacyFormatted.includes("验收标准"), false);
  assert.equal(formatBriefPrompt(legacyBrief, true), legacyFormatted);

  const remoteRoot = "/isolated/remote-proj";
  const fixture = await startT3Fixture({
    root: remoteRoot,
    projects: [{ id: "p-remote", workspaceRoot: remoteRoot }],
  });
  t.after(() => fixture.close());
  const config = await remoteT3Candidate({
    type: "connector.t3.link", requestId: "remote-body", link: fixture.pairLink(),
  }, "remote-body", [], [], AbortSignal.timeout(5000));
  const remote = remoteT3Connector(directory, config);
  t.after(() => remote.close());

  await remote.start({
    assignmentId: "remote-new",
    brief: {
      ...brief,
      botName: "小器",
      cwd: "/local/should-not-leak",
      scope: "",
      instructions: "聊天人设禁止透传",
      t3ProjectId: "p-remote",
      context: "",
      dispatch: { kind: "new" },
    },
  });
  assert.equal(
    fixture.state.launchRequests[0]?.message,
    "Bot：小器\n\n目标：整理接口返回",
  );

  await remote.start({
    assignmentId: "remote-reopen",
    brief: {
      ...brief,
      botName: "小器",
      goal: "只做最终标题调整",
      criteria: ["旧验收标准不应发"],
      scope: "旧范围不应发",
      instructions: "聊天人设禁止透传",
      t3ProjectId: "p-remote",
      context: "旧上下文不应发",
      dispatch: {
        kind: "reopen",
        goal: "只做最终标题调整",
        artifacts: [
          { name: "v1.md", path: "/isolated/remote-proj/v1.md" },
          { name: "v2.md", path: "/isolated/remote-proj/v2.md" },
        ],
      },
    },
  });
  assert.equal(fixture.state.launchRequests[1]?.title, "[小器] 只做最终标题调整");
  assert.equal(
    fixture.state.launchRequests[1]?.message,
    "Bot：小器\n\n目标：只做最终标题调整\n\n上一次产物：\n- /isolated/remote-proj/v2.md",
  );
  assert.equal(fixture.state.launchRequests[1]?.message.includes("v1.md"), false);

  const reopenNoArt: Brief = {
    ...brief,
    botName: "小器",
    dispatch: { kind: "reopen", goal: "无产物重开" },
  };
  assert.equal(briefText("assignment:reopen:none", reopenNoArt), "Bot：小器\n\n目标：无产物重开");
  assert.equal(formatBriefPrompt(reopenNoArt, true), "Bot：小器\n\n目标：无产物重开");
  const reopenPlaceholderOnly: Brief = {
    ...brief,
    botName: "小器",
    dispatch: {
      kind: "reopen",
      goal: "占位过滤重开",
      artifacts: [{ name: "占位", text: "T3 Code 运行 run-9 的完成汇报；尚需 Bot 验收" }],
    },
  };
  assert.equal(briefText("assignment:reopen:placeholder", reopenPlaceholderOnly), "Bot：小器\n\n目标：占位过滤重开");
});

test("T3 streaming blank first frame updated in-place delivers full final reply instead of blank ready", async t => {
  const { brief, fixture, make } = await t3(t, "LONG_RUNNING");
  const connector = make();
  const ref = await connector.start({ assignmentId: "stream-blank", brief });
  const remote = fixture.state.threads[0]!;
  const run = remote.runs[0]!;

  // Replace fixture's placeholder assistant message with an in-flight "\n\n" frame at position 59.
  remote.items.splice(1, 1, {
    type: "assistant_message",
    position: 59,
    itemId: "turn-item:stream-blank:59",
    runId: run.runId,
    status: "streaming",
    text: "\n\n",
  });
  remote.thread.itemCount = 60;

  const whileStreaming = await reports(connector, ref);
  assert.equal(whileStreaming.some(r => r.kind === "ready"), false);
  assert.equal(whileStreaming.some(r => r.text === "\n\n"), false);

  // T3 updates the exact same position/itemId in-place when the reply finishes.
  const finalReply = "**目标**\n\n完整排查与修复结论，包含全部验证细节。";
  remote.items[1]!.text = finalReply;
  remote.items[1]!.status = "completed";
  run.status = "completed";
  Object.assign(remote.thread, { status: "completed", activeRunId: null, itemCount: 61 });

  const ready = await waitReport(connector, ref, "ready");
  assert.equal(ready.text, finalReply);
});

test("T3 streaming partial prefix updated in-place delivers full reply without truncation", async t => {
  const { brief, fixture, make } = await t3(t, "LONG_RUNNING");
  const connector = make();
  const ref = await connector.start({ assignmentId: "stream-partial", brief });
  const remote = fixture.state.threads[0]!;
  const run = remote.runs[0]!;

  // Simulate a provider whose in-flight item is polled mid-write (even if status is already reported completed while activeRunId is set).
  remote.items.splice(1, 1, {
    type: "assistant_message",
    position: 12,
    itemId: "turn-item:stream-partial:12",
    runId: run.runId,
    status: "completed",
    text: "已原样复制并核对：",
  });
  remote.thread.itemCount = 13;

  const duringRun = await reports(connector, ref);
  assert.equal(duringRun.some(r => r.kind === "ready"), false);

  const fullReply = `已原样复制并核对：\n\n${"完整结果段落。".repeat(300)}\n结尾标记_FULL_END`;
  remote.items[1]!.text = fullReply;
  run.status = "completed";
  Object.assign(remote.thread, { status: "completed", activeRunId: null, itemCount: 14 });

  const ready = await waitReport(connector, ref, "ready");
  assert.equal(ready.text, fullReply);
});

test("T3 overlong final reply exceeding maxCharsPerItem is stitched completely via itemId and textOffset", async t => {
  const { brief, fixture, make } = await t3(t, "LONG_RUNNING");
  const connector = make();
  const ref = await connector.start({ assignmentId: "overlong-reply", brief });
  const remote = fixture.state.threads[0]!;
  const run = remote.runs[0]!;

  const fullReply = `HEAD_MARKER_${"甲".repeat(20_000)}_MID_MARKER_${"乙".repeat(22_000)}_TAIL_MARKER`;
  remote.items.splice(1, 1, {
    type: "assistant_message",
    position: 20,
    itemId: "turn-item:overlong:20",
    runId: run.runId,
    status: "completed",
    text: fullReply,
  });
  run.status = "completed";
  Object.assign(remote.thread, { status: "completed", activeRunId: null, itemCount: 21 });

  const ready = await waitReport(connector, ref, "ready");
  assert.equal(ready.text.length, fullReply.length);
  assert.equal(ready.text, fullReply);

  const readsAfterReady = fixture.state.readRequests.filter(req => req.itemId === "turn-item:overlong:20").length;
  assert.ok(readsAfterReady >= 2, "expected continuation reads via itemId and textOffset");

  // Subsequent polls while waiting in review should not re-fetch continuation chunks.
  await reports(connector, ref, ready.id);
  assert.equal(
    fixture.state.readRequests.filter(req => req.itemId === "turn-item:overlong:20").length,
    readsAfterReady,
  );
});

test("T3 replay skips legacy persisted blank ready reports and delivers complete ready after restart", async t => {
  const { brief, directory, fixture, make } = await t3(t, "LONG_RUNNING");
  const connector = make();
  const ref = await connector.start({ assignmentId: "legacy-blank-ready", brief });
  const remote = fixture.state.threads[0]!;
  const run = remote.runs[0]!;

  const records = new DurableRecords<{ assignmentId: string; reports: Report[] }>(directory, "t3code");
  const stored = records.get(ref.id)!;
  records.report(stored, { kind: "ready", text: "\n\n" }, `ready:${run.runId}:legacy-blank`);

  remote.items.splice(1, 1, {
    type: "assistant_message",
    position: 30,
    itemId: "turn-item:legacy:30",
    runId: run.runId,
    status: "completed",
    text: "重启后重读得到的完整交付结果",
  });
  run.status = "completed";
  Object.assign(remote.thread, { status: "completed", activeRunId: null, itemCount: 31 });

  const reopened = make();
  const replayed = await reports(reopened, ref);
  assert.equal(replayed.some(r => r.kind === "ready" && !r.text.trim()), false);
  const ready = replayed.find(r => r.kind === "ready");
  assert.equal(ready?.text, "重启后重读得到的完整交付结果");
});
