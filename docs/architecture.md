# 架构详情

## 0. 协议原则

协议面只使用 MCP 官方规范与官方扩展，不自己发明：

- 握手、传输、工具调用：官方 `@modelcontextprotocol/{server,client}`。
- 扩展：只用官方发布、带 `io.modelcontextprotocol/*` 标识的扩展。技能走 SEP-2640（`@modelcontextprotocol/server/ext/skills`），本仓库不手写 `skills/list` / `skills/get`。
- 协议暂时没有的能力，记录为限制并等官方扩展；不用私有字段或私有方法绕过。

## 1. 运行单元

平台有四个运行面：

| 运行面 | 入口 | 职责 |
| --- | --- | --- |
| 构建面 | `scripts/build-registry.ts` → `packages/compiler` | 扫描源码、编译、打包、写 npm 包与目录快照 |
| 分发面 | `apps/node` 或 `netlify/functions` → `packages/registry` | MCP Registry v0.1 读取和 npm 分发 |
| 技能缓存面 | `packages/pstack-server`（Netlify Functions + Blobs；Node 按需挂载四个源） | 拉取四个 GitHub 技能源、写 unstorage 缓存、按 `routeBase`/`cacheBase` 提供 `/-/pstack/*`、`/-/openspec/*`、`/-/blender/*` 与 `/-/peri/*` |
| 执行面 | `packages/shell` → `dist/mcp.mjs` | 安装后的 stdio MCP 进程 |

构建面与分发面没有共享内存；唯一的交接物是 `registry-data/`。执行面与分发面也没有运行时 RPC；普通 MCP 下载完成后完全在本地运行。`pstack-skills`、`openspec`、`blender-skills` 与 `peri-skills` 是例外：它们通过 HTTP 与技能缓存面同步 manifest 和 blob，不直接访问 GitHub。

```mermaid
flowchart TB
  subgraph Build
    A[mcps/*/src/index.ts] --> B[esbuild bundle]
    B --> C[动态 import 取定义]
    C --> D[z.toJSONSchema]
    D --> E[staging package]
    E --> F[npm pack]
    F --> G[registry-data]
  end
  subgraph Serve
    G --> H[registry handler]
    H --> I[node:http adapter]
    I --> P[技能缓存服务<br/>/-/pstack + /-/openspec + /-/blender + /-/peri]
    N[Netlify function] --> H
    N --> P
    P --> S[(unstorage / Blobs<br/>pstack:v1 + openspec:v1 + blender:v1 + peri:v1)]
  end
  subgraph Run
    I --> J[npm/npx]
    J --> K[dist/shell.mjs]
    K --> L[dist/mcp.mjs]
    L -.->|HTTP 同步| P
  end
```

## 2. SDK

`packages/sdk` 做三件事：

1. 提供 `defineMcp()` / `defineTool()` 的类型和轻量运行时校验。
2. 定义编译产物 `manifest.json` 与技能 wire format 的公共类型。
3. 提供 `./skills` 的 manifest 校验、`./client` 的远程同步层（两者只依赖 Web 标准 API），以及 `./node-cache` 的本地文件缓存（Node-only）。

`src/skills.ts` 定义 `SkillManifest`、`SkillManifestSkill`、`SkillManifestFile` 与 `assertSkillManifest()`。校验在写入任何本地缓存之前完成：检查 schemaVersion、source 字段、`frontmatter.name === name`、`frontmatter.description === description`、文件 digest 形状，以及每个技能必须包含 text 的 `SKILL.md`。

`src/client.ts` 的 `createRemoteSkillSource({ baseUrl, routeBase?, cache, fetch?, revalidateMs? })` 只负责：

- 请求 `<routeBase>/manifest`（默认 `/-/pstack`），有缓存时带 `If-None-Match`，304 直接复用；
- 按 digest 请求 `<routeBase>/blobs/<hex>`，写入前校验 size 与 sha256；
- 网络错误或非 2xx 时，有合法缓存就回退。

它不包含 GitHub、tar、YAML 或 unstorage 代码，因此可以安全进入 npx bundle。

`defineMcp` 检查：

