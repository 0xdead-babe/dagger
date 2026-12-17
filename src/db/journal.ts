import Dexie, { type Table, type Transaction } from "dexie";
import type { Bookmark, Tag, TrashEntry } from "../types/entities";
import { canonical, mirrorChecksum, type MirrorData } from "../durability/snapshot";

type Row = Bookmark | Tag | TrashEntry;
export interface LibraryChange {
  seq?: number;
  table: keyof MirrorData;
  id: string;
  before: Row | null;
  after: Row | null;
}
export interface MirrorBase {
  id: "base";
  path: string;
  checksum: string;
  pendingWrite?: { path: string; checksum: string; through: number };
}
export const trackedWrites = new WeakSet<IDBTransaction>();

// The change record and its domain write share the same native transaction.
// Recovery and out-of-band edits are deliberately outside the intent journal.
export function journalTable<T extends Row>(table: Table<T>, name: keyof MirrorData) {
  function record(tx: Transaction, before: T | null, after: T | null) {
    if (!trackedWrites.has(tx.idbtrans)) return;
    tx.idbtrans.objectStore("changes").add({ table: name, id: (after ?? before)!.id, before, after });
  }
  table.hook("creating", (_key, row, tx) => { record(tx, null, row); });
  table.hook("deleting", (_key, row, tx) => { if (row) record(tx, row, null); });
  table.hook("updating", (changes, _key, row, tx) => {
    if (!trackedWrites.has(tx.idbtrans)) return;
    const next = structuredClone(row);
    for (const [path, value] of Object.entries(changes)) Dexie.setByKeyPath(next, path, value);
    record(tx, row, next);
  });
}

// Work backwards from the browser snapshot. Every changed row must have the
// recorded final value, and undoing all intended writes must reproduce disk.
export async function explainsSnapshot(data: MirrorData, changes: LibraryChange[], checksum: string) {
  const tables = new Map<keyof MirrorData, Map<string, Row>>();
  for (const name of ["bookmarks", "tags", "trash"] as const) {
    tables.set(name, new Map(data[name].map(row => [row.id, row] as const)));
  }
  for (let i = changes.length - 1; i >= 0; i--) {
    const change = changes[i];
    const table = tables.get(change.table)!;
    if (JSON.stringify(canonical(table.get(change.id) ?? null)) !== JSON.stringify(canonical(change.after))) return false;
    if (change.before) table.set(change.id, change.before);
    else table.delete(change.id);
  }
  const prior = Object.fromEntries([...tables].map(([name, rows]) => [name, [...rows.values()]])) as unknown as MirrorData;
  return await mirrorChecksum(prior) === checksum;
}
