import { expect, open, test } from "nsh/test";
import { PREVIEW_OPEN_IN_SYSTEM, previewImageKey, previewLinkKey, type PreviewRef } from "../../../packages/agent/src/protocol";
import { TextView, type TextViewInline, type TextViewTable } from "nsh/base";
import {
  clearMarkdownImageCache,
  clearMarkdownImageSizeCache,
  evictMarkdownImage,
  evictMarkdownImagesByScopePrefix,
  fitMarkdownImageBox,
  getCachedMarkdownImage,
  getCachedMarkdownImageSize,
  normalizeImageBlocks,
  rememberMarkdownImage,
  rememberMarkdownImageSize,
} from "../ui/components/markdown-image";
import { keepLineBreaks, planTableColumns, prepareMarkdown } from "../ui/components/markdown-table";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;
const reply = "执行者其实是三个：\n\n- **我自己（self）**——直接动手\n- **t3code**——代码活重\n\n一句话：小活我上，\n重活派出去。\n\n看 [文档](https://nsh.dev) 和 `read_file`";

const TWO_COL_LONG_TABLE = [
  "| 项目 | 这半小时做到哪了 |",
  "| --- | --- |",
  "| **DeepBot Desktop** | 已完成 `message.history` 分页与跨页引用摘要回填，正在验证 **GTK** *长对话* 拖选与剪贴板稳定性；查看 [变更清单](https://nsh.dev/changelog) 和 [本地报告](/tmp/deepbot-project/report%20copy.md:12)。 |",
  "| **多机协同与迁移** | 修复 Coordinator 租约重连后的状态收敛，耗时 `38ms`，新增 4 条回归用例。 |",
].join("\n");

const THREE_COL_ALIGNED_TABLE = [
  "| 模块 | 状态 | 进度统计 |",
  "| :--- | :---: | ---: |",
  "| 解析器 | 已完成 | `100%` |",
  "| 表格 | 测试中 | `85%` |",
].join("\n");

const WIDE_SIX_COL_TABLE = [
  "| 服务模块名称与分类 | 主分支提交哈希标识 | 运行环境与内核版本 | P95 与吞吐指标 | 负责工程师 | 详细验证结论与回归备注 |",
  "| --- | --- | --- | --- | --- | --- |",
  "| `gateway-core-service` | `commit-abcdef0123456789abcdef0123456789` | Linux GTK4 X11/Cairo | 42ms / 1.8k req/s | 小菜（主责） | 通过全部 12 项契约校验并准备合入主分支 |",
  "| `agent-runtime-worker` | `https://example.com/builds/artifacts/20261126/runtime-verification-report-final` | Node 26.13 / SQLite WAL | 118ms / 640 req/s | 阿明（协办） | 右侧最后一列验证文本，确认横向滚动画布完整可达 |",
].join("\n");

const COMPACT_TWO_COL_TABLE = "| 指标 | 数值 |\n| --- | --- |\n| CPU | 12% |\n| 延迟 | 38ms |";

function cell(text: string): { content: TextViewInline[] } {
  return { content: [{ type: "text", text }] };
}

function makeTable(head: string[], rows: string[][]): TextViewTable {
  return {
    align: head.map(() => "none"),
    head: head.map(cell),
    rows: rows.map((row) => row.map(cell)),
  };
}

test("renders Markdown in bot replies and keeps plain replies and user messages as written", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:message-m1");
  await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: false, messages: [
    { id: "m2", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: reply, createdAt: 2, requestId: "fixture-m2" },
    { id: "m3", threadId: "dm:xiaocai", author: { kind: "person", id: "me" }, kind: "text", text: "**原样** 显示", createdAt: 3, requestId: "fixture-m3" },
  ] });
  await app.waitFor("id:message-markdown-m2");
  expect(app.shows("text:/\\*\\*我自己/")).toBe(false);
  expect(app.spanStyle("id:message-markdown-m2 >> text:我自己（self）").fontWeight).toBeGreaterThanOrEqual(600);
  expect(app.spanStyle("id:message-markdown-m2 >> text:——直接动手").fontWeight).toBe(500);
  expect(app.spanStyle("id:message-content-m3 >> text:**原样** 显示").fontWeight).toBe(500);
  expect(app.spanStyle("id:message-markdown-m2 >> text:执行者其实是三个：").fontSize).toBe(15);
  expect(app.shows("text:**原样** 显示")).toBe(true);
  expect(app.shows("id:message-markdown-m3")).toBe(false);
  await app.wait(400);
  try { await app.screenshot("/tmp/deepbot-message-weight.png"); } catch (error) { if (!String(error).includes("a screenshot needs a real platform")) throw error; }
  await app.press("id:message-markdown-m2 >> text:文档");
  expect(app.openedUrls()).toEqual(["https://nsh.dev"]);
});

test("keeps single line breaks outside fenced code and Markdown tables", () => {
  expect(keepLineBreaks("一\n二\n\n三")).toBe("一  \n二\n\n三");
  expect(keepLineBreaks("代码：\n```\na\nb\n```\n完")).toBe("代码：  \n```\na\nb\n```\n完");
  expect(keepLineBreaks("进展：\n\n| 项目 | 进展 |\n| --- | --- |\n| A | B |\n总结")).toBe(
    "进展：\n\n| 项目 | 进展 |\n| --- | --- |\n| A | B |\n总结",
  );
  expect(keepLineBreaks("进展如下：\n| 项目 | 进展 |\n| --- | --- |\n| A | B |")).toBe(
    "进展如下：\n| 项目 | 进展 |\n| --- | --- |\n| A | B |",
  );
  expect(keepLineBreaks("项目 | 进展\n--- | ---\nA | B")).toBe("项目 | 进展\n--- | ---\nA | B");
  expect(keepLineBreaks("> | 项目 | 进展 |\n> | --- | --- |\n> | A | B |")).toBe(
    "> | 项目 | 进展 |\n> | --- | --- |\n> | A | B |",
  );
  expect(keepLineBreaks("```\n| 项目 | 进展 |\n| --- | --- |\n| a | b |\n```")).toBe(
    "```\n| 项目 | 进展 |\n| --- | --- |\n| a | b |\n```",
  );
});

