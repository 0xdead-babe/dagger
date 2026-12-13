import { tagSchema } from "./schema";
import { db, libraryWrite } from "./client";
import { type Tag } from "../types/entities";
import { moveTagToTrash } from "./trash";

export const addTag = async (
  data: Omit<Tag, "id" | "createdAt">,
): Promise<string> => {
  const id = crypto.randomUUID();
  const tag: Tag = {
    ...data,
    id,
    createdAt: Date.now(),
  };

  await libraryWrite(() => db.tags.add(tagSchema.parse(tag)));
  return id;
};

export const updateTag = async (
  id: string,
  data: Partial<Omit<Tag, "id" | "createdAt">>,
): Promise<void> => {
  await libraryWrite(async () => {
    const current = await db.tags.get(id);
    if (!current) throw new Error("Tag not found.");
    await db.tags.put(tagSchema.parse({ ...current, ...data, id }));
  });
};

export const deleteTag = async (id: string): Promise<void> => {
  await moveTagToTrash(id);
};
