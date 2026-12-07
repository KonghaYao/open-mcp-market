# 部署到 Netlify

同一个站点承载两个运行面：

- **npm registry**：packument 与 tarball；
- **pstack 技能缓存**：manifest 与 blob 路由。数据写在 Netlify Blobs 里，由定时函数
  从 GitHub 刷新，因此 pstack 不再需要单独的长驻 Node 服务。

## 站点配置

仓库根目录的 `netlify.toml` 已经写好，不需要在 UI 里重复配置：

| 项目 | 值 |
| --- | --- |
| Build command | `pnpm build:netlify` |
| Publish directory | `dist/netlify` |
| Functions directory | `netlify/functions` |
| Node | `NODE_VERSION=24`（满足 `engines: >=22.22.2 <25`） |

`pnpm` 版本由 `package.json` 的 `packageManager` 字段决定（Corepack）。如果 Netlify
构建镜像没有按该字段选择版本，在站点环境变量里显式设置 `PNPM_VERSION`。

## 构建产物

`pnpm build:netlify` 做两件事：

1. `pnpm build:registry`：编译 `mcps/*`，写 `registry-data/packuments` 与
   `registry-data/tarballs`；
2. `scripts/build-netlify.ts`：把 tarball 复制到
   `dist/netlify/@mcp-market/<id>/-/`，写 `_headers`（immutable、octet-stream），
   并把两个函数预打包成自包含的 ESM：

| 入口 | 产物 | 配置 |
| --- | --- | --- |
| `netlify/server.ts` | `netlify/functions/api.mjs` | `path: "/*"`、`preferStatic: true` |
| `netlify/refresh-pstack.ts` | `netlify/functions/pstack-refresh.mjs` | `schedule: "0 0 * * *"`（UTC，每天一次） |

函数名刻意不复用旧名字（例如 `registry`）。Netlify 曾出现按函数名复用旧构建产物的问题，
改名后重新发布即可绕开；构建脚本也会先清掉 `netlify/functions/*.mjs`，避免热构建目录
里的旧产物被一起上传。

函数入口预打包是必要的：Netlify 自己的打包器会把 workspace 包（如
`@mcp-market/registry`、`@mcp-market/pstack-server`）当作外部依赖，运行时再去
`node_modules` 里找它们的 TypeScript 入口就会 502
（`Cannot find module .../packages/registry/src/index.ts`）。`build:netlify` 用 esbuild
把 workspace 源码内联，注入 `createRequire` banner（`yaml` 等 CommonJS 依赖会在顶层
`require("process")`，纯 ESM 产物缺了它会直接抛 `Dynamic require ... is not supported`），
并做两道断言：产物只 import Node 内建模块，且在一个干净进程里真的能 `import()` 成功。

预打包之外还必须关掉 Netlify 的二次打包：`netlify.toml` 里设置了
`node_bundler = "none"`。否则 Netlify 的依赖追踪会把仓库源码写进同一个归档路径，
把 `pstack-refresh.mjs` 换成 `apps/node/src/main.ts` 的转译结果，定时函数加载时直接
`ERR_MODULE_NOT_FOUND`（本地用 `@netlify/zip-it-and-ship-it` 可以复现：未关闭时归档内
是 10 KB 的源码副本，关闭后是与磁盘产物 sha256 一致的完整 bundle）。

Netlify 不允许两个函数的 `path` 重叠，所以 pstack 路由没有单独的函数：主函数内部
按路径分发，`/-/pstack` 与 `/-/pstack/*` 交给 pstack handler，其余交给 registry。
tarball 通过 `config.preferStatic = true` 由 CDN 直接返回，不进入函数。
`included_files` 只包含 `registry-data/**`，供函数读取 packument；冷启动不会扫描
仓库其他目录。

## pstack 数据面

`@mcp-market/pstack-server` 在 Netlify 上使用
`unstorage` 的 `netlify-blobs` driver：

- store 名默认 `pstack`（`PSTACK_BLOBS_STORE`），缓存前缀默认 `pstack:v1`
  （`PSTACK_CACHE_BASE`）；两者都要与线上现状保持一致，改动等于换一份空缓存。
- blob 按 `sha256` 内容寻址、不可变；manifest 在所有 blob 写完后才写，ref 指针最后
  更新，所以读请求不会看到半个 commit。
- 定时函数每天 UTC 00:00 运行一次。它先带 ETag 请求 GitHub commit API，上游未变化
  时直接返回，不下载 tarball；只有 commit 变化才重建快照。
- 冷缓存时，第一次 `GET /-/pstack/manifest` 会触发一次有预算的同步刷新
  （`PSTACK_NETLIFY_WARMUP_MS`，默认 8 秒），成功后直接返回 manifest。若预算内没
  完成，函数返回 503 + `retry-after`，客户端重试即可：已写入的 blob 会被跳过，
  重试只补剩余部分。
- refresh 锁默认 30 秒（`PSTACK_LOCK_TTL_MS`）。Netlify 同步函数有执行时长上限，
  被平台终止的刷新不会占着锁等满 5 分钟。