test("copies the code block payload including indentation, trailing blanks and internal newlines", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:message-m1");
  const code = "  first  \n\n```inside\n\t末行  ";
  const quoted = ["~~~~text", ...code.split("\n"), "~~~~"].map(line => `> ${line}`).join("\n");
  await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: false, messages: [
    { id: "code-copy", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: quoted, createdAt: 2, requestId: "fixture-code" },
  ] });
  const button = "id:message-markdown-code-copy >> label:复制代码块";
  await app.waitFor(button);
  await app.press(button);
  expect(app.clipboard()).toBe(code);
});

test("prepareMarkdown converts tables across containers while fast-pathing plain prose", () => {
  const plain = prepareMarkdown("普通文本，没有表格\n第二行");
  expect(plain.document).toBeNull();
  expect(plain.markdown).toBe("普通文本，没有表格  \n第二行");

  const parsedDoc = TextView.parse(keepLineBreaks(`提示：\n\n${TWO_COL_LONG_TABLE}`));
  expect(parsedDoc.blocks.some((b) => b.type === "table")).toBe(true);

  const nested = prepareMarkdown([
    `> | 列1 | 列2 |\n> | --- | --- |\n> | 引用行 | 说明 |`,
    "",
    `- 列表项\n\n  | 项 | 值 |\n  | --- | --- |\n  | foo | bar |`,
  ].join("\n"));
  expect(nested.markdown).toBeNull();
  expect(nested.document).not.toBeNull();
  const blocks = nested.document!.blocks;
  expect(blocks[0]?.type).toBe("blockquote");
  if (blocks[0]?.type === "blockquote") {
    expect(blocks[0].children[0]).toMatchObject({ type: "custom", name: "deepbot-table" });
  }
  expect(blocks[1]?.type).toBe("list");
  if (blocks[1]?.type === "list") {
    expect(blocks[1].items[0]?.children.some((c) => c.type === "custom" && c.name === "deepbot-table")).toBe(true);
  }
});

test("planTableColumns allocates proportional responsive tracks without NSH clipping floors", () => {
  const twoColShortLong = planTableColumns(
    makeTable(
      ["项目", "这半小时做到哪了"],
      [
        ["DeepBot", "完成了消息列表多轮长文本和表格混排的排版验证，等待截图复核。"],
        ["多机协同", "继续排查弱网重连时的租约同步延迟与恢复节奏问题，补充测试用例。"],
      ],
    ),
  );
  expect(twoColShortLong.totalMinWidth).toBeLessThanOrEqual(220);
  expect(twoColShortLong.hasFlexColumn).toBe(true);
  expect(twoColShortLong.gridTemplateColumns).toMatch(/^minmax\(\d+px, (?:[1-9]\d?|1[0-3]\d|14[0-4])px\) minmax\(\d+px, [\d.]+fr\)$/);

  const twoColMediumCol0 = planTableColumns(
    makeTable(
      ["模块名称", "进度详情"],
      [["多机协同与迁移", "这一列是比较长的中文描述，确保在大半宽度分配给正文时第二列可以自然换行显示全部文字。"]],
    ),
  );
  expect(twoColMediumCol0.totalMinWidth).toBeLessThanOrEqual(240);

  const twoColBothLong = planTableColumns(
    makeTable(
      ["修改前问题说明", "修改后预期表现"],
      [["两列都很长的时候，两条轨道都应进入弹性 fr 分配以按自然内容权重分配空间。", "并且总最小宽度仍保留在窄气泡可容纳范围内，不会在右侧对齐线裁断字符。"]],
    ),
  );
  expect(twoColBothLong.gridTemplateColumns).toMatch(/^minmax\(\d+px, [\d.]+fr\) minmax\(\d+px, [\d.]+fr\)$/);

  const compact = planTableColumns(
    makeTable(["指标", "数值"], [["CPU", "12%"], ["内存", "256MB"]]),
  );
  expect(compact.hasFlexColumn).toBe(false);
  expect(compact.maxTableWidth).toBeLessThan(260);

  const threeColMixed = planTableColumns(
    makeTable(
      ["模块", "状态", "说明"],
      [["解析器", "已完成", "这一列包含较长的中文说明和 English 词组，应在三栏宽下自然折行展示完整内容。"]],
    ),
  );
  expect(threeColMixed.totalMinWidth).toBeLessThanOrEqual(300);

  const twoColLongUrl = planTableColumns(
    makeTable(["项", "链接"], [["日志", "https://example.com/very/long/unbreakable/verification/artifact/path/report.json"]]),
  );
  expect(twoColLongUrl.totalMinWidth).toBeLessThanOrEqual(220);

  const wideSixCol = planTableColumns(
    makeTable(
      ["服务", "提交", "环境", "延迟", "负责人", "备注"],
      [["gateway", "commit-abcdef0123456789abcdef0123456789", "Linux", "42ms", "小菜", "超过 120px 的不可断标识将在四列以上获得保守最小宽并在溢出时显式横滚"]],
    ),
  );
  expect(wideSixCol.totalMinWidth).toBeGreaterThan(420);
});

test("table bubbles stay within chat bubble bounds and wrap smoothly across viewport widths", async () => {
  interface LayoutSnapshot {
    columnWidth: number;
    bubbles: Record<string, { width: number; height: number }>;
    realBubbleHeight: number;
  }
  const app = await open("../MarkdownTableFixture.tsx", { width: 1000, height: 800, platform: "linux" });
  const readLayout = (): LayoutSnapshot => JSON.parse(app.storage()["markdown-table-layout"] ?? "{}");
  await app.waitUntil(() => {
    const snap = readLayout();
    return !!snap.columnWidth && Object.keys(snap.bubbles ?? {}).length === 5 && (snap.realBubbleHeight ?? 0) > 0;
  });

  const assertBounded = (snap: LayoutSnapshot) => {
    const maxAllowed = Math.min(640, snap.columnWidth * 0.85 - 80) + 1;
    for (const [id, box] of Object.entries(snap.bubbles)) {
      expect(box.width).toBeGreaterThan(0);
      expect(box.width).toBeLessThanOrEqual(maxAllowed);
      if (!id) throw new Error("unexpected empty id");
    }
  };

  const wide = readLayout();
  assertBounded(wide);
  expect(wide.bubbles["table-only-long"]!.width).toBeGreaterThanOrEqual(500);
  expect(wide.bubbles["table-only-compact"]!.width).toBeLessThan(280);
  expect(wide.bubbles["wide-six-col"]!.width).toBeLessThanOrEqual(641);

  await app.setViewport(680, 800);
  await app.waitUntil(() => readLayout().columnWidth <= 650);
  const medium = readLayout();
  assertBounded(medium);
  expect(medium.bubbles["prose-two-col"]!.width).toBeLessThan(wide.bubbles["prose-two-col"]!.width);
  expect(medium.bubbles["prose-two-col"]!.height).toBeGreaterThan(wide.bubbles["prose-two-col"]!.height);
  expect(medium.bubbles["table-only-long"]!.width).toBeLessThan(wide.bubbles["table-only-long"]!.width);
  expect(medium.bubbles["table-only-long"]!.height).toBeGreaterThan(wide.bubbles["table-only-long"]!.height);
  expect(medium.realBubbleHeight).toBeGreaterThan(wide.realBubbleHeight);

  await app.setViewport(400, 800);
  await app.waitUntil(() => readLayout().columnWidth <= 360);
  const narrow = readLayout();
  assertBounded(narrow);
  expect(narrow.bubbles["table-only-long"]!.height).toBeGreaterThan(medium.bubbles["table-only-long"]!.height);
  expect(narrow.bubbles["table-only-compact"]!.width).toBeLessThanOrEqual(Math.min(640, narrow.columnWidth * 0.85 - 80) + 1);
});

