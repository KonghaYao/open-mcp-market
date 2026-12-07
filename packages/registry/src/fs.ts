import { catalogFile, type Release } from "./catalog.js";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import type { RegistryStorage, TarballStream } from "./index.js";

function safeSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0")
  );
}

function inside(base: string, target: string): boolean {
  if (isAbsolute(relative(base, target)) || relative(base, target).startsWith("..")) {
    return false;
  }
  return true;
}

function resolveInside(base: string, ...parts: string[]): string | null {
  if (!parts.every(safeSegment)) return null;
  const target = resolve(base, ...parts);
  return inside(resolve(base), target) ? target : null;
}

/**
 * Filesystem-backed storage for the default Node deployment.
 * Reads registry.json, packuments/<id>.json and tarballs/<id>/<file>.tgz.
 */
export function createFsStorage(root: string): RegistryStorage {
  const packumentsDir = join(root, "packuments");
  const tarballsDir = join(root, "tarballs");

  return {
    async getCatalog() {
      try {
        return JSON.parse(await readFile(join(root, catalogFile), "utf8")) as Release[];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async getPackument(id: string): Promise<Uint8Array | null> {
      const file = resolveInside(packumentsDir, `${id}.json`);
      if (!file) return null;
      try {
        const info = await lstat(file);
        if (!info.isFile()) return null;
        return await readFile(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },

    async getTarball(
      id: string,
      filename: string,
    ): Promise<TarballStream | null> {
      const file = resolveInside(tarballsDir, id, filename);
      if (!file) return null;
      try {
        const info = await lstat(file);
        if (!info.isFile()) return null;
        return {
          size: info.size,
          open(): ReadableStream<Uint8Array> {
            return Readable.toWeb(
              createReadStream(file),
            ) as ReadableStream<Uint8Array>;
          },
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
  };
}
