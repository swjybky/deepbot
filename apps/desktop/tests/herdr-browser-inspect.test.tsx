import { expect, test } from "nsh/test";
import { parseBrowserMessage } from "../ui/features/herdr/dock/browser-inspect-script";

const element = {
  kind: "element", request: "pick1", tag: "button", id: "save", classes: ["primary"],
  selector: "#save", outerHTML: '<button id="save" class="primary">保存</button>',
  styles: { display: "flex", color: "rgb(1, 2, 3)" }, rules: [".primary { display: flex }"],
  rect: { x: -1, y: 3.5, width: 47, height: 26 },
};

test("inspect returns the requested selector with bounded DOM, computed and matching styles and viewport pixels", () => {
  const message = parseBrowserMessage(JSON.stringify({
    ...element, snippet: "unsolicited", styles: { ...element.styles, unrequested: "other" },
    rect: { ...element.rect, extra: "other" },
  }));
  if (message?.kind !== "element") throw new Error("missing element");
  expect(message.selector).toBe("#save");
  expect(message.request).toBe("pick1");
  expect({ ...JSON.parse(message.snippet), kind: message.kind, request: message.request }).toEqual(element);
});

test("inspect rejects malformed and unbounded messages before they become references", () => {
  for (const raw of ["bad JSON", "null", "[]", "{}", " ".repeat(310_000)]) expect(parseBrowserMessage(raw)).toBe(null);
  for (const invalid of [
    { request: "" }, { tag: 1 }, { selector: "a\nb" }, { classes: [1] }, { rules: ["a".repeat(321)] },
    { outerHTML: "a".repeat(2049) }, { styles: { display: [] } }, { rect: null },
    { rect: { ...element.rect, width: -1 } }, { rect: { ...element.rect, y: "3.5" } },
  ]) expect(parseBrowserMessage(JSON.stringify({ ...element, ...invalid }))).toBe(null);
  expect(parseBrowserMessage('{"kind":"page","text":"unsolicited"}')).toBe(null);
});

test("page and selection responses cannot exceed 50k even if the sender skips clipping", () => {
  for (const kind of ["page", "selection"]) {
    const message = parseBrowserMessage(JSON.stringify({ kind, request: "r1", text: " 文".repeat(30_000) }));
    if (message?.kind !== kind || !("text" in message)) throw new Error("unexpected response");
    expect(message.text.length).toBe(50_000);
    expect(message.text.startsWith("文")).toBe(true);
  }
});

test("audio transitions and cancellation are distinct from new references", () => {
  for (const playing of [true, false]) {
    const message = { kind: "audio", playing };
    expect(parseBrowserMessage(JSON.stringify({ ...message, text: "ignored" }))).toEqual(message);
  }
  expect(parseBrowserMessage('{"kind":"audio","playing":"true"}')).toBe(null);
  expect(parseBrowserMessage('{"kind":"cancel","request":"pick1"}')).toEqual({ kind: "cancel", request: "pick1" });
});
