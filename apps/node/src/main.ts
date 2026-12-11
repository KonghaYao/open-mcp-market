import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createRegistryHandler } from "@mcp-market/registry";
import { createFsStorage } from "@mcp-market/registry/fs";
import {
  createGitHubSkillUpstream,
  createPstackServer,
  type PstackServer,
  type SkillUpstream,
} from "@mcp-market/pstack-server";
import { createStorage } from "unstorage";
import fsDriver from "unstorage/drivers/fs";

const MAX_BODY_BYTES = 1024 * 1024;

export interface PstackOptions {
  cacheDir?: string;
  repo?: string;
  ref?: string;
  path?: string;
  license?: string;
  token?: string;
  refreshIntervalMs?: number;
  refreshSecret?: string;
  /** Restrict the upstream snapshot to these top-level skill directories. */
  include?: readonly string[];
  /** Test hook: replace the GitHub upstream with a deterministic one. */
  upstream?: SkillUpstream;
  /** Wait for the first refresh before returning from startServer(). */
  waitForReady?: boolean;
}

export interface StartServerOptions {
  port?: number;
  host?: string;
  data?: string;
  publicBaseUrl?: string;
  pstack?: PstackOptions;
  openspec?: PstackOptions;
  blender?: PstackOptions;
  peri?: PstackOptions;
}

export interface RunningServer {
  port: number;
  host: string;
  pstack?: PstackServer;
  openspec?: PstackServer;
  blender?: PstackServer;
  peri?: PstackServer;
  close(): Promise<void>;
}

class BodyTooLargeError extends Error {}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new BodyTooLargeError("Request body exceeds 1MB");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function requestHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(new TextEncoder().encode(text).byteLength),
  });
  response.end(text);
}

type SkillKind = "pstack" | "openspec" | "blender" | "peri";

const SKILL_DEFAULTS: Record<
  SkillKind,
  {
    repo: string;
    path: string;
    license?: string;
    include?: readonly string[];
  }
> = {
  pstack: { repo: "cursor/plugins", path: "pstack/skills" },
  openspec: { repo: "Fission-AI/OpenSpec", path: "skills" },
  blender: { repo: "EL4CTEO/blender-skills", path: "skills" },
  peri: {
    repo: "KonghaYao/peri",
    path: ".claude/skills",
    license: "Apache-2.0",
    include: ["langfuse"],
  },
};

function parseInclude(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  const names = raw
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return names.length > 0 ? names : undefined;
}

function createSkills(kind: SkillKind, options: PstackOptions): PstackServer {
  const env = (key: string) => process.env[`${kind.toUpperCase()}_${key}`];
  const defaults = SKILL_DEFAULTS[kind];
  const ref = options.ref ?? env("REF") ?? "main";
  const source = {
    repo: options.repo ?? env("REPO") ?? defaults.repo,
    ref,
    path: options.path ?? env("PATH") ?? defaults.path,
    license: options.license ?? env("LICENSE") ?? defaults.license ?? "MIT",
  };
  const include =
    options.include ?? parseInclude(env("SKILLS")) ?? defaults.include;
  const storage = createStorage({
    driver: fsDriver({
      base: resolve(options.cacheDir ?? env("SERVER_CACHE_DIR") ?? `.cache/${kind}`),
    }),
  });
  const upstream =
    options.upstream ??
    createGitHubSkillUpstream({
      ...source,
      ...(include ? { include } : {}),
      token: options.token ?? process.env.GITHUB_TOKEN,
    });
  const server = createPstackServer({
    storage,
    upstream,
    ref,
    routeBase: `/-/${kind}`,
    cacheBase: env("CACHE_BASE") ?? `${kind}:v1`,
    refreshIntervalMs: options.refreshIntervalMs ?? Number(env("REFRESH_INTERVAL_MS") ?? 0),
    refreshSecret: options.refreshSecret ?? env("REFRESH_SECRET"),
    logger: (message, error) => {
      if (error === undefined) console.error(message);
      else console.error(message, error);
    },
  });
  server.start();
  return server;
}

