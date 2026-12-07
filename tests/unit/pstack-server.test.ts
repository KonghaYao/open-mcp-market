import { describe, expect, it, vi } from "vitest";
import {
  createPstackServer,
  PstackCache,
  type PstackServer,
} from "@mcp-market/pstack-server";
import type { Storage } from "unstorage";
import {
  BINARY_BYTES,
  buildTestManifest,
  createFakeSkillUpstream,
  createMemoryStorage,
  TEST_COMMIT,
  TEST_REF,
  type FakeSkillUpstream,
} from "../helpers/pstack.js";

const MANIFEST_PATH = "/-/pstack/manifest";

function makeServer(options: { refreshSecret?: string } = {}): {
  storage: Storage;
  upstream: FakeSkillUpstream;
  server: PstackServer;
} {
  const storage = createMemoryStorage();
  const upstream = createFakeSkillUpstream();
  const server = createPstackServer({
    storage,
    upstream,
    ref: TEST_REF,
    ...(options.refreshSecret ? { refreshSecret: options.refreshSecret } : {}),
    // 预期内的失败测试也会经过 logger，这里保持输出安静。
    logger: () => undefined,
  });
  return { storage, upstream, server };
}

function request(
  server: PstackServer,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return server.handle(new Request(`http://pstack.test${path}`, init));
}

