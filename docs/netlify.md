# 部署到 Netlify

同一个站点承载三类请求。

- **MCP Registry** 通过 [v0.1 读取接口](registry.md) 提供列表、版本历史和精确安装声明。

- **npm registry**：packument 与 tarball；
- **技能缓存**：`/-/pstack/*`、`/-/openspec/*`、`/-/blender/*` 与 `/-/peri/*` 的
  manifest 与 blob 路由。四个源共用同一个 Netlify Blobs store，但用不同 `cacheBase`
  前缀隔离；由同一个定时函数从 GitHub 刷新，因此不需要单独的长驻 Node 服务。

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
| `netlify/refresh-pstack.ts` | `netlify/functions/pstack-refresh.mjs` | `schedule: "0 0 * * *"`（UTC，每天一次，刷新 pstack、openspec、blender 与 peri） |

定时函数一次运行依次刷新四个源；某个源失败不会阻止其他源，函数会在四次尝试后
汇总并抛出错误，让 Netlify 记录本次定时任务失败。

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

Netlify 不允许两个函数的 `path` 重叠，所以技能缓存路由没有单独的函数：主函数内部
按路径分发，`/-/pstack`、`/-/openspec`、`/-/blender`、`/-/peri` 前缀分别交给对应
handler，其余交给 registry。
tarball 通过 `config.preferStatic = true` 由 CDN 直接返回，不进入函数。
`included_files` 只包含 `registry-data/**`，供函数读取 packument；冷启动不会扫描
仓库其他目录。静态市场页 `web/` 也随发布目录部署，读取 `/v0.1/servers?version=latest`、四个源的
manifest、对应 health 与按源的 blob 路由。

## 技能缓存数据面（pstack / openspec / blender / peri）

`@mcp-market/pstack-server` 在 Netlify 上使用 `unstorage` 的 `netlify-blobs` driver，
并用四个 `createPstackServer` 实例服务四个源：

| 源 | routeBase | cacheBase | 上游默认值 |
| --- | --- | --- | --- |
| pstack | `/-/pstack` | `pstack:v1` | repo `cursor/plugins`、ref `main`、path `pstack/skills`、license `MIT` |
| openspec | `/-/openspec` | `openspec:v1` | repo `Fission-AI/OpenSpec`、ref `main`、path `skills`、license `MIT` |
| blender | `/-/blender` | `blender:v1` | repo `EL4CTEO/blender-skills`、ref `main`、path `skills`、license `MIT` |
| peri | `/-/peri` | `peri:v1` | repo `KonghaYao/peri`、ref `main`、path `.claude/skills`、license `Apache-2.0`、include `langfuse` |

- store 名默认 `pstack`（`PSTACK_BLOBS_STORE`），四个源共用；缓存前缀分别默认
  `pstack:v1`（`PSTACK_CACHE_BASE`）、`openspec:v1`（`OPENSPEC_CACHE_BASE`）、
  `blender:v1`（`BLENDER_CACHE_BASE`）与 `peri:v1`（`PERI_CACHE_BASE`）。
  这些值都要与线上现状保持一致，改动等于换一份空缓存。
- blob 按 `sha256` 内容寻址、不可变；manifest 在所有 blob 写完后才写，ref 指针最后
  更新，所以读请求不会看到半个 commit。四个源的 key 都带各自前缀，不会互相覆盖。
- 定时函数每天 UTC 00:00 运行一次，依次刷新四个源。每个源先带 ETag 请求 GitHub
  commit API，上游未变化时直接返回，不下载 tarball；只有 commit 变化才重建快照。
- 冷缓存时，第一次 `GET /-/pstack/manifest`、`GET /-/openspec/manifest`、
  `GET /-/blender/manifest` 或 `GET /-/peri/manifest` 会触发一次有预算的同步刷新
  （`PSTACK_NETLIFY_WARMUP_MS` / `OPENSPEC_NETLIFY_WARMUP_MS` /
  `BLENDER_NETLIFY_WARMUP_MS` / `PERI_NETLIFY_WARMUP_MS`，默认 8 秒），成功后
  直接返回 manifest。若预算内没完成，函数返回 503 + `retry-after`，客户端重试即可：
  已写入的 blob 会被跳过，重试只补剩余部分。
- refresh 锁默认 30 秒（`PSTACK_LOCK_TTL_MS` / `OPENSPEC_LOCK_TTL_MS` /
  `BLENDER_LOCK_TTL_MS` / `PERI_LOCK_TTL_MS`）。Netlify 同步函数有执行时长上限，被平台终止的刷新不会
  占着锁等满 5 分钟。
- 定时函数每次运行都会为每个源把 `start` / `done` / `error` 写入
  `<cacheBase>:refresh-status`；对应 health 的 `refresh` 字段返回这条记录。Netlify
  的定时函数不能通过 URL 手动调用，这个字段是判断 cron 是否真的触发、以及失败原因
  的主要外部信号。
- Netlify Blobs 跨部署持久化，所以第一次预热之后，后续部署不需要重新上传全部技能
  文件；`registry-data/` 则相反，不跨部署保留。