function createRequestHandler(
  dataDir: string,
  originHost: string,
  originPort: number,
  publicBaseUrl?: string,
  pstack?: PstackServer,
  openspec?: PstackServer,
  blender?: PstackServer,
  peri?: PstackServer,
) {
  const storage = createFsStorage(dataDir);
  const registry = createRegistryHandler({ storage, publicBaseUrl });

  return async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const abort = new AbortController();
    request.once("aborted", () => abort.abort());

    let body: Buffer | undefined;
    try {
      if (request.method === "POST") {
        body = await readRequestBody(request);
      }
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        sendJson(response, 413, {
          error: { code: "payload_too_large", message: "Request body exceeds 1MB" },
        });
        request.resume();
        return;
      }
      throw error;
    }

    const hostHeader = request.headers.host ?? `${originHost}:${originPort}`;
    let url: URL;
    try {
      url = new URL(
        request.url ?? "/",
        `http://${hostHeader}`,
      );
    } catch {
      sendJson(response, 400, {
        error: { code: "bad_request", message: "Invalid request URL" },
      });
      return;
    }

    const bodyInit = body
      ? (body.buffer.slice(
          body.byteOffset,
          body.byteOffset + body.byteLength,
        ) as ArrayBuffer)
      : undefined;

    const webRequest = new Request(url, {
      method: request.method ?? "GET",
      headers: requestHeaders(request),
      body: bodyInit && bodyInit.byteLength > 0 ? bodyInit : undefined,
      signal: abort.signal,
    });

    let webResponse: Response;
    try {
      webResponse =
        pstack && url.pathname.startsWith("/-/pstack/")
          ? await pstack.handle(webRequest)
          : openspec && url.pathname.startsWith("/-/openspec/")
            ? await openspec.handle(webRequest)
            : blender && url.pathname.startsWith("/-/blender/")
              ? await blender.handle(webRequest)
              : peri && url.pathname.startsWith("/-/peri/")
                ? await peri.handle(webRequest)
                : await registry(webRequest);
    } catch (error) {
      const message = error instanceof Error ? error.stack : String(error);
      console.error(`Node adapter error: ${message}`);
      sendJson(response, 500, {
        error: { code: "internal_error", message: "Internal server error" },
      });
      return;
    }

    response.statusCode = webResponse.status;
    for (const [name, value] of webResponse.headers) {
      response.setHeader(name, value);
    }

    const isHead = (request.method ?? "GET").toUpperCase() === "HEAD";
    if (
      isHead ||
      webResponse.status === 204 ||
      webResponse.status === 304 ||
      webResponse.body === null
    ) {
      response.end();
      return;
    }

    const stream = Readable.fromWeb(
      webResponse.body as unknown as NodeReadableStream<Uint8Array>,
    );
    const onClose = (): void => {
      if (!response.writableFinished) stream.destroy();
    };
    response.once("close", onClose);
    stream.on("error", (error) => {
      console.error(`Response stream error: ${error.message}`);
      response.destroy(error);
    });
    stream.pipe(response);
    response.once("finish", () => response.off("close", onClose));
  };
}

/**
 * Starts the local MCP and npm registry HTTP server.
 */
