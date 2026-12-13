import { db, libraryWrite } from "../db/client";
import type { Bookmark, Tag, TrashEntry } from "../types/entities";
import { bookmarkUrlKey, isSafeBookmarkUrl } from "../utils/url";

import { bookmarkSchema, tagSchema, trashSchema } from "../db/schema";

export interface OrphanTagReference {
  bookmark: Bookmark;
  tagIds: string[];
}

export interface HealthReport {
  duplicateBookmarks: Bookmark[][];
  unsafeBookmarks: Bookmark[];
  orphanTagReferences: OrphanTagReference[];
  duplicateTags: Tag[][];
  malformedBookmarks: Bookmark[];
  malformedTags: Tag[];
  malformedTrash: string[];
}

export function analyzeData(bookmarks: Bookmark[], tags: Tag[], trash: TrashEntry[]): HealthReport {
  const activeTagIds = new Set(tags.map((tag) => tag.id));
  const recoverableTagIds = new Set<string>();
  const malformedTrash: string[] = [];
  for (const entry of trash) {
    if (!trashSchema.safeParse(entry).success) malformedTrash.push(entry.id);
    else if (entry.kind === "tag") recoverableTagIds.add(entry.tag.id);
  }
  const urlGroups = new Map<string, Bookmark[]>();
  const tagGroups = new Map<string, Tag[]>();
  const unsafeBookmarks: Bookmark[] = [];
  const orphanTagReferences: OrphanTagReference[] = [];
  const malformedBookmarks: Bookmark[] = [];
  const malformedTags: Tag[] = [];

  for (const bookmark of bookmarks) {
    if (!bookmarkSchema.safeParse(bookmark).success) malformedBookmarks.push(bookmark);
    if (!isSafeBookmarkUrl(bookmark.url)) unsafeBookmarks.push(bookmark);
    else {
      const key = bookmarkUrlKey(bookmark.url);
      const group = urlGroups.get(key);
      if (group) group.push(bookmark); else urlGroups.set(key, [bookmark]);
    }
    const orphanIds = [...new Set(Array.isArray(bookmark.tagIds) ? bookmark.tagIds : [])]
      .filter((id) => !activeTagIds.has(id) && !recoverableTagIds.has(id));
    if (orphanIds.length > 0) orphanTagReferences.push({ bookmark, tagIds: orphanIds });
  }
  for (const tag of tags) {
    if (!tagSchema.safeParse(tag).success) malformedTags.push(tag);
    const key = typeof tag.name === "string" ? tag.name.trim().toLocaleLowerCase() : "";
    if (key && !tag.browserFolder) {
      const group = tagGroups.get(key);
      if (group) group.push(tag); else tagGroups.set(key, [tag]);
    }
  }
  return {
    duplicateBookmarks: [...urlGroups.values()].filter((group) => group.length > 1),
    unsafeBookmarks,
    orphanTagReferences,
    duplicateTags: [...tagGroups.values()].filter((group) => group.length > 1),
    malformedBookmarks,
    malformedTags,
    malformedTrash,
  };
}

export async function runHealthScan(): Promise<HealthReport> {
  return db.transaction("r", db.bookmarks, db.tags, db.trash, async () => {
    const [bookmarks, tags, trash] = await Promise.all([
      db.bookmarks.toArray(), db.tags.toArray(), db.trash.toArray(),
    ]);
    return analyzeData(bookmarks, tags, trash);
  });
}

export async function repairOrphanTagReferences(): Promise<number> {
  return libraryWrite(async () => {
    const [bookmarks, tags, trash] = await Promise.all([
      db.bookmarks.toArray(), db.tags.toArray(), db.trash.toArray(),
    ]);
    const knownIds = new Set(tags.map((tag) => tag.id));
    if (trash.some(entry => !trashSchema.safeParse(entry).success)) throw new Error("Repair malformed Trash records before removing tag references.");
    for (const entry of trash) if (entry.kind === "tag") knownIds.add(entry.tag.id);
    const changed = bookmarks.flatMap((bookmark) => {
      const current = Array.isArray(bookmark.tagIds) ? bookmark.tagIds : [];
      const tagIds = current.filter((id) => knownIds.has(id));
      return Array.isArray(bookmark.tagIds) && tagIds.length === current.length ? [] : [{ ...bookmark, tagIds, updatedAt: Math.max(Date.now(), (bookmark.updatedAt || 0) + 1) }];
    });
    await db.bookmarks.bulkPut(changed);
    return changed.length;
  });
}
