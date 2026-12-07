import { catalogFile, publicBase, serverName } from "@mcp-market/registry/catalog";
import { contentVersion, nextCatalog } from "./releases.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { build as esbuild } from "esbuild";
import * as tar from "tar";
import type {
  AnyToolDefinition,
  McpDefinition,
  McpManifest,
  ToolManifest,
} from "@mcp-market/sdk";

const execFileAsync = promisify(execFile);

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const SCOPE = "@mcp-market";
/** Fallback origin baked into skill clients when no deployment URL is given. */
const DEFAULT_SERVICE_BASE_URL = "https://mcp-market.netlify.app";

export interface BuildRegistryOptions {
  /** Repository root. Defaults to `process.cwd()`. */
  rootDir?: string;
  /** Build only this MCP id. */
  filter?: string;
  /** Output for packuments and tarballs. Defaults to `<rootDir>/registry-data`. */
  registryDir?: string;
  /**
   * Public origin baked into remote skill clients. Defaults to the production
   * site; the CLI passes the deployment URL on Netlify.
   */
  serviceBaseUrl?: string;
}

export interface BuiltMcp {
  id: string;
  packageName: string;
  version: string;
  tarballPath: string;
  packumentPath: string;
  manifest: McpManifest;
  registryManifest: RegistryManifest;
}

/** One skill in the market metadata written next to the packument. */
export interface RegistrySkillSummary {
  name: string;
  description: string;
  /** `skill://<name>/SKILL.md` */
  uri: string;
}

/**
 * Extra metadata for the market page. It lives in
 * `registry-data/manifests/<id>.json`; the tarball's own manifest keeps the
 * minimal shape the shell validates at startup.
 */
export interface RegistryManifest extends McpManifest {
  serviceUrlEnv?: string;
  hasSkills: boolean;
  /** Skills bundled with the package; empty for remote sources. */
  skills: RegistrySkillSummary[];
  links?: Record<string, string>;
}

export interface BuildRegistryResult {
  builds: BuiltMcp[];
  /** Origin baked into remote skill clients for this build. */
  serviceBaseUrl: string;
}

interface PackumentVersion {
  name: string;
  version: string;
  description?: string;
  bin: Record<string, string>;
  engines?: Record<string, string>;
  dist: {
    tarball: string;
    integrity: string;
    shasum: string;
  };
}

interface Packument {
  _id?: string;
  name: string;
  description?: string;
  "dist-tags": Record<string, string>;
  versions: Record<string, PackumentVersion>;
}

interface PackResult {
  filename: string;
  integrity?: string;
  shasum?: string;
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function atomicWriteFile(file: string, data: string | Uint8Array) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, data);
  await rename(temporary, file);
}

async function atomicCopyFile(source: string, destination: string) {
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`;
  await copyFile(source, temporary);
  await rename(temporary, destination);
}

async function readPackument(file: string): Promise<Packument | null> {
  try {
    const text = await readFile(file, "utf8");
    return JSON.parse(text) as Packument;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read existing packument ${file}: ${message}`);
  }
}

export function validateMcpDefinition(
  value: unknown,
  expectedId: string,
): asserts value is McpDefinition {
  if (!value || typeof value !== "object") {
    throw new Error(`MCP "${expectedId}" did not export a default definition`);
  }
  const definition = value as McpDefinition;
  if (typeof definition.name !== "string" || definition.name.trim() === "") {
    throw new Error(`MCP "${expectedId}" has an empty name`);
  }
  if (definition.name !== expectedId) {
    throw new Error(
      `MCP directory "${expectedId}" exports name "${definition.name}"; the directory name and MCP name must match`,
    );
  }
  if (!Array.isArray(definition.tools)) {
    throw new Error(`MCP "${expectedId}" tools must be an array`);
  }
  if (definition.tools.length === 0 && definition.skills === undefined) {
    throw new Error(
      `MCP "${expectedId}" must declare at least one tool or a skills source`,
    );
  }
  const names = new Set<string>();
  for (const tool of definition.tools as readonly AnyToolDefinition[]) {
    if (!tool || typeof tool !== "object") {
      throw new Error(`MCP "${expectedId}" contains a non-object tool`);
    }
    if (typeof tool.name !== "string" || tool.name.trim() === "") {
      throw new Error(`MCP "${expectedId}" contains a tool without a name`);
    }
    if (names.has(tool.name)) {
      throw new Error(
        `MCP "${expectedId}" has duplicate tool name "${tool.name}"`,
      );
    }
    names.add(tool.name);
    if (typeof tool.handler !== "function") {
      throw new Error(
        `MCP "${expectedId}" tool "${tool.name}" has no handler function`,
      );
    }
    if (tool.inputSchema === undefined || tool.inputSchema === null) {
      throw new Error(
        `MCP "${expectedId}" tool "${tool.name}" has no inputSchema`,
      );
    }
  }
  if (
    definition.requiredEnv !== undefined &&
    (!Array.isArray(definition.requiredEnv) ||
      definition.requiredEnv.some(
        (name) => typeof name !== "string" || name.trim() === "",
      ))
  ) {
    throw new Error(
      `MCP "${expectedId}" requiredEnv must be an array of strings`,
    );
  }
  if (
    definition.skillsRemote !== undefined &&
    typeof definition.skillsRemote !== "boolean"
  ) {
    throw new Error(`MCP "${expectedId}" skillsRemote must be a boolean`);
  }
}

