import { describe, expect, it } from "vitest";
import { createRegistryHandler } from "@mcp-market/registry";
import { official, type Release } from "@mcp-market/registry/catalog";

const date = "2026-02-01T00:00:00.000Z";
const later = "2026-03-01T00:00:00.000Z";
const source = "https://registry.example.test/team";
function release(
  id: string,
  version: string,
  extra: Partial<Release> = {},
): Release {
  return {
    id,
    identifier: `@mcp-market/${id}`,
    description: id,
    version,
    requiredEnv: [],
    status: "active",
    publishedAt: date,
    updatedAt: date,
    isLatest: true,
    ...extra,
  };
}
const rows = [
  release("zulu", "1.0.0", {
    status: "deleted",
    isLatest: false,
    updatedAt: later,
  }),
  release("echo", "1.2.0", { isLatest: false }),
  release("echo", "1.10.0+build.1", { publishedAt: later, updatedAt: later }),
  release("echo-more", "1.2.0", {
    requiredEnv: ["TOKEN", "SERVICE_URL"],
    serviceUrlEnv: "SERVICE_URL",
  }),
];
const handle = createRegistryHandler({
  publicBaseUrl: source,
  storage: {
    getCatalog: async () => rows,
    getPackument: async () => null,
    getTarball: async () => null,
  },
});
const get = (path = "", method = "GET") =>
  handle(new Request(`https://internal.test/v0.1/servers${path}`, { method }));
const name = "/io.github.konghayao%2Fecho/versions";

describe("public Registry v0.1", () => {
  it("projects only standard fields and exact, independently installable packages", async () => {
    const response = await get("?version=latest");
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    const body = await response.json();
    expect(body.metadata).toEqual({ count: 2 });
    const record = body.servers[1];
    expect(Object.keys(record).sort()).toEqual(["_meta", "server"]);
    expect(record._meta[official]).toMatchObject({
      status: "active",
      isLatest: true,
    });
    expect(record.server.name).toBe("io.github.konghayao/echo-more");
    expect(record.server.packages).toEqual([
      {
        registryType: "npm",
        identifier: "@mcp-market/echo-more",
        registryBaseUrl: source + "/",
        version: "1.2.0",
        runtimeHint: "npx",
        transport: { type: "stdio" },
        environmentVariables: [
          { name: "TOKEN", isRequired: true },
          {
            name: "SERVICE_URL",
            isRequired: true,
            default: source + "/",
            description: "Base URL of the MCP skills service",
          },
        ],
      },
    ]);
    expect(JSON.stringify(body)).not.toContain("internal.test");
  });

  it("filters before stable keyset pagination across versions and prefix-related names", async () => {
    const seen = [];
    let cursor = "";
    do {
      const page = await (
        await get(`?limit=1&search=EcH&cursor=${cursor}`)
      ).json();
      expect(page.metadata.count).toBe(1);
      const { server } = page.servers[0];
      seen.push([server.name, server.version]);
      cursor = page.metadata.nextCursor;
      expect(seen.length).toBeLessThanOrEqual(3);
    } while (cursor);
    expect(seen).toEqual([
      ["io.github.konghayao/echo", "1.10.0+build.1"],
      ["io.github.konghayao/echo", "1.2.0"],
      ["io.github.konghayao/echo-more", "1.2.0"],
    ]);
    expect((await (await get("?version=1.2.0")).json()).metadata.count).toBe(2);
    expect((await (await get("?search=absent")).json()).servers).toEqual([]);
  });

  it("separates latest, exact versions, history and deleted records", async () => {
    const latest = await (await get(name + "/latest")).json();
    expect(latest.server.version).toBe("1.10.0+build.1");
    expect(await (await get(name + "/1.10.0%2Bbuild.1")).json()).toEqual(
      latest,
    );
    expect(
      await (await get(name.replace("%2F", "/") + "/latest")).json(),
    ).toEqual(latest);
    const history = await (await get(name)).json();
    expect(history.servers[0]).toEqual(latest);
    expect(history.servers[1]._meta[official].isLatest).toBe(false);
    const inc = await (await get("?updated_since=" + date)).json();
    expect(inc.metadata.count).toBe(2);
    expect(inc.servers[1]._meta[official].status).toBe("deleted");
    expect(inc.servers[1].server.packages).toBeUndefined();
    const deleted = name.replace("echo", "zulu") + "/1.0.0";
    expect((await get(deleted)).status).toBe(404);
    expect((await get(deleted + "?include_deleted=true")).status).toBe(200);
  });

  it("rejects malformed inputs, unknown versions and writes without confusing npm paths", async () => {
    for (const invalid of [
      "limit=0",
      "limit=101",
      "limit=x",
      "cursor=!",
      "include_deleted=x",
      "search=ab",
      "search=%20%20",
      "updated_since=2026-02-30T12:00:00Z",
    ]) {
      expect((await get("?" + invalid)).status, invalid).toBe(422);
    }
    expect((await get(name.replace("%2F", "%252F"))).status).toBe(404);
    expect((await get(name + "/missing")).status).toBe(404);
    expect((await get(name + "/%xx")).status).toBe(400);
    expect((await get("", "POST")).status).toBe(405);
    expect((await get("", "HEAD")).body).toBeNull();
    expect((await get("", "OPTIONS")).status).toBe(204);
    expect((await handle(new Request(source + "/../market.json"))).status).toBe(
      404,
    );
  });
});
