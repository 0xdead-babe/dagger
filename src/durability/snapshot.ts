import { z } from "zod";
import type { Bookmark, Tag, TrashEntry } from "../types/entities";
import { activeBookmarkSchema, tagSchema, trashSchema } from "../db/schema";

export const BACKUP_LIMIT_BYTES = 50 * 1024 * 1024;

export interface MirrorData {
  bookmarks: Bookmark[];
  tags: Tag[];
  trash: TrashEntry[];
}

const snapshotSchema = z.object({
  bookmarks: z.array(activeBookmarkSchema),
  tags: z.array(tagSchema),
  trash: z.array(trashSchema),
});

export function validateMirrorData(value: unknown): MirrorData {
  const parsed = snapshotSchema.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid library record at ${parsed.error.issues[0].path.join(".")}. Keep the original file for repair.`);
  for (const table of [parsed.data.bookmarks, parsed.data.tags, parsed.data.trash]) {
    const ids = table.map((item) => item.id);
    if (new Set(ids).size !== ids.length) throw new Error("Mirror contains duplicate record IDs.");
  }
  const { bookmarks, tags, trash } = parsed.data;
  const knownTags = new Set(tags.map(tag => tag.id));
  for (const item of trash) if (item.kind === "tag") knownTags.add(item.tag.id);
  for (const item of [...bookmarks, ...trash.flatMap(entry => entry.kind === "bookmark" ? [entry.bookmark] : [])]) {
    if (item.tagIds.some(id => !knownTags.has(id))) throw new Error(`Bookmark ${item.id} references an unknown tag. Keep the original file for repair.`);
  }
  return parsed.data;
}

export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => compare(a, b)).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalMirrorJson(data: MirrorData): string {
  const byId = <T extends { id: string }>(items: T[]) => [...items].sort((a, b) => compare(a.id, b.id));
  return JSON.stringify(canonical({
    bookmarks: byId(data.bookmarks),
    tags: byId(data.tags),
    trash: byId(data.trash),
  }));
}

export async function mirrorChecksum(data: MirrorData): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalMirrorJson(data));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function mirrorRecordCount(data: MirrorData): number {
  return data.bookmarks.length + data.tags.length + data.trash.length;
}
