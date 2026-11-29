// Real second sidecar and loopback coordinator, scoped to the native scenario's temporary directory.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CoordinatorServer } from '../../packages/coordinator/src/server.ts';
import { DeepBotApp } from '../../packages/agent/src/runtime/app.ts';
import { createDeterministicTestModels } from '../../packages/agent/test/multihost-models.ts';
import { HostIdentityStore } from '../../packages/agent/src/multihost/identity.ts';
import { writePrivateJson } from '../../packages/agent/src/runtime/private-json.ts';

export async function startDirectoryPeer(root) {
  const coordinator = new CoordinatorServer({ dbPath: join(root, 'fixture-coordinator.sqlite'), host: '127.0.0.1', port: 24878 });
  const data = join(root, 'fixture-peer');
  const env = { DEEPBOT_HOST_GUARD_DIR: join(root, 'fixture-guard') };
  let peer;
  const close = async () => { await peer?.close(); await coordinator.close(); };
  try {
    await coordinator.start();
    mkdirSync(data, { recursive: true });
    const store = new HostIdentityStore(data, env);
    writePrivateJson(store.identityPath, { ...store.ensureIdentity(), hostId: 'host-directory-fixture' });
    peer = await DeepBotApp.open({ dataDir: data, models: createDeterministicTestModels('旅行电脑').models,
      provider: 'test', modelId: 'test-model', hostGuardEnv: env, multihost: { env }, emit() {} });
    await peer.command({ type: 'bot.upsert', requestId: 'fixture-name', bot: { id: 'xiaocai', name: '旅行电脑的小菜' } });
    const ordinary = [
      { id: 'route', name: '行程助手', color: '#D77385' },
      { id: 'bag', name: '行李助手', color: '#557AC5' },
      { id: 'map', name: '地图助手', color: '#4A9B7B' },
    ];
    for (const bot of ordinary) {
      await peer.command({ type: 'bot.upsert', requestId: 'fixture-' + bot.id, bot });
    }
    await peer.mutate(l => {
      // These histories postdate all three Bots but predate discovery on the viewing host.
      const yesterday = Date.now() - 86_400_000;
      for (const [index, bot] of ordinary.entries()) {
        const record = l.data.bots.find(b => b.id === bot.id);
        record.createdAt = yesterday + index;
        l.data.messages.push({ id: 'last-' + bot.id, threadId: record.threadId, author: { kind: 'bot', id: bot.id },
          kind: 'text', text: bot.name + '的历史', createdAt: yesterday + 1000 + index, requestId: 'last-' + bot.id });
      }
      for (let n = 1; n <= 24; n++) l.data.messages.push({ id: `sample-${n}`, threadId: 'dm:xiaocai',
        author: { kind: 'person', id: 'me' }, kind: 'text', text: `旅行记录 ${n}`, createdAt: n, requestId: `sample-${n}` });
    });
    const email = 'directory@example.test';
    const { inviteCode } = coordinator.auth.createInvite({ email });
    await peer.command({ type: 'account.login', requestId: 'fixture-bind', coordinatorUrl: coordinator.baseUrl,
      email, password: 'synthetic-pair-only', inviteCode, deviceLabel: '旅行电脑' });
    const localHost = new HostIdentityStore(root).ensureIdentity().hostId;
    await peer.close();
    peer = undefined;
    return { close, data, env, remoteBotId: 'bot-peer/' + localHost + '/xiaocai' };
  } catch (error) { await close(); throw error; }
}
