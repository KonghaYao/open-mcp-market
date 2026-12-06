# 架构详情

## 0. 协议原则

协议面只使用 MCP 官方规范与官方扩展，不自己发明：

- 握手、传输、工具调用：官方 `@modelcontextprotocol/{server,client}`。
- 扩展：只用官方发布、带 `io.modelcontextprotocol/*` 标识的扩展。技能走 SEP-2640（`@modelcontextprotocol/server/ext/skills`），本仓库不手写 `skills/list` / `skills/get`。
- 协议暂时没有的能力，记录为限制并等官方扩展；不用私有字段或私有方法绕过。

## 1. 运行单元

平台有三个互不依赖的运行面：

| 运行面 | 入口 | 职责 |
| --- | --- | --- |
| 构建面 | `scripts/build-registry.ts` → `packages/compiler` | 扫描源码、编译、打包、写假 registry |
| 分发面 | `apps/node` → `packages/registry` | 只读 npm registry HTTP 服务 |
| 执行面 | `packages/shell` → `dist/mcp.mjs` | 安装后的 stdio MCP 进程 |

构建面与分发面没有共享内存；唯一的交接物是 `registry-data/`。执行面与分发面也没有运行时 RPC；包下载完成后，MCP 完全在本地运行。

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
  end
  subgraph Run
    I --> J[npm/npx]
    J --> K[dist/shell.mjs]
    K --> L[dist/mcp.mjs]
  end
```

## 2. SDK

`packages/sdk` 只做两件事：

1. 提供 `defineMcp()` / `defineTool()` 的类型和轻量运行时校验。
2. 定义编译产物 `manifest.json` 的公共类型。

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

版本固定为 `0.0.<unix-ms>`。生成前读取已有 packument，取所有 `0.0.N` 的最大 `N`，使用 `max(Date.now(), N + 1)`，保证同一包内严格递增。没有 semver 范围、发布审批、回滚或灰度；每次构建都是新版本。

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

## 5. 内置 MCP：pstack-skills

`mcps/pstack-skills` 是一个纯本地 MCP，不访问 GitHub，也不依赖运行时 RPC。

- 源数据：`cursor/plugins` 的 `pstack/skills`，固定在 `ab87fbc2134ca71833bfb23e44ac4cb398960053`（MIT）。
- `scripts/vendor-pstack-skills.ts` 下载该 commit 的 tarball，解析每个 `SKILL.md` 的 YAML frontmatter，校验目录名与 `frontmatter.name` 一致、`description` 非空。
- 605 个文件全部按 UTF-8 文本识别并计算 `sha256:<hex>`；文本写 `text`，二进制（当前为 0 个）写 base64 `blob`。扩展名映射只决定 MIME，不再把 `.out/.mmd/.tla/.cfg/.lean` 等误判成 `application/octet-stream`。
- 生成 `mcps/pstack-skills/src/assets/skills.json`（schemaVersion 1，含 `source` 与 `skills[].files[]`），构建时复制为 `dist/assets/skills.json`，随 tarball 发布。上游 `LICENSE` 一并放入包根，`package.json` 保留 `license: MIT`。
- `src/index.ts` 在模块加载时同步读取并校验快照；快照损坏会让构建期 import 直接失败，而不是带着部分数据上线。
- 技能：skills-only，不注册任何工具；60 个技能通过官方 Skills 扩展（SEP-2640）发布，资源 URI 为 `skill://<name>/<encoded path>`。

## 6. 假 registry

`createRegistryHandler({ storage, publicBaseUrl? })` 返回 `(Request) => Promise<Response>`。除日志外只使用 Web 标准 API，便于以后迁移到 Workers。

### 路由

| 方法 | 路径 | 响应 |
| --- | --- | --- |
| GET/HEAD | `/@mcp-market%2f<id>` | packument |
| GET/HEAD | `/@mcp-market/<id>/-/<id>-<version>.tgz` | tarball |
| GET/HEAD | `/-/ping` | `{}` |
| POST | `/-/npm/v1/security/advisories/bulk` | `200 {}` |
| GET/HEAD | `/` | 服务信息 |
| 其他方法 | 已知路径 | `405` + `Allow` |
| 任意 | 未知路径 | `404` JSON |

### 路径解析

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
- 所有错误响应是 `{ "error": { "code", "message" } }`。
- 存储异常只记录服务端日志，响应固定 `internal_error`，不包含堆栈或路径。
- audit 是刻意 no-op；内部平台不执行安全审计。

## 7. Node 适配器

`apps/node/src/main.ts`：

- `node:http` 监听；CLI 参数 `--port`、`--host`、`--data`。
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
- unit pstack-skills：编译产物不暴露工具，经官方 `SkillsClient` 列出 60 个技能、读取正文并校验 262,944 B 文本资源的 size/digest。
- e2e：真实 `npx` + 真实 `npm install`；第二次在 registry 关闭后运行已安装 bin。

E2E 不读取全局 npm 配置：临时 `.npmrc`、临时 cache、临时 userconfig，scope 指向 `127.0.0.1:<port>`。

## 9. 阶段边界

已实现：core 链路、echo、pstack-skills 迁移、真实 npm/npx E2E。

未实现：

- `resources` 注册；
- 认证、发布端点、Web 控制台；
- registry 写入 API（构建直接写文件）；
- 回滚、灰度、版本删除；
- Workers R2 部署（见 [workers.md](workers.md)）。
