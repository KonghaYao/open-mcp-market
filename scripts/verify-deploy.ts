import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Post-deploy smoke test for the Netlify registry and pstack cache.
 *
 *   pnpm verify:deploy https://<site>.netlify.app [@scope/pkg ...]
 *
 * Checks both scoped packument spellings, the rewritten tarball URL, the
 * static tarball (content type, cache header, gzip magic), and the pstack
 * manifest/blob endpoints (warmup, ETag revalidation, digest).
 */

const args = process.argv.slice(2);
const baseArg = args.find((arg) => !arg.startsWith("--"));
const baseUrl = (baseArg ?? "").replace(/\/+$/, "");
const checkPstack = !args.includes("--no-pstack");
if (!baseUrl) {
  console.error(
    "usage: pnpm verify:deploy https://<site>.netlify.app [--no-pstack] [@scope/pkg ...]",
  );
  process.exit(2);
}

async function packageNames(): Promise<string[]> {
  const fromArgs = args.filter(
    (arg) => arg !== baseArg && !arg.startsWith("--"),
  );
  if (fromArgs.length > 0) return fromArgs;

  try {
    const dir = join(process.cwd(), "registry-data", "packuments");
    const files = (await readdir(dir)).filter((file) => file.endsWith(".json"));
    const names: string[] = [];
    for (const file of files) {
      const packument = JSON.parse(
        await readFile(join(dir, file), "utf8"),
      ) as { name?: unknown };
      if (typeof packument.name === "string") {
        names.push(packument.name);
      } else {
        names.push(`@mcp-market/${file.slice(0, -".json".length)}`);
      }
    }
    return names;
  } catch {
    throw new Error(
      "no package names given and registry-data/packuments is missing",
    );
  }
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

const names = await packageNames();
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
  } else {
    pass(`tarball body ${name}`, `${bytes.byteLength} bytes`);
  }
}

async function fetchPstack(
  url: string,
  init: RequestInit = {},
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
          "pstack manifest",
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
  source?: { commit?: string; repo?: string; path?: string };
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

if (checkPstack) {
  console.log("\npstack:");
  const manifestResponse = await fetchPstack(`${baseUrl}/-/pstack/manifest`);
  if (manifestResponse) {
    if (!manifestResponse.ok) {
      fail("pstack manifest", `HTTP ${manifestResponse.status}`);
    } else {
      const manifest = (await manifestResponse.json()) as DeployManifest;
      const commit = manifest.source?.commit ?? "";
      const skills = manifest.skills ?? [];
      if (skills.length === 0) {
        fail("pstack manifest", "no skills");
      } else {
        pass(
          "pstack manifest",
          `${skills.length} skills, commit ${commit.slice(0, 7)}`,
        );
      }

      const etag = manifestResponse.headers.get("etag");
      if (!etag) {
        fail("pstack etag", "missing");
      } else {
        const conditional = await fetch(`${baseUrl}/-/pstack/manifest`, {
          headers: { "if-none-match": etag },
          signal: AbortSignal.timeout(30_000),
        });
        if (conditional.status === 304) {
          pass("pstack conditional", "304");
        } else {
          fail("pstack conditional", `HTTP ${conditional.status}`);
        }
      }

      const file = skills[0]?.files?.find((entry) => entry.path === "SKILL.md") ??
        skills[0]?.files?.[0];
      if (!file?.digest?.startsWith("sha256:") || typeof file.size !== "number") {
        fail("pstack blob", "first skill has no valid SKILL.md digest");
      } else {
        const blobUrl = `${baseUrl}/-/pstack/blobs/${file.digest.slice("sha256:".length)}`;
        const blobResponse = await fetch(blobUrl, {
          signal: AbortSignal.timeout(60_000),
        }).catch((error: unknown) => {
          fail(
            "pstack blob",
            error instanceof Error ? error.message : String(error),
          );
          return undefined;
        });
        if (blobResponse) {
          if (!blobResponse.ok) {
            fail("pstack blob", `HTTP ${blobResponse.status}`);
          } else {
            const bytes = Buffer.from(await blobResponse.arrayBuffer());
            const type = blobResponse.headers.get("content-type") ?? "";
            const hex = createHash("sha256").update(bytes).digest("hex");
            if (bytes.byteLength !== file.size) {
              fail(
                "pstack blob size",
                `${bytes.byteLength} !== ${file.size}`,
              );
            } else if (`sha256:${hex}` !== file.digest) {
              fail("pstack blob digest", "sha256 mismatch");
            } else if (!type.includes("application/octet-stream")) {
              fail("pstack blob content-type", type || "(missing)");
            } else {
              pass(
                "pstack blob",
                `${skills[0]?.name}/${file.path} ${bytes.byteLength} bytes`,
              );
            }
          }
        }
      }
    }
  }

  const health = await fetch(`${baseUrl}/-/pstack/health`, {
    signal: AbortSignal.timeout(30_000),
  }).catch(() => undefined);
  if (!health) {
    fail("pstack health", "request failed");
  } else if (!health.ok) {
    fail("pstack health", `HTTP ${health.status}`);
  } else {
    const body = (await health.json()) as { skills?: number; files?: number };
    pass("pstack health", `${body.skills ?? "?"} skills, ${body.files ?? "?"} files`);
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nall deploy checks passed");
