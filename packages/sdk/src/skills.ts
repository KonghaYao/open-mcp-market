/** One file of a skill, as published by the MCP Skills extension (SEP-2640). */
export interface SkillResourceRef {
  uri: string;
  /** SHA-256 of the file's raw bytes, as `sha256:<hex>`. */
  digest: string;
  /** Length of the file's raw bytes. */
  size: number;
  [key: string]: unknown;
}

/** A `skills/list` / `skills/get` entry. */
export interface SkillEntry {
  /** Resource URI of the skill's `SKILL.md`; its parent segment must equal `frontmatter.name`. */
  uri: string;
  /** The `SKILL.md` frontmatter, verbatim. */
  frontmatter: Record<string, unknown> & {
    name: string;
    description: string;
  };
  /** Every file of the skill, or `"dynamic"`. */
  resources: SkillResourceRef[] | "dynamic";
  [key: string]: unknown;
}

/** Content of one skill file. */
export type SkillFileContent =
  | { text: string; mimeType?: string }
  | { bytes: Uint8Array; mimeType?: string };

/**
 * Authoring surface for the official MCP Skills extension (SEP-2640). The
 * shell adapts it into the extension's `SkillSource`; this interface only
 * describes what an MCP author must provide.
 */
export interface SkillSource {
  list(
    params: { cursor?: string },
    context: { env: Record<string, string | undefined> },
  ): Promise<{ skills: SkillEntry[]; nextCursor?: string }>;
  get(
    uri: string,
    context: { env: Record<string, string | undefined> },
  ): Promise<SkillEntry | undefined>;
  read(
    uri: string,
    context: { env: Record<string, string | undefined> },
  ): Promise<SkillFileContent | undefined>;
}

/** Immutable metadata for one file in a synced skill manifest. */
export interface SkillManifestFile {
  /** Path relative to the skill's root, using `/` separators. */
  path: string;
  /** `skill://<skill>/<path>` URI served through SEP-2640. */
  uri: string;
  mimeType: string;
  size: number;
  /** `sha256:<hex>` of the file's raw bytes. */
  digest: string;
  /** Whether the client should expose the bytes as text or as a byte array. */
  kind: "text" | "binary";
}

/** One skill in a synced skill manifest. */
export interface SkillManifestSkill {
  name: string;
  description: string;
  /** Parsed `SKILL.md` frontmatter. */
  frontmatter: Record<string, unknown> & {
    name: string;
    description: string;
  };
  /** Base URI without `/SKILL.md`, e.g. `skill://architect`. */
  uri: string;
  files: SkillManifestFile[];
}

export interface SkillManifestSource {
  repo: string;
  ref: string;
  commit: string;
  path: string;
  license: string;
}

/**
 * Wire format between the skills server and clients. It deliberately contains
 * no file contents: blobs are fetched separately by digest and cached
 * immutably by both sides.
 */
export interface SkillManifest {
  schemaVersion: 1;
  source: SkillManifestSource;
  generatedAt: string;
  skills: SkillManifestSkill[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value === "") {
    throw new Error(`skill manifest: ${label} must be a non-empty string`);
  }
}

/**
 * Validates data received from the server before any of it is written to the
 * local cache. A malformed manifest is a hard failure rather than a partially
 * working skill catalog.
 */
export function assertSkillManifest(value: unknown): asserts value is SkillManifest {
  if (!isRecord(value)) {
    throw new Error("skill manifest: expected an object");
  }
  if (value.schemaVersion !== 1) {
    throw new Error(
      `skill manifest: unsupported schemaVersion ${String(value.schemaVersion)}`,
    );
  }

  const source = value.source;
  if (!isRecord(source)) {
    throw new Error("skill manifest: source must be an object");
  }
  for (const field of ["repo", "ref", "commit", "path", "license"] as const) {
    assertString(source[field], `source.${field}`);
  }
  assertString(value.generatedAt, "generatedAt");

  if (!Array.isArray(value.skills)) {
    throw new Error("skill manifest: skills must be an array");
  }

  const seenSkills = new Set<string>();
  for (const [skillIndex, rawSkill] of value.skills.entries()) {
    const where = `skills[${skillIndex}]`;
    if (!isRecord(rawSkill)) {
      throw new Error(`skill manifest: ${where} must be an object`);
    }
    assertString(rawSkill.name, `${where}.name`);
    assertString(rawSkill.description, `${where}.description`);
    assertString(rawSkill.uri, `${where}.uri`);
    if (seenSkills.has(rawSkill.name)) {
      throw new Error(`skill manifest: duplicate skill "${rawSkill.name}"`);
    }
    seenSkills.add(rawSkill.name);

    const frontmatter = rawSkill.frontmatter;
    if (!isRecord(frontmatter)) {
      throw new Error(`skill manifest: ${where}.frontmatter must be an object`);
    }
    if (frontmatter.name !== rawSkill.name) {
      throw new Error(
        `skill manifest: ${where}.frontmatter.name must equal "${rawSkill.name}"`,
      );
    }
    if (frontmatter.description !== rawSkill.description) {
      throw new Error(
        `skill manifest: ${where}.frontmatter.description must equal ${where}.description`,
      );
    }

    if (!Array.isArray(rawSkill.files)) {
      throw new Error(`skill manifest: ${where}.files must be an array`);
    }
    const seenUris = new Set<string>();
    let hasMain = false;
    for (const [fileIndex, rawFile] of rawSkill.files.entries()) {
      const fileWhere = `${where}.files[${fileIndex}]`;
      if (!isRecord(rawFile)) {
        throw new Error(`skill manifest: ${fileWhere} must be an object`);
      }
      assertString(rawFile.path, `${fileWhere}.path`);
      assertString(rawFile.uri, `${fileWhere}.uri`);
      assertString(rawFile.mimeType, `${fileWhere}.mimeType`);
      if (typeof rawFile.size !== "number" || !Number.isSafeInteger(rawFile.size) || rawFile.size < 0) {
        throw new Error(`skill manifest: ${fileWhere}.size must be a non-negative integer`);
      }
      if (
        typeof rawFile.digest !== "string" ||
        !/^sha256:[0-9a-f]{64}$/.test(rawFile.digest)
      ) {
        throw new Error(`skill manifest: ${fileWhere}.digest must be sha256:<hex>`);
      }
      if (rawFile.kind !== "text" && rawFile.kind !== "binary") {
        throw new Error(`skill manifest: ${fileWhere}.kind must be text or binary`);
      }
      if (seenUris.has(rawFile.uri)) {
        throw new Error(`skill manifest: duplicate file URI "${rawFile.uri}"`);
      }
      seenUris.add(rawFile.uri);
      if (rawFile.path === "SKILL.md") {
        hasMain = true;
        if (rawFile.kind !== "text") {
          throw new Error(`skill manifest: ${where}/SKILL.md must be text`);
        }
      }
    }
    if (!hasMain) {
      throw new Error(`skill manifest: ${where} has no SKILL.md`);
    }
  }
}
