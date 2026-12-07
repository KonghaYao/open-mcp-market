import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { catalogFile, type Release } from "@mcp-market/registry/catalog";
import type { BuiltMcp } from "./index.js";

// Hash the staged package before inserting the version into either JSON file.
// The two 48-bit integers are valid, exact npm SemVer components even on clean CI.
export async function contentVersion(
  dir: string,
  metadata: unknown,
): Promise<string> {
  const hash = createHash("sha256").update(JSON.stringify(metadata));
  async function visit(relative: string) {
    for (const name of (await readdir(join(dir, relative))).sort()) {
      const path = relative ? `${relative}/${name}` : name;
      const file = join(dir, path);
      const info = await stat(file);
      if (info.isDirectory()) {
        await visit(path);
      } else {
        const digest = createHash("sha256")
          .update(await readFile(file))
          .digest("hex");
        hash.update(JSON.stringify([path, Boolean(info.mode & 0o111), digest]));
      }
    }
  }
  await visit("");
  const digest = hash.digest();
  return `0.${digest.readUIntBE(0, 6)}.${digest.readUIntBE(6, 6)}`;
}

async function readOptional<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// Keep historical records only while their exact npm artifacts are available.
// Never synthesize old dependencies from the current version of a manifest.
export async function nextCatalog(
  dir: string,
  internalIds: Set<string>,
  builds: BuiltMcp[],
): Promise<Release[]> {
  const previous =
    (await readOptional<Release[]>(join(dir, catalogFile))) ?? [];
  const now = new Date().toISOString();
  const rows = new Map(
    previous.map((row) => [`${row.id}@${row.version}`, row]),
  );
  for (const { registryManifest: m } of builds) {
    const key = `${m.id}@${m.version}`;
    const old = rows.get(key);
    rows.set(key, {
      id: m.id,
      identifier: m.packageName,
      description: m.description ?? m.id,
      version: m.version,
      requiredEnv: m.requiredEnv,
      ...(m.serviceUrlEnv ? { serviceUrlEnv: m.serviceUrlEnv } : {}),
      status: "active",
      isLatest: true,
      publishedAt: old?.publishedAt ?? now,
      updatedAt: old?.status === "active" && old.isLatest ? old.updatedAt : now,
    });
  }

  const available = new Map<string, { latest: string; files: Set<string> }>();
  for (const id of internalIds) {
    const pack = await readOptional<{
      "dist-tags": { latest: string };
      versions: Record<string, unknown>;
    }>(join(dir, "packuments", `${id}.json`));
    if (!pack) continue; // A filtered build may not have built this package yet.
    const files = new Set(await readdir(join(dir, "tarballs", id)));
    available.set(id, {
      latest: pack["dist-tags"].latest,
      files: new Set(
        Object.keys(pack.versions).filter((v) => files.has(`${id}-${v}.tgz`)),
      ),
    });
  }
  return Array.from(rows.values(), (row) => {
    const pack = available.get(row.id);
    const status = pack?.files.has(row.version) ? "active" : "deleted";
    const isLatest = status === "active" && pack?.latest === row.version;
    return status === row.status && isLatest === row.isLatest
      ? row
      : { ...row, status, isLatest, updatedAt: now };
  });
}
