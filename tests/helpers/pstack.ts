import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createStorage, type Storage } from "unstorage";
import memoryDriver from "unstorage/drivers/memory";
import type {
  BuiltSnapshot,
  PstackServer,
  RefResolution,
  SkillUpstream,
} from "@mcp-market/pstack-server";
import type {
  SkillManifest,
  SkillManifestFile,
  SkillManifestSkill,
} from "@mcp-market/sdk/skills";

export const TEST_COMMIT = "0123456789abcdef0123456789abcdef01234567";
export const TEST_REPO = "cursor/plugins";
export const TEST_REF = "main";
export const TEST_PATH = "pstack/skills";
export const TEST_LICENSE = "MIT";

export const DEMO_SKILL_URI = "skill://demo";
export const OTHER_SKILL_URI = "skill://other";
export const DEMO_SKILL_MARKDOWN = `---
name: demo
description: Demo skill used by tests
---

# Demo

This is the demo skill body.
`;
export const OTHER_SKILL_MARKDOWN = `---
name: other
description: Another skill used by tests
---

# Other

This is the other skill body.
`;
export const DEMO_NOTES = "# Demo notes\n\nA text reference file.\n";
export const OTHER_NOTES = "# Other notes\n\nAnother text reference file.\n";
/** 3 字节非法 UTF-8，用来确认 client 返回 `bytes` 而不是 `text`。 */
export const BINARY_BYTES = new Uint8Array([0xff, 0xfe, 0x00]);

const encoder = new TextEncoder();

function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function textFile(
  skill: string,
  path: string,
  bytes: Uint8Array,
  blobs: Map<string, Uint8Array>,
): SkillManifestFile {
  const digest = digestOf(bytes);
  blobs.set(digest, bytes);
  return {
    path,
    uri: `${skill}/${path}`,
    mimeType: "text/markdown",
    size: bytes.byteLength,
    digest,
    kind: "text",
  };
}

function binaryFile(
  skill: string,
  path: string,
  bytes: Uint8Array,
  blobs: Map<string, Uint8Array>,
): SkillManifestFile {
  const digest = digestOf(bytes);
  blobs.set(digest, bytes);
  return {
    path,
    uri: `${skill}/${path}`,
    mimeType: "application/octet-stream",
    size: bytes.byteLength,
    digest,
    kind: "binary",
  };
}

/**
 * 构造一个确定性的 manifest + blob 集合。两个技能各有 `SKILL.md`、
 * 一个文本引用文件和一个二进制文件，共 6 个文件；二进制内容相同，
 * 因此 blob map 会按 digest 去重。
 */
export function buildTestManifest(
  options: { commit?: string } = {},
): { manifest: SkillManifest; blobs: Map<string, Uint8Array> } {
  const commit = options.commit ?? TEST_COMMIT;
  const blobs = new Map<string, Uint8Array>();

  const makeSkill = (
    name: string,
    description: string,
    markdown: string,
    notes: string,
  ): SkillManifestSkill => {
    const uri = `skill://${name}`;
    return {
      name,
      description,
      frontmatter: { name, description },
      uri,
      files: [
        textFile(uri, "SKILL.md", encoder.encode(markdown), blobs),
        textFile(uri, "reference/notes.md", encoder.encode(notes), blobs),
        binaryFile(uri, "assets/payload.bin", BINARY_BYTES, blobs),
      ],
    };
  };

  const manifest: SkillManifest = {
    schemaVersion: 1,
    source: {
      repo: TEST_REPO,
      ref: TEST_REF,
      commit,
      path: TEST_PATH,
      license: TEST_LICENSE,
    },
    generatedAt: "2026-01-01T00:00:00.000Z",
    skills: [
      makeSkill(
        "demo",
        "Demo skill used by tests",
        DEMO_SKILL_MARKDOWN,
        DEMO_NOTES,
      ),
      makeSkill(
        "other",
        "Another skill used by tests",
        OTHER_SKILL_MARKDOWN,
        OTHER_NOTES,
      ),
    ],
  };

  return { manifest, blobs };
}