- `name` 是非空字符串；
- `tools` 是数组；为空时必须提供 `skills`；
- 工具名唯一；
- 每个工具有函数 `handler`；
- 每个工具有 `inputSchema`；
- `requiredEnv` 若存在，必须是非空字符串数组。

不在这里做 `z.toJSONSchema()`：schema 转换失败属于构建错误，应由 compiler 明确报告。

`resources` 在类型中预留，通用 resources 仍不会注册。技能通过官方 Skills 扩展（SEP-2640）由 shell 附加，协议方法与资源模板都由 `@modelcontextprotocol/server/ext/skills` 提供。

## 3. 编译

`buildRegistry({ rootDir, filter?, registryDir? })`：

1. 枚举 `mcps/*/src/index.ts`；目录名必须匹配 `^[a-z0-9][a-z0-9-]*$`。
2. 构建一次 shell：`packages/shell/src/main.ts` → 临时目录的 `shell.mjs`。
3. 对每个 MCP：
   - esbuild：`platform=node`、`format=esm`、`target=node22`、`bundle=true`、无 sourcemap、不压缩；
   - 若存在 `mcps/<id>/src/assets/`，递归复制到 `dist/assets/`；
   - 若存在 `mcps/<id>/LICENSE`，复制到包根；源 `package.json` 的 `license` 写入生成包；
   - 在唯一的临时目录 dynamic import `mcp.mjs`，取 `default`；
   - 校验定义与目录名一致；
   - `z.toJSONSchema(tool.inputSchema)`，失败时错误包含 MCP id 与工具名；
   - 写 `dist/manifest.json`、`dist/shell.mjs`、`dist/package.json`；
   - 在 staging 执行 `npm pack --json --pack-destination`；
   - 把默认文件名改为 `<id>-<version>.tgz`；
   - 解包校验 `package/package.json`、`package/dist/{shell.mjs,mcp.mjs,manifest.json}`、存在 assets 时 `dist/assets`、版本一致、bin 指向存在文件；
   - tarball 原子复制到 `registry-data/tarballs/<id>/`；
   - 合并旧 packument、更新 `dist-tags.latest`，原子写 `registry-data/packuments/<id>.json`。

临时目录每次构建唯一，因此动态 import 不会命中上一个版本的 ESM cache。

### 版本

版本从待发布内容计算。重复构建相同输入得到相同的精确版本。构建结束后原子写入 `registry-data/registry.json`，其中保存每个版本自己的依赖声明。读取接口、历史保留与迁移见 [Registry API](registry.md)。

### package.json

```json
{
  "name": "@mcp-market/echo",
  "version": "0.0.1796558793599",
  "type": "module",
  "bin": {
    "mcp-market-echo": "dist/shell.mjs"
  },
  "files": ["dist"],
  "engines": { "node": ">=22" }
}
```

`bin` 统一命名为 `mcp-market-<id>`，一个包只有一个可执行文件。`npx` 最终通过 shell 解析命令，裸 `<id>` 可能与 shell 内建命令或系统命令（例如 `echo`）重名，因此加前缀避免歧义。`npx -y @mcp-market/echo` 执行这个唯一的 bin；安装后的入口是 `node_modules/.bin/mcp-market-echo`，不提供裸 `<id>` 别名。

### 产物

```text
dist/shell.mjs      # 官方 server SDK 已打包进来
dist/mcp.mjs        # 用户 MCP + zod + SDK，全部 bundled
dist/manifest.json  # id/packageName/version/tools/requiredEnv
dist/assets/        # 可选：src/assets 的副本，代码用 import.meta.url 定位
```

shell 中对 `mcp.mjs` 的引用必须是：

```ts
import(new URL("./mcp.mjs", import.meta.url).href)
```

这样 esbuild 不会把用户 MCP 打进 shell，shell 可以被所有包复用。

## 4. stdio shell

启动顺序：

1. 重定向 `console.log/info/debug` 到 stderr（`node:util.format`）；
2. 读取同目录 `manifest.json`；
3. 动态 import `mcp.mjs` 并校验 default 导出；
4. 校验 `manifest.id` 与导出的 `name`、`manifest.tools` 与导出工具名集合一致；不一致时写 stderr 并 `exit 1`；
5. 检查 `requiredEnv` 是否缺失；缺失时只打印变量名并 `exit 1`；
6. `serveStdio(() => createServer(...))`。

