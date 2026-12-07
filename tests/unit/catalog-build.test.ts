import { cp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildRegistry } from "@mcp-market/compiler";
import { createFsStorage } from "@mcp-market/registry/fs";
import { cleanup, makeTempDir, repoRoot } from "../helpers/build.js";

it("publishes exact per-version records, keeps filtered siblings and retires removed definitions", async () => {
  const rootDir = await makeTempDir("registry-release-");
  const registryDir = join(rootDir, "registry-data");
  const storage = createFsStorage(registryDir);
  const read = () => storage.getCatalog!();
  try {
    for (const part of ["packages/shell", "mcps/echo", "mcps/openspec"]) {
      const dir = join(rootDir, part);
      await mkdir(dir, { recursive: true });
      await cp(join(repoRoot, part, "src"), join(dir, "src"), {
        recursive: true,
      });
      await symlink(
        join(repoRoot, part, "node_modules"),
        join(dir, "node_modules"),
        "junction",
      );
    }
    await buildRegistry({ rootDir });
    const first = (await read())!;
    expect(first).toHaveLength(2);
    const original = first.find((r) => r.id === "echo")!;
    const other = first.find((r) => r.id === "openspec")!;
    expect(other.requiredEnv).toEqual([]);
    expect(other.serviceUrlEnv).toBeUndefined();

    // An empty output directory must still generate the same package version.
    const clean = await buildRegistry({
      rootDir,
      filter: "echo",
      registryDir: join(rootDir, "clean"),
    });
    expect(clean.builds[0]!.version).toBe(original.version);

    const file = join(rootDir, "mcps/echo/src/index.ts");
    const source = await readFile(file, "utf8");
    await writeFile(
      file,
      source.replace(
        'name: "echo",',
        'name: "echo", requiredEnv: ["EXAMPLE_KEY"],',
      ),
    );
    await buildRegistry({ rootDir, filter: "echo" });
    const rows = (await read())!;
    expect(rows).toHaveLength(3);
    expect(rows).toContainEqual(other);
    expect(rows.find((r) => r.version === original.version)).toMatchObject({
      isLatest: false,
      requiredEnv: [],
      publishedAt: original.publishedAt,
    });
    const next = rows.find((r) => r.id === "echo" && r.isLatest)!;
    expect(next.version).not.toBe(original.version);
    expect(next.requiredEnv).toEqual(["EXAMPLE_KEY"]);

    await writeFile(file, source);
    await buildRegistry({ rootDir, filter: "echo" });
    expect(
      (await read())!.find((r) => r.id === "echo" && r.isLatest)?.version,
    ).toBe(original.version);
    await rm(join(rootDir, "mcps/echo"), { recursive: true });
    await buildRegistry({ rootDir });
    const remaining = (await read())!;
    expect(remaining.filter((r) => r.status === "active")).toEqual([other]);
    expect(remaining.filter((r) => r.status === "deleted")).toHaveLength(2);
  } finally {
    await cleanup(rootDir);
  }
});