- peri 通过 `PERI_SKILLS`（默认 `langfuse`，逗号分隔）在服务端过滤顶层技能目录；
  allowlist 中的名字在上游不存在时刷新显式失败，其他技能不会进入 manifest。
- 手动刷新：`POST /-/pstack/refresh`、`POST /-/openspec/refresh`、
  `POST /-/blender/refresh` 与 `POST /-/peri/refresh`，对应设置
  `PSTACK_REFRESH_SECRET` / `OPENSPEC_REFRESH_SECRET` / `BLENDER_REFRESH_SECRET` /
  `PERI_REFRESH_SECRET` 后需要 `Authorization: Bearer <secret>`；未设置时该路由固定返回 403。
  `?force=1` 会忽略 commit 未变化的快速路径。

技能缓存路由：

| 路由 | 说明 |
| --- | --- |
| `GET /-/pstack/manifest` | pstack 技能 manifest，`ETag` 为 commit；支持 `If-None-Match` → 304 |
| `GET /-/openspec/manifest` | OpenSpec 技能 manifest，`ETag` 为 commit；支持 `If-None-Match` → 304 |
| `GET /-/blender/manifest` | Blender 技能 manifest，`ETag` 为 commit；支持 `If-None-Match` → 304 |
| `GET /-/peri/manifest` | Peri 的 Langfuse 技能 manifest，`ETag` 为 commit；支持 `If-None-Match` → 304 |
| `GET /-/pstack/blobs/<sha256>` | pstack 的单个技能文件，immutable |
| `GET /-/openspec/blobs/<sha256>` | OpenSpec 的单个技能文件，immutable |
| `GET /-/blender/blobs/<sha256>` | Blender 的单个技能文件，immutable |
| `GET /-/peri/blobs/<sha256>` | Peri 的单个技能文件，immutable |
| `GET /-/pstack/health` | `status`、commit、技能数、文件数、最近一次定时刷新（`refresh`）；冷缓存返回 503 |
| `GET /-/openspec/health` | 同 pstack，返回 OpenSpec 源的对应字段 |
| `GET /-/blender/health` | 同 pstack，返回 Blender 源的对应字段 |
| `GET /-/peri/health` | 同 pstack，返回 Peri 源的对应字段 |
| `POST /-/pstack/refresh` | 配置 secret 后可用 |
| `POST /-/openspec/refresh` | 未配置 secret，返回 403 |
| `POST /-/blender/refresh` | 未配置 secret，返回 403 |
| `POST /-/peri/refresh` | 配置 `PERI_REFRESH_SECRET` 后可用 |

## 环境变量

registry：

- `MCP_REGISTRY_PUBLIC_BASE_URL`：统一覆盖 npm 源、tarball，并在构建期写入四个技能客户端的 bundle。
  不设置时生产构建用 `URL`，预览/分支部署用 `DEPLOY_PRIME_URL`（Netlify 自动注入）。
  正式发布建议显式设置长期稳定的域名。
- `MCP_REGISTRY_DATA`：registry 数据目录，默认 `/var/task/registry-data`。

技能缓存（都有默认值，通常不需要设置）。

pstack：

- `PSTACK_REPO`、`PSTACK_REF`、`PSTACK_PATH`、`PSTACK_LICENSE`：上游来源。
- `PSTACK_CACHE_BASE`：该源的 key 前缀，默认 `pstack:v1`。
- `PSTACK_NETLIFY_WARMUP_MS`：冷缓存预热预算，默认 `8000`。
- `PSTACK_LOCK_TTL_MS`：刷新锁 TTL，默认 `30000`。
- `PSTACK_REFRESH_SECRET`：启用 `POST /-/pstack/refresh`。

openspec：

- `OPENSPEC_REPO`、`OPENSPEC_REF`、`OPENSPEC_PATH`、`OPENSPEC_LICENSE`：上游来源。
- `OPENSPEC_CACHE_BASE`：该源的 key 前缀，默认 `openspec:v1`。
- `OPENSPEC_NETLIFY_WARMUP_MS`：冷缓存预热预算，默认 `8000`。
- `OPENSPEC_LOCK_TTL_MS`：刷新锁 TTL，默认 `30000`。

blender：

- `BLENDER_REPO`、`BLENDER_REF`、`BLENDER_PATH`、`BLENDER_LICENSE`：上游来源。
- `BLENDER_CACHE_BASE`：该源的 key 前缀，默认 `blender:v1`。
- `BLENDER_NETLIFY_WARMUP_MS`：冷缓存预热预算，默认 `8000`。
- `BLENDER_LOCK_TTL_MS`：刷新锁 TTL，默认 `30000`。
- `BLENDER_REFRESH_SECRET`：启用 `POST /-/blender/refresh`。

peri：

- `PERI_REPO`、`PERI_REF`、`PERI_PATH`、`PERI_LICENSE`：上游来源。
- `PERI_SKILLS`：顶层技能 allowlist，逗号分隔，默认 `langfuse`。
- `PERI_CACHE_BASE`：该源的 key 前缀，默认 `peri:v1`。
- `PERI_NETLIFY_WARMUP_MS`：冷缓存预热预算，默认 `8000`。
- `PERI_LOCK_TTL_MS`：刷新锁 TTL，默认 `30000`。
- `PERI_REFRESH_SECRET`：启用 `POST /-/peri/refresh`。

