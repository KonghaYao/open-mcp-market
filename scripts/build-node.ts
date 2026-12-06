import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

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
  });
  console.log(`built ${outfile}`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`build:node failed: ${message}`);
  process.exit(1);
}