export async function startServer(
  options: StartServerOptions = {},
): Promise<RunningServer> {
  const host = options.host ?? "127.0.0.1";
  const data = resolve(options.data ?? "registry-data");
  const port = options.port ?? 4321;
  const pstack = options.pstack ? createSkills("pstack", options.pstack) : undefined;
  const openspec = options.openspec ? createSkills("openspec", options.openspec) : undefined;
  const blender = options.blender ? createSkills("blender", options.blender) : undefined;
  const peri = options.peri ? createSkills("peri", options.peri) : undefined;
  const handler = createRequestHandler(
    data, host, port, options.publicBaseUrl ?? process.env.MCP_REGISTRY_PUBLIC_BASE_URL,
    pstack, openspec, blender, peri,
  );

  const server = createHttpServer((request, response) => {
    void handler(request, response).catch((error: unknown) => {
      const message = error instanceof Error ? error.stack : String(error);
      console.error(`Unhandled request error: ${message}`);
      if (!response.headersSent) {
        sendJson(response, 500, {
          error: { code: "internal_error", message: "Internal server error" },
        });
      } else {
        response.destroy();
      }
    });
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(port, host, () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    throw new Error("Server did not bind to a TCP port");
  }

  if (options.pstack?.waitForReady) {
    await pstack?.ready();
  }

  if (options.openspec?.waitForReady) await openspec?.ready();

  if (options.blender?.waitForReady) await blender?.ready();

  if (options.peri?.waitForReady) await peri?.ready();

  return {
    port: address.port,
    host,
    ...(pstack ? { pstack } : {}),
    ...(openspec ? { openspec } : {}),
    ...(blender ? { blender } : {}),
    ...(peri ? { peri } : {}),
    close: async () => {
      await Promise.all([
        pstack?.close(),
        openspec?.close(),
        blender?.close(),
        peri?.close(),
      ]);
      await new Promise<void>((resolvePromise, rejectPromise) => {
        server.closeAllConnections();
        server.close((error) => {
          if (error) rejectPromise(error);
          else resolvePromise();
        });
      });
    },
  };
}

function parseArgs(argv: string[]): StartServerOptions {
  const options: StartServerOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    // Package managers may forward the `--` separator verbatim.
    if (argument === "--") continue;
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error(`${argument} requires a value`);
      }
      index += 1;
      return value;
    };
    const pstack = (): PstackOptions => (options.pstack ??= {});
    if (argument === "--port") {
      const raw = next();
      const port = Number(raw);
      if (!Number.isInteger(port) || port < 0 || port > 65_535) {
        throw new Error(`Invalid --port value: ${raw}`);
      }
      options.port = port;
    } else if (argument === "--host") {
      options.host = next();
    } else if (argument === "--data") {
      options.data = next();
    } else if (argument === "--openspec") {
      options.openspec = {};
    } else if (argument === "--blender") {
      options.blender = {};
    } else if (argument === "--peri") {
      options.peri = {};
    } else if (argument === "--pstack") {
      pstack();
    } else if (argument === "--pstack-repo") {
      pstack().repo = next();
    } else if (argument === "--pstack-ref") {
      pstack().ref = next();
    } else if (argument === "--pstack-path") {
      pstack().path = next();
    } else if (argument === "--pstack-cache") {
      pstack().cacheDir = next();
    } else if (argument === "--pstack-refresh-ms") {
      const raw = next();
      const refreshIntervalMs = Number(raw);
      if (!Number.isInteger(refreshIntervalMs) || refreshIntervalMs < 0) {
        throw new Error(`Invalid --pstack-refresh-ms value: ${raw}`);
      }
      pstack().refreshIntervalMs = refreshIntervalMs;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const server = await startServer(options);
    console.log(
      `mcp-market registry listening on http://${server.host}:${server.port} (data: ${resolve(options.data ?? "registry-data")})`,
    );
    if (options.pstack) {
      console.log(
        `pstack server enabled (repo: ${options.pstack.repo ?? process.env.PSTACK_REPO ?? "cursor/plugins"}, cache: ${resolve(options.pstack.cacheDir ?? process.env.PSTACK_SERVER_CACHE_DIR ?? ".cache/pstack")})`,
      );
    }
    if (options.blender) {
      console.log(
        `blender server enabled (repo: ${options.blender.repo ?? process.env.BLENDER_REPO ?? "EL4CTEO/blender-skills"}, cache: ${resolve(options.blender.cacheDir ?? process.env.BLENDER_SERVER_CACHE_DIR ?? ".cache/blender")})`,
      );
    }
    if (options.peri) {
      console.log(
        `peri server enabled (repo: ${options.peri.repo ?? process.env.PERI_REPO ?? "KonghaYao/peri"}, cache: ${resolve(options.peri.cacheDir ?? process.env.PERI_SERVER_CACHE_DIR ?? ".cache/peri")})`,
      );
    }
    const shutdown = (signal: string): void => {
      console.log(`Received ${signal}, shutting down`);
      void server.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to start registry: ${message}`);
    process.exit(1);
  }
}
