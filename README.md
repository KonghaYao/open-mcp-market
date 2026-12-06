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
│  ├─ sdk/        defineMcp / defineTool 与 manifest 类型
│  ├─ compiler/   扫描、esbuild、npm pack、写 registry-data
│  ├─ shell/      预打包的 stdio 服务壳
│  └─ registry/   Web 标准 npm registry handler + 文件存储
├─ apps/node/     node:http 适配器与 CLI
├─ mcps/echo/     最小示例 MCP
├─ mcps/pstack-skills/ pstack 技能 MCP（内置快照）
├─ scripts/       build-registry / build-node / vendor-pstack-skills
├─ tests/         unit + real npm/npx e2e
├─ registry-data/ 构建产物（gitignore）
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

`@mcp-market/pstack-skills` 把 pstack Agent Skills（MIT，Lauren Tan，源自
[`cursor/plugins`](https://github.com/cursor/plugins)）打包成一个 **skills-only** MCP：
不暴露任何工具，60 个技能全部通过官方 **MCP Skills 扩展**（SEP-2640，
`io.modelcontextprotocol/skills`）发布。`skills/list`、`skills/get` 和 `skill://`
资源读取由 `@modelcontextprotocol/server/ext/skills` 提供。实现了该扩展的客户端
（如 Peri）会直接看到 60 个技能。这是官方扩展，不是自定义 RPC。

```bash
npx -y @mcp-market/pstack-skills@latest
```

技能快照固定在 `cursor/plugins` 的某个 commit，以 `dist/assets/skills.json`
随包发布，运行时不访问 GitHub，构建也不联网。605 个文件在生成快照时按 UTF-8
分类，`.out`、`.mmd`、`.tla`、`.cfg`、`.lean` 等文本资源不会退化成
`application/octet-stream`。包内携带上游 MIT `LICENSE`，生成的
`package.json` 标记 `license: MIT`。

刷新快照并重建：

```bash
pnpm vendor:pstack
pnpm build:registry --filter pstack-skills
```

## 在 Peri 中使用

仓库根目录的 `.mcp.json` 已声明两个 stdio MCP，客户端会通过 `npx` 按需启动。
registry 地址通过 `npx` 的 scoped CLI flag 传入，不写 `env`、也不依赖项目或用户级 npm 配置：

```json
{
  "mcpServers": {
    "mcp-market-echo": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "--@mcp-market:registry=http://127.0.0.1:4321/",
        "@mcp-market/echo@latest"
      ],
      "env": {
        "npm_config_audit": "false",
        "npm_config_fund": "false",
        "npm_config_update_notifier": "false"
      }
    },
    "pstack": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "--@mcp-market:registry=http://127.0.0.1:4321/",
        "@mcp-market/pstack-skills@latest"
      ],
      "env": {
        "npm_config_audit": "false",
        "npm_config_fund": "false",
        "npm_config_update_notifier": "false"
      }
    }
  }
}
```

`env` 是 MCP 配置里的标准字段（小写），这里只用来关掉 npm 的 audit、fund 和更新提示；
registry 走 CLI flag，与 `.npmrc` 里的 `@mcp-market:registry=...` 等价。仓库根目录的
`.npmrc` 只是给手动执行 `npx` 时用的便利配置。

> 改了配置后 Peri 仍显示旧版本？通常是 `~/.npm/_npx` 缓存或旧的 MCP 子进程被复用。
> 清掉对应缓存、重启 server 即可；首次安装的机器不会遇到。

启动 registry 后在 Peri 中打开本目录即可。工具名形如
`mcp__mcp-market-echo__echo`（工具）、`mcp__pstack__architect`（技能）。
修改 `.mcp.json` 后需要新会话才会加载；工具目录在会话开始时冻结，新增的 server
不会热加载进当前会话。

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

- **无认证**：任何能访问 registry 端口的人都能读取 registry-data 中的包。只应绑定内网或本机。
- **无发布端点**：registry 只读；`POST/GET` 都不是上传入口。上架只发生在构建机写文件时。
- **构建执行仓库代码**：compiler 会 esbuild 并在 Node 中动态 import 每个 MCP，构建机必须把 `mcps/` 当作可信代码。
- **环境变量是密钥通道**：`requiredEnv` 只存变量名；shell 只检查是否存在，不打印值。MCP 自己通过 `ToolContext.env` 或 `process.env` 读取本地环境变量；没有任何值会被回传给 registry。
- **运行时无外部数据源**：MCP 包自包含。pstack-skills 的技能快照随包发布，不改用 GitHub 在线拉取。
- **stdout 只允许 JSON-RPC**：shell 启动时把 `console.log/info/debug` 重定向到 stderr；工具异常只写 stderr。
- **路径约束**：registry 先解码一次，拒绝二次编码、`..`、反斜杠、未知 scope；存储层再次校验路径必须位于 `registry-data` 内。
- **包内容**：安装后的代码在用户本机执行；构建产物包含完整运行时依赖，不依赖 registry 在线。

## 测试

```bash
pnpm typecheck
pnpm test          # unit
pnpm test:e2e      # 真实 npm/npx 安装与断网自包含
pnpm verify        # typecheck + unit + build + e2e
```

单元测试覆盖 echo 与 pstack-skills 的编译产物：pstack 测试通过官方
`SkillsClient` 列出 60 个技能、读取技能正文，并校验 262,944 B 文本资源的 size/digest。

E2E 使用临时 `.npmrc`、临时 npm cache/userconfig、`port: 0` registry；不读取或修改全局 npm 配置。

## 文档

- [架构详情](docs/architecture.md)
- [Workers + R2 存储接入](docs/workers.md)
