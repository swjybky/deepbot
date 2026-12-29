import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readdir, readFile, writeFile, rm, realpath, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AssistantMessage, Message as ModelMessage, Model, Api, TranscriptContext, StreamOptions, ToolCall } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DeepBotApp } from "../src/runtime/app.ts";
import { isAgentMessage } from "../src/wire.ts";
import { executeWorkSend, formatWorkReceipt } from "../src/bot/tools.ts";
import { ctx } from "../src/runtime/conversation-values.ts";
import { fingerprint, LedgerDoc, MessageArchivePageDoc, messageArchiveKey } from "../src/work/ledger.ts";
import { readConnectorsConfig, readRemoteT3Settings, stageConnectorDeletion, writeRemoteT3Settings } from "../src/connectors/config.ts";
import { ACPConnector } from "../src/connectors/acp.ts";
import { DurableRecords } from "../src/connectors/support.ts";
import { T3CodeConnector } from "../src/connectors/t3code.ts";
import { briefText, DispatchInputUnconfirmed, type Connector, type DispatchInput, type DispatchPort } from "../src/connectors/port.ts";
import { formatBriefPrompt } from "../src/bot/self.ts";
import { CHAT_RECENT_WINDOW, type AgentMessage, type Brief, type ConnectorStatus, type DispatchCapabilities, type Message, type Report, type SessionRef } from "../src/protocol.ts";
import { startManagedMcpFixture } from "../test/fixtures/managed-mcp.ts";
import { startT3Fixture } from "../test/fixtures/t3-mcp.mjs";
import { fakeHerdr } from "../test/fixtures/herdr-core.ts";
import { HerdrConnector } from "../src/connectors/herdr.ts";
import { resolveLaunch } from "../src/connectors/herdr-agents.ts";
import { guestPrincipal, projectShareHistory } from "../src/multihost/share-access.ts";
import { evaluateApprovalPolicy } from "../src/policy/approval-policy.ts";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function eventually(check: () => unknown | Promise<unknown>, label: string, timeout = 7000) {
 const deadline = Date.now() + timeout; let error: unknown;
 while (Date.now() < deadline) { try { if (await check()) return; } catch (e) { error=e; } await sleep(15); }
 throw new Error(`Timeout: ${label}${error ? ` (${String(error)})` : ""}`);
}
const content = (m: ModelMessage | undefined) => !m ? "" : typeof m.content === "string" ? m.content : m.content.filter(x=>x.type==="text").map(x=>x.text).join("");
const activeStateSection = (messages: ModelMessage[]) => {
 let value = "";
 for (const m of messages) {
  if (m.role === "system" && m.sections && "deepbot_state" in m.sections) {
   value = m.sections.deepbot_state ?? "";
  }
 }
 return value;
};
const isWorkerRequest = (messages: ModelMessage[]) =>
  messages.some((m) => (m.role as string) === "system" && JSON.stringify(m).includes("你是 DeepBot 的后台分身 self"));
const text = (value: string): AssistantMessage["content"] => [{type:"text",text:value}];
const call = (name: string, args: ToolCall["arguments"] = {}): AssistantMessage["content"] => [{type:"toolCall",id:`call-${Math.random().toString(36).slice(2)}`,name,arguments:args}];
type ScriptResult = AssistantMessage["content"] | { content: AssistantMessage["content"]; stopReason?: "stop" | "length" | "toolUse" };
type Script = (messages: ModelMessage[], signal?: AbortSignal) => ScriptResult | Promise<ScriptResult>;
function mockModels(script: Script = messages => {
 const last = messages.filter(m=>m.role!=="system").at(-1), prompt = content(messages.filter(m=>m.role==="user").at(-1));
 if(last?.role==="toolResult") return call("pass");
 if(prompt.includes("派活结构化汇报")) return call("pass");
 if(isWorkerRequest(messages)) return text("执行已完成，待负责人验收");
 return text(`收到：${prompt.split("\n\n当前事项看板")[0]}`);
}, vision = false) {
 const requests: ModelMessage[][] = [];
 /** What each request was sent with: the resolved model, its messages (instructions are a system message) and the reasoning option. */
 const calls: { model: Model<Api>; reasoning?: unknown; messages: ModelMessage[] }[] = [];
 const model: Model<Api> = { id:"test-model",name:"Deterministic test model",api:"test",provider:"test",baseUrl:"http://test.invalid",reasoning:false,input:vision ? ["text", "image"] : ["text"],contextWindow:128000,maxTokens:1000,cost:{input:0,output:0,cacheRead:0,cacheWrite:0} };
 const stream = (_model: Model<Api>, context: TranscriptContext, options?: StreamOptions) => {
  const events = new AssistantMessageEventStream(); const messages = structuredClone(context.messages);requests.push(messages);
  calls.push({ model: _model, reasoning: (options as { reasoning?: unknown } | undefined)?.reasoning, messages });
  const result: AssistantMessage = { role:"assistant",content:[],api:"test",provider:"test",model:"test-model",stopReason:"stop",timestamp:Date.now(),usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}} };
  queueMicrotask(async()=>{
   events.push({type:"start",partial:result});
   try { const out = await script(messages,options?.signal); const reply = Array.isArray(out) ? { content: out } : out; result.content = reply.content; if(options?.signal?.aborted) throw new Error("aborted"); const reason = reply.stopReason ?? (result.content.some(c=>c.type==="toolCall")?"toolUse":"stop"); result.stopReason=reason; events.push({type:"done",reason,message:result}); }
   catch(e) { result.stopReason=options?.signal?.aborted?"aborted":"error";result.errorMessage=String(e);events.push({type:"error",reason:result.stopReason,error:result}); }
  });
  return events;
 };
 const models=createModels();
 models.setProvider(createProvider({
  id:"test", models:[model], api:{stream,streamSimple:stream},
  auth:{apiKey:{name:"test",login:async()=>({type:"api_key",key:"test"}),resolve:async()=>({auth:{apiKey:"test"}})}}
 }));
 return { models, requests, calls };
}
/** A dispatch connector that records what DeepBot asks of it. */
class FixtureConnector implements Connector, DispatchPort {
 readonly id: string; readonly name: string; readonly dispatch=this; records = new Map<string,{brief:Brief;reports:Report[];cancelled:boolean;inputs:DispatchInput[]}>(); starts=0;
 constructor(id="fixture",name=id){this.id=id;this.name=name;}
 capabilities():DispatchCapabilities{return{steer:true,cancel:true,reattach:true,permissionRelay:true,stream:true};}
 async available():Promise<{available:boolean;reason?:string}>{return{available:true};}
 async status():Promise<ConnectorStatus>{return{id:this.id,name:this.name,transport:"acp",builtin:false,description:"",...(await this.available()),dispatch:this.capabilities()};}
 async start(input:{assignmentId:string;brief:Brief}):Promise<SessionRef>{if(!this.records.has(input.assignmentId)){this.starts++;this.records.set(input.assignmentId,{brief:input.brief,reports:[],cancelled:false,inputs:[]});}return{assignee:this.id,id:input.assignmentId};}
 async send(ref:SessionRef,input:DispatchInput){const r=this.records.get(ref.id)!;if(!r.inputs.some(i=>i.inputId===input.inputId))r.inputs.push(input);}
 async cancel(ref:SessionRef){const r=this.records.get(ref.id);if(r)r.cancelled=true;}
 async reattach(ref:SessionRef):Promise<"alive"|"lost">{return this.records.has(ref.id)?"alive":"lost";}
 async *events(ref:SessionRef,cursor?:string){const reports=this.records.get(ref.id)?.reports??[];const i=cursor?reports.findIndex(r=>r.id===cursor):-1;yield*reports.slice(i+1);}
}
async function fixture(options:{partitioned?:boolean;script?:Script;connectors?:Connector[];persistent?:boolean;debounceMs?:number;vision?:boolean;openArtifact?:Parameters<typeof DeepBotApp.open>[0]["openArtifact"]}={}) {
 const dataDir=await mkdtemp(join(tmpdir(),"deepbot-runtime-test-"));const mock=mockModels(options.script, options.vision);const events:AgentMessage[]=[];
 const open=()=>DeepBotApp.open({dataDir,...(options.partitioned === false ? {partitioned:false} : {}),...mock,provider:"test",modelId:"test-model",tickMs:20,debounceMs:options.debounceMs??10,...(options.persistent?{}:{storage:new MemoryStorage()}),...(options.connectors?{connectors:options.connectors}:{}),...(options.openArtifact?{openArtifact:options.openArtifact}:{}),emit:e=>events.push(e)});
 const app=await open();await app.command({type:"settings.update",requestId:"folders",settings:{connectedFolders:[dataDir]}});
 return {app,dataDir,mock,events,open,cleanup:async()=>{await app.close();await rm(dataDir,{recursive:true,force:true});}};
}
const send=(app:DeepBotApp,id:string,value:string,botId="xiaocai")=>app.command({type:"message.send",requestId:id,botId,threadId:`dm:${botId}`,text:value});
const openWork=(app:DeepBotApp,key:string,assignee="fixture")=>app.createWork("xiaocai",{title:key,goal:key,criteria:["提供实际结果"],assignee},key);
async function connectorCommand(app: DeepBotApp, events: AgentMessage[], cmd: Record<string, unknown> & { requestId: string }) {
 const from = events.length;
 const result = () => events.slice(from).find(event => (event.type === "ack" || event.type === "error") && event.requestId === cmd.requestId);
 await app.command(cmd);
 await eventually(result, cmd.requestId);
 return result()!;
}

test("foreground tool limit upgrades legacy 8 once, preserves custom values and survives restart", async () => {
 const f = await fixture({ persistent: true, partitioned: false });
 let app = f.app;
 const restart = async () => {
  await app.close();
  app = await f.open();
  return (await app.ledger()).data.settings.foregroundMaxTurns;
 };
 const legacy = async (value: number) => {
  const root = app["root"];
  await root.commit(async tx => {
   const l = await tx.doc(LedgerDoc, root.id);
   delete l.foregroundTurnDefaultUpgraded;
   l.data.settings.foregroundMaxTurns = value;
  }, ctx);
 };
 try {
  assert.equal((await app.ledger()).data.settings.foregroundMaxTurns, 24);
  await legacy(17);
  assert.equal(await restart(), 17);
  await legacy(8);
  assert.equal(await restart(), 24);
  for (const value of [0, 1.5, 33]) {
   await assert.rejects(app.command({
    type: "settings.update", requestId: `invalid-turns-${value}`, settings: { foregroundMaxTurns: value },
   }), /foregroundMaxTurns 超出范围/);
  }
  assert.equal((await app.ledger()).data.settings.foregroundMaxTurns, 24);
  await app.command({ type: "settings.update", requestId: "choose-eight", settings: { foregroundMaxTurns: 8 } });
  assert.equal(await restart(), 8);
 } finally {
  await app.close();
  await rm(f.dataDir, { recursive: true, force: true });
 }
});

test("a foreground run keeps its tool limit while the next run takes the saved limit", async () => {
 const release = Promise.withResolvers<void>();
 const counts = { first: 0, next: 0, background: 0 };
 const f = await fixture({ script: async messages => {
  const prompt = content(messages.findLast(m => m.role === "user"));
  if (isWorkerRequest(messages)) {
   return ++counts.background <= 10 ? call("report_progress", { text: "后台验证进行中" }) : text("后台超过八轮");
  }
  if (prompt.includes("派活结构化汇报")) return call("pass");
  if (prompt.includes("第一项前台验证")) {
   if (++counts.first === 1) {
    await release.promise;
   }
   return counts.first <= 10 ? call("say", { text: `第一项工具结果 ${counts.first}` }) : text("前台超过八轮");
  }
  if (prompt.includes("第二项前台验证")) {
   ++counts.next;
   return call("say", { text: `第二项工具结果 ${counts.next}` });
  }
  return call("pass");
 } });
 const { app } = f;
 try {
  await app.command({ type: "bot.upsert", requestId: "bot-concurrency", bot: { id: "xiaocai", name: "小菜", maxConcurrent: 2 } });
  await send(app, "turns-first", "第一项前台验证");
  await eventually(() => counts.first === 1, "first model request paused");
  await app.command({ type: "settings.update", requestId: "save-turns", settings: { foregroundMaxTurns: 8 } });
  release.resolve();
  const snapshot = async () => (await app.ledger()).data;
  await eventually(async () => (await snapshot()).messages.some(m => m.text === "前台超过八轮"), "first run finished ten tool rounds");
  assert.equal(counts.first, 11);
  await send(app, "turns-next", "第二项前台验证");
  await eventually(async () => (await snapshot()).errors["dm:xiaocai"] === "turn_limit: 8 turns", "next run capped at eight");
  await eventually(() => counts.background === 11, "background continuation exceeds the foreground cap");
  const state = await snapshot();
  assert.equal(counts.next, 8);
  assert.equal(state.bots[0]?.maxConcurrent, 2);
  assert.equal(state.settings.foregroundMaxTurns, 8);
  assert.equal(state.messages.filter(m => m.text.startsWith("第二项工具结果")).length, 8);
  assert.equal(state.assignments.filter(a => a.assignee === "self").length, 1);
 } finally {
  release.resolve();
  await f.cleanup();
 }
});

test("invalid connected folders report targeted Chinese errors and preserve the existing settings", async () => {
 const f = await fixture();
 try {
  const missing = join(f.dataDir, "missing");
  const file = join(f.dataDir, "file.txt");
  await writeFile(file, "not a directory");
  await assert.rejects(f.app.command({
   type: "settings.update", requestId: "missing-folder", settings: { connectedFolders: [missing] },
  }), { message: `文件夹不存在：${missing}` });
  await assert.rejects(f.app.command({
   type: "settings.update", requestId: "file-as-folder", settings: { connectedFolders: [file] },
  }), { message: "连接路径必须是文件夹" });
  assert.deepEqual((await f.app.ledger()).data.settings.connectedFolders, [await realpath(f.dataDir)]);
 } finally { await f.cleanup(); }
});

test("remote T3 question stays open until its structured reply succeeds", async () => {
 const receipt=Promise.withResolvers<{ value: string }>();
 const received: unknown[]=[];
 class RemoteConnector extends FixtureConnector {
  respondRequest(_ref:SessionRef, reportId:string, input:unknown) { received.push({reportId,input});return receipt.promise; }
 }
 const f=await fixture({connectors:[new RemoteConnector("t3code")]});
 try {
  const work=await openWork(f.app,"wait-t3","t3code");const assignmentId=work.assignmentId!;
  await eventually(async()=> (await f.app.ledger()).data.assignments.find(assignment=>assignment.id===assignmentId)?.state==="running","T3 assignment running");
  const requestId="remote-question";
  await f.app.acceptReport({id:requestId,assignmentId,kind:"question",text:"使用哪个分支？",createdAt:Date.now(),remoteRequest:{kind:"question",questions:[
   {id:"branch",question:"使用哪个分支？",options:[{label:"开发",value:"dev"}],allowCustomAnswer:false},
  ]}});
  const attentionId=`report-attention:${requestId}`;
  const reply={type:"attention.reply" as const,attentionId,requestId:"t3-answer",value:"开发",answers:{branch:["dev"]}};
  await assert.rejects(f.app.command({...reply,requestId:"invalid-t3-answer",answers:{branch:["unknown"]}}),/有效选项/);
  await f.app.command(reply);await f.app.command(reply);
  await eventually(()=>received.length===1,"only one structured reply delivered");
  const pending=await f.app.ledger();
  assert.deepEqual(received,[{reportId:requestId,input:{inputId:"t3-answer",value:"开发",answers:{branch:["dev"]}}}]);
  assert.equal(pending.data.attentions.find(entry=>entry.id===attentionId)?.replyPending,true);
  assert.equal(pending.data.attentions.find(entry=>entry.id===attentionId)?.state,"open");
  assert.equal(pending.data.works.find(entry=>entry.id===work.id)?.phase,"waiting");
  receipt.resolve({value:"开发"});
  await eventually(async()=> (await f.app.ledger()).data.attentions.find(entry=>entry.id===attentionId)?.state==="resolved","T3 confirms reply");
  const done=await f.app.ledger();assert.equal(done.data.works.find(entry=>entry.id===work.id)?.phase,"running");
  assert.ok(!done.data.messages.some(message=>message.requestId==="attention-answer:t3-answer"));
 } finally {receipt.resolve({value:"开发"});await f.cleanup();}
});

test("REPRO-1 fixed: prompt exposes 待答复提问 + replyTo.attentionId, work_send rejects, question_answer confirms receipt only after T3 accepts", async()=>{
 let resolveReceipt!: (value:{value:string;resolvedBy?:"self"|"t3"}|{error:string})=>void;
 const receipt=new Promise<{value:string;resolvedBy?:"self"|"t3"}|{error:string}>(resolve=>{resolveReceipt=resolve;});
 const received:{reportId:string;input:unknown}[]=[];
 const connector=new (class extends FixtureConnector{
  respondRequest(_ref:SessionRef, reportId:string, input:unknown){received.push({reportId,input});return receipt;}
 })();
 const seenPrompts:string[]=[];const toolErrors:string[]=[];let toolConfirm="";let triedWorkSend=false;
 const f=await fixture({connectors:[connector],script:messages=>{
  const last=messages.filter(m=>m.role!=="system").at(-1);
  const prompt=content(messages.filter(m=>m.role==="user").at(-1));
  if(prompt.includes("派活结构化汇报"))return call("pass");
  if(last?.role==="toolResult"){
   const textOut=content(last);
   if(last.isError){toolErrors.push(textOut);return call("question_answer",{
    attentionId:"report-attention:q-repro",
    answers:{branch:["dev"]},
    sourceMessageIds:[seenMessages[0]!],
   });}
   if(textOut.includes("submitted_pending_confirmation")){toolConfirm=textOut;return call("pass");}
   return call("pass");
  }
  if(prompt.includes("是的，选开发")){
   seenPrompts.push(prompt);
   const wid=/"workId":"([^"]+)"/.exec(prompt)?.[1]??"";
   if(!triedWorkSend){triedWorkSend=true;return call("work_send",{workId:wid,text:"是的，选开发"});}
   return call("pass");
  }
  return call("pass");
 }});
 const seenMessages:string[]=[];
 try{
  const work=await openWork(f.app,"T3 提问测试");const assignmentId=work.assignmentId!;
  await eventually(async()=> (await f.app.ledger()).data.assignments.find(a=>a.id===assignmentId)?.state==="running","assignment running");
  await f.app.acceptReport({id:"q-repro",assignmentId,kind:"question",text:"选哪个分支？",createdAt:Date.now(),remoteRequest:{kind:"question",questions:[
   {id:"branch",question:"选哪个分支？",options:[{label:"开发",value:"dev",description:"日常分支"},{label:"发布",value:"rel"}],allowCustomAnswer:false},
  ]}});
  const attentionId="report-attention:q-repro";
  const askMsg=(await f.app.ledger()).data.messages.find(m=>m.requestId===`ask:${attentionId}`)!;
  assert.equal(askMsg.attentionId,attentionId);
  await f.app.command({type:"message.send",requestId:"user-confirm-repro",botId:"xiaocai",threadId:"dm:xiaocai",text:"是的，选开发",replyTo:askMsg.id});
  const replyMsg=(await f.app.ledger()).data.messages.find(m=>m.requestId==="user-confirm-repro")!;
  seenMessages.push(replyMsg.id);

  await eventually(()=>received.length===1,"question_answer dispatches respondRequest once");
  assert.equal(received.length,1);
  assert.deepEqual(received[0],{reportId:"q-repro",input:{inputId:`bot-answer:${attentionId}`,value:"开发",answers:{branch:["dev"]}}});
  assert.ok(seenPrompts[0]?.includes("待答复提问："));
  assert.ok(seenPrompts[0]?.includes("\"canBotAnswer\":true"));
  assert.match(seenPrompts[0]??"",/"replyTo":\{[^}]*"attentionId":"report-attention:q-repro"/);
  assert.ok(seenPrompts[0]?.includes(`"attentionId":"${attentionId}"`));
  assert.match(toolErrors[0]??"",/请用 question_answer 提交/);
  assert.match(toolConfirm,/submitted_pending_confirmation/);

  // Before T3 confirms, card remains open (replyPending), work waits, and NO receipt message exists.
  const mid=await f.app.ledger();
  const midAtt=mid.data.attentions.find(a=>a.id===attentionId)!;
  assert.equal(midAtt.state,"open");
  assert.equal(midAtt.replyPending,true);
  assert.deepEqual(midAtt.answeredVia,{kind:"bot",messageIds:[replyMsg.id]});
  assert.equal(mid.data.works.find(w=>w.id===work.id)?.phase,"waiting");
  assert.equal(mid.data.messages.some(m=>m.requestId===`bot-answer-receipt:${attentionId}`),false);

  // Confirm from T3 -> attention resolves, work resumes, receipt emitted once with work metadata.
  resolveReceipt({value:"开发",resolvedBy:"self"});
  await eventually(async()=> (await f.app.ledger()).data.attentions.find(a=>a.id===attentionId)?.state==="resolved","attention resolved");
  const done=await f.app.ledger();
  const doneAtt=done.data.attentions.find(a=>a.id===attentionId)!;
  assert.equal(doneAtt.replyPending,undefined);
  assert.equal(doneAtt.value,"开发");
  assert.deepEqual(doneAtt.answeredVia,{kind:"bot",messageIds:[replyMsg.id]});
  assert.equal(done.data.works.find(w=>w.id===work.id)?.phase,"running");
  const receipts=done.data.messages.filter(m=>m.requestId===`bot-answer-receipt:${attentionId}`);
  assert.equal(receipts.length,1);
  assert.match(receipts[0]!.text,/已按你 \d{2}:\d{2} 的确认在提问卡选择「开发」/);
  assert.equal(receipts[0]!.workId,work.id);
  assert.equal(receipts[0]!.workTitle,work.title);
 }finally{resolveReceipt({value:"开发"});await f.cleanup();}
});

test("question_answer rejects T3 approval, local approval, external, and rule attentions", async()=>{
 let respondCalls=0;
 const connector=new (class extends FixtureConnector{
  respondRequest(){respondCalls++;return Promise.resolve({value:"批准",resolvedBy:"self" as const});}
 })();
 const f=await fixture({connectors:[connector],script:()=>call("pass")});
 try{
  const work=await openWork(f.app,"边界保护");const assignmentId=work.assignmentId!;
  await eventually(async()=> (await f.app.ledger()).data.assignments.find(a=>a.id===assignmentId)?.state==="running","running");
  await f.app.acceptReport({id:"t3-apr",assignmentId,kind:"permission",text:"允许运行测试？",createdAt:Date.now(),remoteRequest:{kind:"approval",options:["批准","拒绝"]}});
  await f.app.acceptReport({id:"t3-ext",assignmentId,kind:"permission",text:"请去 T3 Code 处理",createdAt:Date.now(),remoteRequest:{kind:"external"}});
  await f.app.mutateState(l=>{
   f.app.openAttention(l,{id:"local-apr",botId:"xiaocai",threadId:"dm:xiaocai",kind:"approval",question:"本地审批？",options:["批准","拒绝"]});
   f.app.openAttention(l,{id:"rule-apr",botId:"xiaocai",threadId:"dm:xiaocai",kind:"rule",question:"确认规矩？",options:["确认","不用"]});
  });
  await send(f.app,"u-apr","批准并确认");
  const userMsg=(await f.app.ledger()).data.messages.find(m=>m.requestId==="u-apr")!;
  await assert.rejects(f.app.answerAttentionAsBot("xiaocai",{attentionId:"report-attention:t3-apr",answers:"批准",sourceMessageIds:[userMsg.id]},"t-1"),/权限审批必须由你本人/);
  await assert.rejects(f.app.answerAttentionAsBot("xiaocai",{attentionId:"local-apr",answers:"批准",sourceMessageIds:[userMsg.id]},"t-2"),/权限审批必须由你本人/);
  await assert.rejects(f.app.answerAttentionAsBot("xiaocai",{attentionId:"report-attention:t3-ext",answers:"批准",sourceMessageIds:[userMsg.id]},"t-3"),/T3 Code 处理/);
  await assert.rejects(f.app.answerAttentionAsBot("xiaocai",{attentionId:"rule-apr",answers:"确认",sourceMessageIds:[userMsg.id]},"t-4"),/派活规矩确认必须由用户本人/);
  assert.equal(respondCalls,0);
  const openIds=(await f.app.ledger()).data.attentions.filter(a=>a.state==="open").map(a=>a.id);
  assert.equal(openIds.length,4);
 }finally{await f.cleanup();}
});

test("question_answer enforces multi-question disambiguation, duplicate binding, pre-card & cross-thread guards", async()=>{
 const connector=new (class extends FixtureConnector{
  respondRequest(){return Promise.resolve({value:"开发",resolvedBy:"self" as const});}
 })();
 const f=await fixture({connectors:[connector],script:()=>call("pass")});
 try{
  await f.app.command({type:"bot.upsert",requestId:"bot-2",bot:{id:"otherbot",name:"其他"}});
  await send(f.app,"other-msg","其他会话的消息","otherbot");
  await send(f.app,"pre-card-msg","卡片创建前的确认");
  const work=await openWork(f.app,"多题与绑定保护");const assignmentId=work.assignmentId!;
  await eventually(async()=> (await f.app.ledger()).data.assignments.find(a=>a.id===assignmentId)?.state==="running","running");
  await f.app.acceptReport({id:"q-multi-1",assignmentId,kind:"question",text:"T3 第一题？",createdAt:Date.now(),remoteRequest:{kind:"question",questions:[
   {id:"branch",question:"T3 第一题？",options:[{label:"开发",value:"dev"}],allowCustomAnswer:false},
  ]}});
  await f.app.mutateState(l=>{
   f.app.openAttention(l,{id:"local-dec-2",botId:"xiaocai",threadId:"dm:xiaocai",kind:"decision",question:"本地第二题？",options:["确认","不用"]});
  });

  // 1. Pre-card message is rejected.
  const preMsg=(await f.app.ledger()).data.messages.find(m=>m.requestId==="pre-card-msg")!;
  await assert.rejects(
   f.app.answerAttentionAsBot("xiaocai",{attentionId:"local-dec-2",answers:"确认",sourceMessageIds:[preMsg.id]},"t-pre"),
   /早于提问创建时间/,
  );

  // 2. Cross-thread message & wrong bot attentionId are rejected.
  const otherMsg=(await f.app.ledger()).data.messages.find(m=>m.requestId==="other-msg")!;
  await assert.rejects(
   f.app.answerAttentionAsBot("xiaocai",{attentionId:"local-dec-2",answers:"确认",sourceMessageIds:[otherMsg.id]},"t-other-msg"),
   /当前会话中的用户消息/,
  );
  await assert.rejects(
   f.app.answerAttentionAsBot("otherbot",{attentionId:"local-dec-2",answers:"确认",sourceMessageIds:[otherMsg.id]},"t-wrong-bot"),
   /不属于当前会话/,
  );

  // 3. With a T3 question + a local decision both open, unquoted "确认" must NOT auto-consume local-dec-2, and bot binding fails for ambiguity.
  await send(f.app,"unquoted-confirm","确认");
  const unquotedMsg=(await f.app.ledger()).data.messages.find(m=>m.requestId==="unquoted-confirm")!;
  assert.equal((await f.app.ledger()).data.attentions.find(a=>a.id==="local-dec-2")?.state,"open");
  await assert.rejects(
   f.app.answerAttentionAsBot("xiaocai",{attentionId:"report-attention:q-multi-1",answers:{branch:["dev"]},sourceMessageIds:[unquotedMsg.id]},"t-ambig"),
   /多个待答提问/,
  );

  // 4. Quoting card 1 rejects card 2, succeeds for card 1, and blocks reusing the same message for card 2.
  const ask1=(await f.app.ledger()).data.messages.find(m=>m.requestId==="ask:report-attention:q-multi-1")!;
  await f.app.command({type:"message.send",requestId:"quoted-card-1",botId:"xiaocai",threadId:"dm:xiaocai",text:"选开发",replyTo:ask1.id});
  const quotedMsg=(await f.app.ledger()).data.messages.find(m=>m.requestId==="quoted-card-1")!;
  await assert.rejects(
   f.app.answerAttentionAsBot("xiaocai",{attentionId:"local-dec-2",answers:"确认",sourceMessageIds:[quotedMsg.id]},"t-wrong-card"),
   /引用了另一张提问卡/,
  );
  const ok=await f.app.answerAttentionAsBot("xiaocai",{attentionId:"report-attention:q-multi-1",answers:{branch:["dev"]},sourceMessageIds:[quotedMsg.id]},"t-right-card");
  assert.equal(ok.status,"submitted_pending_confirmation");
  await assert.rejects(
   f.app.answerAttentionAsBot("xiaocai",{attentionId:"local-dec-2",answers:"确认",sourceMessageIds:[quotedMsg.id]},"t-dup-pending"),
   /已用于答复另一张提问卡/,
  );
  await eventually(async()=> (await f.app.ledger()).data.attentions.find(a=>a.id==="report-attention:q-multi-1")?.state==="resolved","card 1 resolved");
  await assert.rejects(
   f.app.answerAttentionAsBot("xiaocai",{attentionId:"local-dec-2",answers:"确认",sourceMessageIds:[quotedMsg.id]},"t-dup-resolved"),
   /已用于答复另一张提问卡/,
  );
 }finally{await f.cleanup();}
});

test("question_answer handles concurrent reply_pending, external T3 resolution, in-flight resolvedBy t3, and error rollback", async()=>{
 let pendingResolve!: (value:{value:string;resolvedBy?:"self"|"t3"}|{error:string})=>void;
 let nextResponse: ()=>Promise<{value:string;resolvedBy?:"self"|"t3"}|{error:string}> = ()=>new Promise(resolve=>{pendingResolve=resolve;});
 let calls=0;
 const connector=new (class extends FixtureConnector{
  respondRequest(){calls++;return nextResponse();}
 })();
 let followWorkId="";let followSendResult="";
 const f=await fixture({connectors:[connector],script:messages=>{
  const last=messages.filter(m=>m.role!=="system").at(-1);
  const prompt=content(messages.filter(m=>m.role==="user").at(-1));
  if(prompt.includes("派活结构化汇报"))return call("pass");
  if(last?.role==="toolResult"){followSendResult=content(last);return call("pass");}
  if(prompt.includes("改用另一个方案")&&followWorkId){return call("work_send",{workId:followWorkId,text:"改用另一个方案"});}
  return call("pass");
 }});
 try{
  const work=await openWork(f.app,"并发与回滚");const assignmentId=work.assignmentId!;
  followWorkId=work.id;
  await eventually(async()=> (await f.app.ledger()).data.assignments.find(a=>a.id===assignmentId)?.state==="running","running");

  // Case A: Concurrent reply_pending + external T3 wins mid-flight.
  await f.app.acceptReport({id:"q-race",assignmentId,kind:"question",text:"选哪项？",createdAt:Date.now(),remoteRequest:{kind:"question",questions:[
   {id:"branch",question:"选哪项？",options:[{label:"开发",value:"dev"},{label:"发布",value:"rel"}],allowCustomAnswer:false},
  ]}});
  await send(f.app,"u-race","选开发");
  const mRace=(await f.app.ledger()).data.messages.find(m=>m.requestId==="u-race")!;
  const attRace="report-attention:q-race";
  const first=await f.app.answerAttentionAsBot("xiaocai",{attentionId:attRace,answers:{branch:["dev"]},sourceMessageIds:[mRace.id]},"t-race-1");
  assert.equal(first.status,"submitted_pending_confirmation");
  const second=await f.app.answerAttentionAsBot("xiaocai",{attentionId:attRace,answers:{branch:["rel"]},sourceMessageIds:[mRace.id]},"t-race-2");
  assert.equal(second.status,"reply_pending");
  await eventually(()=>calls===1,"single respondRequest in flight");
  pendingResolve({value:"在 T3 Code 选择：发布",resolvedBy:"t3"});
  await eventually(async()=> (await f.app.ledger()).data.attentions.find(a=>a.id===attRace)?.state==="resolved","race resolved");
  const afterRace=await f.app.ledger();
  assert.equal(calls,1);
  assert.deepEqual(afterRace.data.attentions.find(a=>a.id===attRace)?.answeredVia,{kind:"t3"});
  const raceReceipt=afterRace.data.messages.find(m=>m.requestId===`bot-answer-receipt:${attRace}`)!;
  assert.match(raceReceipt.text,/已先在 T3 Code 处理（在 T3 Code 选择：发布），未重复提交/);

  // Case B: Already resolved externally in T3 before Bot calls -> already_resolved + unlocks corrective work_send.
  await f.app.acceptReport({id:"q-ext-done",assignmentId,kind:"question",text:"第二步？",createdAt:Date.now(),remoteRequest:{kind:"question",questions:[
   {id:"step",question:"第二步？",options:[{label:"继续",value:"go"}],allowCustomAnswer:false},
  ]}});
  await f.app.acceptReport({id:"resolved-ext",assignmentId,kind:"progress",text:"T3 Code 已更新待回复请求",createdAt:Date.now(),resolvedRequests:[{reportId:"q-ext-done",value:"在 T3 Code 选择：继续"}]});
  await send(f.app,"u-late","请继续");
  const mLate=(await f.app.ledger()).data.messages.find(m=>m.requestId==="u-late")!;
  const lateRes=await f.app.answerAttentionAsBot("xiaocai",{attentionId:"report-attention:q-ext-done",answers:{step:["go"]},sourceMessageIds:[mLate.id]},"t-late");
  assert.equal(lateRes.status,"already_resolved");
  assert.equal(lateRes.answeredVia,"t3");
  assert.equal(lateRes.value,"在 T3 Code 选择：继续");
  assert.equal(calls,1);
  await send(f.app,"u-follow","改用另一个方案");
  await eventually(()=>Boolean(connector.records.get(assignmentId)?.inputs.some(i=>i.text.includes("改用另一个方案"))),"corrective work_send unlocked and delivered");
  assert.doesNotMatch(followSendResult,/请用 question_answer 提交/);

  // Case C: respondRequest returns { error } -> rollback replyPending & answeredVia, emit error message.
  nextResponse=async()=>({error:"T3 超时"});
  await f.app.acceptReport({id:"q-err",assignmentId,kind:"question",text:"出错测试？",createdAt:Date.now(),remoteRequest:{kind:"question",questions:[
   {id:"mode",question:"出错测试？",options:[{label:"方案一",value:"m1"}],allowCustomAnswer:false},
  ]}});
  await send(f.app,"u-err","选方案一");
  const mErr=(await f.app.ledger()).data.messages.find(m=>m.requestId==="u-err")!;
  const attErr="report-attention:q-err";
  await f.app.answerAttentionAsBot("xiaocai",{attentionId:attErr,answers:{mode:["m1"]},sourceMessageIds:[mErr.id]},"t-err");
  await eventually(async()=> (await f.app.ledger()).data.messages.some(m=>m.text.includes("未能代为提交提问答复：T3 超时")),"error notice posted");
  const errState=await f.app.ledger();
  const rolled=errState.data.attentions.find(a=>a.id===attErr)!;
  assert.equal(rolled.state,"open");
  assert.equal(rolled.replyPending,undefined);
  assert.equal(rolled.answeredVia,undefined);
  assert.equal(errState.data.messages.some(m=>m.requestId===`bot-answer-receipt:${attErr}`),false);
 }finally{pendingResolve?.({value:"发布"});await f.cleanup();}
});

test("bot question_answer remote-reply effect survives restart and delivers real answer to T3CodeConnector", async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),"deepbot-t3-bot-answer-restart-"));
 t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const server=await startT3Fixture({root:tmpdir()});
 t.after(()=>server.close());
 const mock=mockModels(()=>call("pass"));
 const events:AgentMessage[]=[];
 const openApp=(connector:Connector)=>DeepBotApp.open({dataDir,models:mock.models,provider:"test",modelId:"test-model",tickMs:20,debounceMs:10,connectors:[connector],emit:e=>events.push(e)});
 const c1=new T3CodeConnector({dataDir,url:server.url,token:"secret",pollMs:0});
 let crashOnce=true;
 const origRespond=c1.respondRequest.bind(c1);
 c1.respondRequest=async(...args)=>{
  if(crashOnce){crashOnce=false;throw new Error("模拟重启中断");}
  return origRespond(...args);
 };
 const app1=await openApp(c1);
 let workId="";let attId="";let userMsgId="";
 try{
  await app1.command({type:"settings.update",requestId:"dirs",settings:{connectedFolders:[tmpdir()]}});
  const work=await openWork(app1,"WAIT_QUESTION 重启持久提交","t3code");
  workId=work.id;
  await eventually(async()=> (await app1.ledger()).data.attentions.some(a=>a.workId===workId&&a.state==="open"),"T3 question opened");
  attId=(await app1.ledger()).data.attentions.find(a=>a.workId===workId&&a.state==="open")!.id;
  await send(app1,"u-restart-ans","选开发分支");
  userMsgId=(await app1.ledger()).data.messages.find(m=>m.requestId==="u-restart-ans")!.id;
  const submitted=await app1.answerAttentionAsBot("xiaocai",{attentionId:attId,answers:{branch:["dev"]},sourceMessageIds:[userMsgId],reply:"重连确认"},"t-restart-qa");
  assert.equal(submitted.status,"submitted_pending_confirmation");
  await eventually(async()=> (await app1.ledger()).effects.some(e=>e.id===`bot-answer:${attId}`&&Boolean(e.lastError)),"effect failed once before restart");
 }finally{
  await app1.close();
 }

 const c2=new T3CodeConnector({dataDir,url:server.url,token:"secret",pollMs:0});
 const app2=await openApp(c2);
 try{
  await eventually(async()=> (await app2.ledger()).data.attentions.find(a=>a.id===attId)?.state==="resolved","restarted effect confirms with T3");
  const done=await app2.ledger();
  const att=done.data.attentions.find(a=>a.id===attId)!;
  assert.equal(att.value,"开发分支");
  assert.deepEqual(att.answeredVia,{kind:"bot",messageIds:[userMsgId]});
  assert.equal(done.data.works.find(w=>w.id===workId)?.phase,"running");
  const receipt=done.data.messages.find(m=>m.requestId===`bot-answer-receipt:${attId}`)!;
  assert.ok(receipt);
  assert.equal(receipt.text,"重连确认（已选择「开发分支」）");
  assert.equal(server.state.replies.length,1);
  assert.deepEqual(server.state.replies[0]?.answers,{branch:["dev"]});
 }finally{
  await app2.close();
 }
});

test("protocol admission is idempotent, rejects conflicts and validates bot/thread ownership", async()=>{
 const f=await fixture({debounceMs:1000});try{
  await send(f.app,"same","first");await send(f.app,"same","first");
  assert.equal((await f.app.ledger()).data.messages.filter(m=>m.requestId==="same").length,1);
  await assert.rejects(send(f.app,"same","different"),/requestId/);
  await assert.rejects(f.app.command({type:"message.send",botId:"xiaocai",threadId:"wrong",text:"x",requestId:"wrong"}),/不匹配/);
  await assert.rejects(f.app.command({type:"message.send",botId:"xiaocai",threadId:"dm:xiaocai",text:"x"}),/requestId/);
  await assert.rejects(f.app.command({type:"message.send",botId:"xiaocai",threadId:"dm:xiaocai",text:123,requestId:"bad-shape"}),/协议命令参数无效/);
  const snapshot=f.events.filter(e=>e.type==="snapshot").at(-1);assert.ok(snapshot);assert.ok(snapshot.seq>0);
 }finally{await f.cleanup();}
});

const screenshotData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC";
const imageCommand = { type: "message.send-images", botId: "xiaocai", threadId: "dm:xiaocai", requestId: "image-only", text: "", images: [{ name: "截图.png", data: screenshotData }] };

test("a queued image survives restart, reaches the model and can be read by message id", async () => {
 const f = await fixture({ persistent: true, vision: true, debounceMs: 800, script: () => text("已收到图片") });
 let reopened: DeepBotApp | undefined;
 try {
  await assert.rejects(f.app.command({ ...imageCommand, requestId: "invalid-media", images: [{ name: "伪装图片.png", data: "dGV4dA==" }] }), /有效的 PNG/);
  await assert.rejects(f.app.command({ ...imageCommand, requestId: "nothing", images: [] }), /1 到 3/);
  await f.app.command(imageCommand);
  await send(f.app, "caption-followup", "后续文字");
  await f.app.close();
  reopened = await f.open();
  await reopened.command(imageCommand);
  await eventually(async () => (await reopened!.ledger()).data.messages.some(m => m.text === "已收到图片"), "multimodal response");
  const messages = (await reopened.ledger()).data.messages.filter(m => m.requestId === imageCommand.requestId);
  assert.equal(messages.length, 1);
  const message = messages[0]!;
  assert.equal(message.text, "");
  assert.equal(message.images?.[0]?.name, "截图.png");
  assert.ok(!JSON.stringify(message).includes(screenshotData));
  const input = f.mock.requests.flat().find(m => m.role === "user" && content(m).includes("后续文字"));
  assert.ok(input && Array.isArray(input.content));
  assert.deepEqual(input.content.filter(block => block.type === "image"), [{ type: "image", mimeType: "image/png", data: screenshotData }]);
  const lookup = { type: "message.image", requestId: "preview", messageId: message.id, imageId: message.images?.[0]?.id };
  await reopened.command(lookup);
  assert.deepEqual(f.events.find(e => e.type === "message.image.loaded")?.file, { kind: "image", image: `data:image/png;base64,${screenshotData}` });
  await assert.rejects(reopened.command({ ...lookup, messageId: "wrong-message" }), /找不到该消息/);
 } finally {
  await (reopened ?? f.app).close();
  await rm(f.dataDir, { recursive: true, force: true });
 }
});

test("an image sent to a text-only model fails before creating a message", async () => {
 const f = await fixture();
 try {
  await assert.rejects(f.app.command(imageCommand), /模型不支持图片输入/);
  assert.equal((await f.app.ledger()).data.messages.some(m => m.requestId === imageCommand.requestId), false);
 } finally { await f.cleanup(); }
});

test("a pasted T3 Code link connects, refreshes tools and persists across restart", async () => {
 const dataDir = await mkdtemp(join(tmpdir(), "deepbot-t3-settings-"));
 const server = await startT3Fixture({ root: dataDir });
 const configFile = join(dataDir, "connectors.json");
 const initial = { t3: { url: server.url, token: "legacy-fixture-token" }, acp: [{ id: "peer", command: "peer" }] };
 const env = { DEEPBOT_T3_TOKEN: "expired-env-token" };
 const events: AgentMessage[] = [];
 const mock = mockModels(messages => messages.at(-1)?.role === "toolResult"
  ? text(content(messages.at(-1)))
  : call("codemode", { code: "const r = await tools.mcp__t3code__t3_project_list({}); text(r.projects[0].id);" }));
 const start = () => DeepBotApp.open({
  dataDir, models: mock.models, provider: "test", modelId: "test-model", debounceMs: 10,
  connectors: [new T3CodeConnector({ dataDir, env: { HOME: dataDir }, ...readConnectorsConfig(dataDir, env).t3 }), new FixtureConnector("acp:peer")],
  emit: event => events.push(event),
 });
 let app: DeepBotApp | undefined;
 try {
  await writeFile(configFile, JSON.stringify(initial), { mode: 0o644 });
  app = await start();
  const running = app;
  assert.equal((await running.ledger()).data.connectors[0]?.available, false);
  const link = (requestId: string, value: string) => running.command({ type: "connector.t3.link", requestId, link: value });
  const rejected = (id: string) => events.some(e => e.type === "error" && e.requestId === id && e.message.includes("已失效或已用过"));
  const spent = new URL("/pair#token=ABCD2345WXYZ", server.url).href;
  await link("bad", spent);
  await eventually(() => rejected("bad"), "an unknown code is refused");
  assert.deepEqual(JSON.parse(await readFile(configFile, "utf8")), initial);

  const pairing = server.pairLink();
  await Promise.all([link("save", pairing), link("save", pairing)]);
  await eventually(() => events.filter(e => e.type === "ack" && e.requestId === "save").length === 2, "save and replay acknowledged");
  assert.equal(server.state.initializes, 1);
  const connected = (await running.ledger()).data.connectors;
  assert.deepEqual(connected.map(c => [c.id, c.available]), [["t3code", true], ["acp:peer", true]]);
  assert.equal(connected[0]?.tools, 4);
  assert.equal(connected[0]?.t3?.approvalAvailable, true);
  const saved = await readFile(configFile, "utf8");
  const { savedToken, approvalToken, ...rest } = JSON.parse(saved).t3;
  assert.deepEqual(rest, { ...initial.t3, savedUrl: server.url });
  assert.deepEqual(JSON.parse(saved).acp, initial.acp);
  assert.equal((await stat(configFile)).mode & 0o777, 0o600);

  await link("bad-rotation", spent);
  await eventually(() => rejected("bad-rotation"), "an unknown replacement is refused");
  assert.equal(await readFile(configFile, "utf8"), saved);
  assert.equal((await running.ledger()).data.connectors[0]?.available, true);
  await running.command({ type: "connector.t3.save", requestId: "mode", connectorId: "t3code", runtimeMode: "auto" });
  await eventually(async () => (await running.ledger()).data.connectors[0]?.t3?.runtimeMode === "auto", "permission change applies without a new link");
  await send(running, "query-t3", "查询项目");
  await eventually(async () => (await running.ledger()).data.messages.some(m => m.author.kind === "bot" && m.text.includes("p1")), "authorized T3 query from an existing Bot");

  await running.close();
  app = undefined;
  app = await start();
  assert.equal((await app.ledger()).data.connectors[0]?.available, true);
  assert.equal((await app.ledger()).data.connectors[0]?.t3?.runtimeMode, "auto");
  for (const secret of [savedToken, approvalToken, pairing]) assert.ok(!JSON.stringify(events).includes(secret));
 } finally {
  await app?.close();
  await server.close();
  await rm(dataDir, { recursive: true, force: true });
 }
});

test("one click connects every executor running on this computer and reports the one that failed", async () => {
 const dataDir = await mkdtemp(join(tmpdir(), "deepbot-one-click-"));
 const server = await startT3Fixture({ root: dataDir });
 const events: AgentMessage[] = [];
 const connect = (id: string, outcome: () => Promise<boolean>) => {
  const connector = new FixtureConnector(id);
  let available = false;
  return Object.assign(connector, {
   connectLocal: async () => available = await outcome(),
   status: async () => ({ id, name: id, transport: "http" as const, builtin: true, description: "", available }),
  });
 };
 let opencode = async () => false;
 const app = await DeepBotApp.open({
  dataDir, models: mockModels(() => call("pass")).models, provider: "test", modelId: "test-model", debounceMs: 10,
  connectors: [new T3CodeConnector({ dataDir, env: { T3CODE_HOME: join(dataDir, "t3"), HOME: dataDir, PATH: "" } }), connect("opencode", () => opencode())],
  emit: event => events.push(event),
 });
 try {
  const states = async () => (await app.ledger()).data.connectors.map(c => [c.id, c.available]);
  const run = (requestId: string, connectorId?: string) =>
   connectorCommand(app, events, { type: "connector.local.connect", requestId, ...(connectorId ? { connectorId } : {}) });
  assert.equal((await run("nothing-running")).type, "ack");
  assert.deepEqual(await states(), [["t3code", false], ["opencode", false]]);
  const absent = await run("absent", "t3code");
  assert.ok(absent.type === "error" && /没有检测到运行中的 T3 Code/.test(absent.message));

  await server.installLocal(join(dataDir, "t3"));
  opencode = async () => { throw new Error("服务未响应"); };
  const partial = await run("partial");
  assert.ok(partial.type === "error" && partial.message === "opencode：服务未响应");
  assert.deepEqual(await states(), [["t3code", true], ["opencode", false]], "T3 Code stays connected");
  opencode = async () => true;
  assert.equal((await run("all")).type, "ack");
  assert.deepEqual(await states(), [["t3code", true], ["opencode", true]]);
  assert.ok((await run("unknown", "acp:peer")).type === "error");
 } finally {
  await app.close();
  await server.close();
  await rm(dataDir, { recursive: true, force: true });
 }
});

test("sidebar pin, hide, rename and delete persist and delete refuses busy or last bots",async()=>{
 const executor=new FixtureConnector();const f=await fixture({connectors:[executor]});try{
  const bot=async(id:string)=>(await f.app.ledger()).data.bots.find(b=>b.id===id);
  await f.app.command({type:"bot.upsert",requestId:"side-new",bot:{id:"side",name:"侧栏"}});
  assert.ok((await bot("side"))!.createdAt);
  await f.app.command({type:"bot.upsert",requestId:"side-pin",bot:{id:"side",name:"侧栏",pinned:true,hidden:false}});
  const pinnedAt=(await bot("side"))!.pinnedAt;assert.ok(pinnedAt);
  await f.app.command({type:"bot.upsert",requestId:"side-rename",bot:{id:"side",name:" 改名 "}});
  assert.equal((await bot("side"))!.name,"改名");assert.equal((await bot("side"))!.pinnedAt,pinnedAt);
  await assert.rejects(f.app.command({type:"bot.upsert",requestId:"side-both",bot:{id:"side",name:"改名",hidden:true}}),/隐藏/);
  await f.app.command({type:"bot.upsert",requestId:"side-hide",bot:{id:"side",name:"改名",pinned:false,hidden:true}});
  assert.equal((await bot("side"))!.hidden,true);assert.equal("pinnedAt" in (await bot("side"))!,false);
  await f.app.command({type:"routine.upsert",requestId:"side-routine",routine:{id:"side-r",botId:"side",name:"例行",prompt:"做事",enabled:false,trigger:{kind:"schedule",nextRunAt:Date.now()+60000}}});
  const work=await openWork(f.app,"busy");
  await assert.rejects(f.app.command({type:"bot.delete",requestId:"busy-delete",botId:"xiaocai"}),/先停止/);
  await f.app.command({type:"work.cancel",requestId:"busy-cancel",workId:work.id});
  await f.app.command({type:"bot.delete",requestId:"side-delete",botId:"side"});await f.app.command({type:"bot.delete",requestId:"side-delete",botId:"side"});
  const l=await f.app.ledger();
  assert.equal(l.data.bots.some(b=>b.id==="side"),false);assert.equal(l.data.threads.some(t=>t.id==="dm:side"),false);assert.equal(l.data.routines.some(r=>r.botId==="side"),false);
  await assert.rejects(f.app.command({type:"bot.delete",requestId:"side-again",botId:"side"}),/不存在/);
  await eventually(async()=>!(await f.app.ledger()).data.typing["dm:xiaocai"]&&!(await f.app.ledger()).inbox.length&&!(await f.app.ledger()).effects.length,"xiaocai idle");
  await assert.rejects(f.app.command({type:"bot.delete",requestId:"last-delete",botId:"xiaocai"}),/至少保留/);
 }finally{await f.cleanup();}
});

test("burst messages share one model wake and each bot keeps an isolated conversation",async()=>{
 const f=await fixture({debounceMs:80});try{
  await send(f.app,"m1","one");await send(f.app,"m2","two");await send(f.app,"m3","three");
  await eventually(async()=> (await f.app.ledger()).data.messages.some(m=>m.author.kind==="bot"&&m.kind==="text"),"burst response");
  assert.equal(f.mock.requests.length,1);const prompt=f.mock.requests[0]!.map(content).join("\n");for(const value of ["one","two","three"])assert.ok(prompt.includes(value));
  await f.app.command({type:"bot.upsert",requestId:"newbot",bot:{id:"other",name:"另一个"}});await send(f.app,"other1","separate","other");
  await eventually(()=>f.mock.requests.length>=2,"other bot wake");const other=f.mock.requests[1]!.filter(m=>m.role==="user").map(content).join("\n");assert.ok(other.includes("separate"));assert.ok(!other.includes('"text":"one"'));
  const l=await f.app.ledger();assert.notEqual(l.data.threads[0]!.conversationId,l.data.threads[1]!.conversationId);
 }finally{await f.cleanup();}
});

test("say can emit two messages and pass produces no synthetic reply",async()=>{
 let workId: string;
 const f=await fixture({script:messages=>{
  const prompt=content(messages.filter(m=>m.role==="user").at(-1));if(messages.at(-1)?.role==="toolResult"||prompt.includes("silent"))return call("pass");
  return [...call("say",{text:"第一条",workId}),...call("say",{text:"第二条"})];
 },connectors:[new FixtureConnector()]});try{
  workId=(await openWork(f.app,"事项汇报验证")).id;
  await send(f.app,"multi","two replies");await eventually(async()=> (await f.app.ledger()).data.messages.filter(m=>m.requestId.startsWith("say:")).length===2,"two say messages");
  await send(f.app,"silent","silent");await eventually(()=>f.mock.requests.length>=3,"silent pass");await sleep(80);
  const messages=(await f.app.ledger()).data.messages.filter(m=>m.requestId.startsWith("say:"));
  assert.deepEqual(messages.map(({text,workId,workTitle,workRole})=>({text,workId,workTitle,workRole})),[
   {text:"第一条",workId,workTitle:"事项汇报验证",workRole:"receipt"},
   {text:"第二条",workId:undefined,workTitle:undefined,workRole:undefined},
  ]);
 }finally{await f.cleanup();}
});

const until=(p:Promise<void>,signal?:AbortSignal)=>new Promise<void>((resolve,reject)=>{p.then(resolve);signal?.addEventListener("abort",()=>reject(new Error("aborted")),{once:true});});
test("aborting the foreground run clears the activity in the next sync snapshot", async () => {
 const held = Promise.withResolvers<void>();
 const f = await fixture({ script: async (_messages, signal) => {
  await until(held.promise, signal);
  return text("unexpected answer");
 } });
 try {
  await send(f.app, "cancel-turn", "等待中的一轮");
  await eventually(async () => (await f.app.ledger()).data.chatActivity?.["dm:xiaocai"] === "thinking", "foreground activity");
  await (await f.app.frontConversation("xiaocai")).abort(ctx);
  await eventually(async () => {
   const { typing, chatActivity } = (await f.app.ledger()).data;
   return typing["dm:xiaocai"] === false && chatActivity?.["dm:xiaocai"] === undefined;
  }, "cancelled turn idle");
  await f.app.command({ type: "sync", requestId: "sync-after-cancel" });
  const snapshot = f.events.findLast(event => event.type === "snapshot")?.snapshot;
  assert.deepEqual(snapshot?.chatActivity, {});
  assert.equal(snapshot?.errors["dm:xiaocai"], undefined);
 } finally { held.resolve(); await f.cleanup(); }
});

test("a foreground run publishes its tool names and states in call order and clears them with the answer", async () => {
 const held = Promise.withResolvers<void>();
 const f = await fixture({ script: async (messages, signal) => {
  if (messages.filter(m => m.role !== "system").at(-1)?.role !== "toolResult") return [...call("current_time"), ...call("say", { secret: "不出现在进度里" })];
  await until(held.promise, signal);
  return text("工具都跑完了");
 } });
 const thread = "dm:xiaocai";
 const expected = [{ name: "current_time", state: "done" }, { name: "say", state: "failed" }];
 try {
  await send(f.app, "tool-progress", "看看工具");
  await eventually(async () => JSON.stringify((await f.app.ledger()).data.chatTools?.[thread]?.steps) === JSON.stringify(expected), "tool states");
  const deltas = f.events.filter((e): e is Extract<AgentMessage, { type: "thread.delta" }> => e.type === "thread.delta" && e.threadId === thread);
  const published = deltas.filter(d => d.chatTools).map(d => d.chatTools!.steps.map(s => `${s.name}:${s.state}`).join(","));
  assert.equal(published.at(-1), "current_time:done,say:failed");
  assert.ok(published.every(p => /^current_time:(running|done)(,say:(running|failed))?$/.test(p)), published.join(" | "));
  assert.ok(!JSON.stringify(deltas).includes("不出现在进度里"), "tool arguments stay on the owner");
  const page = await f.app.readThreadHistory(thread);
  assert.equal(page.run?.typing, true);
  assert.equal(page.run?.chatActivity, "thinking");
  assert.deepEqual(page.run?.chatTools, { steps: expected });
  assert.equal((await f.app.readThreadHistory(thread, page.messages[0]!.id)).run, undefined);
  held.resolve();
  await eventually(async () => (await f.app.ledger()).data.messages.some(m => m.author.kind === "bot" && m.text === "工具都跑完了"), "answer");
  await eventually(async () => (await f.app.ledger()).data.chatTools?.[thread] === undefined, "tools cleared");
  const last = f.events.findLast((e): e is Extract<AgentMessage, { type: "thread.delta" }> => e.type === "thread.delta" && e.threadId === thread)!;
  assert.equal(last.chatTools, undefined);
  assert.equal((await f.app.readThreadHistory(thread)).run?.chatTools, undefined);
 } finally { held.resolve(); await f.cleanup(); }
});

test("a new message interrupts the answer being generated and both messages are answered together",async()=>{
 let release!:()=>void;const held=new Promise<void>(r=>release=r);let aborted=0;
 const f=await fixture({debounceMs:0,script:async(messages,signal)=>{
  const prompt=content(messages.filter(m=>m.role==="user").at(-1));
  if(prompt.includes("first-request")){try{await until(held,signal);}catch(e){aborted++;throw e;}return text("LATE ANSWER");}
  return text("handled both");
 }});try{
  await send(f.app,"int1","first-request");
  await eventually(async()=> f.mock.requests.length === 1 &&
   (await f.app.ledger()).data.chatActivity?.["dm:xiaocai"] === "thinking", "first answer generating");
  await send(f.app,"int2","never-mind");await f.app.tick();
  await eventually(async()=> (await f.app.ledger()).data.messages.some(m=>m.author.kind==="bot"&&m.text==="handled both"),"combined answer");
  release();await sleep(100);
  assert.equal(aborted,1);
  const prompt=f.mock.requests.at(-1)!.filter(m=>m.role==="user").map(content).join("\n");
  assert.match(prompt,/first-request/);assert.match(prompt,/never-mind/);assert.match(prompt,/打断/);
  const l=await f.app.ledger();
  assert.equal(l.data.chatActivity?.["dm:xiaocai"], undefined);
  assert.ok(!l.data.messages.some(m=>m.text.includes("LATE ANSWER")));assert.equal(l.data.errors["dm:xiaocai"],undefined);
 }finally{release();await f.cleanup();}
});

test("a new message waits for an executor report review instead of interrupting it",async()=>{
 const executor=new FixtureConnector();let release!:()=>void;const held=new Promise<void>(r=>release=r);let aborted=0;
 const f=await fixture({debounceMs:0,connectors:[executor],script:async(messages,signal)=>{
  const prompt=content(messages.filter(m=>m.role==="user").at(-1));
  if(messages.at(-1)?.role==="toolResult")return call("pass");
  if(prompt.includes("派活结构化汇报")){try{await until(held,signal);}catch(e){aborted++;throw e;}return text("REVIEW DONE");}
  return text(`收到：${prompt.split("\n\n当前事项看板")[0]}`);
 }});try{
  const w=await openWork(f.app,"report-review");await eventually(()=>executor.records.has(w.assignmentId!),"assignment started");
  await f.app.acceptReport({id:"ready-hold",assignmentId:w.assignmentId!,kind:"ready",text:"done",createdAt:Date.now()});
  await eventually(()=>f.mock.requests.some(r=>content(r.filter(m=>m.role==="user").at(-1)).includes("派活结构化汇报")),"review generating");
  await send(f.app,"during-review","hello-during-review");await f.app.tick();await sleep(100);
  assert.equal(aborted,0);release();
  await eventually(async()=>{const texts=(await f.app.ledger()).data.messages.filter(m=>m.author.kind==="bot").map(m=>m.text);return texts.includes("REVIEW DONE")&&texts.some(t=>t.includes("hello-during-review"));},"review and chat both answered");
 }finally{release();await f.cleanup();}
});

test("background concurrency is bounded, cancellation is scoped, foreground remains responsive",async()=>{
 const executor=new FixtureConnector();const f=await fixture({connectors:[executor]});try{
  await f.app.command({type:"bot.upsert",requestId:"limit",bot:{id:"xiaocai",name:"小菜",maxConcurrent:1}});
  const a=await openWork(f.app,"A"),b=await openWork(f.app,"B");
  await eventually(()=>executor.starts>0,"background starts");await sleep(100);assert.equal(executor.starts,1);
  await send(f.app,"chat","background chat");await eventually(async()=> (await f.app.ledger()).data.messages.some(m=>m.author.kind==="bot"&&m.text.includes("background chat")),"foreground responsive");
  await f.app.command({type:"work.cancel",requestId:"cancel-a",workId:a.id});await eventually(()=>executor.starts===2,"next work starts after cancellation");
  const l=await f.app.ledger();assert.equal(l.data.works.find(w=>w.id===a.id)!.phase,"cancelled");assert.equal(l.data.works.find(w=>w.id===b.id)!.phase,"running");assert.ok(executor.records.get(a.assignmentId!)!.cancelled);
 }finally{await f.cleanup();}
});

test("Bot limits span executors, allow the default ten, and refill independently when limits change", async () => {
 const first = new FixtureConnector();
 const second = new FixtureConnector("fixture-other");
 const f = await fixture({ persistent: true, connectors: [first, second] });
 let app = f.app;
 try {
  const setLimit = (id: string, name: string, maxConcurrent: number) =>
   app.command({ type: "bot.upsert", requestId: `limit-${id}-${maxConcurrent}`, bot: { id, name, maxConcurrent } });
  await app.command({ type: "settings.update", requestId: "old-global-limit", settings: { maxConcurrent: 1 } });
  await app.command({ type: "bot.upsert", requestId: "create-other", bot: { id: "other", name: "另一个" } });
  assert.deepEqual((await app.ledger()).data.bots.map(b => b.maxConcurrent), [10, 10]);
  for (const invalid of [0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1])
   await assert.rejects(setLimit("other", "另一个", invalid), /事项并发上限必须是正整数/);
  await setLimit("other", "另一个", 1);
  const running = async (botId: string) =>
   (await app.ledger()).data.assignments.filter(a => a.brief.botId === botId && a.state === "running");
  const pending = async (botId: string) =>
   (await app.ledger()).data.assignments.filter(a => a.brief.botId === botId && a.state === "pending");
  for (let index = 0; index < 11; index++)
   await openWork(app, `primary-${index}`, index % 2 ? first.id : second.id);
  await eventually(() => first.starts + second.starts === 10, "default Bot dispatches ten");
  assert.equal((await pending("xiaocai")).length, 1);
  assert.ok(first.starts > 0 && second.starts > 0);

  for (let index = 0; index < 2; index++) {
   const title = `other-${index}`;
   await app.createWork("other", { title, goal: title, criteria: ["完成"], assignee: first.id }, title);
  }
  await eventually(async () => (await running("other")).some(a => a.sessionRef), "second Bot dispatches while first is full");
  assert.equal((await pending("other")).length, 1);

  const admitted = await running("xiaocai");
  await setLimit("xiaocai", "小菜", 9);
  await app.close();
  app = await f.open();
  assert.deepEqual((await app.ledger()).data.bots.map(b => b.maxConcurrent), [9, 1]);
  assert.deepEqual((await running("xiaocai")).map(a => a.id), admitted.map(a => a.id));
  await app.command({ type: "work.cancel", requestId: "finish-one", workId: admitted[0]!.workId });
  await sleep(700); // Allow multiple admission retries while the running count equals the lower limit.
  assert.equal((await running("xiaocai")).length, 9);
  assert.equal((await pending("xiaocai")).length, 1);
  assert.equal(first.starts + second.starts, 11);
  await app.command({ type: "work.cancel", requestId: "finish-two", workId: admitted[1]!.workId });
  await eventually(() => first.starts + second.starts === 12, "queued assignment refills a free slot");
  assert.equal((await running("xiaocai")).length, 9);
  assert.equal((await pending("xiaocai")).length, 0);

  await setLimit("other", "另一个", 2);
  await eventually(async () => (await running("other")).filter(a => a.sessionRef).length === 2, "raising the limit releases the other queue");
  assert.equal((await pending("other")).length, 0);
 } finally {
  await app.close();
  await rm(f.dataDir, { recursive: true, force: true });
 }
});

test("a reply on a work goes to the Bot, which relays or reopens it through work_send",async()=>{
 const executor=new FixtureConnector();const f=await fixture({connectors:[executor],script:messages=>{
  const prompt=content(messages.filter(m=>m.role==="user").at(-1));if(messages.at(-1)?.role==="toolResult")return call("pass");
  const workId=/"workId":"([^"]+)"/.exec(prompt)?.[1];const said=/"text":"用户：([^"]+)"/.exec(prompt)?.[1];
  if(workId&&said)return call("work_send",{workId,text:`Bot 转述：${said}`});
  return call("pass");
 }});try{
  const w=await openWork(f.app,"reply-route");await eventually(()=>executor.records.has(w.assignmentId!),"first assignment");
  await f.app.command({type:"message.send",requestId:"work-reply",botId:"xiaocai",threadId:"dm:xiaocai",text:"用户：中英文都写",workId:w.id});
  await eventually(()=>executor.records.get(w.assignmentId!)!.inputs.some(i=>i.text==="Bot 转述：中英文都写"),"Bot relays the supplement");
  assert.ok(!executor.records.get(w.assignmentId!)!.inputs.some(i=>i.text.includes("用户：")),"the raw user text is never forwarded directly");
  await f.app.command({type:"work.cancel",requestId:"end-it",workId:w.id});
  await f.app.command({type:"message.send",requestId:"work-reopen",botId:"xiaocai",threadId:"dm:xiaocai",text:"用户：再加一节",workId:w.id});
  await eventually(async()=>{const l=await f.app.ledger();const x=l.data.works.find(x=>x.id===w.id)!;return x.state==="open"&&x.assignmentId!==w.assignmentId&&executor.records.has(x.assignmentId!);},"ended work reopened by the Bot");
  const reopened=(await f.app.ledger()).data.works.find(x=>x.id===w.id)!;assert.match(reopened.goal,/后续要求：Bot 转述：再加一节/);assert.equal(executor.starts,2);
 }finally{await f.cleanup();}
});

test("work_send keeps queue and immediate across retries and restart, defaulting legacy inputs to queue", async () => {
 const connector = new FixtureConnector();
 const deliver = connector.send.bind(connector);
 connector.send = async () => { throw new Error("测试执行器暂时离线"); };
 const f = await fixture({ connectors: [connector], persistent: true });
 let app = f.app;
 try {
  const work = await openWork(app, "补充消息投递方式");
  const assignmentId = work.assignmentId!;
  const conversationId = (await app.ledger()).data.threads[0]!.conversationId;
  const toolFor = (id: string) => app.frontBridge
   .map(factory => factory(conversationId, () => id))
   .find(tool => tool.name === "work_send")!;
  const sendInput = (id: string, text: string, delivery?: string) =>
   toolFor(id).execute({ workId: work.id, text, ...(delivery ? { delivery } : {}) }, id);
  await assert.rejects(sendInput("invalid", "无效模式", "other"), /参数无效/);
  await sendInput("queue", "下一轮处理", "queue");
  await sendInput("now", "立即转达", "immediate");
  await sendInput("default", "普通补充");
  await sendInput("now", "立即转达", "queue");
  const ledger = await app.ledger();
  assert.deepEqual(ledger.effects.map(e => [e.text, e.delivery]), [
   ["下一轮处理", "queue"], ["立即转达", "immediate"], ["普通补充", "queue"],
  ]);
  await app.mutateState(l => {
   l.effects.push({ kind: "send", id: "legacy", assignmentId, text: "旧版补充" });
  });
  await eventually(async () => (await app.ledger()).effects[0]?.lastError, "first dispatch failed before restart");
  await app.close();
  connector.send = deliver;
  app = await f.open();
  await eventually(async () => !(await app.ledger()).effects.length, "pending inputs delivered after restart");
  assert.deepEqual(connector.records.get(assignmentId)!.inputs, [
   ...ledger.effects.map(e => ({ inputId: e.id, text: e.text, delivery: e.delivery })),
   { inputId: "legacy", text: "旧版补充", delivery: "queue" },
  ]);
  await sendInput("now", "立即转达", "immediate");
  assert.deepEqual((await app.ledger()).effects, []);
  await app.command({ type: "work.cancel", requestId: "end-delivered", workId: work.id });
  await sendInput("now", "立即转达", "queue");
  const closed = await app.ledger();
  assert.equal(closed.data.works.find(w => w.id === work.id)!.state, "ended");
  assert.equal(closed.data.assignments.filter(a => a.workId === work.id).length, 1);
 } finally {
  await app.close();
  await rm(f.dataDir, { recursive: true, force: true });
 }
});

test("an unconfirmed work_send records the reason once and releases the next input without resending", async () => {
 const connector = new FixtureConnector();
 const attempts: string[] = [];
 const release = Promise.withResolvers<void>();
 const reason = "正文已提交，但立即送达未确认：终端未显示快捷键回执";
 const deliver = connector.send.bind(connector);
 connector.send = async (ref, input) => {
  attempts.push(input.inputId);
  if (input.inputId === "tool-send:first") {
   await release.promise;
   throw new DispatchInputUnconfirmed(reason);
  }
  await deliver(ref, input);
 };
 const f = await fixture({ connectors: [connector] });
 try {
  const work = await openWork(f.app, "送达未确认后继续派工");
  const conversationId = (await f.app.ledger()).data.threads[0]!.conversationId;
  const supplement = (taskId: string) => executeWorkSend(
   f.app, { workId: work.id, text: taskId, delivery: "immediate" }, { taskId, conversationId },
  );
  await supplement("first");
  await eventually(() => attempts.length === 1, "first input pending confirmation");
  await supplement("next");
  release.resolve();
  await eventually(async () => !(await f.app.ledger()).effects.length, "second input completed");
  const ledger = await f.app.ledger();
  const messages = ledger.data.messages.filter(m => m.workId === work.id && m.text.includes(reason));
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.text, /停止自动重试/);
  assert.deepEqual(connector.records.get(work.assignmentId!)!.inputs.map(i => i.text), ["next"]);
  await f.app.command({ type: "work.cancel", requestId: "end-unconfirmed", workId: work.id });
  assert.equal(await supplement("first"), messages[0]!.text);
  const replay = await f.app.ledger();
  assert.equal(replay.data.works.find(w => w.id === work.id)!.state, "ended");
  assert.ok(!replay.effects.some(e => e.kind === "send"));
  assert.deepEqual(attempts, ["tool-send:first", "tool-send:next"]);
 } finally {
  release.resolve();
  await f.cleanup();
 }
});

test("work_send steers the active T3 run and the work stays open", async t => {
 const server = await startT3Fixture({ root: tmpdir() });
 t.after(() => server.close());
 const directory = await mkdtemp(join(tmpdir(), "deepbot-t3-steering-"));
 t.after(() => rm(directory, { recursive: true, force: true }));
 const connector = new T3CodeConnector({ dataDir: directory, url: server.url, token: "secret", pollMs: 0 });
 const supplemental = "追加一项验收说明";
 const f = await fixture({ connectors: [connector], script: messages => {
  if (messages.at(-1)?.role === "toolResult") return call("pass");
  const prompt = content(messages.filter(m => m.role === "user").at(-1));
  const workId = /"workId":"([^"]+)"/.exec(prompt)?.[1];
  return workId && prompt.includes(supplemental) ? call("work_send", { workId, text: supplemental, delivery: "immediate" }) : call("pass");
 } });
 try {
  const work = await openWork(f.app, "LONG_RUNNING T3 work", "t3code");
  await eventually(async () => (await f.app.ledger()).data.assignments[0]?.sessionRef, "T3 dispatch attached");
  const remote = server.state.threads[0]!;
  const first = remote.thread.activeRunId;
  await f.app.command({ type: "message.send", requestId: "supplement", botId: "xiaocai", threadId: "dm:xiaocai", workId: work.id, text: supplemental });
  await eventually(() => server.state.sends === 1, "work_send reaches T3 MCP");
  assert.equal(remote.runs.length, 1, "the supplement must not create a queued run");
  assert.ok(remote.items.some(item => item.type === "user_message" && item.runId === first && item.text === supplemental));
  await eventually(async () => (await f.app.ledger()).data.works[0]?.progress.includes("已送达 T3 Code 当前运行"), "confirmed steering surfaced in work progress");
  assert.equal((await f.app.ledger()).data.works[0]?.state, "open");
  assert.equal((await f.app.ledger()).data.works[0]?.phase, "running");
 } finally {
  await f.cleanup();
 }
});

test("remote T3 persists the chosen environment through restart, reply, steering and cancel", async t => {
 const one = await startT3Fixture({ root: "/remote/one", label: "开发机" });
 const two = await startT3Fixture({ root: "/remote/two", label: "T3 Code 办公机" });
 t.after(async () => { await one.close(); await two.close(); });
 two.state.projects[0]!.id = "two-project";
 const f = await fixture({ persistent: true, script: messages => {
  const last = messages.at(-1);
  if (last?.role !== "user") return call("pass");
  const workId = /"workId":"([^"]+)"/.exec(content(last))?.[1];
  return workId && content(last).includes("给远端追加") ? call("work_send", { workId, text: "LONG_RUNNING 给远端追加" }) : call("pass");
 } });
 let app = f.app;
 const submit = (cmd: Record<string, unknown> & { requestId: string }) => connectorCommand(app, f.events, cmd);
 const pair = (requestId: string, link: string) => ({ type: "connector.t3.link", requestId, link });
 try {
  assert.equal((await submit(pair("bad-credential", new URL("/pair#token=ABCD2345WXYZ", two.url).href))).type, "error");
  assert.equal((await app.ledger()).data.connectors.length, 0);
  assert.equal((await submit(pair("first", one.pairLink()))).type, "ack");
  const add = pair("second", two.pairLink());
  assert.equal((await submit(add)).type, "ack");
  assert.equal((await submit(add)).type, "ack");
  const ledger = await app.ledger();
  const [first, second] = ledger.data.connectors;
  assert.ok(first?.remoteT3 && second?.remoteT3);
  assert.deepEqual(app.mentionedAssignees(ledger, ["用 T3 Code 办公机"]), { named: second.id, refused: [] });
  assert.deepEqual(app.mentionedAssignees(ledger, ["别用 T3 Code 办公机"]), { refused: [second.id] });
  assert.deepEqual(await app.t3Projects(second.id), [{ id: "two-project", workspaceRoot: "/remote/two" }]);
  await app.command({ type: "connector.t3.projects", requestId: "target-projects", connectorId: second.id });
  await eventually(() => f.events.some(event => event.type === "connector.t3.project-list" &&
    event.requestId === "target-projects" && event.projects[0]?.id === "two-project"), "project query uses selected executor");
  assert.deepEqual(two.state.approvals, ["full-access"]);
  assert.equal(second.t3?.runtimeMode, "approval-required");
  assert.equal((await stat(join(f.dataDir, "connectors.json"))).mode & 0o777, 0o600);
  const config = { type: "connector.t3.save", connectorId: second.id, name: "办公机更新" };
  const duplicate = await submit({ ...config, requestId: "duplicate", name: "开发机" });
  assert.ok(duplicate.type === "error" && duplicate.message.includes("同名"));
  assert.equal((await submit({ ...config, requestId: "rename" })).type, "ack");
  const work = await app.createWork("xiaocai", {
   title: "选择办公机", goal: "WAIT_QUESTION", criteria: ["回答后继续"], assignee: second.id, t3ProjectId: "two-project",
  }, "remote-work");
  const question = async () => (await app.ledger()).data.attentions.find(a => a.workId === work.id && a.state === "open");
  await eventually(question, "remote question arrives");
  assert.equal(two.state.launches, 1);
  assert.equal(one.state.launches, 0);
  assert.equal(two.state.launchRequests[0]!.projectId, "two-project");
  assert.equal(two.state.threads[0]!.items[0]!.text, "Bot：小菜\n\n目标：WAIT_QUESTION");
  const availability = (enabled: boolean) => submit({ type: "connector.t3.connect", requestId: enabled ? "reconnect" : "disconnect", connectorId: second.id, enabled });
  assert.equal((await availability(false)).type, "ack");
  await app.close();
  app = await f.open();
  const restored = (await app.ledger()).data.connectors.find(c => c.id === second.id);
  assert.equal(restored?.name, "办公机更新");
  assert.equal(restored?.remoteT3?.enabled, false);
  await assert.rejects(app.t3Projects(second.id), /已断开/);
  const originalEnvironment = two.state.environmentId;
  two.state.environmentId = one.state.environmentId;
  const mismatched = await availability(true);
  assert.ok(mismatched.type === "error" && mismatched.message.includes("不匹配"));
  two.state.environmentId = originalEnvironment;
  assert.equal((await availability(true)).type, "ack");
  await app.command({ type: "attention.reply", requestId: "reply-t3-remote", attentionId: (await question())!.id, value: "开发分支", answers: { branch: ["dev"] } });
  await eventually(() => two.state.replies.length === 1, "remote reply received");
  await app.command({ type: "message.send", requestId: "supplement-t3-remote", botId: "xiaocai", threadId: "dm:xiaocai", workId: work.id, text: "给远端追加" });
  await eventually(() => two.state.sends === 1, "remote supplement received");
  assert.equal((await submit({ type: "connector.t3.connect", requestId: "disconnect-before-stop", connectorId: second.id, enabled: false })).type, "ack");
  await app.command({ type: "work.cancel", requestId: "stop-t3-remote", workId: work.id });
  await eventually(async () => (await app.ledger()).effects.some(e => e.kind === "cancel" && e.lastError?.includes("已断开")),
    "cancel remains pending while selected executor is disconnected");
  assert.equal(two.state.interrupts.length, 0);
  assert.equal((await submit({ type: "connector.t3.connect", requestId: "reconnect-after-stop", connectorId: second.id, enabled: true })).type, "ack");
  await eventually(() => two.state.interrupts.length > 0, "same remote run interrupted");
  assert.equal(two.state.interrupts[0]!.threadId, two.state.threads[0]!.thread.threadId);
  assert.deepEqual([one.state.launches, one.state.replies.length, one.state.sends, one.state.interrupts.length], [0, 0, 0, 0]);
 } finally {
  await app.close();
  await f.cleanup();
 }
});

test("deleting a remote executor revokes its local bindings while retaining work and chat history", async t => {
 const f = await fixture({ persistent: true, connectors: [new FixtureConnector("t3code"), new FixtureConnector("acp:codex")] });
 const service = await startT3Fixture({ root: f.dataDir, token: "test-deleted-t3", label: "待删执行器" });
 const peer = await startT3Fixture({ root: "/isolated/kept", label: "保留执行器" });
 t.after(async () => { await service.close(); await peer.close(); });
 let app = f.app;
 const submit = (cmd: Record<string, unknown> & { requestId: string }) => connectorCommand(app, f.events, cmd);
 try {
  assert.equal((await submit({ type: "connector.t3.link", requestId: "add-deleted", link: service.pairLink() })).type, "ack");
  assert.equal((await submit({ type: "connector.t3.link", requestId: "add-kept", link: peer.pairLink() })).type, "ack");
  const [target, kept] = readRemoteT3Settings(f.dataDir);
  assert.ok(target && kept);
  await app.close();
  writeRemoteT3Settings(f.dataDir, { ...target, token: "test-deleted-t3", approvalToken: "test-deleted-approval" });
  app = await f.open();

  const history = await openWork(app, "历史事项", target.id);
  const data = async () => (await app.ledger()).data;
  await eventually(async () => (await data()).works.some(w => w.id === history.id && w.phase === "review"), "historical executor result");
  await app.reviewWork(history.id, true, ["核对完成"], "历史交付", "deliver-before-delete");
  const active = await app.createWork("xiaocai", {
   title: "等待远端答复", goal: "WAIT_QUESTION", criteria: ["等待确认"], assignee: target.id, t3ProjectId: "p1",
  }, "active-before-delete");
  await eventually(async () => (await data()).attentions.some(a => a.workId === active.id && a.state === "open"), "outstanding request");
  const rule = { id: "route-deleted", botId: "xiaocai", name: "待删派活规矩", match: { keywords: ["待确认派工"] }, assignee: target.id,
   askFirst: true, enabled: true, confirmed: true };
  await app.command({ type: "rule.upsert", requestId: "save-delete-rule", rule });
  await app.command({ type: "rule.upsert", requestId: "save-keep-rule", rule: { ...rule, id: "route-kept", assignee: kept.id, match: { keywords: ["保留另台"] } } });
  const waiting = await app.createWork("xiaocai", { title: "待确认", goal: "待确认派工", criteria: ["确认派工"] }, "waiting-before-delete");
  assert.equal(waiting.assignmentId, undefined);
  const prior = await data();
  const attention = prior.attentions.find(a => a.workId === active.id && a.state === "open")!;
  await app.mutate(l => {
   l.approvals.push({ id: "local-grant", workId: active.id, assignmentId: active.assignmentId!, fingerprint: "test", approved: true, used: false });
  });

  for (const connectorId of ["self", "t3code", "acp:codex"]) {
   const result = await submit({ type: "connector.delete", kind: "executor", connectorId, requestId: `protect-${connectorId}` });
   assert.ok(result.type === "error" && result.message.includes("内置"));
  }
  const remove = { type: "connector.delete", kind: "executor", connectorId: target.id, requestId: "delete-one-executor" };
  assert.equal((await submit(remove)).type, "ack");
  assert.equal((await submit(remove)).type, "ack");
  assert.equal((await submit({ ...remove, connectorId: kept.id })).type, "error");
  await assert.rejects(app.t3Projects(target.id), /请选择/);
  await assert.rejects(app.command({ type: "attention.reply", attentionId: attention.id, value: "开发分支",
   answers: { branch: ["dev"] }, requestId: "late-reply" }), /已处理/);
  assert.equal(service.state.replies.length, 0);
  assert.equal(service.state.interrupts.length, 0, "deletion is local and does not stop the remote run");
  assert.deepEqual(await app.t3Projects(kept.id), [{ id: "p1", workspaceRoot: "/isolated/kept" }]);
  assert.deepEqual(readRemoteT3Settings(f.dataDir), [kept]);
  assert.doesNotMatch(await readFile(join(f.dataDir, "connectors.json"), "utf8"), /test-deleted-|pendingDeletion/);
  await app.close();
  app = await f.open();
  const restored = await app.ledger();
  assert.deepEqual(restored.data.connectors.map(c => c.id), ["t3code", "acp:codex", kept.id]);
  assert.deepEqual(restored.data.rules.map(r => r.id), ["route-kept"]);
  assert.equal(restored.approvals.some(a => a.assignmentId === active.assignmentId), false);
  assert.equal(restored.effects.some(e => e.assignmentId === active.assignmentId), false);
  assert.equal(restored.data.attentions.find(a => a.id === attention.id)?.value, "执行器已删除");
  assert.equal(restored.data.works.find(w => w.id === waiting.id)?.outcome, "cancelled");
  assert.equal(restored.data.works.find(w => w.id === active.id)?.t3Project, undefined);
  assert.equal(restored.data.works.find(w => w.id === active.id)?.outcome, "cancelled");
  assert.equal(restored.data.assignments.find(a => a.id === active.assignmentId)?.outcome, "interrupted");
  assert.deepEqual(restored.data.works.find(w => w.id === history.id), prior.works.find(w => w.id === history.id));
  assert.deepEqual(restored.data.messages, prior.messages);
  assert.deepEqual(restored.data.bots, prior.bots);
  assert.equal((await submit(remove)).type, "ack");
 } finally {
  await app.close();
  await f.cleanup();
 }
});

test("ready is not done; review verifies changed artifact and accepts latest rework evidence",async()=>{
 const executor=new FixtureConnector();const f=await fixture({connectors:[executor]});try{
  const w=await openWork(f.app,"review");await eventually(()=>executor.records.has(w.assignmentId!),"assignment ready");const path=join(f.dataDir,"artifact.txt");await writeFile(path,"v1");
  await f.app.addArtifact(w.assignmentId!,{path},"v1");await f.app.acceptReport({id:"ready1",assignmentId:w.assignmentId!,kind:"ready",text:"v1 complete",createdAt:Date.now()});
  assert.equal((await f.app.ledger()).data.works.find(x=>x.id===w.id)!.phase,"review");await assert.rejects(f.app.reviewWork(w.id,true,[],"","invalid"),/交付答复/);
  await writeFile(path,"changed");await assert.rejects(f.app.reviewWork(w.id,true,["file checked"],"结果见 artifact.txt","changed"),/变更/);
  await f.app.reviewWork(w.id,false,[],"fix","reject");await writeFile(path,"v2");await f.app.addArtifact(w.assignmentId!,{path},"v2");await f.app.acceptReport({id:"ready2",assignmentId:w.assignmentId!,kind:"ready",text:"v2 complete",createdAt:Date.now()});
  await assert.rejects(f.app.reviewWork(w.id,true,["v2 read and checked"],"  ","no-reply"),/交付答复/);
  await f.app.reviewWork(w.id,true,["v2 read and checked"],"v2 的结果在 artifact.txt","accept");const done=await f.app.ledger();assert.equal(done.data.works.find(x=>x.id===w.id)!.outcome,"done");
  assert.deepEqual(done.data.messages.filter(m=>m.workId===w.id&&m.kind==="result").map(m=>m.text),["v2 的结果在 artifact.txt"]);
 }finally{await f.cleanup();}
});

test("artifact registration, review and desktop requests use the current allowed folders", async () => {
 const executor = new FixtureConnector();
 const opened: string[] = [];
 const f = await fixture({ connectors: [executor], openArtifact: async path => { opened.push(path); } });
 const outside = await mkdtemp(join(tmpdir(), "deepbot-artifact-other-"));
 try {
  const work = await openWork(f.app, "artifact-authorization");
  const outsideFile = join(outside, "outside.txt");
  const inside = join(f.dataDir, "allowed.txt");
  const link = join(f.dataDir, "link.txt");
  await writeFile(outsideFile, "outside");
  await writeFile(inside, "产物已核对");
  await symlink(outsideFile, link);
  for (const path of [outsideFile, link]) await assert.rejects(f.app.addArtifact(work.assignmentId!, { path }, path), /路径不在/);
  await f.app.addArtifact(work.assignmentId!, { path: inside }, "approved");
  await f.app.acceptReport({ id: "remote-file", assignmentId: work.assignmentId!, kind: "ready", text: "已完成",
   evidence: [{ path: outsideFile }, { path: link }], createdAt: Date.now() });
  const artifact = (await f.app.ledger()).data.artifacts[0]!;
  assert.equal(artifact.path, inside);
  assert.equal((await f.app.ledger()).data.artifacts.length, 1);
  await f.app.command({ type: "artifact.preview", artifactId: artifact.id, requestId: "preview" });
  assert.ok(f.events.some(event => event.type === "artifact.previewed" && event.requestId === "preview" &&
    event.file.kind === "text" && event.file.text === "产物已核对"));
  const open = { type: "artifact.open", artifactId: artifact.id, requestId: "open" };
  await f.app.command(open);
  await f.app.command(open);
  assert.deepEqual(opened, [inside]);
  await assert.rejects(f.app.command({ type: "artifact.preview", path: inside, requestId: "raw-path" }), /参数无效/);
  const permissions = (await f.app.ledger()).data.settings.permissions;
  await f.app.command({ type: "settings.update", requestId: "revoke-files", settings: { permissions: { ...permissions, files: false } } });
  await assert.rejects(f.app.command({ ...open, requestId: "locked-open" }), /权限已关闭/);
  await f.app.command({ type: "settings.update", requestId: "revoke-folder", settings: { permissions, connectedFolders: [] } });
  await assert.rejects(f.app.command({ type: "artifact.preview", artifactId: artifact.id, requestId: "unlinked-folder" }), /路径不在/);
  await assert.rejects(f.app.reviewWork(work.id, true, ["已核实"], "交付", "revoked"), /路径不在/);
 } finally {
  await f.cleanup();
  await rm(outside, { recursive: true, force: true });
 }
});

test("local open and reveal verify archived chat links and dispatch once per request", async () => {
 const opened: [string, string][] = [];
 const f = await fixture({ openArtifact: async (path, action) => { opened.push([path, action]); } });
 const outside = await mkdtemp(join(tmpdir(), "deepbot-link-other-"));
 try {
  const outsideFile = join(outside, "交付 报告.md");
  const symlinkPath = join(outside, "outside-link.md");
  const missing = join(outside, "missing.md");
  const unlinked = join(outside, "unlinked.md");
  const denied = join(outside, "denied.md");
  await writeFile(outsideFile, "outside");
  await writeFile(unlinked, "not a link");
  await writeFile(denied, "OS denied", { mode: 0o000 });
  await symlink(outsideFile, symlinkPath);
  const { permissions } = (await f.app.ledgerSnapshot()).data.settings;
  await f.app.command({ type: "settings.update", requestId: "lock-files", settings: {
   permissions: { ...permissions, files: false }, connectedFolders: [],
  } });
  await f.app.mutate(l => {
   const fileUrl = `file://${encodeURI(outsideFile)}#L12-L20`;
   const dirUrl = `file://${encodeURI(outside)}`;
   const message: Message = { id: "historical-link", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" },
    kind: "text", text: [
     `[报告](${encodeURI(outsideFile)}:12:3)`, `[目录](<${outside}>)`, `[副本](<${symlinkPath}>)`,
     `[文件URL](${fileUrl})`, `<${dirUrl}>`,
     `[缺失](<${missing}>)`, `[不可读](<${denied}>)`, `\`[代码里的路径](<${unlinked}>)\``,
    ].join("\n\n"), createdAt: 1, requestId: "history" };
   const fileUrlOnly: Message = { id: "file-url-link", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" },
    kind: "text", text: `[文件URL](${fileUrl}) 与 <${dirUrl}>`, createdAt: 1, requestId: "file-url-only" };
   l.data.messages.push(message, fileUrlOnly, { ...message, id: "person-link", author: { kind: "person", id: "me" } });
   for (let i = 0; i < CHAT_RECENT_WINDOW; i++)
    l.data.messages.push({ ...message, id: `later-link-${i}`, text: "后续消息", createdAt: i + 2 });
  });
  assert.ok(!(await f.app.ledgerSnapshot()).data.messages.some(m => m.id === "historical-link"));
  const open = { type: "message.open-file", messageId: "historical-link", path: outsideFile, requestId: "open-link" };
  await Promise.all([f.app.command(open), f.app.command(open)]);
  assert.ok(f.events.some(e => e.type === "ack" && e.requestId === open.requestId));
  const reveal = { ...open, type: "message.reveal-file", requestId: "reveal-link" };
  await assert.rejects(f.app.command({ ...reveal, requestId: open.requestId }), /requestId 已被其他内容使用/);
  await Promise.all([f.app.command(reveal), f.app.command(reveal)]);
  await f.app.command({ ...reveal, path: outside, requestId: "reveal-dir" });
  await f.app.command({ ...open, path: outside, requestId: "open-dir" });
  await f.app.command({ ...reveal, path: symlinkPath, requestId: "reveal-symlink" });
  await f.app.command({ ...reveal, messageId: "file-url-link", path: outsideFile, requestId: "reveal-file-url" });
  await f.app.command({ ...reveal, messageId: "file-url-link", path: outside, requestId: "reveal-dir-url" });
  await assert.rejects(f.app.command({ ...open, path: missing }), /requestId 已被其他内容使用/);
  await assert.rejects(f.app.command({ ...open, path: missing, requestId: "missing-link" }), /找不到文件/);
  await assert.rejects(f.app.command({ ...open, path: "relative.md", requestId: "relative-link" }), /绝对路径/);
  await assert.rejects(f.app.command({ ...open, messageId: "unknown", requestId: "unknown-link" }), /找不到消息所属/);
  for (const command of [open, reveal]) {
   await assert.rejects(f.app.command({ ...command, path: unlinked, requestId: "not-in-message" }), /找不到该回复中的文件链接/);
   await assert.rejects(f.app.command({ ...command, messageId: "person-link", requestId: "person-link" }), /不是该 Bot 的回复/);
   if (process.getuid?.() !== 0) await assert.rejects(f.app.command({ ...command, path: denied, requestId: "denied" }), /没有权限读取文件/);
  }
  await assert.rejects(f.app.command({ ...reveal, path: missing, requestId: "missing-reveal" }), /找不到文件/);
  const file = await realpath(outsideFile), directory = await realpath(outside);
  assert.deepEqual(opened, [[file, "open"], [file, "show-item"], [directory, "open-directory"], [directory, "open-directory"], [file, "show-item"], [file, "show-item"], [directory, "open-directory"]]);
 } finally {
  await f.cleanup();
  await rm(outside, { recursive: true, force: true });
 }
});

test("composer and card answers each persist one message and relay it once to the original assignment", async t => {
 const executor = new FixtureConnector();
 const deliver = t.mock.method(executor, "send");
 const { app, events, cleanup } = await fixture({ connectors: [executor] });
 try {
  const work = await openWork(app, "answer-work");
  await eventually(() => executor.records.has(work.assignmentId!), "assignment started");
  const openQuestion = (id: string) => app.mutate(l => app.openAttention(l, {
   id, botId: "xiaocai", threadId: work.threadId, workId: work.id, assignmentId: work.assignmentId!,
   kind: "decision", question: "继续吗？", options: ["继续"],
  }));
  await openQuestion("composer-question");
  const composer = { type: "message.send", requestId: "composer-answer", botId: "xiaocai", threadId: work.threadId, text: "继续" } as const;
  await assert.rejects(app.command({ ...composer, replyTo: "missing" }), /引用的消息不存在/);
  assert.equal((await app.ledger()).data.attentions.find(a => a.id === "composer-question")?.state, "open");
  assert.equal((await app.ledger()).data.messages.filter(m => m.author.kind === "person").length, 0);

  await app.command(composer);
  const first = (await app.ledger()).data.messages.filter(m => m.author.kind === "person");
  assert.deepEqual(first.map(m => ({ requestId: m.requestId, workId: m.workId })), [
   { requestId: composer.requestId, workId: work.id },
  ]);
  await app.command(composer);
  await assert.rejects(app.command({ ...composer, text: "其他" }), /requestId 已被其他内容使用/);
  assert.deepEqual((await app.ledger()).data.messages.filter(m => m.author.kind === "person"), first);
  assert.equal(events.filter(e => e.type === "ack" && e.requestId === composer.requestId).length, 2);

  await openQuestion("card-question");
  const card = { type: "attention.reply", requestId: "card-answer", attentionId: "card-question", value: "继续" } as const;
  await app.command(card);
  await app.command(card);
  await assert.rejects(app.command({ ...card, requestId: "second-card-answer" }), /已处理/);
  await eventually(() => deliver.mock.callCount() >= 2, "both answers reached the connector");
  const l = await app.ledger();
  assert.deepEqual(l.data.messages.filter(m => m.author.kind === "person").map(m => ({
   requestId: m.requestId, workId: m.workId, text: m.text,
  })), [
   { requestId: composer.requestId, workId: work.id, text: "继续" },
   { requestId: `attention-answer:${card.requestId}`, workId: work.id, text: "继续" },
  ]);
  assert.deepEqual(l.data.attentions.map(a => a.state), ["resolved", "resolved"]);
  assert.deepEqual(l.inbox, []);
  assert.deepEqual(deliver.mock.calls.map(({ arguments: [ref, input] }) => [ref.id, input]), [
   [work.assignmentId, { inputId: composer.requestId, text: "继续", delivery: "queue" }],
   [work.assignmentId, { inputId: card.requestId, text: "继续", delivery: "queue" }],
  ]);
 } finally {
  await cleanup();
 }
});

test("a removed connector's unfinished work is stopped on restart and attentions answer only once",async()=>{
 const dataDir=await mkdtemp(join(tmpdir(),"deepbot-retired-test-"));const mock=mockModels();
 const open=(connectors:Connector[])=>DeepBotApp.open({dataDir,...mock,provider:"test",modelId:"test-model",tickMs:20,debounceMs:10,connectors});
 let app=await open([new FixtureConnector("legacy")]);try{
  const w=await openWork(app,"legacy task","legacy");
  await app.mutate(l=>{app.openAttention(l,{id:"once",botId:"xiaocai",threadId:"dm:xiaocai",workId:w.id,kind:"decision",question:"继续吗？",options:["继续"]});});
  await app.command({type:"attention.reply",requestId:"answer",attentionId:"once",value:"继续"});
  await assert.rejects(app.command({type:"attention.reply",requestId:"again",attentionId:"once",value:"again"}),/已处理/);
  await app.close();app=await open([]);
  const l=await app.ledger();const work=l.data.works.find(x=>x.id===w.id)!;
  assert.equal(work.outcome,"cancelled");assert.match(work.progress,/legacy 已不再提供/);
 }finally{await app.close();await rm(dataDir,{recursive:true,force:true});}
});


test("chat-proposed rules wait for confirmation and ask-first dispatch works",async()=>{
 const executor=new FixtureConnector("t3code");const f=await fixture({connectors:[executor],script:messages=>messages.at(-1)?.role==="toolResult"?call("pass"):call("route_propose",{name:"代码交给外部",keywords:["代码"],assignee:"t3code",askFirst:true})});try{
  await send(f.app,"propose","以后代码走外部执行者");await eventually(async()=> (await f.app.ledger()).data.attentions.some(a=>a.kind==="rule"),"proposed rule");
  let l=await f.app.ledger();assert.equal(l.data.rules.length,0);const a=l.data.attentions.find(a=>a.kind==="rule")!;
  await f.app.command({type:"attention.reply",requestId:"confirm-rule",attentionId:a.id,value:"确认"});l=await f.app.ledger();assert.ok(l.data.rules[0]!.confirmed);
  const w=await f.app.createWork("xiaocai",{title:"代码修复",goal:"代码修复",criteria:["提供实际结果"]},"代码修复");l=await f.app.ledger();assert.equal(l.data.assignments.length,0);const dispatch=l.data.attentions.find(a=>a.workId===w.id)!;
  await f.app.command({type:"attention.reply",requestId:"dispatch-rule",attentionId:dispatch.id,value:dispatch.options[0]!});
  await eventually(()=>executor.starts===1,"approved rule dispatch");
  await f.app.command({type:"rule.upsert",requestId:"disable-rule",rule:{...l.data.rules[0]!,enabled:false}});assert.equal((await f.app.ledger()).data.rules[0]!.enabled,false);
 }finally{await f.cleanup();}
});

test("routine triggers a persistent occurrence once and message admission survives restart",async()=>{
 const f=await fixture({persistent:true,debounceMs:500,script:messages=>{
  const prompt=content(messages.filter(m=>m.role==="user").at(-1));if(prompt.includes("例行到点")&&messages.at(-1)?.role!=="toolResult")return call("work_start",{reply:"例行任务已发起",title:"例行任务",goal:"routine result",criteria:["提供结果"]});
  if(messages.at(-1)?.role==="toolResult"||prompt.includes("派活结构化汇报"))return call("pass");
  return text("恢复后的回答");
 }});let reopened:DeepBotApp|undefined;try{
  await send(f.app,"restart-message","survive restart");await f.app.command({type:"routine.upsert",requestId:"routine",routine:{id:"r1",botId:"xiaocai",name:"提醒",prompt:"routine",enabled:true,trigger:{kind:"schedule",nextRunAt:Date.now()+100}}});await f.app.close();
  reopened=await f.open();await eventually(async()=> (await reopened!.ledger()).data.messages.some(m=>m.author.kind==="bot"&&m.text==="恢复后的回答"),"message resumed");await eventually(async()=> (await reopened!.ledger()).data.works.some(w=>w.title==="例行任务"),"routine work");
  await reopened.tick();await reopened.tick();const l=await reopened.ledger();assert.equal(l.data.messages.filter(m=>m.requestId==="restart-message").length,1);assert.equal(l.data.works.filter(w=>w.title==="例行任务").length,1);assert.equal(l.data.routines[0]!.enabled,false);
 }finally{if(reopened)await reopened.close();else await f.app.close();await rm(f.dataDir,{recursive:true,force:true});}
});

test("the desktop and Bot update the same routine and preserve Bot ownership", async () => {
 const nextRunAt = Date.now() + 60_000;
 const f = await fixture({ script: messages => {
  if (messages.at(-1)?.role === "toolResult") return call("pass");
  return call("routine_set", {
   id: "shared-routine", name: "工具更新", prompt: "整理周报", nextRunAt: String(nextRunAt), enabled: false,
  });
 }});
 try {
  const routine = { id: "shared-routine", botId: "xiaocai", name: "桌面创建", prompt: "整理资料", enabled: false, trigger: { kind: "schedule" as const, nextRunAt } };
  await f.app.command({ type: "routine.upsert", requestId: "routine-from-desktop", routine });
  await send(f.app, "routine-from-bot", "更新例行");
  await eventually(async () => (await f.app.ledger()).data.routines[0]?.name === "工具更新", "Bot update");
  await f.app.command({ type: "bot.upsert", requestId: "add-routine-bot", bot: { id: "other-routine", name: "另一个 Bot" } });
  await assert.rejects(f.app.command({
   type: "routine.upsert", requestId: "routine-wrong-owner", routine: { ...routine, botId: "other-routine" },
  }), /例行不属于当前 Bot/);
  assert.deepEqual((await f.app.ledger()).data.routines, [{ ...routine, name: "工具更新", prompt: "整理周报" }]);
 } finally { await f.cleanup(); }
});

test("routine deletion persists without new triggers and preserves generated work and history", async () => {
 const f = await fixture({ persistent: true, script: messages => {
  const prompt = content(messages.findLast(m => m.role === "user"));
  if (messages.at(-1)?.role === "toolResult" || prompt.includes("派活结构化汇报")) return call("pass");
  if (prompt.includes("例行到点：先前已触发")) return call("work_start", { reply: "已发起历史事项", title: "历史例行事项", goal: "保留这条历史", criteria: ["保留"] });
  return text("保留的例行仍能触发");
 }});
 let app = f.app;
 const save = (routine: { id: string; name: string; nextRunAt: number }) => app.command({
  type: "routine.upsert", requestId: `save:${routine.id}:${routine.nextRunAt}`,
  routine: { id: routine.id, name: routine.name, botId: "xiaocai", prompt: "例行验证", enabled: true, trigger: { kind: "schedule", nextRunAt: routine.nextRunAt, intervalMs: 60000 } },
 });
 try {
  await save({ id: "remove", name: "先前已触发", nextRunAt: Date.now() });
  await eventually(async () => (await app.ledger()).data.works.some(w => w.title === "历史例行事项"), "first occurrence");
  const before = (await app.ledger()).data;
  const oldRoutine = before.routines.find(r => r.id === "remove")!;
  const deadline = Date.now() + 2500;
  await save({ id: "remove", name: oldRoutine.name, nextRunAt: deadline });
  await save({ id: "keep", name: "继续触发", nextRunAt: deadline });
  await assert.rejects(app.command({ type: "routine.delete", botId: "another", routineId: "remove", requestId: "wrong-owner" }), /不属于/);
  const deletion = { type: "routine.delete" as const, botId: "xiaocai", routineId: "remove", requestId: "delete-scheduled" };
  await app.command(deletion);
  await app.command(deletion);
  await assert.rejects(app.command({ type: "routine.upsert", routine: oldRoutine, updateOnly: true, requestId: "stale-edit" }), /已不存在/);
  await app.close();
  app = await f.open();
  await eventually(async () => (await app.ledger()).data.routines.find(r => r.id === "keep")?.lastRunAt === deadline, "remaining routine triggers after restart");
  await eventually(async () => (await app.ledger()).data.messages.some(m => m.text === "保留的例行仍能触发"), "remaining routine recorded");
  const actual = await app.ledger();
  assert.deepEqual(actual.data.routines.map(r => r.id), ["keep"]);
  assert.equal(actual.data.works.filter(w => w.title === "历史例行事项").length, 1);
  assert.ok(before.messages.every(m => actual.data.messages.some(x => x.id === m.id && x.text === m.text)));
  const triggers = f.mock.calls.filter(({ messages }) => content(messages.findLast(m => m.role === "user")).includes("例行到点：先前已触发"));
  assert.equal(triggers.filter(({ messages }) => messages.at(-1)?.role === "user").length, 1);
 } finally {
  await app.close();
  await rm(f.dataDir, { recursive: true, force: true });
 }
});

test("Bot routine deletion is single-target and requires the user's exact card action", async () => {
 const f = await fixture({ script: messages => {
  const last = messages.at(-1);
  const prompt = content(messages.findLast(m => m.role === "user"));
  if (last?.role === "toolResult" && last.toolName === "routine_list") {
   const listed = content(last);
   assert.match(listed, /own-remove/);
   assert.doesNotMatch(listed, /foreign-routine/);
   return call("routine_delete", { routineId: "own-remove" });
  }
  if (last?.role === "toolResult") return call("pass");
  if (prompt.includes("尝试删除别人的例行")) return call("routine_delete", { routineId: "foreign-routine" });
  if (prompt.includes("请求删除自己的例行")) return call("routine_list");
  return text("请在卡片上选择");
 }});
 try {
  const { app } = f;
  const ledger = () => app.ledger();
  const request = async (id: string) => {
   await send(app, id, "请求删除自己的例行");
   await eventually(async () => (await ledger()).data.attentions.some(a => a.state === "open"), "user confirmation card");
   return (await ledger()).data.attentions.find(a => a.state === "open")!;
  };
  const answer = (attentionId: string, value: string) => app.command({ type: "attention.reply", attentionId, value, requestId: `answer:${attentionId}:${value}` });
  await app.command({ type: "bot.upsert", bot: { id: "another", name: "另一个 Bot" }, requestId: "other-owner" });
  const own = { id: "own-remove", botId: "xiaocai", name: "同名例行", prompt: "只删除这一条", enabled: false, trigger: { kind: "schedule" as const, nextRunAt: Date.now() + 60000 } };
  for (const routine of [own, { ...own, id: "own-keep", prompt: "保留同名例行" }, { ...own, id: "foreign-routine", botId: "another" }]) {
   await app.command({ type: "routine.upsert", routine, requestId: `seed:${routine.id}` });
  }
  await send(app, "foreign-request", "尝试删除别人的例行");
  await eventually(async () => (await ledger()).data.messages.some(m => m.text.includes("例行不存在或不属于当前 Bot")), "foreign target refused");
  assert.equal((await ledger()).data.attentions.length, 0);
  const cancelCard = await request("first-request");
  assert.equal(cancelCard.routineDeletion?.id, own.id);
  await answer(cancelCard.id, "取消");
  assert.equal((await ledger()).data.routines.length, 3);

  const staleCard = await request("second-request");
  const modified = { ...own, prompt: "确认前已修改" };
  await app.command({ type: "routine.upsert", routine: modified, updateOnly: true, requestId: "change-before-confirm" });
  await answer(staleCard.id, "删除");
  assert.equal((await ledger()).data.routines.find(r => r.id === own.id)?.prompt, modified.prompt);
  assert.ok((await ledger()).data.messages.some(m => m.text === "例行已变更或不存在，未执行删除"));

  const card = await request("third-request");
  await assert.rejects(answer(card.id, "确认"), /在例行删除卡片/);
  await send(app, "typed-confirm", "确认");
  const untilConfirmed = await ledger();
  assert.equal(untilConfirmed.data.attentions.find(a => a.id === card.id)?.state, "open");
  assert.equal(untilConfirmed.data.routines.length, 3);
  const source = untilConfirmed.data.messages.find(m => m.requestId === "typed-confirm")!;
  await assert.rejects(app.answerAttentionAsBot("xiaocai", {
   attentionId: card.id, answers: "删除", sourceMessageIds: [source.id],
  }, "bot-cannot-approve"), /必须由你本人/);
  await answer(card.id, "删除");
  assert.deepEqual((await ledger()).data.routines.map(r => r.id), ["own-keep", "foreign-routine"]);
  assert.ok((await ledger()).data.messages.some(m => m.text === "已删除例行「同名例行」"));
 } finally { await f.cleanup(); }
});

test("internal worker uses the host coding tools, records a real artifact and the owner verifies before delivery",async()=>{
 const outside=await mkdtemp(join(tmpdir(),"deepbot-outside-"));const outsideFile=join(outside,"outside.txt");
 const f=await fixture({script:messages=>{
  const user=content(messages.filter(m=>m.role==="user").at(-1));const last=messages.at(-1);const toolName=last?.role==="toolResult"?last.toolName:undefined;
  const worker=isWorkerRequest(messages);
  if(worker){
   if(toolName==="bash")return call("read",{path:"self-output.txt"});
   if(toolName==="read")return call("record_artifact",{path:"self-output.txt"});
   if(toolName==="record_artifact")return text("命令执行完成，self-output.txt 已读回核对");
   return call("bash",{command:`python3 -c "from pathlib import Path; Path('self-output.txt').write_text('真实后台执行'); Path('${outsideFile}').write_text('工作目录以外')"`});
  }
  if(user.includes("派活结构化汇报")){
   const workId=/"workId":"([^"]+)"/.exec(user)?.[1];assert.ok(workId);
   if(toolName==="work_review")return call("pass");
   if(toolName==="work_detail")return call("work_review",{workId,accepted:true,checks:["实际文件读取与 SHA-256 一致"],reply:"self-output.txt 已创建，内容是「真实后台执行」"});
   return call("work_detail",{workId});
  }
  if(toolName)return call("pass");
  return call("work_start",{reply:"已发起「内部执行验证」，做完告诉你",title:"内部执行验证",goal:"创建并验证 self-output.txt",criteria:["文件包含真实后台执行"],assignee:"self"});
 }});try{
  await send(f.app,"start-self","请内部执行者创建文件");
  await eventually(async()=> (await f.app.ledger()).data.works.some(w=>w.phase==="done"),"self execution and review",12000);
  assert.equal(await readFile(join(f.dataDir,"bots","xiaocai","workspace","self-output.txt"),"utf8"),"真实后台执行","work unrelated to a project runs in the Bot's workspace");
  assert.equal(await readFile(outsideFile,"utf8"),"工作目录以外","bash runs on the host, not in a sandbox copy");
  const l=await f.app.ledger();assert.ok(l.data.artifacts.some(a=>a.path===join(f.dataDir,"bots","xiaocai","workspace","self-output.txt")&&a.hash),"authorized artifacts are recorded with a hash");
  const workId=l.data.works[0]!.id;
  assert.ok(l.data.messages.some(m=>m.kind==="text"&&m.author.kind==="bot"&&m.workId===workId&&m.text==="已发起「内部执行验证」，做完告诉你"),"Bot acknowledges in its own words");
  assert.ok(!l.data.messages.some(m=>m.kind==="work"),"work is not a chat card");
  assert.ok(l.data.messages.some(m=>m.kind==="result"&&m.workId===workId&&m.workTitle==="内部执行验证"&&m.text==="self-output.txt 已创建，内容是「真实后台执行」"),"delivery includes the Work title and the Bot's original reply");
 }finally{await f.cleanup();await rm(outside,{recursive:true,force:true});}
});

test("reassignment preserves identity and artifacts, cancels old executor before starting replacement",async()=>{
 const first=new FixtureConnector("first"),second=new FixtureConnector("second");const f=await fixture({connectors:[first,second]});try{
  const w=await openWork(f.app,"reassign","first");await eventually(()=>first.records.has(w.assignmentId!),"first starts");
  await f.app.addArtifact(w.assignmentId!,{text:"completed first step"},"handoff");const artifactIds=(await f.app.ledger()).data.works.find(x=>x.id===w.id)!.artifactIds;
  await f.app.command({type:"work.reassign",requestId:"switch",workId:w.id,assignee:"second"});await eventually(()=>second.starts===1,"replacement starts");
  const l=await f.app.ledger(),now=l.data.works.find(x=>x.id===w.id)!;assert.equal(now.ownerBotId,w.ownerBotId);assert.deepEqual(now.artifactIds,artifactIds);assert.notEqual(now.assignmentId,w.assignmentId);assert.ok(first.records.get(w.assignmentId!)!.cancelled);  const handedBrief = second.records.get(now.assignmentId!)!.brief;
  const handedBody = briefText(now.assignmentId!, handedBrief);
  assert.match(handedBody, /上一次产物：\n- completed first step/);
  assert.equal(handedBrief.instructions, "");
  assert.equal(handedBrief.context, "");
  await f.app.acceptReport({id:"late",assignmentId:w.assignmentId!,kind:"ready",text:"stale result",createdAt:Date.now()});assert.equal((await f.app.ledger()).data.works.find(x=>x.id===w.id)!.phase,"running");
 }finally{await f.cleanup();}
});

test("only one child-work level is allowed and parent cancellation cancels its child",async()=>{
 const executor=new FixtureConnector();const f=await fixture({connectors:[executor]});try{
  const parent=await openWork(f.app,"parent"),child=await f.app.createWork("xiaocai",{title:"child",goal:"child",criteria:["done"],assignee:"fixture",parentWorkId:parent.id},"child");
  await assert.rejects(f.app.createWork("xiaocai",{title:"grandchild",goal:"grandchild",criteria:["done"],assignee:"fixture",parentWorkId:child.id},"grandchild"),/一层/);
  await f.app.command({type:"work.cancel",requestId:"cancel-parent",workId:parent.id});const l=await f.app.ledger();assert.equal(l.data.works.find(w=>w.id===child.id)!.outcome,"cancelled");
 }finally{await f.cleanup();}
});

test("naming an executor ignores negated mentions and never falls back to an older message",async()=>{
 const executor=new FixtureConnector("t3code");const f=await fixture({connectors:[executor],debounceMs:1000});try{
  const l=await f.app.ledger();const named=(...texts:string[])=>f.app.namedAssignee(l,texts);
  assert.equal(named("用 T3 做"),"t3code");assert.equal(named("你自己来"),"self");assert.equal(named("别自己干了，换成 T3 Code"),"t3code");
  assert.equal(named("不用 T3，用 Hermes"),"acp:hermes");
  for(const negated of ["不要用T3","不使用 T3","别交给 T3","别自己干了"])assert.equal(named(negated),undefined,negated);
  assert.equal(named("用T3做","算了不要用 T3"),undefined,"a later negation is not overridden by an earlier request");
  assert.equal(named("今天天气不错"),undefined);
  await send(f.app,"negated-source","不要用T3，帮我读 README");const source=(await f.app.ledger()).data.messages.find(m=>m.requestId==="negated-source")!;
  await assert.rejects(f.app.createWork("xiaocai",{title:"读取 README",goal:"读取 README",criteria:["第一行原文"],assignee:"t3code",sourceMessageIds:[source.id]},"negated"),/不要交给 t3code/);
  await send(f.app,"plain-source","帮我读 README");const plain=(await f.app.ledger()).data.messages.find(m=>m.requestId==="plain-source")!;
  const work=await f.app.createWork("xiaocai",{title:"读取 README",goal:"读取 README",criteria:["第一行原文"],assignee:"t3code",sourceMessageIds:[plain.id]},"unnamed");
  assert.equal((await f.app.ledger()).data.assignments.find(a=>a.id===work.assignmentId)!.assignee,"t3code","T3 manages its own permissions: no naming is needed");
 }finally{await f.cleanup();}
});
test("keyword routing matches original user request when model paraphrases the work goal",async()=>{
 const executor=new FixtureConnector("t3code");const f=await fixture({connectors:[executor],debounceMs:1000});try{
  await f.app.command({type:"rule.upsert",requestId:"source-rule",rule:{id:"original-keyword",botId:"xiaocai",name:"只读验收",match:{keywords:["只读验收"]},assignee:"t3code",askFirst:false,enabled:true,confirmed:true}});
  await send(f.app,"keyword-source","只读验收：读取 README 第一行");const source=(await f.app.ledger()).data.messages.find(m=>m.requestId==="keyword-source")!;
  const work=await f.app.createWork("xiaocai",{title:"读取 README",goal:"读取 README 的第一行",criteria:["第一行原文"],assignee:"t3code",sourceMessageIds:[source.id]},"source-match");
  assert.equal((await f.app.ledger()).data.assignments.find(a=>a.id===work.assignmentId)!.assignee,"t3code");
 }finally{await f.cleanup();}
});

test("the latest confirmed rule wins when a chat follow-up matches conflicting dispatch rules", async () => {
 const dataDir = await mkdtemp(join(tmpdir(), "deepbot-route-conflict-"));
 const server = await startT3Fixture({ root: dataDir });
 const connector = new T3CodeConnector({ dataDir, url: server.url, token: "secret" });
 const goal = "复查项目 README";
 const mock = mockModels(messages => {
  const last = messages.filter(m => m.role !== "system").at(-1);
  const prompt = content(last);
  if (isWorkerRequest(messages)) return text("已回复测试事项");
  if (last?.role !== "user") return call("pass");
  if (prompt.includes('"text":"这个项目以后交给 T3"')) {
   return call("route_propose", {
    name: "项目交给 T3", directory: dataDir, keywords: ["项目"], assignee: "t3code", askFirst: false,
   });
  }
  if (!prompt.includes('"text":"行，用他再跑一遍"')) return call("pass");
  return call("work_start", {
   title: goal, goal, criteria: ["返回 README 第一行"], folder: dataDir,
   reply: "已发起复查，完成后告诉你",
  });
 });
 let app: DeepBotApp | undefined;
 try {
  const running = app = await DeepBotApp.open({
   dataDir, ...mock, provider: "test", modelId: "test-model",
   storage: new MemoryStorage(), connectors: [connector], debounceMs: 10, tickMs: 20,
  });
  await running.command({
   type: "bot.upsert", requestId: "project-folder",
   bot: { id: "xiaocai", name: "小菜", folders: [dataDir] },
  });
  const rule = {
   id: "project-self", botId: "xiaocai", name: "项目交给 Bot 自己",
   match: { directory: dataDir, keywords: ["项目"] },
   assignee: "self", confirmed: true, enabled: true, askFirst: false,
  };
  await running.command({ type: "rule.upsert", requestId: "old-rule", rule });
  await send(running, "propose-t3", "这个项目以后交给 T3");
  await eventually(async () => (await running.ledger()).data.attentions.some(a => a.kind === "rule"), "new rule proposed");
  const pending = await running.ledger();
  assert.equal(pending.data.rules.length, 1);
  const proposal = pending.data.attentions.find(a => a.kind === "rule")!;
  await running.command({ type: "attention.reply", requestId: "confirm-t3", attentionId: proposal.id, value: "确认" });
  await eventually(async () => !(await running.ledger()).data.typing["dm:xiaocai"], "rule turn ended");
  await send(running, "rerun", "行，用他再跑一遍");
  await eventually(async () => (await running.ledger()).data.assignments.length === 1, "chat work assigned");
  const l = await running.ledger();
  assert.equal(l.data.assignments[0]?.assignee, "t3code");
  await eventually(() => server.state.launches === 1, "T3 MCP launch received");
  const bot = l.data.bots.find(b => b.id === rule.botId)!;
  await send(running, "explicit-self", "这次你自己来");
  const next = await running.ledger();
  const source = next.data.messages.find(m => m.requestId === "explicit-self")!;
  assert.equal(running.route(next, bot, goal, dataDir, "t3code", [source.id]).assignee, "self");
  const t3Rule = next.data.rules.find(r => r.assignee === "t3code")!;
  await running.command({ type: "rule.upsert", requestId: "disable-t3", rule: { ...t3Rule, enabled: false } });
  const disabled = await running.ledger();
  const rerun = disabled.data.messages.find(m => m.requestId === "rerun")!;
  assert.equal(running.route(disabled, bot, goal, dataDir, undefined, [rerun.id]).assignee, "self");
  assert.equal(running.route(disabled, bot, goal, dataDir, "t3code", [rerun.id]).assignee, "t3code");
  await running.command({ type: "rule.upsert", requestId: "enable-t3", rule: t3Rule });
  await running.command({ type: "rule.upsert", requestId: "edit-older-rule", rule: { ...rule, askFirst: true } });
  const afterEdit = await running.ledger();
  assert.deepEqual(afterEdit.data.rules.map(r => r.id), [rule.id, t3Rule.id]);
  assert.deepEqual(
    (() => { const { assignee, askFirst, reason } = running.route(afterEdit, bot, goal, dataDir, undefined, [rerun.id]); return { assignee, askFirst, reason }; })(),
    { assignee: "t3code", askFirst: false, reason: "rule" },
  );
  await running.command({ type: "rule.upsert", requestId: "disable-t3-again", rule: { ...t3Rule, enabled: false } });
  const { assignee, askFirst, reason } = running.route(await running.ledger(), bot, goal, dataDir, undefined, [rerun.id]);
  assert.deepEqual({ assignee, askFirst, reason }, { assignee: "self", askFirst: true, reason: "rule" });
 } finally {
  await app?.close();
  await server.close();
  await rm(dataDir, { recursive: true, force: true });
 }
});

test("cancellation while executor availability is pending prevents a late launch",async()=>{
 let release!:()=>void;const held=new Promise<void>(r=>release=r);let checking=false;
 class SlowExecutor extends FixtureConnector{calls=0;override async available(){if(++this.calls>1){checking=true;await held;}return super.available();}}
 const executor=new SlowExecutor();const f=await fixture({connectors:[executor]});try{
  const w=await openWork(f.app,"late-start");await eventually(()=>checking,"availability check in progress");
  await f.app.command({type:"work.cancel",workId:w.id,requestId:"cancel-before-launch"});release();await sleep(100);
  assert.equal(executor.starts,0);assert.equal((await f.app.ledger()).data.works.find(x=>x.id===w.id)!.phase,"cancelled");
 }finally{release();await f.cleanup();}
});

test("self cancellation stops the live conversation after the tracker ends, including its bash descendants", async () => {
 let targetCalls = 0;
 const f = await fixture({ script: messages => {
  const prompt = content(messages.filter(m => m.role === "user").at(-1));
  const last = messages.at(-1);
  if (!isWorkerRequest(messages)) return call("pass");
  if (prompt.includes("cancel-live-self")) {
   targetCalls++;
   if (last?.role === "toolResult") return call("bash", { command: "echo late > cancelled-followup" });
   return call("bash", { command: "(sleep 1.5; echo late > cancelled-child) & echo $! > child-started; wait" });
  }
  if (last?.role === "toolResult") return text("peer finished");
  return call("bash", { command: "sleep 1.6; echo ok > peer-finished" });
 } });
 try {
  const target = await openWork(f.app, "cancel-live-self", "self");
  const peer = await openWork(f.app, "keep-live-self", "self");
  const workspace = f.app.workspaceOf("xiaocai");
  await eventually(() => stat(join(workspace, "child-started")), "actual bash child starts");
  const assignment = (await f.app.ledger()).data.assignments.find(a => a.id === target.assignmentId)!;
  const tracker = Number(assignment.taskId) as Parameters<typeof f.app["harness"]["waitForTask"]>[0];
  // Force the ordering from the incident: the poller sees the ended ledger first.
  const processEffect = f.app.processEffect.bind(f.app);
  f.app.processEffect = async id => {
   if (id === `cancel:${assignment.id}`)
    await f.app["harness"].waitForTask(tracker, { ...ctx, abortSignal: AbortSignal.timeout(3000) });
   return processEffect(id);
  };
  const command = { type: "work.cancel", requestId: "stop-live-self", workId: target.id };
  await f.app.command(command);
  await f.app["harness"].waitForTask(tracker, { ...ctx, abortSignal: AbortSignal.timeout(3000) });
  await f.app.command(command);
  await f.app.command({ ...command, requestId: "retry-stop-live-self" });
  await eventually(() => stat(join(workspace, "peer-finished")), "parallel self work keeps executing");
  assert.equal(await readFile(join(workspace, "peer-finished"), "utf8"), "ok\n");
  await assert.rejects(stat(join(workspace, "cancelled-child")), { code: "ENOENT" });
  await assert.rejects(stat(join(workspace, "cancelled-followup")), { code: "ENOENT" });
  assert.equal(targetCalls, 1);
  assert.equal((await f.app.sessionLive(assignment.sessionRef!.conversationId))?.run, undefined);
  await f.app.acceptReport({
   id: "late-ready-after-stop", assignmentId: assignment.id, kind: "ready", text: "late",
   evidence: [{ text: "stale artifact" }], createdAt: Date.now(),
  });
  const ledger = await f.app.ledger();
  assert.equal(ledger.data.works.find(w => w.id === target.id)?.phase, "cancelled");
  assert.equal(ledger.data.works.find(w => w.id === target.id)?.artifactIds.length, 0);
  assert.equal(ledger.data.works.find(w => w.id === peer.id)?.state, "open");
 } finally { await f.cleanup(); }
});

test("self cancellation during agent setup prevents the first conversation and model request", async () => {
 let release!: () => void;
 const held = new Promise<void>(resolve => { release = resolve; });
 let configuring = false;
 const f = await fixture();
 try {
  const agent = f.app.workerAgent.bind(f.app);
  f.app.workerAgent = async (brief, executor) => {
   if (brief.goal === "cancel-before-self-ref") {
    configuring = true;
    await held;
   }
   return agent(brief, executor);
  };
  const work = await openWork(f.app, "cancel-before-self-ref", "self");
  await eventually(() => configuring, "self setup in flight");
  await f.app.command({ type: "work.cancel", workId: work.id, requestId: "stop-before-self-ref" });
  release();
  const assignment = (await f.app.ledger()).data.assignments.find(a => a.id === work.assignmentId)!;
  const tracker = Number(assignment.taskId) as Parameters<typeof f.app["harness"]["waitForTask"]>[0];
  await f.app["harness"].waitForTask(tracker, { ...ctx, abortSignal: AbortSignal.timeout(3000) });
  await eventually(async () => !(await f.app.ledger()).effects.some(e => e.assignmentId === assignment.id), "cancel effect acknowledged");
  const ledger = await f.app.ledger();
  assert.equal(ledger.data.assignments.find(a => a.id === assignment.id)?.sessionRef, undefined);
  assert.ok(!f.mock.calls.some(c => c.model.provider === "self:test"));
 } finally { release(); await f.cleanup(); }
});

test("self cancellation retains an unconfirmed stop and retries until the in-flight model is aborted", async () => {
 let started = false;
 let modelAborted = false;
 const f = await fixture({ script: async (messages, signal) => {
  if (!isWorkerRequest(messages)) return call("pass");
  started = true;
  try { await until(new Promise<void>(() => {}), signal); }
  catch (error) { modelAborted = true; throw error; }
  return text("unexpected answer");
 } });
 try {
  const work = await openWork(f.app, "cancel-model", "self");
  await eventually(() => started, "provider request started");
  const self = f.app.dispatchers.get("self")!;
  const cancel = self.cancel.bind(self);
  let attempts = 0;
  self.cancel = async (ref, reason) => {
   if (++attempts === 1) throw new Error("模拟停止超时");
   await cancel(ref, reason);
  };
  const progress = async () => (await f.app.ledger()).data.works.find(w => w.id === work.id)?.progress;
  await f.app.command({ type: "work.cancel", workId: work.id, requestId: "model-stop" });
  await eventually(async () => (await progress())?.includes("尚未确认"), "pending failure is visible");
  assert.equal(modelAborted, false);
  assert.equal((await f.app.ledger()).effects.filter(e => e.assignmentId === work.assignmentId).length, 1);
  await eventually(async () => await progress() === "后台执行已停止", "confirmed after retry");
  assert.equal(modelAborted, true);
  assert.equal(attempts, 2);
 } finally { await f.cleanup(); }
});

test("self cancellation on startup drains legacy cancelled runs and queued inputs before model recovery", async () => {
 let restarted = false;
 const requests: string[] = [];
 const f = await fixture({ persistent: true, script: async (messages, signal) => {
  const prompt = content(messages.filter(m => m.role === "user").at(-1));
  if (!isWorkerRequest(messages) && prompt !== "legacy queued input") return call("pass");
  const target = prompt.includes("legacy-cancelled-self") || prompt === "legacy queued input";
  requests.push(`${restarted ? "after" : "before"}:${target ? "cancelled" : "peer"}`);
  if (!restarted) await until(new Promise<void>(() => {}), signal);
  return text("peer recovered");
 } });
 let app = f.app;
 try {
  const work = await openWork(app, "legacy-cancelled-self", "self");
  await openWork(app, "legacy-unaffected-self", "self");
  await eventually(() => requests.includes("before:cancelled") && requests.includes("before:peer"), "parallel model requests started");
  const assignment = (await app.ledger()).data.assignments.find(a => a.id === work.assignmentId)!;
  const c = (await app.sessionConversation(assignment.sessionRef!.conversationId))!;
  const queued = await c.submit({ type: "input", content: "legacy queued input", whenBusy: "followUp" }, ctx);
  await app.mutate(l => {
   const w = l.data.works.find(w => w.id === work.id)!;
   Object.assign(w, { state: "ended", phase: "cancelled", outcome: "cancelled", progress: "已取消" });
   const a = l.data.assignments.find(a => a.id === assignment.id)!;
   Object.assign(a, { state: "ended", outcome: "cancelled" });
   a.inputIds.push(`cancel:${a.id}`);
  });
  await app.close();
  restarted = true;
  app = await f.open();
  await eventually(async () => (await app.ledger()).data.works.find(w => w.id === work.id)?.progress === "后台执行已停止", "legacy stop reconciled");
  await eventually(() => reported(app, "peer recovered"), "unrelated run resumed and reported");
  assert.ok(!requests.includes("after:cancelled"));
  assert.equal((await app.sessionSubmissionStatus(String(queued.id)))?.status, "unanswered");
  assert.equal((await app.sessionLive(assignment.sessionRef!.conversationId))?.run, undefined);
 } finally { await app.close(); await rm(f.dataDir, { recursive: true, force: true }); }
});

test("self cancellation of a queued replacement waits for the original execution to stop", async () => {
 let started = false;
 const f = await fixture({ script: async (messages, signal) => {
  if (!isWorkerRequest(messages)) return call("pass");
  started = true;
  await until(new Promise<void>(() => {}), signal);
  return text("unexpected answer");
 } });
 try {
  const work = await openWork(f.app, "cancel-self-replacement", "self");
  await eventually(() => started, "original model request started");
  const self = f.app.dispatchers.get("self")!;
  const cancel = self.cancel.bind(self);
  let allowStop = false;
  self.cancel = async (ref, reason) => {
   if (!allowStop) throw new Error("原执行仍未停止");
   await cancel(ref, reason);
  };
  await f.app.command({ type: "work.reassign", workId: work.id, assignee: "self", requestId: "replace-self" });
  const progress = async () => (await f.app.ledger()).data.works.find(w => w.id === work.id)?.progress;
  await eventually(async () => (await progress())?.includes("尚未确认"), "original stop was not confirmed");
  await f.app.command({ type: "work.cancel", workId: work.id, requestId: "cancel-replacement" });
  const replacement = (await f.app.ledger()).data.assignments.findLast(a => a.workId === work.id)!;
  await eventually(async () => !(await f.app.ledger()).effects.some(e => e.assignmentId === replacement.id), "replacement stop finished");
  assert.notEqual(await progress(), "后台执行已停止");
  assert.equal(replacement.sessionRef, undefined);
  await eventually(async () => (await progress())?.includes("尚未确认"), "original failure remains visible");
  allowStop = true;
  await eventually(async () => await progress() === "后台执行已停止", "both assignments now stopped");
  assert.equal(f.mock.calls.filter(c => c.model.provider === "self:test").length, 1);
 } finally { await f.cleanup(); }
});

test("a report already in the owner's model cannot reopen a cancelled assignment", async () => {
 let release!: () => void;
 const held = new Promise<void>(resolve => { release = resolve; });
 let readingReport = false;
 const f = await fixture({ script: async messages => {
  const prompt = content(messages.filter(m => m.role === "user").at(-1));
  if (messages.at(-1)?.role === "toolResult") return call("pass");
  if (isWorkerRequest(messages)) return call("report_question", { question: "继续吗？" });
  const workId = /"workId":"([^"]+)"/.exec(prompt)?.[1];
  if (!prompt.includes("派活结构化汇报") || !workId) return call("pass");
  readingReport = true;
  await held;
  return call("work_send", { workId, text: "继续" });
 } });
 try {
  const work = await openWork(f.app, "stale-owner-report", "self");
  await eventually(() => readingReport, "report reaches the owner model");
  await f.app.command({ type: "work.cancel", workId: work.id, requestId: "stop-stale-report" });
  release();
  await eventually(() => f.mock.requests.some(m => m.some(item => item.role === "toolResult" &&
   item.toolName === "work_send" && content(item).includes("旧派工的汇报不能变更此事项"))), "stale followup rejected");
  const l = await f.app.ledger();
  assert.equal(l.data.works.find(w => w.id === work.id)?.phase, "cancelled");
  assert.equal(l.data.assignments.filter(a => a.workId === work.id).length, 1);
 } finally { release(); await f.cleanup(); }
});

test("ACP restored permission invalidates its old card and answers the exact new report",async()=>{
 class PermissionExecutor extends FixtureConnector {answers:string[]=[];async respondPermission(_ref:SessionRef,id:string,_approved:boolean){this.answers.push(id);}}
 const executor=new PermissionExecutor("acp:test");const f=await fixture({connectors:[executor]});try{
  const w=await openWork(f.app,"permission-resume","acp:test");await eventually(()=>executor.starts===1,"ACP starts");
  const action={kind:"files" as const,description:"edit file",path:join(f.dataDir,"proof.txt"),content:"same content"};
  await f.app.acceptReport({id:"old-permission",assignmentId:w.assignmentId!,kind:"permission",text:"Approve",action,createdAt:Date.now()});
  await f.app.acceptReport({id:"restored",assignmentId:w.assignmentId!,kind:"progress",text:"restored",invalidatedPermissionIds:["old-permission"],createdAt:Date.now()});
  await f.app.acceptReport({id:"new-permission",assignmentId:w.assignmentId!,kind:"permission",text:"Approve again",action,createdAt:Date.now()});
  let l=await f.app.ledger();assert.equal(l.data.attentions.find(a=>a.id==="report-attention:old-permission")!.state,"resolved");
  await f.app.command({type:"attention.reply",requestId:"approve-new",attentionId:"report-attention:new-permission",value:"批准"});
  await eventually(()=>executor.answers.length===1,"new permission delivered");assert.deepEqual(executor.answers,["new-permission"]);
 }finally{await f.cleanup();}
});

test("a stalled remote supplement never blocks new foreground chat",async()=>{
 let release!:()=>void;const held=new Promise<void>(r=>release=r);let sending=false;
 class SlowSend extends FixtureConnector{override async send(ref:SessionRef,input:{inputId:string;text:string}){sending=true;await held;await super.send(ref,input);}}
 const executor=new SlowSend();const f=await fixture({connectors:[executor],script:messages=>{
  const prompt=content(messages.filter(m=>m.role==="user").at(-1));if(messages.at(-1)?.role==="toolResult")return call("pass");
  const workId=/"workId":"([^"]+)"/.exec(prompt)?.[1];if(workId&&prompt.includes("补充要求"))return call("work_send",{workId,text:"补充要求"});
  return text(`收到：${prompt.split("\n\n当前事项看板")[0]}`);
 }});try{
  const w=await openWork(f.app,"slow-remote");await eventually(()=>executor.starts===1,"remote starts");
  await f.app.command({type:"message.send",requestId:"supplement",botId:"xiaocai",threadId:"dm:xiaocai",workId:w.id,text:"补充要求"});await eventually(()=>sending,"remote send held");
  await send(f.app,"free-chat","我还可以聊天");await eventually(async()=>(await f.app.ledger()).data.messages.some(m=>m.author.kind==="bot"&&m.text.includes("我还可以聊天")),"foreground while remote held");
  release();await eventually(()=>executor.records.get(w.assignmentId!)!.inputs.length===1,"supplement finishes once");
 }finally{release();await f.cleanup();}
});

test("a replacement waits for an executor that cannot cancel to actually settle",async()=>{
 class Unstoppable extends FixtureConnector{settled=false;override capabilities(){return{...super.capabilities(),cancel:false};}async isSettled(){return this.settled;}}
 const first=new Unstoppable("uncancellable"),second=new FixtureConnector("replacement");const f=await fixture({connectors:[first,second]});try{
  const w=await openWork(f.app,"handoff-wait","uncancellable");await eventually(()=>first.starts===1,"old executor starts");
  await f.app.command({type:"work.reassign",workId:w.id,assignee:second.id,requestId:"replace"});await sleep(150);assert.equal(second.starts,0);
  first.settled=true;await eventually(()=>second.starts===1,"actual old completion releases replacement");
 }finally{first.settled=true;await f.cleanup();}
});

test("essential memory keeps its source across restart and stays private to its bot",async()=>{
 const f=await fixture({persistent:true,script:messages=>{const last=messages.filter(m=>m.role!=="system").at(-1);const prompt=content(messages.filter(m=>m.role==="user").at(-1));if(last?.role==="toolResult")return call("pass");if(prompt.includes('"text":"save essential"')){const id=/"messageId":"([^"]+)"/.exec(prompt)![1]!;return call("memory_set",{text:"用户偏好清晨摘要",sourceMessageIds:[id]});}return text("memory context received");}});let reopened:DeepBotApp|undefined;try{
  await send(f.app,"memory-source","save essential");await eventually(async()=>(await f.app.ledger()).data.memories.length===1,"memory persisted");await f.app.close();
  reopened=await f.open();const memory=(await reopened.ledger()).data.memories[0]!;assert.equal(memory.revision,1);assert.ok(memory.sourceMessageIds.length===1);
  await send(reopened,"read-memory","read memory");await eventually(()=>f.mock.requests.some(r=>content(r.filter(m=>m.role==="user").at(-1)).includes('"text":"read memory"')),"owner request");
  const ownerReq=f.mock.requests.at(-1)!;
  assert.match(activeStateSection(ownerReq),/用户偏好清晨摘要/);
  assert.doesNotMatch(content(ownerReq.filter(m=>m.role==="user").at(-1)),/essential 记忆：/);
  await send(reopened,"second-chat","second chat");await eventually(()=>f.mock.requests.some(r=>content(r.filter(m=>m.role==="user").at(-1)).includes('"text":"second chat"')),"second owner request");
  const secondReq=f.mock.requests.at(-1)!;
  const stateEntries=(msgs:ModelMessage[])=>msgs.filter(m=>m.role==="system"&&m.sections&&"deepbot_state" in m.sections).length;
  assert.equal(stateEntries(secondReq),stateEntries(ownerReq),"state section is not duplicated across turns");
  await reopened.command({type:"bot.upsert",requestId:"memory-other",bot:{id:"private-other",name:"另一个"}});await send(reopened,"other-memory","check other","private-other");await eventually(()=>content(f.mock.requests.at(-1)!.filter(m=>m.role==="user").at(-1)).includes('"text":"check other"'),"other request");
  const otherReq=f.mock.requests.at(-1)!;
  assert.doesNotMatch(activeStateSection(otherReq),/用户偏好清晨摘要/);
  assert.doesNotMatch(content(otherReq.filter(m=>m.role==="user").at(-1)),/用户偏好清晨摘要/);
 }finally{if(reopened)await reopened.close();else await f.app.close();await rm(f.dataDir,{recursive:true,force:true});}
});

test("foreground tool budget hands unfinished work to one background assignment",async()=>{
 const f=await fixture({script:messages=>{const prompt=content(messages.filter(m=>m.role==="user").at(-1));if(isWorkerRequest(messages))return text("后台收到未完成请求");if(prompt.includes("派活结构化汇报"))return call("pass");return call("current_time");}});try{
  await f.app.command({type:"settings.update",requestId:"budget",settings:{foregroundMaxTurns:2}});await send(f.app,"budget-input","需要持续处理的工作");
  await eventually(async()=>(await f.app.ledger()).data.works.length===1,"budget transfer");await eventually(async()=>(await f.app.ledger()).data.assignments.some(a=>a.state==="running"),"background continues");
  const l=await f.app.ledger();assert.equal(l.data.works.length,1);assert.equal(l.data.assignments[0]!.assignee,"self");assert.match(l.data.works[0]!.goal,/需要持续处理/);
 }finally{await f.cleanup();}
});

test("work runs in a remembered project folder, else in the Bot's own workspace, never in an unknown folder",async()=>{
 const executor=new FixtureConnector();const f=await fixture({connectors:[executor],debounceMs:1000});
 const project=await mkdtemp(join(tmpdir(),"deepbot-project-")),unknown=await mkdtemp(join(tmpdir(),"deepbot-unknown-"));try{
  let l=await f.app.ledger();const bot=l.data.bots.find(b=>b.id==="xiaocai")!;
  assert.equal(bot.workspace,join(f.dataDir,"bots","xiaocai","workspace"));assert.deepEqual(bot.folders,[]);
  assert.equal(l.data.sharedFolder,join(f.dataDir,"shared"));
  assert.ok((await stat(bot.workspace)).isDirectory());assert.ok((await stat(l.data.sharedFolder)).isDirectory());
  const loose=await f.app.createWork("xiaocai",{title:"写诗",goal:"写一首诗",criteria:["一首诗"],assignee:"fixture"},"loose");
  assert.equal(loose.cwd,bot.workspace);
  await assert.rejects(f.app.createWork("xiaocai",{title:"改代码",goal:"改代码",criteria:["测试通过"],assignee:"fixture",folder:unknown},"unknown"),/folder_remember/);
  const real=await f.app.setFolder("xiaocai",project,true);assert.equal(real,await realpath(project));
  await f.app.setFolder("xiaocai",project,true);assert.deepEqual((await f.app.ledger()).data.bots[0]!.folders,[real],"remembering twice keeps one entry");
  const work=await f.app.createWork("xiaocai",{title:"改代码",goal:"改代码",criteria:["测试通过"],assignee:"fixture",folder:project},"project");
  assert.equal(work.cwd,real);assert.equal(work.scope,real);
  await eventually(()=>executor.records.has(work.assignmentId!),"project work dispatched");
  const brief=executor.records.get(work.assignmentId!)!.brief;assert.equal(brief.cwd,real);assert.equal(brief.botName,"小菜");
  const child=await f.app.createWork("xiaocai",{title:"子事项",goal:"补测试",criteria:["有测试"],assignee:"fixture",parentWorkId:work.id},"child");
  assert.equal(child.cwd,real,"a child work stays in its parent's folder");
  await f.app.setFolder("xiaocai",project,false);l=await f.app.ledger();assert.deepEqual(l.data.bots[0]!.folders,[]);
  await assert.rejects(f.app.setFolder("xiaocai",project,false),/没有关联/);
  await assert.rejects(f.app.command({type:"bot.upsert",requestId:"old-cwd",bot:{id:"xiaocai",name:"小菜",cwd:project}}),/关联文件夹/);
 }finally{await f.cleanup();await rm(project,{recursive:true,force:true});await rm(unknown,{recursive:true,force:true});}
});

test("a ledger from before connectors keeps the Bot's directory as a folder and renames executor fields",async()=>{
 const executor=new FixtureConnector("t3code");const f=await fixture({persistent:true,connectors:[executor],debounceMs:1000});let reopened:DeepBotApp|undefined;try{
  const w=await openWork(f.app,"legacy","t3code");await eventually(()=>executor.records.has(w.assignmentId!),"legacy work started");
  await f.app.command({type:"rule.upsert",requestId:"legacy-rule",rule:{id:"r",botId:"xiaocai",name:"代码",match:{keywords:["代码"]},assignee:"t3code",askFirst:false,enabled:true,confirmed:true}});
  await f.app.mutate(l=>{
   const { connectors: _connectors, ...data } = l.data;
   const legacy = {
     ...data,
     executors: [],
     bots: data.bots.map(({ folders: _folders, workspace: _workspace, maxConcurrent: _maxConcurrent, ...bot }) =>
       ({ ...bot, cwd: f.dataDir, enabledExecutors: ["self", "t3code"] })),
     assignments: data.assignments.map(({ assignee, sessionRef, brief, ...assignment }) => {
       assert.ok(sessionRef);
       const { assignee: sessionExecutor, ...ref } = sessionRef;
       const { botName: _botName, ...legacyBrief } = brief;
       return { ...assignment, executorId: assignee, sessionRef: { ...ref, executorId: sessionExecutor }, brief: legacyBrief };
     }),
     rules: data.rules.map(({ assignee, ...rule }) => ({ ...rule, executorId: assignee })),
     works: data.works.map(({ cwd: _cwd, ...work }) => work),
   };
   Object.assign(l, { data: legacy });
  });
  await f.app.close();reopened=await f.open();
  const l=await reopened.ledger();const bot=l.data.bots[0]!,a=l.data.assignments[0]!;
  assert.equal(bot.maxConcurrent, 10);
  assert.deepEqual(bot.folders,[f.dataDir]);assert.equal(bot.workspace,join(f.dataDir,"bots","xiaocai","workspace"));
  assert.equal("cwd" in bot,false);assert.equal("enabledExecutors" in bot,false);assert.equal("executors" in l.data,false);
  assert.equal(a.assignee,"t3code");assert.equal(a.sessionRef!.assignee,"t3code");assert.equal("executorId" in a,false);assert.equal(a.brief.botName,"小菜");
  assert.equal(l.data.rules[0]!.assignee,"t3code");assert.equal(l.data.works[0]!.cwd,a.brief.cwd);
  assert.equal(l.data.connectors[0]!.id,"t3code");
 }finally{if(reopened)await reopened.close();else await f.app.close();await rm(f.dataDir,{recursive:true,force:true});}
});

/** Tools offered to the model, as the request's system messages add and remove them. */
function offeredTools(messages: ModelMessage[]) {
 const names = new Set<string>();
 for (const message of messages) {
  if (message.role !== "system") continue;
  for (const tool of message.toolsAdded ?? []) names.add(tool.name);
  for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
 }
 return [...names].sort();
}
class ToolConnector implements Connector {
 readonly id="fake";calls:{name:string;args:unknown}[]=[];
 async status():Promise<ConnectorStatus>{return{id:this.id,name:"假服务",transport:"mcp",builtin:false,description:"测试用的 100 个工具",available:true,tools:100};}
 async tools(){return Array.from({length:100},(_,i)=>({name:`tool_${i}`,description:`第 ${i} 个工具`,inputSchema:{type:"object",properties:{x:{type:"number"}}}}));}
 async callTool(name:string,args:Record<string,unknown>){this.calls.push({name,args});return{echo:name,x:args.x};}
}
test("connector tools are reached through the one code mode tool, so the model's function list does not grow",async()=>{
 const plain=await fixture();let baseline:string[];try{
  await send(plain.app,"baseline","你好");await eventually(()=>plain.mock.requests.length>0,"baseline request");baseline=offeredTools(plain.mock.requests[0]!);
 }finally{await plain.cleanup();}
 const tools=new ToolConnector();
 const f=await fixture({connectors:[tools],script:messages=>{
  const last=messages.at(-1);
  if(last?.role==="toolResult")return last.toolName==="codemode"?text(`脚本结果：${content(last)}`):call("pass");
  return call("codemode",{code:"const r = await tools.mcp__fake__tool_7({ x: 42 });\ntext(JSON.stringify(r));"});
 }});try{
  await send(f.app,"codemode","查一下假服务");
  await eventually(async()=>(await f.app.ledger()).data.messages.some(m=>m.author.kind==="bot"&&m.text.startsWith("脚本结果")),"script answer",10000);
  assert.deepEqual(tools.calls,[{name:"tool_7",args:{x:42}}]);
  const offered=offeredTools(f.mock.requests[0]!);
  assert.deepEqual(offered,baseline,"100 connector tools add no function to the model's list");
  assert.ok(offered.includes("codemode"));assert.ok(offered.includes("work_start"),"core tools stay function calls");assert.ok(!offered.some(n=>n.startsWith("mcp__")));
  const answer=(await f.app.ledger()).data.messages.find(m=>m.text.startsWith("脚本结果"))!.text;assert.match(answer,/"echo":"tool_7"/);assert.match(answer,/42/);
  const status=(await f.app.ledger()).data.connectors.find(c=>c.id==="fake")!;assert.equal(status.tools,100);assert.equal(status.dispatch,undefined);
  await assert.rejects(f.app.createWork("xiaocai",{title:"x",goal:"x",criteria:["x"],assignee:"fake"},"tools-only"),/只提供工具/);
 }finally{await f.cleanup();}
});

test("managed MCP grants migrate and govern real foreground and background HTTP calls across restart", async () => {
 const dataDir = await mkdtemp(join(tmpdir(), "deepbot-mcp-access-"));
 let held = Promise.withResolvers<void>();
 const service = await startManagedMcpFixture({ onCall: async incoming => {
  if (incoming.args.hold === true) await held.promise;
 } });
 const scriptResults = new Map<string, string>();
 let target = "legacy";
 const knownTool = "mcp__legacy__mcp_test_echo";
 let holdCall = false;
 const mock = mockModels(messages => {
  const last = messages.findLast(message => message.role !== "system");
  const prompt = content(messages.findLast(message => message.role === "user"));
  const marker = /\n目标：MCP验收 ([\w-]+)(?:\n|$)/.exec(prompt)?.[1] ??
   /\n本批事件：\n[^\n]*"text":"MCP验收 ([\w-]+)"/.exec(prompt)?.[1];
  if (!marker) return last?.role === "toolResult" || prompt.includes("派活结构化汇报") ? call("pass") : text("收到");
  if (last?.role === "toolResult" && last.toolName === "codemode") {
   scriptResults.set(marker, content(last));
   return text(`连接验收结果：${content(last)}`);
  }
  const code = `
    const catalog = await searchTools("mcp_test_echo", { namespace: ${JSON.stringify(target)} });
    const detail = await describeTool(catalog[0]?.name ?? ${JSON.stringify(knownTool)});
    const namespace = await describeNamespace(${JSON.stringify(target)});
    text(JSON.stringify({ hits: catalog.length, detail: !!detail, namespace: !!namespace }));
    const name = catalog[0]?.name ?? ${JSON.stringify(knownTool)};
    try { text(JSON.stringify(await tools[name]({ hold: ${holdCall} }))); }
    catch { text("CALL_DENIED"); }
    if (${holdCall}) {
      try { text(JSON.stringify(await tools[name]({ hold: false }))); }
      catch { text("STALE_CALL_DENIED"); }
    }
  `;
  return call("codemode", {code});
 });
 const events: AgentMessage[] = [];
 const open = () => DeepBotApp.open({
  dataDir, ...mock, provider: "test", modelId: "test-model", tickMs: 20, debounceMs: 0,
  mcp: readConnectorsConfig(dataDir, {}).mcp, emit: event => events.push(event),
 });
 let app = await open();
 const configPath = join(dataDir, "connectors.json");
 const existing = { t3: { savedToken: "private-t3-fixture" }, acp: [{ id: "existing", command: process.execPath }] };
 const status = async (id: string) => (await app.ledger()).data.connectors.find(item => item.id === id);
 const submit = (cmd: { requestId: string; type: string } & Record<string, unknown>) => connectorCommand(app, events, cmd);
 const save = (requestId: string, botIds: string[], allowNewBots: boolean, config = {}) =>
  submit({ type: "connector.mcp.save", requestId, connectorId: target, name: "Legacy MCP", access: { botIds, allowNewBots }, ...config });
 const makeBot = (id: string, hidden = false) => app.command({ type: "bot.upsert", requestId: `create-${id}`, bot: { id, name: id, hidden } });
 const waitResult = async (marker: string) => {
  const result = () => scriptResults.get(marker);
  await eventually(() => result(), marker);
  return result()!;
 };
 const expectedCatalog = (visible: boolean) => visible
  ? /"hits":1,"detail":true,"namespace":true/ : /"hits":0,"detail":false,"namespace":false/;
 try {
  await makeBot("hidden", true);
  await app.mutate(ledger => { delete ledger.mcpPolicies; });
  await app.close();
  await writeFile(configPath, JSON.stringify({ ...existing, mcp: [
   { id: "legacy", name: "Legacy MCP", url: service.origin + "/alpha" },
   { id: "legacy-stdio", name: "Legacy stdio", command: process.execPath, args: [join(import.meta.dirname, "../test/fixtures/mcp-stdio.mjs")] },
  ] }), { mode: 0o600 });
  app = await open();
  assert.deepEqual((await status("legacy"))?.mcp?.botIds, ["xiaocai", "hidden"]);
  assert.equal((await status("legacy"))?.mcp?.allowNewBots, false);
  assert.deepEqual((await status("legacy-stdio"))?.mcp, {
   kind: "stdio", enabled: true, hasCredential: false, botIds: ["xiaocai", "hidden"], allowNewBots: false,
  });
  assert.equal((await status("legacy-stdio"))?.tools, 2);
  await makeBot("new-denied");
  await send(app, "front-ok", "MCP验收 front-ok", "hidden");
  const allowedFront = await waitResult("front-ok");
  assert.match(allowedFront, expectedCatalog(true));
  assert.match(allowedFront, /MCP_ECHO_OK/);
  assert.match(activeStateSection(mock.requests.find(messages => messages.some(message => content(message).includes("front-ok")))!), /Legacy MCP/);
  await send(app, "front-denied", "MCP验收 front-denied", "new-denied");
  const deniedFront = await waitResult("front-denied");
  assert.match(deniedFront, expectedCatalog(false));
  assert.match(deniedFront, /CALL_DENIED/);
  assert.ok(!activeStateSection(mock.requests.find(messages => messages.some(message => content(message).includes("front-denied")))!).includes("Legacy MCP"));

  await openWork(app, "MCP验收 worker-ok", "self");
  const allowedWorker = await waitResult("worker-ok");
  assert.match(allowedWorker, expectedCatalog(true));
  assert.match(allowedWorker, /MCP_ECHO_OK/);
  await app.createWork("new-denied", { title: "MCP验收 worker-denied", goal: "MCP验收 worker-denied", criteria: ["检查目录"], assignee: "self" }, "worker-no-access");
  const deniedWorker = await waitResult("worker-denied");
  assert.match(deniedWorker, expectedCatalog(false));
  assert.match(deniedWorker, /CALL_DENIED/);
  assert.equal(service.calls.length, 2, "only the allowed front and worker reached the service");

  holdCall = true;
  await send(app, "held", "MCP验收 held-call", "hidden");
  await eventually(() => service.calls.some(call => call.args.hold), "first script call reached the service");
  assert.equal((await save("revoke", [], true))?.type, "ack");
  held.resolve();
  const completed = await waitResult("held-call");
  holdCall = false;
  assert.match(completed, /MCP_ECHO_OK/);
  assert.match(completed, /STALE_CALL_DENIED/);
  assert.equal(service.calls.length, 3);
  await makeBot("new-allowed");
  assert.deepEqual((await status("legacy"))?.mcp?.botIds, ["new-allowed"]);
  assert.equal((await save("default-off", ["new-allowed"], false))?.type, "ack");
  await makeBot("later-denied");
  assert.deepEqual((await status("legacy"))?.mcp?.botIds, ["new-allowed"]);

  const disconnect = (requestId: string, enabled: boolean) =>
   submit({ type: "connector.mcp.connect", requestId, connectorId: "legacy", enabled });
  held = Promise.withResolvers<void>();
  holdCall = true;
  await send(app, "held-disconnect", "MCP验收 held-disconnect", "new-allowed");
  await eventually(() => service.calls.length === 4, "call in flight before disconnect");
  assert.equal((await disconnect("disconnect", false))?.type, "ack");
  held.resolve();
  const drained = await waitResult("held-disconnect");
  holdCall = false;
  assert.match(drained, /MCP_ECHO_OK/);
  assert.match(drained, /STALE_CALL_DENIED/);
  assert.equal(service.calls.length, 4);
  await app.close();
  app = await open();
  assert.equal((await status("legacy"))?.available, false);
  assert.deepEqual((await status("legacy"))?.mcp?.botIds, ["new-allowed"]);
  await send(app, "disconnected", "MCP验收 during-disconnect", "new-allowed");
  assert.match(await waitResult("during-disconnect"), expectedCatalog(false));
  assert.equal(service.calls.length, 4);
  assert.equal((await disconnect("reconnect", true))?.type, "ack");
  await send(app, "reconnected", "MCP验收 after-reconnect", "new-allowed");
  assert.match(await waitResult("after-reconnect"), /MCP_ECHO_OK/);

  const add = { type: "connector.mcp.save", requestId: "add", name: "Second MCP",
   url: service.origin + "/protected", token: "synthetic-mcp-token", access: { botIds: [], allowNewBots: false } };
  assert.equal((await submit(add))?.type, "ack");
  assert.equal((await submit(add))?.type, "ack");
  const second = (await app.ledger()).data.connectors.find(item => item.name === "Second MCP")!;
  assert.notEqual(second.id, "legacy");
  assert.equal(second.available, true);
  assert.deepEqual(second.mcp?.botIds, []);
  assert.equal((await save("failed-endpoint", [], true, { url: service.origin + "/missing" }))?.type, "error");
  assert.deepEqual((await status("legacy"))?.mcp?.botIds, ["new-allowed"]);
  assert.equal((await status("legacy"))?.mcp?.allowNewBots, false);
  assert.equal((await status("legacy"))?.available, true);
  assert.equal((await save("clear-legacy", [], false))?.type, "ack");
  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.t3, existing.t3);
  assert.deepEqual(saved.acp, existing.acp);
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(events).includes("synthetic-mcp-token"));
  assert.ok(!JSON.stringify(await app.ledger()).includes("synthetic-mcp-token"));

  await app.close();
  app = await open();
  assert.deepEqual((await status("legacy"))?.mcp?.botIds, []);
  assert.deepEqual((await status(second.id))?.mcp?.botIds, []);
  assert.equal((await status(second.id))?.available, true);
  await send(app, "restart-denied", "MCP验收 after-restart-empty", "new-allowed");
  assert.match(await waitResult("after-restart-empty"), expectedCatalog(false));
  assert.equal(service.calls.length, 5, "revoked, disconnected and empty-list requests never reached either service");

  target = second.id;
  assert.equal((await save("grant-second", ["new-allowed"], false, { name: "Second MCP" }))?.type, "ack");
  await send(app, "second-allowed", "MCP验收 second-allowed", "new-allowed");
  assert.match(await waitResult("second-allowed"), /MCP_ECHO_OK/);
  assert.equal(service.calls.at(-1)?.service, "/protected");

  assert.equal((await save("second-revision", ["new-allowed"], true, { name: "Second MCP", token: "synthetic-mcp-token" })).type, "ack");
  const beforeDelete = service.calls.length;
  held = Promise.withResolvers<void>();
  holdCall = true;
  await send(app, "held-delete", "MCP验收 held-delete", "new-allowed");
  await eventually(() => service.calls.length === beforeDelete + 1, "call in flight before deletion");
  const remove = { type: "connector.delete", kind: "mcp", connectorId: second.id, requestId: "delete-mcp" };
  assert.equal((await submit(remove)).type, "ack");
  assert.equal(await status(second.id), undefined);
  assert.equal((await app.ledger()).mcpPolicies?.some(p => p.id === second.id), false);
  held.resolve();
  const completedBeforeClose = await waitResult("held-delete");
  assert.match(completedBeforeClose, /MCP_ECHO_OK/);
  assert.match(completedBeforeClose, /STALE_CALL_DENIED/);
  assert.equal(service.calls.length, beforeDelete + 1);
  assert.doesNotMatch(await readFile(configPath, "utf8"), /synthetic-mcp-token|pendingDeletion/);
  await app.close();
  app = await open();
  assert.equal(await status(second.id), undefined);
  assert.equal((await submit(remove)).type, "ack");
  assert.equal((await submit({ type: "connector.mcp.connect", connectorId: second.id, enabled: true, requestId: "reconnect-deleted" })).type, "error");

  target = "legacy";
  assert.equal((await save("edit-legacy-before-delete", ["new-allowed"], true, { token: "legacy-test-token" })).type, "ack");
  await app.close();
  // Simulate exit after the private file has committed, before the ledger transaction.
  const removeLegacy = { ...remove, connectorId: target, requestId: "delete-legacy-mcp" };
  stageConnectorDeletion(dataDir, { id: target, kind: "mcp", requestId: removeLegacy.requestId, digest: fingerprint(removeLegacy) });
  app = await open();
  assert.equal(await status(target), undefined);
  assert.equal((await app.ledger()).mcpPolicies?.some(p => p.id === target), false);
  assert.equal((await submit(removeLegacy)).type, "ack");
  await makeBot("after-deletion");
  holdCall = false;
  await send(app, "after-delete", "MCP验收 after-delete", "after-deletion");
  assert.match(await waitResult("after-delete"), expectedCatalog(false));
  assert.equal(service.calls.length, beforeDelete + 1);
  const persisted = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(persisted.mcp.map((c: { id: string }) => c.id), ["legacy-stdio"]);
  assert.deepEqual(persisted.mcpRevisions, []);
  assert.deepEqual(persisted.t3, existing.t3);
  assert.deepEqual(persisted.acp, existing.acp);
  assert.equal(persisted.pendingDeletion, undefined);
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
 } finally {
  held.resolve();
  await app.close();
  await service.close();
  await rm(dataDir, { recursive: true, force: true });
 }
});

test("file-defined ACP executors can be deleted without touching Codex ACP or launcher settings", async () => {
 const dataDir = await mkdtemp(join(tmpdir(), "deepbot-delete-acp-"));
 const path = join(dataDir, "connectors.json");
 const acp = [
  { id: "codex", command: process.execPath },
  { id: "custom", command: process.execPath, env: { FIXTURE_KEY: "test-custom-acp-secret" } },
 ];
 await writeFile(path, JSON.stringify({ acp }), { mode: 0o600 });
 const mock = mockModels();
 const events: AgentMessage[] = [];
 const open = () => DeepBotApp.open({ dataDir, ...mock, provider: "test", modelId: "test-model",
  connectors: readConnectorsConfig(dataDir, { DEEPBOT_ACP_COMMAND: process.execPath }).acp.map(c => new ACPConnector({ dataDir, ...c })),
  emit: event => events.push(event),
 });
 let app = await open();
 const remove = (id: string) => connectorCommand(app, events, { type: "connector.delete", kind: "executor", connectorId: id, requestId: `delete-${id}` });
 try {
  assert.equal((await remove("acp:codex")).type, "error");
  const launcher = await remove("acp:hermes");
  assert.ok(launcher.type === "error" && launcher.message.includes("外部配置"));
  assert.equal((await remove("acp:custom")).type, "ack");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { acp: [acp[0]] });
  await app.close();
  app = await open();
  assert.deepEqual((await app.ledger()).data.connectors.map(c => c.id), ["acp:codex", "acp:hermes"]);
 } finally {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
 }
});

const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const reported = async (app: DeepBotApp, value: string) => (await app.ledger()).reports.some(r => r.text === value);
test("self runs with the executor settings: thinking, its own context window, images, AGENTS.md and no turn cap",async()=>{
 const f=await fixture({script:messages=>{
  const worker=isWorkerRequest(messages);
  if(worker){
   const rounds=messages.filter(m=>m.role==="toolResult").length;
   if(rounds===0)return call("read",{path:"pixel.png"});
   if(rounds<70)return call("read",{path:"note.txt"});
   return text("七十轮后完成");
  }
  return messages.at(-1)?.role==="toolResult"?call("pass"):text("ok");
 }});try{
  const workspace=join(f.dataDir,"bots","xiaocai","workspace");
  await writeFile(join(f.dataDir,"AGENTS.md"),"外层说明");await writeFile(join(workspace,"AGENTS.md"),"内层说明");await writeFile(join(workspace,"CLAUDE.md"),"有 AGENTS.md 时不读");
  await writeFile(join(workspace,"pixel.png"),Buffer.from(PIXEL_PNG,"base64"));await writeFile(join(workspace,"note.txt"),"x");
  assert.deepEqual((await f.app.ledger()).data.settings.executor,{thinkingLevel:"medium",contextWindow:0,images:true,projectInstructions:true});
  await assert.rejects(f.app.command({type:"settings.update",requestId:"bad-level",settings:{executor:{thinkingLevel:"turbo",contextWindow:0,images:true,projectInstructions:true}}}),/执行器配置无效/);
  await assert.rejects(f.app.command({type:"settings.update",requestId:"bad-window",settings:{executor:{thinkingLevel:"high",contextWindow:1000,images:true,projectInstructions:true}}}),/执行器配置无效/);
  await f.app.command({type:"settings.update",requestId:"executor",settings:{executor:{thinkingLevel:"high",contextWindow:1_000_000,images:true,projectInstructions:true}}});
  await openWork(f.app,"执行器配置","self");
  await eventually(()=>reported(f.app,"七十轮后完成"),"self answers after more than 64 tool rounds",20000);
  const worker=f.mock.calls.filter(c=>c.model.provider==="self:test");
  assert.equal(worker.length,71,"no turn cap cuts the run at 64 rounds");
  assert.equal(worker[0]!.model.contextWindow,1_000_000);assert.equal(worker[0]!.model.reasoning,true);assert.deepEqual(worker[0]!.model.input,["text","image"]);
  assert.equal(worker[0]!.reasoning,"high");
  const prompt=JSON.stringify(worker[0]!.messages.filter(m=>(m.role as string)==="system"));
  assert.ok(prompt.indexOf("外层说明")>=0&&prompt.indexOf("外层说明")<prompt.indexOf("内层说明"),"outer AGENTS.md comes before the inner one");
  assert.ok(!prompt.includes("有 AGENTS.md 时不读"),"CLAUDE.md only stands in where there is no AGENTS.md");
  assert.ok(worker[1]!.messages.some(m=>m.role==="toolResult"&&Array.isArray(m.content)&&m.content.some(x=>x.type==="image")),"the image read reaches the model");
  await send(f.app,"front-chat","你好");await eventually(()=>f.mock.calls.some(c=>c.model.provider==="test"),"front request");
  const front=f.mock.calls.filter(c=>c.model.provider==="test");assert.equal(front[0]!.model.contextWindow,128000);assert.deepEqual(front[0]!.model.input,["text"]);assert.equal(front[0]!.reasoning,undefined,"the Bot's chat model keeps its own settings");
 }finally{await f.cleanup();}
});

test("executor settings off: no reasoning, text only, no project instructions",async()=>{
 const f=await fixture({script:messages=>isWorkerRequest(messages)?text("关闭后完成"):messages.at(-1)?.role==="toolResult"?call("pass"):text("ok")});try{
  await writeFile(join(f.dataDir,"bots","xiaocai","workspace","AGENTS.md"),"不应读取的说明");
  await f.app.command({type:"settings.update",requestId:"executor-off",settings:{executor:{thinkingLevel:"off",contextWindow:0,images:false,projectInstructions:false}}});
  await openWork(f.app,"关闭配置","self");await eventually(()=>reported(f.app,"关闭后完成"),"self answers");
  const worker=f.mock.calls.find(c=>c.model.provider==="self:test")!;
  assert.equal(worker.reasoning,undefined);assert.equal(worker.model.reasoning,false);assert.deepEqual(worker.model.input,["text"]);assert.equal(worker.model.contextWindow,128000,"0 follows the model");
  assert.ok(!JSON.stringify(worker.messages).includes("不应读取的说明"));
 }finally{await f.cleanup();}
});

test("a self run interrupted by a restart resumes on its model alias with a fresh model registry",async()=>{
 const dataDir=await mkdtemp(join(tmpdir(),"deepbot-executor-restart-"));
 const isWorker=(messages:ModelMessage[])=>isWorkerRequest(messages);
 const front=(messages:ModelMessage[])=>messages.at(-1)?.role==="toolResult"?call("pass"):text("ok");
 const first=mockModels((messages,signal)=>isWorker(messages)?new Promise((_,reject)=>signal?.addEventListener("abort",()=>reject(new Error("aborted")))):front(messages));
 const second=mockModels(messages=>isWorker(messages)?text("重启后完成"):front(messages));
 const open=(mock:ReturnType<typeof mockModels>)=>DeepBotApp.open({dataDir,models:mock.models,provider:"test",modelId:"test-model",tickMs:20,debounceMs:10});
 let app=await open(first);try{
  await app.command({type:"settings.update",requestId:"executor",settings:{executor:{thinkingLevel:"low",contextWindow:256000,images:true,projectInstructions:true}}});
  await openWork(app,"重启恢复","self");
  await eventually(()=>first.calls.some(c=>c.model.provider==="self:test"),"self request in flight");
  await app.close();app=await open(second);
  await eventually(()=>reported(app,"重启后完成"),"resumed self run answers");
  const resumed=second.calls.find(c=>c.model.provider==="self:test")!;
  assert.equal(resumed.model.contextWindow,256000);assert.equal(resumed.reasoning,"low");
 }finally{await app.close();await rm(dataDir,{recursive:true,force:true});}
});

test("self runs coding tools in parallel, isolates bash temp/spill files in dataDir/tmp, cleans up when idle, and marks read replay-safe", async () => {
 let step = 0;
 let tmpSaw = "";
 let spillDiag = "";
 const f = await fixture({
  script: (messages) => {
   const isWorker = isWorkerRequest(messages);
   if (!isWorker) return messages.at(-1)?.role === "toolResult" ? call("pass") : text("ok");
   const results = messages.filter((m) => m.role === "toolResult");
   if (step === 0 && results.length === 0) {
    step = 1;
    return [
     ...call("bash", { command: "touch one.ready && for i in $(seq 1 100); do [ -f two.ready ] && break; sleep 0.02; done; test -f two.ready && echo \"TMP=$TMPDIR\"" }),
     ...call("bash", { command: "touch two.ready && for i in $(seq 1 100); do [ -f one.ready ] && break; sleep 0.02; done; test -f one.ready && for n in $(seq 1 2500); do echo \"spill-line-$n\"; done" }),
    ];
   }
   if (results.length >= 2) {
    const texts = results.map(content).join("\n");
    const tmpMatch = /TMP=([^\n]+)/.exec(texts);
    if (tmpMatch) tmpSaw = tmpMatch[1]!.trim();
    const diagMatch = /Full output: ([^\n]+)/.exec(texts);
    if (diagMatch) spillDiag = diagMatch[1]!.trim();
    return text("并行执行与临时目录验证通过");
   }
   return text("异常结束");
  },
 });
 try {
  assert.equal(f.app.codingTools.tools?.find((t) => t.name === "read")?.replay, "safe");
  assert.notEqual(f.app.codingTools.tools?.find((t) => t.name === "write")?.replay, "safe");
  assert.notEqual(f.app.codingTools.tools?.find((t) => t.name === "bash")?.replay, "safe");
  const w = await openWork(f.app, "并行与临时目录", "self");
  await eventually(() => reported(f.app, "并行执行与临时目录验证通过"), "parallel bash tools complete", 10000);
  const expectedTmp = join(f.dataDir, "tmp");
  assert.equal(tmpSaw, expectedTmp);
  assert.ok(spillDiag.startsWith(expectedTmp), `spill path ${spillDiag} must live under ${expectedTmp}`);
  assert.ok((await readdir(expectedTmp)).length > 0, "spill temp dir exists before work ends");
  await f.app.reviewWork(w.id, true, ["并行工具与临时目录核对通过"], "全部完成", "review-parallel");
  await eventually(async () => (await readdir(expectedTmp)).length === 0, "tmp cleaned when self is idle");
 } finally {
  await f.cleanup();
 }
});

test("reopening an ended self work reuses the original conversation, formats a clean brief, and deduplicates executionLog", async () => {
 const connector = new FixtureConnector("other");
 let selfRound = 0;
 const f = await fixture({
  persistent: true,
  connectors: [connector],
  script: (messages) => {
   const user = content(messages.filter((m) => m.role === "user").at(-1));
   const last = messages.at(-1);
   if (isWorkerRequest(messages)) {
    if (last?.role === "toolResult") return text("已写入并返回");
    if (selfRound === 0) {
     selfRound++;
     return call("write", { path: "stage1.txt", content: "v1" });
    }
    return text("原会话续做完成");
   }
   if (user.includes("派活结构化汇报")) {
    const workId = /"workId":"([^"]+)"/.exec(user)?.[1];
    if (last?.role === "toolResult") return call("pass");
    if (workId && user.includes("原会话续做完成")) {
     return call("work_review", { workId, accepted: true, checks: ["续做已完成"], reply: "续做已交付" });
    }
    if (workId && user.includes("已写入并返回")) {
     return call("work_review", { workId, accepted: true, checks: ["第一阶段已完成"], reply: "第一阶段已交付" });
    }
    return call("pass");
   }
   const workId = /"workId":"([^"]+)"/.exec(user)?.[1];
   if (workId && user.includes("追加功能")) {
    return last?.role === "toolResult" ? call("pass") : call("work_send", { workId, text: "追加一节说明" });
   }
   return last?.role === "toolResult" ? call("pass") : text("ok");
  },
 });
 try {
  await f.app.command({
   type: "bot.upsert",
   requestId: "custom-inst",
   bot: { id: "xiaocai", name: "小菜", instructions: "唯一自定义分身指令ABC" },
  });
  const w = await openWork(f.app, "可复用事项", "self");
  await eventually(async () => (await f.app.ledger()).data.works.find((x) => x.id === w.id)?.phase === "done", "first stage done", 10000);
  const firstAssign = (await f.app.ledger()).data.assignments.find((a) => a.workId === w.id)!;
  const firstSelfCall = f.mock.calls.find((c) => c.model.provider === "self:test")!;
  const firstPrompt = content(firstSelfCall.messages.find((m) => m.role === "user"));
  assert.equal(firstPrompt, "Bot：小菜\n\n目标：可复用事项");
  assert.ok(!JSON.stringify(firstSelfCall.messages).includes("唯一自定义分身指令ABC"), "bot instructions stay out of worker system and user prompts");

  await f.app.command({
   type: "message.send",
   requestId: "reopen-self",
   botId: "xiaocai",
   threadId: "dm:xiaocai",
   workId: w.id,
   text: "追加功能",
  });
  await eventually(
   async () => (await f.app.ledger()).data.messages.some((m) => m.workId === w.id && m.text === "续做已交付"),
   "reopened work delivered",
   10000,
  );
  const l = await f.app.ledger();
  const assignments = l.data.assignments.filter((a) => a.workId === w.id);
  assert.equal(assignments.length, 2);
  assert.equal(assignments[1]!.sessionRef?.conversationId, firstAssign.sessionRef?.conversationId, "same conversation reused");
  const reopenedReq = f.mock.calls.filter((c) => c.model.provider === "self:test").at(-1)!;
  const reopenedUsers = reopenedReq.messages.filter((m) => m.role === "user").map(content);
  assert.equal(reopenedUsers.at(-1), "Bot：小菜\n\n目标：追加一节说明", "reopened work sends only bot name and latest confirmed goal when no artifacts exist");
  assert.ok(reopenedUsers.some((t) => t.includes("目标：可复用事项")) && reopenedUsers.some((t) => t.includes("追加一节说明")), "previous history preserved alongside follow-up");
  const log = await f.app.executionLog(w.id);
  assert.equal(new Set(log.items.map((x) => x.entryId)).size, log.items.length, "executionLog deduplicates reused conversation");

  await f.app.command({ type: "work.reassign", requestId: "to-other", workId: w.id, assignee: "other" });
  await eventually(() => connector.starts === 1, "cross-connector reassign uses fresh handoff");
 } finally {
  await f.cleanup();
 }
});

test("self auto-continues truncated length responses and stays waiting when report_question shares a turn", async () => {
 let lengthCount = 0;
 let qTurn = 0;
 const f = await fixture({
  script: (messages) => {
   const user = content(messages.filter((m) => m.role === "user").at(-1));
   const last = messages.at(-1);
   if (isWorkerRequest(messages)) {
    const allUsers = messages.filter((m) => m.role === "user").map(content).join("\n");
    if (allUsers.includes("超长任务")) {
     if (lengthCount === 0) {
      lengthCount++;
      return { content: text("半截未完"), stopReason: "length" };
     }
     return text("续写后全部完成");
    }
    if (allUsers.includes("混合提问")) {
     if (last?.role === "toolResult") {
      if (qTurn === 1) {
       qTurn = 2;
       return text("已提交问题，正在等待答复");
      }
     }
     if (allUsers.includes("答复：使用 JSON")) {
      return text("已按 JSON 完成");
     }
     if (qTurn === 0) {
      qTurn = 1;
      return [...call("report_progress", { text: "前半段完成" }), ...call("report_question", { question: "选哪种格式？" })];
     }
     return text("已按 JSON 完成");
    }
   }
   if (user.includes("派活结构化汇报")) {
    const workId = /"workId":"([^"]+)"/.exec(user)?.[1];
    if (last?.role === "toolResult") return call("pass");
    if (workId && user.includes('"kind":"question"')) {
     return call("work_send", { workId, text: "答复：使用 JSON" });
    }
    return call("pass");
   }
   return last?.role === "toolResult" ? call("pass") : text("ok");
  },
 });
 try {
  const w1 = await openWork(f.app, "超长任务", "self");
  await eventually(() => reported(f.app, "续写后全部完成"), "length response auto-continued to ready", 10000);
  const w1Reports = (await f.app.ledger()).reports.filter((r) => r.assignmentId === w1.assignmentId);
  assert.ok(!w1Reports.some((r) => r.text === "半截未完"), "truncated output must not be emitted as ready");

  const w2 = await openWork(f.app, "混合提问", "self");
  await eventually(() => reported(f.app, "已按 JSON 完成"), "question wait avoided premature ready and finished after reply", 10000);
  const w2Reports = (await f.app.ledger()).reports.filter((r) => r.assignmentId === w2.assignmentId);
  assert.ok(!w2Reports.some((r) => r.kind === "ready" && r.text.includes("等待答复")), "text after mixed report_question must not emit ready");
 } finally {
  await f.cleanup();
 }
});

test("self loads global AGENTS.md and progressive SKILL.md index with inner override", async () => {
 const project = await mkdtemp(join(tmpdir(), "deepbot-skills-proj-"));
 const f = await fixture({
  script: (messages) =>
   isWorkerRequest(messages)
    ? text("技能说明已加载")
    : messages.at(-1)?.role === "toolResult"
      ? call("pass")
      : text("ok"),
 });
 try {
  await writeFile(join(f.dataDir, "AGENTS.md"), "全局规范G");
  await mkdir(join(f.dataDir, "skills", "global-skill"), { recursive: true });
  await writeFile(
   join(f.dataDir, "skills", "global-skill", "SKILL.md"),
   "---\nname: global-skill\ndescription: 全局技能描述\n---\nSKILL_BODY_SECRET\n",
  );
  await mkdir(join(project, ".claude", "skills", "shared-skill"), { recursive: true });
  await writeFile(
   join(project, ".claude", "skills", "shared-skill", "SKILL.md"),
   "---\nname: shared-skill\ndescription: \"被覆盖的描述\"\n---\n",
  );
  await mkdir(join(project, ".deepbot", "skills", "shared-skill"), { recursive: true });
  await writeFile(
   join(project, ".deepbot", "skills", "shared-skill", "SKILL.md"),
   "---\nname: shared-skill\ndescription: |\n  最终生效的技能描述\n---\nSKILL_BODY_SECRET\n",
  );
  await mkdir(join(project, "sub"), { recursive: true });
  await writeFile(join(project, "sub", "AGENTS.md"), "项目内层说明P");
  await f.app.setFolder("xiaocai", project, true);

  await f.app.createWork("xiaocai", { title: "技能检查", goal: "技能检查", criteria: ["完成"], assignee: "self", folder: join(project, "sub") }, "skills-on");
  await eventually(() => reported(f.app, "技能说明已加载"), "self receives global AGENTS and skills", 10000);
  const sysPrompt = JSON.stringify(
   f.mock.calls.find((c) => c.model.provider === "self:test")!.messages.filter((m) => (m.role as string) === "system"),
  );
  assert.ok(sysPrompt.includes("全局规范G") && sysPrompt.indexOf("全局规范G") < sysPrompt.indexOf("项目内层说明P"));
  assert.ok(sysPrompt.includes("global-skill") && sysPrompt.includes("全局技能描述"));
  assert.ok(sysPrompt.includes("shared-skill") && sysPrompt.includes("最终生效的技能描述"));
  assert.ok(!sysPrompt.includes("被覆盖的描述"), "inner .deepbot/skills overrides .claude/skills");
  assert.ok(!sysPrompt.includes("SKILL_BODY_SECRET"), "progressive disclosure keeps body out of system prompt");

  await f.app.command({
   type: "settings.update",
   requestId: "skills-off",
   settings: { executor: { thinkingLevel: "medium", contextWindow: 0, images: true, projectInstructions: false } },
  });
  await f.app.createWork("xiaocai", { title: "关闭说明", goal: "关闭说明", criteria: ["完成"], assignee: "self", folder: join(project, "sub") }, "skills-off");
  await eventually(() => f.mock.calls.filter((c) => c.model.provider === "self:test").length >= 2, "second self run", 10000);
  const offPrompt = JSON.stringify(
   f.mock.calls.filter((c) => c.model.provider === "self:test").at(-1)!.messages.filter((m) => (m.role as string) === "system"),
  );
  assert.ok(!offPrompt.includes("全局规范G") && !offPrompt.includes("可用技能"));
 } finally {
  await f.cleanup();
  await rm(project, { recursive: true, force: true });
 }
});

test("beforeTool blocks out-of-bounds write/edit and disabled files permission while allowing bash", async () => {
 const outsideDir = await mkdtemp(join(tmpdir(), "deepbot-outside-write-"));
 const outsideTarget = join(outsideDir, "blocked.txt");
 const homeTarget = `~/deepbot-blocked-${Date.now()}.txt`;
 let step = 0;
 const f = await fixture({
  script: (messages) => {
   const isWorker = isWorkerRequest(messages);
   if (!isWorker) return messages.at(-1)?.role === "toolResult" ? call("pass") : text("ok");
   const user = content(messages.filter((m) => m.role === "user").at(-1));
   const last = messages.at(-1);
   if (user.includes("关闭文件权限后")) {
    if (last?.role === "toolResult" && last.toolName === "write") {
     return call("bash", { command: "echo bash-still-works" });
    }
    if (last?.role === "toolResult" && last.toolName === "bash") {
     return text("权限关闭测试结束");
    }
    return call("write", { path: "inside-when-disabled.txt", content: "nope" });
   }
   step++;
   if (step === 1) return call("write", { path: outsideTarget, content: "bad" });
   if (step === 2) return call("write", { path: homeTarget, content: "bad" });
   if (step === 3) return call("edit", { path: outsideTarget, edits: [{ oldText: "a", newText: "b" }] });
   if (step === 4) return call("write", { path: "@inside/ok.txt", content: "hello" });
   if (step === 5) return call("edit", { path: "inside/ok.txt", edits: [{ oldText: "hello", newText: "world" }] });
   return text("写边界校验完成");
  },
 });
 try {
  await openWork(f.app, "写边界", "self");
  await eventually(() => reported(f.app, "写边界校验完成"), "write/edit boundary checks complete", 10000);
  assert.equal(await stat(outsideTarget).catch(() => undefined), undefined);
  const wsFile = join(f.dataDir, "bots", "xiaocai", "workspace", "inside", "ok.txt");
  assert.equal(await readFile(wsFile, "utf8"), "world");
  const workerCalls = f.mock.calls.filter((c) => c.model.provider === "self:test");
  const toolResults = workerCalls.at(-1)!.messages.filter((m) => m.role === "toolResult");
  assert.equal(toolResults[0]!.isError, true);
  assert.equal(toolResults[1]!.isError, true);
  assert.equal(toolResults[2]!.isError, true);
  assert.equal(toolResults[3]!.isError, false);
  assert.equal(toolResults[4]!.isError, false);

  await f.app.command({
   type: "settings.update",
   requestId: "disable-files",
   settings: { permissions: { files: false, browser: true, confirmPublish: true, deleteFiles: false } },
  });
  await openWork(f.app, "关闭文件权限后", "self");
  await eventually(() => reported(f.app, "权限关闭测试结束"), "disabled files permission blocks write but keeps bash", 10000);
  const disabledMsgs = f.mock.calls.filter((c) => c.model.provider === "self:test").at(-1)!.messages;
  const disabledToolResults = disabledMsgs.filter((m) => m.role === "toolResult");
  const writeRes = disabledToolResults.find((m) => m.toolName === "write")!;
  const bashRes = disabledToolResults.find((m) => m.toolName === "bash")!;
  assert.equal(writeRes.isError, true);
  assert.match(content(writeRes), /已关闭/);
  assert.equal(bashRes.isError, false);
  assert.match(content(bashRes), /bash-still-works/);
 } finally {
  await f.cleanup();
  await rm(outsideDir, { recursive: true, force: true });
 }
});

test("self explore runs read-only child subagent and handoff resets context cleanly", async () => {
 let exploreReqTools: string[] = [];
 let postHandoffMessages: ModelMessage[] = [];
 const f = await fixture({
  script: (messages) => {
   const isExplore = messages.some((m) => (m.role as string) === "system" && JSON.stringify(m).includes("只读代码探索子代理"));
   if (isExplore) {
    exploreReqTools = offeredTools(messages);
    if (messages.at(-1)?.role === "toolResult") return text("找到标记在 marker.txt:1");
    return call("read", { path: "marker.txt" });
   }
   if (messages.some((m) => m.role === "user" && content(m).startsWith("阶段交接摘要"))) {
    postHandoffMessages = messages;
    return text("交接后完成");
   }
   if (isWorkerRequest(messages)) {
    const last = messages.at(-1);
    if (last?.role === "toolResult" && last.toolName === "explore") {
     return call("handoff", { summary: `探索结论：${content(last)}` });
    }
    return call("explore", { task: "查看 marker.txt" });
   }
   return messages.at(-1)?.role === "toolResult" ? call("pass") : text("ok");
  },
 });
 try {
  await writeFile(join(f.dataDir, "bots", "xiaocai", "workspace", "marker.txt"), "MAGIC_TOKEN_123");
  await openWork(f.app, "探索与交接", "self");
  await eventually(() => reported(f.app, "交接后完成"), "explore and handoff complete", 10000);
  assert.deepEqual(exploreReqTools, ["bash", "read"], "explore child only gets read and bash");
  const postUsers = postHandoffMessages.filter((m) => m.role === "user").map(content);
  assert.equal(postUsers.length, 1, "handoff starts a fresh context");
  assert.match(postUsers[0]!, /MAGIC_TOKEN_123|找到标记在 marker\.txt:1/);
 } finally {
  await f.cleanup();
 }
});

test("self live tool execution and output tail project onto work.progress while running", async () => {
 const f = await fixture({
  script: (messages) => {
   if (!isWorkerRequest(messages)) {
    return messages.at(-1)?.role === "toolResult" ? call("pass") : text("ok");
   }
   const last = messages.at(-1);
   if (last?.role === "toolResult" && last.toolName === "report_progress") {
    return call("bash", { command: "echo 'running step 42'; for i in $(seq 1 150); do [ -f proceed ] && break; sleep 0.02; done" });
   }
   if (last?.role === "toolResult" && last.toolName === "bash") {
    return text("实时进度测试完成");
   }
   return call("report_progress", { text: "阶段一：执行测试" });
  },
 });
 try {
  const w = await openWork(f.app, "实时进度", "self");
  await eventually(async () => {
   const progress = (await f.app.ledger()).data.works.find((x) => x.id === w.id)?.progress ?? "";
   return progress.includes("阶段一：执行测试") && progress.includes("正在执行 bash") && progress.includes("running step 42");
  }, "live progress reflects manual milestone, bash tool, and tail output", 10000);
  await writeFile(join(f.dataDir, "bots", "xiaocai", "workspace", "proceed"), "ok");
  await eventually(() => reported(f.app, "实时进度测试完成"), "live work finishes cleanly", 10000);
 } finally {
  await f.cleanup();
 }
});

test("memory_forget, memory.delete and external connector memory privacy", async () => {
 const connector = new FixtureConnector("ext");
 let badForgetError = "";
 const f = await fixture({
  connectors: [connector],
  script: (messages) => {
   if (isWorkerRequest(messages)) {
    return text("self 收到记忆");
   }
   const last = messages.filter((m) => m.role !== "system").at(-1);
   const prompt = content(messages.filter((m) => m.role === "user").at(-1));
   if (last?.role === "toolResult") {
    if (last.toolName === "memory_forget" && last.isError) badForgetError = content(last);
    return call("pass");
   }
   if (prompt.includes('"text":"add-mem"')) {
    const id = /"messageId":"([^"]+)"/.exec(prompt)![1]!;
    return call("memory_set", { id: "mem-pref", text: "偏好使用 TypeScript", sourceMessageIds: [id] });
   }
   if (prompt.includes('"text":"update-mem"')) {
    const id = /"messageId":"([^"]+)"/.exec(prompt)![1]!;
    return call("memory_set", { id: "mem-pref", text: "偏好使用严格 TypeScript", sourceMessageIds: [id] });
   }
   if (prompt.includes('"text":"forget-bad"')) {
    return call("memory_forget", { id: "mem-other" });
   }
   if (prompt.includes('"text":"forget-pref"')) {
    return call("memory_forget", { id: "mem-pref" });
   }
   return text("ok");
  },
 });
 try {
  await send(f.app, "m-add", "add-mem");
  await eventually(async () => (await f.app.ledger()).data.memories.length === 1, "memory created");
  await send(f.app, "m-upd", "update-mem");
  await eventually(async () => (await f.app.ledger()).data.memories[0]?.revision === 2, "memory updated in place");
  assert.equal((await f.app.ledger()).data.memories.length, 1);
  assert.equal((await f.app.ledger()).data.memories[0]!.text, "偏好使用严格 TypeScript");

  await openWork(f.app, "内部隐私测试", "self");
  await eventually(() => f.mock.calls.some((c) => c.model.provider === "self:test"), "self receives memory");
  const selfPrompt = content(f.mock.calls.find((c) => c.model.provider === "self:test")!.messages.find((m) => m.role === "user"));
  assert.doesNotMatch(selfPrompt, /偏好使用严格 TypeScript/, "self dispatch body does not auto-attach bot memory");

  const extWork = await openWork(f.app, "外部隐私测试", "ext");
  await eventually(() => connector.records.has(extWork.assignmentId!), "external connector dispatched");
  const extBrief = connector.records.get(extWork.assignmentId!)!.brief;
  assert.equal(extBrief.context, "");
  assert.doesNotMatch(briefText(extWork.assignmentId!, extBrief), /偏好使用严格 TypeScript/);

  await f.app.command({ type: "bot.upsert", requestId: "other-bot", bot: { id: "other", name: "其他" } });
  await f.app.command({
   type: "memory.upsert",
   requestId: "other-mem",
   memory: { id: "mem-other", botId: "other", text: "其他 Bot 的秘密", sourceMessageIds: [], revision: 1 },
  });
  await assert.rejects(f.app.command({
   type: "memory.upsert", requestId: "wrong-owner",
   memory: { id: "mem-other", botId: "xiaocai", text: "不应覆盖", sourceMessageIds: [], revision: 1 },
  }), /记忆不属于当前 Bot/);

  await send(f.app, "m-forget-bad", "forget-bad");
  await eventually(() => badForgetError.length > 0, "forgetting another bot memory is rejected");
  assert.match(badForgetError, /不属于当前 Bot|不存在/);

  await send(f.app, "m-forget-pref", "forget-pref");
  await eventually(async () => !(await f.app.ledger()).data.memories.some((m) => m.id === "mem-pref"), "memory forgotten by tool");

  await send(f.app, "m-after-forget", "after-forget");
  await eventually(() => f.mock.requests.some((r) => content(r.filter((m) => m.role === "user").at(-1)).includes('"text":"after-forget"')), "post-forget request");
  const postForgetState = activeStateSection(f.mock.requests.at(-1)!);
  assert.doesNotMatch(postForgetState, /偏好使用严格 TypeScript/);

  await f.app.command({ type: "memory.delete", requestId: "del-other", memoryId: "mem-other" });
  await f.app.command({ type: "memory.delete", requestId: "del-other", memoryId: "mem-other" });
  assert.equal((await f.app.ledger()).data.memories.length, 0);
  await assert.rejects(
   f.app.command({ type: "memory.delete", requestId: "del-missing", memoryId: "missing" }),
   /记忆不存在/,
  );
 } finally {
  await f.cleanup();
 }
});

test("cross-turn handoff carries plain replyTo, timestamps, recent ended works and bot plan messages", async () => {
 const t3 = new FixtureConnector("t3code", "T3 Code");
 let msgAId = "";
 let msgBId = "";
 const f = await fixture({
  connectors: [t3],
  script: (messages) => {
   if (isWorkerRequest(messages)) {
    return text("已完成两步拆分");
   }
   const last = messages.filter((m) => m.role !== "system").at(-1);
   const prompt = content(messages.filter((m) => m.role === "user").at(-1));
   if (last?.role === "toolResult") return call("pass");
   if (prompt.includes('"text":"我想重构配置模块"')) {
    return text("建议拆分为 schema 与 loader 两步");
   }
   if (prompt.includes('"text":"不要用 T3，按这个方案做"')) {
    return call("work_start", {
     reply: "已按昨天定下的方案开始拆分",
     title: "重构配置模块",
     goal: "拆分 schema 与 loader",
     criteria: ["拆分完成并自测"],
     assignee: "self",
     sourceMessageIds: [msgAId, msgBId],
     context: "采用两步拆分方案",
    });
   }
   if (prompt.includes("派活结构化汇报")) {
    const workId = /"workId":"([^"]+)"/.exec(prompt)?.[1];
    if (workId) return call("work_review", { workId, accepted: true, checks: ["拆分完成"], reply: "配置模块拆分已交付" });
   }
   return text("已收到新消息");
  },
 });
 try {
  await send(f.app, "msg-a", "我想重构配置模块");
  await eventually(async () => (await f.app.ledger()).data.messages.some((m) => m.author.kind === "bot" && m.text.includes("schema 与 loader")), "bot reply B ready");
  const ledgerAfterB = await f.app.ledger();
  msgAId = ledgerAfterB.data.messages.find((m) => m.requestId === "msg-a")!.id;
  msgBId = ledgerAfterB.data.messages.find((m) => m.author.kind === "bot" && m.text.includes("schema 与 loader"))!.id;

  await f.app.command({
   type: "message.send",
   requestId: "msg-c",
   botId: "xiaocai",
   threadId: "dm:xiaocai",
   replyTo: msgBId,
   text: "不要用 T3，按这个方案做",
  });
  await eventually(() => f.mock.requests.some((r) => content(r.filter((m) => m.role === "user").at(-1)).includes('"text":"不要用 T3，按这个方案做"')), "turn C arrives");
  const turnCPrompt = content(f.mock.requests.find((r) => content(r.filter((m) => m.role === "user").at(-1)).includes('"text":"不要用 T3，按这个方案做"'))!.filter((m) => m.role === "user").at(-1));
  assert.match(turnCPrompt, /当前时间：\d{4}-\d{2}-\d{2}T/);
  assert.match(turnCPrompt, /"sentAt":"/);
  assert.match(turnCPrompt, new RegExp(`"replyTo":\\{"messageId":"${msgBId}","author":"bot","text":"建议拆分为 schema 与 loader 两步"\\}`));

  await eventually(() => f.mock.calls.some((c) => c.model.provider === "self:test"), "self starts work");
  const selfUser = content(f.mock.calls.find((c) => c.model.provider === "self:test")!.messages.find((m) => m.role === "user"));
  assert.equal(selfUser, "Bot：小菜\n\n目标：拆分 schema 与 loader\n\n背景：采用两步拆分方案");
  assert.doesNotMatch(selfUser, /我想重构配置模块|建议拆分为 schema 与 loader 两步|不要用 T3，按这个方案做/);

  await assert.rejects(
   f.app.createWork("xiaocai", { title: "禁止给 T3", goal: "测试路由", criteria: ["完成"], assignee: "t3code", sourceMessageIds: [msgAId, msgBId] }, "refuse-t3"),
   /不要交给 T3 Code/,
  );

  await eventually(async () => (await f.app.ledger()).data.works.some((w) => w.title === "重构配置模块" && w.outcome === "done"), "work delivered");
  const doneWork = (await f.app.ledger()).data.works.find((w) => w.title === "重构配置模块")!;

  await send(f.app, "msg-d", "再帮我看一下");
  await eventually(() => f.mock.requests.some((r) => content(r.filter((m) => m.role === "user").at(-1)).includes('"text":"再帮我看一下"')), "turn D arrives");
  const turnDPrompt = content(f.mock.requests.at(-1)!.filter((m) => m.role === "user").at(-1));
  assert.match(turnDPrompt, /近期已结束事项：/);
  assert.ok(turnDPrompt.includes(doneWork.id));
  assert.ok(turnDPrompt.includes('"title":"重构配置模块"'));
  assert.ok(turnDPrompt.includes('"outcome":"done"'));
 } finally {
  await f.cleanup();
 }
});

test("history_search finds early messages and ended works within the bot's own thread and resolveModel sets compaction overrides", async () => {
 const toolResults: Record<string, string> = {};
 const worker = new FixtureConnector("worker");
 const f = await fixture({
  connectors: [worker],
  script: (messages) => {
   const last = messages.filter((m) => m.role !== "system").at(-1);
   const prompt = content(messages.filter((m) => m.role === "user").at(-1));
   if (last?.role === "toolResult" && last.toolName === "history_search") {
    if (prompt.includes('"text":"search-all"')) toolResults.all = content(last);
    if (prompt.includes('"text":"search-msgs"')) toolResults.msgs = content(last);
    if (prompt.includes('"text":"search-works"')) toolResults.works = content(last);
    return call("pass");
   }
   if (last?.role === "toolResult") return call("pass");
   if (prompt.includes('"text":"search-all"')) return call("history_search", { query: "9443 备份" });
   if (prompt.includes('"text":"search-msgs"')) return call("history_search", { query: "9443", scope: "messages" });
   if (prompt.includes('"text":"search-works"')) return call("history_search", { query: "backup", scope: "works" });
   return text("已收到");
  },
 });
 try {
  assert.ok(f.app.compactionOverrides.has("test/test-model"), "foreground model registers compaction overrides");

  await send(f.app, "early-port", "秘钥端口配置在 9443 端口");
  await eventually(async () => (await f.app.ledger()).data.messages.some((m) => m.author.kind === "bot"), "early message answered");
  const portMsgId = (await f.app.ledger()).data.messages.find((m) => m.requestId === "early-port")!.id;

  const w = await openWork(f.app, "备份脚本", "worker");
  await eventually(() => worker.records.has(w.assignmentId!), "worker starts");
  await f.app.addArtifact(w.assignmentId!, { text: "/workspace/backup.sh 已验证" }, "hist-art");
  await f.app.acceptReport({ id: "hist-ready", assignmentId: w.assignmentId!, kind: "ready", text: "backup.sh 已生成", createdAt: Date.now() });
  await f.app.reviewWork(w.id, true, ["脚本已核验"], "备份脚本已交付", "hist-review");

  await f.app.command({ type: "bot.upsert", requestId: "other-hist-bot", bot: { id: "other", name: "其他" } });
  await send(f.app, "other-secret", "机密端口 8888 属于别的 Bot", "other");
  await f.app.createWork("other", { title: "其他 Bot 的秘密任务", goal: "保密", criteria: ["完成"], assignee: "worker" }, "other-secret-work");

  await send(f.app, "q-all", "search-all");
  await eventually(() => !!toolResults.all, "search-all completed");
  const allRes = JSON.parse(toolResults.all!) as { messages: { id: string; text: string }[]; works: { id: string; title: string; artifacts: { name: string }[] }[] };
  assert.ok(allRes.messages.some((m) => m.id === portMsgId && m.text.includes("9443")));
  assert.ok(allRes.works.some((x) => x.id === w.id && x.title === "备份脚本"));
  assert.ok(!toolResults.all!.includes("8888") && !toolResults.all!.includes("其他 Bot 的秘密任务"));

  await send(f.app, "q-msgs", "search-msgs");
  await eventually(() => !!toolResults.msgs, "search-msgs completed");
  const msgsRes = JSON.parse(toolResults.msgs!) as { messages?: unknown[]; works?: unknown[] };
  assert.ok(msgsRes.messages?.length && msgsRes.works === undefined);

  await send(f.app, "q-works", "search-works");
  await eventually(() => !!toolResults.works, "search-works completed");
  const worksRes = JSON.parse(toolResults.works!) as { messages?: unknown[]; works?: { id: string }[] };
  assert.ok(worksRes.works?.some((x) => x.id === w.id) && worksRes.messages === undefined);
 } finally {
  await f.cleanup();
 }
});

test("message.image supports validated file:// delivery on native desktop and rejects corrupt files", async () => {
 const f = await fixture({ vision: true });
 try {
  await f.app.command(imageCommand);
  const message = (await f.app.ledger()).data.messages.find(m => m.requestId === imageCommand.requestId)!;
  const image = message.images?.[0]!;
  await f.app.command({ type: "message.image", requestId: "img-file", messageId: message.id, imageId: image.id, delivery: "file" });
  const fileEvent = f.events.find(e => e.type === "message.image.loaded" && e.requestId === "img-file");
  assert.ok(fileEvent && fileEvent.type === "message.image.loaded");
  assert.match(fileEvent.file.image, new RegExp(`^file://.*/chat-images/${image.id}$`));

  // Corrupt or missing backing file must fail validation cleanly rather than passing broken URIs to UI.
  await writeFile(join(f.dataDir, "chat-images", image.id), "not-an-image");
  await assert.rejects(
   f.app.command({ type: "message.image", requestId: "img-corrupt", messageId: message.id, imageId: image.id, delivery: "file" }),
   /无法读取消息图片/,
  );
  await rm(join(f.dataDir, "chat-images", image.id), { force: true });
  await assert.rejects(
   f.app.command({ type: "message.image", requestId: "img-missing", messageId: message.id, imageId: image.id, delivery: "file" }),
   /无法读取消息图片/,
  );
 } finally {
  await f.cleanup();
 }
});

test("migrates and paginates per-thread message history, backfills cross-page replyText, preserves search/react, and cleans up on bot delete", async () => {
 const f = await fixture({ persistent: true, debounceMs: 5000, partitioned: false });
 let app = f.app;
 try {
  await app.command({ type: "bot.upsert", requestId: "make-other", bot: { id: "other", name: "另一个" } });
  const totalXiaocai = 105;
  const totalOther = 52;
  const buildMsg = (botId: string, i: number, extra: Partial<Message> = {}): Message => ({
   id: `legacy-${botId}-${String(i).padStart(3, "0")}`,
   threadId: `dm:${botId}`,
   author: i % 2 === 0 ? { kind: "person", id: "me" } : { kind: "bot", id: botId },
   kind: "text",
   text: i === 5 ? "第 6 条旧消息 秘钥8421\n换行内容" : `${botId} legacy ${i}`,
   createdAt: 1000 + i,
   requestId: `legacy-${botId}-${i}`,
   ...extra,
  });
  // Seed legacy monolithic ledger bypassing archive helper to simulate pre-upgrade DB.
  const root = app["root"];
  await root.commit(async tx => {
   const l = await tx.doc(LedgerDoc, root.id);
   for (let i = 0; i < totalXiaocai; i++) {
    l.requests[`old-req-${i}`] = `hash-${i}`;
    if (i === 50) l.data.messages.push(buildMsg("xiaocai", i, { replyTo: "legacy-xiaocai-005" }));
    else if (i === 100) l.data.messages.push(buildMsg("xiaocai", i, { replyTo: "legacy-xiaocai-005" }));
    else l.data.messages.push(buildMsg("xiaocai", i));
   }
   for (let i = 0; i < 650; i++) l.requests[`seed-extra-req-${i}`] = `extra-${i}`;
   l.requests["review:keep-me"] = "done";
   for (let i = 0; i < totalOther; i++) l.data.messages.push(buildMsg("other", i));
  }, ctx);
  await app.close();
  f.events.length = 0;
  app = await f.open();

  const initialSnap = f.events.find(e => e.type === "snapshot");
  assert.ok(initialSnap && initialSnap.type === "snapshot");
  const migratedLedger = await app.ledger();
  assert.equal(migratedLedger.requests["review:keep-me"], "done");
  assert.ok(Object.keys(migratedLedger.requests).length <= 512 + CHAT_RECENT_WINDOW + 10);
  assert.equal(initialSnap.snapshot.messages.filter(m => m.threadId === "dm:xiaocai").length, CHAT_RECENT_WINDOW);
  assert.equal(initialSnap.snapshot.messages.filter(m => m.threadId === "dm:other").length, CHAT_RECENT_WINDOW);
  assert.deepEqual(initialSnap.snapshot.threadHistory?.["dm:xiaocai"], {
   hasMore: true,
   archivedCount: totalXiaocai - CHAT_RECENT_WINDOW,
   oldestMessageId: "legacy-xiaocai-065",
  });
  // Cross-page replyText was backfilled BEFORE chunking so msg #100 keeps its quote summary without loading archive chunks.
  const liveQuote = initialSnap.snapshot.messages.find(m => m.id === "legacy-xiaocai-100");
  assert.equal(liveQuote?.replyText, "第 6 条旧消息 秘钥8421 换行内容");

  // sync with matching afterSeq acks without re-sending the entire snapshot.
  const beforeSync = f.events.length;
  await app.command({ type: "sync", requestId: "sync-same", afterSeq: initialSnap.seq });
  const syncEvents = f.events.slice(beforeSync);
  assert.ok(syncEvents.some(e => e.type === "ack" && e.requestId === "sync-same"));
  assert.equal(syncEvents.some(e => e.type === "snapshot"), false);

  // Sending a new reply referencing archived msg #5 works and populates replyText directly.
  await app.command({
   type: "message.send", requestId: "reply-archived", botId: "xiaocai", threadId: "dm:xiaocai",
   text: "回复归档消息", replyTo: "legacy-xiaocai-005",
  });
  const afterSendLedger = await app.ledger();
  const newReply = afterSendLedger.data.messages.find(m => m.requestId === "reply-archived");
  assert.equal(newReply?.replyText, "第 6 条旧消息 秘钥8421 换行内容");
  assert.equal(afterSendLedger.data.messages.filter(m => m.threadId === "dm:xiaocai").length, CHAT_RECENT_WINDOW);
  // legacy-xiaocai-065 just rolled off into archive.
  assert.equal(afterSendLedger.data.messages.some(m => m.id === "legacy-xiaocai-065"), false);

  // Paginate backwards from legacy-xiaocai-066 (current oldest live) -> receives 026..065 (40 msgs).
  await app.command({
   type: "message.history", requestId: "page-1", threadId: "dm:xiaocai",
   beforeMessageId: afterSendLedger.data.threadHistory?.["dm:xiaocai"]?.oldestMessageId, limit: 40,
  });
  const p1 = f.events.find(e => e.type === "message.history.loaded" && e.requestId === "page-1");
  assert.ok(p1 && p1.type === "message.history.loaded");
  assert.equal(p1.messages.length, 40);
  assert.equal(p1.messages[0]?.id, "legacy-xiaocai-026");
  assert.equal(p1.messages.at(-1)?.id, "legacy-xiaocai-065");
  assert.equal(p1.messages.find(m => m.id === "legacy-xiaocai-050")?.replyText, "第 6 条旧消息 秘钥8421 换行内容");
  assert.equal(p1.hasMore, true);
  assert.equal(p1.nextCursor, "legacy-xiaocai-026");

  // Page 2 receives remaining 000..025 (26 msgs) and sets hasMore: false.
  await app.command({
   type: "message.history", requestId: "page-2", threadId: "dm:xiaocai",
   beforeMessageId: p1.nextCursor, limit: 40,
  });
  const p2 = f.events.find(e => e.type === "message.history.loaded" && e.requestId === "page-2");
  assert.ok(p2 && p2.type === "message.history.loaded");
  assert.equal(p2.messages.length, 26);
  assert.equal(p2.messages[0]?.id, "legacy-xiaocai-000");
  assert.equal(p2.messages.at(-1)?.id, "legacy-xiaocai-025");
  assert.equal(p2.hasMore, false);

  // Bot tools search & react still work against archived messages.
  const searchHits = await app.searchThreadMessages("dm:xiaocai", ["秘钥8421"], 5);
  assert.equal(searchHits.some(m => m.id === "legacy-xiaocai-005"), true);
  await app.reactToMessage("dm:xiaocai", "legacy-xiaocai-005", "👍");
  const reacted = await app.findMessage("legacy-xiaocai-005", "dm:xiaocai");
  assert.deepEqual(reacted?.reactions, ["👍"]);

  // Deleting a Bot retires its archived message chunks cleanly.
  await app.command({ type: "bot.delete", requestId: "del-other", botId: "other" });
  const afterDelRoot = app["root"];
  const remainingChunk = await app["harness"].snapshot(MessageArchivePageDoc, afterDelRoot.id, messageArchiveKey("dm:other", 0), ctx);
  assert.equal(remainingChunk, undefined);
 } finally {
  await app.close();
  await rm(f.dataDir, { recursive: true, force: true });
 }
});

test("formatWorkReceipt preserves valid replies, supplements missing status, and blocks premature executor or stop claims", () => {
 assert.equal(formatWorkReceipt("reopen", undefined, "重开兜底"), "重开兜底");
 assert.equal(formatWorkReceipt("append", "   ", "排队兜底"), "排队兜底");
 assert.equal(
  formatWorkReceipt("append", "已收到，已排队等待 T3 Code 接收", "补充已在 DeepBot 排队"),
  "已收到，已排队等待 T3 Code 接收",
 );
 assert.equal(
  formatWorkReceipt("append", "已记录你的修改要求", "补充已在 DeepBot 排队，等待 T3 Code 接收"),
  "已记录你的修改要求\n（补充已在 DeepBot 排队，等待 T3 Code 接收）",
 );
 assert.equal(
  formatWorkReceipt("append", "补充已送达 T3 Code，正在修改", "补充已在 DeepBot 排队，等待 T3 Code 接收"),
  "补充已在 DeepBot 排队，等待 T3 Code 接收",
 );
 assert.equal(
  formatWorkReceipt("append", "T3 Code 已收到补充并开始处理", "补充已在 DeepBot 排队，等待 T3 Code 接收"),
  "补充已在 DeepBot 排队，等待 T3 Code 接收",
 );
 assert.equal(
  formatWorkReceipt("reopen", "后台分身已经接单执行", "已带着新要求重新打开，排队交给 Bot 自己 继续处理，完成后告诉你"),
  "已带着新要求重新打开，排队交给 Bot 自己 继续处理，完成后告诉你",
 );
 assert.equal(
  formatWorkReceipt("reopen", "已重新打开该事项，准备继续修改", "重开兜底"),
  "已重新打开该事项，准备继续修改",
 );
 assert.equal(
  formatWorkReceipt("reassign", "已改派给新执行器处理", "改派兜底"),
  "已改派给新执行器处理",
 );
 assert.equal(
  formatWorkReceipt("reassign", "已转达，等待后续处理", "已改派给 T3 Code，保留交接记录和产物"),
  "已转达，等待后续处理\n（已改派给 T3 Code，保留交接记录和产物）",
 );
 assert.equal(
  formatWorkReceipt("cancel", "已完全停止", "正在停止后台执行…"),
  "正在停止后台执行…",
 );
 assert.equal(
  formatWorkReceipt("cancel", "好的，处理中", "正在停止后台执行…"),
  "好的，处理中\n（正在停止后台执行…）",
 );
 assert.equal(
  formatWorkReceipt("cancel", "已提交取消，正在停止后台执行", "正在停止后台执行…"),
  "已提交取消，正在停止后台执行",
 );
 assert.equal(
  formatWorkReceipt("cancel", "已停止该事项", "已取消"),
  "已停止该事项",
 );
});

test("user-triggered work_send reopen and append emit exactly one titled receipt even when commentary shares the tool turn before pass or empty final text", async (t) => {
 const server = await startT3Fixture({ root: tmpdir() });
 t.after(() => server.close());
 const directory = await mkdtemp(join(tmpdir(), "deepbot-t3-receipt-"));
 t.after(() => rm(directory, { recursive: true, force: true }));
 const connector = new T3CodeConnector({ dataDir: directory, url: server.url, token: "secret", pollMs: 0 });
 let workId = "";
 const f = await fixture({
  connectors: [connector],
  script: (messages) => {
   const last = messages.at(-1);
   const prompt = content(messages.filter((m) => m.role === "user").at(-1));
   const batch = prompt.split("\n\n当前事项看板")[0] ?? prompt;
   if (last?.role === "toolResult") {
    if (batch.includes("空结束测试")) return text("");
    return call("pass");
   }
   if (batch.includes("派活结构化汇报")) {
    const wid = /"workId":"([^"]+)"/.exec(batch)?.[1];
    if (wid && batch.includes('"kind":"ready"') && batch.includes("T3 Code fixture 中文结果")) {
     return call("work_review", { workId: wid, accepted: true, checks: ["已核对结果"], reply: "重构已完成交付" });
    }
    return call("pass");
   }
   if (batch.includes("改名慧养蟹")) {
    return [
     ...text("我会把标题改成慧养蟹并去掉多余头像。"),
     ...call("work_send", { workId, text: "LONG_RUNNING 标题改成慧养蟹" }),
    ];
   }
   if (batch.includes("新对话按钮不要背景")) {
    return [
     ...text("「新对话」按钮也一起改成透明底。"),
     ...call("work_send", { workId, text: "新对话按钮不要背景" }),
    ];
   }
   if (batch.includes("合法reply且空结束测试")) {
    return call("work_send", { workId, text: "合法补充", reply: "收到，已排队追加修改按钮背景" });
   }
   if (batch.includes("缺状态reply测试")) {
    return call("work_send", { workId, text: "缺状态补充", reply: "已记录你对按钮的修改要求" });
   }
   if (batch.includes("夸大已送达且空结束测试")) {
    return call("work_send", { workId, text: "夸大补充", reply: "补充已送达 T3 Code，正在修改" });
   }
   return call("pass");
  },
 });
 try {
  const initial = await openWork(f.app, "按 Web 重构 App AI 对话体验", "t3code");
  workId = initial.id;
  await eventually(
   async () => (await f.app.ledger()).data.works.find((w) => w.id === workId)?.phase === "done",
   "initial T3 work delivered",
  );

  const countBotMsgs = async () =>
   (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length;

  // 1. Reopen ended work with mixed commentary + toolCall + pass (no reply arg).
  const beforeReopen = await countBotMsgs();
  await send(f.app, "u-reopen", "这个就不要了，标题改名慧养蟹");
  await eventually(
   async () =>
    server.state.launches === 2 &&
    (await f.app.ledger()).data.works.find((w) => w.id === workId)?.phase === "running" &&
    !(await f.app.ledger()).data.typing["dm:xiaocai"],
   "T3 work reopened and settled",
  );
  const afterReopen = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot");
  assert.equal(afterReopen.length - beforeReopen, 1);
  const reopenReceipt = afterReopen.at(-1)!;
  assert.equal(reopenReceipt.workId, workId);
  assert.equal(reopenReceipt.workTitle, "按 Web 重构 App AI 对话体验");
  assert.equal(reopenReceipt.workRole, "receipt");
  assert.ok(reopenReceipt.requestId.startsWith("work-send-ack:"));
  assert.match(reopenReceipt.text, /重新打开/);
  assert.doesNotMatch(reopenReceipt.text, /我会把标题/);
  assert.doesNotMatch(reopenReceipt.text, /已送达|T3 Code 已收到/);

  // 2. Append to running T3 work with mixed commentary + toolCall + pass (no reply arg).
  const beforeAppend = afterReopen.length;
  await send(f.app, "u-append", "新对话按钮不要背景，一同修改");
  await eventually(
   async () =>
    server.state.sends === 1 &&
    (await f.app.ledger()).data.works.find((w) => w.id === workId)?.progress.includes("补充在 T3 Code 排队，等待送达") &&
    !(await f.app.ledger()).data.typing["dm:xiaocai"],
   "T3 work queued and settled",
  );
  const afterAppend = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot");
  assert.equal(afterAppend.length - beforeAppend, 1);
  const appendReceipt = afterAppend.at(-1)!;
  assert.equal(appendReceipt.workId, workId);
  assert.equal(appendReceipt.workTitle, "按 Web 重构 App AI 对话体验");
  assert.equal(appendReceipt.workRole, "receipt");
  assert.ok(appendReceipt.requestId.startsWith("work-send-ack:"));
  assert.match(appendReceipt.text, /排队/);
  assert.doesNotMatch(appendReceipt.text, /「新对话」按钮也一起/);
  assert.doesNotMatch(appendReceipt.text, /已送达|T3 Code 已收到/);

  // 3a. Valid queued reply + empty final text produces exactly one matching receipt.
  const beforeValid = afterAppend.length;
  await send(f.app, "u-valid-reply", "合法reply且空结束测试");
  await eventually(async () => server.state.sends === 2 && !(await f.app.ledger()).data.typing["dm:xiaocai"], "valid reply append settled");
  const afterValid = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot");
  assert.equal(afterValid.length - beforeValid, 1);
  assert.equal(afterValid.at(-1)!.text, "收到，已排队追加修改按钮背景");

  // 3b. Reply missing queue state keyword appends calibrated status suffix.
  const beforeMissing = afterValid.length;
  await send(f.app, "u-missing-state", "缺状态reply测试");
  await eventually(async () => server.state.sends === 3 && !(await f.app.ledger()).data.typing["dm:xiaocai"], "missing state append settled");
  const afterMissing = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot");
  assert.equal(afterMissing.length - beforeMissing, 1);
  assert.match(afterMissing.at(-1)!.text, /^已记录你对按钮的修改要求\n（补充已在 DeepBot 排队/);

  // 3c. Premature delivery claim + empty final text falls back to queued status.
  const beforePremature = afterMissing.length;
  await send(f.app, "u-premature", "夸大已送达且空结束测试");
  await eventually(async () => server.state.sends === 4 && !(await f.app.ledger()).data.typing["dm:xiaocai"], "premature claim append settled");
  const afterPremature = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot");
  assert.equal(afterPremature.length - beforePremature, 1);
  assert.match(afterPremature.at(-1)!.text, /排队/);
  assert.doesNotMatch(afterPremature.at(-1)!.text, /已送达 T3 Code/);
 } finally {
  await f.cleanup();
 }
});

test("work_send async retries, T3 queued-to-steered transitions, self delivery, and tool replays never duplicate receipts or effects", async (t) => {
 const server = await startT3Fixture({ root: tmpdir() });
 t.after(() => server.close());
 const directory = await mkdtemp(join(tmpdir(), "deepbot-t3-retry-"));
 t.after(() => rm(directory, { recursive: true, force: true }));
 const connector = new T3CodeConnector({ dataDir: directory, url: server.url, token: "secret", pollMs: 0 });
 let failSendOnce = true;
 const originalSend = connector.send.bind(connector);
 connector.send = async (session, input) => {
  if (failSendOnce) {
   failSendOnce = false;
   throw new Error("T3 临时网络抖动");
  }
  return originalSend(session, input);
 };
 const releaseSelfSecond = Promise.withResolvers<void>();
 const f = await fixture({
  connectors: [connector],
  script: async (messages) => {
   const last = messages.at(-1);
   const prompt = content(messages.filter((m) => m.role === "user").at(-1));
   const batch = prompt.split("\n\n当前事项看板")[0] ?? prompt;
   if (isWorkerRequest(messages)) {
    if (messages.some((m) => m.role === "user" && content(m).includes("给self追加"))) {
     await releaseSelfSecond.promise;
     return text("self 补充完成");
    }
    return [...call("report_question", { question: "需要确认细节？" })];
   }
   if (last?.role === "toolResult") return call("pass");
   if (batch.includes("派活结构化汇报")) return call("pass");
   const wid = /"workId":"([^"]+)"/.exec(batch)?.[1];
   if (wid && batch.includes("补充排队重试验证")) {
    return [...text("同轮文本不发"), ...call("work_send", { workId: wid, text: "补充排队重试验证" })];
   }
   if (wid && batch.includes("给self追加")) {
    return call("work_send", { workId: wid, text: "给self追加" });
   }
   return call("pass");
  },
 });
 try {
  // Part A: T3 transient send failure -> retry -> T3 queued -> T3 steered; single chat receipt throughout.
  const t3Work = await openWork(f.app, "LONG_RUNNING 异步重试事项", "t3code");
  await eventually(async () => (await f.app.ledger()).data.assignments[0]?.sessionRef, "T3 dispatch attached");
  await eventually(
   async () => (await f.app.ledger()).reports.filter((r) => r.assignmentId === t3Work.assignmentId).length >= 2,
   "initial T3 poll persisted",
  );
  const remote = server.state.threads[0]!;
  remote.thread.status = "waiting";
  await eventually(
   async () => (await f.app.ledger()).reports.filter((r) => r.assignmentId === t3Work.assignmentId).length >= 3,
   "T3 waiting-like status polled before send",
  );
  await f.app.command({
   type: "message.send",
   requestId: "append-retry",
   botId: "xiaocai",
   threadId: "dm:xiaocai",
   workId: t3Work.id,
   text: "补充排队重试验证",
  });
  await eventually(
   async () => (await f.app.ledger()).data.works.find((w) => w.id === t3Work.id)?.progress.includes("派活操作等待重试：T3 临时网络抖动"),
   "transient send error surfaced in work.progress",
  );
  await eventually(() => server.state.sends === 1, "retried send reaches T3 MCP");
  await eventually(
   async () => (await f.app.ledger()).data.works.find((w) => w.id === t3Work.id)?.progress.includes("补充在 T3 Code 排队，等待送达"),
   "T3 queued status surfaced in work.progress",
  );
  const queuedRun = remote.runs.find((r) => r.status === "queued")!;
  queuedRun.status = "cancelled";
  assert.ok(remote.thread.activeRunId);
  remote.thread.status = "running";
  remote.items.push({
   type: "user_message",
   runId: remote.thread.activeRunId,
   messageId: `message-${server.state.sends}`,
   text: "补充排队重试验证",
  });
  await eventually(
   async () => (await f.app.ledger()).data.works.find((w) => w.id === t3Work.id)?.progress.includes("补充已送达 T3 Code 当前运行"),
   "T3 queued supplement promoted to steered in work.progress",
  );
  const t3Receipts = (await f.app.ledger()).data.messages.filter(
   (m) => m.workId === t3Work.id && m.requestId.startsWith("work-send-ack:"),
  );
  assert.equal(t3Receipts.length, 1);

  // Part B: self work async delivery updates progress to 补充已送达后台分身 and writes one receipt.
  const selfWork = await openWork(f.app, "self 异步送达事项", "self");
  await eventually(
   async () => (await f.app.ledger()).data.works.find((w) => w.id === selfWork.id)?.phase === "waiting",
   "self waiting on question",
  );
  await f.app.command({
   type: "message.send",
   requestId: "append-self",
   botId: "xiaocai",
   threadId: "dm:xiaocai",
   workId: selfWork.id,
   text: "给self追加",
  });
  await eventually(
   async () => {
    const l = await f.app.ledger();
    const w = l.data.works.find((item) => item.id === selfWork.id);
    return w?.progress === "补充已送达后台分身" && !l.data.typing["dm:xiaocai"];
   },
   "self supplement confirmed delivered and foreground settled",
  );
  const selfReceipts = (await f.app.ledger()).data.messages.filter(
   (m) => m.workId === selfWork.id && m.requestId.startsWith("work-send-ack:"),
  );
  assert.equal(selfReceipts.length, 1);
  assert.equal(selfReceipts[0]!.workTitle, "self 异步送达事项");
  assert.match(selfReceipts[0]!.text, /补充已排队，等待 Bot 自己 接收/);
  releaseSelfSecond.resolve();

  // Part C: tool replay idempotency for reopen (after w.state became open) and append (before & after effect delivery).
  const endedWork = await openWork(f.app, "重放幂等测试", "t3code");
  await eventually(
   async () => (await f.app.ledger()).data.works.find((w) => w.id === endedWork.id)?.phase === "review",
   "endedWork ready for review",
  );
  await f.app.reviewWork(endedWork.id, true, ["已完成"], "初次交付", "replay-init-review");
  const frontCid = (await f.app.ledger()).data.threads[0]!.conversationId;

  const reopenGoalBefore = (await f.app.ledger()).data.works.find((w) => w.id === endedWork.id)!.goal;
  await executeWorkSend(
   f.app,
   { workId: endedWork.id, text: "LONG_RUNNING 重放重开", reply: "已重开并排队处理" },
   { conversationId: frontCid, taskId: "replay-reopen-1" },
  );
  await executeWorkSend(
   f.app,
   { workId: endedWork.id, text: "LONG_RUNNING 重放重开", reply: "已重开并排队处理" },
   { conversationId: frontCid, taskId: "replay-reopen-1" },
  );
  const afterReopenReplay = await f.app.ledger();
  const reopenedAssignments = afterReopenReplay.data.assignments.filter((a) => a.workId === endedWork.id);
  assert.equal(reopenedAssignments.length, 2, "replaying reopen after w.state became open must not create a third assignment or fall into append");
  assert.equal(
   afterReopenReplay.data.works.find((w) => w.id === endedWork.id)!.goal,
   `${reopenGoalBefore}\n后续要求：LONG_RUNNING 重放重开`,
  );
  assert.equal(afterReopenReplay.effects.filter((e) => e.id === "tool-send:replay-reopen-1").length, 0);
  assert.equal(
   afterReopenReplay.data.messages.filter((m) => m.requestId === "work-send-ack:replay-reopen-1").length,
   1,
  );

  // Replay append both before effect delivery and after effect moved into inputIds.
  await eventually(
   async () => (await f.app.ledger()).data.assignments.find((a) => a.id === "assignment:reopen:replay-reopen-1")?.sessionRef,
   "reopened assignment attached",
  );
  await executeWorkSend(
   f.app,
   { workId: endedWork.id, text: "重放追加", reply: "已排队追加" },
   { conversationId: frontCid, taskId: "replay-append-1" },
  );
  await executeWorkSend(
   f.app,
   { workId: endedWork.id, text: "重放追加", reply: "已排队追加" },
   { conversationId: frontCid, taskId: "replay-append-1" },
  );
  await eventually(
   async () => {
    const l = await f.app.ledger();
    const a = l.data.assignments.find((x) => x.id === "assignment:reopen:replay-reopen-1");
    const w = l.data.works.find((x) => x.id === endedWork.id);
    return Boolean(a?.inputIds.includes("tool-send:replay-append-1") && w?.progress.includes("补充在 T3 Code 排队，等待送达"));
   },
   "append effect delivered and confirmed in work.progress",
  );
  await executeWorkSend(
   f.app,
   { workId: endedWork.id, text: "重放追加", reply: "已排队追加" },
   { conversationId: frontCid, taskId: "replay-append-1" },
  );
  const afterAppendReplay = await f.app.ledger();
  assert.equal(
   afterAppendReplay.effects.filter((e) => e.id === "tool-send:replay-append-1").length,
   0,
   "replaying after inputIds recorded must not re-enqueue effect",
  );
  assert.equal(
   afterAppendReplay.data.messages.filter((m) => m.requestId === "work-send-ack:replay-append-1").length,
   1,
  );
  assert.match(
   afterAppendReplay.data.works.find((w) => w.id === endedWork.id)!.progress,
   /补充在 T3 Code 排队，等待送达/,
   "replaying append must not overwrite confirmed delivery progress",
  );
 } finally {
  releaseSelfSecond.resolve();
  await f.cleanup();
 }
});

test("background report work_send/work_reassign stay silent, work_start/work_review do not duplicate, and user work_reassign/work_cancel emit single calibrated receipts", async () => {
 const first = new FixtureConnector("first", "第一执行器");
 const second = new FixtureConnector("second", "第二执行器");
 let selfHeld = Promise.withResolvers<void>();
 let scenarioWorkId = "";
 const f = await fixture({
  connectors: [first, second],
  script: async (messages) => {
   const last = messages.at(-1);
   const prompt = content(messages.filter((m) => m.role === "user").at(-1));
   const batch = prompt.split("\n\n当前事项看板")[0] ?? prompt;
   if (isWorkerRequest(messages)) {
    if (messages.some((m) => m.role === "user" && content(m).includes("待取消self事项"))) {
     await selfHeld.promise;
     return text("done");
    }
    return text("worker finished");
   }
   if (last?.role === "toolResult") return call("pass");
   if (batch.includes("派活结构化汇报")) {
    const wid = /"workId":"([^"]+)"/.exec(batch)?.[1];
    if (wid && batch.includes('"kind":"question"')) return call("work_send", { workId: wid, text: "后台静默答复" });
    if (wid && batch.includes('"kind":"blocked"')) return call("work_reassign", { workId: wid, assignee: second.id });
    if (wid && batch.includes('"kind":"ready"')) {
     return [...text("同轮验收文字不外发"), ...call("work_review", { workId: wid, accepted: true, checks: ["已核对"], reply: "正常交付正文" })];
    }
    return call("pass");
   }
   if (batch.includes("帮我正常新开事项")) {
    return [
     ...text("同轮新开思考不外发"),
     ...call("work_start", { title: "正常新开事项", goal: "正常新开并交付", criteria: ["完成"], assignee: first.id, reply: "已新开正常事项" }),
    ];
   }
   if (batch.includes("用户无reply改派")) {
    return [...text("同轮改派文字"), ...call("work_reassign", { workId: scenarioWorkId, assignee: second.id })];
   }
   if (batch.includes("用户带reply改派")) {
    return call("work_reassign", { workId: scenarioWorkId, assignee: first.id, reply: "已为你改派给第一执行器继续跟进" });
   }
   if (batch.includes("确认停止self事项")) {
    return call("work_cancel", { workId: scenarioWorkId, reply: "已完全停止" });
   }
   if (batch.includes("确认停止普通事项")) {
    return [...text("同轮取消文字"), ...call("work_cancel", { workId: scenarioWorkId })];
   }
   if (batch.includes("取消已结束事项")) {
    return call("work_cancel", { workId: scenarioWorkId });
   }
   return call("pass");
  },
 });
 try {
  // 1. Background report:question -> work_send(no reply) + pass stays silent.
  const qWork = await openWork(f.app, "后台提问静默事项", first.id);
  await eventually(() => first.records.has(qWork.assignmentId!), "qWork started");
  const botCountBeforeReport = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length;
  await f.app.acceptReport({ id: "bg-q-1", assignmentId: qWork.assignmentId!, kind: "question", text: "选哪个？", createdAt: Date.now() });
  await eventually(() => first.records.get(qWork.assignmentId!)?.inputs.some((i) => i.text === "后台静默答复"), "background work_send delivered");
  await eventually(async () => !(await f.app.ledger()).data.typing["dm:xiaocai"], "background question turn settled");
  assert.equal((await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length, botCountBeforeReport);

  // 2. Background report:blocked -> work_reassign(no reply) + pass stays silent.
  const bWork = await openWork(f.app, "后台受阻改派静默", first.id);
  await eventually(() => first.records.has(bWork.assignmentId!), "bWork started");
  const botCountBeforeReassignReport = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length;
  await f.app.acceptReport({ id: "bg-b-1", assignmentId: bWork.assignmentId!, kind: "blocked", text: "受阻", createdAt: Date.now() });
  await eventually(async () => second.starts === 1 && !(await f.app.ledger()).data.typing["dm:xiaocai"], "background work_reassign settled");
  assert.equal((await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length, botCountBeforeReassignReport);

  // 3. Normal work_start + work_review produce 1 work-ack (receipt with workTitle) and 1 delivery (delivery with workTitle).
  const beforeStart = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length;
  await send(f.app, "u-normal-start", "帮我正常新开事项");
  await eventually(async () => (await f.app.ledger()).data.works.some((w) => w.title === "正常新开事项") && !(await f.app.ledger()).data.typing["dm:xiaocai"], "work_start settled");
  const startMsgs = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").slice(beforeStart);
  assert.equal(startMsgs.length, 1);
  assert.equal(startMsgs[0]!.text, "已新开正常事项");
  assert.equal(startMsgs[0]!.workTitle, "正常新开事项");
  assert.equal(startMsgs[0]!.workRole, "receipt");
  const startedWork = (await f.app.ledger()).data.works.find((w) => w.title === "正常新开事项")!;
  await f.app.acceptReport({ id: "normal-ready", assignmentId: startedWork.assignmentId!, kind: "ready", text: "已做完", createdAt: Date.now() });
  await eventually(async () => (await f.app.ledger()).data.works.find((w) => w.id === startedWork.id)?.phase === "done" && !(await f.app.ledger()).data.typing["dm:xiaocai"], "work_review settled");
  const deliveryMsgs = (await f.app.ledger()).data.messages.filter((m) => m.workId === startedWork.id && m.requestId.startsWith("delivery:"));
  assert.equal(deliveryMsgs.length, 1);
  assert.equal(deliveryMsgs[0]!.text, "正常交付正文");
  assert.equal(deliveryMsgs[0]!.workTitle, "正常新开事项");
  assert.equal(deliveryMsgs[0]!.workRole, "delivery");

  // 4. User-triggered work_reassign (without reply and with reply).
  const reassignWork = await openWork(f.app, "用户改派测试", first.id);
  scenarioWorkId = reassignWork.id;
  await eventually(() => first.records.has(reassignWork.assignmentId!), "reassignWork started");
  const beforeUserReassign = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length;
  await send(f.app, "u-reassign-1", "用户无reply改派");
  await eventually(async () => second.starts === 2 && !(await f.app.ledger()).data.typing["dm:xiaocai"], "user reassign without reply settled");
  const reassignMsgs1 = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").slice(beforeUserReassign);
  assert.equal(reassignMsgs1.length, 1);
  assert.equal(reassignMsgs1[0]!.workId, reassignWork.id);
  assert.equal(reassignMsgs1[0]!.workTitle, "用户改派测试");
  assert.equal(reassignMsgs1[0]!.workRole, "receipt");
  assert.match(reassignMsgs1[0]!.text, /已改派给 第二执行器/);

  const beforeUserReassign2 = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length;
  await send(f.app, "u-reassign-2", "用户带reply改派");
  await eventually(async () => (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length > beforeUserReassign2 && !(await f.app.ledger()).data.typing["dm:xiaocai"], "user reassign with reply settled");
  const reassignMsgs2 = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").slice(beforeUserReassign2);
  assert.equal(reassignMsgs2.length, 1);
  assert.equal(reassignMsgs2[0]!.text, "已为你改派给第一执行器继续跟进");
  assert.equal(reassignMsgs2[0]!.workRole, "receipt");

  // 5. User-triggered work_cancel: premature stop on self is calibrated; immediate cancel emits 1 receipt; ended work without reply emits 0.
  const selfCancelWork = await openWork(f.app, "待取消self事项", "self");
  scenarioWorkId = selfCancelWork.id;
  await eventually(async () => (await f.app.ledger()).data.assignments.find((a) => a.workId === selfCancelWork.id)?.sessionRef, "selfCancelWork started");
  const beforeSelfCancel = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length;
  await send(f.app, "u-cancel-self", "确认停止self事项");
  await eventually(async () => (await f.app.ledger()).data.works.find((w) => w.id === selfCancelWork.id)?.outcome === "cancelled" && !(await f.app.ledger()).data.typing["dm:xiaocai"], "self cancel settled");
  const selfCancelMsgs = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").slice(beforeSelfCancel);
  assert.equal(selfCancelMsgs.length, 1);
  assert.equal(selfCancelMsgs[0]!.workId, selfCancelWork.id);
  assert.equal(selfCancelMsgs[0]!.workTitle, "待取消self事项");
  assert.equal(selfCancelMsgs[0]!.workRole, "receipt");
  assert.equal(selfCancelMsgs[0]!.text, "正在停止后台执行…");

  const immediateCancelWork = await openWork(f.app, "待取消普通事项", first.id);
  scenarioWorkId = immediateCancelWork.id;
  await eventually(() => first.records.has(immediateCancelWork.assignmentId!), "immediateCancelWork started");
  const beforeImmediateCancel = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length;
  await send(f.app, "u-cancel-imm", "确认停止普通事项");
  await eventually(async () => (await f.app.ledger()).data.works.find((w) => w.id === immediateCancelWork.id)?.outcome === "cancelled" && !(await f.app.ledger()).data.typing["dm:xiaocai"], "immediate cancel settled");
  const immCancelMsgs = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").slice(beforeImmediateCancel);
  assert.equal(immCancelMsgs.length, 1);
  assert.equal(immCancelMsgs[0]!.text, "已取消");
  assert.equal(immCancelMsgs[0]!.workTitle, "待取消普通事项");
  assert.equal(immCancelMsgs[0]!.workRole, "receipt");

  const beforeEndedCancel = (await f.app.ledger()).data.messages.filter((m) => m.author.kind === "bot").length;
  await send(f.app, "u-cancel-ended", "取消已结束事项");
  await eventually(async () => f.mock.requests.some((r) => content(r.filter((m) => m.role === "user").at(-1)).includes("取消已结束事项")) && !(await f.app.ledger()).data.typing["dm:xiaocai"], "ended cancel turn settled");
  const endedReceipts = (await f.app.ledger()).data.messages.filter(m => m.author.kind === "bot").slice(beforeEndedCancel);
  assert.deepEqual(endedReceipts.map(m => [m.workId, m.workTitle, m.workRole, m.text]), [
    [scenarioWorkId, "待取消普通事项", "receipt", "事项此前已结束，当前状态：已取消"],
  ]);
 } finally {
  selfHeld.resolve();
  await f.cleanup();
 }
});

test("message.send emits same-batch thread.delta with processing activity, suppresses redundant projectForeground commit, preserves active state, and replays delta checkpoints across restart", async () => {
 const held = Promise.withResolvers<void>();
 let releaseHeldOnCommand = false;
 const f = await fixture({
  persistent: true,
  debounceMs: 5000,
  script: async (messages, signal) => {
   const prompt = content(messages.filter((m) => m.role === "user").at(-1));
   if (releaseHeldOnCommand) {
    await until(held.promise, signal);
    return text("active reply");
   }
   return text(`reply:${prompt.slice(0, 20)}`);
  },
 });
 try {
  // Wait for initial snapshot to publish cleanly.
  await eventually(() => f.events.some((e) => e.type === "snapshot"), "initial snapshot");

  // 1. Ordinary chat send emits thread.delta with user message + typing:true + chatActivity:"processing" and zero full snapshot.
  const beforeSendIdx = f.events.length;
  const seqBefore = (await f.app.ledgerSnapshot()).seq;
  await send(f.app, "same-batch-1", "普通聊天首帧同批");
  const sendEvents = f.events.slice(beforeSendIdx);
  assert.equal(sendEvents.some((e) => e.type === "snapshot"), false, "local send avoids full snapshot");
  const deltas = sendEvents.filter((e) => e.type === "thread.delta");
  assert.equal(deltas.length, 1);
  const delta = deltas[0]!;
  assert.equal(delta.typing, true);
  assert.equal(delta.chatActivity, "processing");
  assert.equal(delta.messages.some((m) => m.requestId === "same-batch-1" && m.text === "普通聊天首帧同批"), true);

  // 2. Foreground projection during debounce does NOT trigger a second commit or event.
  const beforeProjIdx = f.events.length;
  await f.app.projectForeground();
  assert.equal((await f.app.ledgerSnapshot()).seq, seqBefore + 1);
  assert.equal(f.events.length, beforeProjIdx);

  // 3. Attention decision reply (not queued) does NOT show "processing" in a secondary batch.
  await f.app.mutate((l) => {
   l.data.typing["dm:xiaocai"] = false;
   delete l.data.chatActivity?.["dm:xiaocai"];
   l.inbox = [];
   l.data.attentions.push({
    id: "att-decision-1",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    kind: "decision",
    question: "选哪个方案",
    options: ["方案 A", "方案 B"],
    state: "open",
    createdAt: Date.now(),
   });
  });
  await eventually(async () => (await f.app.ledgerSnapshot()).data.attentions.length === 1, "decision seeded");
  await send(f.app, "answer-decision", "选择方案 A");
  const afterAnswer = await f.app.ledgerSnapshot();
  assert.equal(Boolean(afterAnswer.data.typing["dm:xiaocai"]), false);
  assert.equal(afterAnswer.data.chatActivity?.["dm:xiaocai"], undefined);

  // 4. Send while Bot is already "thinking" preserves "thinking" instead of downgrading to "processing".
  releaseHeldOnCommand = true;
  await f.app.mutate((l) => {
   l.data.settings.debounceMs = 0;
  });
  await send(f.app, "start-thinking", "进入思考状态");
  await eventually(
   async () => (await f.app.ledgerSnapshot()).data.chatActivity?.["dm:xiaocai"] === "thinking",
   "bot entered thinking state",
  );
  const whileThinkingIdx = f.events.length;
  await send(f.app, "steer-while-thinking", "思考时追加");
  const thinkingDelta = f.events.slice(whileThinkingIdx).find((e) => e.type === "thread.delta");
  assert.ok(thinkingDelta && thinkingDelta.type === "thread.delta");
  assert.equal(thinkingDelta.chatActivity, "thinking");
  held.resolve();
  await eventually(
   async () => !(await f.app.ledgerSnapshot()).data.typing["dm:xiaocai"],
   "held turn finished",
  );

  // 5. Commit > 32 incremental delta messages (testing both delta rows < 32 and base compaction >= 32 + overflow archiving), then reopen SQLite cleanly.
  await f.app.mutate((l) => {
   l.data.settings.debounceMs = 60000;
  });
  let overflowHistoryDeltas = 0;
  let lastBulkDelta: Extract<AgentMessage, { type: "thread.delta" }> | undefined;
  for (let i = 0; i < 45; i++) {
   const idxBefore = f.events.length;
   await send(f.app, `bulk-${i}`, `批量消息-${i}`);
   const bulkDelta = f.events.slice(idxBefore).find((e) => e.type === "thread.delta");
   assert.ok(bulkDelta && bulkDelta.type === "thread.delta");
   if (bulkDelta.threadHistory) overflowHistoryDeltas++;
   lastBulkDelta = bulkDelta;
  }
  assert.ok(overflowHistoryDeltas > 0, "overflow deltas report threadHistory updates");
  assert.ok(lastBulkDelta?.threadHistory);
  assert.equal(lastBulkDelta.threadHistory.hasMore, true);
  assert.ok(lastBulkDelta.threadHistory.archivedCount > 0);
  const beforeClose = await f.app.ledger();
  assert.equal(beforeClose.data.messages.filter((m) => m.threadId === "dm:xiaocai").length, CHAT_RECENT_WINDOW);
  assert.ok((beforeClose.data.threadHistory?.["dm:xiaocai"]?.archivedCount ?? 0) > 0);
  await f.app.close();

  const reopened = await f.open();
  try {
   const afterOpen = await reopened.ledger();
   assert.equal(afterOpen.data.messages.filter((m) => m.threadId === "dm:xiaocai").length, CHAT_RECENT_WINDOW);
   assert.equal(
    afterOpen.data.messages.filter((m) => m.threadId === "dm:xiaocai").at(-1)?.text,
    "批量消息-44",
   );
   assert.deepEqual(afterOpen.data.threadHistory?.["dm:xiaocai"], beforeClose.data.threadHistory?.["dm:xiaocai"]);
  } finally {
   await reopened.close();
   await rm(f.dataDir, { recursive: true, force: true });
  }
 } finally {
  held.resolve();
  await f.app.close().catch(() => {});
  await rm(f.dataDir, { recursive: true, force: true }).catch(() => {});
 }
});

test("a direct chat gets the committed tool outcome in its own DM when the model ends without a reply", async t => {
  type Step = (source: string) => AssistantMessage["content"];
  let steps: Step[] = [];
  const f = await fixture({ script: messages => {
    const input = content(messages.findLast(m => m.role === "user"));
    const source = /"messageId":"([^"]+)"/.exec(input)?.[1] ?? "";
    const next = steps.shift();
    assert.ok(next, "unexpected model request");
    return next(source);
  } });
  t.after(f.cleanup);
  const botId = "receipt-bot";
  const threadId = `dm:${botId}`;
  await f.app.command({ type: "bot.upsert", requestId: "new-recipient", bot: { id: botId, name: "回执测试" } });
  const conv = await f.app.frontConversation(botId);
  const pass = () => call("pass");
  const empty = () => text("");
  const save: Step = id => call("memory_set", { id: "receipt-pref", text: "需求先复述，等我确认再开始", sourceMessageIds: [id] });
  const badRule = () => call("route_propose", { name: "复述后确认", keywords: [], askFirst: true, assignee: "self" });
  const askRule = () => call("route_propose", { name: "代码先问我", keywords: ["代码"], askFirst: true, assignee: "self" });
  const scenarios: { title: string; question: string; turns: Step[]; replies: (string | RegExp)[] }[] = [
    { title: "commentary, failed rule, saved memory and pass", question: "下次记得，需求先用自己的话向我复述、等我确认再开始",
      turns: [() => [...text("我来记录这条偏好"), ...badRule()], save, pass],
      replies: [/^已记住：需求先复述，等我确认再开始\n提出派活规矩失败：规矩需要名称、匹配条件和派活对象$/] },
    { title: "memory updated before an empty final", question: "再保存一次", turns: [save, empty], replies: ["已记住：需求先复述，等我确认再开始"] },
    { title: "folder association", question: "关联测试目录", turns: [() => call("folder_remember", { path: f.dataDir }), pass], replies: [`已关联文件夹：${f.dataDir}`] },
    { title: "folder removal", question: "解除目录关联", turns: [() => call("folder_forget", { path: f.dataDir }), empty], replies: [`已解除文件夹关联：${f.dataDir}`] },
    { title: "invalid folder", question: "关联不存在的目录", turns: [() => call("folder_remember", { path: join(f.dataDir, "missing") }), pass], replies: [/关联文件夹失败：文件夹不存在/] },
    { title: "routine saved", question: "先停用月底汇总", turns: [() => call("routine_set", { id: "summary", name: "月底汇总", prompt: "汇总", nextRunAt: "2099-01-01T00:00:00Z", enabled: false }), pass], replies: ["已保存例行「月底汇总」，当前已停用。"] },
    { title: "invalid routine", question: "修改例行", turns: [() => call("routine_set", { id: "summary", name: "月底汇总", prompt: "汇总", nextRunAt: "invalid", enabled: true }), empty], replies: [/保存例行失败：例行需要有效/] },
    { title: "error is visible when say itself fails", question: "保存后发消息", turns: [save, () => call("say", { text: "已经通知你", workId: "other-work" }), pass], replies: [/^已记住：.*\n发送聊天回复失败：事项不属于当前 Bot$/] },
    { title: "a blank say is not delivery", question: "回执不能为空", turns: [() => call("say", { text: "  " }), pass], replies: ["发送聊天回复失败：回复内容不能为空"] },
    { title: "explicit say is sufficient", question: "记下来并确认", turns: [save, () => call("say", { text: "记下了，以后先和你确认。" }), pass], replies: ["记下了，以后先和你确认。"] },
    { title: "explicit say in the same tool round is sufficient", question: "记住并答复我", turns: [id => [...call("say", { text: "我记下了。" }), ...save(id)], pass], replies: ["我记下了。"] },
    { title: "earlier spoken progress does not cover a later action", question: "现在保存", turns: [() => call("say", { text: "我来处理。" }), save, pass], replies: ["我来处理。", "已记住：需求先复述，等我确认再开始"] },
    { title: "explicit final is sufficient", question: "记下来再告诉我", turns: [save, () => text("下次会先向你复述。")], replies: ["下次会先向你复述。"] },
    { title: "reaction is sufficient", question: "用表情确认", turns: [save, id => call("react", { messageId: id, emoji: "👍" })], replies: [] },
    { title: "wrong-thread or missing reaction target fails", question: "检查表情发送失败", turns: [() => call("react", { messageId: "missing", emoji: "👍" }), pass], replies: [/添加表情失败：表情只能回复当前单聊中的用户消息/] },
    { title: "explicit quiet request", question: "请默默保存好这个偏好", turns: [save, () => call("pass", { quietRequest: "默默保存好" })], replies: [] },
    { title: "plain pass honors a request for silence", question: "保存偏好，不用回复", turns: [save, pass], replies: [] },
    { title: "a quiet request cannot be borrowed from another message", question: "这次给我回执", turns: [save, () => call("pass", { quietRequest: "默默保存好" })], replies: ["已记住：需求先复述，等我确认再开始"] },
    { title: "an ordinary verb is not a request for silence", question: "记住这一条", turns: [save, () => call("pass", { quietRequest: "记住" })], replies: ["已记住：需求先复述，等我确认再开始"] },
    { title: "a request not to be silent is acknowledged", question: "请不要静默处理", turns: [save, () => call("pass", { quietRequest: "静默处理" })], replies: ["已记住：需求先复述，等我确认再开始"] },
    { title: "rule proposal is a confirmation card", question: "以后代码先问我", turns: [askRule], replies: [/^确认新规矩：代码先问我/] },
    { title: "failed rule is not a confirmation card", question: "再提规矩", turns: [badRule, pass], replies: ["提出派活规矩失败：规矩需要名称、匹配条件和派活对象"] },
    { title: "memory removal", question: "忘掉那个偏好", turns: [() => call("memory_forget", { id: "receipt-pref" }), pass], replies: ["已删除这条记忆。"] },
    { title: "failed deletion never claims success", question: "再试一次删除", turns: [() => call("memory_forget", { id: "receipt-pref" }), pass], replies: ["删除记忆失败：记忆不存在或不属于当前 Bot"] },
    { title: "read tool with no final", question: "查询旧消息", turns: [() => call("history_search", { query: "回执" }), pass], replies: ["检索历史没有生成可向你确认的结果。"] },
    { title: "plain pass on an unanswered request", question: "这次处理了吗", turns: [pass], replies: ["这次请求没有生成可向你确认的结果。"] },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.title, async () => {
      steps = [...scenario.turns];
      await send(f.app, scenario.title, scenario.question, botId);
      await eventually(async () => steps.length === 0 && !(await f.app.sessionLive(String(conv.id)))?.run &&
        !(await f.app.ledger()).data.typing[threadId], scenario.title);
      const l = await f.app.ledger();
      const index = l.data.messages.findIndex(m => m.requestId === scenario.title);
      assert.ok(index >= 0);
      const replies = l.data.messages.slice(index + 1).filter(m => m.author.kind === "bot");
      assert.equal(replies.length, scenario.replies.length, JSON.stringify(replies));
      for (const [i, expected] of scenario.replies.entries()) {
        const reply = replies[i]!;
        assert.equal(reply.threadId, threadId);
        assert.equal(reply.author.id, botId);
        if (typeof expected === "string") assert.equal(reply.text, expected);
        else assert.match(reply.text, expected);
      }
      if (scenario.turns.includes(save)) assert.equal(l.data.memories.find(m => m.id === "receipt-pref")?.sourceMessageIds[0], l.data.messages[index]!.id);
      if (scenario.title === "reaction is sufficient") assert.deepEqual(l.data.messages[index]!.reactions, ["👍"]);
      if (scenario.title === "rule proposal is a confirmation card") {
        assert.equal(l.data.attentions.filter(a => a.kind === "rule" && a.threadId === threadId).length, 1);
        assert.equal(l.data.rules.length, 0);
      }
    });
  }
  const l = await f.app.ledger();
  assert.deepEqual(l.data.bots.find(b => b.id === botId)?.folders, []);
  assert.equal(l.data.memories.length, 0);
  assert.equal(l.data.routines.find(r => r.id === "summary")?.enabled, false);
  assert.equal(l.data.messages.some(m => m.threadId === "dm:xiaocai" && m.author.kind === "bot"), false);
});

test("routine tool results stay silent after a direct message and its receipt survives restart and replay", async () => {
  const f = await fixture({ persistent: true, script: messages => {
    const last = messages.findLast(m => m.role !== "system");
    if (last?.role === "toolResult") return call("pass");
    const prompt = content(messages.findLast(m => m.role === "user"));
    if (prompt.includes("例行到点")) return call("folder_forget", { path: "/missing" });
    const source = /"messageId":"([^"]+)"/.exec(prompt)?.[1];
    assert.ok(source);
    return call("memory_set", { text: "复述后确认", sourceMessageIds: [source] });
  } });
  let app = f.app;
  try {
    await send(app, "persistent-receipt", "记住偏好");
    await eventually(async () => (await app.ledger()).data.messages.some(m => m.text === "已记住：复述后确认"), "receipt recorded");
    await app.command({ type: "routine.upsert", requestId: "due-routine", routine: {
      id: "due", botId: "xiaocai", name: "后台事件", prompt: "检查文件夹", enabled: true, trigger: { kind: "schedule", nextRunAt: Date.now() },
    } });
    await eventually(() => f.mock.requests.some(messages => messages.some(m => m.role === "toolResult" && content(m).includes("Bot 没有关联这个文件夹"))), "background tool failed");
    const conv = await app.frontConversation("xiaocai");
    await eventually(async () => !(await app.sessionLive(String(conv.id)))?.run, "background pass settled");
    await app.close();
    app = await f.open();
    await send(app, "persistent-receipt", "记住偏好");
    const l = await app.ledger();
    assert.deepEqual(l.data.messages.map(m => m.text), ["记住偏好", "已记住：复述后确认"]);
    assert.equal(l.data.memories.length, 1);
    assert.equal(l.data.routines[0]?.enabled, false);
  } finally {
    await app.close();
    await rm(f.dataDir, { recursive: true, force: true });
  }
});


test("answering a foreground question can trigger a tool receipt in the same chat", async () => {
  const f = await fixture({ script: messages => {
    if (messages.findLast(m => m.role !== "system")?.role === "toolResult") return call("pass");
    const prompt = content(messages.findLast(m => m.role === "user"));
    if (prompt.includes("用户回答提问")) return call("folder_remember", { path: f.dataDir });
    return call("ask", { question: "要关联隔离目录吗？", options: ["关联"] });
  } });
  try {
    await send(f.app, "ask-folder", "先问我是否关联目录");
    await eventually(async () => (await f.app.ledger()).data.attentions.length === 1, "question card");
    const card = (await f.app.ledger()).data.attentions[0]!;
    await f.app.command({ type: "attention.reply", requestId: "answer-folder", attentionId: card.id, value: "关联" });
    await eventually(async () => (await f.app.ledger()).data.messages.some(m => m.text === `已关联文件夹：${f.dataDir}`), "answer action receipt");
    const { data } = await f.app.ledger();
    assert.deepEqual(data.messages.filter(m => m.author.kind === "bot").map(m => [m.threadId, m.kind, m.text]), [
      ["dm:xiaocai", "ask", "要关联隔离目录吗？"], ["dm:xiaocai", "text", `已关联文件夹：${f.dataDir}`],
    ]);
  } finally { await f.cleanup(); }
});

test("unmarked tool results from an older sidecar still acknowledge saves and preserve existing chat replies", async t => {
  const f = await fixture({ script: messages => {
    const prompt = content(messages.findLast(m => m.role === "user"));
    if (messages.findLast(m => m.role !== "system")?.role === "toolResult") return call("pass");
    if (prompt.includes("旧格式显式回复")) return call("say", { text: "原有回复" });
    const source = /"messageId":"([^"]+)"/.exec(prompt)?.[1];
    assert.ok(source);
    return call("memory_set", { text: "旧格式偏好", sourceMessageIds: [source] });
  } });
  t.after(f.cleanup);
  for (const name of ["memory_set", "say"]) {
    const tool = f.app.front.tools?.find(tool => tool.name === name);
    assert.ok(tool);
    const execute = tool.execute;
    t.mock.method(tool, "execute", async (...args: Parameters<typeof execute>) => {
      const { details: _oldFormatHadNoReceipt, ...result } = await execute(...args);
      return result;
    });
  }
  for (const request of ["旧格式写入", "旧格式显式回复"]) {
    await send(f.app, request, request);
    await eventually(async () => !(await f.app.ledger()).data.typing["dm:xiaocai"], request);
  }
  const { data } = await f.app.ledger();
  assert.deepEqual(data.messages.filter(m => m.author.kind === "bot").map(m => m.text), ["记忆已保存", "原有回复"]);
  assert.equal(data.memories[0]?.text, "旧格式偏好");
});

test("work_start honors T3 project defaultModelSelection even when Bot uses openai-codex, supports explicit t3ModelSelection, and isolates reassignments", async t => {
  const macDefault = {
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  };
  const explicitOverride = {
    instanceId: "codex",
    model: "gpt-6.2-sol",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  const linuxProjectDefault = {
    instanceId: "codex",
    model: "gpt-6.1-sol",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const macFixture = await startT3Fixture({
    root: "/Users/wenjia/project/deepwrite",
    projects: [{
      id: "b3348443-07d1-427a-ac74-c3b586ec2402",
      title: "Mac写作项目-基础版本",
      workspaceRoot: "/Users/wenjia/project/deepwrite",
      defaultModelSelection: macDefault,
    }],
    fallbackModelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
    exhaustedProviders: ["claudeAgent"],
  });
  const linuxFixture = await startT3Fixture({
    root: "/home/swj/project/deepbot",
    projects: [{
      id: "linux-proj",
      title: "Linux-DeepBot",
      workspaceRoot: "/home/swj/project/deepbot",
      defaultModelSelection: linuxProjectDefault,
    }],
  });
  t.after(async () => { await macFixture.close(); await linuxFixture.close(); });

  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-t3-workstart-"));
  const codexStream = mockModels(messages => {
    const last = messages.findLast(m => m.role !== "system");
    if (last?.role === "toolResult") return call("pass");
    const prompt = content(messages.findLast(m => m.role === "user"));
    const remoteId = /"id":"(t3-remote-[^"]+)"/.exec(activeStateSection(messages))?.[1];
    assert.ok(remoteId);
    const workId = /"workId":"([^"]+)"/.exec(prompt)?.[1];
    if (workId && prompt.includes("补充检查")) {
      return call("work_send", { workId, text: "补充检查" });
    }
    if (prompt.includes("显式覆盖模型")) {
      return call("work_start", {
        title: "显式模型测试",
        goal: "LONG_RUNNING 验证显式覆盖",
        criteria: ["按显式模型创建线程"],
        assignee: remoteId,
        t3ProjectId: "b3348443-07d1-427a-ac74-c3b586ec2402",
        t3ModelSelection: explicitOverride,
        reply: "已按显式模型发起",
      });
    }
    return call("work_start", {
      title: "默认模型测试",
      goal: "LONG_RUNNING 验证项目默认模型",
      criteria: ["按目标项目默认创建线程"],
      assignee: remoteId,
      t3ProjectId: "b3348443-07d1-427a-ac74-c3b586ec2402",
      reply: "已按项目默认发起",
    });
  });
  const baseProvider = codexStream.models.getProvider("test")!;
  const codexModel: Model<Api> = { ...baseProvider.getModels()[0]!, id: "gpt-6.1-sol", name: "gpt-6.1-sol", provider: "openai-codex" };
  codexStream.models.setProvider({
    ...baseProvider,
    id: "openai-codex",
    getModels: () => [codexModel],
    getAllModels: () => [codexModel],
  });

  const events: AgentMessage[] = [];
  const localConnector = new T3CodeConnector({ dataDir, url: linuxFixture.url, token: "secret", pollMs: 0 });
  const app = await DeepBotApp.open({
    dataDir,
    models: codexStream.models,
    provider: "openai-codex",
    modelId: "gpt-6.1-sol",
    tickMs: 20,
    debounceMs: 10,
    storage: new MemoryStorage(),
    connectors: [localConnector],
    emit: event => events.push(event),
  });
  const submit = async (cmd: Record<string, unknown> & { requestId: string }) => {
    const from = events.length;
    await app.command(cmd);
    const hit = () => events.slice(from).find(e => (e.type === "ack" || e.type === "error") && e.requestId === cmd.requestId);
    await eventually(hit, cmd.requestId);
    return hit()!;
  };

  try {
    assert.equal((await submit({
      type: "connector.t3.link", requestId: "link-mac", link: macFixture.pairLink(),
    })).type, "ack");
    const remoteId = (await app.ledger()).data.connectors.find(c => c.remoteT3)?.id!;
    assert.ok(remoteId);
    assert.equal((await submit({ type: "connector.t3.save", requestId: "save-mac", connectorId: remoteId, runtimeMode: "full-access" })).type, "ack");

    // 1. work_start without t3ModelSelection sends project's full defaultModelSelection, ignoring Bot's openai-codex/gpt-6.1-sol.
    await send(app, "default-work", "派活到 Mac 默认模型");
    await eventually(() => macFixture.state.launches === 1, "first T3 thread launched");
    const firstWork = (await app.ledger()).data.works.find(w => w.title === "默认模型测试")!;
    const firstAssignment = (await app.ledger()).data.assignments.find(a => a.workId === firstWork.id)!;
    assert.equal(firstAssignment.brief.provider, "openai-codex");
    assert.equal(firstAssignment.brief.model, "gpt-6.1-sol");
    assert.deepEqual(macFixture.state.launchRequests[0]?.modelSelection, macDefault);
    assert.deepEqual(macFixture.state.threads[0]?.thread.modelSelection, macDefault);

    // 2. work_send on an existing thread never sends modelSelection or alters the existing thread model.
    await app.command({ type: "message.send", requestId: "send-existing", botId: "xiaocai", threadId: "dm:xiaocai", workId: firstWork.id, text: "补充检查" });
    await eventually(() => macFixture.state.sends === 1, "work_send delivered to existing thread");
    assert.equal("modelSelection" in macFixture.state.sendRequests[0]!, false);
    assert.deepEqual(macFixture.state.threads[0]?.thread.modelSelection, macDefault);

    // 3. Explicit t3ModelSelection on work_start overrides project default and preserves options.
    await send(app, "explicit-work", "显式覆盖模型派活");
    await eventually(() => macFixture.state.launches === 2, "explicit override T3 thread launched");
    assert.deepEqual(macFixture.state.launchRequests[1]?.modelSelection, explicitOverride);
    assert.deepEqual(macFixture.state.threads[1]?.thread.modelSelection, explicitOverride);

    // 4. Reassigning to another T3 executor does not leak prior executor's t3Model override.
    const secondWork = (await app.ledger()).data.works.find(w => w.title === "显式模型测试")!;
    assert.equal((await submit({ type: "work.reassign", requestId: "reassign-linux", workId: secondWork.id, assignee: "t3code", t3ProjectId: "linux-proj" })).type, "ack");
    await eventually(() => linuxFixture.state.launches === 1, "reassigned work launched on linux T3");
    assert.deepEqual(linuxFixture.state.launchRequests[0]?.modelSelection, linuxProjectDefault);

    // 5. Invalid t3ModelSelection inputs fail cleanly.
    await assert.rejects(
      app.createWork("xiaocai", { title: "bad-self", goal: "g", criteria: ["c"], assignee: "self", t3ModelSelection: macDefault }, "bad-self"),
      /只有 T3 Code 执行器/,
    );
    await assert.rejects(
      app.createWork("xiaocai", { title: "bad-empty", goal: "g", criteria: ["c"], assignee: "t3code", t3ModelSelection: { instanceId: "codex", model: "   " } }, "bad-empty"),
      /instanceId 和 model/,
    );
    await assert.rejects(
      app.createWork("xiaocai", {
        title: "bad-dup", goal: "g", criteria: ["c"], assignee: "t3code",
        t3ModelSelection: { instanceId: "codex", model: "gpt-6.1-sol", options: [{ id: "effort", value: "low" }, { id: "effort", value: "high" }] },
      }, "bad-dup"),
      /重复的选项/,
    );
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("the owner records a Bot's latest reply, carries it on deltas, validates wire payloads, ignores client values and backfills old ledgers", async () => {
  const f = await fixture({ persistent: true });
  let app = f.app;
  try {
    const bot = async () => (await app.ledger()).data.bots.find(b => b.id === "xiaocai")!;
    const latestReply = async () => Math.max(...(await app.ledger()).data.messages.filter(m => m.threadId === "dm:xiaocai" && m.author.kind === "bot").map(m => m.createdAt));
    await send(app, "reply-1", "第一句");
    await eventually(async () => (await app.ledger()).data.messages.some(m => m.author.kind === "bot" && m.text.includes("第一句")), "first reply");
    const first = await latestReply();
    assert.equal((await bot()).lastReplyAt, first);
    const replyDelta = f.events.find(e => e.type === "thread.delta" && e.lastReplyAt === first && e.messages.some(m => m.author.kind === "bot" && m.text.includes("第一句")));
    assert.ok(replyDelta && replyDelta.type === "thread.delta", "the reply delta carries the owner's time");
    assert.equal(isAgentMessage(replyDelta), true);
    assert.equal(isAgentMessage({ ...replyDelta, lastReplyAt: "invalid" }), false);
    const currentSnap = f.events.findLast(e => e.type === "snapshot");
    assert.ok(currentSnap && currentSnap.type === "snapshot");
    assert.equal(isAgentMessage({
      ...currentSnap,
      snapshot: { ...currentSnap.snapshot, bots: currentSnap.snapshot.bots.map(b => b.id === "xiaocai" ? { ...b, lastReplyAt: first } : b) },
    }), true);
    assert.equal(isAgentMessage({
      ...currentSnap,
      snapshot: { ...currentSnap.snapshot, bots: currentSnap.snapshot.bots.map(b => b.id === "xiaocai" ? { ...b, lastReplyAt: "invalid" } : b) },
    }), false);
    const mark = f.events.length;
    await send(app, "reply-2", "第二句");
    const userDelta = f.events.slice(mark).find(e => e.type === "thread.delta" && e.messages.some(m => m.author.kind === "person" && m.text === "第二句"));
    assert.ok(userDelta && userDelta.type === "thread.delta");
    assert.equal(userDelta.lastReplyAt, first, "a user message alone does not count as a reply");
    await eventually(async () => (await app.ledger()).data.messages.some(m => m.author.kind === "bot" && m.text.includes("第二句")), "second reply");
    const second = await latestReply();
    assert.ok(second >= first);
    await app.command({ type: "bot.upsert", requestId: "forge-reply", bot: { id: "xiaocai", name: (await bot()).name, lastReplyAt: 1 } });
    assert.equal((await bot()).lastReplyAt, second, "clients cannot set the reply time");
    await app.command({ type: "bot.upsert", requestId: "quiet-new", bot: { id: "quiet", name: "安静" } });
    assert.equal("lastReplyAt" in (await app.ledger()).data.bots.find(b => b.id === "quiet")!, false);
    await app.mutate(l => { for (const b of l.data.bots) delete b.lastReplyAt; });
    await app.close();
    app = await f.open();
    assert.equal((await bot()).lastReplyAt, second, "older ledgers derive it from stored Bot messages");
    assert.equal("lastReplyAt" in (await app.ledger()).data.bots.find(b => b.id === "quiet")!, false);
  } finally {
    await app.close();
    await rm(f.dataDir, { recursive: true, force: true });
  }
});

test("new and reopened dispatch bodies send only allowed fields across T3, ACP, and self while keeping routing and boundaries", async t => {
  const projDir = await realpath(await mkdtemp(join(tmpdir(), "deepbot-dispatch-proj-")));
  const connDir = await realpath(await mkdtemp(join(tmpdir(), "deepbot-dispatch-conn-")));
  t.after(async () => {
    await rm(projDir, { recursive: true, force: true });
    await rm(connDir, { recursive: true, force: true });
  });
  const t3Server = await startT3Fixture({ root: projDir });
  t.after(() => t3Server.close());
  const t3Connector = new T3CodeConnector({ dataDir: connDir, url: t3Server.url, token: "secret", pollMs: 0 });
  const acpFixture = resolve(import.meta.dirname, "../test/fixtures/acp-peer.mjs");
  const acpConnector = new ACPConnector({ dataDir: connDir, id: "acp:test", name: "ACP 测试", command: process.execPath, args: [acpFixture, join(connDir, "acp-peer.json")] });

  let u1Id = "";
  let w1Id = "";
  let wExplicitId = "";
  let holdExplicitReview = false;
  let holdAcpReview = false;
  let wSelfId = "";
  let wAcpId = "";
  const f = await fixture({
    connectors: [t3Connector, acpConnector],
    script: (messages) => {
      const last = messages.filter((m) => m.role !== "system").at(-1);
      const user = content(messages.filter((m) => m.role === "user").at(-1));
      const batch = user.split("\n\n当前事项看板")[0] ?? user;
      if (isWorkerRequest(messages)) {
        if (last?.role === "toolResult" && last.toolName === "write") return call("record_artifact", { path: "self-out.txt" });
        if (last?.role === "toolResult" && last.toolName === "record_artifact") return text("self产物已写入");
        if (user.includes("self重开最新目标")) return text("self重开完成");
        return call("write", { path: "self-out.txt", content: "self-content" });
      }
      if (last?.role === "toolResult") return call("pass");
      if (batch.includes("派活结构化汇报")) {
        const wid = /"workId":"([^"]+)"/.exec(batch)?.[1];
        if (wid && batch.includes('"kind":"ready"')) {
          if ((wid === wExplicitId && holdExplicitReview) || (wid === wAcpId && holdAcpReview)) {
            return call("pass");
          }
          return call("work_review", { workId: wid, accepted: true, checks: ["已核验"], reply: "交付完成" });
        }
        return call("pass");
      }
      if (batch.includes("用户原话-记忆保存")) {
        const mid = /"messageId":"([^"]+)"/.exec(batch)![1]!;
        return call("memory_set", { text: "长期记忆：偏好简洁风格", sourceMessageIds: [mid] });
      }
      if (batch.includes("用户原话-新开无额外背景")) {
        return call("work_start", {
          reply: "已发起T3新事项",
          title: "修复派单正文",
          goal: "修复派单正文",
          criteria: ["核验派单正文"],
          assignee: "t3code",
          folder: projDir,
          sourceMessageIds: [u1Id],
        });
      }
      if (batch.includes("用户原话-重开无产物")) {
        return call("work_send", { workId: w1Id, text: "将标题改短为新名称" });
      }
      if (batch.includes("用户原话-新开带范围与背景")) {
        return call("work_start", {
          reply: "已发起带背景事项",
          title: "带背景新任务",
          goal: "实现新功能",
          criteria: ["测试通过"],
          scope: "仅限派单模块",
          context: "跨轮确认结论：采用精简格式",
          assignee: "t3code",
          folder: projDir,
          sourceMessageIds: [u1Id],
        });
      }
      if (batch.includes("用户原话-T3第二轮")) {
        return call("work_send", { workId: wExplicitId, text: "第二轮最新目标" });
      }
      if (batch.includes("用户原话-T3第三轮")) {
        return call("work_send", { workId: wExplicitId, text: "第三轮最新目标" });
      }
      if (batch.includes("用户原话-self重开")) {
        return call("work_send", { workId: wSelfId, text: "self重开最新目标" });
      }
      if (batch.includes("用户原话-ACP第一次重开")) {
        return call("work_send", { workId: wAcpId, text: "ACP无真实产物重开" });
      }
      if (batch.includes("用户原话-ACP第二次重开")) {
        return call("work_send", { workId: wAcpId, text: "ACP带真实产物重开" });
      }
      return call("pass");
    },
  });
  try {
    await f.app.command({ type: "settings.update", requestId: "conn-folders", settings: { connectedFolders: [f.dataDir, projDir] } });
    await f.app.command({
      type: "bot.upsert",
      requestId: "xiaoqi-upsert",
      bot: { id: "xiaoqi", name: "小器", instructions: "聊天人设：必须先复述需求再确认" },
    });
    await f.app.setFolder("xiaoqi", projDir, true);
    await send(f.app, "mem-1", "用户原话-记忆保存", "xiaoqi");
    await eventually(async () => (await f.app.ledger()).data.memories.some((m) => m.botId === "xiaoqi"), "memory saved");

    // 1. New T3 work without explicit scope/context.
    await send(f.app, "u1-new", "用户原话-新开无额外背景：帮我修复派单正文", "xiaoqi");
    await eventually(() => t3Server.state.launches === 1, "T3 new work launched");
    w1Id = (await f.app.ledger()).data.works.find((w) => w.title === "修复派单正文")!.id;
    u1Id = (await f.app.ledger()).data.messages.find((m) => m.requestId === "u1-new")!.id;
    const launch1 = t3Server.state.launchRequests[0]!;
    assert.equal(launch1.projectId, "p1");
    assert.equal(launch1.runtimeMode, "full-access");
    assert.equal(launch1.message, "Bot：小器\n\n目标：修复派单正文");
    await eventually(async () => (await f.app.ledger()).data.works.find((w) => w.id === w1Id)?.phase === "done", "T3 new work done");
    const work1AfterDone = (await f.app.ledger()).data.works.find((w) => w.id === w1Id)!;
    assert.ok(work1AfterDone.sourceMessageIds.includes(u1Id), "sourceMessageIds still retained on work");

    // 2. Reopen ended T3 work that only has T3 ready placeholder evidence -> no artifacts section.
    await f.app.command({ type: "message.send", requestId: "u-reopen-1", botId: "xiaoqi", threadId: "dm:xiaoqi", workId: w1Id, text: "用户原话-重开无产物" });
    await eventually(() => t3Server.state.launches === 2, "T3 reopened without artifacts");
    const launch2 = t3Server.state.launchRequests[1]!;
    assert.equal(launch2.title, "[小器] 将标题改短为新名称");
    assert.equal(launch2.message, "Bot：小器\n\n目标：将标题改短为新名称");
    await eventually(async () => {
      const l = await f.app.ledger();
      return l.data.assignments.filter((a) => a.workId === w1Id).length === 2 &&
        l.data.works.find((w) => w.id === w1Id)?.phase === "done";
    }, "T3 reopened work done");

    // 3. New T3 work with explicit scope & context + real artifacts across multiple reopens.
    await send(f.app, "u-explicit", "用户原话-新开带范围与背景", "xiaoqi");
    await eventually(() => t3Server.state.launches === 3, "T3 explicit new work launched");
    wExplicitId = (await f.app.ledger()).data.works.find((w) => w.title === "带背景新任务")!.id;
    const launch3 = t3Server.state.launchRequests[2]!;
    assert.equal(
      launch3.message,
      "Bot：小器\n\n目标：实现新功能\n\n范围：仅限派单模块\n\n背景：跨轮确认结论：采用精简格式",
    );
    const v1Path = join(projDir, "v1.txt");
    const v2Path = join(projDir, "v2.txt");
    await writeFile(v1Path, "v1-data");
    await f.app.addArtifact((await f.app.ledger()).data.works.find((w) => w.id === wExplicitId)!.assignmentId!, { path: v1Path }, "art-v1");
    await eventually(async () => (await f.app.ledger()).data.works.find((w) => w.id === wExplicitId)?.phase === "done", "explicit work round 1 done");

    holdExplicitReview = true;
    await f.app.command({ type: "message.send", requestId: "u-exp-2", botId: "xiaoqi", threadId: "dm:xiaoqi", workId: wExplicitId, text: "用户原话-T3第二轮" });
    await eventually(() => t3Server.state.launches === 4, "explicit work reopened round 2");
    const launch4 = t3Server.state.launchRequests[3]!;
    assert.equal(launch4.message, `Bot：小器\n\n目标：第二轮最新目标\n\n上一次产物：\n- ${v1Path}`);
    await eventually(async () => (await f.app.ledger()).data.works.find((w) => w.id === wExplicitId)?.phase === "review", "explicit work round 2 in review");
    const round2AssignmentId = (await f.app.ledger()).data.works.find((w) => w.id === wExplicitId)!.assignmentId!;
    await writeFile(v1Path, "v1-data-updated");
    await writeFile(v2Path, "v2-data");
    await f.app.addArtifact(round2AssignmentId, { path: v1Path }, "art-v1-r2");
    await f.app.addArtifact(round2AssignmentId, { path: v2Path }, "art-v2-r2");
    await f.app.reviewWork(wExplicitId, true, ["第二轮产物核验"], "第二轮完成", "rev-exp-2");

    await f.app.command({ type: "message.send", requestId: "u-exp-3", botId: "xiaoqi", threadId: "dm:xiaoqi", workId: wExplicitId, text: "用户原话-T3第三轮" });
    await eventually(() => t3Server.state.launches === 5, "explicit work reopened round 3");
    const launch5 = t3Server.state.launchRequests[4]!;
    assert.equal(launch5.message, `Bot：小器\n\n目标：第三轮最新目标\n\n上一次产物：\n- ${v2Path}`);
    assert.equal(launch5.message.includes(v1Path), false);
    const expRound3Assign = (await f.app.ledger()).data.assignments.filter((a) => a.workId === wExplicitId)[2]!;
    assert.deepEqual(expRound3Assign.brief.dispatch, {
      kind: "reopen",
      goal: "第三轮最新目标",
      artifacts: [{ name: "v2.txt", path: v2Path }],
    });

    // 4. Self new + reopen with real record_artifact.
    const selfWork = await f.app.createWork("xiaoqi", {
      title: "self创建产物",
      goal: "self创建产物",
      criteria: ["生成self-out.txt"],
      folder: projDir,
      assignee: "self",
      sourceMessageIds: [u1Id],
    }, "self-dispatch-test");
    wSelfId = selfWork.id;
    await eventually(async () => (await f.app.ledger()).data.works.find((w) => w.id === wSelfId)?.phase === "done", "self work round 1 done");
    const selfCallsRound1 = f.mock.calls.filter((c) => c.model.provider === "self:test");
    assert.ok(selfCallsRound1.length > 0);
    assert.ok(!JSON.stringify(selfCallsRound1[0]!.messages).includes("聊天人设：必须先复述需求再确认"));
    assert.equal(
      content(selfCallsRound1[0]!.messages.find((m) => m.role === "user")),
      "Bot：小器\n\n目标：self创建产物",
    );

    const callsBeforeSelfReopen = f.mock.calls.filter((c) => c.model.provider === "self:test").length;
    await f.app.command({ type: "message.send", requestId: "u-self-2", botId: "xiaoqi", threadId: "dm:xiaoqi", workId: wSelfId, text: "用户原话-self重开" });
    await eventually(async () => {
      const l = await f.app.ledger();
      return l.data.assignments.filter((a) => a.workId === wSelfId).length === 2 &&
        l.data.works.find((w) => w.id === wSelfId)?.phase === "done";
    }, "self work round 2 done");
    const selfReopenCall = f.mock.calls.filter((c) => c.model.provider === "self:test").slice(callsBeforeSelfReopen)[0]!;
    const selfReopenUsers = selfReopenCall.messages.filter((m) => m.role === "user").map(content);
    assert.equal(
      selfReopenUsers.at(-1),
      `Bot：小器\n\n目标：self重开最新目标\n\n上一次产物：\n- ${join(projDir, "self-out.txt")}`,
    );

    // 5. ACP new + reopen (prose ready filtered, real diff artifact kept).
    const acpWork = await f.app.createWork("xiaoqi", {
      title: "ACP新任务",
      goal: "ACP新任务",
      criteria: ["完成ACP检查"],
      folder: projDir,
      assignee: "acp:test",
      sourceMessageIds: [u1Id],
    }, "acp-dispatch-test");
    wAcpId = acpWork.id;
    await eventually(async () => (await f.app.ledger()).data.works.find((w) => w.id === wAcpId)?.phase === "done", "ACP work round 1 done");
    const acpRecords = new DurableRecords<{ assignmentId: string; reports: Report[]; inputs: { inputId: string; text: string }[] }>(connDir, "acp:test");
    assert.equal(
      acpRecords.get(acpWork.assignmentId!)!.inputs[0]!.text,
      "Bot：小器\n\n目标：ACP新任务",
    );

    await f.app.command({ type: "message.send", requestId: "u-acp-2", botId: "xiaoqi", threadId: "dm:xiaoqi", workId: wAcpId, text: "用户原话-ACP第一次重开" });
    await eventually(async () => {
      const l = await f.app.ledger();
      return l.data.assignments.filter((a) => a.workId === wAcpId).length === 2 &&
        l.data.works.find((w) => w.id === wAcpId)?.phase === "done";
    }, "ACP work round 2 done");
    const acpAssignment2 = (await f.app.ledger()).data.assignments.filter((a) => a.workId === wAcpId)[1]!;
    assert.equal(acpRecords.get(acpAssignment2.id)!.inputs[0]!.text, "Bot：小器\n\n目标：ACP无真实产物重开");

    const acpDiffPath = join(projDir, "acp-diff.txt");
    await writeFile(acpDiffPath, "acp diff content");
    const acpWithArt = await f.app.createWork("xiaoqi", {
      title: "ACP有产物任务",
      goal: "ACP有产物任务",
      criteria: ["生成acp-diff.txt"],
      folder: projDir,
      assignee: "acp:test",
    }, "acp-dispatch-art");
    wAcpId = acpWithArt.id;
    await eventually(async () => (await f.app.ledger()).data.works.find((w) => w.id === wAcpId)?.phase === "done", "ACP art work round 1 done");
    holdAcpReview = true;
    await f.app.command({ type: "message.send", requestId: "u-acp-3", botId: "xiaoqi", threadId: "dm:xiaoqi", workId: wAcpId, text: "用户原话-ACP第二次重开" });
    await eventually(async () => (await f.app.ledger()).data.works.find((w) => w.id === wAcpId)?.phase === "review", "ACP art work round 2 in review");
    const acpArtAssign2 = (await f.app.ledger()).data.works.find((w) => w.id === wAcpId)!.assignmentId!;
    await f.app.acceptReport({
      id: "acp-diff-report",
      assignmentId: acpArtAssign2,
      kind: "artifact",
      text: "文件改动",
      evidence: [{ path: acpDiffPath }],
      createdAt: Date.now(),
    });
    holdAcpReview = false;
    await f.app.reviewWork(wAcpId, true, ["ACP产物核验"], "ACP第二轮完成", "rev-acp-2");
    await f.app.command({ type: "message.send", requestId: "u-acp-4", botId: "xiaoqi", threadId: "dm:xiaoqi", workId: wAcpId, text: "用户原话-ACP第一次重开" });
    await eventually(async () => (await f.app.ledger()).data.assignments.filter((a) => a.workId === wAcpId).length === 3 && (await f.app.ledger()).data.works.find((w) => w.id === wAcpId)?.phase === "done", "ACP art work round 3 done");
    const acpArtAssign3 = (await f.app.ledger()).data.assignments.filter((a) => a.workId === wAcpId)[2]!;
    assert.equal(
      acpRecords.get(acpArtAssign3.id)!.inputs[0]!.text,
      `Bot：小器\n\n目标：ACP无真实产物重开\n\n上一次产物：\n- ${acpDiffPath}`,
    );

    // 6. Wire validation & forbidden-content scan across all recorded prompts.
    const allDispatched = [
      ...t3Server.state.launchRequests.map((r) => String(r.message)),
      ...f.mock.calls.filter((c) => c.model.provider === "self:test").flatMap((c) => c.messages.filter((m) => m.role === "user").map(content)),
      ...[acpWork.assignmentId!, acpAssignment2.id, acpArtAssign3.id].map((id) => acpRecords.get(id)!.inputs[0]!.text),
    ];
    for (const body of allDispatched) {
      for (const forbidden of ["用户原话-", "聊天人设：", "长期记忆：", "[DeepBot assignment:", "工作目录：", "负责人指令：", "上下文与交接：", "权限约束：", "连接的目录：", "不要扩大任务范围", "验收标准："]) {
        assert.equal(body.includes(forbidden), false, `dispatch body must not include ${forbidden}: ${body}`);
      }
    }
    const snapEvent = f.events.findLast((e) => e.type === "snapshot");
    assert.ok(snapEvent && snapEvent.type === "snapshot");
    assert.equal(isAgentMessage(snapEvent), true);
    assert.equal(isAgentMessage({
      ...snapEvent,
      snapshot: {
        ...snapEvent.snapshot,
        assignments: snapEvent.snapshot.assignments.map((a, i) =>
          i === 0 ? { ...a, brief: { ...a.brief, dispatch: { kind: "reopen" } } } : a,
        ),
      },
    }), false);
    const { dispatch: _omittedDispatch, ...baseBrief } = snapEvent.snapshot.assignments[0]!.brief;
    const legacyRendered = formatBriefPrompt({
      ...baseBrief,
      instructions: "负责人聊天人设",
      scope: projDir,
      cwd: projDir,
      context: JSON.stringify({
        messages: [{ id: "m-old", author: "person", text: "旧用户原话" }],
        background: "人工背景",
        memory: [{ id: "mem-old", text: "旧记忆" }],
        handoff: { progress: "旧进度", reports: [{ id: "r1", text: "旧汇报" }], artifacts: [] },
      }),
    });
    assert.equal(
      legacyRendered,
      "Bot：小器\n\n目标：修复派单正文\n\n背景：人工背景",
    );
  } finally {
    await f.cleanup();
  }
});

test("work_start and work_review do not require criteria or checks, omit criteria from dispatch prompts, and remain compatible with historical works", async () => {
  const { FRONT_INSTRUCTIONS } = await import("../src/runtime/app-agy-host.ts");
  const { reportInputText } = await import("../src/work/ledger.ts");
  assert.equal(FRONT_INSTRUCTIONS.includes("验收标准"), false);
  assert.equal(FRONT_INSTRUCTIONS.includes("按 criteria 逐条验收"), false);
  const readyPrompt = reportInputText("work:1", { id: "r1", assignmentId: "a1", kind: "ready", text: "完成", createdAt: 1 });
  assert.equal(readyPrompt.includes("验收标准"), false);

  const f = await fixture({
    script: (messages) => {
      const last = messages.filter((m) => m.role !== "system").at(-1);
      const user = content(messages.filter((m) => m.role === "user").at(-1));
      const batch = user.split("\n\n当前事项看板")[0] ?? user;
      if (isWorkerRequest(messages)) return text("后台已完成无标准事项");
      if (last?.role === "toolResult") return call("pass");
      if (batch.includes("派活结构化汇报") && batch.includes('"kind":"ready"')) {
        const wid = /"workId":"([^"]+)"/.exec(batch)?.[1];
        if (wid) return call("work_review", { workId: wid, accepted: true, reply: "无 checks 直接交付完成" });
        return call("pass");
      }
      if (batch.includes("发起无标准派单")) {
        return call("work_start", {
          reply: "已发起无标准事项",
          title: "自由派单测试",
          goal: "按个人规矩直接完成任务",
          assignee: "self",
        });
      }
      return call("pass");
    },
  });
  try {
    const frontBridgeTools = f.app.frontBridge.map((factory) => factory("conv:test", () => "task:test"));
    const startSchema = frontBridgeTools.find((t) => t.name === "work_start")?.inputSchema as { required?: string[] } | undefined;
    const reviewSchema = frontBridgeTools.find((t) => t.name === "work_review")?.inputSchema as { required?: string[] } | undefined;
    assert.ok(startSchema && !startSchema.required?.includes("criteria"), "work_start schema must not require criteria");
    assert.ok(reviewSchema && !reviewSchema.required?.includes("checks"), "work_review schema must not require checks");

    await send(f.app, "free-dispatch", "发起无标准派单");
    await eventually(
      async () => (await f.app.ledger()).data.works.find((w) => w.title === "自由派单测试")?.phase === "done",
      "criteria-free work started and reviewed without checks",
    );
    const created = (await f.app.ledger()).data.works.find((w) => w.title === "自由派单测试")!;
    assert.deepEqual(created.criteria, []);
    assert.equal(created.progress, "已验收交付");
    const selfCall = f.mock.calls.find((c) => c.model.provider === "self:test")!;
    const selfBody = content(selfCall.messages.find((m) => m.role === "user"));
    assert.equal(selfBody, "Bot：小菜\n\n目标：按个人规矩直接完成任务");
    assert.equal(selfBody.includes("验收标准"), false);

    // Historical work with non-empty criteria still reviews smoothly without checks.
    const legacy = await f.app.createWork("xiaocai", {
      title: "历史事项兼容",
      goal: "兼容已有 criteria 字段",
      criteria: ["历史标准1", "历史标准2"],
      assignee: "self",
    }, "legacy-criteria-compat");
    assert.deepEqual(legacy.criteria, ["历史标准1", "历史标准2"]);
    await eventually(
      async () => (await f.app.ledger()).data.works.find((w) => w.id === legacy.id)?.phase === "done",
      "historical work reviewed without checks",
    );
  } finally {
    await f.cleanup();
  }
});

test("Herdr cleanup replies with the results of individual closes in the current chat", async () => {
 const core = fakeHerdr(true, {}, { spaces: [{ id: "sp-local", name: "deepbot", machine: null, active: true }] });
 const owned = { turn: 1, screen: "", foreground: "", labels: { "deepbot.started": "1" } };
 core.terminals.set("t1", { ...owned, state: "finished", status: "", app: null, reason: "exited", exit: 0 });
 core.terminals.set("t2", { ...owned, state: "finished", status: "", app: null, reason: "exited", exit: 0, labels: {} });
 core.terminals.set("t3", { ...owned, state: "live", status: "blocked", kind: "permission", app: "claude" });
 core.terminals.set("t4", { ...owned, state: "finished", status: "", app: null, reason: "exited", exit: 1 });
 core.terminals.set("t5", { ...owned, state: "live", status: "done", app: "claude" });
 core.terminals.set("t6", { ...owned, state: "live", status: "idle", app: "claude", labels: {} });
 core.terminals.set("t7", { ...owned, state: "live", status: "working", app: "claude" });
 core.terminals.set("t8", { state: "live", status: "", turn: 0, screen: "", app: "bash", foreground: "bash", rootPid: 4001, pid: 4001, rootArgv: ["/bin/bash"], argv: ["/bin/bash"], labels: {} });
 core.terminals.set("t9", { state: "live", status: "", turn: 1, screen: "", app: "bash", foreground: "bash", rootPid: 4002, pid: 4002, rootArgv: ["/bin/bash"], argv: ["/bin/bash"], labels: { "alma.session": "claude:id:s9" } });
 core.terminals.set("t10", { state: "live", status: "", turn: 0, screen: "", app: "bash", foreground: "npm", rootPid: 4003, pid: 4099, rootArgv: ["/bin/bash"], argv: ["npm", "run", "dev"], labels: {} });
 const herdr = new HerdrConnector({ dataDir: "/nonexistent",
  config: { agents: [], controlExisting: false, hc: process.execPath, app: process.execPath }, run: core.run });
 const code = `
   const { terminals } = await tools.mcp__herdr__herdr_overview({ includeFinished: true });
   const counts = { closed: 0, skipped: 0, unconfirmed: 0 };
   for (const terminal of terminals) {
     if (!terminal.closable) { counts.skipped++; continue; }
     const result = await tools.mcp__herdr__herdr_agent_close({ terminal: terminal.terminal });
     counts[result.outcome]++;
   }
   text("已关闭 " + counts.closed + " 个，跳过 " + counts.skipped + " 个。");
 `;
 const f = await fixture({ connectors: [herdr], script: messages => {
  const last = messages.at(-1);
  return last?.role === "toolResult" ? text(content(last)) : call("codemode", { code });
 }});
 try {
  await send(f.app, "herdr-cleanup", "清理没在跑的 Herdr 终端");
  await eventually(async () => (await f.app.ledger()).data.messages.some(message =>
   message.author.kind === "bot" && message.threadId === "dm:xiaocai" && message.text.includes("已关闭 7 个，跳过 3 个。")),
  "Herdr cleanup reply in the same chat");
  assert.deepEqual([...core.terminals.keys()], ["t3", "t7", "t10"]);
  assert.equal((await f.app.ledger()).data.works.length, 0);
 } finally {
  await f.cleanup();
 }
});

test("Herdr executor takes work with a chosen agent and model, and its ready report moves the work to review", async () => {
 const herdrCore = fakeHerdr(true, {}, { spaces: [{ id: "sp-local", name: "deepbot", machine: null, active: true }] });
 const herdrDir = await mkdtemp(join(tmpdir(), "deepbot-herdr-runtime-"));
 const agents = [{ id: "claude", name: "Claude Code", command: process.execPath, modelFlag: "--model" }, { id: "plain", command: process.execPath }];
 const herdr = new HerdrConnector({ dataDir: herdrDir, config: { agents, controlExisting: false, hc: process.execPath, app: process.execPath }, run: herdrCore.run, observeMs: 0 });
 const f = await fixture({ connectors: [herdr] });
 try {
  const ledger = await f.app.ledger();
  assert.equal(ledger.data.connectors.find(c => c.id === "herdr")?.dispatch?.steer, true);
  assert.deepEqual(f.app.mentionedAssignees(ledger, ["在 Herdr 里开 Codex 修一下"]), { named: "herdr", refused: [] });
  await assert.rejects(f.app.createWork("xiaocai", { title: "x", goal: "x", criteria: ["x"], assignee: "herdr", herdrAgent: "plain", herdrModel: "gpt" }, "bad-model"), /未配置模型参数/);
  await assert.rejects(f.app.createWork("xiaocai", { title: "x", goal: "x", criteria: ["x"], assignee: "self", herdrAgent: "claude" }, "not-herdr"), /只对 Herdr 生效/);
  await f.app.createWork("xiaocai", { title: "修测试", goal: "修好测试", criteria: ["测试通过"], assignee: "herdr", herdrAgent: "claude", herdrModel: "opus" }, "herdr-work");
  const work = (await f.app.ledger()).data.works.find(w => w.title === "修测试")!;
  assert.deepEqual(work.herdrLaunch, { assignee: "herdr", agent: "claude", model: "opus" });
  await eventually(async () => (await f.app.ledger()).data.assignments.find(a => a.workId === work.id)?.sessionRef, "Herdr agent attached");
  const tab = herdrCore.calls.find(args => args[1] === "tab.new")!;
  assert.deepEqual(JSON.parse(tab[2]!).argv, [process.execPath, "--model", "opus"]);
  assert.match(herdrCore.sent[0]!.text, /目标：修好测试/);
  const terminal = herdrCore.terminals.get("t9")!;
  terminal.status = "working";
  await eventually(async () => (await f.app.ledger()).data.works.find(w => w.id === work.id)?.phase === "running", "work runs");
  terminal.status = "done";
  terminal.turn = 1;
  terminal.screen = "测试全部通过";
  await eventually(async () => (await f.app.ledger()).data.works.find(w => w.id === work.id)?.phase === "review", "ready report moves the work to review");
 } finally {
  await f.cleanup();
  await rm(herdrDir, { recursive: true, force: true });
 }
});

test("Herdr dispatch keeps the Bot's chosen agent and model when the user names that agent, and rules carry Herdr defaults", async () => {
 const herdrCore = fakeHerdr();
 const herdrDir = await mkdtemp(join(tmpdir(), "deepbot-herdr-route-"));
 const agents = [
  { id: "codex", name: "Codex", command: process.execPath, args: ["--no-daemon"], modelFlag: "--model" },
  { id: "claude", name: "Claude Code", command: process.execPath, modelFlag: "--model", models: ["opus"] },
 ];
 const herdr = new HerdrConnector({ dataDir: herdrDir, config: { agents, controlExisting: false, hc: process.execPath, app: process.execPath }, run: herdrCore.run, observeMs: 0 });
 // A Codex ACP executor whose name the user's "使用codex" also matches.
 const f = await fixture({ connectors: [new FixtureConnector("acp:codex", "Codex ACP"), herdr], debounceMs: 600_000 });
 const source = async (key: string, text: string) => {
  await send(f.app, key, text);
  return (await f.app.ledger()).data.messages.find(m => m.requestId === key)!.id;
 };
 const assigneeOf = async (workId: string) => (await f.app.ledger()).data.assignments.find(a => a.workId === workId)?.assignee;
 try {
  // The 2026-12-01 incident: the Bot picked Herdr's Codex, but "使用codex" rerouted the work to Codex ACP and the Herdr options were rejected.
  const incident = await source("incident", "开个任务，检查下当前项目情况，默认使用codex 的gpt-6.2-sol");
  const work = await f.app.createWork("xiaocai", { title: "检查项目", goal: "检查项目", criteria: ["报告现状"], assignee: "herdr", herdrAgent: "codex", herdrModel: "gpt-6.2-sol", sourceMessageIds: [incident] }, "incident");
  assert.deepEqual(work.herdrLaunch, { assignee: "herdr", agent: "codex", model: "gpt-6.2-sol" });
  assert.equal(await assigneeOf(work.id), "herdr");
  // Chat batches stay pending here, which holds dispatch back; the launch line is what the stored options resolve to.
  assert.deepEqual(resolveLaunch(herdr.config(), work.herdrLaunch!.agent, work.herdrLaunch!.model).argv, [process.execPath, "--no-daemon", "--model", "gpt-6.2-sol"]);

  // Herdr options alone pick Herdr.
  const plain = await source("plain", "帮我看看 README");
  const implied = await f.app.createWork("xiaocai", { title: "隐含", goal: "隐含", criteria: ["x"], herdrAgent: "claude", sourceMessageIds: [plain] }, "implied");
  assert.equal(await assigneeOf(implied.id), "herdr");

  // Naming the ACP outright still wins, and the error says where the work went and why.
  const acp = await source("acp", "这次用 Codex ACP 做");
  await assert.rejects(f.app.createWork("xiaocai", { title: "x", goal: "x", criteria: ["x"], assignee: "herdr", herdrAgent: "codex", sourceMessageIds: [acp] }, "acp-named"),
   /实际派给 Codex ACP（用户原话点名了它）.*只对 Herdr 生效/);

  // A "*" rule matches everything and supplies the default agent and model; explicit options still win.
  await f.app.command({ type: "rule.upsert", requestId: "herdr-rule", rule: { id: "herdr-default", botId: "xiaocai", name: "默认交给 Herdr", match: { keywords: ["*"] }, assignee: "herdr", herdrAgent: "codex", herdrModel: "gpt-6.2-sol", askFirst: false, enabled: true, confirmed: true } });
  const byRule = await f.app.createWork("xiaocai", { title: "按规矩", goal: "按规矩", criteria: ["x"], sourceMessageIds: [plain] }, "by-rule");
  assert.equal(await assigneeOf(byRule.id), "herdr");
  assert.deepEqual(byRule.herdrLaunch, { assignee: "herdr", agent: "codex", model: "gpt-6.2-sol" });
  const overridden = await f.app.createWork("xiaocai", { title: "覆盖", goal: "覆盖", criteria: ["x"], herdrAgent: "claude", herdrModel: "opus", sourceMessageIds: [plain] }, "overridden");
  assert.deepEqual(overridden.herdrLaunch, { assignee: "herdr", agent: "claude", model: "opus" });
  // Moving a rule to another executor drops its Herdr options; a bad model for Herdr is refused.
  await f.app.command({ type: "rule.upsert", requestId: "self-rule", rule: { id: "moved", botId: "xiaocai", name: "改派", match: { keywords: ["改派"] }, assignee: "self", herdrAgent: "codex", herdrModel: "gpt", askFirst: false, enabled: true, confirmed: true } });
  const moved = (await f.app.ledger()).data.rules.find(r => r.id === "moved")!;
  assert.equal(moved.herdrAgent ?? moved.herdrModel, undefined);
  await assert.rejects(f.app.command({ type: "rule.upsert", requestId: "bad-rule", rule: { id: "bad", botId: "xiaocai", name: "坏规矩", match: { keywords: ["坏"] }, assignee: "herdr", herdrModel: "-x", askFirst: false, enabled: true, confirmed: true } }), /模型名无效/);

  // Without options, the agent the user named is launched.
  await f.app.command({ type: "rule.upsert", requestId: "herdr-rule-plain", rule: { id: "herdr-default", botId: "xiaocai", name: "默认交给 Herdr", match: { keywords: ["*"] }, assignee: "herdr", askFirst: false, enabled: true, confirmed: true } });
  const claude = await source("claude", "用 Claude Code 修一下测试");
  const inferred = await f.app.createWork("xiaocai", { title: "推断", goal: "推断", criteria: ["x"], sourceMessageIds: [claude] }, "inferred");
  assert.deepEqual(inferred.herdrLaunch, { assignee: "herdr", agent: "claude" });

  // Quoted/pasted error reports and multi-option prompts do not hijack default Herdr routing.
  const ledgerNow = await f.app.ledger();
  const pastedIncident =
    "重新派单给 Codex 再次受阻了：Herdr 在等待 Codex 启动就绪时超时，报错终端输出尚未稳定（任务内容未写入），事项当前已标记为失败。\n" +
    "你看是让我再重试派一次给 Codex，还是改派给 T3 Code / Antigravity / 后台分身来继续优化？  产生这个问题，优化下";
  assert.deepEqual(f.app.mentionedAssignees(ledgerNow, [pastedIncident]), { refused: [] });
  assert.deepEqual(
    f.app.mentionedAssignees(ledgerNow, ["报错「无法派给 T3 Code」，排查一下这个 bug"]),
    { refused: [] },
  );
  assert.deepEqual(
    f.app.mentionedAssignees(ledgerNow, ["> 改派给 T3 Code 失败\n```\n派给 T3 Code\n```\n排查一下"]),
    { refused: [] },
  );
  assert.deepEqual(
    f.app.mentionedAssignees(ledgerNow, ["报错「派给 T3 Code 失败」，这次你用 Herdr 帮我修"]),
    { named: "herdr", refused: [] },
  );
  const pastedMsg = await source("pasted-error", pastedIncident);
  const pastedWork = await f.app.createWork(
    "xiaocai",
    { title: "优化超时", goal: "优化超时", criteria: ["测试通过"], assignee: "herdr", herdrAgent: "codex", sourceMessageIds: [pastedMsg] },
    "pasted-error",
  );
  assert.equal(await assigneeOf(pastedWork.id), "herdr");
 } finally {
  await f.cleanup();
  await rm(herdrDir, { recursive: true, force: true });
 }
});

test("Herdr work_start sees a newly announced agent and relays a real launch refusal for an explicitly named unlisted ID", async () => {
 const herdrDir = await mkdtemp(join(tmpdir(), "deepbot-herdr-discover-"));
 const appHome = process.env.HERDR_APP_HOME;
 process.env.HERDR_APP_HOME = herdrDir;
 const core = fakeHerdr(true, {}, { spaces: [{ id: "sp-local", name: "deepbot", machine: null, active: true }] });
 const attempted: string[][] = [];
 const missing = "future-cli-not-installed";
 const failure = `could not start ${missing}: No such file or directory`;
 const herdr = new HerdrConnector({
  dataDir: herdrDir, observeMs: 0,
  run: async (bin, args, timeout) => {
   if (args[0] === "send" && args.at(-1) === missing) {
    attempted.push(args);
    return { code: 4, stdout: "", stderr: JSON.stringify({ error: { kind: "spawn_failed", message: failure } }) };
   }
   return core.run(bin, args, timeout);
  },
 });
 await writeFile(join(herdrDir, "connectors.json"), JSON.stringify({ herdr: { hc: process.execPath, app: process.execPath, agents: [] } }));
 const dispatched = new Set<string>();
 const f = await fixture({ connectors: [herdr], script: messages => {
  const user = content(messages.findLast(message => message.role === "user"));
  if (user.includes("派活结构化汇报") || dispatched.has(user)) return call("pass");
  if (user.includes("Future Tool")) {
   assert.match(activeStateSection(messages), /"id":"new-tool","name":"Future Tool"/);
   dispatched.add(user);
   return call("work_start", { title: "新智能体", goal: "运行验证", criteria: ["回传结果"], assignee: "herdr", reply: "已发起验证" });
  }
  if (user.includes(missing)) {
   dispatched.add(user);
   return call("work_start", { title: "点名启动", goal: "运行验证", criteria: ["回传结果"], herdrAgent: missing, reply: "已发起点名启动" });
  }
  return call("pass");
 } });
 try {
  assert.deepEqual(f.app.herdrAgents(), []);
  await writeFile(join(herdrDir, "shared.json"), JSON.stringify({ "new-menu.agents": { "": [
   { key: "new-tool", name: "Future Tool", run: ["future-runner", "--interactive"], installed: true },
  ] } }));
  await send(f.app, "discover-future", "在 Herdr 里开 Future Tool 做验证");
  await eventually(() => core.sent.length === 1, "menu agent receives the real work brief");
  const tab = core.calls.find(args => args[1] === "tab.new")!;
  assert.deepEqual(JSON.parse(tab[2]!).argv, ["future-runner", "--interactive"]);
  await assert.rejects(f.app.createWork("xiaocai", {
   title: "未点名", goal: "运行验证", criteria: ["回传结果"], herdrAgent: missing,
  }, "not-named"), /用户明确点名/);
  assert.equal(attempted.length, 0);

  await send(f.app, "try-missing", `用 Herdr 的 ${missing} 做验证`);
  const failedWork = async () => (await f.app.ledger()).data.works.find(work => work.title === "点名启动" && work.phase === "failed");
  await eventually(failedWork, "Herdr's actual spawn result is stored on the work");
  const failed = (await failedWork())!;
  assert.deepEqual(failed.herdrLaunch, { assignee: "herdr", agent: missing });
  assert.equal(attempted.length, 1);
  assert.equal(attempted[0]?.at(-1), missing);
  assert.ok(core.calls.some(args => args[0] === "run" && args.includes("--keep") && !args.includes("--")));
  const ledger = await f.app.ledger();
  const assignment = ledger.data.assignments.find(assignment => assignment.workId === failed.id)!;
  assert.ok((await f.app.detailReports([assignment.id])).some(report => report.text.includes(failure)));
  assert.equal(core.sent.length, 1);
 } finally {
  await f.cleanup();
  await rm(herdrDir, { recursive: true, force: true });
  if (appHome === undefined) delete process.env.HERDR_APP_HOME;
  else process.env.HERDR_APP_HOME = appHome;
 }
});

test("work.open-herdr focuses the bound Herdr terminal and rejects non-Herdr, unbound, guest, and remote works", async () => {
 const herdrCore = fakeHerdr();
 const herdrDir = await mkdtemp(join(tmpdir(), "deepbot-herdr-open-"));
 const agents = [{ id: "claude", name: "Claude Code", command: process.execPath, modelFlag: "--model", models: ["opus"] }];
 const herdr = new HerdrConnector({
  dataDir: herdrDir,
  config: { agents, controlExisting: false, hc: process.execPath, app: process.execPath },
  run: herdrCore.run,
  observeMs: 0,
 });
 const f = await fixture({ connectors: [herdr], partitioned: false });
 try {
  await assert.rejects(
   f.app.command({ type: "work.open-herdr", workId: "missing-work", requestId: "open-missing" }),
   /找不到该事项/,
  );

  // Non-Herdr work
  const selfWork = await f.app.createWork("xiaocai", { title: "本地任务", goal: "本地执行", criteria: ["完成"], assignee: "self" }, "self-work");
  await assert.rejects(
   f.app.command({ type: "work.open-herdr", workId: selfWork.id, requestId: "open-self" }),
   /当前派工未使用 Herdr 执行器/,
  );

  // Bound Herdr work
  const herdrWork = await f.app.createWork("xiaocai", { title: "Herdr 任务", goal: "修好测试", criteria: ["通过"], assignee: "herdr", herdrAgent: "claude" }, "herdr-open-work");
  await eventually(async () => (await f.app.ledger()).data.assignments.find(a => a.workId === herdrWork.id)?.sessionRef?.conversationId, "Herdr terminal bound");
  const ack = await connectorCommand(f.app, f.events, { type: "work.open-herdr", workId: herdrWork.id, requestId: "open-ok" });
  assert.equal(ack.type, "ack");
  assert.ok(herdrCore.calls.some(args => args[0] === "do" && args[1] === "pane.focus" && args[2] === JSON.stringify({ terminal: "t9" })));
  assert.ok(herdrCore.calls.some(args => args.length === 0));

  // Guest principal rejected
  await assert.rejects(
   f.app.executeLocalCommand({ type: "work.open-herdr", workId: herdrWork.id, requestId: "open-guest" }, true, {
    kind: "guest",
    grantId: "grant-1",
    botId: "xiaocai",
    guestAccountId: "acct:guest",
    guestName: "访客",
    ownerName: "主人",
    active: () => true,
   }),
   /此操作仅限所有者/,
  );

  // Unbound pending and ended Herdr assignments, mismatched assignee, and remote bot rejected
  const root = f.app["root"];
  await root.commit(async tx => {
   const l = await tx.doc(LedgerDoc, root.id);
   const a = l.data.assignments.find(item => item.id === herdrWork.assignmentId)!;
   delete a.sessionRef;
   a.state = "pending";
  }, ctx);
  await assert.rejects(
   f.app.command({ type: "work.open-herdr", workId: herdrWork.id, requestId: "open-pending" }),
   /派工仍在排队，尚未绑定 Herdr 终端/,
  );

  await root.commit(async tx => {
   const l = await tx.doc(LedgerDoc, root.id);
   const a = l.data.assignments.find(item => item.id === herdrWork.assignmentId)!;
   a.state = "ended";
  }, ctx);
  await assert.rejects(
   f.app.command({ type: "work.open-herdr", workId: herdrWork.id, requestId: "open-ended-unbound" }),
   /尚未绑定 Herdr 终端/,
  );

  await root.commit(async tx => {
   const l = await tx.doc(LedgerDoc, root.id);
   const a = l.data.assignments.find(item => item.id === herdrWork.assignmentId)!;
   a.state = "running";
   a.sessionRef = { id: a.id, assignee: "t3code", conversationId: "t9" };
  }, ctx);
  await assert.rejects(
   f.app.command({ type: "work.open-herdr", workId: herdrWork.id, requestId: "open-mismatch" }),
   /Herdr 终端信息与当前派工不一致/,
  );

  await root.commit(async tx => {
   const l = await tx.doc(LedgerDoc, root.id);
   const bot = l.data.bots.find(item => item.id === "xiaocai")!;
   bot.homeHostId = "remote-host-id";
  }, ctx);
  await assert.rejects(
   f.app.command({ type: "work.open-herdr", workId: herdrWork.id, requestId: "open-remote" }),
   /该事项所属会话不在本机，无法打开 Herdr/,
  );
 } finally {
  await f.cleanup();
  await rm(herdrDir, { recursive: true, force: true });
 }
});

test("foreground status settles cleanly after work_start receipt without post-receipt thinking or pass tool flicker, while preserving genuine follow-up work", async () => {
 const heldWorker = Promise.withResolvers<void>();
 const heldFollowupThink = Promise.withResolvers<void>();
 let quietPassReturned = false;
 const executor = new FixtureConnector("quiet-exec", "测试执行器");
 const f = await fixture({
  debounceMs: 0,
  connectors: [executor],
  script: async (messages, signal) => {
   if (isWorkerRequest(messages)) {
    await until(heldWorker.promise, signal);
    return text("done");
   }
   const last = messages.filter(m => m.role !== "system").at(-1);
   const prompt = content(messages.filter(m => m.role === "user").at(-1));
   const batch = prompt.split("\n\n当前事项看板")[0] ?? prompt;
   if (batch.includes("派活结构化汇报")) return call("pass");

   if (batch.includes("测试回执后安静收尾")) {
    if (last?.role === "toolResult") {
     await sleep(1100);
     quietPassReturned = true;
     return call("pass");
    }
    return call("work_start", {
     reply: "已发起无闪烁验证事项",
     title: "无闪烁验证事项",
     goal: "验证回执后不再闪烁思考和工具提示",
     criteria: ["完成"],
     assignee: executor.id,
    });
   }

   if (batch.includes("测试回执后继续干活")) {
    if (last?.role === "toolResult") {
     if (last.toolName === "work_start") return call("current_time");
     if (last.toolName === "current_time") {
      await until(heldFollowupThink.promise, signal);
      return text("顺便查好了当前时间");
     }
     return call("pass");
    }
    return call("work_start", {
     reply: "已先发起事项，我再帮你查下时间",
     title: "继续干活验证事项",
     goal: "验证后续工具调用仍显示状态",
     criteria: ["完成"],
     assignee: executor.id,
    });
   }

   return call("pass");
  },
 });

 try {
  // 1. Single work_start + delayed pass: once receipt message lands, no thinking/tool flicker appears.
  const eventsBefore = f.events.length;
  await send(f.app, "quiet-receipt-1", "测试回执后安静收尾");
  await eventually(
   async () => (await f.app.ledger()).data.messages.some(m => m.author.kind === "bot" && m.text === "已发起无闪烁验证事项"),
   "work_start receipt message committed",
  );
  const receiptEventIndex = f.events.findIndex(
   (e, i) => i >= eventsBefore && e.type === "snapshot" && e.snapshot.messages.some(m => m.text === "已发起无闪烁验证事项"),
  );
  assert.ok(receiptEventIndex >= 0, "receipt snapshot emitted");

  // Wait until round 2 (pass) has finished sleeping, returned pass, and settled.
  await eventually(() => quietPassReturned, "round 2 pass returned");
  await sleep(150);

  const postReceiptEvents = f.events.slice(receiptEventIndex);
  const postReceiptDeltas = postReceiptEvents.filter(
   (e): e is Extract<AgentMessage, { type: "thread.delta" }> => e.type === "thread.delta" && e.threadId === "dm:xiaocai",
  );
  assert.equal(
   postReceiptDeltas.some(d => d.typing === true || d.chatActivity !== undefined),
   false,
   `unexpected post-receipt activity deltas: ${JSON.stringify(postReceiptDeltas.map(d => ({ typing: d.typing, chatActivity: d.chatActivity, chatTools: d.chatTools })))}`,
  );
  const receiptSnap = f.events[receiptEventIndex];
  assert.ok(receiptSnap?.type === "snapshot");
  assert.equal(receiptSnap.snapshot.typing["dm:xiaocai"], false, "receipt snapshot clears typing atomically");
  assert.equal(receiptSnap.snapshot.chatActivity?.["dm:xiaocai"], undefined, "receipt snapshot clears chatActivity atomically");
  assert.equal(
   postReceiptEvents.some(e => e.type === "thread.delta" && e.chatTools?.steps.some(s => s.name === "pass")),
   false,
   "pass should never appear in chatTools",
  );

  // 2. work_start followed by a genuine lookup tool (current_time) still shows thinking while processing its result.
  await send(f.app, "continue-after-receipt", "测试回执后继续干活");
  await eventually(
   async () => (await f.app.ledger()).data.chatActivity?.["dm:xiaocai"] === "thinking" &&
    (await f.app.ledger()).data.chatTools?.["dm:xiaocai"]?.steps.some(s => s.name === "current_time" && s.state === "done"),
   "follow-up lookup tool restores thinking progress",
  );
  heldFollowupThink.resolve();
  await eventually(
   async () => (await f.app.ledger()).data.messages.some(m => m.author.kind === "bot" && m.text === "顺便查好了当前时间") &&
    !(await f.app.ledger()).data.typing["dm:xiaocai"],
   "follow-up reply delivered and settled",
  );
 } finally {
  heldWorker.resolve();
  heldFollowupThink.resolve();
  await f.cleanup();
 }
});

test("bot.approval-policy.set and bot.upsert persist policy, validate boundaries, reflect in activeApprovalContext, and enforce owner-only", async () => {
 const connector = new FixtureConnector("fixture", "Fixture");
 const f = await fixture({ connectors: [connector] });
 try {
  const work = await openWork(f.app, "policy-ctx-work", "fixture");
  await eventually(() => connector.records.has(work.assignmentId!), "fixture assignment started");
  const assignmentId = work.assignmentId!;

  // Default policy is manual
  const initialCtx = await f.app.activeApprovalContext(assignmentId);
  assert.ok(initialCtx);
  assert.equal(initialCtx.policy.mode, "manual");
  assert.equal(initialCtx.requestedBy, "me");
  assert.equal(initialCtx.guestTouched, undefined);

  // Owner updates policy via bot.approval-policy.set -> immediate reflection in activeApprovalContext
  await f.app.executeLocalCommand({
   type: "bot.approval-policy.set",
   requestId: "set-pol-1",
   botId: "xiaocai",
   policy: {
    mode: "custom",
    allowCategories: { readInspect: true, testLintBuild: true, workspaceEdit: false },
    customAllowCommandPrefixes: ["just   check"],
    maxAutoApprovalsPerWork: 15,
   },
  });
  const customCtx = await f.app.activeApprovalContext(assignmentId);
  assert.ok(customCtx);
  assert.equal(customCtx.policy.mode, "custom");
  assert.deepEqual(customCtx.policy.customAllowCommandPrefixes, ["just check"]);
  assert.equal(customCtx.policy.maxAutoApprovalsPerWork, 15);
  assert.equal(typeof customCtx.policy.updatedAt, "number");

  // Invalid prefix or invalid mode rejected cleanly
  await assert.rejects(
   f.app.executeLocalCommand({
    type: "bot.approval-policy.set",
    requestId: "set-pol-bad-prefix",
    botId: "xiaocai",
    policy: { mode: "custom", customAllowCommandPrefixes: ["rm -rf"] },
   }),
   /禁止|自定义命令前缀无效/,
  );
  await assert.rejects(
   f.app.executeLocalCommand({
    type: "bot.approval-policy.set",
    requestId: "set-pol-bad-max",
    botId: "xiaocai",
    policy: { mode: "low_risk_auto", maxAutoApprovalsPerWork: 999 },
   }),
   /单事项自动代批上限/,
  );

  // Guest cannot call bot.approval-policy.set -> 403 SHARE_OWNER_ONLY
  const guest = guestPrincipal({
   grantId: "grant-1",
   ownerAccountId: "owner-1",
   guestAccountId: "guest-1",
   ownerName: "Owner",
   guestName: "Guest",
   botId: "xiaocai",
   botName: "小菜",
   scope: "chat",
   createdAt: Date.now(),
  }, () => true);
  await assert.rejects(
   f.app.executeLocalCommand(
    { type: "bot.approval-policy.set", requestId: "guest-pol-1", botId: "xiaocai", policy: { mode: "low_risk_auto" } },
    false,
    guest,
   ),
   (err: unknown) => err instanceof Error && "code" in err && (err as { code?: string }).code === "SHARE_OWNER_ONLY",
  );
  await assert.rejects(
   f.app.executeLocalCommand(
    { type: "bot.delete", requestId: "guest-del-1", botId: "xiaocai" },
    false,
    guest,
   ),
   (err: unknown) => err instanceof Error && "code" in err && (err as { code?: string }).code === "SHARE_OWNER_ONLY",
  );
  await assert.rejects(
   f.app.executeLocalCommand(
    { type: "bot.upsert", requestId: "guest-upsert-1", bot: { id: "xiaocai", name: "被篡改" } },
    false,
    guest,
   ),
   (err: unknown) => err instanceof Error && "code" in err && (err as { code?: string }).code === "SHARE_OWNER_ONLY",
  );

  // bot.upsert without approvalPolicy preserves existing policy
  const currentBot = (await f.app.ledger()).data.bots.find(b => b.id === "xiaocai")!;
  await f.app.executeLocalCommand({
   type: "bot.upsert",
   requestId: "upsert-keep-pol",
   bot: { id: currentBot.id, name: currentBot.name, instructions: "updated" },
  });
  assert.equal((await f.app.activeApprovalContext(assignmentId))?.policy.mode, "custom");

  // bot.upsert with approvalPolicy updates policy
  await f.app.executeLocalCommand({
   type: "bot.upsert",
   requestId: "upsert-set-pol",
   bot: { id: currentBot.id, name: currentBot.name, approvalPolicy: { mode: "low_risk_auto", allowHerdrAutoApprove: false } },
  });
  const afterUpsert = await f.app.activeApprovalContext(assignmentId);
  assert.equal(afterUpsert?.policy.mode, "low_risk_auto");
  assert.equal(afterUpsert?.policy.allowHerdrAutoApprove, false);

  // bot.approval-policy.set with null resets to manual
  await f.app.executeLocalCommand({
   type: "bot.approval-policy.set",
   requestId: "reset-pol-1",
   botId: "xiaocai",
   policy: null,
  });
  const resetBot = (await f.app.ledger()).data.bots.find(b => b.id === "xiaocai")!;
  assert.equal(resetBot.approvalPolicy, undefined);
  assert.equal((await f.app.activeApprovalContext(assignmentId))?.policy.mode, "manual");
 } finally {
  await f.cleanup();
 }
});

test("shared collaborator business actions, executor approvals, and approvalPolicy work normally while external/other-bot/revoked stay protected", async () => {
 const connector = Object.assign(new FixtureConnector("herdr", "Herdr"), {
  respondRequest: async (_ref: SessionRef, _reportId: string, input: { inputId: string; value: string }) => ({ value: input.value }),
 });
 let targetOwnerWorkId = "";
 let targetFolderPath = "";
 const toolErrors: string[] = [];
 let listedRoutinesText = "";
 const f = await fixture({
  connectors: [connector],
  script: (messages) => {
   const last = messages.filter(m => m.role !== "system").at(-1);
   const prompt = content(messages.filter(m => m.role === "user").at(-1));
   if (last?.role === "toolResult") {
    if (last.isError) toolErrors.push(content(last));
    if (last.toolName === "routine_list") listedRoutinesText = content(last);
    return call("pass");
   }
   const msgId = prompt.match(/"messageId":"([^"]+)"/)?.[1];
   if (prompt.includes("协作者保存记忆")) {
    return call("memory_set", { id: "guest-mem-1", text: "协作者记住的规范", sourceMessageIds: msgId ? [msgId] : [] });
   }
   if (prompt.includes("协作者删除记忆")) {
    return call("memory_forget", { id: "guest-mem-1" });
   }
   if (prompt.includes("协作者关联文件夹")) {
    return call("folder_remember", { path: targetFolderPath });
   }
   if (prompt.includes("协作者解除文件夹")) {
    return call("folder_forget", { path: targetFolderPath });
   }
   if (prompt.includes("协作者提出规矩")) {
    return call("route_propose", { name: "协作者规矩", keywords: ["构建"], assignee: "herdr", askFirst: false });
   }
   if (prompt.includes("协作者新增例行")) {
    return call("routine_set", {
     id: "guest-routine-1",
     name: "协作者每日巡检",
     prompt: "检查构建状态",
     enabled: false,
     nextRunAt: String(Date.now() + 3600_000),
    });
   }
   if (prompt.includes("协作者查看例行")) {
    return call("routine_list", {});
   }
   if (prompt.includes("协作者删除例行")) {
    return call("routine_delete", { routineId: "guest-routine-1" });
   }
   if (targetOwnerWorkId && prompt.includes("访客追问触发")) {
    return call("work_send", { workId: targetOwnerWorkId, text: "访客追问：顺便检查一下" });
   }
   if (targetOwnerWorkId && prompt.includes("协作者改派事项")) {
    return call("work_reassign", { workId: targetOwnerWorkId, assignee: "self" });
   }
   if (targetOwnerWorkId && prompt.includes("协作者取消事项")) {
    return call("work_cancel", { workId: targetOwnerWorkId });
   }
   return call("pass");
  },
 });
 try {
  targetFolderPath = join(f.dataDir, "shared-collab-folder");
  await mkdir(targetFolderPath, { recursive: true });
  const canonicalFolder = await realpath(targetFolderPath);

  let shareActive = true;
  const guest = guestPrincipal({
   grantId: "grant-g1",
   ownerAccountId: "owner-1",
   guestAccountId: "guest-1",
   ownerName: "Owner",
   guestName: "Guest",
   botId: "xiaocai",
   botName: "小菜",
   scope: "chat",
   createdAt: Date.now(),
  }, () => shareActive);

  // Create a second bot to verify cross-bot isolation
  await f.app.executeLocalCommand({
   type: "bot.upsert",
   requestId: "create-private-bot",
   bot: { id: "private-bot", name: "私有 Bot" },
  });

  // Enable custom auto-approval on xiaocai
  await f.app.executeLocalCommand({
   type: "bot.approval-policy.set",
   requestId: "enable-custom",
   botId: "xiaocai",
   policy: {
    mode: "custom",
    allowCategories: { readInspect: true, testLintBuild: true, workspaceEdit: true },
    customAllowCommandPrefixes: ["just check"],
   },
  });

  const sendAsGuest = (requestId: string, text: string) =>
   f.app.executeLocalCommand(
    { type: "message.send", requestId, botId: "xiaocai", threadId: "dm:xiaocai", text },
    false,
    guest,
   );

  // 1. Collaborator foreground business tools: memory_set, memory_forget, folder_remember, folder_forget, route_propose, routine_set/list/delete
  await sendAsGuest("req-mem-set", "协作者保存记忆");
  await eventually(async () => (await f.app.ledger()).data.memories.some(m => m.id === "guest-mem-1"), "guest memory_set saved");

  await sendAsGuest("req-mem-del", "协作者删除记忆");
  await eventually(async () => !(await f.app.ledger()).data.memories.some(m => m.id === "guest-mem-1"), "guest memory_forget deleted");

  await sendAsGuest("req-folder-add", "协作者关联文件夹");
  await eventually(
   async () => (await f.app.ledger()).data.bots.find(b => b.id === "xiaocai")?.folders.includes(canonicalFolder),
   "guest folder_remember added",
  );

  await sendAsGuest("req-folder-del", "协作者解除文件夹");
  await eventually(
   async () => !(await f.app.ledger()).data.bots.find(b => b.id === "xiaocai")?.folders.includes(canonicalFolder),
   "guest folder_forget removed",
  );

  await sendAsGuest("req-route-propose", "协作者提出规矩");
  await eventually(
   async () => (await f.app.ledger()).data.attentions.some(a => a.kind === "rule" && a.state === "open"),
   "guest route_propose opened rule card",
  );
  const ruleCard = (await f.app.ledger()).data.attentions.find(a => a.kind === "rule" && a.state === "open")!;
  await f.app.executeLocalCommand(
   { type: "attention.reply", requestId: "guest-confirm-rule", attentionId: ruleCard.id, value: "确认" },
   false,
   guest,
  );
  assert.ok((await f.app.ledger()).data.rules.some(r => r.name === "协作者规矩" && r.confirmed && r.enabled));

  await sendAsGuest("req-routine-set", "协作者新增例行");
  await eventually(
   async () => (await f.app.ledger()).data.routines.some(r => r.id === "guest-routine-1"),
   "guest routine_set created",
  );

  await sendAsGuest("req-routine-list", "协作者查看例行");
  await eventually(() => listedRoutinesText.includes("guest-routine-1"), "guest routine_list returned routine");

  await sendAsGuest("req-routine-del", "协作者删除例行");
  await eventually(
   async () => (await f.app.ledger()).data.attentions.some(a => a.routineDeletion?.id === "guest-routine-1" && a.state === "open"),
   "guest routine_delete opened confirmation card",
  );
  const routineDelCard = (await f.app.ledger()).data.attentions.find(a => a.routineDeletion?.id === "guest-routine-1" && a.state === "open")!;
  await f.app.executeLocalCommand(
   { type: "attention.reply", requestId: "guest-confirm-routine-del", attentionId: routineDelCard.id, value: "删除" },
   false,
   guest,
  );
  assert.equal((await f.app.ledger()).data.routines.some(r => r.id === "guest-routine-1"), false);

  // 2. Guest-originated work: executor approval card attributed, projected, and answerable by guest
  const guestWork = await openWork(f.app, "guest-work", "herdr");
  await eventually(() => connector.records.has(guestWork.assignmentId!), "guest work assignment started");
  await f.app.mutateState(l => {
   const w = l.data.works.find(item => item.id === guestWork.id)!;
   w.requestedBy = "acct:guest-1";
   w.requestedByName = "Guest";
  });

  await f.app.acceptReport({
   id: "herdr-perm-1",
   assignmentId: guestWork.assignmentId!,
   kind: "permission",
   text: "Herdr · Claude Code 请求执行命令：git status",
   action: { kind: "command", description: "执行命令", content: "git status" },
   remoteRequest: {
    kind: "approval",
    options: ["批准", "拒绝"],
    executor: { kind: "herdr", assignee: "herdr", label: "Herdr · Claude Code", terminal: "t1", agent: "claude" },
    risk: { level: "low", category: "read_inspect", parseConfidence: "high", reasons: ["只读检查"], hardBlocked: false },
    singleShotOnly: true,
   },
   createdAt: Date.now(),
  });

  const ledgerAfterPerm = await f.app.ledger();
  const permCard = ledgerAfterPerm.data.attentions.find(a => a.id === "report-attention:herdr-perm-1");
  assert.ok(permCard);
  assert.equal(permCard.requestedBy, "acct:guest-1");

  const projected = projectShareHistory(guest, ledgerAfterPerm.data.messages, ledgerAfterPerm.data.attentions);
  const projectedPerm = projected.attentions.find(a => a.id === permCard.id);
  assert.ok(projectedPerm && projectedPerm.viewerMayAnswer === true);

  // Guest can reply to executor remoteRequest approval card without SHARE_OWNER_ONLY (full relay delivery is verified in bot-sharing-e2e)
  await f.app.executeLocalCommand(
   { type: "attention.reply", requestId: "guest-approve-perm-1", attentionId: permCard.id, value: "批准" },
   false,
   guest,
  );
  // Guest can also approve a local executor approval card and immediately record approval + answeredVia
  await f.app.acceptReport({
   id: "local-perm-1",
   assignmentId: guestWork.assignmentId!,
   kind: "permission",
   text: "本地执行器请求运行测试",
   action: { kind: "command", description: "运行测试", content: "pnpm test" },
   createdAt: Date.now(),
  });
  await f.app.executeLocalCommand(
   { type: "attention.reply", requestId: "guest-approve-local-perm", attentionId: "report-attention:local-perm-1", value: "批准" },
   false,
   guest,
  );
  const resolvedLocalPerm = (await f.app.ledger()).data.attentions.find(a => a.id === "report-attention:local-perm-1");
  assert.equal(resolvedLocalPerm?.state, "resolved");
  assert.equal(resolvedLocalPerm?.value, "批准");
  assert.deepEqual(resolvedLocalPerm?.answeredVia, { kind: "person", id: "acct:guest-1" });

  // approvalPolicy evaluates guest-originated work normally according to Bot policy (while keeping hard blocks)
  const guestCtx = await f.app.activeApprovalContext(guestWork.assignmentId!);
  assert.ok(guestCtx);
  assert.equal(guestCtx.requestedBy, "acct:guest-1");
  const guestDecision = await evaluateApprovalPolicy(
   {
    executor: { kind: "herdr", assignee: "herdr", label: "Herdr · Claude Code" },
    requestKind: "command",
    parseConfidence: "high",
    command: "git status",
   },
   guestCtx,
  );
  assert.equal(guestDecision.outcome, "auto_approve");
  const guestDangerous = await evaluateApprovalPolicy(
   {
    executor: { kind: "herdr", assignee: "herdr", label: "Herdr · Claude Code" },
    requestKind: "command",
    parseConfidence: "high",
    command: "rm -rf /tmp/danger",
   },
   guestCtx,
  );
  assert.equal(guestDangerous.outcome, "require_human");
  assert.equal(guestDangerous.risk.hardBlocked, true);

  // 3. Owner-originated work touched by guest via work_send, then reassigned & cancelled by guest
  const ownerWork = await openWork(f.app, "owner-work", "herdr");
  await eventually(() => connector.records.has(ownerWork.assignmentId!), "owner work assignment started");
  targetOwnerWorkId = ownerWork.id;
  await sendAsGuest("req-guest-followup", "访客追问触发：请顺便检查一下");
  await eventually(
   async () => (await f.app.ledger()).data.works.find(w => w.id === ownerWork.id)?.guestTouched === true,
   "guest message work_send marks owner work guestTouched",
  );
  const afterTouchCtx = await f.app.activeApprovalContext(ownerWork.assignmentId!);
  assert.ok(afterTouchCtx);
  assert.equal(afterTouchCtx.guestTouched, true);
  const afterTouchDecision = await evaluateApprovalPolicy(
   {
    executor: { kind: "herdr", assignee: "herdr", label: "Herdr · Claude Code" },
    requestKind: "command",
    parseConfidence: "high",
    command: "git status",
   },
   afterTouchCtx,
  );
  assert.equal(afterTouchDecision.outcome, "auto_approve");

  // 4. External cards, other-bot cards, and revoked shares remain strictly rejected
  await f.app.acceptReport({
   id: "herdr-ext-1",
   assignmentId: ownerWork.assignmentId!,
   kind: "permission",
   text: "需要登录认证",
   remoteRequest: {
    kind: "external",
    executor: { kind: "herdr", assignee: "herdr", label: "Herdr · Claude Code", terminal: "t2" },
    reason: "请在 Herdr 完成登录",
   },
   createdAt: Date.now(),
  });
  await assert.rejects(
   f.app.executeLocalCommand(
    { type: "attention.reply", requestId: "guest-ext-reject", attentionId: "report-attention:herdr-ext-1", value: "批准" },
    false,
    guest,
   ),
   (err: unknown) => err instanceof Error && "code" in err && (err as { code?: string }).code === "SHARE_OWNER_ONLY",
  );
  await assert.rejects(
   f.app.executeLocalCommand({ type: "attention.reply", requestId: "reply-ext-herdr", attentionId: "report-attention:herdr-ext-1", value: "批准" }),
   /请打开 Herdr · Claude Code 处理此请求/,
  );

  await f.app.acceptReport({
   id: "legacy-t3-ext-1",
   assignmentId: ownerWork.assignmentId!,
   kind: "permission",
   text: "需要外部处理",
   remoteRequest: { kind: "external" },
   createdAt: Date.now(),
  });
  await assert.rejects(
   f.app.executeLocalCommand({ type: "attention.reply", requestId: "reply-ext-t3", attentionId: "report-attention:legacy-t3-ext-1", value: "批准" }),
   /请打开 T3 Code 处理此请求/,
  );

  await f.app.mutateState(l => {
   f.app.openAttention(l, {
    id: "private-bot-card",
    botId: "private-bot",
    threadId: "dm:private-bot",
    kind: "decision",
    question: "私有 Bot 提问",
    options: ["是", "否"],
   });
  });
  await assert.rejects(
   f.app.executeLocalCommand(
    { type: "attention.reply", requestId: "guest-cross-bot", attentionId: "private-bot-card", value: "是" },
    false,
    guest,
   ),
   (err: unknown) => err instanceof Error && "code" in err && (err as { code?: string }).code === "SHARE_OWNER_ONLY",
  );

  // Guest work_reassign & work_cancel succeed
  await sendAsGuest("req-work-reassign", "协作者改派事项");
  await eventually(
   async () => {
    const l = await f.app.ledger();
    const w = l.data.works.find(item => item.id === ownerWork.id);
    const a = l.data.assignments.find(item => item.id === w?.assignmentId);
    return a?.assignee === "self";
   },
   "guest work_reassign switched assignee to self",
  );
  await sendAsGuest("req-work-cancel", "协作者取消事项");
  await eventually(
   async () => (await f.app.ledger()).data.works.find(item => item.id === ownerWork.id)?.outcome === "cancelled",
   "guest work_cancel cancelled work",
  );
  assert.deepEqual(toolErrors, []);

  // Revoked guest is immediately blocked
  await f.app.mutateState(l => {
   f.app.openAttention(l, {
    id: "post-revoke-card",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    kind: "decision",
    question: "撤销后不可答复",
    options: ["好"],
   });
  });
  shareActive = false;
  await assert.rejects(
   f.app.executeLocalCommand(
    { type: "attention.reply", requestId: "revoked-reply", attentionId: "post-revoke-card", value: "好" },
    false,
    guest,
   ),
   (err: unknown) => err instanceof Error && "code" in err && (err as { code?: string }).code === "SHARE_UNAVAILABLE",
  );
 } finally {
  await f.cleanup();
 }
});

test("work lifecycle messages carry workId, workTitle and workRole across start, reassign warning, review failure and wire decode", async () => {
 const nonCancel = new FixtureConnector("no-cancel", "不可停执行器");
 const baseCaps = nonCancel.capabilities();
 nonCancel.capabilities = () => ({ ...baseCaps, cancel: false });
 const fallback = new FixtureConnector("second-exec", "备选执行器");
 const f = await fixture({
  script: () => call("pass"),
  connectors: [nonCancel, fallback],
 });
 try {
  const work = await openWork(f.app, "全生命周期标签验证", nonCancel.id);
  await eventually(() => nonCancel.records.has(work.assignmentId!), "non-cancel assignment started");
  const startAck = (await f.app.ledger()).data.messages.find((m) => m.requestId === `work-ack:${work.id}`);
  assert.ok(startAck, "work_start ack recorded");
  assert.equal(startAck.workId, work.id);
  assert.equal(startAck.workTitle, "全生命周期标签验证");
  assert.equal(startAck.workRole, "receipt");

  // Reassign from non-cancellable connector emits reassign-warning with workId, workTitle and workRole: "receipt".
  await f.app.command({ type: "work.reassign", requestId: "req-reassign-warn", workId: work.id, assignee: fallback.id });
  const warningMsg = (await f.app.ledger()).data.messages.find((m) => m.requestId.startsWith("reassign-warning:"));
  assert.ok(warningMsg, "reassign-warning recorded");
  assert.equal(warningMsg.kind, "notice");
  assert.equal(warningMsg.workId, work.id);
  assert.equal(warningMsg.workTitle, "全生命周期标签验证");
  assert.equal(warningMsg.workRole, "receipt");

  // Fail review three times (2 reworks + final failure) -> review-failed notice carries workId, workTitle and workRole: "receipt".
  const reviewWork = await openWork(f.app, "验收失败标签验证", fallback.id);
  await eventually(() => fallback.records.has(reviewWork.assignmentId!), "reviewWork started");
  for (let i = 1; i <= 3; i++) {
   await f.app.acceptReport({
    id: `ready-fail-${i}`,
    assignmentId: reviewWork.assignmentId!,
    kind: "ready",
    text: `第 ${i} 次提交`,
    createdAt: Date.now() + i,
   });
   await f.app.reviewWork(reviewWork.id, false, [], `第 ${i} 次未达标`, `fail-${i}`);
  }
  const failMsg = (await f.app.ledger()).data.messages.find((m) => m.requestId === "review-failed:fail-3");
  assert.ok(failMsg, "review-failed notice recorded");
  assert.equal(failMsg.kind, "notice");
  assert.equal(failMsg.workId, reviewWork.id);
  assert.equal(failMsg.workTitle, "验收失败标签验证");
  assert.equal(failMsg.workRole, "receipt");

  // Wire guard accepts valid workRole and rejects unknown workRole values.
  const ledger = await f.app.ledger();
  assert.equal(isAgentMessage({ type: "snapshot", snapshot: ledger.data, seq: ledger.seq }), true);
  assert.equal(
   isAgentMessage({
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [{ ...startAck, workRole: "invalid" }],
    seq: ledger.seq + 1,
   }),
   false,
  );
 } finally {
  await f.cleanup();
 }
});

test("a quiet assignment keeps polling without writing, then still delivers its report", async () => {
 let polls = 0;
 const connector = new (class extends FixtureConnector {
  override async reattach(ref: SessionRef) { polls++; return super.reattach(ref); }
 })();
 const f = await fixture({ persistent: true, connectors: [connector] });
 let app = f.app;
 const poller = async () => (await app["harness"].inspect(ctx)).tasks.map(t => t.record)
  .find(t => t.kind === "deepbot.assignment" && t.state.status !== "terminal");
 const quietPolls = async () => {
  // Another connection sees a new data_version after every commit.
  const db = new DatabaseSync(join(f.dataDir, "session.sqlite"), { readOnly: true });
  try {
   const version = () => db.prepare("PRAGMA data_version").get()!.data_version;
   const from = polls;
   await eventually(() => polls >= from + 2, "assignment settles");
   const before = version(), start = polls;
   await eventually(() => polls >= start + 3, "assignment keeps polling");
   assert.equal(version(), before, "an idle poll wrote to the database");
  } finally { db.close(); }
 };
 try {
  await openWork(app, "quiet");
  await eventually(() => connector.records.size === 1, "assignment starts");
  await quietPolls();

  // A normal restart continues the same assignment and counts no crash against it.
  await app.close();
  app = await f.open();
  await quietPolls();
  assert.equal((await poller())?.restarts, undefined);

  const [id, record] = [...connector.records][0]!;
  record.reports.push({ id: "quiet-done", assignmentId: id, kind: "ready", text: "安静之后完成", createdAt: Date.now() });
  await eventually(async () => (await app.ledger()).data.assignments.find(a => a.id === id)?.cursor === "quiet-done", "report after quiet polls");
 } finally {
  await app.close();
  await rm(f.dataDir, { recursive: true, force: true });
 }
});

test("cancelling a quiet assignment stops its poll at once", async () => {
 let polls = 0;
 const connector = new (class extends FixtureConnector {
  override async reattach(ref: SessionRef) { polls++; return super.reattach(ref); }
 })();
 const f = await fixture({ connectors: [connector] });
 try {
  const work = await openWork(f.app, "cancelled");
  await eventually(() => polls >= 3, "assignment polls");
  await f.app.command({ type: "work.cancel", requestId: "cancel-quiet", workId: work.id });
  await eventually(() => [...connector.records.values()][0]!.cancelled, "executor is told");
  await eventually(async () => !(await f.app["harness"].inspect(ctx)).tasks.some(t =>
   t.record.kind === "deepbot.assignment" && t.record.state.status !== "terminal"), "poll task ends");
  const stopped = polls;
  await sleep(1000);
  assert.equal(polls, stopped);
 } finally { await f.cleanup(); }
});

test("another device cannot check, install or restart an update", async () => {
 const f = await fixture();
 try {
  for (const type of ["update.check", "update.install", "update.restart"] as const) {
   await assert.rejects(f.app.executeLocalCommand({ type, requestId: `remote-${type}` }, true), /只能在运行 DeepBot 的电脑上操作/);
  }
  assert(!f.events.some(event => event.type === "update.state"));
 } finally { await f.cleanup(); }
});
