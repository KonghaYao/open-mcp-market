import { build } from "esbuild";
import { execFile } from "node:child_process";
import {
  copyFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const rootDir = resolve(process.cwd());
const registryDir = join(rootDir, "registry-data");
const publishDir = join(rootDir, "dist", "netlify");
const functionDir = join(rootDir, "netlify", "functions");
const functions = [
  {
    source: join(rootDir, "netlify", "server.ts"),
    // A fresh name avoids a Netlify deploy cache that kept serving the broken
    // artifact uploaded under the old "registry" name.
    output: join(functionDir, "api.mjs"),
  },
  {
    source: join(rootDir, "netlify", "refresh-pstack.ts"),
    output: join(functionDir, "pstack-refresh.mjs"),
  },
];

async function requireDirectory(directory: string, label: string): Promise<void> {
  try {
    const info = await stat(directory);
    if (!info.isDirectory()) {
      throw new Error(`${label} is not a directory: ${directory}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `${label} not found: ${directory}. Run "pnpm build:registry" first.`,
      );
    }
    throw error;
  }
}

await requireDirectory(join(registryDir, "packuments"), "packuments directory");
await requireDirectory(join(registryDir, "tarballs"), "tarballs directory");

const packuments = await readdir(join(registryDir, "packuments"));
if (packuments.length === 0) {
  throw new Error("registry-data/packuments is empty");
}

// Netlify's function bundler treats workspace packages as external and then
// fails at runtime on their TypeScript entrypoints. Bundle every function here
// so the deployed artifacts only import Node builtins.
await mkdir(functionDir, { recursive: true });
// Generated bundles are gitignored, so a warm build directory can hold
// functions from earlier runs. Remove them before writing the current set.
for (const file of await readdir(functionDir)) {
  if (file.endsWith(".mjs")) {
    await rm(join(functionDir, file), { force: true });
  }
}
for (const entry of functions) {
  await build({
    entryPoints: [entry.source],
    outfile: entry.output,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: false,
    minify: false,
    logLevel: "silent",
    // Dependencies such as `yaml` ship CommonJS builds that call require() for
    // Node builtins. In an ESM bundle esbuild turns those into a __require shim
    // that throws unless a real require exists. Netlify's own bundler used to
    // inject this banner as a side effect; we deploy with node_bundler = "none"
    // now, so the bundle must be loadable on its own.
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  });

  const bundle = await readFile(entry.output, "utf8");
  const externalImports = new Set<string>();
  for (const match of bundle.matchAll(/\bfrom\s+"([^"]+)"/g)) {
    const specifier = match[1]!;
    if (
      !specifier.startsWith(".") &&
      !specifier.startsWith("node:") &&
      !isBuiltin(specifier)
    ) {
      externalImports.add(specifier);
    }
  }
  if (externalImports.size > 0) {
    throw new Error(
      `${entry.output} still has external imports: ${[
        ...externalImports,
      ].join(", ")}`,
    );
  }

  // A static import scan is not enough: a CommonJS dependency can leave a
  // `require()` that only fails when the module is evaluated. Netlify deploys
  // these files with node_bundler = "none", so a bundle that cannot be
  // imported crashes every request. Load it once in a clean process.
  await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `await import(${JSON.stringify(pathToFileURL(entry.output).href)});`,
    ],
    { timeout: 15_000 },
  );
}

await rm(publishDir, { recursive: true, force: true });
await mkdir(publishDir, { recursive: true });

// The market page is a static app shell. It reads /market.json (generated
// below) and the live pstack manifest from the same origin, so no framework
// or build step is involved beyond copying files.
const webDir = join(rootDir, "web");
await requireDirectory(webDir, "web directory");
for (const entry of await readdir(webDir, { withFileTypes: true })) {
  await cp(join(webDir, entry.name), join(publishDir, entry.name), {
    recursive: true,
  });
}

let tarballCount = 0;
const tarballsDir = join(registryDir, "tarballs");
for (const entry of await readdir(tarballsDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;

  const sourceDir = join(tarballsDir, entry.name);
  const targetDir = join(publishDir, "@mcp-market", entry.name, "-");
  await mkdir(targetDir, { recursive: true });

  for (const file of await readdir(sourceDir, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".tgz")) continue;
    await copyFile(join(sourceDir, file.name), join(targetDir, file.name));
    tarballCount += 1;
  }
}

interface MarketPackument {
  name?: string;
  description?: string;
  "dist-tags"?: { latest?: string };
  versions?: Record<
    string,
    { description?: string; dist?: { tarball?: string } }
  >;
}

interface RegistryManifestFile {
  tools?: { name?: unknown; description?: unknown }[];
  requiredEnv?: unknown;
  hasSkills?: unknown;
  skills?: { name?: unknown; description?: unknown; uri?: unknown }[];
  links?: unknown;
}

interface MarketPackage {
  id: string;
  name: string;
  version: string;
  description: string;
  tarball?: string;
  tools: { name: string; description: string }[];
  requiredEnv: string[];
  hasSkills: boolean;
  skills: { name: string; description: string; uri: string }[];
  links?: Record<string, string>;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] =>
      entry[0].trim() !== "" &&
      typeof entry[1] === "string" &&
      entry[1].trim() !== "",
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

const marketPackages: MarketPackage[] = [];
for (const file of packuments.sort()) {
  const id = file.replace(/\.json$/, "");
  const packument = JSON.parse(
    await readFile(join(registryDir, "packuments", file), "utf8"),
  ) as MarketPackument;
  const latest = packument["dist-tags"]?.latest;
  const version = latest === undefined ? undefined : packument.versions?.[latest];

  let registryManifest: RegistryManifestFile | undefined;
  try {
    registryManifest = JSON.parse(
      await readFile(join(registryDir, "manifests", file), "utf8"),
    ) as RegistryManifestFile;
  } catch (error) {
    // Older registries predate the extra metadata; the page still works.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const tools = (registryManifest?.tools ?? [])
    .filter(
      (tool): tool is { name: string; description?: unknown } =>
        typeof tool?.name === "string" && tool.name !== "",
    )
    .map((tool) => ({
      name: tool.name,
      description:
        typeof tool.description === "string" ? tool.description : "",
    }));

  const skills = (registryManifest?.skills ?? [])
    .filter(
      (
        skill,
      ): skill is { name: string; description: string; uri: string } =>
        typeof skill?.name === "string" &&
        typeof skill.description === "string" &&
        typeof skill.uri === "string",
    )
    .map((skill) => ({
      name: skill.name,
      description: skill.description,
      uri: skill.uri,
    }));

  const requiredEnv = Array.isArray(registryManifest?.requiredEnv)
    ? registryManifest.requiredEnv.filter(
        (name): name is string => typeof name === "string" && name !== "",
      )
    : [];
  const links = stringRecord(registryManifest?.links);

  marketPackages.push({
    id,
    name: packument.name ?? `@mcp-market/${id}`,
    version: latest ?? "0.0.0",
    description: version?.description ?? packument.description ?? "",
    ...(version?.dist?.tarball !== undefined
      ? { tarball: version.dist.tarball }
      : {}),
    tools,
    requiredEnv,
    hasSkills: registryManifest?.hasSkills === true,
    skills,
    ...(links !== undefined ? { links } : {}),
  });
}

await writeFile(
  join(publishDir, "market.json"),
  `${JSON.stringify(
    { generatedAt: new Date().toISOString(), packages: marketPackages },
    null,
    2,
  )}\n`,
);

await writeFile(
  join(publishDir, "_headers"),
  [
    "/@mcp-market/*",
    "  Content-Type: application/octet-stream",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
    "/",
    "  Cache-Control: public, max-age=0, must-revalidate",
    "",
    "/index.html",
    "  Cache-Control: public, max-age=0, must-revalidate",
    "",
    "/market.json",
    "  Cache-Control: public, max-age=0, must-revalidate",
    "",
    "/app.js",
    "  Cache-Control: public, max-age=3600",
    "",
    "/styles.css",
    "  Cache-Control: public, max-age=3600",
    "",
  ].join("\n"),
);

console.log(
  `prepared Netlify publish directory ${publishDir} ` +
    `(${packuments.length} packuments, ${tarballCount} tarballs)`,
);
console.log(`bundled Netlify functions ${functions.map((f) => f.output).join(", ")}`);
