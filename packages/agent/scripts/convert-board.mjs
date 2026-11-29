// Internal phase of board-migrate.py. Only open a marked, offline staging copy.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createSession, defineDoc, defineDocFamily, ROOT_CONVERSATION_ID as rootId } from '@earendil-works/pi-durable';
import { openSessionStorage } from '../src/storage/session.ts';
import { BoardStore, FormatDoc, snapshotCollections, workflowCollections } from '../src/work/board-store.ts';
import { copy, LedgerDoc, LedgerFenceDoc } from '../src/work/ledger.ts';
import { T3BoardRecords } from '../src/connectors/t3-records.ts';
import { writePrivateJson } from '../src/runtime/private-json.ts';
import { ctx } from '../src/runtime/conversation-values.ts';

const [dir, direction, generation] = process.argv.slice(2);
assert.ok(dir && ['up', 'down'].includes(direction) && generation);
assert.equal(realpathSync(dir), resolve(dir));
assert.equal(readFileSync(join(dir,'.board-generation'), 'utf8'), generation);
assert.notEqual(readFileSync(join(dir, 'agent.lock'), 'utf8').trim(), '');
const storage = await openSessionStorage(dir), session = createSession(storage);
const commit = action => session.commit(action, ctx);
const root = {id:rootId,commit}, board = new BoardStore(rootId);
const hash = value => createHash('sha256').update(value).digest('hex');
const format = () => session.snapshot(FormatDoc, rootId, ctx);
const snapshot = () => session.snapshot(LedgerDoc, rootId, ctx);
const facts = {generation,direction,batches:0,reports:0,t3:[],unknownCursors:[]};
function batchEnd(rows, start) {
  let end=start, bytes=0;
  while(end<rows.length && end-start<128) {
    const size=Buffer.byteLength(JSON.stringify(rows[end]));
    if(end>start && bytes+size>1048576)break;
    bytes+=size; end++;
  }
  return end;
}
const sourceOwners = new Map();
async function feeds() {
  const legacy = join(dir,'executors'), current = join(dir,'connectors');
  const base = existsSync(legacy) && !existsSync(current) ? legacy : current;
  const connectors = direction === 'down' ? await commit(tx=>board.ids(tx,'t3-connectors')) : existsSync(base) ? readdirSync(base).filter(n=>n==='t3code'||/^t3-remote-[\w-]+$/.test(n)) : [];
  if (!connectors.length) return;
  if (direction === 'down') mkdirSync(base,{recursive:true,mode:0o700});
  assert.equal(realpathSync(base),base);
  for(const connector of connectors) {
    assert.ok(connector==='t3code'||/^t3-remote-[\w-]+$/.test(connector));
    const folder=join(base,connector);
    if (direction === 'down') mkdirSync(folder,{recursive:true,mode:0o700});
    assert.equal(realpathSync(folder),folder);
    const records=new T3BoardRecords(connector,session,root,board);
    if(direction==='up') {
      for(const name of readdirSync(folder).filter(n=>n.endsWith('.json'))) {
        assert.match(name,/^[\da-f]{64}\.json$/);
        const path=join(folder,name); assert.ok(lstatSync(path).isFile());
        const raw=readFileSync(path), {lastPollAt,...original}=JSON.parse(raw);
        assert.equal(name,`${hash(original.assignmentId)}.json`);
        for (const report of original.reports) {
          assert.equal(report.assignmentId, original.assignmentId);
          assert.ok(!sourceOwners.has(report.id), `来源报告重复 ${report.id}`);
          sourceOwners.set(report.id, original.assignmentId);
        }
        const record={...original,reports:[]};
        await records.put(record);
        for(let i=0;i<original.reports.length;) {
          const end=batchEnd(original.reports,i); record.reports=original.reports.slice(i,end);
          await records.put(record); i=end;
        }
        const restored=await records.get(record.assignmentId);
        assert.deepEqual({...restored,reports:await records.after(restored)},original);
        facts.t3.push({connector,assignmentId:record.assignmentId,count:original.reports.length,sha256:hash(raw)});
      }
    } else {
      const owners=await commit(tx=>board.ids(tx,`t3-assignments/${connector}`));
      for(const id of owners) {
        const record=await records.get(id); record.reports=await records.after(record);
        const path=join(folder,`${hash(id)}.json`); writePrivateJson(path,record);
        assert.deepEqual(JSON.parse(readFileSync(path)),record);
        facts.t3.push({connector,assignmentId:id,count:record.reports.length});
      }
    }
  }
}
async function clearObsoleteBoard() {
  let cursor;
  do {
    const page=await storage.scanDocuments({scope:{kind:'conversation',conversationId:rootId},at:'current'},128,cursor,ctx);
    await commit(async tx=>{
      for(const d of page.items) {
        if(!d.kind.startsWith('deepbot.board.')||d.kind===FormatDoc.definition.kind)continue;
        const def={kind:d.kind,version:1,scope:'conversation',history:'latest',fork:'initial',initial:()=>({}),checkpointWhen:()=>true};
        if(d.key===undefined)await tx.retireDoc(defineDoc(def),rootId);
        else await tx.retireDoc(defineDocFamily({...def,family:true}),rootId,d.key);
      }
    });
    cursor=page.next;
  } while(cursor);
}
try {
  if(direction==='up') {
    const old=await snapshot(); assert.ok(old,'旧账本缺失');
    const marker=await format(), source=hash(JSON.stringify(old));
    if(marker?.active)assert.equal(marker.source,source);
    if(marker?.source!==source) {
      if(marker && marker.source!=='exported')throw Error('迁移源与水位不匹配');
      if(marker) await clearObsoleteBoard();
      await commit(async tx=>{
        const empty=await board.view(tx,false);
        const data={...old.data,works:[],assignments:[]};
        for (const name of snapshotCollections) if(name in old.data) data[name]=[];
        await board.save(tx,{...old,inbox:[],effects:[],approvals:[],data,reports:[]},empty,false);
        Object.assign(await tx.doc(FormatDoc,rootId),{source,active:false,offset:0,verified:0});
      });
    }
    await feeds();
    let start=(await format()).offset, base=0;
    const index=new Map(old.reports.map(r=>[r.id,r.assignmentId]));
    assert.equal(index.size,old.reports.length,'旧库有重复报告 ID');
    for(const a of old.data.assignments) if(a.cursor && index.get(a.cursor)!==a.id)facts.unknownCursors.push({assignment:a.id,cursor:a.cursor});
    for(const [name,rows] of [['works',old.data.works],['assignments',old.data.assignments],...workflowCollections.map(name=>[name,old[name]??old.data[name]??[]]),['reports',old.reports]]) {
      for(let i=Math.max(0,start-base);i<rows.length;) {
        const end=batchEnd(rows,i);
        await commit(async tx=>{
          for(const row of rows.slice(i,end)) {
            if(name==='reports') {
              const owner=sourceOwners.get(row.id);
              if(owner !== undefined) assert.equal(owner,row.assignmentId,`来源与审计归属不一致 ${row.id}`);
              await board.append(tx,row,owner === undefined ? undefined : hash(row.id));
            }
            else if(workflowCollections.includes(name)) await board.importWorkflow(tx,name,row);
            else await board.importRow(tx,row);
          }
          (await tx.doc(FormatDoc,rootId)).offset=base+end;
        });
        facts.batches++;i=end;
      }
      base+=rows.length;
    }
    for(let i=(await format()).verified;i<old.reports.length;) {
      const end=batchEnd(old.reports,i);
      await commit(async tx=>{
        for(let j=i;j<end;j++)await board.verifyReport(tx,old.reports[j],j);
        (await tx.doc(FormatDoc,rootId)).verified=end;
      });
      i=end;
    }
    await commit(async tx=>{
      const restored=copy(await board.view(tx,true)); assert.deepEqual(restored,old);
      (await tx.doc(FormatDoc,rootId)).active=true;
    });
    facts.reports=old.reports.length;
  } else {
    const marker=await format(); assert.ok(marker?.active||marker?.source==='exported','缺少分区代次');
    await feeds();
    if (marker.source === 'new') await commit(tx=>tx.retireDoc(LedgerFenceDoc,rootId));
    const current=await commit(async tx=>copy(await board.view(tx,true)));
    await commit(async tx=>{
      const target=await tx.doc(LedgerDoc,rootId);
      for(const key of Object.keys(target)) if(!(key in current)) delete target[key];
      Object.assign(target,current);
      Object.assign(await tx.doc(FormatDoc,rootId),{active:false,source:'exported',offset:0,verified:0});
    });
    assert.deepEqual(await snapshot(),current); facts.reports=current.reports.length;
  }
  console.log(JSON.stringify(facts));
} finally { await session.close(ctx); }