handler 的第二个参数是 `ToolContext`：`env` 是本地进程环境变量的副本，只从宿主流向 handler，不回传给 registry；`signal` 预留给未来的取消传播。

server 构造：

```ts
new McpServer(
  { name: manifest.id, version: manifest.version },
  { capabilities: { tools: {} } },
)
```

每个工具使用官方 `registerTool(name, { description, inputSchema }, cb)`。`inputSchema` 直接使用 `mcp.mjs` 中原始的 zod schema，而不是从 JSON Schema 反序列化。

handler 抛错时：

- 完整堆栈写 stderr；
- 返回 `{ isError: true, content: [{ type: "text", text: message }] }`；
- 不向 stdout 写任何非 JSON-RPC 内容。

`requiredEnv` 只存名字。shell 永远不打印环境变量值。

## 5. 技能缓存：server 缓存 + client 同步（pstack / openspec / blender / peri）

四个技能源都不 vendor 快照，也不随包发布 `skills.json`。数据流拆成 server 与 client
两类包：

| 包 | 可见性 | 职责 |
| --- | --- | --- |
| `@mcp-market/pstack-server` | private workspace | 访问 GitHub、解析技能、写 unstorage 缓存、按 `routeBase` 提供 HTTP 路由 |
| `@mcp-market/pstack-skills` | npx 包 | 同步 `/-/pstack/*`、维护本地内容寻址缓存、经官方 Skills 扩展发布 |
| `@mcp-market/openspec` | npx 包 | 同步 `/-/openspec/*`、维护本地内容寻址缓存、经官方 Skills 扩展发布 |
| `@mcp-market/blender-skills` | npx 包 | 同步 `/-/blender/*`、维护本地内容寻址缓存、经官方 Skills 扩展发布 |
| `@mcp-market/peri-skills` | npx 包 | 同步 `/-/peri/*`、维护本地内容寻址缓存、经官方 Skills 扩展发布 |

### server

`createPstackServer()` 是唯一实现，实例化四次即可服务四个源；差别只在
`routeBase`、`cacheBase` 和上游配置：

| 源 | routeBase | cacheBase | 上游默认值 |
| --- | --- | --- | --- |
| pstack | `/-/pstack` | `pstack:v1` | repo `cursor/plugins`、ref `main`、path `pstack/skills`、license `MIT` |
| openspec | `/-/openspec` | `openspec:v1` | repo `Fission-AI/OpenSpec`、ref `main`、path `skills`、license `MIT` |
| blender | `/-/blender` | `blender:v1` | repo `EL4CTEO/blender-skills`、ref `main`、path `skills`、license `MIT` |
| peri | `/-/peri` | `peri:v1` | repo `KonghaYao/peri`、ref `main`、path `.claude/skills`、license `Apache-2.0`、include `langfuse` |

四个实例在 Netlify 上共用同一个 `netlify-blobs` store（`PSTACK_BLOBS_STORE`，默认
`pstack`），所有 key 都带各自 `cacheBase` 前缀，因此不会互相覆盖。Netlify 上由同一个
定时函数依次刷新四个源，每个源有独立的 refresh 锁和刷新状态；Node 通过 `--pstack`、
`--openspec`、`--blender`、`--peri` 分别启用。

`createGitHubSkillUpstream()` 用 GitHub commits API 解析 ref（带 ETag，304 直接复用），
再用 codeload tarball 拉取该 commit；`buildSnapshotFromArchive()` 只解包配置的 path
子树，解析每个 `SKILL.md` 的 YAML frontmatter，校验目录名与 `frontmatter.name` 一致、
`description` 非空，并按 UTF-8 合法性区分 text/binary、计算 `sha256:<hex>` 与 size。
上游可传 `include` allowlist：只保留列出的顶层技能目录，列出的名字在上游不存在时直接
抛错；`include` 不写入 `manifest.source`。

缓存 key 布局（`<base>` 为该源的 cacheBase）：

```text
<base>:refs:<encodeURIComponent(ref)>   -> { commit, etag?, checkedAt }
<base>:commits:<commit>:manifest        -> SkillManifest
<base>:blobs:<sha256-hex>               -> raw bytes
<base>:lock:refresh                     -> { owner, startedAt }（TTL 5 分钟）
```

