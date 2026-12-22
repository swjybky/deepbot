import { expect, open, test, type StubRequest, type StubResponse } from "nsh/test";

const XIAOMI = "POST https://api.xiaomimimo.com/v1/chat/completions";
const ALIYUN = "POST https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";
const DEEPSEEK = "POST https://api.deepseek.com/v1/tools/asr";
const wav = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=";
const ok = (content: string, delay = 0): StubResponse => ({ body: { choices: [{ message: { role: "assistant", content } }] }, delay });

async function start(options: {
  stop?: { audio: string; durationMs: number };
  startError?: string;
  onStart?: () => unknown;
  network?: Record<string, StubResponse | ((r: StubRequest) => StubResponse)>;
} = {}) {
  const app = await open("../VoiceFixture.tsx", {
    network: options.network ?? {},
    host: { handlers: {
      "vault.read": "", "vault.write": true, "voice.cancel": true,
      "voice.start": () => {
        if (options.startError) throw new Error(options.startError);
        return options.onStart ? options.onStart() : true;
      },
      "voice.stop": options.stop ?? { audio: wav, durationMs: 1800 },
    } },
  });
  const calls = (name: string) => app.host.calls().filter(c => c.name === name).length;
  const shows = (text: string) => app.shows("text:" + text);
  return { app, calls, shows };
}

test("direct sending holds to record, recognizes on release and sends through the chat's send", async () => {
  const requests: StubRequest[] = [];
  const { app, calls, shows } = await start({ network: { [XIAOMI]: r => { requests.push(r); return ok("帮我查一下天气"); } } });
  await app.press("xiaomi");
  await app.dragAndHold("mic-pad", { x: 0, y: 0 });
  expect(calls("voice.start")).toBe(1);
  expect(shows("phase:recording")).toBe(true);
  expect(shows("holding:true")).toBe(true);
  expect(shows("cancelling:false")).toBe(true);
  await app.host.send("voice.level", 0.5);
  expect(shows("levels:0,0.5")).toBe(true);
  await app.drop();
  await app.waitFor("text:sent:bot-a:帮我查一下天气");
  expect(requests).toHaveLength(1);
  expect(shows("phase:idle")).toBe(true);
  expect(shows("holding:false")).toBe(true);
  expect(shows("a:")).toBe(true);
  const r = requests[0]!, body = JSON.parse(r.body ?? "{}");
  expect(r.headers["api-key"]).toBe("test-key-xiaomi");
  expect(r.headers.authorization ?? r.headers.Authorization).toBeUndefined();
  expect(body).toMatchObject({ model: "mimo-v2.5-asr", stream: false, asr_options: { language: "auto" } });
  expect(body.messages[0].content[0].input_audio.data).toBe("data:audio/wav;base64," + wav);
});

test("DeepSeek recognizes an uploaded WAV and its text reaches the chat", async () => {
  const requests: StubRequest[] = [];
  const { app } = await start({ network: { [DEEPSEEK]: r => { requests.push(r); return { body: { request_id: "r", text: "打开灯", duration_ms: 1800 } }; } } });
  await app.press("deepseek");
  await app.dragAndHold("mic-pad", { x: 0, y: 0 });
  await app.drop();
  await app.waitFor("text:sent:bot-a:打开灯");
  const r = requests[0]!;
  expect(r.headers.authorization ?? r.headers.Authorization).toBe("Bearer test-key-deepseek");
  expect(r.headers["content-type"] ?? r.headers["Content-Type"]).toMatch(/^multipart\/form-data; boundary=/);
  expect(r.body).toContain('name="file"; filename="speech.wav"');
});