- 定时函数每次运行都会把 `start` / `done` / `error` 写入 Blobs；`/-/pstack/health`
  的 `refresh` 字段返回这条记录。Netlify 的定时函数不能通过 URL 手动调用，这个字段
  是判断 cron 是否真的触发、以及失败原因的主要外部信号。
- Netlify Blobs 跨部署持久化，所以第一次预热之后，后续部署不需要重新上传全部技能
  文件；`registry-data/` 则相反，不跨部署保留。
- 手动刷新：`POST /-/pstack/refresh`，设置 `PSTACK_REFRESH_SECRET` 后需要
  `Authorization: Bearer <secret>`；`?force=1` 会忽略 commit 未变化的快速路径。

pstack 路由：

| 路由 | 说明 |
| --- | --- |
| `GET /-/pstack/manifest` | 技能 manifest，`ETag` 为 commit；支持 `If-None-Match` → 304 |
| `GET /-/pstack/blobs/<sha256>` | 单个技能文件，immutable |
| `GET /-/pstack/health` | `status`、commit、技能数、文件数、最近一次定时刷新（`refresh`）；冷缓存返回 503 |
| `POST /-/pstack/refresh` | 配置 secret 后可用 |

## 环境变量

registry：

- `MCP_REGISTRY_PUBLIC_BASE_URL`：覆盖 packument 中 `dist.tarball` 的 origin。
  不设置时依次使用 `DEPLOY_PRIME_URL`、`URL`（Netlify 自动注入）。只有使用自定义
  域名且希望 tarball 固定走该域名时才需要设置。
- `MCP_REGISTRY_DATA`：registry 数据目录，默认 `/var/task/registry-data`。

pstack（都有默认值，通常不需要设置）：

- `PSTACK_REPO`、`PSTACK_REF`、`PSTACK_PATH`、`PSTACK_LICENSE`：上游来源。
- `PSTACK_BLOBS_STORE`、`PSTACK_CACHE_BASE`：Blobs store 与 key 前缀。
- `PSTACK_NETLIFY_WARMUP_MS`：冷缓存预热预算，默认 `8000`。
- `PSTACK_LOCK_TTL_MS`：刷新锁 TTL，默认 `30000`。
- `PSTACK_REFRESH_SECRET`：启用 `POST /-/pstack/refresh`。
- `GITHUB_TOKEN`：避免 GitHub API 限流，也用于 tarball 下载。

`@netlify/blobs` 在函数运行时由 Netlify 注入的上下文自动配置，不需要显式的
site ID / token。

## 首次部署

```bash
pnpm build:netlify          # 本地预检：构建 + 生成发布目录
npx netlify-cli login
npx netlify-cli init        # 关联或创建站点
npx netlify-cli deploy --build --prod
```

也可以把仓库接到 Netlify 的 Git 集成：构建命令与发布目录会从 `netlify.toml` 读取，
每次 push 自动部署。

## 部署后验证

```bash
pnpm verify:deploy https://<site>.netlify.app
```

脚本会检查 registry：

- `/<scope>%2f<pkg>` 与 `/<scope>/<pkg>` 两种 packument 路径都返回 200；
- `dist.tarball` 的 origin 与站点一致；
- tarball `HEAD` 返回 200、`application/octet-stream`、非零 `content-length`；
- tarball 下载内容以 gzip magic（`1f 8b`）开头；
- 提示 `cache-control` 是否包含 `immutable`（缺失只告警）。

以及 pstack：

- manifest 返回 200，且至少包含一个技能；
- 带 `If-None-Match` 的重复请求返回 304；
- 第一个技能的 `SKILL.md` blob 长度与 `sha256` 和 manifest 一致；
- `/-/pstack/health` 返回 `status: "ok"`。

冷缓存时 manifest 会先返回 502/503/504，脚本每 3 秒重试一次，最多 20 次；
配合“跳过已写入 blob”的续跑逻辑，首次部署也能在重试窗口内完成预热。

手动验证 npm 与 pstack：

```bash
npm view @mcp-market/echo --registry=https://<site>.netlify.app/
curl -s https://<site>.netlify.app/-/pstack/health
```

## 已知限制

- **没有鉴权**：任何人可以读取 registry 与 pstack 数据。不要在 packument 或技能里
  放私有内容。
- **registry 历史版本不跨部署保留**：`registry-data/` 不进 git，每次构建只包含当次
  生成的版本；`dist-tags.latest` 指向当次版本。
- **`%2f` 依赖 Netlify 透传**：npm 通常请求 `/@scope%2fname`。函数会先
  `decodeURIComponent` 再路由，因此两种写法都能处理；如果 Netlify 边缘层直接拒绝
  编码斜杠，`verify:deploy` 的第一个检查会失败。
- **函数冷启动**：packument 与 pstack 请求会触发函数；tarball 由 CDN 直接返回，
  不进入函数。
- **定时刷新粒度**：上游 commit 变化后，最迟在下一次每日定时任务（UTC 00:00）写入
  新快照；需要立即生效时用带 secret 的 `POST /-/pstack/refresh`。
- **同步函数超时**：冷缓存预热被限制在 8 秒预算内，其余工作靠后续请求重试完成。
  第一次部署后如果 `verify:deploy` 在重试窗口内仍未通过，看函数日志确认 Blobs 是否
  可达。
