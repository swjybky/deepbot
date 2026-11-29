import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DeepBotApp } from "../src/runtime/app.ts";

export const previewMarkdown = "# 交付复核\n\n来自 **Linux 归属机** 的只读样本。\n\n| 文件 | 结果 |\n| --- | --- |\n| 时间码 | 已核对 |\n\n```js\nconst owner = 'Linux';\n```\n";
export async function seedPreview(app: DeepBotApp, other = false) {
  const bot = (await app.ledgerSnapshot()).data.bots.find(b => b.id === "xiaocai")!;
  const cwd = join(bot.workspace, "交付 样本");
  await mkdir(cwd, { recursive: true });
  const names = ["交付报告.md", "时间码.mp4", "示例.png", "中文.txt"];
  const docs = [Buffer.from(other ? "仅在查看端" : previewMarkdown),
    await readFile(new URL("../tests/fixtures/preview-clock.mp4", import.meta.url)),
    await readFile(new URL("../../../apps/desktop/tests/fixtures/paste-sample.png", import.meta.url)), Buffer.from("第一行\n  中文缩进\n")];
  const artifacts = await Promise.all(names.map(async (name, n) => {
    await writeFile(join(cwd, name), docs[n]!);
    return { id: "preview-file-" + n, workId: "preview-work", name, path: name, createdAt: n+1,
      text: n === 1 ? "8 秒时间码 · H.264 / AAC" : "这是交付说明，不是文件正文", hash: createHash("sha256").update(docs[n]!).digest("hex") };
  }));
  const href = (n: number) => encodeURI(join(cwd,names[n]!));
  await app.mutate(l => {
    l.data.works.push({ id: "preview-work", ownerBotId: bot.id, threadId: bot.threadId, title: "文件预览验收", goal: "核对归属机文件", criteria: [], scope: "", state: "ended",
      phase: "done", revision: 1, artifactIds: artifacts.map(a => a.id), progress: "已交付", createdAt: 1, updatedAt: 1, reviewAttempts: 0, sourceMessageIds: [], cwd });
    l.data.artifacts.push(...artifacts);
    l.data.messages.push({ id: "preview-msg", threadId: bot.threadId, author: { kind: "bot", id: bot.id }, kind: "text", createdAt: Date.now(), requestId: "preview-seed",
      text: "交付文件\n\n[视频样本]("+href(1)+")　[排版报告]("+href(0)+":3:1)　[图片样本]("+href(2)+")　[文本样本]("+href(3)+")" });
  });
  return { bot, cwd, artifacts, docs, href };
}
