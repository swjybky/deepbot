import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CoordinatorServer } from '../../../packages/coordinator/src/server.ts';
import { DeepBotApp } from '../../../packages/agent/src/runtime/app.ts';
import { ACPConnector } from '../../../packages/agent/src/connectors/acp.ts';
import { createDeterministicTestModels } from '../../../packages/agent/test/multihost-models.ts';
import { shareApprovalAssignee, shareApprovalPlan } from './share-model.mjs';

export const shareFixtureBot = { id: 'shared-fixture', name: '小器', shape: 'torpedo', color: '#14B3A0' };
export const shareFixtureHistory = { text: '分享前的合成图片记录', image: '分享前.png' };
export const shareFixtureAccounts = {
  owner: { email: '林夏@share.example.test', password: 'fixture-owner-only', deviceLabel: '工作室电脑' },
  guest: { email: '周屿@share.example.test', password: 'fixture-guest-only', deviceLabel: '周屿电脑' },
};
const fixtureImage = new URL('../../desktop/assets/deepbot.png', import.meta.url);
const acpFixture = new URL('../../../packages/agent/test/fixtures/acp-peer.mjs', import.meta.url);
const personalBot = { id: 'xiaocai', name: '阿团', shape: 'jelly', color: '#2183F2', pinned: false };

async function login(app, coordinatorUrl, role) {
  if (app.multihost.isLoggedIn) return;
  await app.command({ type: 'account.login', requestId: `share-fixture-${role}-login`, coordinatorUrl, ...shareFixtureAccounts[role] });
}

async function seed(app, native) {
  const requestId = 'share-fixture-history';
  if ((await app.ledgerSnapshot()).requests[requestId]) return;
  await app.command({ type: 'bot.upsert', requestId: 'share-fixture-bot', bot: { ...shareFixtureBot, migratable: false,
    instructions: '先核对登记，再汇总数量', maxConcurrent: 4 } });
  if (native) {
    const workspace = (await app.ledgerSnapshot()).data.bots.find(bot => bot.id === shareFixtureBot.id).workspace;
    await app.command({ type: 'settings.update', requestId: 'share-fixture-settings', settings: { connectedFolders: [workspace] } });
    await app.command({ type: 'memory.upsert', requestId: 'share-fixture-memory', memory: { id: 'share-fixture-memory',
      botId: shareFixtureBot.id, text: '展会登记按到场顺序归档', sourceMessageIds: [], revision: 1 } });
    await app.command({ type: 'rule.upsert', requestId: 'share-fixture-rule', rule: { id: 'share-fixture-rule', botId: shareFixtureBot.id,
      name: '登记归档', match: { keywords: ['验收登记归档'] }, assignee: 'self', askFirst: false, enabled: true, confirmed: true } });
  }
  await app.command({ type: 'message.send-images', requestId, botId: shareFixtureBot.id, threadId: `dm:${shareFixtureBot.id}`,
    text: shareFixtureHistory.text, images: [{ name: shareFixtureHistory.image, data: readFileSync(fixtureImage, 'base64') }] });
}