test("renders responsive Markdown tables in bot messages with styles, links, horizontal scroll, and refresh stability", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:message-m1");
  const baseMessages = [
    { id: "tbl-two", threadId: "dm:xiaocai", author: { kind: "bot" as const, id: "xiaocai" }, kind: "text" as const, text: `进度汇总：\n\n${TWO_COL_LONG_TABLE}`, createdAt: 2, requestId: "req-tbl-two" },
    { id: "tbl-aligned", threadId: "dm:xiaocai", author: { kind: "bot" as const, id: "xiaocai" }, kind: "text" as const, text: THREE_COL_ALIGNED_TABLE, createdAt: 3, requestId: "req-tbl-aligned" },
    { id: "tbl-wide", threadId: "dm:xiaocai", author: { kind: "bot" as const, id: "xiaocai" }, kind: "text" as const, text: WIDE_SIX_COL_TABLE, createdAt: 4, requestId: "req-tbl-wide" },
    { id: "tbl-compact", threadId: "dm:xiaocai", author: { kind: "bot" as const, id: "xiaocai" }, kind: "text" as const, text: COMPACT_TWO_COL_TABLE, createdAt: 5, requestId: "req-tbl-compact" },
  ];
  await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: false, messages: baseMessages });
  await app.waitFor("id:message-markdown-tbl-compact >> id:markdown-table");

  expect(app.shows("id:message-markdown-tbl-two >> id:markdown-table")).toBe(true);
  expect(app.spanStyle("id:message-markdown-tbl-two >> text:这半小时做到哪了").fontWeight).toBeGreaterThanOrEqual(600);
  expect(app.spanStyle("id:message-markdown-tbl-two >> text:DeepBot Desktop").fontWeight).toBeGreaterThanOrEqual(600);
  expect(app.spanStyle("id:message-markdown-tbl-two >> text:长对话").italic).toBe(true);
  expect(app.spanStyle("id:message-markdown-tbl-two >> text:变更清单").underline).toBe(true);
  expect(app.spanStyle("id:message-markdown-tbl-two >> text:/已完成/").fontWeight).toBe(500);

  await app.press("id:message-markdown-tbl-two >> text:变更清单");
  expect(app.openedUrls()).toEqual(["https://nsh.dev/changelog"]);
  await app.press("id:message-markdown-tbl-two >> text:本地报告");
  await app.waitFor("id:file-viewer");
  const commands = JSON.parse(app.storage().commands ?? "[]") as { type: string; ref?: PreviewRef }[];
  expect(commands.filter(c => c.type === "preview.resolve").map(c => c.ref?.source)).toEqual([
    { kind: "messageLink", messageId: "tbl-two", linkKey: await previewLinkKey("/tmp/deepbot-project/report copy.md") },
  ]);
  await app.press("id:library-preview >> label:关闭");

  await expect(app.scroll("id:message-markdown-tbl-two >> id:markdown-table-scroll", 40)).rejects.toThrow("at 0 of 0");
  await expect(app.scroll("id:message-markdown-tbl-aligned >> id:markdown-table-scroll", 40)).rejects.toThrow("at 0 of 0");
  await app.scroll("id:message-markdown-tbl-wide >> id:markdown-table-scroll", 150);
  expect(app.shows("id:message-markdown-tbl-wide >> text:/右侧最后一列验证文本/")).toBe(true);

  await app.host.send("info-panel", true);
  await app.waitFor("id:column-divider-1");
  await expect(app.scroll("id:message-markdown-tbl-two >> id:markdown-table-scroll", 40)).rejects.toThrow("at 0 of 0");
  await app.host.send("info-panel", false);
  await app.waitFor("id:column-divider-1", { state: "gone" });
  await app.setViewport(900, 800);
  await expect(app.scroll("id:message-markdown-tbl-two >> id:markdown-table-scroll", 40)).rejects.toThrow("at 0 of 0");
  expect(app.shows("id:message-markdown-tbl-two >> id:markdown-table")).toBe(true);
  expect(app.shows("id:message-markdown-tbl-aligned >> id:markdown-table")).toBe(true);

  // Snapshot refresh with newly cloned message objects must keep mounted tables intact.
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: baseMessages.map((msg) => ({ ...msg })),
  });
  expect(app.shows("id:message-markdown-tbl-two >> text:DeepBot Desktop")).toBe(true);
  expect(app.shows("id:message-markdown-tbl-compact >> text:38ms")).toBe(true);
});

