import assert from "node:assert/strict";
import test from "node:test";
import { projectMessage } from "../ui/messages.ts";

test("messages from a shared Bot guest remain attributed to the other account", () => {
  const message = { id: "line", kind: "text", createdAt: 1, text: "你好" };
  assert.equal(projectMessage({ ...message, author: { kind: "person", id: "me" } }).mine, true);
  const guest = projectMessage({ ...message, author: { kind: "person", id: "acct:guest", name: "周屿" } });
  assert.equal(guest.mine, false);
  assert.equal(guest.authorName, "周屿");
  assert.equal(projectMessage({ ...message, author: { kind: "bot", id: "bot" } }).authorName, undefined);
});
