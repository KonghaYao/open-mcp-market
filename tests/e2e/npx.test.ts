import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import type { ServerResponse } from "@mcp-market/registry/catalog";
import { buildRegistry } from "@mcp-market/compiler";
import { startServer, type RunningServer } from "@mcp-market/node";
import {
  DEMO_SKILL_MARKDOWN,
  DEMO_SKILL_URI,
  createFakeSkillUpstream,
} from "../helpers/pstack.js";
import {
  cleanup,
  makeTempDir,
  repoRoot,
} from "../helpers/build.js";

const execFileAsync = promisify(execFile);

let tempRoot: string;
let server: RunningServer;
let registryClosed = false;
let npmEnv: Record<string, string>;
let registryUrl: string;

function baseEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

async function assertEchoWorks(
  transport: StdioClientTransport,
  label: string,
): Promise<void> {
  const stderr: string[] = [];
  transport.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
  const client = new Client({ name: `e2e-${label}`, version: "1.0.0" });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
    const result = await client.callTool({
      name: "echo",
      arguments: { text: "hi" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: "hi" }]);
  } catch (error) {
    throw new Error(
      `${label} failed: ${error instanceof Error ? error.message : String(error)}\nstderr:\n${stderr.join("")}`,
    );
  } finally {
    await client.close();
  }
}

beforeAll(async () => {
  tempRoot = await makeTempDir("mcp-e2e-");
  const data = join(tempRoot, "registry-data");
  server = await startServer({
    port: 0,
    host: "127.0.0.1",
    data,
    openspec: {
      upstream: createFakeSkillUpstream(),
      waitForReady: true,
      cacheDir: join(tempRoot, "openspec-server-cache"),
    },
    pstack: {
      upstream: createFakeSkillUpstream(),
      waitForReady: true,
      cacheDir: join(tempRoot, "pstack-server-cache"),
    },
    blender: {
      upstream: createFakeSkillUpstream(),
      waitForReady: true,
      cacheDir: join(tempRoot, "blender-server-cache"),
    },
    peri: {
      upstream: createFakeSkillUpstream(),
      waitForReady: true,
      cacheDir: join(tempRoot, "peri-server-cache"),
    },
  });
  registryUrl = `http://127.0.0.1:${server.port}/`;
  // Build after the port is known: remote skill clients bake this origin.
  await buildRegistry({
    rootDir: repoRoot,
    registryDir: data,
    serviceBaseUrl: registryUrl,
  });

  const npmrc = join(tempRoot, ".npmrc");
  await writeFile(
    npmrc,
    `@mcp-market:registry=${registryUrl}\n`,
  );
  const globalNpmrc = join(tempRoot, "global.npmrc");
  await writeFile(globalNpmrc, "");
  await mkdir(join(tempRoot, "npm-cache"), { recursive: true });

  npmEnv = {
    ...baseEnv(),
    npm_config_cache: join(tempRoot, "npm-cache"),
    npm_config_userconfig: npmrc,
    npm_config_globalconfig: globalNpmrc,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    npm_config_progress: "false",
    npm_config_loglevel: "error",
    npm_config_color: "false",
  };
});

afterAll(async () => {
  if (!registryClosed) {
    await server.close();
  }
  await cleanup(tempRoot);
});

