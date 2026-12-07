# mcp-market

企业内部 MCP 平台。开发者在仓库里写 MCP 源码，构建时编译成每个 MCP 一个自包含 npm 包，放进本地假 registry；使用者只需要 `npx -y @mcp-market/<id>`。

没有发布流程、没有认证、没有 Web 控制台、没有运行时 RPC、没有真实版本管理，也不使用 mcp-use。

## 架构

```mermaid
flowchart LR
  Dev[mcps/id/src/index.ts] --> Build[compiler]
  Build -->|esbuild| Pkg["@mcp-market/id<br/>dist/shell.mjs + dist/mcp.mjs + manifest.json"]
  Pkg -->|npm pack| Tgz[tarball]
  Tgz --> Storage[(registry-data)]
  Storage --> Registry[registry handler]
  Registry -->|HTTP| Node[apps/node :4321]
  Node -->|packument + tgz| Npx[npx / npm]
  Npx --> Client[MCP client]
  Client <-->|stdio JSON-RPC| Shell[dist/shell.mjs]
  Shell -->|dynamic import| Mcp[dist/mcp.mjs]
```

构建链路没有远端发布步骤：`build-registry` 写完整包后，包就已经“上架”。

```mermaid
sequenceDiagram
  participant U as 用户
  participant N as npm/npx
  participant R as registry
  participant S as shell
  participant M as mcp.mjs
  U->>N: npx -y @mcp-market/echo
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
│  │  └─ src/client.ts   远程 SkillSource（ETag 协商 + blob 缓存）
│  ├─ pstack-server/     GitHub 技能缓存服务（unstorage，private）
│  ├─ compiler/          扫描、esbuild、npm pack、写 registry-data
│  ├─ shell/             预打包的 stdio 服务壳
│  └─ registry/          Web 标准 npm registry handler + 文件存储
├─ apps/node/            node:http 适配器与 CLI（--pstack 启用技能路由）
├─ netlify/              Netlify Functions：registry + pstack 适配器
├─ netlify.toml          Netlify 构建配置
├─ mcps/echo/            最小示例 MCP
├─ mcps/pstack-skills/   pstack 技能同步 client
│  └─ src/cache.ts       内容寻址的本地 blob 缓存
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
@mcp-market/<id>@0.0.<unix-ms>
├─ dist/shell.mjs      # 官方 @modelcontextprotocol/server 的 stdio 壳（预打包）
├─ dist/mcp.mjs        # 用户 MCP，含 zod 与 SDK
├─ dist/manifest.json  # id/packageName/version/tools/requiredEnv
├─ dist/assets/        # 仅当源码带 src/assets 时复制
└─ package.json
```

`registry-data/` 布局：

```text
registry-data/
├─ packuments/<id>.json
└─ tarballs/<id>/<id>-<version>.tgz
```

重复构建会生成新版本并更新 `dist-tags.latest`，旧版本和旧 tarball 保留。没有回滚、灰度或版本删除。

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

### npm 配置

在项目目录写一个 `.npmrc`，把 scope 指向本地 registry：

```ini
@mcp-market:registry=http://127.0.0.1:4321/
```

不想写文件时，把 registry 作为 `npx` 的 scoped CLI flag 传入：

```bash
npx -y --@mcp-market:registry=http://127.0.0.1:4321/ @mcp-market/echo@latest
```

`--@mcp-market:registry` 只影响 `@mcp-market` scope；`--registry=...` 会让所有包都走这个 registry，仅在确认依赖都在本地时使用。

为什么不把 registry 放进 MCP 配置的 `env`？`env` 本身是 MCP 配置的标准字段，
`npm_config_@mcp-market:registry` 也与 `.npmrc` 里的 `@mcp-market:registry=...` 等价，
但 key 里的 `@` 和 `:` 让环境变量难以阅读。registry 直接作为 `args` 里的 scoped flag
更清楚。注意 flag 必须放在包名之前，放在包名之后会被 `npx` 原样传给 MCP server。

### 安装与运行

```bash
npx -y @mcp-market/echo@latest
```

也可以先安装再运行：

```bash
npm install @mcp-market/echo@latest --no-audit --no-fund
./node_modules/.bin/mcp-market-echo
```

安装后的包是自包含的：registry 关闭后 `dist/shell.mjs` 仍能运行。

> 每个包只暴露一个可执行文件，名为 `mcp-market-<id>`。`npx` 最终通过
> shell 解析命令，裸 `<id>` 可能与 shell 内建命令或系统命令（例如 `echo`）
> 重名，因此统一加前缀。`npx -y @mcp-market/echo` 会执行这个唯一的 bin。

## 内置 MCP：pstack-skills

