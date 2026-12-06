import { readFileSync } from "node:fs";
import {
  defineMcp,
  type SkillEntry,
  type SkillSource,
} from "@mcp-market/sdk";

interface SnapshotSource {
  repo: string;
  ref: string;
  commit: string;
  path: string;
  license: string;
}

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
  source: SnapshotSource;
  skills: SnapshotSkill[];
}

const SNAPSHOT_URL = new URL("./assets/skills.json", import.meta.url);
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

function fail(message: string): never {
  throw new Error(`pstack-skills: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeRelativePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\")) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function encodedPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/**
 * The snapshot is generated at build time, so a malformed snapshot means the
 * package is broken. Refuse to serve partial data.
 */
function assertSnapshot(value: unknown): asserts value is Snapshot {
  if (!isRecord(value)) fail("snapshot must be an object");
  if (value.schemaVersion !== 1) {
    fail(`unsupported snapshot schemaVersion ${String(value.schemaVersion)}`);
  }

  const source = value.source;
  if (
    !isRecord(source) ||
    typeof source.repo !== "string" ||
    typeof source.ref !== "string" ||
    typeof source.commit !== "string" ||
    typeof source.path !== "string" ||
    typeof source.license !== "string"
  ) {
    fail("snapshot source must declare repo/ref/commit/path/license");
  }

  if (!Array.isArray(value.skills) || value.skills.length === 0) {
    fail("snapshot must contain at least one skill");
  }

  const skillNames = new Set<string>();
  for (const [skillIndex, skill] of value.skills.entries()) {
    const where = `skills[${skillIndex}]`;
    if (!isRecord(skill)) fail(`${where} must be an object`);
    if (typeof skill.name !== "string" || !ID_PATTERN.test(skill.name)) {
      fail(`${where} has an invalid name`);
    }
    if (skillNames.has(skill.name)) fail(`duplicate skill name "${skill.name}"`);
    skillNames.add(skill.name);
    if (skill.uri !== `skill://${skill.name}`) {
      fail(`${where}.uri must be skill://${skill.name}`);
    }
    if (typeof skill.description !== "string" || skill.description.trim() === "") {
      fail(`${where} must have a non-empty description`);
    }
    if (!isRecord(skill.frontmatter)) fail(`${where}.frontmatter must be an object`);
    if (!Array.isArray(skill.files) || skill.files.length === 0) {
      fail(`${where}.files must be a non-empty array`);
    }

    const paths = new Set<string>();
    let hasMain = false;
    for (const [fileIndex, file] of skill.files.entries()) {
      const fileWhere = `${where}.files[${fileIndex}]`;
      if (!isRecord(file)) fail(`${fileWhere} must be an object`);
      if (typeof file.path !== "string" || !isSafeRelativePath(file.path)) {
        fail(`${fileWhere} has an unsafe path`);
      }
      if (file.path === "SKILL.md") hasMain = true;
      if (paths.has(file.path)) fail(`${where} lists "${file.path}" twice`);
      paths.add(file.path);
      if (file.uri !== `skill://${skill.name}/${encodedPath(file.path)}`) {
        fail(`${fileWhere}.uri does not match its path`);
      }
      if (typeof file.mimeType !== "string" || file.mimeType === "") {
        fail(`${fileWhere} has no mimeType`);
      }
      if (!Number.isInteger(file.size) || (file.size as number) < 0) {
        fail(`${fileWhere}.size must be a non-negative integer`);
      }
      if (typeof file.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(file.digest)) {
        fail(`${fileWhere}.digest must be sha256:<hex>`);
      }
      const hasText = typeof file.text === "string";
      const hasBlob = typeof file.blob === "string";
      if (hasText === hasBlob) {
        fail(`${fileWhere} must contain exactly one of text or blob`);
      }
      if (hasText && Buffer.byteLength(file.text as string, "utf8") !== file.size) {
        fail(`${fileWhere}.size does not match its text length`);
      }
    }
    if (!hasMain) fail(`${where} has no SKILL.md`);
  }
}

function loadSnapshot(): Snapshot {
  let raw: string;
  try {
    raw = readFileSync(SNAPSHOT_URL, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(`cannot read bundled snapshot at ${SNAPSHOT_URL.pathname}: ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(`bundled snapshot is not valid JSON: ${message}`);
  }
  assertSnapshot(parsed);
  return parsed;
}

const snapshot = loadSnapshot();

const publishedSkills: SkillEntry[] = snapshot.skills.map((skill) => ({
  uri: `${skill.uri}/SKILL.md`,
  frontmatter: {
    ...skill.frontmatter,
    name: skill.name,
    description: skill.description,
  },
  resources: skill.files.map((file) => ({
    uri: file.uri,
    digest: file.digest,
    size: file.size,
  })),
}));

const publishedSkillsByUri = new Map(
  publishedSkills.map((skill) => [skill.uri, skill] as const),
);

const filesByUri = new Map(
  snapshot.skills.flatMap((skill) =>
    skill.files.map((file) => [file.uri, file] as const),
  ),
);

/** Served through the official MCP Skills extension (SEP-2640). */
const skillsSource: SkillSource = {
  async list() {
    return { skills: publishedSkills };
  },
  async get(uri) {
    return publishedSkillsByUri.get(uri);
  },
  async read(uri) {
    const file = filesByUri.get(uri);
    if (!file) return undefined;
    if (typeof file.text === "string") {
      return { text: file.text, mimeType: file.mimeType };
    }
    return {
      bytes: new Uint8Array(Buffer.from(file.blob ?? "", "base64")),
      mimeType: file.mimeType,
    };
  },
};

export default defineMcp({
  name: "pstack-skills",
  description:
    "pstack Agent Skills（MIT，Lauren Tan，源自 cursor/plugins）：通过官方 MCP Skills 扩展提供 60 个技能。",
  skills: skillsSource,
  tools: [],
});
