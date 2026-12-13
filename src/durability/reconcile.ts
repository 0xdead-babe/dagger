export type Reconciliation = "same" | "write" | "restore" | "conflict" | "empty";

export function decideReconciliation(input: {
  localChecksum: string;
  localCount: number;
  diskChecksum: string | null;
  diskCount: number;
  lastSyncedChecksum: string | null;
  pendingDirty: boolean;
}): Reconciliation {
  const { localChecksum, localCount, diskChecksum, diskCount, lastSyncedChecksum, pendingDirty } = input;
  if (diskChecksum === null) {
    if (lastSyncedChecksum !== null) return "conflict";
    return localCount > 0 ? "write" : "empty";
  }
  if (localChecksum === diskChecksum) return "same";
  if (localCount === 0 && diskCount > 0) return pendingDirty ? "conflict" : "restore";
  if (pendingDirty && lastSyncedChecksum === diskChecksum) return "write";
  return "conflict";
}
