// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MirrorStore } from "../mirror-store";
import { mirrorChecksum, type MirrorData } from "../../src/durability/snapshot";

let root: string;
let destination: string;
let store: MirrorStore;

const first: MirrorData = {
  bookmarks: [{ id: "one", url: "https://example.com", title: "One", tagIds: [], createdAt: 1, updatedAt: 1 }],
  tags: [], trash: [],
};

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dagger-mirror-"));
  await mkdir(path.join(root, "Documents"));
  destination = path.join(root, "Documents", "dagger-bookmarks.json");
  store = new MirrorStore({ configFile: path.join(root, "config", "mirror-config.json"), defaultPath: destination });
  await store.initialize();
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("disk mirror", () => {
  it("writes verified snapshots, rotates the previous copy, and refuses stale writes", async () => {
    const firstChecksum = await mirrorChecksum(first);
    const saved = await store.put(first, null, firstChecksum);
    expect(saved).toMatchObject({ checksum: firstChecksum, revision: 1, recordCount: 1 });
    expect((await store.readSnapshot())?.data).toEqual(first);

    const second = { ...first, bookmarks: [{ ...first.bookmarks[0], title: "Two" }] };
    const secondChecksum = await mirrorChecksum(second);
    await store.put(second, firstChecksum, secondChecksum);
    const previous = JSON.parse(await readFile(`${destination}.previous`, "utf8")) as { checksum: string };
    expect(previous.checksum).toBe(firstChecksum);
    expect((await store.status()).checksum).toBe(secondChecksum);
    await expect(store.put(first, firstChecksum, firstChecksum)).rejects.toThrow("changed");
    expect((await store.status()).checksum).toBe(secondChecksum);
  });

  it("reports tampering and keeps the last good previous copy", async () => {
    const firstChecksum = await mirrorChecksum(first);
    await store.put(first, null, firstChecksum);
    const second = { ...first, bookmarks: [{ ...first.bookmarks[0], title: "Two" }] };
    await store.put(second, firstChecksum, await mirrorChecksum(second));
    const file = JSON.parse(await readFile(destination, "utf8"));
    file.data.bookmarks[0].title = "Tampered";
    await writeFile(destination, JSON.stringify(file));
    expect((await store.status()).error).toMatch(/checksum/i);
    await expect(store.put(first, firstChecksum, firstChecksum)).rejects.toThrow(/checksum/i);
    expect(JSON.parse(await readFile(`${destination}.previous`, "utf8"))).toMatchObject({ checksum: firstChecksum });
    expect((await store.restorePrevious()).checksum).toBe(firstChecksum);
    expect((await readdir(path.dirname(destination))).some((file) => file.includes(".damaged-"))).toBe(true);
  });

  it("archives browser data before a disk-side conflict resolution", async () => {
    const result = await store.archive(first, await mirrorChecksum(first));
    expect(result.path).toMatch(/\.browser-.*\.json$/);
    expect(JSON.parse(await readFile(result.path, "utf8"))).toMatchObject({ checksum: result.checksum, data: first });
  });

  it("validates a new destination and persists its verification interval", async () => {
    await expect(store.configure(path.join(root, "missing", "mirror.json"), 60)).rejects.toThrow();
    const other = path.join(root, "Documents", "other.json");
    expect(await store.configure(other, 1440)).toMatchObject({ path: other, intervalMinutes: 1440 });
    const restarted = new MirrorStore({ configFile: path.join(root, "config", "mirror-config.json"), defaultPath: destination });
    await restarted.initialize();
    expect(await restarted.status()).toMatchObject({ path: other, intervalMinutes: 1440 });
  });

  it("keeps the proxy usable when a configured destination disappears", async () => {
    const other = path.join(root, "Documents", "other.json");
    await store.configure(other, 60);
    await rm(path.join(root, "Documents"), { recursive: true });
    const restarted = new MirrorStore({ configFile: path.join(root, "config", "mirror-config.json"), defaultPath: destination });
    await restarted.initialize();
    expect((await restarted.status()).error).toBeTruthy();
    await mkdir(path.join(root, "replacement"));
    expect((await restarted.configure(path.join(root, "replacement", "safe.json"), 60)).error).toBeNull();
  });
});

it("refuses to replace a file containing JSON null", async () => {
  await writeFile(destination, "null");
  await expect(store.put(first, null, await mirrorChecksum(first))).rejects.toThrow("invalid");
  expect(await readFile(destination, "utf8")).toBe("null");
});
