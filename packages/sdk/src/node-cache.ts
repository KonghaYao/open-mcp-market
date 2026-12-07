import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  CachedSkillManifest,
  SkillManifestCache,
} from "./client.js";

const CACHE_VERSION = "v1";

export interface FileSkillCacheOptions {
  /** Directory name under `mcp-market`, e.g. `openspec-skills`. */
  namespace: string;
  /** Environment variable that overrides the cache root. */
  envVar?: string;
  /** Explicit cache root; takes precedence over the environment. */
  root?: string;
}

function digestHex(digest: string): string {
  const match = /^sha256:([0-9a-f]{64})$/.exec(digest);
  if (!match) throw new Error(`invalid skill digest: ${digest}`);
  return match[1]!;
}

function defaultCacheRoot(options: FileSkillCacheOptions): string {
  if (options.root) return options.root;
  const configured =
    options.envVar === undefined ? undefined : process.env[options.envVar];
  if (configured) return configured;
  const xdg = process.env.XDG_CACHE_HOME;
  if (xdg) return join(xdg, "mcp-market", options.namespace);
  return join(homedir(), ".cache", "mcp-market", options.namespace);
}

async function atomicWrite(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * Client cache layout:
 *
 *   <root>/v1/manifest.json       -> { etag, manifest }
 *   <root>/v1/blobs/<sha256>      -> raw bytes
 *
 * Blobs are content-addressed and verified by the sync client before being
 * written. Atomic renames keep concurrent MCP processes from observing a
 * partially written file.
 *
 * The cache root resolves to `options.root`, then `process.env[envVar]`, then
 * `$XDG_CACHE_HOME/mcp-market/<namespace>`, then
 * `~/.cache/mcp-market/<namespace>`.
 */
export function createFileSkillCache(
  options: FileSkillCacheOptions,
): SkillManifestCache {
  const base = join(defaultCacheRoot(options), CACHE_VERSION);
  const manifestPath = join(base, "manifest.json");
  const blobsDir = join(base, "blobs");

  return {
    async readManifest() {
      let raw: string;
      try {
        raw = await readFile(manifestPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      try {
        const parsed = JSON.parse(raw) as CachedSkillManifest;
        if (typeof parsed.etag !== "string" || !parsed.manifest) return undefined;
        return parsed;
      } catch {
        return undefined;
      }
    },

    async writeManifest(value) {
      await atomicWrite(manifestPath, `${JSON.stringify(value)}\n`);
    },

    async readBlob(digest) {
      const hex = digestHex(digest);
      let bytes: Buffer;
      try {
        bytes = await readFile(join(blobsDir, hex));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (actual !== hex) {
        await unlink(join(blobsDir, hex)).catch(() => undefined);
        return undefined;
      }
      return new Uint8Array(bytes);
    },

    async writeBlob(digest, bytes) {
      const hex = digestHex(digest);
      await atomicWrite(join(blobsDir, hex), bytes);
    },
  };
}
