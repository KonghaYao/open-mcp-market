# Peri MCP Market

面向 Peri 和其他兼容客户端的只读 MCP Registry。市场只收录本仓库 `mcps/` 中定义的服务。客户端通过标准 API 发现服务，按返回的 npm 源和精确版本安装。技能 MCP 通过现有同步服务读取技能。

**[Registry API、迁移与版本约定](docs/registry.md)** · [部署到 Netlify](docs/netlify.md) · [内部架构](docs/architecture.md)

| 请求 | 用途 |
|---|---|
| `GET /v0.1/servers?version=latest` | 获取每个服务的当前版本，支持搜索和游标 |
| `GET /v0.1/servers/{serverName}/versions` | 查看本部署可用的版本 |
| `GET /v0.1/servers/{serverName}/versions/{version}` | 获取精确记录，支持 `latest` |

部署时向 Peri 提供站点基址。旧的 `/market.json` 已移除。npm 分发和技能同步路径保持可用。

## 架构

```mermaid
flowchart LR
  Dev[mcps/id/src/index.ts] --> Build[compiler]
  Build -->|esbuild| Pkg["@mcp-market/id<br/>dist/shell.mjs + dist/mcp.mjs + manifest.json"]
  Pkg -->|npm pack| Tgz[tarball]
  Tgz --> Storage[(registry-data)]
  Storage --> Registry[registry handler]
  Registry -->|HTTP| Node[apps/node :4321]
  Node -->|Registry v0.1| Client
  Node -->|packument + tgz| Npx[npx / npm]
  Npx --> Client[MCP client]
  Client <-->|stdio JSON-RPC| Shell[dist/shell.mjs]
  Shell -->|dynamic import| Mcp[dist/mcp.mjs]
```

构建器写入 npm 包和元数据，最后发布目录快照。

```mermaid
sequenceDiagram
  participant U as 用户
  participant N as npm/npx
  participant R as registry
  participant S as shell
  participant M as mcp.mjs
  U->>R: 查找 echo 并选择精确版本
  R-->>U: 包名、版本、npm 源
  U->>N: npx -y @mcp-market/echo@<version>
  N->>R: GET /@mcp-market%2fecho
  R-->>N: packument（tarball 为绝对 URL）
  N->>R: GET /@mcp-market/echo/-/echo-<version>.tgz
  R-->>N: tarball
  N->>S: 运行 dist/shell.mjs
  S->>S: 读 manifest.json
  S->>M: import(new URL("./mcp.mjs", import.meta.url))
  S-->>N: stdio MCP
```

## 目录

```text
mcp-market/
├─ packages/
│  ├─ sdk/
│  │  ├─ src/index.ts    defineMcp / defineTool 与 manifest 类型
│  │  ├─ src/skills.ts   SkillManifest 类型与校验
│  │  ├─ src/client.ts   远程 SkillSource（ETag 协商 + blob 缓存）
│  │  └─ src/node-cache.ts 内容寻址的本地文件缓存（Node-only）
│  ├─ pstack-server/     四个 GitHub 技能源的缓存服务（unstorage，private）
│  ├─ compiler/          扫描、esbuild、npm pack、写 registry-data
│  ├─ shell/             预打包的 stdio 服务壳
│  └─ registry/          MCP Registry、npm 分发与文件存储
├─ apps/node/            node:http 适配器与 CLI（支持 --pstack、--openspec、--blender 和 --peri）
├─ netlify/              Netlify Functions：registry + 技能缓存适配器
├─ netlify.toml          Netlify 构建配置
├─ mcps/echo/            最小示例 MCP
├─ mcps/pstack-skills/   pstack 技能同步 client
├─ mcps/openspec/        OpenSpec 技能同步 client
├─ mcps/blender-skills/  Blender 技能同步 client
├─ mcps/peri-skills/     KonghaYao/peri 的 Langfuse 技能同步 client
├─ scripts/              build-registry.ts / build-node.ts / build-netlify.ts
├─ tests/                unit + real npm/npx e2e
├─ registry-data/        构建产物（gitignore）
└─ docs/
```

## 环境

- Node `>=22.22.2 <25`（开发机 24.18.0）
- pnpm `12.9.1`
- npm `11.16.0`（E2E 使用真实 npm/npx）

