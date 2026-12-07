import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Storage } from "unstorage";
import { assertSkillManifest, type SkillManifest } from "@mcp-market/sdk/skills";
import { PstackCache, type RefRecord } from "./cache.js";
import type { SkillUpstream } from "./types.js";

export interface PstackServerOptions {
  storage: Storage;
  upstream: SkillUpstream;
  /** Ref name used for the cache pointer, e.g. `main`. */
  ref: string;
  /** Prefix for the manifest, blob, refresh, and health routes. */
  routeBase?: string;
  cacheBase?: string;
  /**
   * How long a refresh lock is honored. Serverless platforms kill a refresh
   * that exceeds the function timeout, so a shorter TTL lets the next request
   * retry instead of waiting out the default five minutes.
   */
  lockTtlMs?: number;
  /** Optional periodic refresh. The initial refresh always runs on start(). */
  refreshIntervalMs?: number;
  /** Required for POST /-/pstack/refresh. */
  refreshSecret?: string;
  logger?: (message: string, error?: unknown) => void;
}

export interface RefreshResult {
  changed: boolean;
  skipped?: "locked" | "not-modified" | "up-to-date";
  commit?: string;
  skills?: number;
  files?: number;
}

export interface PstackServer {
  handle(request: Request): Promise<Response>;
  refresh(options?: { force?: boolean }): Promise<RefreshResult>;
  start(): void;
  stop(): void;
  close(): Promise<void>;
  /** Resolves after the initial refresh triggered by start(). */
  ready(): Promise<void>;
}

function countFiles(manifest: SkillManifest): number {
  return manifest.skills.reduce((total, skill) => total + skill.files.length, 0);
}

const DEFAULT_ROUTE_BASE = "/-/pstack";

function normalizeRouteBase(routeBase: string): string {
  const trimmed = routeBase.replace(/\/+$/, "");
  if (!trimmed.startsWith("/")) {
    throw new Error(
      `routeBase must be an absolute path such as "/-/pstack": ${routeBase}`,
    );
  }
  return trimmed;
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header
    .split(",")
    .map((value) => value.trim())
    .some((value) => value === "*" || value === etag || value === `W/${etag}`);
}

