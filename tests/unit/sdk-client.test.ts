import { describe, expect, it } from "vitest";
import {
  createRemoteSkillSource,
  type CachedSkillManifest,
  type SkillManifestCache,
} from "@mcp-market/sdk/client";
import {
  BINARY_BYTES,
  buildTestManifest,
  DEMO_SKILL_URI,
  TEST_COMMIT,
} from "../helpers/pstack.js";

class MemorySkillCache implements SkillManifestCache {
  manifest: CachedSkillManifest | undefined;
  readonly blobs = new Map<string, Uint8Array>();
  manifestWrites = 0;
  blobWrites = 0;

  async readManifest(): Promise<CachedSkillManifest | undefined> {
    return this.manifest;
  }

  async writeManifest(value: CachedSkillManifest): Promise<void> {
    this.manifestWrites += 1;
    this.manifest = value;
  }

  async readBlob(digest: string): Promise<Uint8Array | undefined> {
    return this.blobs.get(digest);
  }

  async writeBlob(digest: string, bytes: Uint8Array): Promise<void> {
    this.blobWrites += 1;
    this.blobs.set(digest, bytes);
  }
}

interface RecordedRequest {
  url: string;
  headers: Headers;
}

function stubFetch(
  handler: (url: string, headers: Headers) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const headers = new Headers(init?.headers);
    requests.push({ url, headers });
    return handler(url, headers);
  };
  return { fetchImpl, requests };
}

function jsonResponse(body: unknown, etag?: string): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json",
      ...(etag === undefined ? {} : { etag }),
    },
  });
}

const ETAG = `"${TEST_COMMIT}"`;

