import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { buildRegistry, validateMcpDefinition } from "@mcp-market/compiler";
import {
  buildEchoInto,
  cleanup,
  extractPackage,
  makeTempDir,
  readJson,
  repoRoot,
} from "../helpers/build.js";

let tempRoot: string;
let version: string;
let tarballPath: string;
let packumentPath: string;

beforeAll(async () => {
  tempRoot = await makeTempDir("mcp-compiler-test-");
  const built = await buildEchoInto(tempRoot);
  version = built.version;
  tarballPath = built.tarballPath;
  packumentPath = built.packumentPath;
});

afterAll(async () => {
  await cleanup(tempRoot);
});

describe("compiler output", () => {
  it("produces a valid packument, tarball, package.json and manifest", async () => {
    const packument = await readJson(packumentPath);
    expect(packument.name).toBe("@mcp-market/echo");
    expect(packument["dist-tags"].latest).toBe(version);
    expect(version).toMatch(/^0\.0\.\d+$/);

    const entry = packument.versions[version];
    expect(entry.name).toBe("@mcp-market/echo");
    expect(entry.version).toBe(version);
    expect(entry.bin).toEqual({
      "mcp-market-echo": "dist/shell.mjs",
    });
    expect(entry.engines).toEqual({ node: ">=22" });
    expect(entry.dist.tarball).toBe(
      `/@mcp-market/echo/-/echo-${version}.tgz`,
    );

    const bytes = await readFile(tarballPath);
    const integrity = `sha512-${createHash("sha512")
      .update(bytes)
      .digest("base64")}`;
    const shasum = createHash("sha1").update(bytes).digest("hex");
    expect(entry.dist.integrity).toBe(integrity);
    expect(entry.dist.shasum).toBe(shasum);
    expect(await stat(tarballPath)).toBeTruthy();

    const extractDir = await makeTempDir("mcp-compiler-extract-");
    try {
      const packageDir = await extractPackage(tarballPath, extractDir);
      const packageJson = await readJson(join(packageDir, "package.json"));
      expect(packageJson.name).toBe("@mcp-market/echo");
      expect(packageJson.version).toBe(version);
      expect(packageJson.type).toBe("module");
      expect(packageJson.files).toEqual(["dist"]);
      expect(packageJson.bin).toEqual({
        "mcp-market-echo": "dist/shell.mjs",
      });
      expect(packageJson.engines).toEqual({ node: ">=22" });

      const manifest = await readJson(
        join(packageDir, "dist", "manifest.json"),
      );
      expect(manifest).toMatchObject({
        id: "echo",
        packageName: "@mcp-market/echo",
        version,
        requiredEnv: [],
      });
      expect(manifest.tools).toHaveLength(1);
      expect(manifest.tools[0].name).toBe("echo");
      expect(manifest.tools[0].inputSchema).toMatchObject({
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      });

      const shell = await readFile(
        join(packageDir, "dist", "shell.mjs"),
        "utf8",
      );
      expect(shell.startsWith("#!/usr/bin/env node\n")).toBe(true);
      expect(shell).toContain("./mcp.mjs");
      expect(shell).not.toContain("const manifest = { id: \"echo\"");

      const mcp = await readFile(join(packageDir, "dist", "mcp.mjs"), "utf8");
      expect(mcp).toContain('name: "echo"');
      expect(mcp.length).toBeGreaterThan(1000);
    } finally {
      await cleanup(extractDir);
    }
  });

  it("advances latest on rebuild and keeps old versions", async () => {
    const previous = await readJson(packumentPath);
    const second = await buildRegistry({
      rootDir: repoRoot,
      filter: "echo",
      registryDir: join(tempRoot, "registry-data"),
    });
    const nextVersion = second.builds[0]!.version;
    expect(Number(nextVersion.split(".")[2])).toBeGreaterThan(
      Number(version.split(".")[2]),
    );

    const packument = await readJson(packumentPath);
    expect(packument["dist-tags"].latest).toBe(nextVersion);
    expect(packument.versions[version]).toEqual(previous.versions[version]);
    expect(packument.versions[nextVersion].version).toBe(nextVersion);
    expect(Object.keys(packument.versions)).toHaveLength(2);

    for (const current of [version, nextVersion]) {
      const file = join(
        tempRoot,
        "registry-data",
        "tarballs",
        "echo",
        `echo-${current}.tgz`,
      );
      expect((await stat(file)).isFile()).toBe(true);
    }
  });

  it("rejects an unknown --filter target", async () => {
    await expect(
      buildRegistry({
        rootDir: repoRoot,
        filter: "does-not-exist",
        registryDir: join(tempRoot, "another-registry"),
      }),
    ).rejects.toThrow(/No MCP named "does-not-exist"/);
  });
});

describe("definition validation", () => {
  it("rejects a definition whose name differs from its directory", () => {
    const definition = {
      name: "echo-code",
      tools: [
        {
          name: "echo",
          inputSchema: {},
          handler: () => ({ content: [] }),
        },
      ],
    };

    expect(() => validateMcpDefinition(definition, "echo")).toThrow(
      'MCP directory "echo" exports name "echo-code"; the directory name and MCP name must match',
    );
  });
});
