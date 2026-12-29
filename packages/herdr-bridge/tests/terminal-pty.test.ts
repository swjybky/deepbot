import assert from "node:assert/strict";
import { on, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { buildSync } from "esbuild";
import { WebSocket, WebSocketServer } from "ws";

// Bundle the same TS sources as the bridge. The vendored Core client uses
// parameter properties and extensionless imports that node --test cannot strip.
const source = buildSync({
  stdin: {
    contents: `export { HerdrCoreClient, encodeFrame, decodeFrames } from "./alma/electron/herdr/core-client";
               export { handleTerminalPty } from "./terminal-pty";`,
    resolveDir: path.resolve(import.meta.dirname, "../src"),
  },
  bundle: true, write: false, platform: "node", format: "esm",
}).outputFiles[0]!.contents;
const { HerdrCoreClient, encodeFrame, decodeFrames, handleTerminalPty } =
  await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

test("Core frame header is LE and partial and adjacent frames preserve raw payloads", () => {
  const first = encodeFrame(0x1234, 1, Buffer.from([0, 255]));
  assert.deepEqual([...first], [52, 18, 0, 0, 1, 2, 0, 0, 0, 0, 255]);
  const bytes = Buffer.concat([first, encodeFrame(3, 2, Buffer.alloc(0))]);
  for (let cut = 0; cut <= bytes.length; cut++) {
    const left = decodeFrames(bytes.subarray(0, cut));
    const right = decodeFrames(Buffer.concat([left.rest, bytes.subarray(cut)]));
    assert.deepEqual([...left.frames, ...right.frames], [
      { channel: 0x1234, type: 1, payload: Buffer.from([0, 255]) },
      { channel: 3, type: 2, payload: Buffer.alloc(0) },
    ]);
    assert.equal(right.rest.length, 0);
  }
});

async function fixture(t: TestContext, pane = "hc:remote/t42") {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pty-"));
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\" + path.basename(dir) : path.join(dir, "hc");
  const server = net.createServer();
  const connected = once(server, "connection");
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let ws: WebSocket | undefined;
  let viewers = 0;
  const view = () => {
    viewers++;
    return () => { viewers--; };
  };
  const service = { core: { client: new HerdrCoreClient(() => [socketPath]) }, viewing: view, viewingTerminal: view };
  t.after(async () => {
    ws?.terminate();
    for (const peer of wss.clients) peer.terminate();
    wss.close();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(socketPath);
  await Promise.all([once(server, "listening"), once(wss, "listening")]);
  wss.on("connection", peer => handleTerminalPty(peer, new URL(`http://localhost/?pane=${pane}&rows=30&cols=90`), service));
  ws = new WebSocket(`ws://127.0.0.1:${(wss.address() as net.AddressInfo).port}`);
  const messages = on(ws, "message", { signal: t.signal });
  const control = async () => {
    const { value: [payload, binary] } = await messages.next();
    assert.equal(binary, false);
    return JSON.parse(payload.toString()).type;
  };
  const core = async () => {
    const [socket] = await connected;
    t.after(() => socket.destroy());
    const chunks = on(socket, "data", { signal: t.signal });
    const read = async () => (await chunks.next()).value[0];
    let hello = "";
    while (!hello.includes("\n")) hello += await read();
    assert.equal(JSON.parse(hello).params.framed, true);
    let rest = Buffer.alloc(0);
    const queue: { channel: number; type: number; payload: Buffer }[] = [];
    const frame = async () => {
      while (!queue.length) {
        const decoded = decodeFrames(Buffer.concat([rest, await read()]));
        rest = decoded.rest;
        queue.push(...decoded.frames);
      }
      return queue.shift()!;
    };
    return { socket, frame };
  };
  return { ws, messages, core, control, viewers: () => viewers };
}

test("one duplex attach gates credit on xterm, merges output, resizes, and detaches", { timeout: 10_000 }, async t => {
  const { ws, messages, control, core, viewers } = await fixture(t);
  const { socket, frame } = await core();
  socket.write('{"result":{"framed":true}}\n');
  const request = await frame();
  assert.equal(request.channel, 0);
  assert.deepEqual(JSON.parse(request.payload.toString()), {
    jsonrpc: "2.0", id: 1, method: "terminal.attach",
    params: { terminal: "remote/t42", cols: 90, rows: 30, history: 10_000, observe: false },
  });
  const attach = encodeFrame(0, 0, Buffer.from('{"id":1,"result":{"channel":7}}'));
  socket.write(attach.subarray(0, 4));
  socket.write(Buffer.concat([attach.subarray(4), encodeFrame(7, 0, Buffer.from("首屏"))]));
  assert.equal(await control(), "ready");
  assert.equal(viewers(), 2);
  assert.deepEqual((await messages.next()).value, [Buffer.from("首屏"), true]);

  // Without an acknowledgement the next frame must be input, never a credit.
  const input = Buffer.from("中文\x1b[A\x03");
  ws.send(input);
  assert.deepEqual(await frame(), { channel: 7, type: 0, payload: input });
  ws.send(JSON.stringify({ type: "credit", bytes: 6 }));
  assert.deepEqual(await frame(), { channel: 7, type: 1, payload: Buffer.from([6, 0, 0, 0]) });
  ws.send(JSON.stringify({ type: "size", cols: 280, rows: 36 }));
  assert.deepEqual(await frame(), { channel: 7, type: 3, payload: Buffer.from([24, 1, 36, 0]) });

  const paste = Buffer.alloc(16_384);
  for (let i = 0; i < 64; i++) ws.send(Buffer.from(paste.fill(i)));
  for (let i = 0; i < 64; i++) {
    assert.deepEqual(await frame(), { channel: 7, type: 0, payload: paste.fill(i) });
  }

  const output = Buffer.from("\x1b[31m彩色🙂\x1b[0m\r\n".repeat(50_000));
  for (let offset = 0; offset < output.length; offset += 262_144) {
    const window = output.subarray(offset, offset + 262_144);
    const parts = [];
    for (let i = 0; i < window.length; i += 173) parts.push(encodeFrame(7, 0, window.subarray(i, i + 173)));
    socket.write(Buffer.concat(parts));
    const received = [];
    let size = 0;
    while (size < window.length) {
      const { value: [bytes, binary] } = await messages.next();
      assert.equal(binary, true);
      assert.ok(bytes.length <= 65_536);
      size += bytes.length;
      received.push(bytes);
    }
    assert.deepEqual(Buffer.concat(received), window);
    ws.send(JSON.stringify({ type: "credit", bytes: size }));
    const credit = await frame();
    assert.equal(credit.type, 1);
    assert.equal(credit.payload.readUInt32LE(0), size);
  }
  ws.close();
  assert.deepEqual(await frame(), { channel: 7, type: 2, payload: Buffer.alloc(0) });
  assert.equal(viewers(), 0);
});

test("a viewer cannot return more credit than it received", { timeout: 5000 }, async t => {
  const { ws, core, control } = await fixture(t);
  const { socket, frame } = await core();
  socket.write('{"result":{"framed":true}}\n');
  await frame();
  socket.write(encodeFrame(0, 0, Buffer.from('{"id":1,"result":{"channel":7}}')));
  assert.equal(await control(), "ready");
  ws.send(JSON.stringify({ type: "credit", bytes: 1 }));
  assert.equal((await once(ws, "close"))[0], 1008);
  assert.equal((await frame()).type, 2);
});

test("terminal exit flushes the last bytes before the closed notification", { timeout: 5000 }, async t => {
  const { core, control, messages } = await fixture(t);
  const { socket, frame } = await core();
  socket.write('{"result":{"framed":true}}\n');
  await frame();
  socket.write(Buffer.concat([
    encodeFrame(0, 0, Buffer.from('{"id":1,"result":{"channel":8}}')),
    encodeFrame(8, 0, Buffer.from("done")),
    encodeFrame(8, 2, Buffer.alloc(0)),
  ]));
  assert.equal(await control(), "ready");
  assert.deepEqual((await messages.next()).value, [Buffer.from("done"), true]);
  assert.equal(await control(), "closed");
});

test("fallback for legacy panes or a Core without framing", { timeout: 5000 }, async t => {
  const legacy = await fixture(t, "p2");
  assert.equal(await legacy.control(), "fallback");
  const oldCore = await fixture(t);
  const { socket } = await oldCore.core();
  socket.write('{"result":{"framed":false}}\n');
  assert.equal(await oldCore.control(), "fallback");
  assert.equal(oldCore.viewers(), 0);
});
