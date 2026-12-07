import { createStorage } from "unstorage";
import netlifyBlobsDriver from "unstorage/drivers/netlify-blobs";
import {
  createGitHubSkillUpstream,
  createPstackServer,
  type PstackServer,
} from "@mcp-market/pstack-server";

/**
 * Netlify runtime for the pstack cache.
 *
 * The data lives in Netlify Blobs, so it survives cold starts and is shared by
 * every function instance. A scheduled function refreshes it; the manifest
 * route also warms an empty cache on the first request so a fresh deploy does
 * not stay cold until the next schedule tick.
 */

const REF = process.env.PSTACK_REF ?? "main";
const SOURCE = {
  repo: process.env.PSTACK_REPO ?? "cursor/plugins",
  ref: REF,
  path: process.env.PSTACK_PATH ?? "pstack/skills",
  license: process.env.PSTACK_LICENSE ?? "MIT",
};
const CACHE_BASE = process.env.PSTACK_CACHE_BASE ?? "pstack:v1";
const STORE_NAME = process.env.PSTACK_BLOBS_STORE ?? "pstack";
const WARMUP_BUDGET_MS = Number(
  process.env.PSTACK_NETLIFY_WARMUP_MS ?? "8000",
);
const LOCK_TTL_MS = Number(process.env.PSTACK_LOCK_TTL_MS ?? "30000");

let serverPromise: Promise<PstackServer> | undefined;
let warmup: Promise<void> | undefined;

function getServer(): Promise<PstackServer> {
  serverPromise ??= Promise.resolve(
    createPstackServer({
      storage: createStorage({
        driver: netlifyBlobsDriver({
          name: STORE_NAME,
          consistency: "strong",
        }),
      }),
      upstream: createGitHubSkillUpstream({
        ...SOURCE,
        ...(process.env.GITHUB_TOKEN ? { token: process.env.GITHUB_TOKEN } : {}),
      }),
      ref: REF,
      cacheBase: CACHE_BASE,
      lockTtlMs: LOCK_TTL_MS,
      ...(process.env.PSTACK_REFRESH_SECRET
        ? { refreshSecret: process.env.PSTACK_REFRESH_SECRET }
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
          console.log("pstack warmup", JSON.stringify(result));
        }),
        new Promise<void>((resolve) => setTimeout(resolve, WARMUP_BUDGET_MS)),
      ]);
    } catch (error) {
      console.error("pstack warmup failed", error);
    } finally {
      warmup = undefined;
    }
  })();
  await warmup;
}

export async function handlePstack(request: Request): Promise<Response> {
  const server = await getServer();
  let response = await server.handle(request);

  // Only the manifest needs a warm cache; blobs are fetched afterwards. A
  // failed warmup still returns 503 with the server's retry-after header.
  if (
    response.status === 503 &&
    new URL(request.url).pathname === "/-/pstack/manifest"
  ) {
    await warmUp(server);
    response = await server.handle(request);
  }

  return response;
}

export async function refreshPstack() {
  const server = await getServer();
  return await server.refresh();
}