```bash
pnpm install
```

pnpm 12 需要显式允许 esbuild 的安装脚本。仓库同时保留 `onlyBuiltDependencies` 和 pnpm 12 实际使用的 `allowBuilds`。

## 构建

```bash
pnpm build:registry          # 构建全部 mcps/*，写入 registry-data/
pnpm build:registry --filter echo
pnpm build:node              # 打包 apps/node -> dist/node.mjs
pnpm build                   # 上述两者
pnpm build:netlify           # 构建 registry 并整理 Netlify 发布目录
```

每个 MCP 产出一个包：

```text
@mcp-market/<id>@<exact-version>
├─ dist/shell.mjs      # 官方 @modelcontextprotocol/server 的 stdio 壳（预打包）
├─ dist/mcp.mjs        # 用户 MCP，含 zod 与 SDK
├─ dist/manifest.json  # id/packageName/version/tools/requiredEnv
├─ dist/assets/        # 仅当源码带 src/assets 时复制
└─ package.json
```

`registry-data/` 布局：

```text
registry-data/
├─ registry.json
├─ manifests/<id>.json
├─ packuments/<id>.json
└─ tarballs/<id>/<id>-<version>.tgz
```

相同的包内容生成相同版本。通过 Registry 的 latest 或 npm 的 dist-tags.latest 查找当前版本。历史记录取决于部署保留的产物。

## 启动本地 registry

```bash
pnpm build
pnpm start        # 默认 127.0.0.1:4321，数据目录 registry-data

# 自定义端口、host 或数据目录
node dist/node.mjs --port 4399 --host 127.0.0.1 --data registry-data

# 或开发模式（默认 4321）
pnpm dev
```

启动日志会打印实际端口。测试使用 `port: 0`，不会占用 4321。若本机 4321 已被占用，用上面的 `--port` 命令换一个端口。

`pnpm build` 默认把生产站点写入技能客户端。要在本地安装 pstack/openspec/blender/peri 并连接本地技能源，用
`pnpm build:registry --service-base-url http://127.0.0.1:4321 && pnpm build:node` 重新构建；`pnpm dev` 已自动注入 `http://127.0.0.1:4321`。

### npm 配置

在项目目录写一个 `.npmrc`，把 scope 指向本地 registry：

```ini
@mcp-market:registry=http://127.0.0.1:4321/
```

不想写文件时，把 registry 作为 `npx` 的 scoped CLI flag 传入：

```bash
# 首次选择版本时查询一次，保存返回的精确值。仅在手动更新时重新选择。
BASE=http://127.0.0.1:4321
ECHO_VERSION=$(curl -fsS "$BASE/v0.1/servers/io.github.konghayao%2Fecho/versions/latest" |
  node -p 'JSON.parse(require("fs").readFileSync(0)).server.packages[0].version')
npx -y --@mcp-market:registry="$BASE/" "@mcp-market/echo@${ECHO_VERSION:?}"
```

`--@mcp-market:registry` 只影响 `@mcp-market` scope；`--registry=...` 会让所有包都走这个 registry，仅在确认依赖都在本地时使用。

为什么不把 registry 放进 MCP 配置的 `env`？`env` 本身是 MCP 配置的标准字段，
`npm_config_@mcp-market:registry` 也与 `.npmrc` 里的 `@mcp-market:registry=...` 等价，
但 key 里的 `@` 和 `:` 让环境变量难以阅读。registry 直接作为 `args` 里的 scoped flag
更清楚。注意 flag 必须放在包名之前，放在包名之后会被 `npx` 原样传给 MCP server。

### 安装与运行

以下示例使用上面的精确版本和已配置的项目 `.npmrc`。

```bash
npx -y "@mcp-market/echo@${ECHO_VERSION:?}"
```

也可以先安装再运行：

```bash
npm install --save-exact "@mcp-market/echo@${ECHO_VERSION:?}" --no-audit --no-fund
./node_modules/.bin/mcp-market-echo
```

安装后的包是自包含的：registry 关闭后 `dist/shell.mjs` 仍能运行。

> 每个包只暴露一个可执行文件，名为 `mcp-market-<id>`。`npx` 最终通过
> shell 解析命令，裸 `<id>` 可能与 shell 内建命令或系统命令（例如 `echo`）
> 重名，因此统一加前缀。`npx -y @mcp-market/echo` 会执行这个唯一的 bin。

