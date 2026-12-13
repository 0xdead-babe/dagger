import Dexie, { type Table } from "dexie";
import type { Bookmark, Tag, TrashEntry } from "../types/entities";
import { journalTable, trackedWrites, type LibraryChange, type MirrorBase } from "./journal";

export class BookmarkDB extends Dexie {
  bookmarks!: Table<Bookmark>;
  tags!: Table<Tag>;
  trash!: Table<TrashEntry>;

  changes!: Table<LibraryChange, number>;
  mirrorBase!: Table<MirrorBase, string>;

  constructor(name = "BookmarkDB") {
    super(name, { chromeTransactionDurability: "strict" });
    this.version(2).stores({
      bookmarks: "id, url, title, *tagIds, createdAt",
      tags: "id, name, createdAt",
    });
    this.version(3).stores({
      bookmarks: "id, url, title, *tagIds, createdAt, pinned",
      tags: "id, name, createdAt",
    });
    this.version(4).stores({
      bookmarks: "id, url, title, *tagIds, createdAt, pinned",
      tags: "id, name, createdAt",
      trash: "id, kind, deletedAt",
    });
    this.version(5).stores({ changes: "++seq", mirrorBase: "id" });
    journalTable(this.bookmarks, "bookmarks");
    journalTable(this.tags, "tags");
    journalTable(this.trash, "trash");
  }
}

export const db = new BookmarkDB();

export function libraryWrite<T>(operation: () => Promise<T>): Promise<T> {
  return db.transaction("rw", db.tables, async tx => {
    if (await db.mirrorBase.get("base")) trackedWrites.add(tx.idbtrans);
    return operation();
  });
}

export function libraryMutation(parts: Record<string, unknown>) {
  return Object.keys(parts).some(key => /\/(bookmarks|tags|trash)\//.test(key));
}
