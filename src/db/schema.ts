import { z } from "zod";
import { isSafeBookmarkUrl } from "../utils/url";

const text = z.string().refine(value => value.trim().length > 0);
const timestamp = z.number().int().nonnegative();
const placement = z.object({
  key: text, parent: z.string(), index: timestamp,
});
export const tagSchema = z.object({
  id: text, name: text, color: z.string().optional(), createdAt: timestamp,
  browserFolder: placement.optional(),
}).passthrough();
export const bookmarkSchema = z.object({
  id: text, url: text, title: text, description: z.string().optional(),
  favicon: z.string().optional(), tagIds: z.array(text), read: z.boolean().optional(),
  pinned: z.boolean().optional(), createdAt: timestamp, updatedAt: timestamp,
  browserNode: placement.optional(),
}).passthrough();
export const activeBookmarkSchema = bookmarkSchema.extend({
  url: text.refine(isSafeBookmarkUrl, "Bookmark URL must use HTTP or HTTPS."),
});
export const trashSchema = z.discriminatedUnion("kind", [
  z.object({ id: text, kind: z.literal("bookmark"), deletedAt: timestamp, bookmark: bookmarkSchema }).passthrough(),
  z.object({ id: text, kind: z.literal("tag"), deletedAt: timestamp, tag: tagSchema, affectedBookmarkIds: z.array(text) }).passthrough(),
]);
