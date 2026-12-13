import { db, libraryWrite } from "./client";
import type { Bookmark } from "../types/entities";
import { activeBookmarkSchema } from "./schema";
import { moveBookmarkToTrash } from "./trash";

type Fields = Omit<Bookmark, "id" | "createdAt" | "updatedAt">;

async function validateTagIds(ids: string[]) {
  if ((await db.tags.bulkGet(ids)).some(tag => !tag)) throw new Error("A selected tag was removed. Reload the bookmark before saving.");
}

export function addBookmark(data: Fields): Promise<string> {
  return libraryWrite(async () => {
    const now = Date.now();
    const bookmark = activeBookmarkSchema.parse({ ...data, id: crypto.randomUUID(), createdAt: now, updatedAt: now });
    await validateTagIds(bookmark.tagIds);
    await db.bookmarks.add(bookmark);
    return bookmark.id;
  });
}

export function updateBookmark(id: string, data: Partial<Fields>, expectedUpdatedAt?: number): Promise<void> {
  return libraryWrite(async () => {
    const current = await db.bookmarks.get(id);
    if (!current) throw new Error("Bookmark not found.");
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== current.updatedAt) {
      throw new Error("This bookmark changed while you were editing. Reopen it to review the latest version.");
    }
    if (data.tagIds) await validateTagIds(data.tagIds.filter(tag => !current.tagIds?.includes(tag)));
    const next = activeBookmarkSchema.parse({ ...current, ...data, id, createdAt: current.createdAt,
      updatedAt: Math.max(Date.now(), current.updatedAt + 1) });
    await db.bookmarks.put(next);
  });
}

export const deleteBookmark = moveBookmarkToTrash;
