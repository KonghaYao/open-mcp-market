import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  SKILLS_EXTENSION_ID,
  SkillsClient,
} from "@modelcontextprotocol/client/ext/skills";
import { createPstackServer, type PstackServer } from "@mcp-market/pstack-server";
import {
  BINARY_BYTES,
  buildTestManifest,
  DEMO_NOTES,
  DEMO_SKILL_MARKDOWN,
  DEMO_SKILL_URI,
  createFakeSkillUpstream,
  createMemoryStorage,
  OTHER_SKILL_URI,
  startPstackHttpServer,
  TEST_COMMIT,
  TEST_REF,
  type PstackHttpServer,
} from "../helpers/pstack.js";
import {
  buildMcpInto,
  cleanup,
  extractPackage,
  makeTempDir,
} from "../helpers/build.js";

let tempRoot: string;
let packageDir: string;
let clientCache: string;
let pstack: PstackServer;
let http: PstackHttpServer;

function baseEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

beforeAll(async () => {
  tempRoot = await makeTempDir("mcp-pstack-skills-test-");
  clientCache = join(tempRoot, "client-cache");

  const upstream = createFakeSkillUpstream();
  pstack = createPstackServer({
    storage: createMemoryStorage(),
    upstream,
    ref: TEST_REF,
    logger: () => undefined,
  });
  await pstack.refresh();
  http = await startPstackHttpServer(pstack);

  const built = await buildMcpInto(tempRoot, "pstack-skills", http.url);
  const extractRoot = join(tempRoot, "extract");
  await mkdir(extractRoot);
  packageDir = await extractPackage(built.tarballPath, extractRoot);
});

afterAll(async () => {
  await http?.close();
  await pstack?.close();
  await cleanup(tempRoot);
});

async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(packageDir, "dist", "shell.mjs")],
    stderr: "pipe",
    env: {
      ...baseEnv(),
      PSTACK_CACHE_DIR: clientCache,
      // 每次 skill 操作都重新协商 manifest。
      PSTACK_REVALIDATE_MS: "0",
    },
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

function demoBinaryFile() {
  const { manifest } = buildTestManifest();
  const skill = manifest.skills.find((candidate) => candidate.name === "demo")!;
  return skill.files.find((file) => file.kind === "binary")!;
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

  it("bakes the service URL and requires no environment", async () => {
    const manifest = JSON.parse(
      await readFile(join(packageDir, "dist", "manifest.json"), "utf8"),
    ) as { requiredEnv?: string[] };
    expect(manifest.requiredEnv).toEqual([]);

    const mcp = await readFile(join(packageDir, "dist", "mcp.mjs"), "utf8");
    expect(mcp).toContain(http.url);
    expect(mcp).not.toContain("PSTACK_SERVER_URL");
  });

  it("is skills-only: no tools are exposed", async () => {
    await withClient(async (client) => {
      const { tools } = await client.listTools();
      expect(tools).toEqual([]);

      const capabilities = client.getServerCapabilities();
      expect(capabilities?.extensions?.[SKILLS_EXTENSION_ID]).toBeDefined();
      expect(capabilities?.resources).toBeDefined();
    });
  });

  it("lists and reads the two synced skills", async () => {
    await withClient(async (client) => {
      const skills = new SkillsClient(client);
      expect(skills.supported).toBe(true);

      const listing = await skills.list();
      expect(listing.invalid).toEqual([]);
      expect(listing.skills.map((skill) => skill.uri).sort()).toEqual([
        `${DEMO_SKILL_URI}/SKILL.md`,
        `${OTHER_SKILL_URI}/SKILL.md`,
      ]);

      const { skill } = await skills.get(`${DEMO_SKILL_URI}/SKILL.md`);
      const main = await skills.read(skill);
      expect(main.verified).toBe(true);
      expect(main.mimeType).toBe("text/markdown");
      expect(main.text).toBe(DEMO_SKILL_MARKDOWN);

      const notes = await skills.read(skill, "reference/notes.md");
      expect(notes.verified).toBe(true);
      expect(notes.text).toBe(DEMO_NOTES);

      const binary = await skills.read(skill, "assets/payload.bin");
      expect(binary.verified).toBe(true);
      expect(binary.text).toBeUndefined();
      expect(binary.mimeType).toBe("application/octet-stream");
      expect(Array.from(binary.bytes)).toEqual(Array.from(BINARY_BYTES));

      await expect(
        skills.get("skill://does-not-exist/SKILL.md"),
      ).rejects.toThrow();
    });
  });

  it("revalidates with If-None-Match and accepts 304", async () => {
    await rm(clientCache, { recursive: true, force: true });
    const before = http.requests.length;

    await withClient(async (client) => {
      const skills = new SkillsClient(client);
      await skills.list();
      await skills.get(`${DEMO_SKILL_URI}/SKILL.md`);
    });

    const manifestRequests = http.requests
      .slice(before)
      .filter((request) => request.url.startsWith("/-/pstack/manifest"));
    const firstOk = manifestRequests.findIndex(
      (request) => request.status === 200,
    );
    expect(firstOk).toBeGreaterThanOrEqual(0);
    expect(manifestRequests[firstOk]?.ifNoneMatch).toBeNull();

    const laterNotModified = manifestRequests.findIndex(
      (request, index) =>
        index > firstOk &&
        request.status === 304 &&
        request.ifNoneMatch === `"${TEST_COMMIT}"`,
    );
    expect(laterNotModified).toBeGreaterThan(firstOk);
  });

  it("writes manifest and blobs into the local client cache", async () => {
    await rm(clientCache, { recursive: true, force: true });

    await withClient(async (client) => {
      const skills = new SkillsClient(client);
      await skills.list();
      const { skill } = await skills.get(`${DEMO_SKILL_URI}/SKILL.md`);
      await skills.read(skill, "assets/payload.bin");
    });

    const cacheRoot = join(clientCache, "v1");
    const cached = JSON.parse(
      await readFile(join(cacheRoot, "manifest.json"), "utf8"),
    ) as {
      etag: string;
      manifest: { skills: unknown[]; source: { commit: string } };
    };
    expect(cached.etag).toBe(`"${TEST_COMMIT}"`);
    expect(cached.manifest.source.commit).toBe(TEST_COMMIT);
    expect(cached.manifest.skills).toHaveLength(2);

    const blobFiles = await readdir(join(cacheRoot, "blobs"));
    expect(blobFiles.length).toBeGreaterThan(0);
    expect(blobFiles).toContain(
      demoBinaryFile().digest.slice("sha256:".length),
    );
  });
});
