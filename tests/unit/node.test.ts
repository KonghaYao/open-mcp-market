import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startServer, type RunningServer } from "@mcp-market/node";
import { cleanup, makeTempDir } from "../helpers/build.js";

const TARBALL = new TextEncoder().encode("node-adapter-tarball");
let tempRoot: string;
let server: RunningServer;
let baseUrl: string;

beforeAll(async () => {
  tempRoot = await makeTempDir("mcp-node-test-");
  const data = join(tempRoot, "registry-data");
  await mkdir(join(data, "packuments"), { recursive: true });
  await mkdir(join(data, "tarballs", "echo"), { recursive: true });
  const version = "0.0.1";
  await writeFile(
    join(data, "packuments", "echo.json"),
    JSON.stringify({
      name: "@mcp-market/echo",
      "dist-tags": { latest: version },
      versions: {
        [version]: {
          name: "@mcp-market/echo",
          version,
          bin: { echo: "dist/shell.mjs" },
          dist: {
            tarball: `/@mcp-market/echo/-/echo-${version}.tgz`,
            integrity: "sha512-test",
            shasum: "test",
          },
        },
      },
    }),
  );
  await writeFile(
    join(data, "tarballs", "echo", `echo-${version}.tgz`),
    TARBALL,
  );
  server = await startServer({ port: 0, host: "127.0.0.1", data });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.close();
  await cleanup(tempRoot);
});

describe("node http adapter", () => {
  it("serves packuments and tarballs with the right HEAD semantics", async () => {
    const packument = await fetch(`${baseUrl}/@mcp-market%2fecho`);
    expect(packument.status).toBe(200);
    const body = (await packument.json()) as any;
    expect(body.versions["0.0.1"].dist.tarball).toBe(
      `${baseUrl}/@mcp-market/echo/-/echo-0.0.1.tgz`,
    );

    const head = await fetch(
      `${baseUrl}/@mcp-market/echo/-/echo-0.0.1.tgz`,
      { method: "HEAD" },
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(TARBALL.length));
    expect(await head.text()).toBe("");

    const tarball = await fetch(
      `${baseUrl}/@mcp-market/echo/-/echo-0.0.1.tgz`,
    );
    expect(new Uint8Array(await tarball.arrayBuffer())).toEqual(TARBALL);
  });

  it("maps 404/405 and handles npm audit", async () => {
    const missing = await fetch(`${baseUrl}/@mcp-market%2fmissing`);
    expect(missing.status).toBe(404);

    const wrongMethod = await fetch(`${baseUrl}/@mcp-market%2fecho`, {
      method: "POST",
    });
    expect(wrongMethod.status).toBe(405);

    const audit = await fetch(
      `${baseUrl}/-/npm/v1/security/advisories/bulk`,
      { method: "POST", body: "{}" },
    );
    expect(audit.status).toBe(200);
    expect(await audit.json()).toEqual({});
  });
});
