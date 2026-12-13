import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { BACKUP_LIMIT_BYTES, canonicalMirrorJson, mirrorRecordCount, validateMirrorData, type MirrorData } from "../src/durability/snapshot";

export const MIRROR_LIMIT_BYTES = BACKUP_LIMIT_BYTES;
export type MirrorInterval = 0 | 60 | 1440;

export interface MirrorStatus {
  path: string;
  intervalMinutes: MirrorInterval;
  checksum: string | null;
  revision: number | null;
  writtenAt: string | null;
  recordCount: number;
  error: string | null;
}

interface MirrorFile {
  format: "dagger-disk-mirror";
  version: 1;
  revision: number;
  writtenAt: string;
  checksum: string;
  data: MirrorData;
}

interface MirrorConfig { path: string; intervalMinutes: MirrorInterval }

function checksum(data: MirrorData): string {
  return createHash("sha256").update(canonicalMirrorJson(data)).digest("hex");
}

async function readJson(file: string): Promise<unknown | null> {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function writeAtomic(file: string, content: string | Uint8Array, beforeReplace?: () => Promise<void>): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const handle = await open(temporary, "wx", 0o600);
    created = true;
    try { await handle.writeFile(content); await handle.sync(); }
    finally { await handle.close(); }
    await beforeReplace?.();
    await rename(temporary, file);
    created = false;
    await syncDirectory(path.dirname(file));
  } finally {
    if (created) await unlink(temporary).catch(() => {});
  }
}

function isInterval(value: unknown): value is MirrorInterval {
  return value === 0 || value === 60 || value === 1440;
}