## 内置 MCP：pstack-skills、openspec、blender-skills 与 peri-skills

仓库内置四个 **skills-only** MCP。四者都不携带技能快照，只从技能缓存服务同步：

| MCP | 上游 | 路由 | 运行时配置 |
| --- | --- | --- | --- |
| `@mcp-market/pstack-skills` | [`cursor/plugins`](https://github.com/cursor/plugins)（`pstack/skills`，MIT，Lauren Tan） | `/-/pstack/*` | 无（服务基址构建期注入） |
| `@mcp-market/openspec` | [`Fission-AI/OpenSpec`](https://github.com/Fission-AI/OpenSpec)（`skills`，MIT） | `/-/openspec/*` | 无（服务基址构建期注入） |
| `@mcp-market/blender-skills` | [`EL4CTEO/blender-skills`](https://github.com/EL4CTEO/blender-skills)（`skills`，MIT） | `/-/blender/*` | 无（服务基址构建期注入） |
| `@mcp-market/peri-skills` | [`KonghaYao/peri`](https://github.com/KonghaYao/peri)（`.claude/skills`，Apache-2.0，只同步 `langfuse`） | `/-/peri/*` | 无（服务基址构建期注入） |

四个包都不暴露工具，技能通过官方 **MCP Skills 扩展**（SEP-2640，
`io.modelcontextprotocol/skills`）发布；`skills/list`、`skills/get` 和 `skill://`
资源读取由 `@modelcontextprotocol/server/ext/skills` 提供。实现了该扩展的客户端
（如 Peri）会直接看到服务端当前同步的技能列表。

### server：四套命名空间，一个缓存实现

`@mcp-market/pstack-server` 是 private workspace 包，只被服务端（`apps/node` 与
Netlify 函数）引用，不会进入 npx 安装包。它用 `unstorage` 缓存 GitHub 数据，并通过
同一个 `createPstackServer` 提供四个源；差别只在 `routeBase`、`cacheBase` 和上游：

| 源 | routeBase | cacheBase | 上游默认值 |
| --- | --- | --- | --- |
| pstack | `/-/pstack` | `pstack:v1` | repo `cursor/plugins`、ref `main`、path `pstack/skills`、license `MIT` |
| openspec | `/-/openspec` | `openspec:v1` | repo `Fission-AI/OpenSpec`、ref `main`、path `skills`、license `MIT` |
| blender | `/-/blender` | `blender:v1` | repo `EL4CTEO/blender-skills`、ref `main`、path `skills`、license `MIT` |
| peri | `/-/peri` | `peri:v1` | repo `KonghaYao/peri`、ref `main`、path `.claude/skills`、license `Apache-2.0`、include `langfuse` |

- 四个源共用同一个 Netlify Blobs store（`PSTACK_BLOBS_STORE`，默认 `pstack`），但
  key 都带各自 `cacheBase` 前缀（`PSTACK_CACHE_BASE` / `OPENSPEC_CACHE_BASE` /
  `BLENDER_CACHE_BASE` / `PERI_CACHE_BASE`），互不覆盖。
- pstack 可用 `PSTACK_REPO`、`PSTACK_REF`、`PSTACK_PATH`、`PSTACK_LICENSE` 覆盖
  上游；openspec 对应 `OPENSPEC_REPO`、`OPENSPEC_REF`、`OPENSPEC_PATH`、
  `OPENSPEC_LICENSE`；blender 对应 `BLENDER_REPO`、`BLENDER_REF`、`BLENDER_PATH`、
  `BLENDER_LICENSE`；peri 对应 `PERI_REPO`、`PERI_REF`、`PERI_PATH`、
  `PERI_LICENSE`，并用 `PERI_SKILLS`（默认 `langfuse`）限制只暴露白名单技能。
- 首次需要数据时会从 GitHub 拉取 ref 指向的 commit 和源码 tarball（Node 启动时
  自动 refresh，Netlify 在冷缓存首次请求时预热）；设置 `GITHUB_TOKEN` 可避免匿名
  API 限流。
- Node 按需开启 `--pstack`、`--openspec`、`--blender` 和 `--peri`，默认缓存目录分别为 `.cache/pstack`、`.cache/openspec`、`.cache/blender` 与 `.cache/peri`。可用对应的 `*_SERVER_CACHE_DIR` 覆盖。Netlify 同时挂载四个源。
- 启动时总会 refresh 一次；设置 `PSTACK_REFRESH_INTERVAL_MS` 后按间隔刷新。Netlify
  上由每天 UTC 00:00 运行一次的定时函数一次刷新四个源；每个源先带 ETag 检查
  commit，未变化时不下载 tarball。
- 手动刷新：`POST /-/pstack/refresh`、`POST /-/openspec/refresh`、
  `POST /-/blender/refresh` 与 `POST /-/peri/refresh`，对应设置
  `PSTACK_REFRESH_SECRET` / `OPENSPEC_REFRESH_SECRET` / `BLENDER_REFRESH_SECRET` /
  `PERI_REFRESH_SECRET` 后需要 `Authorization: Bearer <secret>`；未设置时该路由固定
  返回 403。`?force=1` 会忽略 commit 未变化的快速路径。
- 缓存 key 为 `<cacheBase>:refs:<encoded-ref>`、
  `<cacheBase>:commits:<commit>:manifest`、`<cacheBase>:blobs:<sha256-hex>`；
  blob 不可变，ref 指针最后写。refresh 锁 TTL 默认 5 分钟；Netlify 上缩短为 30 秒，
  可用对应源的 `*_LOCK_TTL_MS` 调整，避免被平台终止的刷新长期占锁。

同时启用四个技能源可执行 `pnpm dev`，或先运行 `pnpm build` 再执行 `node dist/node.mjs --pstack --openspec --blender --peri`。仅运行 `pnpm start` 时提供目录和 npm 分发。

### client：本地缓存与协商

`mcps/pstack-skills`、`mcps/openspec`、`mcps/blender-skills` 与 `mcps/peri-skills` 都只依赖
`@mcp-market/sdk` 的 `./client` 和 `./node-cache`：

- 服务基址在构建期由 compiler 注入 bundle（Netlify 生产取 `MCP_REGISTRY_PUBLIC_BASE_URL`
  或 `URL`，预览/分支取 `DEPLOY_PRIME_URL`；本地 `pnpm dev` 注入
  `http://127.0.0.1:4321`）。运行期不读取 URL 环境变量，也不需要任何必填配置。
- pstack client 使用默认路由 `/-/pstack`；openspec client 传入
  `routeBase: "/-/openspec"`，读取 `/-/openspec/manifest` 与
  `/-/openspec/blobs/<sha256>`；blender client 传入 `routeBase: "/-/blender"`，
  读取 `/-/blender/manifest` 与 `/-/blender/blobs/<sha256>`；peri client 传入
  `routeBase: "/-/peri"`，读取 `/-/peri/manifest` 与 `/-/peri/blobs/<sha256>`。
- 每次技能操作都会向 server 发 `If-None-Match`（默认 `PSTACK_REVALIDATE_MS=0` /
  `OPENSPEC_REVALIDATE_MS=0` / `BLENDER_REVALIDATE_MS=0` / `PERI_REVALIDATE_MS=0`），
  收到 304 时直接复用本地 manifest。设为正数可在该时间窗口内跳过请求，用新鲜度换较少的往返。
- 文件按 `sha256:<hex>` 内容寻址，写入前校验 size 与 digest；命中本地 blob 后
  不再下载。缓存目录优先级为对应源的 `*_CACHE_DIR` →
  `XDG_CACHE_HOME/mcp-market/<namespace>` → `~/.cache/mcp-market/<namespace>`；
  namespace 分别是 `pstack-skills`、`openspec-skills`、`blender-skills` 与
  `peri-skills`。

```bash
# registry 与 pstack server 已由 pnpm dev 启动
BASE=http://127.0.0.1:4321
PSTACK_VERSION=$(curl -fsS "$BASE/v0.1/servers/io.github.konghayao%2Fpstack-skills/versions/latest" |
  node -p 'JSON.parse(require("fs").readFileSync(0)).server.packages[0].version')
npx -y --@mcp-market:registry="$BASE/" "@mcp-market/pstack-skills@${PSTACK_VERSION:?}"
```

仓库不 vendor 技能快照：没有 `scripts/vendor-pstack-skills.ts`，也没有
`dist/assets/skills.json` 或 `mcps/*/src/assets/skills/`。`mcps/pstack-skills` 仍
携带上游 MIT `LICENSE`，`mcps/openspec`、`mcps/blender-skills` 与
`mcps/peri-skills` 的源码目录只用 `SOURCE.md` 记录来源、不打包上游文件；四个包生成的
`package.json` 都标记各自的上游 license（peri-skills 为 Apache-2.0）。server 代码在
独立的 private 包中，esbuild 只会打包 client 实际
import 的 `@mcp-market/sdk` 子模块，因此不会把 GitHub / tar / unstorage 代码带进
npx bundle。

## Netlify 部署

`netlify.toml` 使用 `pnpm build:netlify`，发布目录 `dist/netlify`，函数目录
`netlify/functions`：

- 函数 `api`（`netlify/functions/api.mjs`）提供标准 MCP Registry 读取接口与 npm 分发；tarball 由
  `scripts/build-netlify.ts` 复制到 `dist/netlify/@mcp-market/<id>/-/`，由 CDN
  直接返回（`_headers` 设 immutable），不经过函数。
- 同一个函数按路径分发 `/-/pstack/*`、`/-/openspec/*`、`/-/blender/*` 与 `/-/peri/*`，四个源的数据都存放在
  Netlify Blobs，但使用不同 `cacheBase` 前缀隔离；另一个定时函数每天 UTC 00:00
  一次刷新四个源。因此技能缓存与 registry 同域部署，不再需要独立的 Node 服务。
- 静态市场页 `web/` 随发布目录部署，读取 `/v0.1/servers?version=latest`、`/-/pstack/manifest`、`/-/openspec/manifest`、
  `/-/blender/manifest`、`/-/peri/manifest` 与对应 health，技能文件预览走 `/-/<source>/blobs/<sha256>`。
- `registry-data/` 不进 git，因此每次部署只包含当次构建的版本，历史版本不会跨
  部署保留；Netlify Blobs 则跨部署持久化，技能缓存不需要每次重新预热。

部署步骤、环境变量与已知限制见 [docs/netlify.md](docs/netlify.md)。部署后运行：

```bash
pnpm verify:deploy https://mcp-market.netlify.app
```

脚本覆盖 registry、四个技能源与市场页；`--no-pstack`、`--no-openspec`、
`--no-blender`、`--no-peri`、`--no-market` 可跳过对应检查。OpenSpec、Blender、Peri 与市场页的手动确认命令见
[docs/netlify.md](docs/netlify.md)。

## 在 Peri 中使用

在支持 Registry 的 Peri 中添加部署基址，例如 `https://market.example.org`。客户端通过官方查询路径取得包名、安装源、精确版本和必需环境。也可以从网页复制单项配置，合并到全局 `settings.json` 的 `config.mcpServers`，保留已有条目。

查询示例：

```bash
curl -fsS 'https://market.example.org/v0.1/servers?version=latest&search=openspec'
curl -fsS 'https://market.example.org/v0.1/servers/io.github.konghayao%2Fopenspec/versions/latest'
```

四个技能客户端的服务基址在构建期写入 bundle，运行期不读取 `PSTACK_SERVER_URL` /
`OPENSPEC_SERVER_URL` / `BLENDER_SERVER_URL` / `PERI_SERVER_URL`；Registry 条目的
`environmentVariables` 为空。要在自定义端口本地
验证技能客户端，构建时指定 `--service-base-url http://127.0.0.1:<port>`，并确保启用了
对应技能源。

## 新增 MCP

1. 新建 `mcps/<id>/package.json`，依赖 `@mcp-market/sdk` 与 `zod`。
2. 新建 `mcps/<id>/src/index.ts`，默认导出 `defineMcp()`。
3. 大体积静态资源放在 `mcps/<id>/src/assets/`，构建会复制到 `dist/assets/`；代码用 `new URL("./assets/<file>", import.meta.url)` 读取。
4. 执行 `pnpm build:registry --filter <id>`。
5. 在 `/v0.1/servers?version=latest` 核对新记录，按详情提供的精确版本和源安装。

```ts
import { defineMcp, defineTool } from "@mcp-market/sdk";
import { z } from "zod";

export default defineMcp({
  name: "echo",
  description: "最小示例",
  requiredEnv: ["OPTIONAL_TOKEN"], // 只记录变量名，不记录值
  tools: [
    defineTool({
      name: "echo",
      description: "回显输入文本",
      inputSchema: z.object({ text: z.string() }),
      handler: async ({ text }) => ({ content: [{ type: "text", text }] }),
    }),
  ],
});
```

`defineMcp` 在运行时检查：name 非空、tools 是数组且至少有一个工具或 skills、工具名唯一、handler 是函数、inputSchema 存在。skills 由官方 Skills 扩展在 shell 中注册；通用 `resources` 仍然不注册。

编译期用 `z.toJSONSchema()` 生成工具 schema。无法转换时构建失败，并在错误中点名 MCP 和工具。

## 安全边界

- **匿名读取**。只分发可以公开的包。四个技能源的手动刷新默认关闭，配置对应 secret 后要求 Bearer。
- **无发布端点**：registry 只读；`POST/GET` 都不是上传入口。上架只发生在构建机写文件时。
- **构建执行仓库代码**：compiler 会 esbuild 并在 Node 中动态 import 每个 MCP，构建机必须把 `mcps/` 当作可信代码。
- **环境变量是密钥通道**：`requiredEnv` 只存变量名；shell 只检查是否存在，不打印值。MCP 自己通过 `ToolContext.env` 或 `process.env` 读取本地环境变量；没有任何值会被回传给 registry。`GITHUB_TOKEN` 只由技能缓存 server 读取，不会进入 client。
- **技能缓存数据面独立**：只有 server（`@mcp-market/pstack-server`）访问 GitHub；四个 client 包只与构建期内置的部署基址通信。server 代码在 private workspace 包中，不会被打进 npx bundle。
- **普通 MCP 包自包含**：除 pstack-skills、openspec、blender-skills 与 peri-skills 需要在线技能缓存服务外，其他 MCP 的运行时依赖全部打进 tarball；registry 关闭后已安装的普通包仍可运行。
- **stdout 只允许 JSON-RPC**：shell 启动时把 `console.log/info/debug` 重定向到 stderr；工具异常只写 stderr。
- **路径约束**：registry 先解码一次，拒绝二次编码、`..`、反斜杠、未知 scope；存储层再次校验路径必须位于 `registry-data` 内。
- **包内容**：安装后的代码在用户本机执行；普通 MCP 构建产物包含完整运行时依赖。四个技能 client 的 tarball 只包含 client，server 源码和 `node_modules` 不会被打包。

## 测试

```bash
pnpm typecheck
pnpm test          # unit
pnpm test:e2e      # 真实 npm/npx 安装与断网自包含
pnpm verify        # typecheck + unit + build + e2e
```

单元测试覆盖 echo、pstack-skills、openspec、blender-skills、peri-skills、pstack-server、Netlify
dispatch 与 SDK client：pstack/openspec/blender/peri 测试用 `buildMcpInto` 构建真实的
npx 包，验证 skills-only、构建期注入的服务基址、无必需环境变量，以及包内不含
`SKILL.md`、`assets` 或 server 源码（openspec、blender-skills 与 peri-skills 还确认不夹带上游
LICENSE）；pstack 测试以子进程连接假 upstream + memory
storage 的 pstack server，验证 2 个技能、文本/二进制文件、`If-None-Match` 304 协商和本地 blob 落盘；
server 测试覆盖冷启动、ETag、HEAD、blob、notModified/up-to-date/force、refresh 锁、
Bearer 鉴权、缓存 key 布局、`routeBase`、include 白名单与 commit 不一致保护；dispatch 测试确认
`/-/pstack`、`/-/openspec`、`/-/blender` 与 `/-/peri` 前缀进入各自 handler；另有包纯净性测试，
确认 server 代码没有进入 client bundle。

E2E 使用临时 `.npmrc`、临时 npm cache/userconfig、`port: 0` registry 和
pstack/openspec/blender/peri server；不读取或修改全局 npm 配置。

## 文档

- [架构详情](docs/architecture.md)
- [Workers + R2 存储接入](docs/workers.md)