function json(
  status: number,
  body: unknown,
  options: { headers?: Record<string, string>; head?: boolean } = {},
): Response {
  const text = JSON.stringify(body);
  const headers = new Headers(options.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("content-length", String(new TextEncoder().encode(text).byteLength));
  return new Response(options.head ? null : text, { status, headers });
}

function secretMatches(header: string | null, secret: string): boolean {
  if (!header) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Server-only GitHub skills cache. It is intentionally a separate package
 * from the MCP client so the npx bundle cannot accidentally import the
 * GitHub, archive, or unstorage code paths.
 */
export function createPstackServer(options: PstackServerOptions): PstackServer {
  const cache = new PstackCache(
    options.storage,
    options.cacheBase,
    options.lockTtlMs,
  );
  const routeBase = normalizeRouteBase(options.routeBase ?? DEFAULT_ROUTE_BASE);
  const manifestPath = `${routeBase}/manifest`;
  const blobPrefix = `${routeBase}/blobs/`;
  const refreshPath = `${routeBase}/refresh`;
  const healthPath = `${routeBase}/health`;
  const log =
    options.logger ??
    ((message: string, error?: unknown) => {
      if (error === undefined) console.error(message);
      else console.error(message, error);
    });

  let timer: ReturnType<typeof setInterval> | undefined;
  let started = false;
  let initialRefresh: Promise<void> | undefined;

  async function current(): Promise<{
    record: RefRecord;
    manifest: SkillManifest;
  } | null> {
    const record = await cache.getRef(options.ref);
    if (!record) return null;
    const manifest = await cache.getManifest(record.commit);
    if (!manifest) return null;
    return { record, manifest };
  }

  async function refresh(
    refreshOptions: { force?: boolean } = {},
  ): Promise<RefreshResult> {
    const owner = randomUUID();
    const locked = await cache.acquireRefreshLock(owner);
    if (!locked) return { changed: false, skipped: "locked" };

    try {
      const previous = await cache.getRef(options.ref);
      const resolution = await options.upstream.resolveRef(
        options.ref,
        previous?.etag,
      );
      const checkedAt = new Date().toISOString();

      if (resolution.notModified) {
        if (previous) {
          const nextEtag = resolution.etag ?? previous.etag;
          await cache.setRef(options.ref, {
            commit: previous.commit,
            ...(nextEtag ? { etag: nextEtag } : {}),
            checkedAt,
          });
        }
        return {
          changed: false,
          skipped: "not-modified",
          ...(previous ? { commit: previous.commit } : {}),
        };
      }

      const commit = resolution.commit;
      if (
        !refreshOptions.force &&
        previous?.commit === commit &&
        (await cache.hasManifest(commit))
      ) {
        const nextEtag = resolution.etag ?? previous.etag;
        await cache.setRef(options.ref, {
          commit,
          ...(nextEtag ? { etag: nextEtag } : {}),
          checkedAt,
        });
        const manifest = await cache.getManifest(commit);
        return {
          changed: false,
          skipped: "up-to-date",
          commit,
          ...(manifest
            ? { skills: manifest.skills.length, files: countFiles(manifest) }
            : {}),
        };
      }

      const snapshot = await options.upstream.buildSnapshot(commit);
      assertSkillManifest(snapshot.manifest);
      if (snapshot.manifest.source.commit !== commit) {
        throw new Error(
          `upstream returned manifest for ${snapshot.manifest.source.commit}, expected ${commit}`,
        );
      }
      await cache.putSnapshot(snapshot.manifest, snapshot.blobs);
      await cache.setRef(options.ref, {
        commit,
        ...(resolution.etag ? { etag: resolution.etag } : {}),
        checkedAt,
      });

      return {
        changed: true,
        commit,
        skills: snapshot.manifest.skills.length,
        files: countFiles(snapshot.manifest),
      };
    } finally {
      await cache.releaseRefreshLock(owner).catch((error: unknown) => {
        log("failed to release pstack refresh lock", error);
      });
    }
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const isHead = method === "HEAD";

    if (url.pathname === manifestPath) {
      if (method !== "GET" && !isHead) {
        return json(
          405,
          { error: { code: "method_not_allowed", message: "Use GET or HEAD" } },
          { headers: { allow: "GET, HEAD" } },
        );
      }
      const state = await current();
      if (!state) {
        return json(
          503,
          {
            error: {
              code: "not_ready",
              message: "pstack cache is empty; refresh the server first",
            },
          },
          { headers: { "retry-after": "5" }, head: isHead },
        );
      }

      const etag = `"${state.manifest.source.commit}"`;
      const headers = {
        etag,
        "cache-control": "no-cache",
      };
      if (etagMatches(request.headers.get("if-none-match"), etag)) {
        return new Response(null, { status: 304, headers });
      }
      return json(200, state.manifest, { headers, head: isHead });
    }

    const blobHex = url.pathname.startsWith(blobPrefix)
      ? url.pathname.slice(blobPrefix.length)
      : "";
    if (/^[0-9a-f]{64}$/.test(blobHex)) {
      if (method !== "GET" && !isHead) {
        return json(
          405,
          { error: { code: "method_not_allowed", message: "Use GET or HEAD" } },
          { headers: { allow: "GET, HEAD" } },
        );
      }
      const etag = `"${blobHex}"`;
      if (etagMatches(request.headers.get("if-none-match"), etag)) {
        return new Response(null, {
          status: 304,
          headers: {
            etag,
            "cache-control": "public, max-age=31536000, immutable",
          },
        });
      }
      const bytes = await cache.getBlob(`sha256:${blobHex}`);
      if (!bytes) {
        return json(
          404,
          { error: { code: "not_found", message: "Blob not found" } },
          { head: isHead },
        );
      }
      const body = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
      return new Response(isHead ? null : body, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(bytes.byteLength),
          "cache-control": "public, max-age=31536000, immutable",
          etag,
        },
      });
    }

    if (url.pathname === refreshPath) {
      if (method !== "POST") {
        return json(
          405,
          { error: { code: "method_not_allowed", message: "Use POST" } },
          { headers: { allow: "POST" } },
        );
      }
      if (!options.refreshSecret) {
        return json(403, {
          error: {
            code: "refresh_disabled",
            message: "PSTACK_REFRESH_SECRET is not configured",
          },
        });
      }
      if (!secretMatches(request.headers.get("authorization"), options.refreshSecret)) {
        return json(401, {
          error: { code: "unauthorized", message: "Invalid refresh secret" },
        });
      }
      const result = await refresh({
        force: url.searchParams.get("force") === "1",
      });
      return json(200, result);
    }

    if (url.pathname === healthPath) {
      if (method !== "GET" && !isHead) {
        return json(
          405,
          { error: { code: "method_not_allowed", message: "Use GET or HEAD" } },
          { headers: { allow: "GET, HEAD" } },
        );
      }
      const state = await current();
      if (!state) {
        return json(
          503,
          { status: "cold" },
          { head: isHead, headers: { "retry-after": "5" } },
        );
      }
      return json(
        200,
        {
          status: "ok",
          commit: state.manifest.source.commit,
          generatedAt: state.manifest.generatedAt,
          checkedAt: state.record.checkedAt,
          skills: state.manifest.skills.length,
          files: countFiles(state.manifest),
        },
        { head: isHead },
      );
    }

    return json(
      404,
      { error: { code: "not_found", message: "Unknown pstack route" } },
      { head: isHead },
    );
  }

  return {
    async handle(request: Request): Promise<Response> {
      try {
        return await route(request);
      } catch (error) {
        log("pstack request failed", error);
        return json(500, {
          error: {
            code: "internal_error",
            message: "pstack server error",
          },
        });
      }
    },

    refresh,

    start(): void {
      if (started) return;
      started = true;
      initialRefresh = refresh()
        .then(() => undefined)
        .catch((error: unknown) => {
          log("pstack initial refresh failed", error);
        });
      if (options.refreshIntervalMs && options.refreshIntervalMs > 0) {
        timer = setInterval(() => {
          void refresh().catch((error: unknown) => {
            log("pstack periodic refresh failed", error);
          });
        }, options.refreshIntervalMs);
        timer.unref?.();
      }
    },

    ready(): Promise<void> {
      return initialRefresh ?? Promise.resolve();
    },

    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      started = false;
    },

    async close(): Promise<void> {
      this.stop();
    },
  };
}

export { PstackCache, type RefRecord } from "./cache.js";
export {
  buildSnapshotFromArchive,
  createGitHubSkillUpstream,
  type GitHubSkillUpstreamOptions,
} from "./github.js";
export type {
  BuiltSnapshot,
  PstackSource,
  RefResolution,
  SkillUpstream,
} from "./types.js";
