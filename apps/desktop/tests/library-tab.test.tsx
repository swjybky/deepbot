import { expect, open, test } from "nsh/test";
import type { Artifact, Memory } from "../../../packages/agent/src/protocol";
import {
  classifyArtifactKind,
  filterLibraryArtifacts,
  filterLibraryMemories,
  presentArtifactCard,
  presentMemoryCard,
} from "../ui/features/bot-info/library-model";

const commands = (app: { storage(): Record<string, string> }) =>
  JSON.parse(app.storage().commands ?? "[]") as { type: string; [k: string]: unknown }[];

test("library model classifies artifact kinds, formats cards, and filters by search query", () => {
  const now = Date.UTC(2026, 11, 28, 20, 0, 0);
  const artifacts: Artifact[] = [
    { id: "a-doc", workId: "w1", name: "design.md", path: "/tmp/design.md", createdAt: now - 300_000 },
    { id: "a-code", workId: "w1", name: "LibraryTab.tsx", path: "/tmp/LibraryTab.tsx", createdAt: now - 120_000 },
    { id: "a-img", workId: "w2", name: "preview.png", path: "/tmp/preview.png", createdAt: now - 60_000 },
    { id: "a-vid", workId: "w2", name: "demo.mp4", path: "/tmp/demo.mp4", createdAt: now - 30_000 },
    { id: "a-link", workId: "w2", name: "官方文档", url: "https://nsh.dev", createdAt: now - 10_000 },
    { id: "a-text", workId: "w1", name: "文字总结", text: "纯文本结论", createdAt: now - 600_000 },
    { id: "a-bin", workId: "w1", name: "archive.zip", path: "/tmp/archive.zip", createdAt: now - 900_000 },
  ];

  expect(artifacts.map((a) => classifyArtifactKind(a))).toEqual([
    "document",
    "code",
    "image",
    "video",
    "link",
    "document",
    "file",
  ]);

  const codeCard = presentArtifactCard(artifacts[1]!, { workTitle: "重构资料库", now });
  expect(codeCard).toMatchObject({
    name: "LibraryTab.tsx",
    kind: "code",
    kindLabel: "代码",
    icon: "code",
    tone: "success",
    workTitle: "重构资料库",
    timeLabel: "2 分钟前",
  });

  const worksById = new Map([
    ["w1", { title: "重构资料库" }],
    ["w2", { title: "设计评审" }],
  ]);

  // Empty query sorts artifacts newest-first.
  expect(filterLibraryArtifacts(artifacts, worksById, "").map((a) => a.id)).toEqual([
    "a-link",
    "a-vid",
    "a-img",
    "a-code",
    "a-doc",
    "a-text",
    "a-bin",
  ]);
  // Matches by work title, kind label, and filename.
  expect(filterLibraryArtifacts(artifacts, worksById, "设计评审").map((a) => a.id)).toEqual([
    "a-link",
    "a-vid",
    "a-img",
  ]);
  expect(filterLibraryArtifacts(artifacts, worksById, "代码").map((a) => a.id)).toEqual(["a-code"]);
  expect(filterLibraryArtifacts(artifacts, worksById, "nsh.dev").map((a) => a.id)).toEqual(["a-link"]);

  const memories: Memory[] = [
    { id: "m1", botId: "xiaocai", text: "第一行偏好\n\n\n第二行细节", sourceMessageIds: ["msg-1"], revision: 1 },
    { id: "m2", botId: "xiaocai", text: "固定使用 pnpm", sourceMessageIds: [], revision: 3 },
  ];

  expect(presentMemoryCard(memories[0]!)).toMatchObject({
    previewText: "第一行偏好\n\n第二行细节",
    sourceLabel: "来自对话",
    revisionLabel: "",
  });
  expect(presentMemoryCard(memories[1]!)).toMatchObject({
    previewText: "固定使用 pnpm",
    sourceLabel: "手动添加",
    revisionLabel: "第 3 版",
  });

  expect(filterLibraryMemories(memories, "pnpm").map((m) => m.id)).toEqual(["m2"]);
  expect(filterLibraryMemories(memories, "来自对话").map((m) => m.id)).toEqual(["m1"]);
  expect(filterLibraryMemories(memories, "不存在的关键词")).toEqual([]);
});

