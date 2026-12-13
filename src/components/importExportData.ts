import { z } from "zod";
import { db, libraryWrite } from "../db/client";
import type { Bookmark, Tag } from "../types/entities";
import { bookmarkUrlKey, isSafeBookmarkUrl } from "../utils/url";
import { BACKUP_LIMIT_BYTES, mirrorChecksum, validateMirrorData } from "../durability/snapshot";

import { bookmarkSchema, tagSchema } from "../db/schema";

const backupSchema = z.object({
  version: z.literal(1).optional(),
  bookmarks: z.array(bookmarkSchema),
  tags: z.array(tagSchema),
});

export interface ImportResult {
  bookmarksAdded: number;
  tagsAdded: number;
  duplicatesSkipped: number;
  unsupportedSkipped: number;
}

function readJson(content: string): unknown {
  try { return JSON.parse(content); }
  catch { throw new Error("The file is not valid JSON."); }
}

export function parseBackup(content: string) {
  return parseLegacyBackup(readJson(content));
}

function parseLegacyBackup(value: unknown) {

  const result = backupSchema.safeParse(value);
  if (!result.success) {
    throw new Error("Invalid or unsupported Dagger backup format.");
  }

  const tagIds = new Set<string>();
  for (const tag of result.data.tags) {
    if (tagIds.has(tag.id)) throw new Error("The backup contains duplicate tag IDs.");
    tagIds.add(tag.id);
  }
  for (const bookmark of result.data.bookmarks) {
    if (bookmark.tagIds.some((id) => !tagIds.has(id))) {
      throw new Error("The backup contains a bookmark with an unknown tag.");
    }
  }
  return result.data;
}

export async function importBackup(content: string, mode?: "restore" | "merge"): Promise<ImportResult> {
  if (new TextEncoder().encode(content).byteLength > BACKUP_LIMIT_BYTES) throw new Error("Backup exceeds the 50 MiB limit.");
  const raw = readJson(content);
  const file = raw as Record<string, unknown> | null;
  const full = file?.format === "dagger-disk-mirror" || file?.format === "dagger-backup";
  let backup;
  if (full) {
    const supported = file.version === (file.format === "dagger-backup" ? 2 : 1);
    if (!supported || typeof file.checksum !== "string") throw new Error("Unsupported backup format.");
    backup = validateMirrorData(file.data);
    if (await mirrorChecksum(backup) !== file.checksum) throw new Error("Backup checksum does not match its contents.");
  } else {
    if (file?.format !== undefined) throw new Error("Unsupported file format. Original recovery records require offline repair.");
    backup = { ...parseLegacyBackup(raw), trash: [] };
  }
  if (mode === "restore" || (full && mode !== "merge")) {
    const data = full ? backup : validateMirrorData(backup);
    return libraryWrite(async () => {
      const counts = await Promise.all([db.bookmarks.count(), db.tags.count(), db.trash.count()]);
      if (counts.some(count => count > 0)) throw new Error("Restore requires an empty library. Choose Merge bookmarks to import active records into this library.");
      await db.tags.bulkAdd(data.tags);
      await db.bookmarks.bulkAdd(data.bookmarks);
      await db.trash.bulkAdd(data.trash);
      return { bookmarksAdded: data.bookmarks.length, tagsAdded: data.tags.length, duplicatesSkipped: 0, unsupportedSkipped: 0 };
    });
  }
  return libraryWrite(async () => {
    const [existingTags, existingBookmarks] = await Promise.all([
      db.tags.toArray(),
      db.bookmarks.toArray(),
    ]);
    const tagByName = new Map(existingTags.map((tag) => [tag.name.toLocaleLowerCase(), tag.id]));
    const oldToNewId = new Map<string, string>();
    const newTags: Tag[] = [];

    for (const tag of backup.tags) {
      const key = tag.name.toLocaleLowerCase();
      let id = tagByName.get(key);
      if (!id) {
        id = crypto.randomUUID();
        newTags.push({ ...tag, id });
        tagByName.set(key, id);
      }
      oldToNewId.set(tag.id, id);
    }

    const existingUrls = new Set(existingBookmarks.map((bookmark) => bookmarkUrlKey(bookmark.url)));
    const newBookmarks: Bookmark[] = [];
    let duplicatesSkipped = 0;
    let unsupportedSkipped = 0;
    for (const bookmark of backup.bookmarks) {
      if (!isSafeBookmarkUrl(bookmark.url)) {
        unsupportedSkipped++;
        continue;
      }
      const key = bookmarkUrlKey(bookmark.url);
      if (existingUrls.has(key)) {
        duplicatesSkipped++;
        continue;
      }
      existingUrls.add(key);
      newBookmarks.push({
        ...bookmark,
        id: crypto.randomUUID(),
        tagIds: [...new Set(bookmark.tagIds.flatMap(id => oldToNewId.has(id) ? [oldToNewId.get(id)!] : []))],
      });
    }

    await db.tags.bulkAdd(newTags);
    await db.bookmarks.bulkAdd(newBookmarks);
    return {
      bookmarksAdded: newBookmarks.length,
      tagsAdded: newTags.length,
      duplicatesSkipped,
      unsupportedSkipped,
    };
  });
}

export { importBrowserBookmarks } from "./browserMigration";