describe("remote skill source", () => {
  it("首次返回 200，revalidateMs=0 时第二次带 If-None-Match 并复用 304", async () => {
    const { manifest } = buildTestManifest();
    const cache = new MemorySkillCache();
    let calls = 0;
    const { fetchImpl, requests } = stubFetch((_url, headers) => {
      calls += 1;
      if (calls === 1) {
        expect(headers.has("if-none-match")).toBe(false);
        return jsonResponse(manifest, ETAG);
      }
      expect(headers.get("if-none-match")).toBe(ETAG);
      return new Response(null, { status: 304, headers: { etag: ETAG } });
    });
    const source = createRemoteSkillSource({
      baseUrl: "http://pstack.test",
      cache,
      fetch: fetchImpl,
      revalidateMs: 0,
    });

    const first = await source.list({}, { env: {} });
    const second = await source.list({}, { env: {} });

    expect(first.skills.map((skill) => skill.uri)).toEqual([
      "skill://demo/SKILL.md",
      "skill://other/SKILL.md",
    ]);
    expect(second).toEqual(first);
    expect(requests).toHaveLength(2);
    expect(cache.manifestWrites).toBe(1);
    expect(cache.manifest?.etag).toBe(ETAG);
  });

  it("revalidateMs 较大时第二次操作不再请求 manifest", async () => {
    const { manifest } = buildTestManifest();
    const { fetchImpl, requests } = stubFetch(() =>
      jsonResponse(manifest, ETAG),
    );
    const source = createRemoteSkillSource({
      baseUrl: "http://pstack.test",
      cache: new MemorySkillCache(),
      fetch: fetchImpl,
      revalidateMs: 60_000,
    });

    await source.list({}, { env: {} });
    const entry = await source.get(`${DEMO_SKILL_URI}/SKILL.md`, { env: {} });

    expect(entry?.uri).toBe(`${DEMO_SKILL_URI}/SKILL.md`);
    expect(requests).toHaveLength(1);
  });

  it("网络异常且缓存中有合法 manifest 时回退到缓存", async () => {
    const { manifest } = buildTestManifest();
    const cache = new MemorySkillCache();
    cache.manifest = { etag: ETAG, manifest };
    const { fetchImpl } = stubFetch(() => {
      throw new Error("offline");
    });
    const source = createRemoteSkillSource({
      baseUrl: "http://pstack.test",
      cache,
      fetch: fetchImpl,
      revalidateMs: 0,
    });

    const listing = await source.list({}, { env: {} });
    expect(listing.skills).toHaveLength(2);
    expect(cache.manifestWrites).toBe(0);
  });

  it("manifest 结构非法时抛错且不写入缓存", async () => {
    const invalid = {
      schemaVersion: 1,
      source: {
        repo: "cursor/plugins",
        ref: "main",
        commit: TEST_COMMIT,
        path: "pstack/skills",
        license: "MIT",
      },
      generatedAt: "2026-01-01T00:00:00.000Z",
      skills: [
        {
          name: "broken",
          description: "missing SKILL.md",
          frontmatter: { name: "broken", description: "missing SKILL.md" },
          uri: "skill://broken",
          files: [],
        },
      ],
    };
    const cache = new MemorySkillCache();
    const { fetchImpl } = stubFetch(() => jsonResponse(invalid));
    const source = createRemoteSkillSource({
      baseUrl: "http://pstack.test",
      cache,
      fetch: fetchImpl,
    });

    await expect(source.list({}, { env: {} })).rejects.toThrow(/SKILL\.md/);
    expect(cache.manifestWrites).toBe(0);
    expect(cache.manifest).toBeUndefined();
  });

  it("blob digest 不匹配时抛错且不写入 blob 缓存", async () => {
    const { manifest } = buildTestManifest();
    const file = manifest.skills[0]!.files.find(
      (candidate) => candidate.kind === "binary",
    )!;
    const hex = file.digest.slice("sha256:".length);
    const cache = new MemorySkillCache();
    const { fetchImpl } = stubFetch((url) => {
      if (url.endsWith("/-/pstack/manifest")) {
        return jsonResponse(manifest, ETAG);
      }
      if (url.endsWith(`/-/pstack/blobs/${hex}`)) {
        // 长度正确但内容不同，专门触发 sha256 校验失败。
        return new Response(new Uint8Array(file.size), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      throw new Error(`unexpected URL ${url}`);
    });
    const source = createRemoteSkillSource({
      baseUrl: "http://pstack.test",
      cache,
      fetch: fetchImpl,
    });

    await expect(source.read(file.uri, { env: {} })).rejects.toThrow(/sha256/);
    expect(cache.blobWrites).toBe(0);
    expect(cache.blobs.size).toBe(0);
  });

  it("blob size 不匹配时抛错", async () => {
    const { manifest } = buildTestManifest();
    const file = manifest.skills[0]!.files.find(
      (candidate) => candidate.kind === "binary",
    )!;
    const hex = file.digest.slice("sha256:".length);
    const cache = new MemorySkillCache();
    const { fetchImpl } = stubFetch((url) => {
      if (url.endsWith("/-/pstack/manifest")) {
        return jsonResponse(manifest, ETAG);
      }
      if (url.endsWith(`/-/pstack/blobs/${hex}`)) {
        return new Response(new Uint8Array(file.size + 1), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      throw new Error(`unexpected URL ${url}`);
    });
    const source = createRemoteSkillSource({
      baseUrl: "http://pstack.test",
      cache,
      fetch: fetchImpl,
    });

    await expect(source.read(file.uri, { env: {} })).rejects.toThrow(/size/);
    expect(cache.blobWrites).toBe(0);
  });

  it("缓存中已有 blob 时不再请求 blob", async () => {
    const { manifest } = buildTestManifest();
    const file = manifest.skills[0]!.files.find(
      (candidate) => candidate.kind === "binary",
    )!;
    const cache = new MemorySkillCache();
    cache.blobs.set(file.digest, BINARY_BYTES);
    const { fetchImpl, requests } = stubFetch((url) => {
      if (url.endsWith("/-/pstack/manifest")) {
        return jsonResponse(manifest, ETAG);
      }
      throw new Error(`unexpected URL ${url}`);
    });
    const source = createRemoteSkillSource({
      baseUrl: "http://pstack.test",
      cache,
      fetch: fetchImpl,
    });

    const content = await source.read(file.uri, { env: {} });
    expect(content && "bytes" in content).toBe(true);
    if (!content || !("bytes" in content)) throw new Error("expected bytes");
    expect(content.bytes).toEqual(BINARY_BYTES);
    expect(
      requests.filter((request) => request.url.includes("/-/pstack/blobs/")),
    ).toHaveLength(0);
  });

  it("baseUrl 末尾的斜杠会被去掉", async () => {
    const { manifest } = buildTestManifest();
    const { fetchImpl, requests } = stubFetch(() =>
      jsonResponse(manifest, ETAG),
    );
    const source = createRemoteSkillSource({
      baseUrl: "http://127.0.0.1:9999///",
      cache: new MemorySkillCache(),
      fetch: fetchImpl,
    });

    await source.list({}, { env: {} });
    expect(requests[0]?.url).toBe(
      "http://127.0.0.1:9999/-/pstack/manifest",
    );
  });

  it("自定义 routeBase 用于 manifest 与 blob，并规范化末尾斜杠", async () => {
    const { manifest } = buildTestManifest();
    const file = manifest.skills[0]!.files.find(
      (candidate) => candidate.kind === "binary",
    )!;
    const hex = file.digest.slice("sha256:".length);
    const { fetchImpl, requests } = stubFetch((url) => {
      if (url.endsWith("/-/openspec/manifest")) {
        return jsonResponse(manifest, ETAG);
      }
      if (url.endsWith(`/-/openspec/blobs/${hex}`)) {
        return new Response(BINARY_BYTES, { status: 200 });
      }
      throw new Error(`unexpected URL ${url}`);
    });
    const source = createRemoteSkillSource({
      baseUrl: "http://skills.test",
      routeBase: "/-/openspec/",
      cache: new MemorySkillCache(),
      fetch: fetchImpl,
      revalidateMs: 60_000,
    });

    const listing = await source.list({}, { env: {} });
    expect(listing.skills).toHaveLength(2);

    const content = await source.read(file.uri, { env: {} });
    expect(content && "bytes" in content).toBe(true);
    if (!content || !("bytes" in content)) throw new Error("expected bytes");
    expect(content.bytes).toEqual(BINARY_BYTES);

    expect(requests.map((request) => request.url)).toEqual([
      "http://skills.test/-/openspec/manifest",
      `http://skills.test/-/openspec/blobs/${hex}`,
    ]);
    expect(
      requests.some((request) => request.url.includes("/-/pstack/")),
    ).toBe(false);
  });
});
