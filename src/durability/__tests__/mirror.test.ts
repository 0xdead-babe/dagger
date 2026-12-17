// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { updateBookmark } from "../../db/bookmarks";
import { db } from "../../db/client";
import { MirrorStore } from "../../../mcp-server/mirror-store";
import { MirrorController } from "../mirror";
import { mirrorChecksum, type MirrorData } from "../snapshot";

const diskData: MirrorData = {
  bookmarks: [{ id: "disk", url: "https://disk.example", title: "Disk", tagIds: [], createdAt: 1, updatedAt: 1 }],
  tags: [], trash: [],
};

let directory: string;
let store: MirrorStore;
let storage: Map<string, unknown>;

function controller({ loseWriteResponse = false } = {}) {
  const request = async (action: string, fields: Record<string, unknown> = {}) => {
    if (action === "status") return store.status();
    if (action === "read") return store.readSnapshot();
    if (action === "put") {
      const status = await store.put(fields.data as MirrorData, fields.expectedChecksum as string | null, fields.checksum as string);
      if (loseWriteResponse) throw new Error("Worker stopped before acknowledgement");
      return status;
    }
    if (action === "archive") return store.archive(fields.data as MirrorData, fields.checksum as string);
    throw new Error(`Unexpected request: ${action}`);
  };
  return new MirrorController(request, vi.fn());
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "dagger-reconcile-"));
  await mkdir(path.join(directory, "Documents"));
  store = new MirrorStore({ configFile: path.join(directory, "config.json"), defaultPath: path.join(directory, "Documents", "mirror.json") });
  await store.initialize();
  storage = new Map();
  vi.stubGlobal("chrome", { storage: { local: {
    get: async (key: string) => ({ [key]: storage.get(key) }),
    set: async (values: Record<string, unknown>) => { for (const [key, value] of Object.entries(values)) storage.set(key, value); },
  } } });
  await db.mirrorBase.clear();
  await db.changes.clear();
  await db.bookmarks.clear();
  await db.tags.clear();
  await db.trash.clear();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

describe("browser disk mirror", () => {
  it("restores a completely emptied IndexedDB from a verified disk snapshot", async () => {
    const checksum = await mirrorChecksum(diskData);
    await store.put(diskData, null, checksum);
    const mirror = controller();
    mirror.onConnected();
    await mirror.schedule();
    expect(mirror.getView().state).toBe("healthy");
    expect(await db.bookmarks.get("disk")).toMatchObject({ title: "Disk" });
    expect((await store.status()).checksum).toBe(checksum);
  });

  it("restores into a new profile after a database initialization notification", async () => {
    await store.put(diskData, null, await mirrorChecksum(diskData));
    const mirror = controller();
    await mirror.onMutation();
    mirror.onConnected();
    await mirror.schedule();
    expect(mirror.getView().state).toBe("healthy");
    expect(await db.bookmarks.get("disk")).toMatchObject({ title: "Disk" });
  });

  it("flags different nonempty browser data without overwriting disk", async () => {
    const checksum = await mirrorChecksum(diskData);
    await store.put(diskData, null, checksum);
    await db.bookmarks.add({ ...diskData.bookmarks[0], id: "browser", title: "Browser" });
    const mirror = controller();
    mirror.onConnected();
    await mirror.schedule();
    expect(mirror.getView().state).toBe("conflict");
    expect((await store.status()).checksum).toBe(checksum);
    expect(await db.bookmarks.get("browser")).toBeDefined();
  });

  it("flushes an offline edit after reconnect when disk has not changed", async () => {
    await db.bookmarks.add(diskData.bookmarks[0]);
    const mirror = controller();
    mirror.onConnected();
    await mirror.schedule();
    expect(mirror.getView().state).toBe("healthy");
    mirror.onDisconnected("offline");
    await updateBookmark("disk", { title: "Edited offline" });
    await mirror.onMutation();
    mirror.onConnected();
    await mirror.schedule();
    expect((await store.readSnapshot())?.data.bookmarks[0].title).toBe("Edited offline");
    expect(mirror.getView().state).toBe("healthy");
  });

  it("archives the browser copy before explicitly restoring conflicting disk data", async () => {
    await store.put(diskData, null, await mirrorChecksum(diskData));
    await db.bookmarks.add({ ...diskData.bookmarks[0], id: "browser", title: "Browser" });
    const mirror = controller();
    mirror.onConnected();
    await mirror.schedule();
    expect(mirror.getView().state).toBe("conflict");
    const archivePath = await mirror.resolveWithDisk();
    expect(archivePath).toBeTruthy();
    expect(JSON.parse(await readFile(archivePath!, "utf8")).data.bookmarks[0].title).toBe("Browser");
    expect(await db.bookmarks.get("disk")).toBeDefined();
    expect(await db.bookmarks.get("browser")).toBeUndefined();
    expect(mirror.getView().state).toBe("healthy");
  });

  it("does not silently recreate a previously synced mirror that disappeared", async () => {
    await db.bookmarks.add(diskData.bookmarks[0]);
    const mirror = controller();
    mirror.onConnected();
    await mirror.schedule();
    const diskPath = (await store.status()).path;
    await unlink(diskPath);
    await mirror.schedule();
    expect(mirror.getView().state).toBe("conflict");
    expect((await store.status()).checksum).toBeNull();
    expect(await db.bookmarks.get("disk")).toBeDefined();
  });
});

