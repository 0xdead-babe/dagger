// @vitest-environment node
import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MirrorStore } from "../mirror-store";
import { mirrorChecksum } from "../../src/durability/snapshot";

const fault = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs/promises", async load => {
  const fs = await load<typeof import("node:fs/promises")>();
  return { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args);
    if (fault.full && args[1] === "wx") {
      vi.spyOn(handle, "writeFile").mockRejectedValueOnce(Object.assign(new Error("No space left"), { code: "ENOSPC" }));
    }
    return handle;
  } };
});

it("keeps the current, previous, and daily copies when the next file cannot be written", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dagger-enospc-"));
  const file = path.join(root, "mirror.json");
  const store = new MirrorStore({ defaultPath: file, configFile: path.join(root, "config.json") });
  let expected: string | null = null;
  async function put(title: string) {
    const data = { bookmarks: [{ id: "b", title, url: "https://example.org", tagIds: [], createdAt: 1, updatedAt: 1 }], tags: [], trash: [] };
    const checksum = await mirrorChecksum(data);
    await store.put(data, expected, checksum);
    expected = checksum;
  }
  try {
    await put("one"); await put("two"); await put("three");
    fault.full = true;
    await expect(put("four")).rejects.toMatchObject({ code: "ENOSPC" });
    const title = async (name: string) => JSON.parse(await readFile(name, "utf8")).data.bookmarks[0].title;
    expect(await title(file)).toBe("three");
    expect(await title(file + ".previous")).toBe("two");
    const files = await readdir(root);
    expect(await title(path.join(root, files.find(name => name.includes(".day-"))!))).toBe("one");
    expect(files.some(name => name.endsWith(".tmp"))).toBe(false);
    fault.full = false;
    await put("four");
  } finally { fault.full = false; await rm(root, { recursive: true, force: true }); }
});
