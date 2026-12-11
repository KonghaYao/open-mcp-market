import { isUtf8 } from "node:buffer";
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
import { extname, join } from "node:path";
import * as tar from "tar";
import { parse as parseYaml } from "yaml";
import type { SkillManifest, SkillManifestFile, SkillManifestSkill } from "@mcp-market/sdk/skills";
import type { BuiltSnapshot, PstackSource, RefResolution, SkillUpstream } from "./types.js";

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

const DEFAULT_API_BASE = "https://api.github.com";
const DEFAULT_ARCHIVE_BASE = "https://codeload.github.com";
const DEFAULT_MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

export interface GitHubSkillUpstreamOptions extends PstackSource {
  token?: string;
  fetch?: typeof fetch;
  apiBase?: string;
  archiveBase?: string;
  maxArchiveBytes?: number;
  /**
   * Restrict the snapshot to these top-level skill directories. Names that do
   * not exist upstream fail the refresh instead of silently yielding a smaller
   * manifest. Not part of `manifest.source`.
   */
  include?: readonly string[];
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function skillUri(name: string, path?: string): string {
  return path === undefined
    ? `skill://${name}`
    : `skill://${name}/${encodePath(path)}`;
}

function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function mimeTypeOf(path: string, isText: boolean): string {
  const known = MIME_BY_EXTENSION[extname(path).toLowerCase()];
  if (known !== undefined) return known;
  return isText ? "text/plain" : "application/octet-stream";
}

function parseFrontmatter(text: string, skill: string): Record<string, unknown> {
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

/**
 * Parses a GitHub source archive into the immutable manifest/blob snapshot
 * stored by the server. Exported for tests and for alternative archive
 * sources that reuse the same directory layout.
 */
export async function buildSnapshotFromArchive(
  archive: Uint8Array,
  source: PstackSource & { commit: string; include?: readonly string[] },
): Promise<BuiltSnapshot> {
  const workDir = await mkdtemp(join(tmpdir(), "pstack-server-"));
  try {
    const archivePath = join(workDir, "source.tar.gz");
    await writeFile(archivePath, archive);

    const extractDir = join(workDir, "extract");
    await mkdir(extractDir, { recursive: true });
    await tar.x({
      file: archivePath,
      cwd: extractDir,
      filter: (entryPath) => {
        const relative = entryPath
          .split("/")
          .slice(1)
          .join("/")
          .replace(/\/+$/, "");
        return relative === source.path || relative.startsWith(`${source.path}/`);
      },
    });

    let skillsRoot: string | undefined;
    for (const entry of await readdir(extractDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = join(extractDir, entry.name, source.path);
      try {
        if ((await stat(candidate)).isDirectory()) {
          skillsRoot = candidate;
          break;
        }
      } catch {
        // Not the extracted repository root.
      }
    }
    if (!skillsRoot) {
      throw new Error(`Downloaded archive does not contain ${source.path}`);
    }

    const discovered = (await readdir(skillsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    if (discovered.length === 0) {
      throw new Error(`No skills found in ${source.path}`);
    }

    let skillNames = discovered;
    if (source.include !== undefined) {
      const available = new Set(discovered);
      const missing = source.include.filter((name) => !available.has(name));
      if (missing.length > 0) {
        throw new Error(
          `Included skills not found in ${source.path}: ${missing.join(", ")}`,
        );
      }
      const included = new Set(source.include);
      skillNames = discovered.filter((name) => included.has(name));
      if (skillNames.length === 0) {
        throw new Error(`No skills selected from ${source.path}`);
      }
    }

    const blobs = new Map<string, Uint8Array>();
    const skills: SkillManifestSkill[] = [];

    for (const name of skillNames) {
      const skillDir = join(skillsRoot, name);
      const relativeFiles = (await collectFiles(skillDir)).sort((a, b) => {
        if (a === "SKILL.md") return -1;
        if (b === "SKILL.md") return 1;
        return a.localeCompare(b);
      });
      if (!relativeFiles.includes("SKILL.md")) {
        throw new Error(`${name} has no SKILL.md`);
      }

      const files: SkillManifestFile[] = [];
      let mainText: string | undefined;
      for (const relative of relativeFiles) {
        const bytes = await readFile(join(skillDir, relative));
        const isText = !bytes.includes(0) && isUtf8(bytes);
        const digest = digestOf(bytes);
        files.push({
          path: relative,
          uri: skillUri(name, relative),
          mimeType: mimeTypeOf(relative, isText),
          size: bytes.length,
          digest,
          kind: isText ? "text" : "binary",
        });
        blobs.set(digest, new Uint8Array(bytes));
        if (isText && relative === "SKILL.md") mainText = bytes.toString("utf8");
      }

      if (mainText === undefined) {
        throw new Error(`${name}/SKILL.md must be UTF-8 text`);
      }
      const frontmatter = parseFrontmatter(mainText, name);
      skills.push({
        name,
        description: frontmatter.description as string,
        frontmatter: frontmatter as SkillManifestSkill["frontmatter"],
        uri: skillUri(name),
        files,
      });
    }

    const manifest: SkillManifest = {
      schemaVersion: 1,
      source: {
        repo: source.repo,
        ref: source.ref,
        commit: source.commit,
        path: source.path,
        license: source.license,
      },
      generatedAt: new Date().toISOString(),
      skills,
    };
    return { manifest, blobs };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function validateSource(
  source: PstackSource & { include?: readonly string[] },
): void {
  if (!/^[^/]+\/[^/]+$/.test(source.repo)) {
    throw new Error(`invalid GitHub repository: ${source.repo}`);
  }
  if (source.path.startsWith("/") || source.path.split("/").includes("..")) {
    throw new Error(`invalid skills path: ${source.path}`);
  }
  for (const name of source.include ?? []) {
    if (typeof name !== "string" || name.trim() === "" || name.includes("/")) {
      throw new Error(`invalid include skill name: ${JSON.stringify(name)}`);
    }
  }
}

export function createGitHubSkillUpstream(
  options: GitHubSkillUpstreamOptions,
): SkillUpstream {
  validateSource(options);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const archiveBase = (options.archiveBase ?? DEFAULT_ARCHIVE_BASE).replace(
    /\/+$/,
    "",
  );
  const maxArchiveBytes =
    options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;

  async function resolveRef(ref: string, etag?: string): Promise<RefResolution> {
    if (/^[0-9a-f]{40}$/i.test(ref)) {
      return { commit: ref.toLowerCase() };
    }

    const headers = new Headers({
      accept: "application/vnd.github+json",
      "user-agent": "mcp-market-pstack-server",
    });
    if (etag) headers.set("if-none-match", etag);
    if (options.token) headers.set("authorization", `Bearer ${options.token}`);

    const response = await fetchImpl(
      `${apiBase}/repos/${options.repo}/commits/${encodeURIComponent(ref)}`,
      { headers },
    );
    if (response.status === 304) {
      return { notModified: true, etag: response.headers.get("etag") ?? etag };
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(
        `GitHub ref resolution failed: HTTP ${response.status} ${detail}`,
      );
    }
    const body = (await response.json()) as { sha?: unknown };
    if (typeof body.sha !== "string" || !/^[0-9a-f]{40}$/i.test(body.sha)) {
      throw new Error("GitHub ref resolution returned no valid commit sha");
    }
    return {
      commit: body.sha.toLowerCase(),
      etag: response.headers.get("etag") ?? undefined,
    };
  }

  async function fetchArchive(commit: string): Promise<Uint8Array> {
    const headers = new Headers({ "user-agent": "mcp-market-pstack-server" });
    if (options.token) headers.set("authorization", `Bearer ${options.token}`);
    const response = await fetchImpl(
      `${archiveBase}/${options.repo}/tar.gz/${commit}`,
      { headers },
    );
    if (!response.ok) {
      throw new Error(
        `GitHub archive download failed: HTTP ${response.status} for ${commit}`,
      );
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxArchiveBytes) {
      throw new Error(`GitHub archive exceeds ${maxArchiveBytes} bytes`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxArchiveBytes) {
      throw new Error(`GitHub archive exceeds ${maxArchiveBytes} bytes`);
    }
    return bytes;
  }

  return {
    resolveRef,
    async buildSnapshot(commit: string): Promise<BuiltSnapshot> {
      const archive = await fetchArchive(commit);
      return buildSnapshotFromArchive(archive, {
        ...options,
        commit,
      });
    },
  };
}
