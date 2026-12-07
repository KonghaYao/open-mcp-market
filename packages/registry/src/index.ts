import { registryApi } from "./api.js";
import { publicBase, type Release } from "./catalog.js";

export interface TarballStream {
  size: number;
  open(): ReadableStream<Uint8Array>;
}

export interface RegistryStorage {
  getCatalog?(): Promise<Release[] | null>;
  getPackument(id: string): Promise<Uint8Array | null>;
  getTarball(
    id: string,
    filename: string,
  ): Promise<TarballStream | null>;
}

export interface RegistryHandlerOptions {
  storage: RegistryStorage;
  /** Public base for Registry packages, service defaults and npm tarballs. */
  publicBaseUrl?: string;
}

export type RegistryHandler = (request: Request) => Promise<Response>;

const SCOPE = "@mcp-market";
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const AUDIT_PATH = "/-/npm/v1/security/advisories/bulk";
const PACKUMENT_JSON = "application/json; charset=utf-8";
const TARBALL_TYPE = "application/octet-stream";

function json(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": PACKUMENT_JSON,
      "cache-control": "no-cache",
      ...extraHeaders,
    },
  });
}

function error(
  status: number,
  code: string,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return json({ error: { code, message } }, status, extraHeaders);
}

function methodNotAllowed(allow: string): Response {
  return error(405, "method_not_allowed", "Method not allowed", { allow });
}

function notFound(): Response {
  return error(404, "not_found", "Not found");
}

function decodedPath(request: Request): string | null {
  const url = new URL(request.url);
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }

  // A second encoding pass would hide separators from this router.
  if (/%2f|%2F|%5c|%5C/.test(pathname)) return null;
  if (pathname.includes("\\") || pathname.includes("\0")) return null;
  if (pathname.includes("..")) return null;
  return pathname;
}

function responseOrigin(request: Request, publicBaseUrl?: string): string {
  return publicBase(publicBaseUrl ?? new URL(request.url).origin);
}

function packumentResponse(
  bytes: Uint8Array,
  request: Request,
  options: RegistryHandlerOptions,
  headOnly: boolean,
): Response {
  const packument = JSON.parse(new TextDecoder().decode(bytes)) as {
    versions?: Record<string, { dist?: { tarball?: unknown } }>;
  };
  const origin = responseOrigin(request, options.publicBaseUrl);

  if (packument.versions && typeof packument.versions === "object") {
    for (const version of Object.values(packument.versions)) {
      const tarball = version?.dist?.tarball;
      if (typeof tarball !== "string") continue;
      version.dist!.tarball = tarball.startsWith("/")
        ? `${origin}${tarball}`
        : tarball;
    }
  }

  const body = JSON.stringify(packument);
  const headers = {
    "content-type": PACKUMENT_JSON,
    "cache-control": "no-cache",
    "content-length": String(new TextEncoder().encode(body).byteLength),
  };
  return headOnly
    ? new Response(null, { status: 200, headers })
    : new Response(body, { status: 200, headers });
}

function tarballResponse(
  tarball: TarballStream,
  headOnly: boolean,
): Response {
  const headers = {
    "content-type": TARBALL_TYPE,
    "content-length": String(tarball.size),
    "cache-control": "public, max-age=31536000, immutable",
  };
  return headOnly
    ? new Response(null, { status: 200, headers })
    : new Response(tarball.open(), { status: 200, headers });
}

async function route(
  request: Request,
  options: RegistryHandlerOptions,
): Promise<Response> {
  if (new URL(request.url).pathname.startsWith("/v0.1/")) return registryApi(request, options);
  const pathname = decodedPath(request);
  if (pathname === null) return notFound();

  const method = request.method.toUpperCase();

  if (pathname === "/") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return new Response(null, { status: 307, headers: { location: "./v0.1/servers" } });
  }

  if (pathname === "/-/ping") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return json({});
  }

  if (pathname === AUDIT_PATH) {
    if (method !== "POST") return methodNotAllowed("POST");
    // npm audits are deliberately a no-op on the internal registry.
    return json({});
  }

  const packumentMatch = new RegExp(`^/${SCOPE}/([^/]+)$`).exec(pathname);
  if (packumentMatch) {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    const id = packumentMatch[1]!;
    if (!ID_PATTERN.test(id)) return notFound();
    const bytes = await options.storage.getPackument(id);
    if (!bytes) return notFound();
    return packumentResponse(bytes, request, options, method === "HEAD");
  }

  const tarballMatch = new RegExp(`^/${SCOPE}/([^/]+)/-/([^/]+)$`).exec(
    pathname,
  );
  if (tarballMatch) {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    const id = tarballMatch[1]!;
    const filename = tarballMatch[2]!;
    if (!ID_PATTERN.test(id)) return notFound();
    if (
      filename.length === 0 ||
      filename.startsWith(".") ||
      !filename.startsWith(`${id}-`) ||
      !filename.endsWith(".tgz")
    ) {
      return notFound();
    }
    const tarball = await options.storage.getTarball(id, filename);
    if (!tarball) return notFound();
    return tarballResponse(tarball, method === "HEAD");
  }

  // A path that mentions us but does not match a known route is still a 404.
  return notFound();
}

/**
 * Creates a shared MCP and npm registry handler. It reads the catalog, packuments and
 * tarballs from the supplied storage and never exposes filesystem details.
 */
export function createRegistryHandler(
  options: RegistryHandlerOptions,
): RegistryHandler {
  return async (request: Request): Promise<Response> => {
    try {
      return await route(request, options);
    } catch (unexpected) {
      const message =
        unexpected instanceof Error ? unexpected.message : String(unexpected);
      console.error(`Registry handler error: ${message}`);
      return error(500, "internal_error", "Internal registry error");
    }
  };
}