it("keeps verified disk data after partial local loss, later managed edits, and a worker restart", async () => {
  await db.bookmarks.bulkAdd(["a", "b", "c"].map(id => ({ ...diskData.bookmarks[0], id })));
  const first = controller();
  first.onConnected();
  await first.schedule();
  first.onDisconnected("offline");
  await db.bookmarks.bulkDelete(["a", "b"]);
  await updateBookmark("c", { title: "First edit" });
  const restarted = controller();
  restarted.onConnected();
  await restarted.schedule();
  expect(restarted.getView().state).toBe("conflict");
  await updateBookmark("c", { title: "Second edit" });
  await restarted.schedule();
  expect(restarted.getView().state).toBe("conflict");
  expect((await store.readSnapshot())?.data.bookmarks.map(b => b.id)).toEqual(["a", "b", "c"]);
});

it("replays committed intent after restart even if the dirty notification never arrived", async () => {
  await db.bookmarks.add(diskData.bookmarks[0]);
  const first = controller();
  first.onConnected();
  await first.schedule();
  first.onDisconnected("offline");
  await updateBookmark("disk", { title: "Committed before shutdown" });
  const restarted = controller();
  restarted.onConnected();
  await restarted.schedule();
  expect(restarted.getView().state).toBe("healthy");
  expect((await store.readSnapshot())?.data.bookmarks[0].title).toBe("Committed before shutdown");
  expect(await db.changes.count()).toBe(0);
});

it("preserves a later edit when the worker misses the acknowledgement of its first disk write", async () => {
  const first = controller({ loseWriteResponse: true });
  first.onConnected();
  await first.schedule();
  expect(first.getView().state).toBe("empty");
  const { addBookmark } = await import("../../db/bookmarks");
  const id = await addBookmark({ url: "https://example.org", title: "First save", tagIds: [] });
  await first.schedule();
  expect(first.getView().state).toBe("error");
  expect((await store.readSnapshot())?.data.bookmarks[0].title).toBe("First save");
  first.onDisconnected("worker stopped");
  await updateBookmark(id, { title: "Later edit" });
  const restarted = controller();
  restarted.onConnected();
  await restarted.schedule();
  expect(restarted.getView().state).toBe("healthy");
  expect((await store.readSnapshot())?.data.bookmarks[0].title).toBe("Later edit");
  expect(await db.changes.count()).toBe(0);
});

it("records cascades, bulk Trash changes and restore in the same transaction", async () => {
  const { addTag, deleteTag } = await import("../../db/tags");
  const { addBookmark, deleteBookmark } = await import("../../db/bookmarks");
  const { restoreTrashEntry, emptyTrash } = await import("../../db/trash");
  const id = await addTag({ name: "Test" });
  const bookmark = await addBookmark({ url: "https://example.org", title: "Test", tagIds: [id] });
  const mirror = controller();
  mirror.onConnected();
  await mirror.schedule();
  await deleteTag(id);
  const trash = await deleteBookmark(bookmark);
  await restoreTrashEntry(trash);
  await emptyTrash();
  await mirror.schedule();
  expect(mirror.getView().state).toBe("healthy");
  expect((await store.readSnapshot())?.data).toEqual({ bookmarks: await db.bookmarks.toArray(), tags: [], trash: [] });
});

it("aborts the bookmark change and journal together when a write fails", async () => {
  await db.bookmarks.add(diskData.bookmarks[0]);
  const mirror = controller();
  mirror.onConnected();
  await mirror.schedule();
  const fail = () => { throw new Error("Failed update"); };
  db.bookmarks.hook("updating", fail);
  try { await expect(updateBookmark("disk", { title: "Pending" })).rejects.toThrow("Failed update"); }
  finally { db.bookmarks.hook("updating").unsubscribe(fail); }
  expect(await db.changes.count()).toBe(0);
  expect((await db.bookmarks.get("disk"))?.title).toBe("Disk");
});
