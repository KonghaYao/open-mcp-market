import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createRegistryHandler,
  type RegistryStorage,
} from "@mcp-market/registry";
import { createFsStorage } from "@mcp-market/registry/fs";
import { cleanup, makeTempDir } from "../helpers/build.js";

const TARBALL = new Uint8Array(
  Array.from({ length: 2048 }, (_, index) => (index * 31) % 256),
);
const VERSION_A = "0.0.100";
const VERSION_B = "0.0.200";

let tempRoot: string;
let registryRoot: string;
let secretPath: string;
let handler: ReturnType<typeof createRegistryHandler>;

function packument() {
  return {
    _id: "@mcp-market/echo",
    name: "@mcp-market/echo",
    "dist-tags": { latest: VERSION_B },
    versions: {
      [VERSION_A]: {
        name: "@mcp-market/echo",
        version: VERSION_A,
        bin: { echo: "dist/shell.mjs" },
        dist: {
          tarball: `/@mcp-market/echo/-/echo-${VERSION_A}.tgz`,
          integrity: "sha512-old",
          shasum: "old",
        },
      },
      [VERSION_B]: {
        name: "@mcp-market/echo",
        version: VERSION_B,
        bin: { echo: "dist/shell.mjs" },
        dist: {
          tarball: `/@mcp-market/echo/-/echo-${VERSION_B}.tgz`,
          integrity: "sha512-new",
          shasum: "new",
        },
      },
    },
  };
}

beforeAll(async () => {
  tempRoot = await makeTempDir("mcp-registry-test-");
  registryRoot = join(tempRoot, "registry-data");
  secretPath = join(tempRoot, "secret.txt");
  await writeFile(secretPath, "TOP-SECRET");
  await mkdir(join(registryRoot, "packuments"), { recursive: true });
  await mkdir(join(registryRoot, "tarballs", "echo"), { recursive: true });
  await writeFile(
    join(registryRoot, "packuments", "echo.json"),
    JSON.stringify(packument()),
  );
  await writeFile(
    join(registryRoot, "tarballs", "echo", `echo-${VERSION_B}.tgz`),
    TARBALL,
  );
  handler = createRegistryHandler({
    storage: createFsStorage(registryRoot),
  });
});

