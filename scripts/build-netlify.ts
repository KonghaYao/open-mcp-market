import {
  copyFile,
  mkdir,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";

const rootDir = resolve(process.cwd());
const registryDir = join(rootDir, "registry-data");
const publishDir = join(rootDir, "dist", "netlify");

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

await rm(publishDir, { recursive: true, force: true });
await mkdir(publishDir, { recursive: true });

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

await writeFile(
  join(publishDir, "_headers"),
  [
    "/@mcp-market/*",
    "  Content-Type: application/octet-stream",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
  ].join("\n"),
);

console.log(
  `prepared Netlify publish directory ${publishDir} ` +
    `(${packuments.length} packuments, ${tarballCount} tarballs)`,
);