export class MirrorStore {
  private config: MirrorConfig;
  private readonly configFile: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: { configFile?: string; defaultPath?: string } = {}) {
    const configHome = process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config");
    this.configFile = options.configFile ?? path.join(configHome, "dagger", "mirror-config.json");
    this.config = { path: options.defaultPath ?? path.join(homedir(), "Documents", "dagger-bookmarks.json"), intervalMinutes: 60 };
  }

  async initialize(): Promise<void> {
    const saved = await readJson(this.configFile);
    if (saved !== null) {
      if (!saved || typeof saved !== "object") throw new Error("Invalid mirror configuration.");
      const value = saved as Record<string, unknown>;
      if (typeof value.path !== "string" || !path.isAbsolute(value.path) || !isInterval(value.intervalMinutes)) {
        throw new Error("Invalid mirror configuration.");
      }
      this.config = { path: value.path, intervalMinutes: value.intervalMinutes };
    }
  }

  private async prepareDestination(destination: string, createDefaultDocuments = false): Promise<void> {
    if (!path.isAbsolute(destination) || path.extname(destination).toLowerCase() !== ".json") {
      throw new Error("Choose an absolute .json file path for the disk mirror.");
    }
    const parent = path.dirname(destination);
    if (createDefaultDocuments && parent === path.join(homedir(), "Documents")) {
      await mkdir(parent, { recursive: true, mode: 0o700 });
    }
    const parentInfo = await stat(parent);
    if (!parentInfo.isDirectory()) throw new Error("Mirror destination parent is not a directory.");
    await access(parent, constants.W_OK);
    try {
      const targetInfo = await lstat(destination);
      if (!targetInfo.isFile() || targetInfo.isSymbolicLink()) throw new Error("Mirror destination must be a regular file, not a link.");

    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async readFile(file = this.config.path): Promise<MirrorFile | null> {
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("Mirror must be a regular file.");
      if (info.size > MIRROR_LIMIT_BYTES) throw new Error("Disk mirror exceeds the 50 MB safety limit.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const content = await readFile(file, "utf8");
    let value: unknown;
    try { value = JSON.parse(content); }
    catch { throw new Error("Invalid mirror JSON. Restore a verified recovery copy."); }
    if (!value || typeof value !== "object") throw new Error("Disk mirror is invalid JSON data.");
    const record = value as Record<string, unknown>;
    if (record.format !== "dagger-disk-mirror" || record.version !== 1 ||
      !Number.isSafeInteger(record.revision) || (record.revision as number) < 1 ||
      typeof record.writtenAt !== "string" || typeof record.checksum !== "string") {
      throw new Error("Disk mirror has an unsupported or invalid format.");
    }
    const data = validateMirrorData(record.data);
    if (checksum(data) !== record.checksum) throw new Error("Disk mirror checksum does not match its contents.");
    return value as MirrorFile;
  }

  private describe(mirror: MirrorFile | null): MirrorStatus {
    return {
      ...this.config,
      checksum: mirror?.checksum ?? null,
      revision: mirror?.revision ?? null,
      writtenAt: mirror?.writtenAt ?? null,
      recordCount: mirror ? mirrorRecordCount(mirror.data) : 0,
      error: null,
    };
  }

  async status(): Promise<MirrorStatus> {
    try {
      await this.prepareDestination(this.config.path, true);
      const mirror = await this.readFile();
      return this.describe(mirror);
    } catch (error) {
      return { ...this.config, checksum: null, revision: null, writtenAt: null, recordCount: 0,
        error: error instanceof Error ? error.message : "Cannot read disk mirror." };
    }
  }

  async configure(destination: string, intervalMinutes: number): Promise<MirrorStatus> {
    const work = async () => {
      if (!isInterval(intervalMinutes)) throw new Error("Choose on-change only, hourly, or daily verification.");
      await this.prepareDestination(destination);
      await this.readFile(destination);
      await mkdir(path.dirname(this.configFile), { recursive: true, mode: 0o700 });
      await writeAtomic(this.configFile, JSON.stringify({ path: destination, intervalMinutes }, null, 2));
      this.config = { path: destination, intervalMinutes };
      return this.status();
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => {});
    return result;
  }

  async readSnapshot(): Promise<MirrorFile | null> {
    await this.prepareDestination(this.config.path, true);
    return this.readFile();
  }

  async put(data: MirrorData, expectedChecksum: string | null, claimedChecksum: string): Promise<MirrorStatus> {
    const work = async () => {
      await this.prepareDestination(this.config.path, true);
      validateMirrorData(data);
      const actualChecksum = checksum(data);
      if (actualChecksum !== claimedChecksum) throw new Error("Browser snapshot checksum mismatch.");
      const current = await this.readFile();
      if ((current?.checksum ?? null) !== expectedChecksum) throw new Error("Disk mirror changed; review the mismatch before replacing it.");
      if (current?.checksum === actualChecksum) return this.describe(current);
      const file: MirrorFile = {
        format: "dagger-disk-mirror", version: 1,
        revision: (current?.revision ?? 0) + 1,
        writtenAt: new Date().toISOString(), checksum: actualChecksum, data,
      };
      const content = JSON.stringify(file) + "\n";
      if (Buffer.byteLength(content) > MIRROR_LIMIT_BYTES) throw new Error("Disk mirror exceeds the 50 MB safety limit.");
      await writeAtomic(this.config.path, content, async () => {
        if (!current) return;
        const previousTemp = `${this.config.path}.${randomUUID()}.previous.tmp`;
        try {
          await copyFile(this.config.path, previousTemp);
          const handle = await open(previousTemp, "r");
          try { await handle.sync(); } finally { await handle.close(); }
          const checkpoint = `${this.config.path}.day-${file.writtenAt.slice(0, 10)}.json`;
          try { await lstat(checkpoint); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            await writeAtomic(checkpoint, JSON.stringify(current));
          }
          await rename(previousTemp, `${this.config.path}.previous`);
          await syncDirectory(path.dirname(this.config.path));
        } finally { await unlink(previousTemp).catch(() => {}); }
      });
      if (!(await readFile(this.config.path)).equals(Buffer.from(content))) throw new Error("Disk mirror readback verification failed.");
      return this.describe(file);
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => {});
    return result;
  }

  async archive(data: MirrorData, claimedChecksum: string): Promise<{ path: string; checksum: string }> {
    const work = async () => {
      await this.prepareDestination(this.config.path, true);
      validateMirrorData(data);
      const actualChecksum = checksum(data);
      if (actualChecksum !== claimedChecksum) throw new Error("Browser archive checksum mismatch.");
      const content = JSON.stringify({ format: "dagger-disk-mirror", version: 1, revision: 1,
        writtenAt: new Date().toISOString(), checksum: actualChecksum, data }, null, 2) + "\n";
      if (Buffer.byteLength(content) > MIRROR_LIMIT_BYTES) throw new Error("Browser archive exceeds the 50 MB safety limit.");
      const archivePath = `${this.config.path}.browser-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}.json`;
      await writeAtomic(archivePath, content);
      return { path: archivePath, checksum: actualChecksum };
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => {});
    return result;
  }

  async restorePrevious(): Promise<MirrorStatus> {
    const work = async () => {
      const previousPath = `${this.config.path}.previous`;
      const previous = await this.readFile(previousPath);
      if (!previous) throw new Error("No previous disk snapshot is available.");
      let currentBytes: Buffer | null;
      try {
        const current = await lstat(this.config.path);
        if (!current.isFile() || current.size > MIRROR_LIMIT_BYTES) throw new Error("Cannot safely archive damaged mirror.");
        currentBytes = await readFile(this.config.path);
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        currentBytes = null;
      }
      if (currentBytes !== null) {
        const archivedPath = `${this.config.path}.damaged-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
        if (currentBytes.length > MIRROR_LIMIT_BYTES) throw new Error("Damaged disk file is too large to archive safely.");
        await writeAtomic(archivedPath, currentBytes);
      }
      await writeAtomic(this.config.path, JSON.stringify(previous));
      return this.status();
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => {});
    return result;
  }
}