// The peer stays up in this process. A localData caller starts its own real sidecar after we release the local database.
export async function startSharePeer(root, { role = 'owner', port = 24879, localData, localEnv = {}, singleAccount = false, native = false } = {}) {
  if (!Object.hasOwn(shareFixtureAccounts, role)) throw new Error('无效的共享夹具角色');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const coordinator = new CoordinatorServer({ dbPath: join(root, 'coordinator.sqlite'), host: '127.0.0.1', port, singleAccount });
  const data = join(root, 'peer'), env = { DEEPBOT_HOST_GUARD_DIR: join(root, 'guard') };
  const events = [];
  let peer, local;
  const close = async () => {
    try { await local?.close(); await peer?.close(); }
    finally { await coordinator.close(); }
  };
  const open = (dataDir, guardEnv, emit, owner = false) => {
    let app;
    const connectors = native && owner ? [new ACPConnector({
      dataDir, id: shareApprovalAssignee, name: '共享验收执行器', command: process.execPath,
      args: [acpFixture.pathname, join(dataDir, 'verify-acp.json'), 'share'], policy: () => app.connectorPolicy(),
    })] : [];
    const { models } = createDeterministicTestModels('共享验收', { script({ prompt, toolResults }) {
      const plan = native && owner ? shareApprovalPlan(prompt) : undefined;
      if (prompt.includes('派活结构化汇报') || plan && toolResults) return [{ type: 'toolCall', id: 'share-pass', name: 'pass', arguments: {} }];
      if (plan) return [{ type: 'toolCall', id: 'share-dispatch', name: 'work_start', arguments: plan }];
      if (native && prompt.includes('你好，小器')) return [{ type: 'text', text: '你好，周屿，我在工作室电脑上' }];
      if (native && prompt.includes('提醒我交报销材料')) return [{ type: 'text', text: '好的，明早 9 点提醒你交材料。' }];
      if (native) return [{ type: 'text', text: 'DEEPBOT_VERIFY_OK' }];
    } });
    return DeepBotApp.open({ dataDir, hostGuardEnv: guardEnv, multihost: { env: guardEnv },
      models, provider: 'test', modelId: 'test-model', tickMs: 25, debounceMs: 15, emit, connectors }).then(result => app = result);
  };
  try {
    const { baseUrl: coordinatorUrl } = await coordinator.start();
    for (const account of singleAccount ? [shareFixtureAccounts.owner] : Object.values(shareFixtureAccounts)) {
      try { coordinator.auth.provisionAccount(account.email, account.password); }
      catch (error) { if (error.code !== 'ACCOUNT_EXISTS') throw error; }
    }
    const localRole = singleAccount || role === 'guest' ? 'owner' : 'guest';
    if (localData) {
      local = await open(localData, localEnv, () => {});
      if (localRole === 'owner' && !singleAccount) await seed(local, native);
      if (native && localRole === 'guest') {
        await local.command({ type: 'bot.upsert', requestId: 'share-fixture-personal', bot: personalBot });
        await local.command({ type: 'bot.upsert', requestId: 'share-fixture-schedule', bot: { id: 'verify-calendar', name: '日程', shape: 'circle', color: '#1DB863', pinned: true } });
        await local.command({ type: 'message.send', requestId: 'share-fixture-local-history', botId: personalBot.id, threadId: 'dm:xiaocai', text: '明天上午提醒我交报销材料' });
      }
      await login(local, coordinatorUrl, localRole);
      await local.close();
      local = undefined;
    }
    if (!singleAccount) {
      peer = await open(data, env, event => events.push(event), role === 'owner');
      if (role === 'owner') await seed(peer, native);
      await login(peer, coordinatorUrl, role);
    }
    const createInvite = async () => {
      if (role !== 'owner' || !peer) throw new Error('此夹具的对端未拥有 Bot');
      const requestId = `share-fixture-invite-${crypto.randomUUID()}`;
      await peer.command({ type: 'share.create', requestId, botId: shareFixtureBot.id });
      return events.find(event => event.type === 'share.created' && event.requestId === requestId);
    };
    const redeem = async link => {
      if (role !== 'guest' || !peer) throw new Error('此夹具的对端不是受邀者');
      const requestId = `share-fixture-redeem-${crypto.randomUUID()}`;
      await peer.command({ type: 'share.redeem', requestId, link });
      return events.find(event => event.type === 'share.redeemed' && event.requestId === requestId);
    };
    return { close, peer, events, data, env, createInvite, redeem,
      nativeConnectorEnv: {
        DEEPBOT_ACP_ID: shareApprovalAssignee, DEEPBOT_ACP_COMMAND: process.execPath,
        DEEPBOT_ACP_ARGS: JSON.stringify([acpFixture.pathname, join(localData ?? data, 'verify-acp.json'), 'share']),
      },
      localLogin: { coordinatorUrl, ...shareFixtureAccounts[localRole] },
      peerLogin: { coordinatorUrl, ...shareFixtureAccounts[role] }, bot: shareFixtureBot, history: shareFixtureHistory };
  } catch (error) {
    await close();
    throw error;
  }
}
