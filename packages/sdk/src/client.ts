import {
  assertSkillManifest,
  type SkillEntry,
  type SkillFileContent,
  type SkillManifest,
  type SkillManifestFile,
  type SkillManifestSkill,
  type SkillSource,
} from "./skills.js";

export interface CachedSkillManifest {
  /** Value of the server's `ETag` header. */
  etag: string;
  manifest: SkillManifest;
}

/** Local, content-addressed cache used by the client sync layer. */
export interface SkillManifestCache {
  readManifest(): Promise<CachedSkillManifest | undefined>;
  writeManifest(value: CachedSkillManifest): Promise<void>;
  readBlob(digest: string): Promise<Uint8Array | undefined>;
  writeBlob(digest: string, bytes: Uint8Array): Promise<void>;
}

export interface RemoteSkillSourceOptions {
  /** Base server URL, without a trailing slash. */
  baseUrl: string;
  /** Prefix for the manifest and blob routes. */
  routeBase?: string;
  cache: SkillManifestCache;
  fetch?: typeof fetch;
  /**
   * How long a loaded manifest may be used before revalidating with the
   * server. Set to 0 to send a conditional request on every operation.
   */
  revalidateMs?: number;
}

const DEFAULT_ROUTE_BASE = "/-/pstack";
const DEFAULT_REVALIDATE_MS = 30_000;

function trimBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed === "") throw new Error("skills server baseUrl must not be empty");
  return trimmed;
}

function normalizeRouteBase(routeBase: string): string {
  const trimmed = routeBase.replace(/\/+$/, "");
  if (!trimmed.startsWith("/")) {
    throw new Error(
      `routeBase must be an absolute path such as "/-/pstack": ${routeBase}`,
    );
  }
  return trimmed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header
    .split(",")
    .map((value) => value.trim())
    .some((value) => value === "*" || value === etag || value === `W/${etag}`);
}

function digestHex(digest: string): string {
  const match = /^sha256:([0-9a-f]{64})$/.exec(digest);
  if (!match) throw new Error(`invalid skill digest: ${digest}`);
  return match[1]!;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const copy = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const hash = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(hash))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function toEntry(skill: SkillManifestSkill): SkillEntry {
  return {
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
  };
}

/**
 * Creates an MCP Skills source backed by a remote manifest and an immutable
 * blob cache. Manifest requests use `If-None-Match`; blobs are addressed by
 * digest, so a cached blob never needs to be downloaded again.
 */
export function createRemoteSkillSource(
  options: RemoteSkillSourceOptions,
): SkillSource {
  const baseUrl = trimBaseUrl(options.baseUrl);
  const routeBase = normalizeRouteBase(options.routeBase ?? DEFAULT_ROUTE_BASE);
  const manifestPath = `${routeBase}/manifest`;
  const blobPath = `${routeBase}/blobs/`;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch is not available in this runtime");
  }
  const revalidateMs = Math.max(
    0,
    options.revalidateMs ?? DEFAULT_REVALIDATE_MS,
  );

  let manifest: SkillManifest | undefined;
  let checkedAt = 0;
  let loading: Promise<SkillManifest> | undefined;

  async function readCache(): Promise<CachedSkillManifest | undefined> {
    try {
      return await options.cache.readManifest();
    } catch {
      return undefined;
    }
  }

  async function fetchManifest(cached?: CachedSkillManifest): Promise<SkillManifest> {
    const headers = new Headers();
    if (cached) headers.set("if-none-match", cached.etag);

    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${manifestPath}`, { headers });
    } catch (error) {
      if (cached) return cached.manifest;
      throw new Error(
        `cannot reach pstack server at ${baseUrl}: ${errorMessage(error)}`,
      );
    }

    if (response.status === 304) {
      if (!cached) {
        throw new Error("pstack server returned 304 without a cached manifest");
      }
      return cached.manifest;
    }

    if (!response.ok) {
      if (cached) return cached.manifest;
      throw new Error(
        `pstack server returned HTTP ${response.status} for ${manifestPath}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      throw new Error(`invalid pstack manifest JSON: ${errorMessage(error)}`);
    }
    assertSkillManifest(parsed);

    const nextEtag = response.headers.get("etag") ?? `"${parsed.source.commit}"`;
    await options.cache
      .writeManifest({ etag: nextEtag, manifest: parsed })
      .catch(() => undefined);
    return parsed;
  }

  async function getManifest(force = false): Promise<SkillManifest> {
    if (manifest && !force && Date.now() - checkedAt < revalidateMs) {
      return manifest;
    }
    if (loading) return loading;

    loading = (async () => {
      const cached = await readCache();
      let validCached: CachedSkillManifest | undefined;
      if (cached) {
        try {
          assertSkillManifest(cached.manifest);
          validCached = cached;
        } catch {
          // A stale or corrupt cache is ignored and replaced by the server.
        }
      }
      const next = await fetchManifest(validCached);
      manifest = next;
      checkedAt = Date.now();
      return next;
    })();

    try {
      return await loading;
    } finally {
      loading = undefined;
    }
  }

  async function readFile(file: SkillManifestFile): Promise<Uint8Array> {
    const cached = await options.cache.readBlob(file.digest).catch(() => undefined);
    if (cached) return cached;

    const hex = digestHex(file.digest);
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${blobPath}${hex}`);
    } catch (error) {
      throw new Error(
        `cannot fetch skill file ${file.uri} from ${baseUrl}: ${errorMessage(error)}`,
      );
    }

    if (response.status === 304) {
      const retry = await options.cache.readBlob(file.digest);
      if (retry) return retry;
      throw new Error(`pstack server returned 304 for uncached file ${file.uri}`);
    }
    if (!response.ok) {
      throw new Error(
        `pstack server returned HTTP ${response.status} for ${file.uri}`,
      );
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== file.size) {
      throw new Error(
        `skill file ${file.uri} has size ${bytes.byteLength}, expected ${file.size}`,
      );
    }
    if ((await sha256(bytes)) !== hex) {
      throw new Error(`skill file ${file.uri} failed its sha256 check`);
    }
    await options.cache.writeBlob(file.digest, bytes).catch(() => undefined);
    return bytes;
  }

  return {
    async list() {
      const current = await getManifest();
      return { skills: current.skills.map(toEntry) };
    },

    async get(uri) {
      const current = await getManifest();
      const skill = current.skills.find(
        (candidate) => `${candidate.uri}/SKILL.md` === uri,
      );
      return skill ? toEntry(skill) : undefined;
    },

    async read(uri) {
      const current = await getManifest();
      for (const skill of current.skills) {
        const file = skill.files.find((candidate) => candidate.uri === uri);
        if (!file) continue;
        const bytes = await readFile(file);
        const content: SkillFileContent =
          file.kind === "text"
            ? { text: new TextDecoder().decode(bytes), mimeType: file.mimeType }
            : { bytes, mimeType: file.mimeType };
        return content;
      }
      return undefined;
    },
  };
}