`@mcp-market/pstack-skills` 是一个 **skills-only** MCP，本身不携带技能快照，而是
从 pstack server 同步 Agent Skills（MIT，Lauren Tan，源自
[`cursor/plugins`](https://github.com/cursor/plugins)）。它不暴露任何工具，技能通过
官方 **MCP Skills 扩展**（SEP-2640，`io.modelcontextprotocol/skills`）发布；
`skills/list`、`skills/get` 和 `skill://` 资源读取由
`@modelcontextprotocol/server/ext/skills` 提供。实现了该扩展的客户端（如 Peri）
会直接看到服务端当前同步的技能列表。

### server：GitHub 缓存与刷新

`@mcp-market/pstack-server` 是 private workspace 包，只被服务端（`apps/node` 与
Netlify 函数）引用，不会进入 npx 安装包。它用 `unstorage` 缓存 GitHub 数据：

- 默认源：repo `cursor/plugins`、ref `main`、path `pstack/skills`、license `MIT`；
  可用 `PSTACK_REPO`、`PSTACK_REF`、`PSTACK_PATH` 覆盖。
- 首次启动会从 GitHub 拉取 ref 指向的 commit 和源码 tarball；设置
  `GITHUB_TOKEN` 可避免匿名 API 限流。
- Node 长驻模式（`apps/node --pstack`）的缓存目录默认 `.cache/pstack`，可用
  `PSTACK_SERVER_CACHE_DIR` 或 `--pstack-cache` 覆盖；Netlify 模式使用 Netlify
  Blobs（store 默认 `pstack`）。
- 启动时总会 refresh 一次；设置 `PSTACK_REFRESH_INTERVAL_MS` 后按间隔刷新。Netlify
  上由每天 UTC 00:00 运行一次的定时函数负责刷新，先带 ETag 检查 commit，未变化时
  不下载 tarball。
- 手动刷新：`POST /-/pstack/refresh`，设置 `PSTACK_REFRESH_SECRET` 后需要
  `Authorization: Bearer <secret>`；`?force=1` 会忽略 commit 未变化的快速路径。
- 缓存 key 为 `refs/<ref>`、`commits/<commit>/manifest`、`blobs/<sha256>`；
  blob 不可变，ref 指针最后写。refresh 锁 TTL 默认 5 分钟；Netlify 上缩短为 30 秒，
  并提供 `PSTACK_LOCK_TTL_MS`，避免被平台终止的刷新长期占锁。

启动本地 registry 并同时启用 pstack 路由：

```bash
pnpm dev          # = build:registry + tsx watch apps/node/src/main.ts --pstack
```

`pnpm start` 仍然只启动 registry；需要 pstack 时显式传 `--pstack`：

```bash
pnpm build
node dist/node.mjs --pstack
```

### client：本地缓存与协商

`mcps/pstack-skills` 只依赖 `@mcp-market/sdk` 的 `./client`：

- 必须设置 `PSTACK_SERVER_URL`，否则 shell 在启动时报告缺少必需环境变量。
- 每次技能操作都会向 server 发 `If-None-Match`（默认 `PSTACK_REVALIDATE_MS=0`），
  收到 304 时直接复用本地 manifest。设为正数可在该时间窗口内跳过请求，用新鲜度
  换较少的往返。
- 文件按 `sha256:<hex>` 内容寻址，写入前校验 size 与 digest；命中本地 blob 后
  不再下载。缓存目录优先级为 `PSTACK_CACHE_DIR` → `XDG_CACHE_HOME` →
  `~/.cache/mcp-market/pstack-skills`。

```bash
# registry 与 pstack server 已由 pnpm dev 启动
PSTACK_SERVER_URL=http://127.0.0.1:4321/ \
  npx -y --@mcp-market:registry=http://127.0.0.1:4321/ @mcp-market/pstack-skills@latest
```

仓库不再 vendor 技能快照：没有 `scripts/vendor-pstack-skills.ts`，也没有
`dist/assets/skills.json`。包内仍携带上游 MIT `LICENSE`，生成的 `package.json`
标记 `license: MIT`。server 代码在独立的 private 包中，esbuild 只会打包 client
实际 import 的 `@mcp-market/sdk` 子模块，因此不会把 GitHub / tar / unstorage
代码带进 npx bundle。

## Netlify 部署

`netlify.toml` 使用 `pnpm build:netlify`，发布目录 `dist/netlify`，函数目录
`netlify/functions`：

- 函数 `api`（`netlify/functions/api.mjs`）提供完整的 npm registry 协议；tarball 由
  `scripts/build-netlify.ts` 复制到 `dist/netlify/@mcp-market/<id>/-/`，由 CDN
  直接返回（`_headers` 设 immutable），不经过函数。
- 同一个函数按路径分发 pstack 路由（`/-/pstack/*`），数据存放在 Netlify Blobs；
  另一个定时函数每天 UTC 00:00 从 GitHub 刷新缓存。因此 pstack 与 registry 同域部署，
  不再需要独立的 Node 服务。
- `registry-data/` 不进 git，因此每次部署只包含当次构建的版本，历史版本不会跨
  部署保留；Netlify Blobs 则跨部署持久化，技能缓存不需要每次重新预热。

部署步骤、环境变量与已知限制见 [docs/netlify.md](docs/netlify.md)。部署后运行：

```bash
pnpm verify:deploy https://<site>.netlify.app
```

## 在 Peri 中使用

pstack stdio MCP 配置在 Peri 的全局设置 `~/.peri/settings.json` 的 `mcpServers`
里，不随仓库分发。registry 与 pstack 都指向已部署的站点：

```json
{
  "mcpServers": {
    "pstack": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "--@mcp-market:registry=https://mcp-market.netlify.app/",
        "@mcp-market/pstack-skills@latest"
      ],
      "env": {
        "npm_config_audit": "false",
        "npm_config_fund": "false",
        "npm_config_update_notifier": "false",
        "PSTACK_SERVER_URL": "https://mcp-market.netlify.app/"
      }
    }
  }
}
```

`env` 是 MCP 配置里的标准字段（小写）。`PSTACK_SERVER_URL` 必须可达；生产环境
直接指向 `https://mcp-market.netlify.app/`，本地开发时才换成
`http://127.0.0.1:4321/`（`pnpm dev` 会同时启动 registry 与 pstack server）。
开发本仓库的包时，把 registry 也换回 `http://127.0.0.1:4321/` 即可安装本地构建的
版本。

> 改了配置后 Peri 仍显示旧版本？通常是 `~/.npm/_npx` 缓存或旧的 MCP 子进程被复用。
> 清掉对应缓存、重启 server 即可；首次安装的机器不会遇到。

工具名形如 `mcp__mcp-market-echo__echo`（工具），技能名形如
`mcp__pstack__<skill>`。修改 MCP 配置后需要新会话才会加载；工具目录在会话开始时
冻结，新增的 server 不会热加载进当前会话。

## 新增 MCP

1. 新建 `mcps/<id>/package.json`，依赖 `@mcp-market/sdk` 与 `zod`。
2. 新建 `mcps/<id>/src/index.ts`，默认导出 `defineMcp()`。
3. 大体积静态资源放在 `mcps/<id>/src/assets/`，构建会复制到 `dist/assets/`；代码用 `new URL("./assets/<file>", import.meta.url)` 读取。
4. 执行 `pnpm build:registry --filter <id>`。
5. 让 scope 指向本地 registry（`.npmrc` 或 npx 的 `--@mcp-market:registry` flag）后执行 `npx -y @mcp-market/<id>@latest`。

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

- **无认证**：任何能访问 registry 端口的人都能读取 registry-data 中的包。只应绑定内网或本机。pstack 的 refresh 路由是唯一写入口，默认关闭，配置 `PSTACK_REFRESH_SECRET` 后要求 `Authorization: Bearer <secret>`。
- **无发布端点**：registry 只读；`POST/GET` 都不是上传入口。上架只发生在构建机写文件时。
- **构建执行仓库代码**：compiler 会 esbuild 并在 Node 中动态 import 每个 MCP，构建机必须把 `mcps/` 当作可信代码。
- **环境变量是密钥通道**：`requiredEnv` 只存变量名；shell 只检查是否存在，不打印值。MCP 自己通过 `ToolContext.env` 或 `process.env` 读取本地环境变量；没有任何值会被回传给 registry。`GITHUB_TOKEN` 只由 pstack server 读取，不会进入 client。
- **pstack 数据面独立**：只有 server（`@mcp-market/pstack-server`）访问 GitHub；client 包只与 `PSTACK_SERVER_URL` 通信。server 代码在 private workspace 包中，不会被打进 npx bundle。
- **普通 MCP 包自包含**：除 pstack-skills 需要在线 pstack server 外，其他 MCP 的运行时依赖全部打进 tarball；registry 关闭后已安装的普通包仍可运行。
- **stdout 只允许 JSON-RPC**：shell 启动时把 `console.log/info/debug` 重定向到 stderr；工具异常只写 stderr。
- **路径约束**：registry 先解码一次，拒绝二次编码、`..`、反斜杠、未知 scope；存储层再次校验路径必须位于 `registry-data` 内。
- **包内容**：安装后的代码在用户本机执行；普通 MCP 构建产物包含完整运行时依赖。pstack-skills 的 tarball 只包含 client，server 源码和 `node_modules` 不会被打包。

## 测试

```bash
pnpm typecheck
pnpm test          # unit
pnpm test:e2e      # 真实 npm/npx 安装与断网自包含
pnpm verify        # typecheck + unit + build + e2e
```

单元测试覆盖 echo、pstack-skills、pstack-server 与 SDK client：pstack 测试用
`buildMcpInto` 构建真实的 npx 包，以子进程连接假 upstream + memory storage 的
pstack server，验证 2 个技能、文本/二进制文件、`If-None-Match` 304 协商和本地
blob 落盘；server 测试覆盖冷启动、ETag、HEAD、blob、notModified/up-to-date/force、
refresh 锁、Bearer 鉴权、缓存 key 布局与 commit 不一致保护；另有包纯净性测试，
确认 server 代码没有进入 client bundle。

E2E 使用临时 `.npmrc`、临时 npm cache/userconfig、`port: 0` registry 和 pstack
server；不读取或修改全局 npm 配置。

## 文档

- [架构详情](docs/architecture.md)
- [Workers + R2 存储接入](docs/workers.md)