test("starts historical Markdown links with a preview of the clicked message and target fingerprint", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:message-m1");
  const screenshot = "/tmp/deepbot-project/screenshot.png";
  const text = [
    `[截图](${screenshot})`,
    "[报告](</tmp/deepbot-project/交付 报告.md:12>)",
    "[副本](/tmp/deepbot-project/report%20copy.md:12:2)",
  ].join("\n\n");
  await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: false, messages: [
    { id: "file-links", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text, createdAt: 2, requestId: "fixture-links" },
  ] });
  for (const label of ["截图", "报告", "副本"]) {
    const link = `id:message-markdown-file-links >> text:${label}`;
    await app.waitFor(link);
    await app.press(link);
    await app.waitFor("id:file-viewer");
    await app.press("id:library-preview >> label:关闭");
    await app.waitFor("id:library-preview", { state: "gone" });
  }
  const commands = JSON.parse(app.storage().commands ?? "[]") as { type: string; ref?: PreviewRef }[];
  const keys = await Promise.all([screenshot, "/tmp/deepbot-project/交付 报告.md", "/tmp/deepbot-project/report copy.md"].map(previewLinkKey));
  expect(commands.filter(c => c.type === "preview.resolve").map(c => c.ref?.source)).toEqual(keys.map(linkKey => ({
    kind: "messageLink", messageId: "file-links", linkKey,
  })));
  expect(commands.some(c => c.type === "message.open-file")).toBe(false);
  expect(app.openedUrls()).toEqual([]);
});

test("hands off a local chat link only when preview reports a system-openable target", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:message-m1");
  const path = "/tmp/releases/candidate.tar.gz";
  await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: false, messages: [
    { id: "archive-link", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" },
      kind: "text", text: `[安装包](${path})`, createdAt: 2, requestId: "archive-link" },
  ] });
  await app.press("id:message-markdown-archive-link >> text:安装包");
  await app.waitFor("text:找不到文件");
  const commands = () => JSON.parse(app.storage().commands ?? "[]") as {
    type: string; requestId: string; messageId?: string; path?: string;
  }[];
  expect(commands().some(c => c.type === "message.open-file")).toBe(false);
  const requestId = commands().find(c => c.type === "preview.resolve")!.requestId;
  await app.host.send("agent", { type: "error", requestId, code: PREVIEW_OPEN_IN_SYSTEM, message: "不支持此文件格式" });
  await app.waitFor("id:library-preview", { state: "gone" });
  expect(commands().filter(c => c.type === "message.open-file").map(c => [c.messageId, c.path])).toEqual([["archive-link", path]]);
});

for (const [platform, label] of [["linux", "在文件管理器中显示"], ["macos", "在访达中显示"]] as const) {
  test(`shows the ${platform} file manager action for local links only`, async () => {
    const app = await open("../FixtureApp.tsx", { ...desktop, platform });
    await app.waitFor("id:message-m1");
    const text = [
      "段落链接：[本地目录](file:///tmp/交付%20目录) 与 [带行号文件](file://localhost/tmp/交付%20笔记.md#L10-L20) 与 <file:///tmp/auto-dir> 与 [远程文件](file://other-host/share/secret.txt)",
      "",
      "| 交付物 | 位置 | 参考资料 |", "| --- | --- | --- |",
      "| 查看[报告](/tmp/交付%20报告.md:12:2) | 查看[目录](</tmp/交付 文件夹>) | 查看[网页](https://example.invalid/report:12#p) |",
    ].join("\n");
    await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: false, messages: [
      { id: "link-menu", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text, createdAt: 2, requestId: "menu" },
    ] });
    const link = (name: string) => `id:message-markdown-link-menu >> text:${name}`;
    for (const name of ["本地目录", "带行号文件", "file:///tmp/auto-dir", "报告", "目录"]) {
      await app.rightClick(link(name));
      expect(app.menu()?.map(item => item.label)).toEqual(["打开链接", "复制链接地址", "使用默认应用打开", label, "下载到本地"]);
      await app.chooseMenuItem(label);
    }
    const commands = JSON.parse(app.storage().commands ?? "[]") as { type: string; messageId?: string; path?: string }[];
    expect(commands.filter(c => c.type === "message.reveal-file").map(c => [c.messageId, c.path])).toEqual([
      ["link-menu", "/tmp/交付 目录"],
      ["link-menu", "/tmp/交付 笔记.md"],
      ["link-menu", "/tmp/auto-dir"],
      ["link-menu", "/tmp/交付 报告.md"],
      ["link-menu", "/tmp/交付 文件夹"],
    ]);
    await app.rightClick(link("远程文件"));
    expect(app.menu()?.map(item => item.label)).toEqual(["打开链接", "复制链接地址"]);
    await app.rightClick(link("网页"));
    expect(app.menu()?.map(item => item.label)).toEqual(["打开链接", "复制链接地址"]);
    await app.chooseMenuItem("打开链接");
    expect(app.openedUrls()).toEqual(["https://example.invalid/report:12#p"]);
  });
}

test("fitMarkdownImageBox and normalizeImageBlocks keep aspect ratio and stack consecutive image lines", () => {
  expect(fitMarkdownImageBox({ width: 1360, height: 860 }, {}, 560, 360)).toEqual({ width: 560, height: 354 });
  expect(fitMarkdownImageBox({ width: 400, height: 800 }, {}, 560, 360)).toEqual({ width: 180, height: 360 });
  expect(fitMarkdownImageBox({ width: 120, height: 80 }, {}, 560, 360)).toEqual({ width: 120, height: 80 });
  expect(fitMarkdownImageBox(null, {}, 300, 360)).toEqual({ width: 300, height: 200 });

  const doc = prepareMarkdown("![图一](screenshots/a.png)\n![图二](screenshots/b.png)");
  expect(doc.markdown).toBeNull();
  expect(doc.document?.blocks[0]).toMatchObject({
    type: "paragraph",
    content: [
      { type: "image", src: "screenshots/a.png", alt: "图一" },
      { type: "image", src: "screenshots/b.png", alt: "图二" },
    ],
  });
  const unchanged = normalizeImageBlocks([{ type: "paragraph", content: [{ type: "text", text: "说明" }, { type: "image", src: "a.png" }] }]);
  expect(unchanged.changed).toBe(false);
});

