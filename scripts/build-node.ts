import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const rootDir = resolve(process.cwd());
const outfile = join(rootDir, "dist", "node.mjs");
await mkdir(dirname(outfile), { recursive: true });

try {
  await build({
    entryPoints: [join(rootDir, "apps", "node", "src", "main.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: false,
    minify: false,
    logLevel: "info",
    absWorkingDir: rootDir,
    // `yaml` is CJS and calls `require("process")` at load time. In an ESM
    // bundle esbuild's `__require` fallback throws unless a real `require`
    // exists in module scope.
    banner: {
      js: "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);",
    },
  });
  // Loading the bundle is cheap and catches ESM/CJS interop failures (for
  // example a CJS dependency calling `require("node:...")`) that a successful
  // esbuild pass does not surface.
  await import(pathToFileURL(outfile).href);
  console.log(`built ${outfile}`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`build:node failed: ${message}`);
  process.exit(1);
}
