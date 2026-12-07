import type { Storage } from "unstorage";
import type { SkillManifest } from "@mcp-market/sdk/skills";

export interface RefRecord {
  commit: string;
  etag?: string;
  checkedAt: string;
}

interface RefreshLock {
  owner: string;
  startedAt: number;
}

const DEFAULT_BASE = "pstack:v1";
const LOCK_TTL_MS = 5 * 60_000;
const BLOB_WRITE_CONCURRENCY = 24;

function refKey(ref: string): string {
  return encodeURIComponent(ref);
}

function blobHex(digest: string): string {
  const match = /^sha256:([0-9a-f]{64})$/.exec(digest);
  if (!match) throw new Error(`invalid digest: ${digest}`);
  return match[1]!;
}

/**
 * Cache layout (all keys are below a configurable prefix):
 *
 *   <base>:refs:<encoded-ref>          -> RefRecord
 *   <base>:commits:<commit>:manifest   -> SkillManifest
 *   <base>:blobs:<sha256-hex>          -> raw bytes
 *   <base>:lock:refresh                -> RefreshLock
 *
 * Blobs and manifests are immutable and content-addressed. The ref pointer is
 * written last, so readers never resolve a ref to a half-written commit.
 */
export class PstackCache {
  private readonly storage: Storage;
  private readonly base: string;
  private readonly lockTtlMs: number;

  constructor(storage: Storage, base = DEFAULT_BASE, lockTtlMs = LOCK_TTL_MS) {
    this.storage = storage;
    this.base = base;
    this.lockTtlMs = lockTtlMs;
  }

  refKey(ref: string): string {
    return `${this.base}:refs:${refKey(ref)}`;
  }

  async getRef(ref: string): Promise<RefRecord | null> {
    return await this.storage.getItem<RefRecord>(this.refKey(ref));
  }

  async setRef(ref: string, record: RefRecord): Promise<void> {
    await this.storage.setItem(this.refKey(ref), record);
  }

  private manifestKey(commit: string): string {
    return `${this.base}:commits:${commit}:manifest`;
  }

  private blobKey(digest: string): string {
    return `${this.base}:blobs:${blobHex(digest)}`;
  }

  async hasManifest(commit: string): Promise<boolean> {
    return await this.storage.hasItem(this.manifestKey(commit));
  }

  async getManifest(commit: string): Promise<SkillManifest | null> {
    return await this.storage.getItem<SkillManifest>(this.manifestKey(commit));
  }

  async getBlob(digest: string): Promise<Uint8Array | null> {
    const value = await this.storage.getItemRaw<unknown>(this.blobKey(digest));
    if (value === null || value === undefined) return null;
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    throw new Error(`cached blob ${digest} is not binary`);
  }

  /**
   * Content-addressed blobs are immutable, so a previous attempt that ran out
   * of time has already stored most of them. One list call is much cheaper
   * than re-uploading a few hundred files.
   */
  private async existingBlobKeys(): Promise<Set<string>> {
    const prefix = `${this.base}:blobs:`;
    try {
      const keys = await this.storage.getKeys(prefix);
      return new Set(
        keys
          .filter((key) => key.startsWith(prefix))
          .map((key) => key.slice(prefix.length)),
      );
    } catch {
      return new Set();
    }
  }

  async putSnapshot(
    manifest: SkillManifest,
    blobs: Map<string, Uint8Array>,
  ): Promise<void> {
    // Netlify Blobs charges one round trip per key. Writing a few hundred
    // files sequentially can exceed a function timeout, so fan out while
    // keeping the manifest write strictly after every blob.
    const existing = await this.existingBlobKeys();
    const entries = [...blobs].filter(
      ([digest]) => !existing.has(blobHex(digest)),
    );
    let next = 0;
    const workers = Array.from(
      { length: Math.min(BLOB_WRITE_CONCURRENCY, entries.length) },
      async () => {
        while (true) {
          const index = next++;
          if (index >= entries.length) return;
          const [digest, bytes] = entries[index]!;
          await this.storage.setItemRaw(this.blobKey(digest), bytes);
        }
      },
    );
    await Promise.all(workers);
    await this.storage.setItem(this.manifestKey(manifest.source.commit), manifest);
  }

  async acquireRefreshLock(owner: string): Promise<boolean> {
    const lock = await this.storage.getItem<RefreshLock>(`${this.base}:lock:refresh`);
    const now = Date.now();
    if (lock && now - lock.startedAt < this.lockTtlMs) return false;
    await this.storage.setItem(`${this.base}:lock:refresh`, {
      owner,
      startedAt: now,
    } satisfies RefreshLock);
    return true;
  }

  async releaseRefreshLock(owner: string): Promise<void> {
    const lock = await this.storage.getItem<RefreshLock>(`${this.base}:lock:refresh`);
    if (lock?.owner === owner) {
      await this.storage.removeItem(`${this.base}:lock:refresh`);
    }
  }
}
