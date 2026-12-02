import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { addMessage, changed } from '../../packages/agent/src/work/ledger.ts';
import { startSharePeer } from './share-peer.mjs';
import { shareApprovalAssignee, shareApprovalPrompt, shareApprovalResult, shareApprovalTitle, shareReadWork } from './share-model.mjs';

async function eventually(read, reason) {
  for (let round = 0; round < 150; round++) {
    const value = await read();
    if (value) return value;
    await delay(40);
  }
  throw new Error(reason);
}

export async function startShareScenario(fixtureName, nativeData, prefix, logs = '/logs') {
  const testRoot = join(nativeData, 'verify-share');
  mkdirSync(testRoot, { recursive: true, mode: 0o700 });
  const env = { DEEPBOT_HOST_GUARD_DIR: join(testRoot, 'local-guard') };
  const fixture = await startSharePeer(testRoot, {
    role: fixtureName === 'share-owner' ? 'owner' : 'guest', port: 0, native: true,
    localData: nativeData, localEnv: env,
  });
  const peerIsOwner = fixtureName === 'share-owner';
  let imported;
  let ownerWorkId;
  const ownerWork = async () => (await fixture.peer.ledgerSnapshot()).data.works.find(work => work.id === ownerWorkId);
  const command = async message => {
    const requestId = 'verify-share-peer-' + randomUUID();
    await fixture.peer.command({ ...message, requestId });
    const error = fixture.events.find(event => event.type === 'error' && event.requestId === requestId);
    if (error) throw new Error(error.message);
    return fixture.events.findLast(event => event.requestId === requestId && event.type !== 'ack');
  };
  const peerSnapshot = () => fixture.events.findLast(event => event.type === 'snapshot')?.snapshot;
  const ownerBot = () => peerIsOwner ? peerSnapshot()?.bots.find(bot => bot.id === fixture.bot.id) :
    peerSnapshot()?.bots.find(bot => bot.id === imported?.botId);
  const readLocal = () => {
    try { return JSON.parse(readFileSync(join(logs, prefix + '-latest.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
  const approved = (snapshot, role) => snapshot?.attentions.some(a => a.kind === 'approval' && a.state === 'resolved' &&
    a.question.includes(shareApprovalTitle[role]) && a.value === '批准' &&
    (role === 'guest' ? a.answeredVia?.kind === 'person' && a.answeredVia.id === a.requestedBy : a.answeredVia?.kind === 'card'));
  const complete = snapshot => snapshot?.works.some(work => work.title === shareApprovalTitle.guest && work.progress?.includes(shareApprovalResult));
  const checkpoint = async phase => {
    const local = await eventually(() => {
      const current = readLocal();
      if (phase === 'after' && current?.snapshot.bots.some(bot => bot.share?.role === 'guest' || bot.share?.role === 'owner' && bot.share.guests)) return;
      return current;
    }, '没有收到原生 Agent 快照');
    const peer = peerSnapshot();
    assert.ok(local.snapshot.account?.accountId && peer?.account?.accountId);
    assert.notEqual(local.snapshot.account.accountId, peer.account.accountId);
    if (phase === 'before') {
      assert.ok(!local.snapshot.bots.some(bot => bot.share?.role === 'guest' || bot.share?.role === 'owner'));
    }
    if (phase === 'imported') {
      assert.ok(local.snapshot.bots.some(bot => bot.share?.role === 'guest' || bot.share?.role === 'owner'));
      if (peerIsOwner) assert.ok(local.snapshot.messages.some(message => message.images?.some(image => image.name === fixture.history.image)));
    }
    if (phase === 'after') {
      assert.ok(!local.snapshot.bots.some(bot => bot.share?.role === 'guest' || bot.share?.role === 'owner' && bot.share.guests));
      assert.ok(!local.snapshot.messages.some(message => message.threadId.startsWith('peer/share%3A')));
      if (peerIsOwner) {
        assert.ok(approved(peerSnapshot(), 'guest') && complete(peerSnapshot()));
        assert.ok(peerSnapshot().attentions.some(a => a.state === 'open' && a.question.includes(shareApprovalTitle.owner)));
      } else assert.ok(approved(local.snapshot, 'guest') && approved(local.snapshot, 'owner'));
    }
    writeFileSync(join(logs, `${prefix}-${phase}.json`), JSON.stringify({ event: local, peer }, null, 2));
  };
  const actions = {
    async 'snapshot-before'() { await checkpoint('before'); },
    async 'snapshot-imported'() { await checkpoint('imported'); },
    async 'snapshot-after'() { await checkpoint('after'); },
    async invite() {
      assert.ok(peerIsOwner);
      const invite = await fixture.createInvite();
      assert.ok(invite?.link);
      return { link: invite.link };
    },
    async redeem(link) {
      assert.ok(!peerIsOwner && typeof link === 'string' && link.startsWith('deepbot://share/'));
      imported = await fixture.redeem(link);
      assert.ok(imported?.grant);
      const bot = await eventually(ownerBot, '受邀者未收到共享 Bot');
      await command({ type: 'message.history', threadId: bot.threadId });
    },
    async 'ask-owner'() {
      assert.ok(peerIsOwner);
      const bot = await eventually(ownerBot, '缺少夹具所有者 Bot');
      await command({ type: 'message.send', botId: bot.id, threadId: bot.threadId, text: shareApprovalPrompt.owner });
      try {
        await eventually(() => peerSnapshot()?.attentions.some(a => a.state === 'open' && a.question.includes(shareApprovalTitle.owner)), '归属端没有产生审批');
      } catch (error) {
        const work = peerSnapshot()?.works.find(w => w.title === shareApprovalTitle.owner);
        throw new Error(`${error.message}（${work?.progress ?? '未创建事项'}）`);
      }
    },
    async 'ask-guest'() {
      assert.ok(!peerIsOwner);
      const bot = await eventually(ownerBot, '缺少夹具受邀者 Bot');
      await command({ type: 'message.send', botId: bot.id, threadId: bot.threadId, text: shareApprovalPrompt.guest });
    },
    async 'approve-guest'() {
      assert.ok(!peerIsOwner);
      const accepts = a => a.state === 'open' && a.viewerMayAnswer && a.kind === 'approval' && a.question.includes(shareApprovalTitle.guest);
      const card = await eventually(() => {
        const update = fixture.events.findLast(event => event.type === 'thread.delta' && event.attentions?.some(accepts));
        return update?.attentions.find(accepts) ?? peerSnapshot()?.attentions.find(accepts);
      }, '受邀者未收到可答的审批');
      await command({ type: 'attention.reply', attentionId: card.id, value: '批准' });
    },
    async 'assert-continued'() {
      const state = peerIsOwner ? peerSnapshot : () => readLocal()?.snapshot;
      await eventually(() => approved(state(), 'guest') && complete(state()), '共享事项在批准后未写入隔离产物');
    },
    async 'start-owner-work'() {
      assert.ok(peerIsOwner);
      const { title, goal, criteria } = shareReadWork;
      const work = await fixture.peer.createWork(fixture.bot.id, { title, goal, criteria, assignee: shareApprovalAssignee }, 'verify-share-read-work');
      ownerWorkId = work.id;
      await eventually(async () => (await ownerWork())?.phase === 'running', '所有者事项未运行');
    },
    async 'advance-owner-work'() {
      const work = await ownerWork();
      assert.ok(peerIsOwner && work?.assignmentId);
      await fixture.peer.acceptReport({ id: 'verify-share-read-progress', assignmentId: work.assignmentId,
        kind: 'progress', text: shareReadWork.progress, createdAt: Date.now() });
    },
    async 'finish-owner-work'() {
      const work = await ownerWork();
      assert.ok(peerIsOwner && work?.assignmentId);
      writeFileSync(join(fixture.data, 'verify-acp.json.release'), '');
      await eventually(async () => (await ownerWork())?.phase === 'review', '所有者事项未提交验收');
      assert.ok(await fixture.peer.reviewWork(work.id, true, shareReadWork.criteria, shareReadWork.result, 'verify-share-read-delivery'));
      // Keep the result beyond the latest remote chat page so opening a work list cannot mark it read via chat.
      await fixture.peer.mutateState(ledger => {
        for (let i = 1; i <= 11; i++) addMessage(ledger, { threadId: work.threadId, author: { kind: 'bot', id: work.ownerBotId },
          kind: 'text', text: '现场记录 ' + String(i).padStart(2, '0'), requestId: 'verify-share-history-' + i });
        changed(ledger);
      });
      const checks = await eventually(() => {
        const local = readLocal();
        const bot = local?.snapshot.bots.find(bot => bot.share?.role === 'guest');
        return bot?.doneWorkCount === 1 && bot.recentDoneWorkIds?.some(ref => ref.id === work.id) ? local : undefined;
      }, '受邀端未收到所有者的完成摘要');
      writeFileSync(join(logs, prefix + '-completed.json'), JSON.stringify({ event: checks, peer: peerSnapshot() }, null, 2));
    },
    async revoke() {
      assert.ok(peerIsOwner);
      const list = await command({ type: 'share.list', botId: fixture.bot.id });
      const grant = list?.owned.find(grant => grant.revokedAt === undefined);
      assert.ok(grant);
      await command({ type: 'share.revoke', grantId: grant.grantId });
    },
  };
  return { env: { ...env, ...(!peerIsOwner ? fixture.nativeConnectorEnv : {}) }, close: fixture.close,
    async invite() { return peerIsOwner ? (await actions.invite()).link : ''; },
    async run(action, value) {
      if (!Object.hasOwn(actions, action) || action === 'invite') throw new Error('无效的共享场景操作');
      return await actions[action](value);
    },
  };
}
