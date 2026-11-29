import { expect, open, test, type StubRequest, type StubResponse } from "nsh/test";

const XIAOMI = "POST https://api.xiaomimimo.com/v1/chat/completions";
const ALIYUN = "POST https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";
const wav = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=";
const ok = (content: string, delay = 0): StubResponse => ({ body: { choices: [{ message: { role: "assistant", content } }] }, delay });

async function start(options: { stop?: { audio: string; durationMs: number }; startError?: string; network?: Record<string, StubResponse | ((r: StubRequest) => StubResponse)> } = {}) {
  const app = await open("../VoiceFixture.tsx", {
    network: options.network ?? {},
    host: { handlers: {
      "vault.read": "", "vault.write": true, "voice.cancel": true,
      "voice.start": () => { if (options.startError) throw new Error(options.startError); return true; },
      "voice.stop": options.stop ?? { audio: wav, durationMs: 1800 },
    } },
  });
  const calls = (name: string) => app.host.calls().filter(c => c.name === name).length;
  const shows = (text: string) => app.shows("text:" + text);
  return { app, calls, shows };
}

test("direct sending records, recognizes once at finish and sends through the chat's send", async () => {
  const requests: StubRequest[] = [];
  const { app, calls, shows } = await start({ network: { [XIAOMI]: r => { requests.push(r); return ok("帮我查一下天气"); } } });
  await app.press("direct-xiaomi");
  await app.press("start"); await app.press("start");
  expect(calls("voice.start")).toBe(1);
  expect(shows("phase:recording")).toBe(true);
  await app.host.send("voice.level", 0.5);
  expect(shows("levels:0,0.5")).toBe(true);
  await app.press("finish");
  await app.waitFor("text:sent:bot-a:帮我查一下天气");
  await app.press("finish");
  expect(requests).toHaveLength(1);
  expect(shows("phase:idle")).toBe(true);
  expect(shows("a:")).toBe(true);
  const r = requests[0]!, body = JSON.parse(r.body ?? "{}");
  expect(r.headers["api-key"]).toBe("test-key-xiaomi");
  expect(r.headers.authorization ?? r.headers.Authorization).toBeUndefined();
  expect(body).toMatchObject({ model: "mimo-v2.5-asr", stream: false, asr_options: { language: "auto" } });
  expect(body.messages[0].content[0].input_audio.data).toBe("data:audio/wav;base64," + wav);
});

test("confirm sending fills the draft after what the user typed, with a Bearer key and no send", async () => {
  const requests: StubRequest[] = [];
  const { app, shows } = await start({ network: { [ALIYUN]: r => { requests.push(r); return ok("明天八点提醒我"); } } });
  await app.press("confirm-aliyun"); await app.press("type-a");
  await app.press("start"); await app.press("finish");
  await app.waitFor("text:a:草稿明天八点提醒我");
  expect(shows("sent:")).toBe(true);
  expect(requests[0]!.headers.authorization ?? requests[0]!.headers.Authorization).toBe("Bearer test-key-aliyun");
  const body = JSON.parse(requests[0]!.body ?? "{}");
  expect(body.model).toBe("qwen3-asr-flash");
  expect(body.asr_options).toBeUndefined();
});

test("direct sending falls back to the draft when it already holds text or the chat cannot send", async () => {
  const { app, shows } = await start({ network: { [XIAOMI]: ok("你好") } });
  await app.press("direct-xiaomi"); await app.press("type-a");
  await app.press("start"); await app.press("finish");
  await app.waitFor("text:a:草稿你好");
  expect(shows("sent:")).toBe(true);
  expect(app.texts().join("\n")).toContain("info:已填入输入框，确认草稿后再发送");

  await app.press("show-b"); await app.press("blocked-send");
  await app.press("start"); await app.press("finish");
  await app.waitFor("text:b:你好");
  expect(shows("sent:")).toBe(true);
  expect(app.texts().join("\n")).toContain("info:暂时无法发送，识别结果已填入输入框");
});

