import { expect, open, test } from "nsh/test";

const openChat = () => open("./fixtures/herdr-composer-files.tsx", { platform: "linux", width: 620, height: 680 });

test("Herdr composer keeps code references and a focused four-line quote independently removable", async () => {
  const app = await openChat();
  const send = "id:herdr-composer-send";
  expect(app.enabled(send)).toBe(false);
  await app.host.send("references", null);
  expect(app.enabled(send)).toBe(true);
  expect(app.shows("id:herdr-file-ref-0 >> text:demo.ts L1")).toBe(true);
  expect(app.shows("id:herdr-file-ref-1 >> text:demo.ts L3-L4")).toBe(true);

  await app.host.send("quote", null);
  await app.keyboard.press("x");
  expect(app.value("id:herdr-composer-input")).toBe("x");
  expect(app.shows("id:herdr-file-quote >> text:demo.ts")).toBe(true);
  expect(app.shows("id:herdr-file-quote >> text:L10-L15")).toBe(true);
  expect(app.shows("id:herdr-file-quote >> text:fourth")).toBe(true);
  expect(app.shows("text:fifth")).toBe(false);
  expect(app.shows("text:… 另有 2 行")).toBe(true);

  await app.clear("id:herdr-composer-input");
  await app.press("id:herdr-file-ref-remove-0");
  expect(app.shows("text:demo.ts L1")).toBe(false);
  expect(app.shows("text:demo.ts L3-L4")).toBe(true);
  await app.press("id:herdr-file-ref-remove-0");
  expect(app.enabled(send)).toBe(true);
  await app.press("id:herdr-quote-clear");
  expect(app.shows("id:herdr-file-quote")).toBe(false);
  expect(app.enabled(send)).toBe(false);
});

test("Herdr composer blocks sends during upload and preserves the draft and code context on failure", async () => {
  const app = await openChat();
  await app.host.send("references", null);
  await app.host.send("quote", null);
  await app.host.send("upload", null);
  await app.type("id:herdr-composer-input", "请解释");
  expect(app.enabled("id:herdr-composer-send")).toBe(false);
  await app.press("label:移除 notes.txt");
  await app.press("id:herdr-composer-send");
  await app.waitFor("id:feedback-error");
  expect(app.value("id:herdr-composer-input")).toBe("请解释");
  expect(app.shows("id:herdr-file-ref-1")).toBe(true);
  expect(app.shows("id:herdr-file-quote")).toBe(true);
  await app.host.send("reply", null);
  expect(app.shows("id:herdr-file-quote")).toBe(false);
  expect(app.shows("text:引用：普通消息")).toBe(true);
});
