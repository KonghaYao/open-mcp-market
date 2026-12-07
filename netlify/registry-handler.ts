import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRegistryHandler,
  type RegistryHandler,
} from "@mcp-market/registry";
import { createFsStorage } from "@mcp-market/registry/fs";

export interface NetlifyRegistryOptions {
  dataDir?: string;
  publicBaseUrl?: string;
}

function dataDirCandidates(): string[] {
  return [
    process.env.MCP_REGISTRY_DATA,
    resolve(process.cwd(), "registry-data"),
    "/var/task/registry-data",
    fileURLToPath(new URL("../registry-data", import.meta.url)),
  ].filter((value): value is string => Boolean(value));
}

/**
 * Finds the registry data bundled with the Netlify function. Netlify extracts
 * `included_files` relative to the function root, which is the process working
 * directory in the Lambda runtime.
 */
export function resolveRegistryDataDir(): string {
  const candidates = dataDirCandidates();
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "packuments"))) return candidate;
  }
  throw new Error(
    `registry-data not found. Looked in: ${candidates.join(", ")}. ` +
      'Run "pnpm build:registry" before invoking the function.',
  );
}

export function createNetlifyRegistryHandler(
  options: NetlifyRegistryOptions = {},
): RegistryHandler {
  const dataDir = options.dataDir ?? resolveRegistryDataDir();
  const publicBaseUrl =
    options.publicBaseUrl ??
    process.env.MCP_REGISTRY_PUBLIC_BASE_URL ??
    process.env.DEPLOY_PRIME_URL ??
    process.env.URL;

  return createRegistryHandler({
    storage: createFsStorage(dataDir),
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
  });
}
