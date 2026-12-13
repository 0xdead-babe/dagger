// @vitest-environment node
import { expect, it } from "vitest";
import { db } from "../../db/client";
import { addBookmark, deleteBookmark } from "../../db/bookmarks";
import { addTag, deleteTag } from "../../db/tags";
import { restoreTrashEntry } from "../../db/trash";
import { browserHtml, importBrowserBookmarks, previewBrowserImport } from "../../components/browserMigration";
import { importBackup } from "../../components/importExportData";
import { createBackupData } from "../backup";

it("round trips a complete library through a new database and a browser HTML export", async () => {
  const tree = [{ id: "0", title: "", children: [{ id: "1", title: "Research", children: [
    { id: "2", title: "A <note>", url: "https://example.org", dateAdded: 1000 },
    { id: "3", title: "Empty & kept", children: [] },
    { id: "4", title: "Nested", children: [{ id: "5", title: "Second title", url: "https://example.org" }] },
    { id: "6", title: "Unsupported", url: "about:blank" },
  ] }] }];
  expect((await previewBrowserImport(tree, "test")).skipped).toEqual(["Unsupported"]);
  expect(await db.tags.count()).toBe(0);
  await importBrowserBookmarks(tree, "test");
  expect((await importBrowserBookmarks(tree, "test")).duplicatesSkipped).toBe(2);
  const tag = await addTag({ name: "Pending restore" });
  const bookmark = await addBookmark({ url: "https://example.org", title: "Third title", description: "A note", pinned: true, tagIds: [tag] });
  const trashId = await deleteBookmark(bookmark);
  await deleteTag(tag);
  await restoreTrashEntry(trashId);
  const before = await createBackupData();
  await db.delete();
  await db.open();
  await importBackup(JSON.stringify(before), "restore");
  const restored = await createBackupData();
  expect(restored.data).toEqual(before.data);
  expect(restored.checksum).toBe(before.checksum);
  const html = browserHtml(restored.data.bookmarks, restored.data.tags);
  expect(html).toContain("A &lt;note&gt;");
  expect(html).toContain("Empty &amp; kept");
  expect(html.indexOf("A &lt;note&gt;")).toBeLessThan(html.indexOf("Empty &amp; kept"));
  expect(html.indexOf("Empty &amp; kept")).toBeLessThan(html.indexOf("Nested"));
  expect(html.match(/HREF=/g)).toHaveLength(3);
  const deletedTag = restored.data.trash.find(entry => entry.kind === "tag")!;
  await restoreTrashEntry(deletedTag.id);
  expect((await db.bookmarks.get(bookmark))?.tagIds).toEqual([tag]);
});

it.each([
  ["bookmark", "bookmark"], ["bookmark", "tag"], ["tag", "bookmark"], ["tag", "tag"],
] as const)("preserves each intermediate state when deleting %s first and restoring %s first", async (firstDelete, firstRestore) => {
  await db.delete();
  await db.open();
  const tag = await addTag({ name: "Tag" });
  const bookmark = await addBookmark({ url: "https://example.org", title: "Bookmark", tagIds: [tag] });
  async function roundTrip() {
    const before = await createBackupData();
    await db.delete();
    await db.open();
    await importBackup(JSON.stringify(before), "restore");
    expect((await createBackupData()).data).toEqual(before.data);
  }
  for (const kind of [firstDelete, firstDelete === "tag" ? "bookmark" : "tag"]) {
    if (kind === "tag") await deleteTag(tag);
    else await deleteBookmark(bookmark);
    await roundTrip();
  }
  for (const kind of [firstRestore, firstRestore === "tag" ? "bookmark" : "tag"]) {
    const entry = await db.trash.where("kind").equals(kind).first();
    await restoreTrashEntry(entry!.id);
    await roundTrip();
  }
  expect((await db.bookmarks.get(bookmark))?.tagIds).toEqual([tag]);
});
