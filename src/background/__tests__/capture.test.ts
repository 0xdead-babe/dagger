// @vitest-environment node
import { expect, it } from "vitest";
import { db } from "../../db/client";
import { saveTabs } from "../capture";

it("reports partial failure and retries without duplicating successful tabs", async () => {
  const fail = (_key: unknown, row: { title: string }) => { if (row.title === "Second") throw new Error("QuotaExceededError"); };
  const tabs = [{ url: "https://one.example", title: "One" }, { url: "https://two.example", title: "Second" }, { url: "about:blank" }];
  db.bookmarks.hook("creating", fail);
  try {
    expect(await saveTabs(tabs)).toEqual({ saved: 1, skipped: 1, failed: [tabs[1]] });
  } finally { db.bookmarks.hook("creating").unsubscribe(fail); }
  expect(await saveTabs(tabs)).toEqual({ saved: 1, skipped: 2, failed: [] });
  expect(await db.bookmarks.count()).toBe(2);
});
