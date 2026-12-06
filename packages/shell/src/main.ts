#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { format } from "node:util";
import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import type {
  AnyToolDefinition,
  McpDefinition,
  McpManifest,
  ToolContext,
} from "@mcp-market/sdk";

// stdout is the JSON-RPC channel. Move every routine log to stderr first.
const writeStderr = (...args: unknown[]): void => {
  process.stderr.write(`${format(...args)}\n`);
};
console.log = writeStderr as typeof console.log;
console.info = writeStderr as typeof console.info;
console.debug = writeStderr as typeof console.debug;

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function assertDefinition(value: unknown): asserts value is McpDefinition {
  if (!value || typeof value !== "object") {
    throw new Error("mcp.mjs did not export a default MCP definition");
  }
  const definition = value as McpDefinition;
  if (typeof definition.name !== "string" || definition.name === "") {
    throw new Error("mcp.mjs default export has no name");
  }
  if (!Array.isArray(definition.tools)) {
    throw new Error("mcp.mjs default export has no tools array");
  }
  if (definition.tools.length === 0 && !definition.skills) {
    throw new Error("mcp.mjs default export declares neither tools nor skills");
  }
}

/**
 * `manifest.json` and `mcp.mjs` are produced by the same build, so a mismatch
 * means the package was tampered with or assembled incorrectly. Refuse to
 * start instead of advertising tools that cannot be called.
 */
function assertManifestMatches(
  definition: McpDefinition,
  manifest: McpManifest,
): void {
  if (definition.name !== manifest.id) {
    throw new Error(
      `manifest id "${manifest.id}" does not match exported MCP name "${definition.name}"`,
    );
  }
  const exported = definition.tools
    .map((tool) => tool.name)
    .sort((a, b) => a.localeCompare(b));
  const declared = (manifest.tools ?? [])
    .map((tool) => tool.name)
    .sort((a, b) => a.localeCompare(b));
  if (
    exported.length !== declared.length ||
    exported.some((name, index) => name !== declared[index])
  ) {
    throw new Error(
      `manifest tools [${declared.join(", ")}] do not match exported tools [${exported.join(", ")}]`,
    );
  }
}

function attachSkills(
  server: McpServer,
  definition: McpDefinition,
  context: ToolContext,
): void {
  const source = definition.skills;
  if (!source) return;

  new SkillsExtension({
    source: {
      list: (params) => source.list(params, context),
      get: (uri) => source.get(uri, context),
      read: (uri) => source.read(uri, context),
    },
    baseUri: definition.skillsBaseUri ?? "skill://",
    onWarning: (warning) => {
      process.stderr.write(
        `Skills warning (${warning.path}): ${warning.message}\n`,
      );
    },
  }).attach(server);
}

function createServer(
  definition: McpDefinition,
  manifest: McpManifest,
): McpServer {
  const server = new McpServer(
    { name: manifest.id, version: manifest.version },
    { capabilities: { tools: {} } },
  );
  const context: ToolContext = { env: { ...process.env } };

  for (const tool of definition.tools as readonly AnyToolDefinition[]) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
      },
      async (args: unknown): Promise<CallToolResult> => {
        try {
          return (await tool.handler(args, context)) as CallToolResult;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          const stack = error instanceof Error ? error.stack : message;
          process.stderr.write(`Tool "${tool.name}" failed:\n${stack}\n`);
          return {
            isError: true,
            content: [{ type: "text", text: message }],
          };
        }
      },
    );
  }

  attachSkills(server, definition, context);

  return server;
}

async function main(): Promise<void> {
  const manifest = JSON.parse(
    await readFile(new URL("./manifest.json", import.meta.url), "utf8"),
  ) as McpManifest;

  const module = await import(new URL("./mcp.mjs", import.meta.url).href);
  const definition: unknown = module.default;
  assertDefinition(definition);

  try {
    assertManifestMatches(definition, manifest);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  const missing = (manifest.requiredEnv ?? []).filter(
    (name) => process.env[name] === undefined,
  );
  if (missing.length > 0) {
    fail(
      `Missing required environment variables: ${missing.join(", ")}. Set them before starting this MCP.`,
    );
  }

  const handle = serveStdio(() => createServer(definition, manifest), {
    onerror: (error) => {
      process.stderr.write(`MCP stdio error: ${error.stack ?? error.message}\n`);
    },
  });

  const shutdown = (signal: string): void => {
    process.stderr.write(`Received ${signal}, shutting down\n`);
    void handle.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

process.on("uncaughtException", (error) => {
  process.stderr.write(`Uncaught exception: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  process.stderr.write(`Unhandled rejection: ${error.stack ?? error.message}\n`);
  process.exit(1);
});

await main().catch((error: unknown) => {
  const stack = error instanceof Error ? error.stack : String(error);
  process.stderr.write(`Failed to start MCP: ${stack}\n`);
  process.exit(1);
});
