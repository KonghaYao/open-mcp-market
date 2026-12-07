import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { access, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  buildMcpInto,
  cleanup,
  extractPackage,
  makeTempDir,
} from "../helpers/build.js";

/**
 * client 的 npx 包只能包含同步逻辑。GitHub 拉取、tar 解包和 unstorage
 * 都在 private 的 @mcp-market/pstack-server 中，绝不能进入 dist bundle。
 */
const FORBIDDEN = [
  "codeload.github.com",
  "unstorage",
  "pstack-server",
  "createGitHubSkillUpstream",
  "buildSnapshotFromArchive",
];

let tempRoot: string;
let packageDir: string;
let shell: string;
let mcp: string;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  tempRoot = await makeTempDir("mcp-pstack-package-test-");
  const built = await buildMcpInto(tempRoot, "pstack-skills");
  const extractRoot = join(tempRoot, "extract");
  await mkdir(extractRoot);
  packageDir = await extractPackage(built.tarballPath, extractRoot);
  shell = await readFile(join(packageDir, "dist", "shell.mjs"), "utf8");
  // shell 是所有 MCP 共用的 stdio 壳；同步逻辑在按 MCP 打包的 mcp.mjs 中。
  mcp = await readFile(join(packageDir, "dist", "mcp.mjs"), "utf8");
});

afterAll(async () => {
  await cleanup(tempRoot);
});

describe("pstack-skills package purity", () => {
  it("两个 bundle 都不包含 server-only 的 GitHub 或 unstorage 代码", () => {
    for (const token of FORBIDDEN) {
      expect(shell).not.toContain(token);
      expect(mcp).not.toContain(token);
    }
  });

  it("client bundle 确实包含协商缓存用的 server 路径", () => {
    expect(mcp).toContain("/-/pstack");
    expect(mcp).toContain("/manifest");
    expect(mcp).toContain("/blobs/");
  });

  it("tarball 不携带 node_modules 或 server 源码", async () => {
    expect(await exists(join(packageDir, "node_modules"))).toBe(false);
    expect(
      await exists(join(packageDir, "packages", "pstack-server")),
    ).toBe(false);

    expect((await readdir(packageDir)).sort()).toEqual([
      "LICENSE",
      "dist",
      "package.json",
    ]);
    expect((await readdir(join(packageDir, "dist"))).sort()).toEqual([
      "manifest.json",
      "mcp.mjs",
      "shell.mjs",
    ]);
  });
});
