import { expect, open, test } from "nsh/test";

test("mobile HomeScreen dual avatar badges render running counts, 9+ cap, coexistence with unread, and hide on 0 or offline", async () => {
  const app = await open("../HomeBadgesFixture.tsx");

  await app.waitFor("id:mobile-work-badge-pin-run >> text:2");
  expect(app.shows("id:mobile-unread-pin-run")).toBe(false);

  await app.waitFor("id:mobile-work-badge-pin-dual >> text:3");
  await app.waitFor("id:mobile-unread-pin-dual >> text:12");

  expect(app.shows("id:mobile-work-badge-pin-idle")).toBe(false);
  expect(app.shows("id:mobile-unread-pin-idle")).toBe(false);

  await app.waitFor("id:mobile-work-badge-row-cap >> text:9+");
  await app.waitFor("id:mobile-unread-row-cap >> text:99+");

  // Offline owner suppresses running work badge while preserving unread badge.
  expect(app.shows("id:mobile-work-badge-row-offline")).toBe(false);
  await app.waitFor("id:mobile-unread-row-offline >> text:2");
});
