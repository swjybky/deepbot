import { expect, open, test } from "nsh/test";
import { fileMachine, readRemoteFile, remoteDirectories } from "../ui/features/herdr/dock/herdr-remote-files";
import { readFilePreview } from "../ui/features/herdr/dock/herdr-preview";
import { applyFileOperation } from "../ui/features/herdr/dock/herdr-file-client";
import { herdrBridge, herdrWorkspaces, parseHerdrSnapshot, selectedHerdrPaneId } from "../ui/state/herdr";
import {
  activeHerdrDockCwd, activeHerdrFilesCwd, activeHerdrMachineId, dispatchHerdrDockIntent, herdrDockFilesState,
} from "../ui/state/herdr-dock";

test("machine routing selects connection names, not core IDs, and isolates identical local and remote paths", () => {
  expect(fileMachine("hc:t1", undefined, "hc:ws", "self-id")).toBe("");
  expect(fileMachine("hc:lab/t8", undefined, "hc:ws", "permanent-remote-id")).toBe("lab");
  expect(fileMachine("p1", undefined, "ws", "lab")).toBe("lab");
  expect(fileMachine(undefined, "office", "ws")).toBe("office");
  expect(fileMachine(undefined, undefined, "hc:box/space")).toBe("box");
  herdrWorkspaces.set(parseHerdrSnapshot({
    workspaces: [{ workspace_id: "hc:mixed", folder: "/project" }],
    panes: [
      { pane_id: "hc:t7", machine_id: "self-id", workspace_id: "hc:mixed", cwd: "/project" },
      { pane_id: "hc:box/t7", machine_id: "remote-id", workspace_id: "hc:mixed", cwd: "/project" },
    ],
  }, []));
  selectedHerdrPaneId.set("hc:t7");
  expect(activeHerdrDockCwd()).toBe("/project");
  dispatchHerdrDockIntent({ kind: "openFile", path: "local.md" });
  selectedHerdrPaneId.set("hc:box/t7");
  expect(activeHerdrDockCwd()).toBe("");
  expect(activeHerdrFilesCwd()).toBe("/project");
  expect(activeHerdrMachineId()).toBe("box");
  expect(herdrDockFilesState().selectedPath).toBe(null);
  selectedHerdrPaneId.set("hc:t7");
  expect(herdrDockFilesState().selectedPath).toBe("local.md");
});

test("remote directories are loaded only under known expanded parents, with encoded parameters and no traversal", async () => {
  const urls: string[] = [];
  const load = remoteDirectories("my&box", "/src space/", false, async url => {
    urls.push(url);
    return { entries: [{ name: "lib", dir: true }, { name: ".git", dir: true }, { name: "..", dir: true }, { name: "/x", dir: false }] };
  });
  const root = await load(["..", "unknown", "lib/lib"]);
  expect(root.entries.map(e => e.path)).toEqual(["lib"]);
  await load(["lib"]);
  await load([]);
  await load(["lib"]);
  expect(urls).toEqual([
    "/api/herdr/machine/list?machine=my%26box&dir=%2Fsrc%20space%2F",
    "/api/herdr/machine/list?machine=my%26box&dir=%2Fsrc%20space%2Flib",
  ]);
});

test("remote tree hides writes and performs only lazy authenticated machine requests through file preview", async () => {
  const app = await open("./fixtures/herdr-remote-files.tsx", { width: 700, height: 600, platform: "linux" });
  await app.waitFor("id:herdr-file-row-src");
  await app.waitFor("text:requests 1");
  await app.waitFor("text:远端只读");
  for (const id of ["create", "mkdir", "expand", "root-menu", "project-search"]) expect(app.shows("id:herdr-files-" + id)).toBe(false);
  expect(app.shows("id:herdr-file-row-.hidden")).toBe(false);
  await app.press("id:herdr-file-row-src");
  await app.waitFor("id:herdr-file-row-src/测试 &.md");
  await app.waitFor("text:requests 2");
  await app.press("id:herdr-file-row-src/测试 &.md");
  await app.waitFor("id:herdr-doc-markdown >> text:远端预览");
  expect(app.shows("id:herdr-doc-edit")).toBe(false);
  expect(app.shows("id:herdr-files-menu")).toBe(false);
  await app.press("id:herdr-files-collapse");
  await app.waitUntil(() => !app.shows("id:herdr-file-row-src/测试 &.md"));
  await app.press("id:herdr-files-locate");
  await app.waitFor("id:herdr-file-row-src/测试 &.md");
  await app.waitFor("text:requests 3");
});

test("remote bytes distinguish raster previews, binaries and 8 MB read failures", async () => {
  const g = globalThis as unknown as { fetch: typeof fetch };
  const previous = g.fetch;
  try {
    const read = () => readRemoteFile({ url: "http://127.0.0.1", token: "fixture" }, "box", "/project", "x");
    g.fetch = async () => new Response(new Uint8Array([255, 216, 255, 0]));
    expect((await read()).dataUrl).toBe("data:image/jpeg;base64,/9j/AA==");
    g.fetch = async () => new Response(new Uint8Array([1, 0, 2]));
    expect((await read()).binary).toBe(true);
    g.fetch = async () => new Response("", { status: 413 });
    expect(await read().catch(err => err.message)).toBe("远端文件超过 8 MB，无法预览");
  } finally {
    g.fetch = previous;
  }
});

test("local reads preserve the preview limit and external identity, remote reads and writes cannot fall back to localhost", async () => {
  const g = globalThis as unknown as { fetch: typeof fetch };
  const previous = g.fetch;
  const calls: string[] = [];
  try {
    herdrWorkspaces.set(parseHerdrSnapshot({
      workspaces: [{ workspace_id: "hc:scope", folder: "/work" }],
      panes: [
        { pane_id: "hc:t3", workspace_id: "hc:scope", cwd: "/work" },
        { pane_id: "hc:remote/t3", workspace_id: "hc:scope", cwd: "/work" },
      ],
    }, []));
    selectedHerdrPaneId.set("hc:t3");
    const url = "http://127.0.0.1:41115";
    herdrBridge.set({ url, token: "fixture" });
    g.fetch = async input => {
      calls.push(String(input).slice(url.length));
      return new Response(JSON.stringify({ path: "note.md", size: 1, content: "x" }));
    };
    expect((await readFilePreview("note.md", true)).path).toBe("note.md");
    expect((await readFilePreview("/outside/note.md", true)).path).toBe("/outside/note.md");
    expect(await readFilePreview("other.md").catch(err => err.message)).toBe("文件不可用");
    selectedHerdrPaneId.set("hc:remote/t3");
    expect(await readFilePreview("note.md").catch(err => err.message)).toBe("远端文件不能在本机读取");
    expect(await applyFileOperation("/work", { kind: "create", path: "note.md" }).catch(err => err.message)).toBe("远端文件只读");
    expect(calls).toEqual([
      "/api/herdr/workspace/file?cwd=%2Fwork&path=note.md&maxBytes=5242880",
      "/api/herdr/workspace/file?cwd=%2Foutside%2F&path=note.md",
      "/api/herdr/workspace/file?cwd=%2Fwork&path=other.md",
    ]);
  } finally {
    g.fetch = previous;
    herdrBridge.set(null);
    herdrWorkspaces.set([]);
    selectedHerdrPaneId.set("");
  }
});