不可变数据先写：blob → manifest → ref 指针最后写。因此任何时刻读到 ref 都能解析到完整 manifest。refresh 开始时尝试获取锁；锁被占用时返回 `skipped: "locked"`，不访问 upstream。刷新结果：

- `skipped: "locked"`：其他进程正在刷新；
- `skipped: "not-modified"`：upstream 对 ref 请求返回 304，commit 不变；
- `skipped: "up-to-date"`：commit 未变且 manifest 已缓存（`force` 可跳过）；
- `changed: true`：下载并写入新 commit。

```mermaid
sequenceDiagram
  participant T as start/interval/HTTP
  participant S as 技能缓存 server
  participant U as GitHub
  participant K as unstorage
  T->>S: refresh()
  S->>K: acquire lock (TTL 5m)
  alt lock held
    S-->>T: skipped locked
  else lock acquired
    S->>K: read ref pointer
    S->>U: resolveRef(ref, previous etag)
    alt 304
      U-->>S: notModified
      S->>K: update ref checkedAt
      S-->>T: skipped not-modified
    else commit unchanged and manifest exists
      S->>K: update ref checkedAt
      S-->>T: skipped up-to-date
    else new commit
      S->>U: buildSnapshot(commit)
      U-->>S: manifest + blobs
      S->>K: write blobs, manifest, then ref
      S-->>T: changed true
    end
    S->>K: release lock
  end
```

HTTP 路由（Netlify 函数同时挂载四个源；Node 按启动参数挂载）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/HEAD | `/-/pstack/manifest`、`/-/openspec/manifest`、`/-/blender/manifest`、`/-/peri/manifest` | `ETag` 为 `"<commit>"`，`cache-control: no-cache`；冷启动 503 + `retry-after` |
| GET/HEAD | `/-/pstack/blobs/<64hex>`、`/-/openspec/blobs/<64hex>`、`/-/blender/blobs/<64hex>`、`/-/peri/blobs/<64hex>` | 不可变 blob，`application/octet-stream`，`max-age=31536000, immutable` |
| POST | `/-/pstack/refresh` | 需要 `Authorization: Bearer <PSTACK_REFRESH_SECRET>`；未配置 secret 时 403；`?force=1` 强制重建 |
| POST | `/-/openspec/refresh`、`/-/blender/refresh` | 当前 Netlify 运行时未给这两个源注入 refresh secret，固定返回 403；刷新由定时任务与冷缓存预热完成 |
| POST | `/-/peri/refresh` | 配置 `PERI_REFRESH_SECRET` 后需要 Bearer；未配置时 403 |
| GET/HEAD | `/-/pstack/health`、`/-/openspec/health`、`/-/blender/health`、`/-/peri/health` | 返回 commit、checkedAt、技能/文件数；冷启动 503 |

`refreshIntervalMs` / `PSTACK_REFRESH_INTERVAL_MS` 大于 0 时按间隔刷新；`start()` 总会先跑一次初始 refresh，`ready()` 可供测试等待。周期刷新只在 Node 长驻模式启用，Netlify 使用定时函数。

### client

`mcps/pstack-skills`、`mcps/openspec`、`mcps/blender-skills` 与 `mcps/peri-skills` 的
`src/index.ts` 都只构造
`createRemoteSkillSource()`；`packages/sdk/src/node-cache.ts` 的
`createFileSkillCache()` 实现文件缓存：

```text
<CACHE_ROOT>/v1/manifest.json       -> { etag, manifest }
<CACHE_ROOT>/v1/blobs/<sha256-hex>  -> raw bytes
```

| 客户端 | 环境变量 | 默认缓存目录 | routeBase |
| --- | --- | --- | --- |
| `pstack-skills` | `PSTACK_CACHE_DIR` | `~/.cache/mcp-market/pstack-skills` | `/-/pstack` |
| `openspec` | `OPENSPEC_CACHE_DIR` | `~/.cache/mcp-market/openspec-skills` | `/-/openspec` |
| `blender-skills` | `BLENDER_CACHE_DIR` | `~/.cache/mcp-market/blender-skills` | `/-/blender` |
| `peri-skills` | `PERI_CACHE_DIR` | `~/.cache/mcp-market/peri-skills` | `/-/peri` |

