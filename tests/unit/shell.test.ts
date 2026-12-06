import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  buildEchoInto,
  cleanup,
  extractPackage,
  makeTempDir,
} from "../helpers/build.js";

let tempRoot: string;
let tarballPath: string;
let packageDir: string;

beforeAll(async () => {
  tempRoot = await makeTempDir("mcp-shell-test-");
  const built = await buildEchoInto(tempRoot);
  tarballPath = built.tarballPath;
  const extractRoot = join(tempRoot, "extract");
  await mkdir(extractRoot);
  packageDir = await extractPackage(tarballPath, extractRoot);
});

afterAll(async () => {
  await cleanup(tempRoot);
});

function runNode(script: string, env: NodeJS.ProcessEnv): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [script], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`Timed out waiting for ${script}`));
    }, 10_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

describe("compiled shell over stdio", () => {
  it("initializes, lists tools and calls echo through the official client", async () => {
    const client = new Client({ name: "shell-test", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(packageDir, "dist", "shell.mjs")],
      stderr: "pipe",
    });
    const stderr: string[] = [];
    transport.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
      expect(tools[0]?.description).toBe("回显输入文本");

      const result = await client.callTool({
        name: "echo",
        arguments: { text: "hi" },
      });
      expect(result.isError).toBeFalsy();
      expect(result.content).toEqual([{ type: "text", text: "hi" }]);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nstderr:\n${stderr.join("")}`,
      );
    } finally {
      await client.close();
    }
  });

  it("exits 1 with a stderr message when requiredEnv is missing", async () => {
    const envRoot = join(tempRoot, "env-extract");
    await mkdir(envRoot);
    const envPackage = await extractPackage(tarballPath, envRoot);
    const manifestPath = join(envPackage, "dist", "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.requiredEnv = ["MCP_MARKET_TEST_SECRET"];
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const env = { ...process.env };
    delete env.MCP_MARKET_TEST_SECRET;

    const result = await runNode(
      join(envPackage, "dist", "shell.mjs"),
      env,
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "Missing required environment variables: MCP_MARKET_TEST_SECRET",
    );
    expect(result.stderr).not.toContain("secret-value");
  });

  it("exits 1 when the manifest id and the exported name disagree", async () => {
    const idRoot = join(tempRoot, "id-mismatch");
    await mkdir(idRoot);
    const idPackage = await extractPackage(tarballPath, idRoot);
    const manifestPath = join(idPackage, "dist", "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.id = "other";
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const result = await runNode(
      join(idPackage, "dist", "shell.mjs"),
      { ...process.env },
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      'manifest id "other" does not match exported MCP name "echo"',
    );
  });

  it("exits 1 when the manifest tools and the exported tools disagree", async () => {
    const toolsRoot = join(tempRoot, "tools-mismatch");
    await mkdir(toolsRoot);
    const toolsPackage = await extractPackage(tarballPath, toolsRoot);
    const manifestPath = join(toolsPackage, "dist", "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.tools = [{ ...manifest.tools[0], name: "renamed" }];
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const result = await runNode(
      join(toolsPackage, "dist", "shell.mjs"),
      { ...process.env },
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "manifest tools [renamed] do not match exported tools [echo]",
    );
  });
});
