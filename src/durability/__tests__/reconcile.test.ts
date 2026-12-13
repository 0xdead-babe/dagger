import { describe, expect, it } from "vitest";
import { decideReconciliation } from "../reconcile";

const base = { localChecksum: "browser", localCount: 1, diskChecksum: "disk", diskCount: 1,
  lastSyncedChecksum: null, pendingDirty: false };

describe("disk reconciliation", () => {
  it("initializes a new disk copy from existing browser data", () => {
    expect(decideReconciliation({ ...base, diskChecksum: null, diskCount: 0 })).toBe("write");
    expect(decideReconciliation({ ...base, diskChecksum: null, diskCount: 0,
      lastSyncedChecksum: "previous" })).toBe("conflict");
  });

  it("restores a valid disk copy when IndexedDB is empty and there are no pending writes", () => {
    expect(decideReconciliation({ ...base, localCount: 0 })).toBe("restore");
  });

  it("requires review before an empty local library can replace a nonempty disk copy", () => {
    expect(decideReconciliation({ ...base, localCount: 0, pendingDirty: true,
      lastSyncedChecksum: "disk" })).toBe("conflict");
  });

  it("refuses to overwrite divergent nonempty copies", () => {
    expect(decideReconciliation(base)).toBe("conflict");
    expect(decideReconciliation({ ...base, lastSyncedChecksum: "disk" })).toBe("conflict");
  });

  it("uploads offline edits only when the disk still matches the last synced checksum", () => {
    expect(decideReconciliation({ ...base, lastSyncedChecksum: "disk", pendingDirty: true })).toBe("write");
    expect(decideReconciliation({ ...base, lastSyncedChecksum: "older", pendingDirty: true })).toBe("conflict");
  });
});