describe("pstack server", () => {
  it("冷启动时 manifest 返回 503 与 retry-after", async () => {
    const { server } = makeServer();

    const response = await request(server, MANIFEST_PATH);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("not_ready");
  });

  it("refresh 成功后可读取 manifest、ETag 与 cache-control", async () => {
    const { server } = makeServer();
    const expected = buildTestManifest().manifest;

    const result = await server.refresh();
    expect(result).toEqual({
      changed: true,
      commit: TEST_COMMIT,
      skills: 2,
      files: 6,
    });

    const response = await request(server, MANIFEST_PATH);
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe(`"${TEST_COMMIT}"`);
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(await response.json()).toEqual(expected);
  });

  it("带 If-None-Match 的条件请求返回 304 且没有 body", async () => {
    const { server } = makeServer();
    await server.refresh();

    const response = await request(server, MANIFEST_PATH, {
      headers: { "if-none-match": `"${TEST_COMMIT}"` },
    });
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe(`"${TEST_COMMIT}"`);
    expect(await response.text()).toBe("");
  });

  it("HEAD 与 GET 的 content-length 一致且 HEAD 没有 body", async () => {
    const { server } = makeServer();
    await server.refresh();

    const get = await request(server, MANIFEST_PATH);
    const head = await request(server, MANIFEST_PATH, { method: "HEAD" });

    expect(get.status).toBe(200);
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(
      get.headers.get("content-length"),
    );
    expect(Number(head.headers.get("content-length"))).toBeGreaterThan(0);
    expect(await head.text()).toBe("");
    // 消费 GET body，避免连接悬挂。
    await get.arrayBuffer();
  });

  it("blob 按 digest 提供、缺失返回 404、条件请求返回 304", async () => {
    const { server } = makeServer();
    await server.refresh();

    const { manifest } = buildTestManifest();
    const file = manifest.skills[0]!.files.find(
      (candidate) => candidate.kind === "binary",
    )!;
    const hex = file.digest.slice("sha256:".length);

    const response = await request(server, `/-/pstack/blobs/${hex}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(BINARY_BYTES);

    const missing = await request(
      server,
      `/-/pstack/blobs/${"0".repeat(64)}`,
    );
    expect(missing.status).toBe(404);

    const conditional = await request(server, `/-/pstack/blobs/${hex}`, {
      headers: { "if-none-match": `"${hex}"` },
    });
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe("");
  });

  it("upstream 返回 notModified 时跳过并保留原 commit", async () => {
    const { server, upstream } = makeServer();
    const first = await server.refresh();
    expect(first.changed).toBe(true);

    upstream.notModified = true;
    const second = await server.refresh();
    expect(second).toEqual({
      changed: false,
      skipped: "not-modified",
      commit: TEST_COMMIT,
    });
    expect(upstream.resolveRefCalls[1]?.etag).toBe(`"${TEST_COMMIT}"`);

    const manifest = await request(server, MANIFEST_PATH);
    expect(manifest.status).toBe(200);
  });

  it("同一 commit 且 manifest 已缓存时跳过为 up-to-date", async () => {
    const { server, upstream } = makeServer();
    await server.refresh();

    const second = await server.refresh();
    expect(second).toMatchObject({
      changed: false,
      skipped: "up-to-date",
      commit: TEST_COMMIT,
      skills: 2,
      files: 6,
    });
    expect(upstream.buildSnapshotCalls).toHaveLength(1);
  });

  it("force 会重新 buildSnapshot", async () => {
    const { server, upstream } = makeServer();
    await server.refresh();

    const forced = await server.refresh({ force: true });
    expect(forced.changed).toBe(true);
    expect(upstream.buildSnapshotCalls).toHaveLength(2);
  });

  it("refresh 锁未过期时直接返回 locked 且不访问 upstream", async () => {
    const { storage, server, upstream } = makeServer();
    await storage.setItem("pstack:v1:lock:refresh", {
      owner: "another-process",
      startedAt: Date.now(),
    });

    const result = await server.refresh();
    expect(result).toEqual({ changed: false, skipped: "locked" });
    expect(upstream.resolveRefCalls).toHaveLength(0);
  });

  it("配置 refreshSecret 后 POST refresh 需要正确的 Bearer token", async () => {
    const { server, upstream } = makeServer({ refreshSecret: "top-secret" });
    const path = "/-/pstack/refresh";

    const missing = await request(server, path, { method: "POST" });
    expect(missing.status).toBe(401);

    const wrong = await request(server, path, {
      method: "POST",
      headers: { authorization: "Bearer wrong" },
    });
    expect(wrong.status).toBe(401);

    const ok = await request(server, path, {
      method: "POST",
      headers: { authorization: "Bearer top-secret" },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      changed: true,
      commit: TEST_COMMIT,
    });
    expect(upstream.resolveRefCalls).toHaveLength(1);
  });

  it("未配置 refreshSecret 时 POST refresh 返回 403", async () => {
    const { server } = makeServer();
    const response = await request(server, "/-/pstack/refresh", {
      method: "POST",
    });
    expect(response.status).toBe(403);
  });

  it("refresh 后缓存布局符合 refs/commits/blobs 约定", async () => {
    const { storage, server } = makeServer();
    await server.refresh();

    const keys = await storage.getKeys();
    expect(keys).toContain(`pstack:v1:refs:${TEST_REF}`);
    expect(keys).toContain(`pstack:v1:commits:${TEST_COMMIT}:manifest`);

    const ref = await storage.getItem<{ commit: string; checkedAt: string }>(
      `pstack:v1:refs:${TEST_REF}`,
    );
    expect(ref?.commit).toBe(TEST_COMMIT);
    expect(typeof ref?.checkedAt).toBe("string");

    const { manifest } = buildTestManifest();
    for (const file of manifest.skills.flatMap((skill) => skill.files)) {
      const hex = file.digest.slice("sha256:".length);
      expect(keys).toContain(`pstack:v1:blobs:${hex}`);
    }
  });

  it("buildSnapshot 返回不同 commit 时抛错且不更新 ref 指针", async () => {
    const { storage, server, upstream } = makeServer();
    upstream.buildCommit = "f".repeat(40);

    await expect(server.refresh()).rejects.toThrow(/expected/);
    expect(upstream.buildSnapshotCalls).toHaveLength(1);
    expect(await storage.getItem(`pstack:v1:refs:${TEST_REF}`)).toBeNull();
    expect(
      await storage.hasItem(`pstack:v1:commits:${"f".repeat(40)}:manifest`),
    ).toBe(false);
  });

  it("重试刷新时跳过已经写入的 blob", async () => {
    const storage = createMemoryStorage();
    const cache = new PstackCache(storage);
    const { manifest, blobs } = buildTestManifest();
    await cache.putSnapshot(manifest, blobs);

    const write = vi.spyOn(storage, "setItemRaw");
    await cache.putSnapshot(manifest, blobs);

    expect(write).not.toHaveBeenCalled();
  });

  it("刷新锁 TTL 可配置，过期后允许新的 refresh 接管", async () => {
    const storage = createMemoryStorage();
    const cache = new PstackCache(storage, "pstack:v1", 1);

    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      expect(await cache.acquireRefreshLock("first")).toBe(true);
      expect(await cache.acquireRefreshLock("second")).toBe(false);
      clock.mockReturnValue(1001);
      expect(await cache.acquireRefreshLock("second")).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("routeBase 可配置且旧路径不再提供 manifest、blob 与 health", async () => {
    const storage = createMemoryStorage();
    const upstream = createFakeSkillUpstream();
    const server = createPstackServer({
      storage,
      upstream,
      ref: TEST_REF,
      routeBase: "/-/openspec",
      logger: () => undefined,
    });
    await server.refresh();

    const expected = buildTestManifest().manifest;
    const manifest = await request(server, "/-/openspec/manifest");
    expect(manifest.status).toBe(200);
    expect(await manifest.json()).toEqual(expected);

    const file = expected.skills[0]!.files.find(
      (candidate) => candidate.kind === "binary",
    )!;
    const hex = file.digest.slice("sha256:".length);
    const blob = await request(server, `/-/openspec/blobs/${hex}`);
    expect(blob.status).toBe(200);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(BINARY_BYTES);

    const health = await request(server, "/-/openspec/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      status: "ok",
      commit: TEST_COMMIT,
      skills: 2,
      files: 6,
    });

    for (const path of [
      "/-/pstack/manifest",
      "/-/pstack/health",
      `/-/pstack/blobs/${hex}`,
    ]) {
      const old = await request(server, path);
      expect(old.status).toBe(404);
      // 消费 body，避免连接悬挂。
      await old.arrayBuffer();
    }
  });

  it("routeBase 末尾的斜杠会被规范化", async () => {
    const server = createPstackServer({
      storage: createMemoryStorage(),
      upstream: createFakeSkillUpstream(),
      ref: TEST_REF,
      routeBase: "/-/openspec/",
      logger: () => undefined,
    });
    await server.refresh();

    const response = await request(server, "/-/openspec/manifest");
    expect(response.status).toBe(200);
    await response.arrayBuffer();
  });
});