test("prepareMarkdown and normalizeImageBlocks split standalone image lines out of mixed paragraphs into block image columns", () => {
  const mixed = prepareMarkdown("对比截图如下：\n![图一](screenshots/a.png)\n![图二](screenshots/b.png)");
  expect(mixed.markdown).toBeNull();
  expect(mixed.document?.blocks).toEqual([
    { type: "paragraph", content: [{ type: "text", text: "对比截图如下：" }] },
    {
      type: "paragraph",
      content: [
        { type: "image", src: "screenshots/a.png", alt: "图一" },
        { type: "image", src: "screenshots/b.png", alt: "图二" },
      ],
    },
  ]);

  const alternating = prepareMarkdown("改前：\n![改前](screenshots/before.png)\n改后：\n![改后](screenshots/after.png)\n结论第一行\n结论第二行");
  expect(alternating.markdown).toBeNull();
  expect(alternating.document?.blocks).toEqual([
    { type: "paragraph", content: [{ type: "text", text: "改前：" }] },
    { type: "paragraph", content: [{ type: "image", src: "screenshots/before.png", alt: "改前" }] },
    { type: "paragraph", content: [{ type: "text", text: "改后：" }] },
    { type: "paragraph", content: [{ type: "image", src: "screenshots/after.png", alt: "改后" }] },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "结论第一行" },
        { type: "break" },
        { type: "text", text: "结论第二行" },
      ],
    },
  ]);

  const nested = prepareMarkdown("- 改前：\n  ![改前](screenshots/before.png)\n\n> 说明：\n> [![链接图](screenshots/link.png)](https://example.com)");
  expect(nested.markdown).toBeNull();
  expect(nested.document?.blocks[0]).toMatchObject({
    type: "list",
    items: [
      {
        children: [
          { type: "paragraph", content: [{ type: "text", text: "改前：" }] },
          { type: "paragraph", content: [{ type: "image", src: "screenshots/before.png", alt: "改前" }] },
        ],
      },
    ],
  });
  expect(nested.document?.blocks[1]).toMatchObject({
    type: "blockquote",
    children: [
      { type: "paragraph", content: [{ type: "text", text: "说明：" }] },
      {
        type: "paragraph",
        content: [{ type: "link", url: "https://example.com", content: [{ type: "image", src: "screenshots/link.png", alt: "链接图" }] }],
      },
    ],
  });

  const sameLineInline = prepareMarkdown("看图 ![图标](screenshots/icon.png) 继续说明");
  expect(sameLineInline.document).toBeNull();
  expect(sameLineInline.markdown).toBe("看图 ![图标](screenshots/icon.png) 继续说明");
});

test("renders chat inline Markdown images via preview.resolve, keeps them stable across snapshots, and isolates failures with retry", async () => {
  const okPath = "/tmp/deepbot-project/screenshots/two-platform-before-after.png";
  const retryPath = "/tmp/deepbot-project/screenshots/retry-once.png";
  const [okKey, retryKey] = await Promise.all([previewImageKey(okPath), previewImageKey(retryPath)]);

  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    host: {
      params: {
        inlineImages: {
          [okKey]: { name: "two-platform-before-after.png" },
          [retryKey]: { failOnce: true, error: "图片暂时不可用" },
        },
      },
    },
  });
  await app.waitFor("id:message-m1");

  const body = [
    "交付完成，下面直接看对比图：",
    `![Android 与 macOS 图标前后对照](${okPath})`,
    `![待重试图片](${retryPath})`,
    "![网页配图](https://example.com/chart.png)",
    "![危险地址](javascript:alert(1))",
  ].join("\n\n");

  const msg = {
    id: "inline-chat-1",
    threadId: "dm:xiaocai",
    author: { kind: "bot" as const, id: "xiaocai" },
    kind: "text" as const,
    text: body,
    createdAt: 20,
    requestId: "req-inline-chat-1",
  };
  await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: false, messages: [msg] });

  await app.waitFor("id:message-markdown-inline-chat-1 >> label:Android 与 macOS 图标前后对照");
  await app.waitFor("id:message-markdown-inline-chat-1 >> text:待重试图片：图片暂时不可用");
  await app.waitFor("id:message-markdown-inline-chat-1 >> text:危险地址：不支持此图片地址协议");
  await app.waitFor("id:message-markdown-inline-chat-1 >> label:网页配图");
  expect(app.shows("id:message-markdown-inline-chat-1 >> text:交付完成，下面直接看对比图：")).toBe(true);

  const countResolves = () => (JSON.parse(app.storage().commands ?? "[]") as { type: string; ref?: PreviewRef }[])
    .filter((c) => c.type === "preview.resolve" && c.ref?.source.kind === "messageImage").length;
  const beforeRefresh = countResolves();
  expect(beforeRefresh).toBe(2);

  // Cloned snapshot refresh must not re-fetch already-mounted inline images.
  await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: false, messages: [{ ...msg }] });
  await app.wait(100);
  expect(countResolves()).toBe(beforeRefresh);

  // Clicking retry on the failed image reloads it without opening the modal, while clicking the loaded image opens FileViewer.
  await app.press("id:message-markdown-inline-chat-1 >> id:markdown-image-retry");
  await app.waitFor("id:message-markdown-inline-chat-1 >> label:待重试图片");
  expect(app.shows("id:library-preview")).toBe(false);

  await app.press("id:message-markdown-inline-chat-1 >> label:Android 与 macOS 图标前后对照");
  await app.waitFor("id:library-preview");
  await app.waitFor("id:library-preview-image");
  await app.press("id:library-preview >> label:关闭");
  await app.waitFor("id:library-preview", { state: "gone" });
});