function toolManifests(
  definition: McpDefinition,
  id: string,
): ToolManifest[] {
  return (definition.tools as readonly AnyToolDefinition[]).map((tool) => {
    let inputSchema: unknown;
    try {
      inputSchema = z.toJSONSchema(tool.inputSchema);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to convert inputSchema for tool "${tool.name}" in MCP "${id}": ${message}`,
      );
    }
    if (
      !inputSchema ||
      typeof inputSchema !== "object" ||
      Array.isArray(inputSchema)
    ) {
      throw new Error(
        `Failed to convert inputSchema for tool "${tool.name}" in MCP "${id}": z.toJSONSchema did not return an object`,
      );
    }
    return {
      name: tool.name,
      ...(tool.description !== undefined
        ? { description: tool.description }
        : {}),
      inputSchema: inputSchema as Record<string, unknown>,
    };
  });
}

class SkillListingTimeoutError extends Error {}

/**
 * Local skill sources are read at build time so a broken bundle fails the
 * build and the market page can list the skills without running the MCP.
 * Remote sources are skipped: their catalog is served by the deployment at
 * runtime, and listing them would make builds depend on the live service.
 */
async function collectSkillSummaries(
  definition: McpDefinition,
  id: string,
): Promise<RegistrySkillSummary[]> {
  if (definition.skills === undefined) return [];
  if (definition.skillsRemote === true) return [];
  if ((definition.requiredEnv ?? []).length > 0) return [];

  let timer: NodeJS.Timeout | undefined;
  try {
    const listing = await Promise.race([
      definition.skills.list({}, { env: {} }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new SkillListingTimeoutError("timed out after 5s")),
          5_000,
        );
      }),
    ]);
    return listing.skills.map((skill) => ({
      name: skill.frontmatter.name,
      description: skill.frontmatter.description,
      uri: skill.uri,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to list bundled skills for MCP "${id}": ${message}`,
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function readLinks(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const links: Record<string, string> = {};
  for (const [key, link] of Object.entries(value)) {
    if (key.trim() !== "" && typeof link === "string" && link.trim() !== "") {
      links[key] = link;
    }
  }
  return Object.keys(links).length > 0 ? links : undefined;
}

async function discoverMcpIds(rootDir: string): Promise<string[]> {
  const mcpsDir = join(rootDir, "mcps");
  let entries;
  try {
    entries = await readdir(mcpsDir, { withFileTypes: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read MCP directory ${mcpsDir}: ${message}`);
  }

  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (!ID_PATTERN.test(entry.name)) {
      throw new Error(
        `Invalid MCP directory "${entry.name}": expected ${ID_PATTERN}`,
      );
    }
    if (!(await pathExists(join(mcpsDir, entry.name, "src", "index.ts")))) {
      continue;
    }
    ids.push(entry.name);
  }
  ids.sort();

  if (ids.length === 0) {
    throw new Error(`No MCPs found under ${mcpsDir}`);
  }
  return ids;
}

async function buildShellBundle(
  rootDir: string,
  stageRoot: string,
): Promise<string> {
  const entry = join(rootDir, "packages", "shell", "src", "main.ts");
  const outfile = join(stageRoot, "_shell", "shell.mjs");
  await mkdir(dirname(outfile), { recursive: true });
  try {
    await esbuild({
      entryPoints: [entry],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      sourcemap: false,
      minify: false,
      logLevel: "silent",
      absWorkingDir: rootDir,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to bundle packages/shell: ${message}`);
  }
  return outfile;
}

async function buildMcpModule(
  rootDir: string,
  id: string,
  distDir: string,
  serviceBaseUrl: string,
): Promise<string> {
  const entry = join(rootDir, "mcps", id, "src", "index.ts");
  const outfile = join(distDir, "mcp.mjs");
  try {
    await esbuild({
      entryPoints: [entry],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      sourcemap: false,
      minify: false,
      logLevel: "silent",
      absWorkingDir: rootDir,
      // Remote skill clients need the origin they were built for. Injecting it
      // here keeps the runtime free of URL environment variables.
      define: {
        __MCP_MARKET_SERVICE_URL__: JSON.stringify(serviceBaseUrl),
      },
      // CommonJS dependencies (yaml, for example) call require() for Node
      // builtins. In ESM output esbuild routes those through a __require shim
      // that throws unless a real require exists, so give the bundle one.
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to bundle MCP "${id}": ${message}`);
  }
  return outfile;
}

function parsePackOutput(stdout: string): PackResult {
  const start = stdout.indexOf("[");
  if (start === -1) {
    throw new Error(`npm pack did not return JSON:\n${stdout}`);
  }
  const parsed: unknown = JSON.parse(stdout.slice(start));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("npm pack returned an empty result");
  }
  const first = parsed[0] as Partial<PackResult>;
  if (typeof first.filename !== "string") {
    throw new Error("npm pack result has no filename");
  }
  return first as PackResult;
}

async function packStaging(
  stagingDir: string,
  packDestination: string,
): Promise<PackResult> {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  try {
    const { stdout } = await execFileAsync(
      npm,
      ["pack", "--json", "--pack-destination", packDestination],
      {
        cwd: stagingDir,
        env: {
          ...process.env,
          npm_config_audit: "false",
          npm_config_fund: "false",
          npm_config_update_notifier: "false",
        },
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    return parsePackOutput(stdout);
  } catch (error) {
    const detail =
      error instanceof Error ? error.message : String(error);
    throw new Error(`npm pack failed in ${stagingDir}: ${detail}`);
  }
}

async function validateTarball(
  tarballPath: string,
  verifyDir: string,
  id: string,
  version: string,
  manifest: McpManifest,
  filename: string,
  extraRequired: readonly string[],
): Promise<void> {
  await rm(verifyDir, { recursive: true, force: true });
  await mkdir(verifyDir, { recursive: true });
  try {
    await tar.x({ file: tarballPath, cwd: verifyDir });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to extract generated tarball ${filename}: ${message}`);
  }

  const packageDir = join(verifyDir, "package");
  const required = [
    "package.json",
    "dist/shell.mjs",
    "dist/mcp.mjs",
    "dist/manifest.json",
    ...extraRequired,
  ];
  for (const relative of required) {
    if (!(await pathExists(join(packageDir, relative)))) {
      throw new Error(
        `Generated tarball "${filename}" is missing package/${relative}`,
      );
    }
  }

  const packageJson = JSON.parse(
    await readFile(join(packageDir, "package.json"), "utf8"),
  ) as {
    name?: string;
    version?: string;
    bin?: Record<string, string>;
  };
  if (packageJson.version !== version) {
    throw new Error(
      `Generated package.json version ${packageJson.version} does not match manifest version ${version}`,
    );
  }
  if (packageJson.name !== `${SCOPE}/${id}`) {
    throw new Error(
      `Generated package.json name ${packageJson.name} does not match ${SCOPE}/${id}`,
    );
  }
  const bin = packageJson.bin?.[`mcp-market-${id}`];
  if (typeof bin !== "string" || !(await pathExists(join(packageDir, bin)))) {
    throw new Error(
      `Generated package.json bin["mcp-market-${id}"] does not point to a packed file`,
    );
  }

  const packedManifest = JSON.parse(
    await readFile(join(packageDir, "dist", "manifest.json"), "utf8"),
  ) as McpManifest;
  if (packedManifest.version !== version) {
    throw new Error(
      `Packed manifest version ${packedManifest.version} does not match ${version}`,
    );
  }
  if (!Array.isArray(packedManifest.tools)) {
    throw new Error("Packed manifest has no tools array");
  }
  if (!Array.isArray(packedManifest.requiredEnv)) {
    throw new Error("Packed manifest has no requiredEnv array");
  }
}

async function buildOne(
  rootDir: string,
  registryDir: string,
  stageRoot: string,
  shellBundle: string,
  id: string,
  serviceBaseUrl: string,
): Promise<BuiltMcp> {
  const packageName = `${SCOPE}/${id}`;
  const workDir = join(stageRoot, id);
  const distDir = join(workDir, "dist");
  const packDestination = join(stageRoot, `${id}-pack`);
  await mkdir(distDir, { recursive: true });
  await mkdir(packDestination, { recursive: true });

  const packumentPath = join(registryDir, "packuments", `${id}.json`);
  const existing = await readPackument(packumentPath);
  if (existing && existing.name !== packageName) {
    throw new Error(
      `Existing packument ${packumentPath} belongs to ${existing.name}, expected ${packageName}`,
    );
  }


  const assetsSource = join(rootDir, "mcps", id, "src", "assets");
  const hasAssets = await pathExists(assetsSource);
  const licenseSource = join(rootDir, "mcps", id, "LICENSE");
  const hasLicense = await pathExists(licenseSource);

  let license: string | undefined;
  let links: Record<string, string> | undefined;
  const sourcePackagePath = join(rootDir, "mcps", id, "package.json");
  if (await pathExists(sourcePackagePath)) {
    const sourcePackage = JSON.parse(
      await readFile(sourcePackagePath, "utf8"),
    ) as {
      license?: unknown;
      mcpMarket?: { links?: unknown };
    };
    if (typeof sourcePackage.license === "string") {
      license = sourcePackage.license;
    }
    links = readLinks(sourcePackage.mcpMarket?.links);
  }

  const mcpBundle = await buildMcpModule(rootDir, id, distDir, serviceBaseUrl);
  if (hasAssets) {
    await cp(assetsSource, join(distDir, "assets"), { recursive: true });
  }
  if (hasLicense) {
    await copyFile(licenseSource, join(workDir, "LICENSE"));
  }
  let definition: unknown;
  try {
    const module = await import(pathToFileURL(mcpBundle).href);
    definition = module.default;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to import bundled MCP "${id}": ${message}`);
  }
  validateMcpDefinition(definition, id);

  if (definition.serviceUrlEnv !== undefined && !definition.requiredEnv?.includes(definition.serviceUrlEnv)) {
    throw new Error(`MCP "${id}" serviceUrlEnv must be declared in requiredEnv`);
  }
  const skillSummaries = await collectSkillSummaries(definition, id);
  const manifestFields = {
    id,
    packageName,
    ...(definition.description !== undefined
      ? { description: definition.description }
      : {}),
    tools: toolManifests(definition, id),
    requiredEnv: [...(definition.requiredEnv ?? [])],
  };

  const packageFields = {
    name: packageName,
    ...(definition.description !== undefined
      ? { description: definition.description }
      : {}),
    ...(license !== undefined ? { license } : {}),
    type: "module",
    // Namespaced so the executable never shadows a shell builtin or a system
    // command. npx still resolves the package's single bin.
    bin: {
      [`mcp-market-${id}`]: "dist/shell.mjs",
    },
    files: ["dist"],
    engines: { node: ">=22" },
  };
  await copyFile(shellBundle, join(distDir, "shell.mjs"));
  const version = await contentVersion(workDir, { manifestFields, packageFields, links, skillSummaries });
  const manifest: McpManifest = { ...manifestFields, version };
  const packageJson = { ...packageFields, version };
  await writeFile(
    join(distDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await writeFile(
    join(workDir, "package.json"),
    `${JSON.stringify(packageJson, null, 2)}\n`,
  );

  const packed = await packStaging(workDir, packDestination);
  const defaultTarball = join(packDestination, packed.filename);
  if (!(await pathExists(defaultTarball))) {
    throw new Error(`npm pack reported ${packed.filename} but it does not exist`);
  }
  const filename = `${id}-${version}.tgz`;
  const renamedTarball = join(packDestination, filename);
  await rename(defaultTarball, renamedTarball);

  if (!packed.integrity || !packed.shasum) {
    throw new Error(`npm pack did not report integrity/shasum for ${id}`);
  }

  const extraRequired = [
    ...(hasAssets ? ["dist/assets"] : []),
    ...(hasLicense ? ["LICENSE"] : []),
  ];

  await validateTarball(
    renamedTarball,
    join(workDir, "verify"),
    id,
    version,
    manifest,
    filename,
    extraRequired,
  );

  const destinationTarball = join(
    registryDir,
    "tarballs",
    id,
    filename,
  );
  const previous = existing?.versions[version];
  if (previous && previous.dist.integrity !== packed.integrity) {
    throw new Error(`Refusing to overwrite immutable ${packageName}@${version} with different bytes`);
  }
  await atomicCopyFile(renamedTarball, destinationTarball);

  const packument: Packument = {
    ...(existing ?? {}),
    _id: packageName,
    name: packageName,
    ...(definition.description !== undefined
      ? { description: definition.description }
      : {}),
    "dist-tags": {
      ...(existing?.["dist-tags"] ?? {}),
      latest: version,
    },
    versions: {
      ...(existing?.versions ?? {}),
      [version]: {
        name: packageName,
        version,
        ...(definition.description !== undefined
          ? { description: definition.description }
          : {}),
        bin: {
          [`mcp-market-${id}`]: "dist/shell.mjs",
        },
        engines: { node: ">=22" },
        dist: {
          tarball: `/${SCOPE}/${id}/-/${filename}`,
          integrity: packed.integrity,
          shasum: packed.shasum,
        },
      },
    },
  };
  await atomicWriteFile(
    packumentPath,
    `${JSON.stringify(packument, null, 2)}\n`,
  );

  const registryManifest: RegistryManifest = {
    ...manifest,
    ...(definition.serviceUrlEnv ? { serviceUrlEnv: definition.serviceUrlEnv } : {}),
    hasSkills: definition.skills !== undefined,
    skills: skillSummaries,
    ...(links !== undefined ? { links } : {}),
  };
  await atomicWriteFile(
    join(registryDir, "manifests", `${id}.json`),
    `${JSON.stringify(registryManifest, null, 2)}\n`,
  );

  return {
    id,
    packageName,
    version,
    tarballPath: destinationTarball,
    packumentPath,
    manifest,
    registryManifest,
  };
}

/**
 * Compiles every `mcps/<id>/src/index.ts` into a self-contained npm package,
 * packs it, then atomically publishes the MCP discovery snapshot.
 */
export async function buildRegistry(
  options: BuildRegistryOptions = {},
): Promise<BuildRegistryResult> {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const registryDir = resolve(
    options.registryDir ?? join(rootDir, "registry-data"),
  );
  const serviceBaseUrl = publicBase(
    options.serviceBaseUrl ?? DEFAULT_SERVICE_BASE_URL,
  );
  const internalIds = new Set(await discoverMcpIds(rootDir));
  if (options.filter !== undefined && !internalIds.has(options.filter)) {
    throw new Error(`No MCP named "${options.filter}" found under ${join(rootDir, "mcps")}`);
  }
  const ids = options.filter === undefined ? [...internalIds] : [options.filter];
  const stageRoot = await mkdtemp(join(tmpdir(), "mcp-market-build-"));

  try {
    const shellBundlePath = await buildShellBundle(rootDir, stageRoot);
    const builds: BuiltMcp[] = [];
    for (const id of ids) {
      builds.push(
        await buildOne(
          rootDir,
          registryDir,
          stageRoot,
          shellBundlePath,
          id,
          serviceBaseUrl,
        ),
      );
    }
    await mkdir(registryDir, { recursive: true });
    const catalog = await nextCatalog(registryDir, internalIds, builds);
    for (const row of catalog) {
      if (serverName(row).length > 200) throw new Error(`Registry name too long: ${row.id}`);
    }
    await atomicWriteFile(join(registryDir, catalogFile), `${JSON.stringify(catalog, null, 2)}\n`);
    return { builds, serviceBaseUrl };
  } finally {
    await rm(stageRoot, { recursive: true, force: true });
  }
}
