import { catalogFile, type Release } from "@mcp-market/registry/catalog";
import type { RegistryManifest } from "@mcp-market/compiler";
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

// Discovery and installation always use the same public API as Peri.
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

// Tool descriptions and skill summaries are presentation data only. Key them
// by exact package version so stale HTML cannot describe a newer release.
const catalog = JSON.parse(await readFile(join(registryDir, catalogFile), "utf8")) as Release[];
const notes: Record<string, unknown> = {};
for (const row of catalog.filter((r) => r.isLatest && r.status === "active")) {
  const manifest = JSON.parse(
    await readFile(join(registryDir, "manifests", `${row.id}.json`), "utf8"),
  ) as RegistryManifest;
  if (manifest.version !== row.version) throw new Error(`Stale manifest for ${row.id}`);
  notes[`${row.identifier}@${row.version}`] = {
    tools: manifest.tools.map(({ name, description }) => ({ name, description })),
    hasSkills: manifest.hasSkills,
    skills: manifest.skills,
    links: manifest.links,
  };
}
const indexPath = join(publishDir, "index.html");
const html = await readFile(indexPath, "utf8");
const marker = '<script id="release-notes" type="application/json">{}</script>';
if (!html.includes(marker)) throw new Error("Missing release notes slot in web/index.html");
const safeNotes = JSON.stringify(notes).replaceAll("<", "\\u003c");
await writeFile(indexPath, html.replace(marker, () => marker.replace("{}", () => safeNotes)));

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
    "/app.js",
    "  Cache-Control: public, max-age=0, must-revalidate",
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