test("tapping again stops recording and appends to the editable draft without sending", async () => {
  const requests: StubRequest[] = [];
  const { app, calls, shows } = await start({ network: { [ALIYUN]: r => { requests.push(r); return ok("明天八点提醒我"); } } });
  await app.press("aliyun"); await app.press("type-a");
  await app.press("tap-record");
  expect(shows("phase:recording")).toBe(true);
  expect(shows("holding:false")).toBe(true);
  expect(calls("voice.stop")).toBe(0);
  await app.press("tap-record");
  await app.waitFor("text:a:草稿明天八点提醒我");
  expect(shows("sent:")).toBe(true);
  expect(calls("voice.stop")).toBe(1);
  expect(requests[0]!.headers.authorization ?? requests[0]!.headers.Authorization).toBe("Bearer test-key-aliyun");
  const body = JSON.parse(requests[0]!.body ?? "{}");
  expect(body.model).toBe("qwen3-asr-flash");
  expect(body.asr_options).toBeUndefined();
});

test("slide up enters cancel zone and drops recording on release; sliding back recovers recognition", async () => {
  const { app, calls, shows } = await start({ network: { [XIAOMI]: ok("应能恢复") } });
  await app.press("xiaomi");
  await app.dragAndHold("mic-pad", { x: 0, y: -80 });
  expect(shows("phase:recording")).toBe(true);
  expect(shows("holding:true")).toBe(true);
  expect(shows("cancelling:true")).toBe(true);
  await app.drop();
  expect(calls("voice.cancel")).toBe(1);
  expect(calls("voice.stop")).toBe(0);
  expect(app.requests()).toHaveLength(0);
  expect(shows("phase:idle")).toBe(true);
  expect(shows("holding:false")).toBe(true);
  expect(shows("cancelling:false")).toBe(true);
  expect(shows("sent:")).toBe(true);
  expect(app.texts().join("\n")).toContain("info:已取消");

  await app.dragAndHold("mic-pad", { x: 0, y: -80 });
  expect(shows("cancelling:true")).toBe(true);
  await app.drop();
  expect(calls("voice.cancel")).toBe(2);

  await app.dragAndHold("mic-pad", { x: 0, y: 0 });
  expect(shows("cancelling:false")).toBe(true);
  await app.drop();
  await app.waitFor("text:sent:bot-a:应能恢复");
});

test("hold-to-talk keeps existing text and quotes in the draft and fills when the chat cannot send", async () => {
  const { app, shows } = await start({ network: { [XIAOMI]: ok("你好") } });
  await app.press("xiaomi"); await app.press("type-a");
  await app.dragAndHold("mic-pad", { x: 0, y: 0 }); await app.drop();
  await app.waitFor("text:a:草稿你好");
  expect(shows("sent:")).toBe(true);
  expect(app.texts().join("\n")).toContain("info:已填入输入框，确认草稿后再发送");

  await app.press("show-b"); await app.press("quote-b");
  await app.dragAndHold("mic-pad", { x: 0, y: 0 }); await app.drop();
  await app.waitFor("text:b:你好");
  expect(shows("sent:")).toBe(true);

  const { app: blocked, shows: blockedShows } = await start({ network: { [XIAOMI]: ok("你好") } });
  await blocked.press("xiaomi"); await blocked.press("blocked-send");
  await blocked.dragAndHold("mic-pad", { x: 0, y: 0 }); await blocked.drop();
  await blocked.waitFor("text:a:你好");
  expect(blockedShows("sent:")).toBe(true);
  expect(blocked.texts().join("\n")).toContain("info:暂时无法发送，识别结果已填入输入框");
});

test("cancelling a tap recording keeps the draft and ignores a pending start response", async () => {
  let attempts = 0;
  const { app, calls, shows } = await start({
    onStart: () => ++attempts === 1 ? new Promise(resolve => setTimeout(() => resolve(true), 80)) : true,
  });
  await app.press("xiaomi"); await app.press("type-a");
  // Cancelled in the same press: a separate step would only run once voice.start has been answered.
  await app.press("cancel-while-starting");
  await app.wait(100);
  expect(calls("voice.start")).toBe(1);
  expect(calls("voice.cancel")).toBe(1);
  expect(shows("phase:idle")).toBe(true);

  await app.press("tap-record");
  expect(calls("voice.start")).toBe(2);
  expect(shows("phase:recording")).toBe(true);
  await app.press("cancel");
  expect(calls("voice.cancel")).toBe(2);
  expect(calls("voice.stop")).toBe(0);
  expect(shows("a:草稿")).toBe(true);
  expect(shows("sent:")).toBe(true);
});