test("library tab supports live search, category filters, rich memory quick actions, and responsive widths", async () => {
  const now = Date.now();
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 900,
    platform: "linux",
    host: {
      params: {
        panelActions: true,
        infoTab: "library",
        artifacts: [
          { id: "art-doc", workId: "w1", name: "方案摘要.md", path: "/tmp/方案摘要.md", createdAt: now - 120_000 },
          { id: "art-code", workId: "w1", name: "LibraryTab.tsx", path: "/tmp/LibraryTab.tsx", createdAt: now - 60_000 },
          { id: "art-img", workId: "w1", name: "视觉稿.png", path: "/tmp/视觉稿.png", createdAt: now - 30_000 },
          { id: "art-link", workId: "w1", name: "设计参考", url: "https://nsh.dev", createdAt: now - 10_000 },
        ],
      },
    },
  });

  await app.waitFor("id:library-tab");
  await app.waitFor("id:library-memory-mem1");
  await app.waitFor("id:artifact-art-code");

  // Source badge and artifact type icons are visible.
  expect(app.shows("id:library-memories-section >> text:手动添加")).toBe(true);
  expect(app.shows("id:artifact-art-doc >> id:artifact-kind-document")).toBe(true);
  expect(app.shows("id:artifact-art-code >> id:artifact-kind-code")).toBe(true);
  expect(app.shows("id:artifact-art-img >> id:artifact-kind-image")).toBe(true);
  expect(app.shows("id:artifact-art-link >> id:artifact-kind-link")).toBe(true);
  expect(app.shows("id:artifact-art-code >> text:整理资料")).toBe(true);

  // Category filter pills switch between memory-only, artifact-only, and all.
  await app.press("id:library-filter-memory");
  expect(app.shows("id:library-memories-section")).toBe(true);
  expect(app.shows("id:library-artifacts-section")).toBe(false);

  await app.press("id:library-filter-artifact");
  expect(app.shows("id:library-memories-section")).toBe(false);
  expect(app.shows("id:library-artifacts-section")).toBe(true);

  await app.press("id:library-filter-all");
  expect(app.shows("id:library-memories-section")).toBe(true);
  expect(app.shows("id:library-artifacts-section")).toBe(true);

  // Live keyword search filters both sections and shows compact empty state on miss.
  await app.type("id:library-search-input", "LibraryTab");
  expect(app.shows("id:artifact-art-code")).toBe(true);
  expect(app.shows("id:artifact-art-doc")).toBe(false);
  expect(app.shows("id:library-memories-section")).toBe(false);

  await app.clear("id:library-search-input");
  await app.type("id:library-search-input", "完全不存在的内容");
  await app.waitFor("id:library-search-empty");
  await app.press("id:library-search-reset");
  await app.waitFor("id:library-memory-mem1");
  expect(app.shows("id:artifact-art-doc")).toBe(true);

  // Quick edit icon opens multiline editor directly in edit mode.
  await app.press("id:library-memory-edit-mem1");
  await app.waitFor("id:memory-mem1");
  await app.clear("id:memory-mem1");
  await app.type("id:memory-mem1", "第一行约束\n第二行约束");
  await app.press("id:memory-save");
  await app.waitFor("id:library-preview", { state: "gone" });
  expect(commands(app).filter((c) => c.type === "memory.upsert").at(-1)).toMatchObject({
    memory: { id: "mem1", text: "第一行约束\n第二行约束", revision: 2 },
  });

  // Narrow and wide sidebar widths keep controls and cards usable.
  await app.drag("id:column-divider-1", { x: 80, y: 0 });
  await app.wait(100);
  expect(app.shows("id:library-search-input")).toBe(true);
  expect(app.shows("id:library-memory-mem1")).toBe(true);
  expect(app.shows("id:artifact-art-code")).toBe(true);

  await app.drag("id:column-divider-1", { x: -160, y: 0 });
  await app.wait(100);
  expect(app.shows("id:library-search-input")).toBe(true);
  expect(app.shows("id:library-memory-mem1")).toBe(true);
  expect(app.shows("id:artifact-art-code")).toBe(true);
});