test("cancel stops the recorder, and a cancelled recognition's late answer is dropped", async () => {
  const { app, calls, shows } = await start({ network: { [XIAOMI]: ok("不应出现", 400) } });
  await app.press("direct-xiaomi");
  await app.press("start"); await app.press("cancel");
  expect(calls("voice.cancel")).toBe(1);
  expect(calls("voice.stop")).toBe(0);
  expect(shows("phase:idle")).toBe(true);

  await app.press("start"); await app.press("finish");
  expect(shows("phase:recognizing")).toBe(true);
  await app.press("cancel");
  await app.wait(600);
  expect(shows("phase:idle")).toBe(true);
  expect(shows("sent:")).toBe(true);
  expect(shows("a:")).toBe(true);
  expect(app.texts().join("\n")).toContain("info:已取消");
});

test("a transcript returning after the user switched Bots fills the Bot it was spoken to and is never sent", async () => {
  const { app, shows } = await start({ network: { [XIAOMI]: ok("给小菜的话", 300) } });
  await app.press("direct-xiaomi");
  await app.press("start"); await app.press("finish");
  await app.press("show-b");
  await app.waitFor("text:a:给小菜的话");
  expect(shows("b:")).toBe(true);
  expect(shows("sent:")).toBe(true);
});

test("leaving the chat stops a recording, while a recognition under way still lands in its draft", async () => {
  const first = await start({ network: { [XIAOMI]: ok("离开前说的", 300) } });
  await first.app.press("direct-xiaomi");
  await first.app.press("start"); await first.app.press("finish");
  await first.app.press("leave");
  await first.app.waitFor("text:a:离开前说的");
  expect(first.shows("sent:")).toBe(true);

  const second = await start({ network: { [XIAOMI]: ok("x") } });
  await second.app.press("direct-xiaomi");
  await second.app.press("start"); await second.app.press("leave");
  expect(second.calls("voice.cancel")).toBe(1);
  expect(second.app.requests()).toHaveLength(0);
});

test("permission, configuration, short recordings, interruptions and service errors explain themselves", async () => {
  const denied = await start({ startError: "blocked" });
  await denied.app.press("direct-xiaomi"); await denied.app.press("start");
  expect(denied.app.texts().join("\n")).toContain("error:麦克风权限已关闭，请在系统设置中允许 DeepBot 使用麦克风");
  expect(denied.shows("phase:idle")).toBe(true);

  const bare = await start();
  await bare.app.press("unconfigured"); await bare.app.press("start");
  expect(bare.calls("voice.start")).toBe(0);
  expect(bare.app.texts().join("\n")).toContain("error:请先在「我的设置」配置语音识别");

  const short = await start({ stop: { audio: wav, durationMs: 300 }, network: { [XIAOMI]: ok("x") } });
  await short.app.press("direct-xiaomi"); await short.app.press("start"); await short.app.press("finish");
  expect(short.app.texts().join("\n")).toContain("info:说话时间太短");
  expect(short.app.requests()).toHaveLength(0);

  const paused = await start();
  await paused.app.press("direct-xiaomi"); await paused.app.press("start");
  await paused.app.host.send("voice.interrupted");
  expect(paused.shows("phase:idle")).toBe(true);
  expect(paused.app.texts().join("\n")).toContain("info:录音已中断");

  const rejected = await start({ network: { [XIAOMI]: { status: 401, body: { error: { message: "Invalid API Key", code: "401", type: "invalid_key" } } } } });
  await rejected.app.press("direct-xiaomi"); await rejected.app.press("type-a");
  await rejected.app.press("start"); await rejected.app.press("finish");
  await rejected.app.waitFor("text:phase:idle");
  expect(rejected.app.texts().join("\n")).toContain("error:语音识别 API Key 无效或无权使用该模型");
  expect(rejected.shows("a:草稿")).toBe(true);

  const offline = await start({ network: { [XIAOMI]: { error: "connection reset" } } });
  await offline.app.press("direct-xiaomi"); await offline.app.press("start"); await offline.app.press("finish");
  await offline.app.waitFor("text:phase:idle");
  expect(offline.app.texts().join("\n")).toContain("error:无法连接识别服务，请检查网络和服务地址");
});
