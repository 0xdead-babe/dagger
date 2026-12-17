import { explainsSnapshot } from "../db/journal";
import { db } from "../db/client";
import { canonicalMirrorJson, mirrorChecksum, mirrorRecordCount, validateMirrorData, type MirrorData } from "./snapshot";
import { decideReconciliation } from "./reconcile";

const STATE_KEY = "dagger:mirror-state";

interface DiskStatus {
  path: string;
  intervalMinutes: 0 | 60 | 1440;
  checksum: string | null;
  revision: number | null;
  writtenAt: string | null;
  recordCount: number;
  error: string | null;
}

interface DiskFile { checksum: string; data: MirrorData }
interface SavedState { diskPath: string | null; lastSyncedChecksum: string | null; pendingDirty: boolean; lastFlushAt: string | null }
export interface MirrorView {
  configured: boolean;
  state: "disconnected" | "checking" | "healthy" | "conflict" | "error" | "empty";
  path: string | null;
  intervalMinutes: number | null;
  diskChecksum: string | null;
  localChecksum: string | null;
  lastFlushAt: string | null;
  error: string | null;
}

async function readSnapshot(): Promise<MirrorData> {
  return db.transaction("r", db.bookmarks, db.tags, db.trash, async () => {
    const [bookmarks, tags, trash] = await Promise.all([
      db.bookmarks.toArray(), db.tags.toArray(), db.trash.toArray(),
    ]);
    return { bookmarks, tags, trash };
  });
}

async function readCheckpoint(disk?: DiskStatus) {
  return db.transaction("rw", db.tables, async () => {
    let base = await db.mirrorBase.get("base");
    const pending = base?.pendingWrite;
    // The proxy can finish a write just before the worker stops. A verified
    // match acknowledges only the edits included in that particular write.
    if (pending && disk?.path === pending.path && disk.checksum === pending.checksum) {
      await acknowledge(pending.path, pending.checksum, pending.through);
      base = await db.mirrorBase.get("base");
    }
    const [local, changes] = await Promise.all([readSnapshot(), db.changes.toArray()]);
    // Enrol the library before releasing the snapshot transaction. An edit
    // arriving during the first disk write must also be recoverable on restart.
    if (!base) await db.mirrorBase.put({ id: "base", path: "", checksum: "" });
    return { local, changes, base };
  });
}

async function acknowledge(path: string, checksum: string, through: number) {
  await db.transaction("rw", db.mirrorBase, db.changes, async () => {
    await db.mirrorBase.put({ id: "base", path, checksum });
    if (through) await db.changes.where("seq").belowOrEqual(through).delete();
  });
}

async function replaceEmptyDatabase(data: MirrorData): Promise<void> {
  validateMirrorData(data);
  await db.transaction("rw", db.bookmarks, db.tags, db.trash, async () => {
    const counts = await Promise.all([db.bookmarks.count(), db.tags.count(), db.trash.count()]);
    if (counts.some((count) => count > 0)) throw new Error("Browser data changed during recovery; review the mismatch.");
    await db.tags.bulkPut(data.tags);
    await db.bookmarks.bulkPut(data.bookmarks);
    await db.trash.bulkPut(data.trash);
  });
}

async function replaceDatabase(data: MirrorData, expectedLocal: MirrorData): Promise<void> {
  validateMirrorData(data);
  await db.transaction("rw", db.bookmarks, db.tags, db.trash, async () => {
    const [bookmarks, tags, trash] = await Promise.all([
      db.bookmarks.toArray(), db.tags.toArray(), db.trash.toArray(),
    ]);
    if (canonicalMirrorJson({ bookmarks, tags, trash }) !== canonicalMirrorJson(expectedLocal)) {
      throw new Error("Browser data changed during recovery. Review the mismatch again.");
    }
    await Promise.all([db.bookmarks.clear(), db.tags.clear(), db.trash.clear()]);
    await db.tags.bulkPut(data.tags);
    await db.bookmarks.bulkPut(data.bookmarks);
    await db.trash.bulkPut(data.trash);
  });
}

export class MirrorController {
  private connected = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private syncRequested = false;
  private running: Promise<void> | null = null;
  private mutationGeneration = 0;
  private unsavedMutation = false;
  private suppressMutations = false;
  private administrationBusy = false;
  private disk: DiskStatus | null = null;
  private view: MirrorView = { configured: false, state: "disconnected", path: null, intervalMinutes: null,
    diskChecksum: null, localChecksum: null, lastFlushAt: null, error: null };

  constructor(
    private readonly request: (action: string, fields?: Record<string, unknown>) => Promise<unknown>,
    private readonly publish: (view: MirrorView) => void,
  ) {}

  getView(): MirrorView { return this.view; }

  setConfigured(configured: boolean): void { this.setView({ configured }); }

  private setView(patch: Partial<MirrorView>): void {
    this.view = { ...this.view, ...patch };
    this.publish(this.view);
  }