四个源共用：

- `PSTACK_BLOBS_STORE`：Netlify Blobs store 名，默认 `pstack`；pstack、openspec、
  blender 与 peri 的数据都存在这个 store 里，靠 cacheBase 前缀区分。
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
pnpm verify:deploy https://mcp-market.netlify.app
```

脚本会检查 registry：

- `/<scope>%2f<pkg>` 与 `/<scope>/<pkg>` 两种 packument 路径都返回 200；
- `dist.tarball` 的 origin 与站点一致；
- tarball `HEAD` 返回 200、`application/octet-stream`、非零 `content-length`；
- tarball 下载内容以 gzip magic（`1f 8b`）开头；
- 提示 `cache-control` 是否包含 `immutable`（缺失只告警）。

以及四个技能源：

- manifest 返回 200，pstack 至少包含一个技能，OpenSpec 至少包含 12 个技能，
  Blender 至少包含 20 个技能，Peri 至少包含 1 个技能（`langfuse`）；
- `source.repo` 分别是 `cursor/plugins`、`Fission-AI/OpenSpec`、
  `EL4CTEO/blender-skills` 与 `KonghaYao/peri`；
- 带 `If-None-Match` 的重复请求返回 304；
- 第一个技能的 `SKILL.md` blob 长度与 `sha256` 和 manifest 一致；
- `/-/pstack/health`、`/-/openspec/health`、`/-/blender/health` 与
  `/-/peri/health` 返回 `status: "ok"`。

以及市场页：

- `/` 返回市场页 HTML；
- 目录分页、搜索、历史、精确详情、latest 与 npm 版本一致，旧 `/market.json` 返回 404。
- `/app.js` 返回 200。

可用 `--no-pstack`、`--no-openspec`、`--no-blender`、`--no-peri`、`--no-market` 跳过对应检查。仍然可以手动确认：

```bash
curl -fsS https://mcp-market.netlify.app/-/pstack/manifest > /dev/null
curl -fsS https://mcp-market.netlify.app/-/openspec/manifest > /dev/null
curl -fsS https://mcp-market.netlify.app/-/blender/manifest > /dev/null
curl -fsS https://mcp-market.netlify.app/-/peri/manifest > /dev/null
curl -fsS https://mcp-market.netlify.app/-/pstack/health
curl -fsS https://mcp-market.netlify.app/-/openspec/health
curl -fsS https://mcp-market.netlify.app/-/blender/health
curl -fsS https://mcp-market.netlify.app/-/peri/health
curl -fsS 'https://mcp-market.netlify.app/v0.1/servers?version=latest' > /dev/null
curl -fsS https://mcp-market.netlify.app/ > /dev/null
```

预期四个 manifest 都返回 200 且 `skills` 非空；四个 health 都返回
`status: "ok"`，定时任务运行过后还会带 `refresh` 字段；目录响应包含 `servers` 和 `metadata`；`/` 返回市场页 HTML。技能文件预览分别走
`/-/pstack/blobs/<sha256>`、`/-/openspec/blobs/<sha256>`、
`/-/blender/blobs/<sha256>` 与 `/-/peri/blobs/<sha256>`，长度和 digest 应与对应 manifest 一致。

冷缓存时 pstack 的自动检查会先遇到 502/503/504，脚本每 3 秒重试一次，最多 20 次；
手动检查四个源时也可能看到 503 + `retry-after`，稍等重试即可。配合“跳过已写入
blob”的续跑逻辑，首次部署也能在重试窗口内完成预热。

手动验证 npm：

```bash
npm view @mcp-market/echo --registry=https://mcp-market.netlify.app/
```

## 已知限制

- **没有鉴权**：任何人可以读取 registry 与四个技能源的数据。不要在 packument 或技能里
  放私有内容。
- **registry 历史版本不跨部署保留**：`registry-data/` 不进 git，每次构建只包含当次
  生成的版本；`dist-tags.latest` 指向当次版本。
- **`%2f` 依赖 Netlify 透传**：npm 通常请求 `/@scope%2fname`。函数会先
  `decodeURIComponent` 再路由，因此两种写法都能处理；如果 Netlify 边缘层直接拒绝
  编码斜杠，`verify:deploy` 的第一个检查会失败。
- **函数冷启动**：packument 与技能缓存请求会触发函数；tarball 由 CDN 直接返回，
  不进入函数。
- **定时刷新粒度**：四个源的上游 commit 变化后，最迟在下一次每日定时任务（UTC 00:00）
  写入新快照。pstack 需要立即生效时用带 secret 的 `POST /-/pstack/refresh`；
  openspec 与 blender 当前没有手动刷新入口，peri 仅在配置 `PERI_REFRESH_SECRET` 后可用。
- **同步函数超时**：冷缓存预热被限制在 8 秒预算内，其余工作靠后续请求重试完成。
  第一次部署后如果 `verify:deploy` 在重试窗口内仍未通过，看函数日志确认 Blobs 是否
  可达。
