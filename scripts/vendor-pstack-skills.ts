/**
 * Downloads the pstack skills tree from a pinned cursor/plugins commit and
 * writes a self-contained snapshot for `@mcp-market/pstack-skills`.
 *
 * The marketplace build never reaches GitHub: this script is a one-off
 * migration aid. Re-run it to refresh the vendored snapshot, then rebuild the
 * registry.
 */
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isUtf8 } from "node:buffer";
import * as tar from "tar";
import { parse as parseYaml } from "yaml";

const REPO = "cursor/plugins";
const REF = "main";
const COMMIT = "ab87fbc2134ca71833bfb23e44ac4cb398960053";
const SKILLS_PATH = "pstack/skills";
const LICENSE = "MIT";
const OUTPUT = fileURLToPath(
  new URL("../mcps/pstack-skills/src/assets/skills.json", import.meta.url),
);

interface SnapshotFile {
  path: string;
  uri: string;
  mimeType: string;
  size: number;
  digest: string;
  text?: string;
  blob?: string;
}

interface SnapshotSkill {
  name: string;
  description: string;
  frontmatter: Record<string, unknown>;
  uri: string;
  files: SnapshotFile[];
}

interface Snapshot {
  schemaVersion: 1;
  source: {
    repo: string;
    ref: string;
    commit: string;
    path: string;
    license: string;
  };
  skills: SnapshotSkill[];
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".md": "text/markdown",
  ".json": "application/json",
  ".jsonl": "application/jsonl",
  ".ts": "text/x-typescript",
  ".mts": "text/x-typescript",
  ".cts": "text/x-typescript",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".yml": "application/yaml",
  ".yaml": "application/yaml",
  ".toml": "application/toml",
  ".sh": "text/x-shellscript",
  ".java": "text/x-java-source",
  ".xml": "application/xml",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".tsv": "text/tab-separated-values",
  ".csv": "text/csv",
};

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function skillUri(name: string, path?: string): string {
  return path === undefined
    ? `skill://${name}`
    : `skill://${name}/${encodePath(path)}`;
}

function digestOf(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function mimeTypeOf(path: string, isText: boolean): string {
  const known = MIME_BY_EXTENSION[extname(path).toLowerCase()];
  if (known !== undefined) return known;
  return isText ? "text/plain" : "application/octet-stream";
}

async function collectFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) continue;
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(join(dir, entry.name), relative)));
    } else if (entry.isFile()) {
      files.push(relative);
    } else {
      throw new Error(
        `Unsupported entry "${entry.name}" in ${dir}: only files and directories are supported`,
      );
    }
  }
  return files;
}

function parseFrontmatter(
  text: string,
  skill: string,
): Record<string, unknown> {
  const end = text.indexOf("\n---", 4);
  if (!text.startsWith("---\n") || end === -1) {
    throw new Error(`${skill}/SKILL.md must start with a --- frontmatter block`);
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(text.slice(4, end));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${skill}/SKILL.md has invalid YAML frontmatter: ${message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${skill}/SKILL.md frontmatter must be a mapping`);
  }
  const frontmatter = parsed as Record<string, unknown>;
  if (frontmatter.name !== skill) {
    throw new Error(
      `${skill}/SKILL.md declares name "${String(frontmatter.name)}"; directory and name must match`,
    );
  }
  if (
    typeof frontmatter.description !== "string" ||
    frontmatter.description.trim() === ""
  ) {
    throw new Error(`${skill}/SKILL.md must declare a non-empty description`);
  }
  return frontmatter;
}

async function downloadSkills(): Promise<{
  root: string;
  archive: string;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "pstack-skills-"));
  const archive = join(dir, "plugins.tar.gz");
  const cleanup = (): Promise<void> => rm(dir, { recursive: true, force: true });
  try {
    const response = await fetch(
      `https://codeload.github.com/${REPO}/tar.gz/${COMMIT}`,
    );
    if (!response.ok) {
      throw new Error(
        `Failed to download ${REPO}@${COMMIT}: HTTP ${response.status}`,
      );
    }
    await writeFile(archive, new Uint8Array(await response.arrayBuffer()));
    await tar.x({
      file: archive,
      cwd: dir,
      filter: (path) => {
        const parts = path.split("/");
        return parts[1] === "pstack" && parts[2] === "skills";
      },
    });

    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(dir, entry.name, SKILLS_PATH);
      try {
        if ((await stat(candidate)).isDirectory()) {
          return { root: candidate, archive, cleanup };
        }
      } catch {
        // Not the extracted repository root.
      }
    }
    throw new Error(`Downloaded archive does not contain ${SKILLS_PATH}`);
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function main(): Promise<void> {
  const source = await downloadSkills();
  try {
    const skillNames = (await readdir(source.root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    if (skillNames.length === 0) {
      throw new Error(`No skills found in ${source.root}`);
    }

    const skills: SnapshotSkill[] = [];
    let totalBytes = 0;
    let textCount = 0;
    let binaryCount = 0;

    for (const name of skillNames) {
      const skillDir = join(source.root, name);
      const relativeFiles = await collectFiles(skillDir);
      if (!relativeFiles.includes("SKILL.md")) {
        throw new Error(`${name} has no SKILL.md`);
      }
      relativeFiles.sort((a, b) => {
        if (a === "SKILL.md") return -1;
        if (b === "SKILL.md") return 1;
        return a.localeCompare(b);
      });

      const files: SnapshotFile[] = [];
      let mainText: string | undefined;
      for (const relative of relativeFiles) {
        const bytes = await readFile(join(skillDir, relative));
        totalBytes += bytes.length;
        const isText = !bytes.includes(0) && isUtf8(bytes);
        const file: SnapshotFile = {
          path: relative,
          uri: skillUri(name, relative),
          mimeType: mimeTypeOf(relative, isText),
          size: bytes.length,
          digest: digestOf(bytes),
        };
        if (isText) {
          file.text = bytes.toString("utf8");
          textCount += 1;
          if (relative === "SKILL.md") mainText = file.text;
        } else {
          file.blob = bytes.toString("base64");
          binaryCount += 1;
        }
        files.push(file);
      }

      if (mainText === undefined) {
        throw new Error(`${name}/SKILL.md must be UTF-8 text`);
      }
      const frontmatter = parseFrontmatter(mainText, name);
      const skill: SnapshotSkill = {
        name,
        description: frontmatter.description as string,
        frontmatter,
        uri: skillUri(name),
        files,
      };
      skills.push(skill);
    }

    const snapshot: Snapshot = {
      schemaVersion: 1,
      source: {
        repo: REPO,
        ref: REF,
        commit: COMMIT,
        path: SKILLS_PATH,
        license: LICENSE,
      },
      skills,
    };

    await mkdir(dirname(OUTPUT), { recursive: true });
    const json = `${JSON.stringify(snapshot, null, 2)}\n`;
    await writeFile(OUTPUT, json);
    console.log(`wrote ${OUTPUT}`);
    console.log(
      `${skills.length} skills, ${textCount + binaryCount} files, ${totalBytes} source bytes -> ${Buffer.byteLength(json)} snapshot bytes`,
    );
    console.log(`text files: ${textCount}, binary files: ${binaryCount}`);
  } finally {
    await source.cleanup();
  }
}

await main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`vendor-pstack-skills failed: ${message}`);
  process.exit(1);
});