test("right-click download supports local and remote file/folder links on desktop platforms including Mac-to-Linux", async () => {
  const localZip = "/tmp/deepbot-project/archive.zip";
  const localDir = "/tmp/deepbot-project/dist";
  const remoteFile = "/srv/builds/release-notes.zip";
  const remoteDir = "/srv/builds/dist";
  const [localZipKey, localDirKey, remoteFileKey, remoteDirKey] = await Promise.all([
    previewLinkKey(localZip),
    previewLinkKey(localDir),
    previewLinkKey(remoteFile),
    previewLinkKey(remoteDir),
  ]);

  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    platform: "macos",
    host: {
      params: {
        multiMachine: true,
        pickedSaveFile: { auto: true },
        fileInspects: {
          [localZipKey]: {
            name: "archive.zip",
            downloadName: "archive.zip",
            entryType: "file",
            mime: "application/zip",
            bytes: 2048,
            downloadable: true,
          },
          [localDirKey]: {
            name: "dist",
            downloadName: "dist.zip",
            entryType: "directory",
            mime: "application/zip",
            bytes: 4096,
            fileCount: 3,
            downloadable: true,
          },
          [remoteFileKey]: {
            name: "release-notes.zip",
            downloadName: "release-notes.zip",
            entryType: "file",
            mime: "application/zip",
            bytes: 1024,
            downloadable: true,
          },
          [remoteDirKey]: {
            name: "dist",
            downloadName: "dist.zip",
            entryType: "directory",
            mime: "application/zip",
            bytes: 8192,
            fileCount: 5,
            downloadable: true,
          },
        },
        fileDownloads: {
          default: { progress: true },
        },
      },
    },
  });
  await app.waitFor("id:message-m1");

  // Local Bot: file + folder download via context menu.
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [{
      id: "dl-local",
      threadId: "dm:xiaocai",
      author: { kind: "bot", id: "xiaocai" },
      kind: "text",
      text: `本地产物：[归档包](file://${localZip}) 与 [构建目录](file://${localDir})`,
      createdAt: 100,
      requestId: "req-dl-local",
    }],
  });
  await app.waitFor("id:message-markdown-dl-local >> text:归档包");
  await app.rightClick("id:message-markdown-dl-local >> text:归档包");
  expect(app.menu()?.map(item => item.label)).toEqual(["打开链接", "复制链接地址", "使用默认应用打开", "在访达中显示", "下载到本地"]);
  await app.chooseMenuItem("下载到本地");
  await app.waitFor("id:feedback-success >> text:/已保存到 \\/tmp\\/saved\\/archive\\.zip/");

  await app.rightClick("id:message-markdown-dl-local >> text:构建目录");
  await app.chooseMenuItem("下载到本地");
  await app.waitFor("id:feedback-success >> text:/已保存到 \\/tmp\\/saved\\/dist\\.zip/");

  // Remote Linux Bot viewed from macOS: file + folder download via context menu.
  await app.press("id:sidebar-column >> text:远端助手 B");
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:remote-b",
    typing: false,
    messages: [{
      id: "dl-remote",
      threadId: "dm:remote-b",
      author: { kind: "bot", id: "remote-b" },
      kind: "text",
      text: `远端 Linux 交付：[发布包](file://${remoteFile}) 与 [远端目录](file://${remoteDir})`,
      createdAt: 101,
      requestId: "req-dl-remote",
    }],
  });
  await app.waitFor("id:message-markdown-dl-remote >> text:发布包");
  await app.rightClick("id:message-markdown-dl-remote >> text:发布包");
  expect(app.menu()?.map(item => item.label)).toEqual(["打开链接", "复制链接地址", "在访达中显示", "下载到本地"]);
  await app.chooseMenuItem("下载到本地");
  await app.waitFor("id:feedback-success >> text:/已保存到 \\/tmp\\/saved\\/release-notes\\.zip/");

  await app.rightClick("id:message-markdown-dl-remote >> text:远端目录");
  await app.chooseMenuItem("下载到本地");
  await app.waitFor("id:feedback-success >> text:/已保存到 \\/tmp\\/saved\\/dist\\.zip/");

  const saveCalls = JSON.parse(app.storage().saveFileCalls ?? "[]") as { title?: string; defaultName?: string }[];
  expect(saveCalls).toEqual([
    { title: "下载到本地", defaultName: "archive.zip" },
    { title: "保存文件夹压缩包", defaultName: "dist.zip" },
    { title: "下载到本地", defaultName: "release-notes.zip" },
    { title: "保存文件夹压缩包", defaultName: "dist.zip" },
  ]);

  const commands = JSON.parse(app.storage().commands ?? "[]") as {
    type: string;
    ref?: PreviewRef;
    destinationPath?: string;
  }[];
  expect(commands.filter(c => c.type === "file.inspect").map(c => ({
    botId: c.ref?.botId,
    ownerHostId: c.ref?.ownerHostId,
    ownerEpoch: c.ref?.ownerEpoch,
    source: c.ref?.source,
  }))).toEqual([
    { botId: "xiaocai", ownerHostId: "host-local", ownerEpoch: 0, source: { kind: "messageLink", messageId: "dl-local", linkKey: localZipKey } },
    { botId: "xiaocai", ownerHostId: "host-local", ownerEpoch: 0, source: { kind: "messageLink", messageId: "dl-local", linkKey: localDirKey } },
    { botId: "remote-b", ownerHostId: "host-b", ownerEpoch: 2, source: { kind: "messageLink", messageId: "dl-remote", linkKey: remoteFileKey } },
    { botId: "remote-b", ownerHostId: "host-b", ownerEpoch: 2, source: { kind: "messageLink", messageId: "dl-remote", linkKey: remoteDirKey } },
  ]);
  expect(commands.filter(c => c.type === "file.download").map(c => ({
    botId: c.ref?.botId,
    ownerHostId: c.ref?.ownerHostId,
    destinationPath: c.destinationPath,
  }))).toEqual([
    { botId: "xiaocai", ownerHostId: "host-local", destinationPath: "/tmp/saved/archive.zip" },
    { botId: "xiaocai", ownerHostId: "host-local", destinationPath: "/tmp/saved/dist.zip" },
    { botId: "remote-b", ownerHostId: "host-b", destinationPath: "/tmp/saved/release-notes.zip" },
    { botId: "remote-b", ownerHostId: "host-b", destinationPath: "/tmp/saved/dist.zip" },
  ]);
});