describe("real npm/npx end-to-end", () => {
  it("discovers an exact release and starts it with no preconfigured npm scope", async () => {
    const page = await (await fetch(registryUrl + "v0.1/servers?search=echo&version=latest")).json();
    const name = encodeURIComponent(page.servers[0].server.name);
    const entry = await (await fetch(`${registryUrl}v0.1/servers/${name}/versions/latest`)).json() as ServerResponse;
    const pkg = entry.server.packages![0]!;
    expect(pkg.registryBaseUrl).toBe(registryUrl);
    const isolated = join(tempRoot, "consumer");
    await mkdir(isolated);
    await assertEchoWorks(new StdioClientTransport({
      command: pkg.runtimeHint,
      args: ["-y", `--@mcp-market:registry=${pkg.registryBaseUrl}`, `${pkg.identifier}@${pkg.version}`],
      cwd: isolated,
      env: {
        ...npmEnv,
        npm_config_cache: join(isolated, "cache"),
        npm_config_userconfig: join(isolated, "empty.npmrc"),
        npm_config_registry: "http://127.0.0.1:1/",
      },
      stderr: "pipe",
    }), "registry discovery");
  });

  it("ships skill clients with a baked service URL and no required environment", async () => {
    for (const [id, route] of [
      ["openspec", "openspec"],
      ["pstack-skills", "pstack"],
      ["blender-skills", "blender"],
      ["peri-skills", "peri"],
    ]) {
      const entry = await (await fetch(`${registryUrl}v0.1/servers/io.github.konghayao%2F${id}/versions/latest`)).json() as ServerResponse;
      expect(entry.server.packages![0]!.environmentVariables).toEqual([]);
      expect((await fetch(`${registryUrl}-/${route}/manifest`)).status).toBe(200);
    }
  });

  it("runs @mcp-market/echo@latest through npx and the official client", async () => {
    await assertEchoWorks(
      new StdioClientTransport({
        command: "npx",
        args: ["-y", "@mcp-market/echo@latest"],
        cwd: tempRoot,
        env: npmEnv,
        stderr: "pipe",
      }),
      "npx",
    );
  });

  it("runs @mcp-market/pstack-skills@latest through npx", async () => {
    const transport = new StdioClientTransport({
      command: "npx",
      args: ["-y", "@mcp-market/pstack-skills@latest"],
      cwd: tempRoot,
      env: {
        ...npmEnv,
        PSTACK_CACHE_DIR: join(tempRoot, "pstack-client-cache"),
        PSTACK_REVALIDATE_MS: "0",
      },
      stderr: "pipe",
    });
    const stderr: string[] = [];
    transport.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
    const client = new Client({ name: "e2e-pstack", version: "1.0.0" });
    try {
      await client.connect(transport);

      const { tools } = await client.listTools();
      expect(tools).toEqual([]);

      const skills = new SkillsClient(client);
      const listing = await skills.list();
      expect(listing.invalid).toEqual([]);
      expect(listing.skills.map((skill) => skill.uri).sort()).toEqual([
        `${DEMO_SKILL_URI}/SKILL.md`,
        "skill://other/SKILL.md",
      ]);

      const { skill } = await skills.get(`${DEMO_SKILL_URI}/SKILL.md`);
      const main = await skills.read(skill);
      expect(main.verified).toBe(true);
      expect(main.mimeType).toBe("text/markdown");
      expect(main.text).toBe(DEMO_SKILL_MARKDOWN);
    } catch (error) {
      throw new Error(
        `pstack npx failed: ${error instanceof Error ? error.message : String(error)}\nstderr:\n${stderr.join("")}`,
      );
    } finally {
      await client.close();
    }
  });

  it("runs the installed bin after the registry is shut down", async () => {
    const installDir = join(tempRoot, "installed");
    await mkdir(installDir, { recursive: true });
    await execFileAsync(
      "npm",
      [
        "install",
        "--prefix",
        installDir,
        "@mcp-market/echo@latest",
        "--no-audit",
        "--no-fund",
      ],
      {
        cwd: tempRoot,
        env: npmEnv,
        maxBuffer: 10 * 1024 * 1024,
        timeout: 110_000,
      },
    );

    const bin = join(
      installDir,
      "node_modules",
      ".bin",
      "mcp-market-echo",
    );
    expect((await stat(bin)).isFile()).toBe(true);

    await server.close();
    registryClosed = true;
    await expect(
      fetch(`${registryUrl}-/ping`, {
        signal: AbortSignal.timeout(2_000),
      }),
    ).rejects.toThrow();

    // No npm configuration and no registry: the installed package is self-contained.
    await assertEchoWorks(
      new StdioClientTransport({
        command: bin,
        stderr: "pipe",
      }),
      "installed-bin",
    );
  });
});
