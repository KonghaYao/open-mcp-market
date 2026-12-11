import { createStorage } from "unstorage";
import netlifyBlobsDriver from "unstorage/drivers/netlify-blobs";
import {
  createGitHubSkillUpstream,
  createPstackServer,
  type PstackServer,
  type RefreshResult,
} from "@mcp-market/pstack-server";

/**
 * Netlify runtime for the skills cache.
 *
 * All skill sources share one Netlify Blobs store and the same
 * `createPstackServer` implementation; only the route prefix, upstream,
 * and cacheBase differ. The data lives in Netlify Blobs, so it survives cold
 * starts and is shared by every function instance. A scheduled function
 * refreshes all sources; each manifest route also warms an empty cache on
 * the first request so a fresh deploy does not stay cold until the next
 * schedule tick.
 */

const STORE_NAME = process.env.PSTACK_BLOBS_STORE ?? "pstack";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;

const storage = createStorage({
  driver: netlifyBlobsDriver({
    name: STORE_NAME,
    consistency: "strong",
  }),
});

export interface RefreshStatus {
  stage: "start" | "done" | "error";
  startedAt: string;
  finishedAt?: string;
  result?: RefreshResult;
  error?: string;
}

export interface SkillRuntimeOptions {
  /** Short name used in logs and returned by the scheduled refresh. */
  label: string;
  /** Route prefix served by this runtime, e.g. `/-/openspec`. */
  routeBase: string;
  repo: string;
  ref: string;
  path: string;
  license: string;
  cacheBase: string;
  warmupBudgetMs: number;
  lockTtlMs: number;
  refreshSecret?: string;
  token?: string;
  /** Restrict the upstream snapshot to these top-level skill directories. */
  include?: readonly string[];
}

export interface SkillRuntime {
  label: string;
  routeBase: string;
  /** Storage key for the last scheduled refresh attempt. */
  refreshStatusKey: string;
  handle(request: Request): Promise<Response>;
  refresh(): Promise<RefreshResult>;
  recordRefreshStatus(status: RefreshStatus): Promise<void>;
  readRefreshStatus(): Promise<RefreshStatus | null>;
}

async function injectRefreshStatus(
  response: Response,
  status: RefreshStatus | null,
): Promise<Response> {
  if (!status) return response;
  const body = (await response.json()) as Record<string, unknown>;
  const text = JSON.stringify({ ...body, refresh: status });
  const headers = new Headers(response.headers);
  headers.set(
    "content-length",
    String(new TextEncoder().encode(text).byteLength),
  );
  return new Response(text, { status: response.status, headers });
}

export function createSkillRuntime(
  options: SkillRuntimeOptions,
): SkillRuntime {
  const refreshStatusKey = `${options.cacheBase}:refresh-status`;
  const manifestPath = `${options.routeBase}/manifest`;
  const healthPath = `${options.routeBase}/health`;

  let serverPromise: Promise<PstackServer> | undefined;
  let warmup: Promise<void> | undefined;

  function getServer(): Promise<PstackServer> {
    serverPromise ??= Promise.resolve(
      createPstackServer({
        storage,
        upstream: createGitHubSkillUpstream({
          repo: options.repo,
          ref: options.ref,
          path: options.path,
          license: options.license,
          ...(options.include ? { include: options.include } : {}),
          ...(options.token ? { token: options.token } : {}),
        }),
        ref: options.ref,
        routeBase: options.routeBase,
        cacheBase: options.cacheBase,
        lockTtlMs: options.lockTtlMs,
        ...(options.refreshSecret
          ? { refreshSecret: options.refreshSecret }
          : {}),
      }),
    );
    return serverPromise;
  }

  async function warmUp(server: PstackServer): Promise<void> {
    warmup ??= (async () => {
      try {
        await Promise.race([
          server.refresh().then((result) => {
            console.log(`${options.label} warmup`, JSON.stringify(result));
          }),
          new Promise<void>((resolve) =>
            setTimeout(resolve, options.warmupBudgetMs),
          ),
        ]);
      } catch (error) {
        console.error(`${options.label} warmup failed`, error);
      } finally {
        warmup = undefined;
      }
    })();
    await warmup;
  }

  async function recordRefreshStatus(status: RefreshStatus): Promise<void> {
    await storage.setItem(refreshStatusKey, status);
  }

  async function readRefreshStatus(): Promise<RefreshStatus | null> {
    return await storage.getItem<RefreshStatus>(refreshStatusKey);
  }

  async function handle(request: Request): Promise<Response> {
    const server = await getServer();
    let response = await server.handle(request);
    const url = new URL(request.url);

    // Only the manifest needs a warm cache; blobs are fetched afterwards. A
    // failed warmup still returns 503 with the server's retry-after header.
    if (response.status === 503 && url.pathname === manifestPath) {
      await warmUp(server);
      response = await server.handle(request);
    }

    // Health reports the last scheduled run so a silent cron failure is
    // visible from the outside instead of only in the Netlify function logs.
    if (
      response.status === 200 &&
      request.method === "GET" &&
      url.pathname === healthPath
    ) {
      const status = await readRefreshStatus().catch(() => null);
      return await injectRefreshStatus(response, status);
    }

    return response;
  }

  return {
    label: options.label,
    routeBase: options.routeBase,
    refreshStatusKey,
    handle,
    refresh: () => getServer().then((server) => server.refresh()),
    recordRefreshStatus,
    readRefreshStatus,
  };
}