缓存目录优先级：对应源的 `*_CACHE_DIR` →
`XDG_CACHE_HOME/mcp-market/<namespace>` → `~/.cache/mcp-market/<namespace>`。manifest
写入与 blob 写入都走临时文件 + rename，避免并发 MCP 进程读到半截文件；blob 读取时
再次校验 sha256，损坏文件会被删除并重新下载。

client 侧行为：

- `revalidateMs` 默认 0：每次操作都发条件请求，304 时复用缓存；设为正数可在该时间窗口内跳过请求；
- manifest 304 复用缓存；网络异常/非 2xx 且缓存合法时回退；
- blob 命中本地 digest 后不再请求；下载后校验 size 和 sha256，失败不写缓存；
- 服务基址由 compiler 在构建期通过 `__MCP_MARKET_SERVICE_URL__` define 注入（`serviceBaseUrl` 选项；Netlify 取部署地址，本地 `pnpm dev` 取 `127.0.0.1:4321`），运行期不读取 URL 环境变量；
- 不包含 server-only 代码，四个包内都只有 `dist/shell.mjs`、`dist/mcp.mjs`、`dist/manifest.json`；`pstack-skills` 额外带上游 MIT `LICENSE`，`openspec`、`blender-skills` 与 `peri-skills` 不带任何上游技能或许可证副本。

## 6. MCP Registry 与 npm 分发

[标准目录](registry.md) 与 npm 路由共用处理器。前者按名称和版本查询快照，后者保留现有分发协议。下表列出分发路径。

`createRegistryHandler({ storage, publicBaseUrl? })` 返回 `(Request) => Promise<Response>`。除日志外只使用 Web 标准 API，便于以后迁移到 Workers。

### 路由

| 方法 | 路径 | 响应 |
| --- | --- | --- |
| GET/HEAD | `/@mcp-market%2f<id>` | packument |
| GET/HEAD | `/@mcp-market/<id>/-/<id>-<version>.tgz` | tarball |
| GET/HEAD | `/-/ping` | `{}` |
| POST | `/-/npm/v1/security/advisories/bulk` | `200 {}` |
| GET/HEAD | `/` | Node 重定向至标准列表，Netlify 优先返回市场网页 |
| 其他方法 | 已知路径 | `405` + `Allow` |
| 任意 | 未知路径 | `404` JSON |

### npm 路径解析

1. 用 `decodeURIComponent(pathname)` 解码一次；
2. 解码结果仍包含 `%2f`/`%2F`/`%5c`/`%5C` ⇒ 二次编码，404；
3. 拒绝 `..`、反斜杠、NUL；
4. scope 固定为 `@mcp-market`；
5. id 必须匹配 `^[a-z0-9][a-z0-9-]*$`；
6. tarball 文件名必须无 `/`、以 `<id>-` 开头、以 `.tgz` 结尾。

存储层 `createFsStorage()` 会再次检查 id/filename 并确认最终路径在 `registry-data` 内，避免直接调用存储接口时穿越。

### packument

存储内 `dist.tarball` 是相对路径：

```text
/@mcp-market/echo/-/echo-0.0.1796558793599.tgz
```

响应时遍历所有版本，把以 `/` 开头的 tarball 前缀成 `${origin}`。origin 默认取 `new URL(request.url).origin`，可用 `publicBaseUrl` 覆盖。这样 registry 可以在不同 Host/端口下被访问而不改写存储。

packument 响应头：`application/json; charset=utf-8`、`Cache-Control: no-cache`。HEAD 不发送 body，但保留 Content-Length。

### tarball

- `Content-Type: application/octet-stream`
- `Content-Length` 来自存储的 `size`
- `Cache-Control: public, max-age=31536000, immutable`
- HEAD 不调用 `open()`，只使用 `size`

没有 Range 支持；npm 11.16.0 的安装路径不需要。

### 错误

- 404 不能用 406 代替，否则 pacote 的 Accept 回退会中断。
- npm 错误响应是 `{ "error": { "code", "message" } }`。
- 存储异常只记录服务端日志，响应固定 `internal_error`，不包含堆栈或路径。
- audit 是刻意 no-op；内部平台不执行安全审计。

