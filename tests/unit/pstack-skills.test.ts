import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  SKILLS_EXTENSION_ID,
  SkillsClient,
} from "@modelcontextprotocol/client/ext/skills";
import {
  buildMcpInto,
  cleanup,
  extractPackage,
  makeTempDir,
} from "../helpers/build.js";

let tempRoot: string;
let packageDir: string;

beforeAll(async () => {
  tempRoot = await makeTempDir("mcp-pstack-skills-test-");
  const built = await buildMcpInto(tempRoot, "pstack-skills");
  const extractRoot = join(tempRoot, "extract");
  await mkdir(extractRoot);
  packageDir = await extractPackage(built.tarballPath, extractRoot);
});

afterAll(async () => {
  await cleanup(tempRoot);
});

async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(packageDir, "dist", "shell.mjs")],
    stderr: "pipe",
  });
  const stderr: string[] = [];
  transport.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
  const client = new Client({ name: "pstack-skills-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    return await run(client);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\nstderr:\n${stderr.join("")}`,
    );
  } finally {
    await client.close();
  }
}

describe("compiled pstack-skills over stdio", () => {
  it("ships the upstream MIT license", async () => {
    const license = await readFile(join(packageDir, "LICENSE"), "utf8");
    expect(license).toContain("Copyright (c) 2026 Lauren Tan");
    expect(license).toContain("Permission is hereby granted");
    const packageJson = JSON.parse(
      await readFile(join(packageDir, "package.json"), "utf8"),
    );
    expect(packageJson.license).toBe("MIT");
  });

  it("is skills-only: no tools are exposed", async () => {
    await withClient(async (client) => {
      const { tools } = await client.listTools();
      expect(tools).toEqual([]);

      const capabilities = client.getServerCapabilities();
      expect(capabilities?.extensions?.[SKILLS_EXTENSION_ID]).toEqual({});
      expect(capabilities?.resources).toBeDefined();
    });
  });

  it("serves all 60 skills through the official MCP Skills extension", async () => {
    await withClient(async (client) => {
      const skills = new SkillsClient(client);
      expect(skills.supported).toBe(true);

      const listing = await skills.list();
      expect(listing.invalid).toEqual([]);
      expect(listing.skills).toHaveLength(60);
      expect(listing.skills[0]).toMatchObject({
        uri: "skill://architect/SKILL.md",
        frontmatter: { name: "architect" },
      });

      const { skill } = await skills.get("skill://architect/SKILL.md");
      const main = await skills.read(skill);
      expect(main.verified).toBe(true);
      expect(main.mimeType).toBe("text/markdown");
      expect(main.text).toContain("name: architect");

      const statechart = await skills.get("skill://statechart/SKILL.md");
      const big = await skills.read(
        statechart.skill,
        "scripts/test/corpus/PickWorker/sany.out",
      );
      expect(big.verified).toBe(true);
      expect(big.bytes.byteLength).toBe(262944);
      expect(big.text).toContain("<RootModule>PickWorker</RootModule>");

      await expect(
        skills.get("skill://does-not-exist/SKILL.md"),
      ).rejects.toThrow();
    });
  });
});
