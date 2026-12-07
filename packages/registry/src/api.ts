import { publicBase, serverName, toResponse, type Release } from "./catalog.js";
import type { RegistryHandlerOptions } from "./index.js";

const root = "/v0.1/servers";
const headers = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-cache",
  "access-control-allow-origin": "*",
  "x-content-type-options": "nosniff",
};

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Keyset pagination keeps the next page stable if an earlier release disappears.
// Server names and generated versions are ASCII. The delimiter sorts before
// every permitted name character, including '.' and '-'.
function key(row: Release): string {
  return serverName(row) + "\0" + row.version;
}

function cursor(key: string): string {
  return btoa(key).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function parseCursor(raw: string): string | null {
  try {
    const decoded = atob(raw.replaceAll("-", "+").replaceAll("_", "/"));
    return cursor(decoded) === raw &&
      /^[a-zA-Z0-9.-]+\/[\w.-]+\0[\w.+-]+$/.test(decoded)
      ? decoded
      : null;
  } catch {
    return null;
  }
}

function timestamp(value: string): number {
  const match =
    /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(
      value,
    );
  if (!match) return NaN;
  const day = Date.parse(match[1]!);
  if (
    !Number.isFinite(day) ||
    new Date(day).toISOString().slice(0, 10) !== match[1]
  )
    return NaN;
  return Date.parse(value);
}

export async function registryApi(
  request: Request,
  options: RegistryHandlerOptions,
): Promise<Response> {
  const url = new URL(request.url);
  const reply = (
    status: number,
    data: unknown,
    extra?: Record<string, string>,
  ) =>
    new Response(request.method === "HEAD" ? null : JSON.stringify(data), {
      status,
      headers: { ...headers, ...extra },
    });
  const invalid = (error: string) => reply(422, { error });
  const missing = () =>
    reply(404, { error: "Server, version or route not found" });
  const path = url.pathname.replace(/\/$/, "");
  // Some gateways deliver the slash in the reverse-DNS name already decoded.
  // Decode the name and version exactly once, never treating them as file paths.
  const match =
    /^\/v0\.1\/servers\/([^/]+(?:\/[^/]+)?)\/versions(?:\/([^/]+))?$/.exec(
      path,
    );
  if (path !== root && !match) return missing();
  const allow = "GET, HEAD, OPTIONS";
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...headers,
        allow,
        "access-control-allow-methods": allow,
        "access-control-allow-headers": "Accept, Content-Type",
      },
    });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return reply(405, { error: "Read-only registry" }, { allow });
  }

  const query = url.searchParams;
  const include = query.get("include_deleted");
  if (include !== null && include !== "true" && include !== "false")
    return invalid("Invalid include_deleted");
  const since = match ? null : query.get("updated_since");
  const after = since === null ? -Infinity : timestamp(since);
  if (Number.isNaN(after)) return invalid("Expected an RFC3339 updated_since");
  const showDeleted = include === "true" || since !== null;

  try {
    const base = publicBase(options.publicBaseUrl ?? url.origin);
    const catalog = await options.storage.getCatalog?.();
    if (!catalog)
      return reply(503, {
        error: "Registry catalog unavailable. Run build:registry.",
      });
    let rows = catalog.filter(
      (row) =>
        (showDeleted || row.status !== "deleted") &&
        Date.parse(row.updatedAt) > after,
    );
    const detail = (row: Release) => toResponse(row, base);
    const list = (page: Release[], nextCursor?: string) =>
      reply(200, {
        servers: page.map(detail),
        metadata: { count: page.length, ...(nextCursor ? { nextCursor } : {}) },
      });

    if (match) {
      let name: string;
      let version: string | undefined;
      try {
        name = decodeURIComponent(match[1]!);
        version = match[2] && decodeURIComponent(match[2]);
      } catch {
        return reply(400, { error: "Invalid URL encoding" });
      }
      rows = rows.filter((row) => serverName(row) === name);
      if (!rows.length) return missing();
      if (!version)
        return list(
          rows.sort(
            (a, b) =>
              compare(b.publishedAt, a.publishedAt) ||
              compare(b.version, a.version),
          ),
        );
      const row = rows.find((row) =>
        version === "latest" ? row.isLatest : row.version === version,
      );
      return row ? reply(200, detail(row)) : missing();
    }

    const search = query.get("search") ?? "";
    if (search && Array.from(search.trim()).length < 3)
      return invalid("Search requires at least 3 characters");
    const version = query.get("version");
    const rawLimit = query.get("limit") ?? "30";
    const limit = Number(rawLimit);
    if (!/^\d+$/.test(rawLimit) || limit < 1 || limit > 100)
      return invalid("limit must be 1–100");
    const rawCursor = query.get("cursor");
    const last = rawCursor ? parseCursor(rawCursor) : "";
    if (last === null) return invalid("Invalid cursor");
    const needle = search.trim().toLowerCase();
    rows = rows
      .filter(
        (row) =>
          serverName(row).toLowerCase().includes(needle) &&
          (!version ||
            (version === "latest" ? row.isLatest : row.version === version)) &&
          key(row) > last,
      )
      .sort((a, b) => compare(key(a), key(b)));
    const page = rows.slice(0, limit);
    return list(
      page,
      rows.length > limit ? cursor(key(page[page.length - 1]!)) : undefined,
    );
  } catch (error) {
    console.error("Registry read failed", error);
    return reply(500, { error: "Registry read failed" });
  }
}