  private async saved(): Promise<SavedState> {
    const value = (await chrome.storage.local.get(STATE_KEY))[STATE_KEY] as Partial<SavedState> | undefined;
    return {
      diskPath: typeof value?.diskPath === "string" ? value.diskPath : null,
      lastSyncedChecksum: typeof value?.lastSyncedChecksum === "string" ? value.lastSyncedChecksum : null,
      pendingDirty: value?.pendingDirty === true,
      lastFlushAt: typeof value?.lastFlushAt === "string" ? value.lastFlushAt : null,
    };
  }

  private async save(state: SavedState): Promise<void> {
    await chrome.storage.local.set({ [STATE_KEY]: state });
  }

  onConnected(): void {
    this.connected = true;
    this.setView({ configured: true, state: "checking", error: null });
    void this.schedule();
  }

  onDisconnected(error: string): void {
    this.connected = false;
    this.setView({ state: "disconnected", error });
  }

  async onMutation(): Promise<void> {
    if (this.suppressMutations) return;
    this.mutationGeneration++;
    this.unsavedMutation = true;
    try {
      const state = await this.saved();
      await this.save({ ...state, pendingDirty: true });
    } catch (error) {
      this.setView({ state: "error", error: "Could not record a pending disk write in extension storage." });
      throw error;
    }
    if (!this.flushTimer && this.connected) {
      this.flushTimer = setTimeout(() => { this.flushTimer = null; void this.schedule(); }, 250);
    }
  }

  schedule(): Promise<void> {
    if (!this.connected) return Promise.resolve();
    this.syncRequested = true;
    if (this.administrationBusy) return Promise.resolve();
    if (!this.running) {
      this.running = this.run().finally(() => {
        this.running = null;
        if (this.connected && this.syncRequested) void this.schedule();
      });
    }
    return this.running;
  }

  private async run(): Promise<void> {
    while (this.connected && this.syncRequested && !this.administrationBusy) {
      this.syncRequested = false;
      try { await this.reconcile(); }
      catch (error) {
        const message = error instanceof Error ? error.message : "Disk mirror check failed.";
        this.setView({ state: message.includes("Disk mirror changed") ? "conflict" : "error", error: message });
      }
    }
  }

  private async fetchStatus(): Promise<DiskStatus> {
    const status = await this.request("status") as DiskStatus;
    if (!status || typeof status.path !== "string" || typeof status.recordCount !== "number") {
      throw new Error("Proxy returned an invalid mirror status.");
    }
    this.disk = status;
    this.setView({ path: status.path, intervalMinutes: status.intervalMinutes,
      diskChecksum: status.checksum, error: status.error });
    if (status.error) throw new Error(status.error);
    return status;
  }

  private async readVerifiedDisk(expected: string): Promise<MirrorData> {
    const file = await this.request("read") as DiskFile | null;
    if (!file || file.checksum !== expected) throw new Error("Disk mirror changed during recovery.");
    const data = validateMirrorData(file.data);
    if (await mirrorChecksum(data) !== expected) throw new Error("Disk mirror checksum verification failed.");
    return data;
  }

  private async writeSnapshot(disk: DiskStatus, data: MirrorData, checksum: string, through: number) {
    const recorded = await db.mirrorBase.update("base", { pendingWrite: { path: disk.path, checksum, through } });
    if (!recorded) throw new Error("Could not record the pending disk write.");
    const result = await this.request("put", { data, checksum, expectedChecksum: disk.checksum }) as DiskStatus;
    if (result.path !== disk.path || result.checksum !== checksum || result.error) {
      throw new Error(result.error || "Disk did not confirm the snapshot path and checksum.");
    }
    return result;
  }

