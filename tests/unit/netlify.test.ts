import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNetlifyRegistryHandler } from "../../netlify/registry-handler.js";
import { createDispatcher } from "../../netlify/dispatch.js";
import { cleanup, makeTempDir } from "../helpers/build.js";

const VERSION = "0.0.123";
const TARBALL = new Uint8Array(
  Array.from({ length: 1024 }, (_, index) => index % 256),
);

let tempRoot: string;
let registryRoot: string;
let handler: ReturnType<typeof createNetlifyRegistryHandler>;

beforeAll(async () => {
  tempRoot = await makeTempDir("mcp-netlify-test-");
  registryRoot = join(tempRoot, "registry-data");
  await mkdir(join(registryRoot, "packuments"), { recursive: true });
  await mkdir(join(registryRoot, "tarballs", "echo"), { recursive: true });
  await writeFile(
    join(registryRoot, "packuments", "echo.json"),
    JSON.stringify({
      name: "@mcp-market/echo",
      "dist-tags": { latest: VERSION },
      versions: {
        [VERSION]: {
          name: "@mcp-market/echo",
          version: VERSION,
          bin: { echo: "dist/shell.mjs" },
          dist: {
            tarball: `/@mcp-market/echo/-/echo-${VERSION}.tgz`,
            integrity: "sha512-test",
            shasum: "test",
          },
        },
      },
    }),
  );
  await writeFile(
    join(registryRoot, "tarballs", "echo", `echo-${VERSION}.tgz`),
    TARBALL,
  );
  handler = createNetlifyRegistryHandler({
    dataDir: registryRoot,
    publicBaseUrl: "https://preview.test/",
  });
});

afterAll(async () => {
  await cleanup(tempRoot);
});

describe("netlify registry adapter", () => {
  it("serves packuments with the configured public base URL", async () => {
    const response = await handler(
      new Request("https://preview.test/@mcp-market%2fecho"),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as any;
    expect(body.versions[VERSION].dist.tarball).toBe(
      `https://preview.test/@mcp-market/echo/-/echo-${VERSION}.tgz`,
    );
  });

  it("serves tarballs from the bundled registry data", async () => {
    const response = await handler(
      new Request(
        `https://preview.test/@mcp-market/echo/-/echo-${VERSION}.tgz`,
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(TARBALL);
  });

  it("supports HEAD without a body", async () => {
    const response = await handler(
      new Request(
        `https://preview.test/@mcp-market/echo/-/echo-${VERSION}.tgz`,
        { method: "HEAD" },
      ),
    );
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get("content-length")).toBe(String(TARBALL.length));
  });
});

describe("netlify dispatch", () => {
  it("routes pstack and openspec prefixes to their own handlers", async () => {
    const calls: string[] = [];
    const dispatcher = createDispatcher({
      registry: async () => {
        calls.push("registry");
        return new Response("registry");
      },
      pstack: async () => {
        calls.push("pstack");
        return new Response("pstack");
      },
      openspec: async () => {
        calls.push("openspec");
        return new Response("openspec");
      },
    });

    const openspec = await dispatcher(
      new Request("https://preview.test/-/openspec/manifest"),
      {},
    );
    expect(await openspec.text()).toBe("openspec");

    const openspecHealth = await dispatcher(
      new Request("https://preview.test/-/openspec/health"),
      {},
    );
    expect(await openspecHealth.text()).toBe("openspec");

    const pstack = await dispatcher(
      new Request("https://preview.test/-/pstack/manifest"),
      {},
    );
    expect(await pstack.text()).toBe("pstack");

    const registry = await dispatcher(
      new Request("https://preview.test/market.json"),
      {},
    );
    expect(await registry.text()).toBe("registry");

    expect(calls).toEqual(["openspec", "openspec", "pstack", "registry"]);
  });
});
