import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRegistry } from "@mcp-market/compiler";
import * as tar from "tar";

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

export async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

export async function buildMcpInto(
  tempRoot: string,
  id: string,
  serviceBaseUrl?: string,
): Promise<{
  registryDir: string;
  version: string;
  tarballPath: string;
  packumentPath: string;
}> {
  const registryDir = resolve(tempRoot, "registry-data");
  const result = await buildRegistry({
    rootDir: repoRoot,
    filter: id,
    registryDir,
    ...(serviceBaseUrl ? { serviceBaseUrl } : {}),
  });
  const build = result.builds[0];
  if (!build) throw new Error("buildRegistry returned no builds");
  return {
    registryDir,
    version: build.version,
    tarballPath: build.tarballPath,
    packumentPath: build.packumentPath,
  };
}

export async function buildEchoInto(tempRoot: string): Promise<{
  registryDir: string;
  version: string;
  tarballPath: string;
  packumentPath: string;
}> {
  return buildMcpInto(tempRoot, "echo");
}

export async function extractPackage(
  tarballPath: string,
  destination: string,
): Promise<string> {
  await tar.x({ file: tarballPath, cwd: destination });
  return join(destination, "package");
}

export async function readJson(file: string): Promise<any> {
  return JSON.parse(await readFile(file, "utf8"));
}
