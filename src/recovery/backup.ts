import { db } from "../db/client";
import { BACKUP_LIMIT_BYTES, mirrorChecksum, validateMirrorData } from "../durability/snapshot";
import { recordExportRequest } from "./reminders";

async function readLibrary() {
  return db.transaction("r", db.bookmarks, db.tags, db.trash, async () => {
    const [bookmarks, tags, trash] = await Promise.all([db.bookmarks.toArray(), db.tags.toArray(), db.trash.toArray()]);
    return { bookmarks, tags, trash };
  });
}

export async function createBackupData() {
  const data = validateMirrorData(await readLibrary());
  return { format: "dagger-backup", version: 2, exportedAt: new Date().toISOString(),
    checksum: await mirrorChecksum(data), data };
}

export type BackupData = Awaited<ReturnType<typeof createBackupData>>;

export function downloadFile(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  try {
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

export async function downloadBackup(): Promise<void> {
  const blob = new Blob([JSON.stringify(await createBackupData())], { type: "application/json" });
  if (blob.size > BACKUP_LIMIT_BYTES) throw new Error("Full backup exceeds the supported 50 MiB restore limit. Download original records in Recovery center for offline transfer or repair.");
  downloadFile(blob, `dagger-backup-${new Date().toISOString().slice(0, 10)}.json`);
  recordExportRequest();
}

export async function downloadRepairCopy() {
  const data = await readLibrary();
  const raw = JSON.stringify({ format: "dagger-repair-copy", version: 1, data });
  downloadFile(new Blob([raw], { type: "application/json" }), "dagger-original-records.json");
}