export const pstackRuntime = createSkillRuntime({
  label: "pstack",
  routeBase: "/-/pstack",
  repo: process.env.PSTACK_REPO ?? "cursor/plugins",
  ref: process.env.PSTACK_REF ?? "main",
  path: process.env.PSTACK_PATH ?? "pstack/skills",
  license: process.env.PSTACK_LICENSE ?? "MIT",
  cacheBase: process.env.PSTACK_CACHE_BASE ?? "pstack:v1",
  warmupBudgetMs: Number(process.env.PSTACK_NETLIFY_WARMUP_MS ?? "8000"),
  lockTtlMs: Number(process.env.PSTACK_LOCK_TTL_MS ?? "30000"),
  ...(process.env.PSTACK_REFRESH_SECRET
    ? { refreshSecret: process.env.PSTACK_REFRESH_SECRET }
    : {}),
  ...(GITHUB_TOKEN ? { token: GITHUB_TOKEN } : {}),
});

export const openspecRuntime = createSkillRuntime({
  label: "openspec",
  routeBase: "/-/openspec",
  repo: process.env.OPENSPEC_REPO ?? "Fission-AI/OpenSpec",
  ref: process.env.OPENSPEC_REF ?? "main",
  path: process.env.OPENSPEC_PATH ?? "skills",
  license: process.env.OPENSPEC_LICENSE ?? "MIT",
  cacheBase: process.env.OPENSPEC_CACHE_BASE ?? "openspec:v1",
  warmupBudgetMs: Number(process.env.OPENSPEC_NETLIFY_WARMUP_MS ?? "8000"),
  lockTtlMs: Number(process.env.OPENSPEC_LOCK_TTL_MS ?? "30000"),
  ...(process.env.OPENSPEC_REFRESH_SECRET
    ? { refreshSecret: process.env.OPENSPEC_REFRESH_SECRET }
    : {}),
  ...(GITHUB_TOKEN ? { token: GITHUB_TOKEN } : {}),
});

export const blenderRuntime = createSkillRuntime({
  label: "blender",
  routeBase: "/-/blender",
  repo: process.env.BLENDER_REPO ?? "EL4CTEO/blender-skills",
  ref: process.env.BLENDER_REF ?? "main",
  path: process.env.BLENDER_PATH ?? "skills",
  license: process.env.BLENDER_LICENSE ?? "MIT",
  cacheBase: process.env.BLENDER_CACHE_BASE ?? "blender:v1",
  warmupBudgetMs: Number(process.env.BLENDER_NETLIFY_WARMUP_MS ?? "8000"),
  lockTtlMs: Number(process.env.BLENDER_LOCK_TTL_MS ?? "30000"),
  ...(process.env.BLENDER_REFRESH_SECRET
    ? { refreshSecret: process.env.BLENDER_REFRESH_SECRET }
    : {}),
  ...(GITHUB_TOKEN ? { token: GITHUB_TOKEN } : {}),
});

function parseSkillList(
  raw: string | undefined,
  fallback: readonly string[],
): readonly string[] {
  if (raw === undefined) return fallback;
  const names = raw
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return names.length > 0 ? names : fallback;
}

export const periRuntime = createSkillRuntime({
  label: "peri",
  routeBase: "/-/peri",
  repo: process.env.PERI_REPO ?? "KonghaYao/peri",
  ref: process.env.PERI_REF ?? "main",
  path: process.env.PERI_PATH ?? ".claude/skills",
  license: process.env.PERI_LICENSE ?? "Apache-2.0",
  cacheBase: process.env.PERI_CACHE_BASE ?? "peri:v1",
  include: parseSkillList(process.env.PERI_SKILLS, ["langfuse"]),
  warmupBudgetMs: Number(process.env.PERI_NETLIFY_WARMUP_MS ?? "8000"),
  lockTtlMs: Number(process.env.PERI_LOCK_TTL_MS ?? "30000"),
  ...(process.env.PERI_REFRESH_SECRET
    ? { refreshSecret: process.env.PERI_REFRESH_SECRET }
    : {}),
  ...(GITHUB_TOKEN ? { token: GITHUB_TOKEN } : {}),
});

export const handlePstack = pstackRuntime.handle;
export const handleOpenspec = openspecRuntime.handle;
export const handleBlender = blenderRuntime.handle;
export const handlePeri = periRuntime.handle;
export const refreshPstack = (): Promise<RefreshResult> =>
  pstackRuntime.refresh();
export const refreshOpenspec = (): Promise<RefreshResult> =>
  openspecRuntime.refresh();
export const refreshBlender = (): Promise<RefreshResult> =>
  blenderRuntime.refresh();
export const refreshPeri = (): Promise<RefreshResult> => periRuntime.refresh();
