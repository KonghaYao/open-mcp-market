import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SKILLS_EXTENSION_ID } from "@modelcontextprotocol/client/ext/skills";
import {
  buildMcpInto,
  cleanup,
  extractPackage,
  makeTempDir,
} from "../helpers/build.js";

let tempRoot: string;
let packageDir: string;
let registryDir: string;

function baseEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

beforeAll(async () => {
  tempRoot = await makeTempDir("mcp-peri-skills-test-");
  const built = await buildMcpInto(
    tempRoot,
    "peri-skills",
    "https://peri.test",
  );
  registryDir = built.registryDir;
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
    env: {
      ...baseEnv(),
      // The source is lazy; capability negotiation must not contact the server.
    },
  });
  const stderr: string[] = [];
  transport.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
  const client = new Client({ name: "peri-skills-test", version: "1.0.0" });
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

describe("compiled peri-skills remote client", () => {
  it("bakes the service URL and requires no environment", async () => {
    const manifest = JSON.parse(
      await readFile(join(packageDir, "dist", "manifest.json"), "utf8"),
    ) as { requiredEnv?: string[]; tools?: unknown[] };

    expect(manifest.requiredEnv).toEqual([]);
    expect(manifest.tools).toEqual([]);
  });

  it("records a skills source without bundled skill summaries", async () => {
    const manifest = JSON.parse(
      await readFile(
        join(registryDir, "manifests", "peri-skills.json"),
        "utf8",
      ),
    ) as {
      hasSkills?: boolean;
      skills?: unknown[];
      requiredEnv?: string[];
      links?: Record<string, string>;
    };

    expect(manifest.hasSkills).toBe(true);
    expect(manifest.skills).toEqual([]);
    expect(manifest.requiredEnv).toEqual([]);
    expect(manifest.links?.source).toBe("https://github.com/KonghaYao/peri");
  });

  it("does not vendor skill files or the upstream license", async () => {
    const rootEntries = (await readdir(packageDir)).sort();
    expect(rootEntries).toEqual(["dist", "package.json"]);

    const distEntries = (await readdir(join(packageDir, "dist"))).sort();
    expect(distEntries).toEqual(["manifest.json", "mcp.mjs", "shell.mjs"]);

    const entries = await readdir(packageDir, { recursive: true });
    expect(entries.filter((entry) => entry.endsWith("SKILL.md"))).toEqual([]);
    expect(
      entries.filter((entry) => entry.split(/[\\/]/).includes("assets")),
    ).toEqual([]);
    expect(entries.filter((entry) => entry.endsWith("LICENSE"))).toEqual([]);
  });

  it("bundles the /-/peri client and is skills-only at runtime", async () => {
    const mcp = await readFile(join(packageDir, "dist", "mcp.mjs"), "utf8");
    expect(mcp).toContain("/-/peri");
    expect(mcp).toContain("https://peri.test");
    expect(mcp).toContain("PERI_CACHE_DIR");
    expect(mcp).toContain("PERI_REVALIDATE_MS");
    expect(mcp).not.toContain("PERI_SERVER_URL");
    expect(mcp).not.toContain("createStaticSkillSource");
    // GitHub, tar, and unstorage code stays in the server package.
    expect(mcp).not.toContain("unstorage");
    expect(mcp).not.toContain("codeload.github.com");

    await withClient(async (client) => {
      const { tools } = await client.listTools();
      expect(tools).toEqual([]);

      const capabilities = client.getServerCapabilities();
      expect(capabilities?.extensions?.[SKILLS_EXTENSION_ID]).toBeDefined();
      expect(capabilities?.resources).toBeDefined();
    });
  });
});