test("cancel while recognizing drops the late answer, and gesture termination stops recording without sending", async () => {
  const { app, calls, shows } = await start({ network: { [XIAOMI]: ok("不应出现", 400) } });
  await app.press("xiaomi");
  await app.dragAndHold("mic-pad", { x: 0, y: 0 });
  await app.press("terminate");
  expect(calls("voice.cancel")).toBe(1);
  expect(calls("voice.stop")).toBe(0);
  expect(shows("phase:idle")).toBe(true);
  expect(shows("holding:false")).toBe(true);
  expect(app.texts().join("\n")).toContain("info:录音已中断");

  await app.dragAndHold("mic-pad", { x: 0, y: 0 });
  await app.drop();
  expect(shows("phase:recognizing")).toBe(true);
  await app.press("cancel");
  await app.wait(600);
  expect(shows("phase:idle")).toBe(true);
  expect(shows("sent:")).toBe(true);
  expect(shows("a:")).toBe(true);
  expect(app.texts().join("\n")).toContain("info:已取消");
});

test("early release or permission interruption during starting cancels cleanly and keeps permission errors", async () => {
  let delayMs = 80;
  let shouldReject = false;
  const { app, calls, shows } = await start({
    onStart: () => new Promise((resolve, reject) => {
      setTimeout(() => {
        if (shouldReject) reject(new Error("not-allowed"));
        else resolve(true);
      }, delayMs);
    }),
    network: { [XIAOMI]: ok("不应发出") },
  });
  await app.press("xiaomi");

  // Quick tap: finger releases before voice.start settles.
  await app.press("tap-while-starting");
  await app.waitFor("text:phase:idle");
  expect(shows("holding:false")).toBe(true);
  expect(calls("voice.cancel")).toBe(1);
  expect(calls("voice.stop")).toBe(0);
  expect(app.requests()).toHaveLength(0);
  expect(app.texts().join("\n")).toContain("info:说话时间太短，请按住说话");

  // Slide up and release while voice.start is still pending.
  await app.press("slide-while-starting");
  await app.waitFor("text:phase:idle");
  expect(shows("cancelling:false")).toBe(true);
  expect(calls("voice.cancel")).toBe(2);
  expect(app.requests()).toHaveLength(0);
  expect(app.texts().join("\n")).toContain("info:已取消");

  // System permission prompt interrupts touch (terminate) and user denies.
  shouldReject = true;
  await app.press("terminate-while-starting");
  await app.waitFor("text:phase:idle");
  expect(app.texts().join("\n")).toContain("error:需要麦克风权限才能语音输入");

  // System permission prompt interrupts touch (terminate) after >400ms and user allows.
  shouldReject = false;
  delayMs = 450;
  await app.press("terminate-while-starting");
  await app.waitFor("text:phase:idle");
  expect(calls("voice.cancel")).toBe(3);
  expect(shows("sent:")).toBe(true);
  expect(app.texts().join("\n")).toContain("info:麦克风权限已开启，请重新按住说话");

  // User releases finger while permission prompt is up (>400ms) then taps Allow.
  await app.press("tap-while-starting");
  await app.waitFor("text:phase:idle");
  expect(calls("voice.cancel")).toBe(4);
  expect(shows("sent:")).toBe(true);
  const notices = app.texts().find(t => t.startsWith("notices:")) ?? "";
  expect(notices.endsWith("info:麦克风权限已开启，请重新按住说话")).toBe(true);
});

test("a transcript returning after the user switched Bots fills the Bot it was spoken to and is never sent", async () => {
  const { app, shows } = await start({ network: { [XIAOMI]: ok("给小菜的话", 300) } });
  await app.press("xiaomi");
  await app.dragAndHold("mic-pad", { x: 0, y: 0 }); await app.drop();
  await app.press("show-b");
  await app.waitFor("text:a:给小菜的话");
  expect(shows("b:")).toBe(true);
  expect(shows("sent:")).toBe(true);
});

