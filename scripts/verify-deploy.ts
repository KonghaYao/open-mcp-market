import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { official, type ServerResponse } from "@mcp-market/registry/catalog";

/**
 * Post-deploy smoke test for the Netlify registry, the four skills cache
 * sources, and the static market page.
 *
 *   pnpm verify:deploy https://<site>.netlify.app [--no-pstack] [--no-openspec]
 *     [--no-blender] [--no-peri] [--no-market] [@scope/pkg ...]
 *
 * Checks both scoped packument spellings, the rewritten tarball URL, the
 * static tarball (content type, cache header, gzip magic), all skills
 * manifests/blobs (warmup, ETag revalidation, digest), and the market page.
 */

const args = process.argv.slice(2);
const baseArg = args.find((arg) => !arg.startsWith("--"));
const baseUrl = (baseArg ?? "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error(
    "usage: pnpm verify:deploy https://<site>.netlify.app [--no-pstack] [--no-openspec] [--no-blender] [--no-peri] [--no-market] [@scope/pkg ...]",
  );
  process.exit(2);
}

async function registryJson<T>(path: string): Promise<T> {
  const response = await fetch(baseUrl + path, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return await response.json() as T;
}

interface Page {
  servers: ServerResponse[];
  metadata: { count: number; nextCursor?: string };
}

async function checkRegistry(): Promise<Map<string, string>> {
  const packages = new Map<string, string>();
  const seen = new Set<string>();
  const query = new URLSearchParams({ version: "latest", limit: "1" });
  for (;;) {
    const page = await registryJson<Page>(`/v0.1/servers?${query}`);
    if (page.metadata.count !== page.servers.length || page.servers.length > 1) {
      throw new Error("Invalid Registry page");
    }
    for (const entry of page.servers) {
      const { name, version } = entry.server;
      const path = `/v0.1/servers/${encodeURIComponent(name)}/versions`;
      const history = await registryJson<Page>(path);
      const latest = await registryJson<ServerResponse>(path + "/latest");
      const exact = await registryJson<ServerResponse>(path + "/" + encodeURIComponent(version));
      const search = await registryJson<Page>(`/v0.1/servers?version=latest&search=${encodeURIComponent(name)}`);
      if (!isDeepStrictEqual(latest, entry) || !isDeepStrictEqual(exact, entry) ||
          !history.servers.some((r) => isDeepStrictEqual(r, entry)) ||
          !search.servers.some((r) => isDeepStrictEqual(r, entry))) {
        throw new Error(`${name}: Registry listing, search and version routes disagree`);
      }
      const meta = entry._meta[official];
      const pkg = entry.server.packages?.[0];
      if (!meta.isLatest || meta.status !== "active" || !pkg || pkg.registryType !== "npm" ||
          pkg.transport.type !== "stdio" || pkg.version !== version || pkg.registryBaseUrl !== baseUrl + "/") {
        throw new Error(`${name}: invalid release, npm version or public origin`);
      }
      const skillClient = pkg.identifier === "@mcp-market/openspec" ||
        pkg.identifier === "@mcp-market/pstack-skills" ||
        pkg.identifier === "@mcp-market/blender-skills" ||
        pkg.identifier === "@mcp-market/peri-skills";
      if (skillClient && pkg.environmentVariables.length > 0) {
        throw new Error(`${name}: skill client must not declare environment variables`);
      }
      if (packages.has(pkg.identifier)) throw new Error(`Duplicate latest: ${name}`);
      packages.set(pkg.identifier, pkg.version);
      pass(`Registry ${name}`, version);
    }
    const cursor = page.metadata.nextCursor;
    if (!cursor) break;
    if (seen.has(cursor)) throw new Error("Repeated Registry cursor");
    seen.add(cursor);
    query.set("cursor", cursor);
  }
  if (!packages.size) throw new Error("Registry is empty");
  const retired = await fetch(baseUrl + "/market.json", { signal: AbortSignal.timeout(15_000) });
  if (retired.status !== 404) throw new Error("Legacy /market.json must be absent");
  return packages;
}

interface Failure {
  check: string;
  detail: string;
}

const failures: Failure[] = [];

function fail(check: string, detail: string): void {
  failures.push({ check, detail });
  console.log(`FAIL ${check}: ${detail}`);
}

function pass(check: string, detail = ""): void {
  console.log(`ok   ${check}${detail ? ` (${detail})` : ""}`);
}

async function getPackument(name: string, encoded: boolean) {
  const path = encoded ? name.replace("/", "%2f") : name;
  const url = `${baseUrl}/${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    fail(
      `packument ${encoded ? "encoded" : "literal"} ${name}`,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
  if (!response.ok) {
    fail(
      `packument ${encoded ? "encoded" : "literal"} ${name}`,
      `HTTP ${response.status} ${url}`,
    );
    return undefined;
  }
  try {
    const packument = (await response.json()) as {
      "dist-tags"?: Record<string, string>;
      versions?: Record<string, { dist?: { tarball?: string } }>;
    };
    pass(
      `packument ${encoded ? "encoded" : "literal"} ${name}`,
      `HTTP ${response.status}`,
    );
    return packument;
  } catch (error) {
    fail(
      `packument ${encoded ? "encoded" : "literal"} ${name}`,
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

const releases = await checkRegistry();
const selected = args.filter((arg) => arg !== baseArg && !arg.startsWith("--"));
const names = selected.length ? selected : [...releases.keys()];
console.log(`checking ${names.length} package(s) at ${baseUrl}\n`);

for (const name of names) {
  const literal = await getPackument(name, false);
  const encoded = await getPackument(name, true);
  if (!literal || !encoded) continue;

  const versions = literal.versions ?? {};
  const latest =
    literal["dist-tags"]?.latest ??
    Object.keys(versions).sort().at(-1);
  if (!latest) {
    fail(`latest ${name}`, "packument has no versions");
    continue;
  }

  if (releases.get(name) !== latest || encoded["dist-tags"]?.latest !== latest) {
    fail(`version ${name}`, "Registry and npm disagree");
  }
  const tarball = versions[latest]?.dist?.tarball;
  if (typeof tarball !== "string" || tarball === "") {
    fail(`latest ${name}`, "no dist.tarball");
    continue;
  }
  if (!tarball.startsWith(`${baseUrl}/`)) {
    fail(
      `tarball origin ${name}`,
      `dist.tarball is ${tarball}, expected it to start with ${baseUrl}/`,
    );
  } else {
    pass(`tarball origin ${name}`, latest);
  }

  const head = await fetch(tarball, {
    method: "HEAD",
    signal: AbortSignal.timeout(15_000),
  }).catch((error: unknown) => {
    fail(
      `tarball HEAD ${name}`,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  });
  if (!head) continue;
  if (!head.ok) {
    fail(`tarball HEAD ${name}`, `HTTP ${head.status}`);
  } else {
    const type = head.headers.get("content-type") ?? "";
    const length = Number(head.headers.get("content-length") ?? "0");
    if (!type.includes("application/octet-stream")) {
      fail(`tarball content-type ${name}`, type || "(missing)");
    } else if (!(length > 0)) {
      fail(`tarball content-length ${name}`, String(length));
    } else {
      pass(`tarball HEAD ${name}`, `${length} bytes`);
    }
    const cache = head.headers.get("cache-control") ?? "";
    if (!cache.includes("immutable")) {
      console.log(`warn cache-control ${name}: ${cache || "(missing)"}`);
    }
  }

  const download = await fetch(tarball, {
    signal: AbortSignal.timeout(30_000),
  }).catch((error: unknown) => {
    fail(
      `tarball GET ${name}`,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  });
  if (!download) continue;
  if (!download.ok) {
    fail(`tarball GET ${name}`, `HTTP ${download.status}`);
    continue;
  }
  const bytes = new Uint8Array(await download.arrayBuffer());
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    fail(`tarball body ${name}`, "does not start with the gzip magic bytes");
    continue;
  }
  pass(`tarball body ${name}`, `${bytes.byteLength} bytes`);

  if (
    name === "@mcp-market/openspec" ||
    name === "@mcp-market/pstack-skills" ||
    name === "@mcp-market/blender-skills" ||
    name === "@mcp-market/peri-skills"
  ) {
    const bundle = gunzipSync(bytes).toString("utf8");
    if (!bundle.includes(baseUrl)) {
      fail(
        `baked service URL ${name}`,
        `bundle does not contain the deployment origin ${baseUrl}`,
      );
    } else {
      pass(`baked service URL ${name}`, baseUrl);
    }
  }
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  label: string,
): Promise<Response | undefined> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(90_000),
      });
      if (
        response.status !== 502 &&
        response.status !== 503 &&
        response.status !== 504
      ) {
        return response;
      }
      if (attempt === 19) return response;
    } catch (error) {
      if (attempt === 19) {
        fail(
          `${label} manifest`,
          error instanceof Error ? error.message : String(error),
        );
        return undefined;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  return undefined;
}

interface DeployManifest {
  source?: { commit?: string; repo?: string; path?: string; license?: string };
  skills?: Array<{
    name?: string;
    files?: Array<{
      path?: string;
      uri?: string;
      size?: number;
      digest?: string;
      kind?: string;
    }>;
  }>;
}

interface SkillSourceCheck {
  key: string;
  routeBase: string;
  repo: string;
  minSkills: number;
}

const skillSources: SkillSourceCheck[] = [
  {
    key: "pstack",
    routeBase: "/-/pstack",
    repo: "cursor/plugins",
    minSkills: 1,
  },
  {
    key: "openspec",
    routeBase: "/-/openspec",
    repo: "Fission-AI/OpenSpec",
    minSkills: 12,
  },
  {
    key: "blender",
    routeBase: "/-/blender",
    repo: "EL4CTEO/blender-skills",
    minSkills: 20,
  },
  {
    key: "peri",
    routeBase: "/-/peri",
    repo: "KonghaYao/peri",
    minSkills: 1,
  },
].filter((source) => !args.includes(`--no-${source.key}`));

for (const source of skillSources) {
  console.log(`\n${source.key}:`);
  const label = source.key;
  const manifestResponse = await fetchWithRetry(
    `${baseUrl}${source.routeBase}/manifest`,
    {},
    label,
  );
  if (!manifestResponse) continue;
  if (!manifestResponse.ok) {
    fail(`${label} manifest`, `HTTP ${manifestResponse.status}`);
    continue;
  }

  const manifest = (await manifestResponse.json()) as DeployManifest;
  const commit = manifest.source?.commit ?? "";
  const skills = manifest.skills ?? [];
  if (skills.length < source.minSkills) {
    fail(
      `${label} manifest`,
      `${skills.length} skills, expected at least ${source.minSkills}`,
    );
  } else {
    pass(
      `${label} manifest`,
      `${skills.length} skills, commit ${commit.slice(0, 7)}`,
    );
  }
  if (manifest.source?.repo !== source.repo) {
    fail(
      `${label} source`,
      `repo is ${manifest.source?.repo ?? "(missing)"}, expected ${source.repo}`,
    );
  } else {
    pass(`${label} source`, manifest.source.repo);
  }

  const etag = manifestResponse.headers.get("etag");
  if (!etag) {
    fail(`${label} etag`, "missing");
  } else {
    const conditional = await fetch(
      `${baseUrl}${source.routeBase}/manifest`,
      {
        headers: { "if-none-match": etag },
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (conditional.status === 304) {
      pass(`${label} conditional`, "304");
    } else {
      fail(`${label} conditional`, `HTTP ${conditional.status}`);
    }
  }

  const file =
    skills[0]?.files?.find((entry) => entry.path === "SKILL.md") ??
    skills[0]?.files?.[0];
  if (!file?.digest?.startsWith("sha256:") || typeof file.size !== "number") {
    fail(`${label} blob`, "first skill has no valid SKILL.md digest");
  } else {
    const blobUrl = `${baseUrl}${source.routeBase}/blobs/${file.digest.slice("sha256:".length)}`;
    const blobResponse = await fetch(blobUrl, {
      signal: AbortSignal.timeout(60_000),
    }).catch((error: unknown) => {
      fail(
        `${label} blob`,
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    });
    if (blobResponse) {
      if (!blobResponse.ok) {
        fail(`${label} blob`, `HTTP ${blobResponse.status}`);
      } else {
        const bytes = Buffer.from(await blobResponse.arrayBuffer());
        const type = blobResponse.headers.get("content-type") ?? "";
        const hex = createHash("sha256").update(bytes).digest("hex");
        if (bytes.byteLength !== file.size) {
          fail(`${label} blob size`, `${bytes.byteLength} !== ${file.size}`);
        } else if (`sha256:${hex}` !== file.digest) {
          fail(`${label} blob digest`, "sha256 mismatch");
        } else if (!type.includes("application/octet-stream")) {
          fail(`${label} blob content-type`, type || "(missing)");
        } else {
          pass(
            `${label} blob`,
            `${skills[0]?.name}/${file.path} ${bytes.byteLength} bytes`,
          );
        }
      }
    }
  }

  const health = await fetch(`${baseUrl}${source.routeBase}/health`, {
    signal: AbortSignal.timeout(30_000),
  }).catch(() => undefined);
  if (!health) {
    fail(`${label} health`, "request failed");
  } else if (!health.ok) {
    fail(`${label} health`, `HTTP ${health.status}`);
  } else {
    const body = (await health.json()) as {
      skills?: number;
      files?: number;
      refresh?: { stage?: string; checkedAt?: string };
    };
    pass(
      `${label} health`,
      `${body.skills ?? "?"} skills, ${body.files ?? "?"} files` +
        (body.refresh?.stage ? `, refresh ${body.refresh.stage}` : ""),
    );
  }
}

if (!args.includes("--no-market")) {
  console.log("\nmarket:");
  const index = await fetch(`${baseUrl}/`, {
    signal: AbortSignal.timeout(30_000),
  }).catch(() => undefined);
  if (!index) {
    fail("market index", "request failed");
  } else if (!index.ok) {
    fail("market index", `HTTP ${index.status}`);
  } else {
    const html = await index.text();
    if (!html.includes('id="app"') || !html.includes("/app.js")) {
      fail("market index", "does not look like the market shell");
    } else {
      pass("market index", `${Buffer.byteLength(html)} bytes`);
    }
  }

  const app = await fetch(`${baseUrl}/app.js`, {
    signal: AbortSignal.timeout(30_000),
  }).catch(() => undefined);
  if (!app) {
    fail("market app.js", "request failed");
  } else if (!app.ok) {
    fail("market app.js", `HTTP ${app.status}`);
  } else {
    const code = await app.text();
    if (!code.includes("/v0.1/servers") || code.includes("/market.json")) {
      fail("market app.js", "expected the public Registry client");
    } else {
      pass("market app.js");
    }
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nall deploy checks passed");
