import { expect, open, test } from "nsh/test";
import type { PreviewState } from "../../../packages/agent/src/protocol";
import {
  createHerdrMarkdownImageSource,
  resolveHerdrMarkdownImageRequest,
} from "../ui/features/herdr/herdr-markdown-images";

const BRIDGE = { url: "http://127.0.0.1:43123", token: "tok-123" };

test("resolveHerdrMarkdownImageRequest resolves absolute, relative, home, query-tagged, and bridge image paths", () => {
  const abs = resolveHerdrMarkdownImageRequest("/var/tmp/verify/shot.png", {
    bridge: BRIDGE,
    cwd: "/home/dev/proj",
    home: "/home/dev",
  });
  expect(abs).toEqual({
    ok: true,
    fetchUrl: "http://127.0.0.1:43123/api/herdr/file?path=%2Fvar%2Ftmp%2Fverify%2Fshot.png",
    imageUrl: "http://127.0.0.1:43123/api/herdr/file?path=%2Fvar%2Ftmp%2Fverify%2Fshot.png&token=tok-123",
    name: "shot.png",
  });

  const rel = resolveHerdrMarkdownImageRequest("./shots/../shots/rel-card.png?v=2", {
    bridge: BRIDGE,
    cwd: "/home/dev/proj",
    home: "/home/dev",
  });
  expect(rel).toEqual({
    ok: true,
    fetchUrl: "http://127.0.0.1:43123/api/herdr/file?path=%2Fhome%2Fdev%2Fproj%2Fshots%2Frel-card.png",
    imageUrl: "http://127.0.0.1:43123/api/herdr/file?path=%2Fhome%2Fdev%2Fproj%2Fshots%2Frel-card.png&token=tok-123",
    name: "rel-card.png",
  });

  const tilde = resolveHerdrMarkdownImageRequest("~/Desktop/demo.webp#dark", {
    bridge: BRIDGE,
    cwd: "/home/dev/proj",
    home: "/home/dev",
  });
  expect(tilde).toEqual({
    ok: true,
    fetchUrl: "http://127.0.0.1:43123/api/herdr/file?path=%2Fhome%2Fdev%2FDesktop%2Fdemo.webp",
    imageUrl: "http://127.0.0.1:43123/api/herdr/file?path=%2Fhome%2Fdev%2FDesktop%2Fdemo.webp&token=tok-123",
    name: "demo.webp",
  });

  const apiImg = resolveHerdrMarkdownImageRequest("/api/herdr/image/abc.png", {
    bridge: BRIDGE,
    cwd: "/home/dev/proj",
  });
  expect(apiImg).toEqual({
    ok: true,
    fetchUrl: "http://127.0.0.1:43123/api/herdr/image/abc.png",
    imageUrl: "http://127.0.0.1:43123/api/herdr/image/abc.png?token=tok-123",
    name: "abc.png",
  });

  const noCwd = resolveHerdrMarkdownImageRequest("./rel.png", { bridge: BRIDGE });
  expect(noCwd.ok).toBe(false);

  const noBridge = resolveHerdrMarkdownImageRequest("/tmp/a.png", { bridge: null });
  expect(noBridge.ok).toBe(false);
});

test("createHerdrMarkdownImageSource probes via HEAD, falls back to data URI, and maps HTTP errors", async () => {
  const requests: { url: string; method: string; auth: string | undefined }[] = [];
  const fakeBytes = new Uint8Array([137, 80, 78, 71]);
  const source = createHerdrMarkdownImageSource(
    { bridge: BRIDGE, cwd: "/home/dev/proj", home: "/home/dev" },
    async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({ url: input, method: init?.method ?? "GET", auth: headers.authorization });
      if (input.includes("missing.png")) {
        return new Response(null, { status: 404 });
      }
      if (input.includes("forbidden.png")) {
        return new Response(null, { status: 403 });
      }
      if (input.includes("not-image.png")) {
        return new Response("hi", { status: 200, headers: { "content-type": "text/plain" } });
      }
      return new Response(init?.method === "HEAD" ? null : fakeBytes, {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(fakeBytes.byteLength) },
      });
    },
  );

  const runLoad = (path: string, delivery?: "file" | "data") =>
    new Promise<PreviewState>((resolve) => {
      source.load("k", (next) => resolve(next), { path, ...(delivery ? { delivery } : {}) });
    });

  const headState = await runLoad("./shots/ok.png");
  expect(headState.status).toBe("ready");
  if (headState.status === "ready") {
    expect(headState.file.content).toBe(
      "http://127.0.0.1:43123/api/herdr/file?path=%2Fhome%2Fdev%2Fproj%2Fshots%2Fok.png&token=tok-123",
    );
    expect(headState.file.meta.name).toBe("ok.png");
    expect(headState.file.meta.mime).toBe("image/png");
  }
  expect(requests[0]).toEqual({
    url: "http://127.0.0.1:43123/api/herdr/file?path=%2Fhome%2Fdev%2Fproj%2Fshots%2Fok.png",
    method: "HEAD",
    auth: "Bearer tok-123",
  });

  const dataState = await runLoad("./shots/ok.png", "data");
  expect(dataState.status).toBe("ready");
  if (dataState.status === "ready") {
    expect(dataState.file.content).toBe("data:image/png;base64,iVBORw==");
  }
  expect(requests[1]?.method).toBe("GET");

  const missingState = await runLoad("./shots/missing.png");
  expect(missingState).toEqual({ status: "error", message: "找不到图片文件" });

  const forbiddenState = await runLoad("/etc/forbidden.png");
  expect(forbiddenState).toEqual({ status: "error", message: "不支持此图片格式或路径受限" });

  const notImageState = await runLoad("./shots/not-image.png");
  expect(notImageState).toEqual({ status: "error", message: "目标不是支持的图片格式" });
});

test("MarkdownText with Herdr image source renders local, relative, and file:// images without error box", async () => {
  const app = await open("../HerdrMarkdownImageFixture.tsx", { width: 960, height: 1200, platform: "linux" });
  await app.waitFor("id:herdr-md-fixture >> label:绝对路径截图");
  await app.waitFor("id:herdr-md-fixture >> label:相对路径示意图");
  await app.waitFor("id:herdr-md-fixture >> label:file协议截图");
  await app.waitFor("id:herdr-md-fixture >> text:缺失图片：找不到图片文件");

  const allTexts = app.texts();
  expect(allTexts.some((t) => t.includes("无法加载内嵌图片"))).toBe(false);
  expect(allTexts.some((t) => t.includes("Herdr 正文排版保持正常"))).toBe(true);
  expect(allTexts.some((t) => t.includes("const ready = true;"))).toBe(true);
});