test("leaving the chat stops a recording, while a recognition under way still lands in its draft", async () => {
  const first = await start({ network: { [XIAOMI]: ok("离开前说的", 300) } });
  await first.app.press("xiaomi");
  await first.app.dragAndHold("mic-pad", { x: 0, y: 0 }); await first.app.drop();
  await first.app.press("leave");
  await first.app.waitFor("text:a:离开前说的");
  expect(first.shows("sent:")).toBe(true);

  const second = await start({ network: { [XIAOMI]: ok("x") } });
  await second.app.press("xiaomi");
  await second.app.dragAndHold("mic-pad", { x: 0, y: 0 });
  await second.app.press("leave");
  expect(second.calls("voice.cancel")).toBe(1);
  expect(second.app.requests()).toHaveLength(0);
});

test("permission, configuration, short recordings, interruptions, 60s limit and service errors explain themselves", async () => {
  const denied = await start({ startError: "blocked" });
  await denied.app.press("xiaomi");
  await denied.app.dragAndHold("mic-pad", { x: 0, y: 0 });
  expect(denied.app.texts().join("\n")).toContain("error:麦克风权限已关闭，请在系统设置中允许 DeepBot 使用麦克风");
  expect(denied.shows("phase:idle")).toBe(true);

  const bare = await start();
  await bare.app.press("unconfigured");
  await bare.app.dragAndHold("mic-pad", { x: 0, y: 0 });
  expect(bare.calls("voice.start")).toBe(0);
  expect(bare.app.texts().join("\n")).toContain("error:请先在「我的设置」配置语音识别");

  const short = await start({ stop: { audio: wav, durationMs: 300 }, network: { [XIAOMI]: ok("x") } });
  await short.app.press("xiaomi");
  await short.app.dragAndHold("mic-pad", { x: 0, y: 0 }); await short.app.drop();
  expect(short.app.texts().join("\n")).toContain("info:说话时间太短，请按住说话");
  expect(short.app.requests()).toHaveLength(0);

  const paused = await start();
  await paused.app.press("xiaomi");
  await paused.app.dragAndHold("mic-pad", { x: 0, y: 0 });
  await paused.app.host.send("voice.interrupted");
  expect(paused.shows("phase:idle")).toBe(true);
  expect(paused.app.texts().join("\n")).toContain("info:录音已中断");

  const limit = await start({ network: { [XIAOMI]: ok("刚好六十秒") } });
  await limit.app.press("xiaomi");
  await limit.app.dragAndHold("mic-pad", { x: 0, y: 0 });
  await limit.app.host.send("voice.limit");
  await limit.app.waitFor("text:sent:bot-a:刚好六十秒");
  await limit.app.drop();
  expect(limit.app.texts().join("\n")).toContain("info:已达到 60 秒上限，正在识别");

  const rejected = await start({ network: { [XIAOMI]: { status: 401, body: { error: { message: "Invalid API Key", code: "401", type: "invalid_key" } } } } });
  await rejected.app.press("xiaomi"); await rejected.app.press("type-a");
  await rejected.app.dragAndHold("mic-pad", { x: 0, y: 0 }); await rejected.app.drop();
  await rejected.app.waitFor("text:phase:idle");
  expect(rejected.app.texts().join("\n")).toContain("error:语音识别 API Key 无效或无权使用该模型");
  expect(rejected.shows("a:草稿")).toBe(true);

  const offline = await start({ network: { [XIAOMI]: { error: "connection reset" } } });
  await offline.app.press("xiaomi");
  await offline.app.dragAndHold("mic-pad", { x: 0, y: 0 }); await offline.app.drop();
  await offline.app.waitFor("text:phase:idle");
  expect(offline.app.texts().join("\n")).toContain("error:无法连接识别服务，请检查网络和服务地址");
});