  private async reconcile(): Promise<void> {
    this.setView({ state: "checking", error: null });
    const disk = await this.fetchStatus();
    const generation = this.mutationGeneration;
    const { local, changes, base } = await readCheckpoint(disk);
    const localChecksum = await mirrorChecksum(local);
    const state = await this.saved();
    this.setView({ localChecksum, lastFlushAt: state.lastFlushAt });
    // Opening a fresh IndexedDB can broadcast a table mutation. Until there
    // is a synced baseline, only journal entries identify pending mirror edits.
    const hasBaseline = Boolean(base?.checksum || state.lastSyncedChecksum);
    let decision = decideReconciliation({
      localChecksum, localCount: mirrorRecordCount(local), diskChecksum: disk.checksum,
      diskCount: disk.recordCount, lastSyncedChecksum: base?.path === disk.path ? base.checksum : state.diskPath === disk.path ? state.lastSyncedChecksum : null,
      pendingDirty: changes.length > 0 || (hasBaseline && (state.pendingDirty || this.unsavedMutation)),
    });
    if (decision === "write" && disk.checksum && (
      base?.path !== disk.path || base.checksum !== disk.checksum ||
      !changes.length || !await explainsSnapshot(local, changes, disk.checksum)
    )) decision = "conflict";
    if (decision === "conflict") {
      this.setView({ state: "conflict", error: disk.checksum === null
        ? "A previously synced disk mirror is missing. Recover its previous copy or explicitly recreate it from browser data."
        : "Browser and disk copies differ. Choose which copy to keep in Recovery center." });
      return;
    }
    if (decision === "empty") {
      this.setView({ state: "empty", error: null });
      return;
    }
    if (decision === "restore") {
      const data = await this.readVerifiedDisk(disk.checksum!);
      this.suppressMutations = true;
      try { await replaceEmptyDatabase(data); }
      finally { this.suppressMutations = false; }
    }
    if (decision === "write") {
      this.disk = await this.writeSnapshot(disk, local, localChecksum, changes.at(-1)?.seq ?? 0);
    }
    const syncedChecksum = decision === "restore" ? disk.checksum! : localChecksum;
    await acknowledge(disk.path, syncedChecksum, changes.at(-1)?.seq ?? 0);
    const currentChecksum = this.mutationGeneration === generation ? syncedChecksum : await mirrorChecksum(await readSnapshot());
    const dirtyAgain = generation !== this.mutationGeneration || currentChecksum !== syncedChecksum;
    const lastFlushAt = decision === "write" ? this.disk?.writtenAt ?? null : disk.writtenAt ?? state.lastFlushAt;
    await this.save({ diskPath: disk.path, lastSyncedChecksum: syncedChecksum, pendingDirty: dirtyAgain, lastFlushAt });
    if (!dirtyAgain) this.unsavedMutation = false;
    this.setView({ state: dirtyAgain ? "checking" : "healthy", localChecksum: currentChecksum,
      diskChecksum: syncedChecksum, lastFlushAt, error: null });
    if (dirtyAgain) this.syncRequested = true;
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.administrationBusy) throw new Error("Another disk mirror action is already running.");
    this.administrationBusy = true;
    try { return await operation(); }
    finally {
      this.administrationBusy = false;
      if (this.connected && this.syncRequested) void this.schedule();
    }
  }

  async configure(path: string, intervalMinutes: number): Promise<MirrorView> {
    return this.exclusive(async () => {
      if (!this.connected) throw new Error("Connect to the proxy before configuring disk mirroring.");
      if (this.running) await this.running;
      const status = await this.request("configure", { path, intervalMinutes }) as DiskStatus;
      this.disk = status;
      this.setView({ state: "checking", path: status.path, intervalMinutes: status.intervalMinutes });
      void this.schedule();
      return this.getView();
    });
  }

  async resolveWithBrowser(): Promise<void> {
    return this.exclusive(async () => {
      if (!this.connected) throw new Error("Proxy is disconnected.");
      if (this.running) await this.running;
      const status = await this.fetchStatus();
      const { local: data, changes } = await readCheckpoint(status);
      const checksum = await mirrorChecksum(data);
      const generation = this.mutationGeneration;
      const result = await this.writeSnapshot(status, data, checksum, changes.at(-1)?.seq ?? 0);
      await acknowledge(status.path, checksum, changes.at(-1)?.seq ?? 0);
      const latestChecksum = await mirrorChecksum(await readSnapshot());
      const dirtyAgain = generation !== this.mutationGeneration || latestChecksum !== checksum;
      await this.save({ diskPath: status.path, lastSyncedChecksum: checksum, pendingDirty: dirtyAgain, lastFlushAt: result.writtenAt });
      if (!dirtyAgain) this.unsavedMutation = false;
      this.setView({ state: dirtyAgain ? "checking" : "healthy", localChecksum: latestChecksum, diskChecksum: checksum,
        lastFlushAt: result.writtenAt, error: null });
      if (dirtyAgain) void this.schedule();
    });
  }

  async resolveWithDisk(): Promise<string | null> {
    return this.exclusive(async () => {
      if (!this.connected) throw new Error("Proxy is disconnected.");
      if (this.running) await this.running;
      const status = await this.fetchStatus();
      if (!status.checksum) throw new Error("There is no disk snapshot to restore.");
      const data = await this.readVerifiedDisk(status.checksum);
      const { local, changes } = await readCheckpoint();
      const localChecksum = await mirrorChecksum(local);
      let archivePath: string | null = null;
      if (mirrorRecordCount(local) > 0 && localChecksum !== status.checksum) {
        const archive = await this.request("archive", { data: local, checksum: localChecksum }) as { path: string };
        if (typeof archive?.path !== "string") throw new Error("Proxy did not confirm the browser archive.");
        archivePath = archive.path;
      }
      this.suppressMutations = true;
      try { await replaceDatabase(data, local); }
      finally { this.suppressMutations = false; }
      await acknowledge(status.path, status.checksum, changes.at(-1)?.seq ?? 0);
      await this.save({ diskPath: status.path, lastSyncedChecksum: status.checksum, pendingDirty: false, lastFlushAt: status.writtenAt });
      this.unsavedMutation = false;
      this.setView({ state: "healthy", localChecksum: status.checksum, diskChecksum: status.checksum,
        lastFlushAt: status.writtenAt, error: null });
      return archivePath;
    });
  }

  async recoverPrevious(): Promise<MirrorView> {
    return this.exclusive(async () => {
      if (!this.connected) throw new Error("Proxy is disconnected.");
      if (this.running) await this.running;
      await this.request("restore_previous");
      this.setView({ state: "checking", error: null });
      void this.schedule();
      return this.getView();
    });
  }
}