## 7. Node 适配器

`apps/node/src/main.ts`：

- `node:http` 监听；CLI 参数 `--port`、`--host`、`--data`。
- `--openspec` 启用 OpenSpec，`--blender` 启用 Blender，`--peri` 启用 Peri 的 Langfuse 技能。传 `--pstack` 时在同一个端口挂载 `/-/pstack/*`，并启动 pstack server 的初始/周期 refresh；未传时完全不创建 pstack server。
- 默认端口 4321，默认 host `127.0.0.1`，默认数据目录 `./registry-data`。
- 用 `Host` 头构造 Web `Request` URL。
- POST body 最多 1 MB；超过返回 413。
- 把 Web `Response` 的 `ReadableStream` 用 `Readable.fromWeb().pipe(res)` 回写。
- HEAD、204、304 不写 body。
- 客户端中止时通过 `AbortSignal` 与流销毁传播。
- `SIGINT`/`SIGTERM` 优雅关闭。
- `startServer({ port: 0 })` 返回实际端口和 `close()`，仅供测试与嵌入使用。

测试必须使用端口 0；开发默认 4321。

## 8. 测试边界

- unit compiler：版本、manifest、bin、integrity/shasum、tarball 字节、重复构建、目录名与定义名不一致时拒绝。
- unit registry：GET/HEAD、编码、404/405、audit、origin 重写、路径穿越。
- unit shell：官方 client 连接编译后的 `shell.mjs`，完成 initialize/list/call；缺失 env、manifest 与定义不一致时退出。
- unit pstack-skills：用假 upstream + memory storage 启动真实 pstack server，构建并运行编译后的 npx 包；验证 2 个技能、文本/二进制读取、`If-None-Match` → 304、本地 manifest/blob 落盘和 MIT license。
- unit openspec：构建真实 npx 包，验证构建期注入的服务基址、skills-only、不含 `SKILL.md`/`assets`/上游 LICENSE，bundle 包含 `/-/openspec` 且不含 GitHub/unstorage 代码。
- unit blender-skills：与 openspec 相同，验证 `/-/blender`、`BLENDER_REVALIDATE_MS` 与上游 `EL4CTEO/blender-skills` 的 source 链接，且不夹带上游文件。
- unit peri-skills：验证 `/-/peri`、`PERI_CACHE_DIR`/`PERI_REVALIDATE_MS`、skills-only、构建期注入的 `https://peri.test`、`KonghaYao/peri` 的 source 链接，且不夹带上游 `SKILL.md`/`assets`/LICENSE。
- unit pstack-server：冷启动 503、refresh 成功/notModified/up-to-date/force/locked、ETag 与条件请求、HEAD、blob、Bearer 鉴权、缓存 key 布局、`routeBase`、include 白名单与 commit 不一致保护。
- unit sdk-client：首次 200、`revalidateMs=0` 二次 304、长 TTL 不请求、网络回退、非法 manifest 不落盘、blob size/digest 校验、缓存命中不请求、baseUrl 去尾斜杠、自定义 `routeBase`。
- unit package purity：client bundle 不含 GitHub/unstorage/pstack-server 标记，tarball 不含 `node_modules` 或 server 源码。
- unit netlify dispatch：`/-/pstack`、`/-/openspec`、`/-/blender` 与 `/-/peri` 前缀分别进入对应 handler，`/v0.1/servers` 交给 Registry。
- e2e：真实 `npx` + 真实 `npm install`；pstack 子进程通过 HTTP 从本地 pstack server 同步技能，第二次在 registry 关闭后运行已安装 bin。

E2E 不读取全局 npm 配置：临时 `.npmrc`、临时 cache、临时 userconfig，scope 指向 `127.0.0.1:<port>`。

## 9. 阶段边界

已实现：core 链路、echo、pstack/openspec/blender/peri 四源技能缓存、真实 npm/npx E2E。

未实现：

- `resources` 注册；
- 认证、发布端点、Web 控制台；
- registry 写入 API（构建直接写文件）；
- 回滚、灰度、版本删除；
- Workers R2 部署（见 [workers.md](workers.md)）。
