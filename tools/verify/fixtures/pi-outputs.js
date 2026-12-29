// Register a Pi Agent tool only in the isolated verify profile. The second Pi
// writes the page and leaves a real session for Herdr's subagent detail API.
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from 'typebox';

export default function (pi) {
  if (!existsSync('.verify-pi-outputs')) return;
  // Core can start the pane without the driver's environment. Keep first-run
  // tool downloads from blocking keyboard input in this temporary profile.
  process.env.PI_OFFLINE = '1';
  pi.registerTool({
    name: 'Agent',
    label: 'Agent',
    description: '制作网页',
    parameters: Type.Object({ description: Type.String(), model: Type.String() }),
    async execute(id, { description }, signal, _update, ctx) {
      const dir = mkdtempSync(join(ctx.cwd, '.child-'));
      const content = '<!doctype html><meta charset="utf-8"><title>成果预览</title><h1>本周进展</h1><p>网页与文档均已交付。</p>';
      const start = Date.now();
      const result = await pi.exec('pi', [
        '--no-extensions', '--session-dir', dir, '--tools', 'write', '--print',
        'VERIFY_TOOL write ' + JSON.stringify({ path: 'demo.html', content }),
      ], { cwd: ctx.cwd, signal, timeout: 15000 });
      const session = readdirSync(dir).find(file => file.endsWith('.jsonl'));
      if (result.code !== 0 || !session || !result.stdout.includes('VERIFY_DONE write')) {
        throw new Error('隔离 Pi 子任务未完成网页写入');
      }
      pi.appendEntry('subagents:record', { id, description, status: 'completed', sessionFile: join(dir, session) });
      const text = JSON.stringify({ outputs: ['demo.html'], duration_ms: Date.now() - start });
      return { content: [{ type: 'text', text }], details: { agentId: id } };
    },
  });
}
