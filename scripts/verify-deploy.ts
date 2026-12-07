import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Post-deploy smoke test for the Netlify registry.
 *
 *   pnpm verify:deploy https://<site>.netlify.app [@scope/pkg ...]
 *
 * Checks both scoped packument spellings, the rewritten tarball URL, the
 * static tarball (content type, cache header, gzip magic) and HEAD support.
 */

const baseUrl = (process.argv[2] ?? "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error(
    "usage: pnpm verify:deploy https://<site>.netlify.app [@scope/pkg ...]",
  );
  process.exit(2);
}

async function packageNames(): Promise<string[]> {
  const fromArgs = process.argv.slice(3);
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

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nall deploy checks passed");