export interface FakeSkillUpstream extends SkillUpstream {
  commit: string;
  notModified: boolean;
  /** 若非空，buildSnapshot 返回的 manifest 使用这个 commit（用于制造不一致）。 */
  buildCommit: string | undefined;
  readonly resolveRefCalls: Array<{ ref: string; etag?: string }>;
  readonly buildSnapshotCalls: string[];
}

/**
 * 可控制的假 GitHub upstream。默认每个 commit 返回同一份确定性快照；
 * 测试可以切换 commit、模拟 304（notModified）或制造 commit 不一致。
 */
export function createFakeSkillUpstream(
  options: {
    commit?: string;
    notModified?: boolean;
    buildCommit?: string;
  } = {},
): FakeSkillUpstream {
  const fake: FakeSkillUpstream = {
    commit: options.commit ?? TEST_COMMIT,
    notModified: options.notModified ?? false,
    buildCommit: options.buildCommit,
    resolveRefCalls: [],
    buildSnapshotCalls: [],

    async resolveRef(ref: string, etag?: string): Promise<RefResolution> {
      fake.resolveRefCalls.push(etag === undefined ? { ref } : { ref, etag });
      const currentEtag = `"${fake.commit}"`;
      if (fake.notModified) {
        return { notModified: true, etag: currentEtag };
      }
      return { commit: fake.commit, etag: currentEtag };
    },

    async buildSnapshot(commit: string): Promise<BuiltSnapshot> {
      fake.buildSnapshotCalls.push(commit);
      return buildTestManifest({ commit: fake.buildCommit ?? commit });
    },
  };
  return fake;
}

/** 每个测试独立的 unstorage 内存存储。 */
export function createMemoryStorage(): Storage {
  return createStorage({ driver: memoryDriver() });
}

export interface RecordedPstackRequest {
  method: string;
  url: string;
  ifNoneMatch: string | null;
  status?: number;
}

export interface PstackHttpServer {
  url: string;
  requests: RecordedPstackRequest[];
  close(): Promise<void>;
}

function requestHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

async function readBody(
  request: IncomingMessage,
): Promise<ArrayBuffer | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return undefined;
  const buffer = Buffer.concat(chunks);
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  ) as ArrayBuffer;
}

function sendInternalError(response: ServerResponse): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const text = JSON.stringify({
    error: { code: "internal_error", message: "pstack test adapter error" },
  });
  response.statusCode = 500;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("content-length", String(Buffer.byteLength(text)));
  response.end(text);
}

/**
 * 在测试进程里把 node:http 请求转成 Web `Request` 并交给 `pstack.handle`。
 * 记录每个请求的 URL、If-None-Match 和响应状态，便于断言 304 协商。
 */
export async function startPstackHttpServer(
  pstack: PstackServer,
): Promise<PstackHttpServer> {
  const requests: RecordedPstackRequest[] = [];

  const server = createServer((request, response) => {
    void (async () => {
      const record: RecordedPstackRequest = {
        method: request.method ?? "GET",
        url: request.url ?? "/",
        ifNoneMatch: request.headers["if-none-match"] ?? null,
      };
      requests.push(record);

      try {
        const host = request.headers.host ?? "127.0.0.1";
        const url = new URL(request.url ?? "/", `http://${host}`);
        const method = request.method ?? "GET";
        const body = method === "POST" ? await readBody(request) : undefined;
        const webRequest = new Request(url, {
          method,
          headers: requestHeaders(request),
          ...(body && body.byteLength > 0 ? { body } : {}),
        });
        const webResponse = await pstack.handle(webRequest);

        record.status = webResponse.status;
        response.statusCode = webResponse.status;
        for (const [name, value] of webResponse.headers) {
          response.setHeader(name, value);
        }

        if (
          method === "HEAD" ||
          webResponse.status === 204 ||
          webResponse.status === 304 ||
          webResponse.body === null
        ) {
          response.end();
          return;
        }

        response.end(Buffer.from(await webResponse.arrayBuffer()));
      } catch (error) {
        console.error("pstack test adapter error", error);
        sendInternalError(response);
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("pstack test adapter did not bind to a TCP port");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