test("cancelling save dialog skips file.download and blocked or denied inspects do not open save dialog", async () => {
  const cancelPath = "/tmp/deepbot-project/cancel-me.zip";
  const blockedDir = "/tmp/deepbot-project/huge-dir";
  const deniedFile = "/etc/passwd";
  const [cancelKey, blockedKey, deniedKey] = await Promise.all([
    previewLinkKey(cancelPath),
    previewLinkKey(blockedDir),
    previewLinkKey(deniedFile),
  ]);

  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    platform: "windows",
    host: {
      params: {
        pickedSaveFile: null,
        fileInspects: {
          [cancelKey]: {
            name: "cancel-me.zip",
            downloadName: "cancel-me.zip",
            entryType: "file",
            mime: "application/zip",
            bytes: 512,
            downloadable: true,
          },
          [blockedKey]: {
            name: "huge-dir",
            downloadName: "huge-dir.zip",
            entryType: "directory",
            mime: "application/zip",
            bytes: 200_000_000,
            fileCount: 2500,
            downloadable: false,
            downloadBlockedReason: "目录文件数超过 2000 个上限，暂不支持打包下载",
          },
          [deniedKey]: {
            error: "路径不在允许的目录内",
          },
        },
      },
    },
  });
  await app.waitFor("id:message-m1");
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [{
      id: "dl-guards",
      threadId: "dm:xiaocai",
      author: { kind: "bot", id: "xiaocai" },
      kind: "text",
      text: `[可取消](file://${cancelPath}) · [超限目录](file://${blockedDir}) · [越权路径](file://${deniedFile})`,
      createdAt: 100,
      requestId: "req-dl-guards",
    }],
  });

  // Windows omits revealLabel while still offering 使用默认应用打开 and 下载到本地.
  await app.waitFor("id:message-markdown-dl-guards >> text:可取消");
  await app.rightClick("id:message-markdown-dl-guards >> text:可取消");
  expect(app.menu()?.map(item => item.label)).toEqual(["打开链接", "复制链接地址", "使用默认应用打开", "下载到本地"]);
  await app.chooseMenuItem("下载到本地");
  await app.waitUntil(() => (JSON.parse(app.storage().saveFileCalls ?? "[]") as unknown[]).length === 1);
  expect(app.shows("id:feedback-error")).toBe(false);

  // Blocked inspect does not open save dialog and displays blocked reason.
  await app.rightClick("id:message-markdown-dl-guards >> text:超限目录");
  await app.chooseMenuItem("下载到本地");
  await app.waitFor("id:feedback-error >> text:/目录文件数超过 2000 个上限/");

  // Allowlist rejection error does not open save dialog and displays error.
  await app.rightClick("id:message-markdown-dl-guards >> text:越权路径");
  await app.chooseMenuItem("下载到本地");
  await app.waitFor("id:feedback-error >> text:/路径不在允许的目录内/");

  const saveCalls = JSON.parse(app.storage().saveFileCalls ?? "[]") as unknown[];
  expect(saveCalls).toHaveLength(1);
  const commands = JSON.parse(app.storage().commands ?? "[]") as { type: string }[];
  expect(commands.filter(c => c.type === "file.inspect")).toHaveLength(3);
  expect(commands.some(c => c.type === "file.download")).toBe(false);
});

test("remote unpreviewable file or folder shows download button in FileViewer error view and downloads on press", async () => {
  const remoteApk = "/srv/releases/app-release.apk";
  const remoteFolder = "/srv/releases/bundle";
  const [apkKey, folderKey] = await Promise.all([previewLinkKey(remoteApk), previewLinkKey(remoteFolder)]);

  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    platform: "macos",
    host: {
      params: {
        multiMachine: true,
        pickedSaveFile: "/tmp/saved/app-release.apk",
        previewFiles: {
          [apkKey]: { error: "不支持此文件格式" },
          [folderKey]: { error: "只能读取普通文件" },
        },
        fileInspects: {
          [apkKey]: {
            name: "app-release.apk",
            downloadName: "app-release.apk",
            entryType: "file",
            mime: "application/vnd.android.package-archive",
            bytes: 4096,
            downloadable: true,
          },
          [folderKey]: {
            name: "bundle",
            downloadName: "bundle.zip",
            entryType: "directory",
            mime: "application/zip",
            bytes: 8192,
            fileCount: 4,
            downloadable: true,
          },
        },
      },
    },
  });
  await app.waitFor("id:sidebar-column >> text:远端助手 B");
  await app.press("id:sidebar-column >> text:远端助手 B");
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:remote-b",
    typing: false,
    messages: [{
      id: "remote-err-links",
      threadId: "dm:remote-b",
      author: { kind: "bot", id: "remote-b" },
      kind: "text",
      text: `安装包 [app-release.apk](file://${remoteApk}) 与目录 [bundle](file://${remoteFolder})`,
      createdAt: 102,
      requestId: "req-remote-err",
    }],
  });

  await app.waitFor("id:message-markdown-remote-err-links >> text:app-release.apk");
  await app.press("id:message-markdown-remote-err-links >> text:app-release.apk");
  await app.waitFor("id:preview-error >> text:不支持此文件格式");
  await app.waitFor("id:preview-error >> id:preview-download");
  await app.press("id:preview-error >> id:preview-download");
  await app.waitFor("id:feedback-success >> text:/已保存到 \\/tmp\\/saved\\/app-release\\.apk/");
  await app.press("id:library-preview >> label:关闭");
  await app.waitFor("id:library-preview", { state: "gone" });

  await app.host.send("set-picked-save-file", "/tmp/saved/bundle.zip");
  await app.press("id:message-markdown-remote-err-links >> text:bundle");
  await app.waitFor("id:preview-error >> text:只能读取普通文件");
  await app.waitFor("id:preview-error >> id:preview-download");
  await app.press("id:preview-error >> id:preview-download");
  await app.waitFor("id:feedback-success >> text:/已保存到 \\/tmp\\/saved\\/bundle\\.zip/");
  await app.press("id:library-preview >> label:关闭");
  await app.waitFor("id:library-preview", { state: "gone" });

  const commands = JSON.parse(app.storage().commands ?? "[]") as { type: string; destinationPath?: string }[];
  expect(commands.filter(c => c.type === "file.download").map(c => c.destinationPath)).toEqual([
    "/tmp/saved/app-release.apk",
    "/tmp/saved/bundle.zip",
  ]);
});

test("markdown image natural size cache remembers decoded sizes and evicts oldest entries", () => {
  clearMarkdownImageSizeCache();
  rememberMarkdownImageSize("scope::a.png", { width: 360, height: 720 });
  rememberMarkdownImageSize("scope::invalid.png", { width: 0, height: 100 });
  expect(getCachedMarkdownImageSize("scope::a.png")).toEqual({ width: 360, height: 720 });
  expect(getCachedMarkdownImageSize("scope::invalid.png")).toBeNull();
  for (let i = 0; i < 520; i++) {
    rememberMarkdownImageSize(`scope::img-${i}.png`, { width: 400, height: 300 + i });
  }
  expect(getCachedMarkdownImageSize("scope::a.png")).toBeNull();
  expect(getCachedMarkdownImageSize("scope::img-519.png")).toEqual({ width: 400, height: 819 });
  clearMarkdownImageSizeCache();
});