afterAll(async () => {
  await cleanup(tempRoot);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("registry packuments", () => {
  it("serves scoped packuments and rewrites tarball URLs to the request origin", async () => {
    const response = await handler(
      new Request("http://registry.test/@mcp-market%2fecho"),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-cache");
    const body = (await response.json()) as any;
    expect(body.name).toBe("@mcp-market/echo");
    expect(body["dist-tags"].latest).toBe(VERSION_B);
    expect(body.versions[VERSION_A].dist.tarball).toBe(
      `http://registry.test/@mcp-market/echo/-/echo-${VERSION_A}.tgz`,
    );
    expect(body.versions[VERSION_B].dist.tarball).toBe(
      `http://registry.test/@mcp-market/echo/-/echo-${VERSION_B}.tgz`,
    );
  });

  it("accepts an encoded scope and uppercase separator", async () => {
    const response = await handler(
      new Request("http://registry.test/%40mcp-market%2Fecho"),
    );
    expect(response.status).toBe(200);
  });

  it("supports HEAD without a body but with Content-Length", async () => {
    const getResponse = await handler(
      new Request("http://registry.test/@mcp-market%2fecho"),
    );
    const getText = await getResponse.text();
    const headResponse = await handler(
      new Request("http://registry.test/@mcp-market%2fecho", {
        method: "HEAD",
      }),
    );
    expect(headResponse.status).toBe(200);
    expect(headResponse.body).toBeNull();
    expect(headResponse.headers.get("content-length")).toBe(
      String(new TextEncoder().encode(getText).byteLength),
    );
  });

  it("uses publicBaseUrl when configured", async () => {
    const override = createRegistryHandler({
      storage: createFsStorage(registryRoot),
      publicBaseUrl: "https://packages.example.test/",
    });
    const response = await override(
      new Request("http://internal-host/@mcp-market%2fecho"),
    );
    const body = (await response.json()) as any;
    expect(body.versions[VERSION_A].dist.tarball).toBe(
      `https://packages.example.test/@mcp-market/echo/-/echo-${VERSION_A}.tgz`,
    );
  });
});

describe("registry tarballs", () => {
  it("streams the exact bytes with immutable caching", async () => {
    const response = await handler(
      new Request(
        `http://registry.test/@mcp-market/echo/-/echo-${VERSION_B}.tgz`,
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("content-length")).toBe(String(TARBALL.length));
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(TARBALL);
  });

  it("supports HEAD without opening the stream", async () => {
    let opened = false;
    const storage: RegistryStorage = {
      getPackument: async () => null,
      getTarball: async () => ({
        size: 123,
        open: () => {
          opened = true;
          return new Blob(["x"]).stream();
        },
      }),
    };
    const local = createRegistryHandler({ storage });
    const response = await local(
      new Request("http://registry.test/@mcp-market/echo/-/echo-1.tgz", {
        method: "HEAD",
      }),
    );
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get("content-length")).toBe("123");
    expect(opened).toBe(false);
  });
});

describe("registry protocol surface", () => {
  it("answers ping, root and npm audit requests", async () => {
    const root = await handler(new Request("http://registry.test/"));
    expect(root.status).toBe(307);
    expect(root.headers.get("location")).toBe("./v0.1/servers");
    const ping = await handler(new Request("http://registry.test/-/ping"));
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({});
    const audit = await handler(
      new Request(
        "http://registry.test/-/npm/v1/security/advisories/bulk",
        {
          method: "POST",
          body: JSON.stringify({ echo: ["1.0.0"] }),
          headers: { "content-type": "application/json" },
        },
      ),
    );
    expect(audit.status).toBe(200);
    expect(await audit.json()).toEqual({});
  });

  it("returns 405 with Allow for known paths with wrong methods", async () => {
    const cases = [
      ["POST", "http://registry.test/@mcp-market%2fecho"],
      ["DELETE", "http://registry.test/@mcp-market/echo/-/echo-1.tgz"],
      ["GET", "http://registry.test/-/npm/v1/security/advisories/bulk"],
    ] as const;
    for (const [method, url] of cases) {
      const response = await handler(new Request(url, { method }));
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBeTruthy();
    }
  });

  it("returns 404 for unknown packages, scopes, ids and files", async () => {
    const urls = [
      "http://registry.test/@mcp-market%2fmissing",
      "http://registry.test/other%2fecho",
      "http://registry.test/@mcp-market%2fEcho",
      "http://registry.test/@mcp-market/echo/-/other-0.0.1.tgz",
      "http://registry.test/@mcp-market/echo/-/echo-0.0.1.zip",
      "http://registry.test/nope",
    ];
    for (const url of urls) {
      const response = await handler(new Request(url));
      expect(response.status).toBe(404);
      const body = (await response.json()) as any;
      expect(body.error.code).toBe("not_found");
    }
  });

  it("rejects double-encoded separators, dot segments and backslashes", async () => {
    const urls = [
      "http://registry.test/@mcp-market%252fecho",
      "http://registry.test/@mcp-market%252Fecho",
      "http://registry.test/@mcp-market/%2e%2e/echo",
      "http://registry.test/@mcp-market%5cecho",
      "http://registry.test/@mcp-market/echo/-/..%2fsecret.tgz",
    ];
    for (const url of urls) {
      const response = await handler(new Request(url));
      expect(response.status).toBe(404);
    }
  });

  it("does not leak storage errors or stack traces", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const storage: RegistryStorage = {
      getPackument: async () => {
        throw new Error("TOP-SECRET internal path /private/data");
      },
      getTarball: async () => null,
    };
    const local = createRegistryHandler({ storage });
    const response = await local(
      new Request("http://registry.test/@mcp-market%2fecho"),
    );
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("TOP-SECRET");
    expect(text).not.toContain("at ");
    expect(JSON.parse(text).error.code).toBe("internal_error");
  });
});

describe("filesystem storage traversal protection", () => {
  it("never reads outside registry-data with direct storage calls", async () => {
    const storage = createFsStorage(registryRoot);
    expect(await storage.getPackument("../secret")).toBeNull();
    expect(await storage.getPackument("../secret.txt")).toBeNull();
    expect(await storage.getTarball("echo", "../secret.txt")).toBeNull();
    expect(
      await storage.getTarball("echo", `../../secret.txt`),
    ).toBeNull();
    expect(await storage.getTarball("..", "secret.txt")).toBeNull();
  });

  it("never serves a file outside registry-data through the handler", async () => {
    const outside = `http://registry.test/@mcp-market/echo/-/..%2f..%2fsecret.txt`;
    const response = await handler(new Request(outside));
    expect(response.status).toBe(404);
    const body = await response.text();
    expect(body).not.toContain("TOP-SECRET");
  });

  it("refuses symlinks that point outside registry-data", async () => {
    const link = join(registryRoot, "tarballs", "echo", "echo-linked.tgz");
    await symlink(secretPath, link);
    const response = await handler(
      new Request("http://registry.test/@mcp-market/echo/-/echo-linked.tgz"),
    );
    expect(response.status).toBe(404);
  });
});