test("markdown image result cache hits, refreshes LRU, enforces item and byte bounds, and supports prefix eviction", () => {
  clearMarkdownImageCache();
  const makeImage = (content: string) => ({
    meta: { name: "shot.png", kind: "image" as const, mime: "image/png", bytes: content.length, originalBytes: content.length, truncated: false, version: "v1" },
    content,
  });

  // 1. Basic hit, LRU touch, and explicit eviction.
  const first = makeImage("file:///tmp/first.png");
  const second = makeImage("file:///tmp/second.png");
  rememberMarkdownImage("h1:b1:0:message:m1::first.png", first);
  rememberMarkdownImage("h1:b1:0:message:m1::second.png", second);
  expect(getCachedMarkdownImage("h1:b1:0:message:m1::first.png")).toEqual(first);
  evictMarkdownImage("h1:b1:0:message:m1::second.png");
  expect(getCachedMarkdownImage("h1:b1:0:message:m1::second.png")).toBeNull();

  // 2. Prefix eviction clears only matching bot scope.
  rememberMarkdownImage("h2:guest:0:message:m2::g.png", makeImage("data:image/png;base64,AAAA"));
  evictMarkdownImagesByScopePrefix("h2:guest:");
  expect(getCachedMarkdownImage("h2:guest:0:message:m2::g.png")).toBeNull();
  expect(getCachedMarkdownImage("h1:b1:0:message:m1::first.png")).toEqual(first);

  // 3. Item cap (256) evicts oldest while keeping touched entry.
  clearMarkdownImageCache();
  rememberMarkdownImage("scope::keep.png", first);
  for (let i = 0; i < 255; i++) {
    rememberMarkdownImage(`scope::item-${i}.png`, makeImage(`file:///tmp/item-${i}.png`));
  }
  // Touch keep.png so item-0.png becomes oldest.
  expect(getCachedMarkdownImage("scope::keep.png")).toEqual(first);
  rememberMarkdownImage("scope::overflow.png", makeImage("file:///tmp/overflow.png"));
  expect(getCachedMarkdownImage("scope::keep.png")).toEqual(first);
  expect(getCachedMarkdownImage("scope::item-0.png")).toBeNull();

  // 4. Byte budget (24 MiB) evicts old large data URIs and ignores single entries larger than the budget.
  clearMarkdownImageCache();
  const chunk9M = "data:image/png;base64," + "A".repeat(9 * 1024 * 1024);
  rememberMarkdownImage("scope::big-1.png", makeImage(chunk9M));
  rememberMarkdownImage("scope::big-2.png", makeImage(chunk9M));
  expect(getCachedMarkdownImage("scope::big-1.png")).not.toBeNull();
  // Adding a 3rd 9 MiB entry (27 MiB > 24 MiB) must evict big-2 (oldest since big-1 was touched).
  rememberMarkdownImage("scope::big-3.png", makeImage(chunk9M));
  expect(getCachedMarkdownImage("scope::big-2.png")).toBeNull();
  expect(getCachedMarkdownImage("scope::big-1.png")).not.toBeNull();
  expect(getCachedMarkdownImage("scope::big-3.png")).not.toBeNull();
  // Oversized single entry (> 24 MiB) is ignored without flushing existing entries.
  const chunk25M = "data:image/png;base64," + "B".repeat(25 * 1024 * 1024);
  rememberMarkdownImage("scope::huge.png", makeImage(chunk25M));
  expect(getCachedMarkdownImage("scope::huge.png")).toBeNull();
  expect(getCachedMarkdownImage("scope::big-1.png")).not.toBeNull();
  clearMarkdownImageCache();
});

test("switching away from a bot and returning reuses cached local file:// Markdown images while re-fetching remote ephemeral file:// previews", async () => {
  clearMarkdownImageCache();
  clearMarkdownImageSizeCache();
  const localShotPath = "/tmp/deepbot-cache-reuse/local-shot.png";
  const remoteShotPath = "/srv/remote-cache-reuse/remote-shot.png";
  const [localShotKey, remoteShotKey] = await Promise.all([
    previewImageKey(localShotPath),
    previewImageKey(remoteShotPath),
  ]);

  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    platform: "linux",
    host: {
      params: {
        multiMachine: true,
        inlineImages: {
          [localShotKey]: { content: `file://${localShotPath}`, name: "local-shot.png" },
          [remoteShotKey]: { content: "file:///tmp/cache/file-previews/ephemeral-remote.img", name: "remote-shot.png" },
        },
        messages: [
          {
            id: "local-cache-msg",
            threadId: "dm:xiaocai",
            author: { kind: "bot", id: "xiaocai" },
            kind: "text",
            text: `本地复用截图\n\n![本地缓存图](${localShotPath})`,
            createdAt: 100,
            requestId: "req-cache-local",
          },
          {
            id: "remote-cache-msg",
            threadId: "dm:remote-b",
            author: { kind: "bot", id: "remote-b" },
            kind: "text",
            text: `远端临时预览\n\n![远端图](${remoteShotPath})`,
            createdAt: 101,
            requestId: "req-cache-remote",
          },
        ],
      },
    },
  });

  // 1. Local bot loads once and caches persistent file:// URL.
  await app.waitFor("id:message-markdown-local-cache-msg >> id:markdown-image-img");
  const countResolves = (messageId: string) => {
    const commands = JSON.parse(app.storage().commands ?? "[]") as { type: string; ref?: { source?: { kind?: string; messageId?: string } } }[];
    return commands.filter((c) => c.type === "preview.resolve" && c.ref?.source?.kind === "messageImage" && c.ref.source.messageId === messageId).length;
  };
  expect(countResolves("local-cache-msg")).toBe(1);

  // 2. Switch to remote bot: remote ephemeral file:// loads once.
  await app.press("id:sidebar-column >> text:远端助手 B");
  await app.waitFor("id:bot-pill >> text:远端助手 B");
  await app.waitFor("id:message-markdown-remote-cache-msg >> id:markdown-image-img");
  expect(countResolves("remote-cache-msg")).toBe(1);

  // 3. Switch back to local bot: hits cache immediately without a second preview.resolve.
  await app.press("id:sidebar-column >> text:小菜");
  await app.waitFor("id:bot-pill >> text:小菜");
  await app.waitFor("id:message-markdown-local-cache-msg >> id:markdown-image-img");
  expect(app.shows("id:message-markdown-local-cache-msg >> id:markdown-image-loading")).toBe(false);
  expect(countResolves("local-cache-msg")).toBe(1);

  // 4. Switch back to remote bot: ephemeral file:// is NOT cached across unmount, so it re-resolves cleanly.
  await app.press("id:sidebar-column >> text:远端助手 B");
  await app.waitFor("id:bot-pill >> text:远端助手 B");
  await app.waitFor("id:message-markdown-remote-cache-msg >> id:markdown-image-img");
  expect(countResolves("remote-cache-msg")).toBe(2);
});
