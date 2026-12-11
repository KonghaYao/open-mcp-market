# CLAUDE.md

本文件是本仓库的权威开发约定。与 README、docs 或其他历史说明冲突时，以本文件为准；新增约定先改这里。

## 项目边界

`mcp-market` 是Peri MCP Market。匿名目录遵循 MCP Registry v0.1 只读协议，同时提供内部 npm 包和技能缓存。

- 开发者在 `mcps/<id>/src/index.ts` 写 MCP，构建时编译成每个 MCP 一个自包含 npm 包。
- `registry-data/` 与 `dist/` 是构建产物，不进 git。
- 协议面只使用官方 MCP 规范与 `io.modelcontextprotocol/*` 官方扩展；技能使用官方 Skills 扩展（SEP-2640），不手写 `skills/list` / `skills/get`。
- 公开 registry 没有认证。写入口只有按源划分的 refresh 路由，默认关闭；配置对应的 `PSTACK_REFRESH_SECRET` / `OPENSPEC_REFRESH_SECRET` / `BLENDER_REFRESH_SECRET` / `PERI_REFRESH_SECRET` 后才要求 Bearer。

## 市场协议

- 只收录本仓库 `mcps/` 的定义。Node 与 Netlify 复用同一只读处理器，支持列表、版本历史和精确版本或 latest 详情。规范见 [Registry API](docs/registry.md)。
- npm 分发和技能同步路由是运行依赖，继续保留。旧市场 JSON 下线，网页和部署验证都通过公开 Registry 接口发现服务。网页独有的展示信息可静态嵌入 HTML，禁止给 Registry 增加私有字段。
- 版本、安装源和环境声明均从目录读取。不得把密钥、部署内部地址或外部市场内容写入目录。

## 技能与缓存（硬约束）

**永远不要把上游技能内容 vendor 进本仓库。**

- 不允许提交 `SKILL.md` / 技能快照到 `mcps/*/src/assets`、`dist/assets` 或任何 vendor 目录。
- 不允许恢复 `scripts/vendor-*.ts` 之类的快照脚本。
- 上游技能只存在于 GitHub。GitHub、tar、unstorage 相关代码只能留在服务端包中，不能进入 npx 客户端 bundle。
- 技能缓存只有一套底层实现：`packages/pstack-server` + `unstorage`（Netlify Blobs）。客户端只有一套同步实现：`@mcp-market/sdk/client` + `@mcp-market/sdk/node-cache`。
- 增加新的技能源时，复用现有实现：给 `createPstackServer` 和 `createRemoteSkillSource` 传不同的 `routeBase` / `cacheBase` / 上游配置，共享同一个 Blobs store。**不要**新增一个缓存层、复制一份缓存代码，或重写底层同步逻辑。
- 当前路由与客户端：
  - `/-/pstack/*` → `@mcp-market/pstack-skills`，服务基址构建期注入，缓存目录由 `PSTACK_CACHE_DIR` 控制。
  - `/-/openspec/*` → `@mcp-market/openspec`，服务基址构建期注入，缓存目录由 `OPENSPEC_CACHE_DIR` 控制。
  - `/-/blender/*` → `@mcp-market/blender-skills`，服务基址构建期注入，缓存目录由 `BLENDER_CACHE_DIR` 控制。
  - `/-/peri/*` → `@mcp-market/peri-skills`，服务基址构建期注入，缓存目录由 `PERI_CACHE_DIR` 控制。上游只同步 `KonghaYao/peri` 的 `langfuse`，通过 `PERI_SKILLS` allowlist 过滤，其他技能不暴露。
- 技能客户端的服务基址由 compiler 的 `__MCP_MARKET_SERVICE_URL__` define 注入（`serviceBaseUrl` 构建选项），运行期不读取 URL 环境变量；本地/测试用 `--service-base-url` 或 `serviceBaseUrl` 覆盖。
- 客户端默认每次操作都带 `If-None-Match`（`*_REVALIDATE_MS=0`），304 复用本地 manifest；blob 按 `sha256` 内容寻址，写入前校验 size 与 digest。
- 远端技能以 `skillsRemote: true` 标记，因此构建期不会调用 `skills.list()`；市场页通过同源 `/-/<source>/manifest` 读取实时技能目录。

## 运行单元

| 运行面 | 入口 | 职责 |
| --- | --- | --- |
| 构建面 | `scripts/build-registry.ts` → `packages/compiler` | 扫描、esbuild、npm pack、写 `registry-data/` |
| 分发面 | `apps/node` 或 `netlify/functions/api.mjs` → `packages/registry` | 标准 MCP Registry 读取接口和 npm 分发 |
| 技能缓存面 | `packages/pstack-server`（`apps/node --pstack` 或 Netlify Functions + Blobs） | 拉取 GitHub 技能、写缓存、提供 `/-/pstack/*`、`/-/openspec/*`、`/-/blender/*` 与 `/-/peri/*` |
| 执行面 | `packages/shell` → `dist/mcp.mjs` | 安装后的 stdio MCP |

## 常用命令

```bash
pnpm install
pnpm typecheck
pnpm test                     # unit tests
pnpm test:e2e                 # real npm/npx e2e
pnpm build:registry           # 构建全部 mcps/*，写 registry-data/
pnpm build:registry --filter echo
pnpm build:node
pnpm build:netlify            # build:registry + 整理 Netlify 发布目录
pnpm verify:deploy https://<site>.netlify.app
```

Node `>=22.22.2 <25`，pnpm `12.9.1`。

## 构建与版本

- 每个 MCP 构建：`esbuild` 打包 → 动态 import 取定义 → `z.toJSONSchema()` → `npm pack` → 写 packument/tarball。
- 按包内容确定精确版本。相同输入在干净部署中保持相同版本。最新版本取本次发布选定的记录，禁止按版本字符串推断。
- `mcps/<id>/src/assets/` 会被复制到 `dist/assets/`；**技能内容不得放在这里**，只有合法的非技能静态资源才可以。
- tarball 内只保留 shell 需要的 `dist/shell.mjs`、`dist/mcp.mjs`、`dist/manifest.json`。

## Netlify

- `netlify.toml` 的 `node_bundler = "none"` 是硬要求；`scripts/build-netlify.ts` 必须自己 bundle 出可独立运行的 ESM，并注入 `createRequire` banner。
- 部署目录 `dist/netlify`，函数 `api` 负责 registry 与技能缓存路由，`pstack-refresh` 是每日 UTC 00:00 的定时刷新。
- `/-/pstack/*`、`/-/openspec/*`、`/-/blender/*` 与 `/-/peri/*` 共用同一个 Netlify Blobs store，但使用不同 `cacheBase` 前缀；定时函数一次刷新四个源。peri 源用 `PERI_SKILLS`（默认 `langfuse`）只同步白名单技能。
- 生产配置中不要出现 `localhost` / `127.0.0.1`；本地预览可以，但验证脚本必须指向部署 URL。
- 静态市场页 `web/` 无构建步骤：`index.html`、`styles.css`、`app.js`，读取 `/v0.1/servers?version=latest` 和同源技能 manifest。

## 市场页约定

- `/` 是 app shell 风格的 market 页面；hash 路由：`#/overview`、`#/mcps`、`#/skills`、`#/install`、`#/mcp/:id`、`#/skill/:name`。
- 数据来源：`/v0.1/servers?version=latest`（读取全部分页）、`/-/pstack/manifest`、`/-/openspec/manifest`、`/-/blender/manifest`、`/-/peri/manifest`、对应 health。
- 页面只使用原生 HTML/CSS/JS，不引入框架或构建步骤。
- 所有用户可见文本和链接必须转义；外部链接只允许 `http:` / `https:`。
- 技能预览通过对应源的 `/-/<source>/blobs/<sha256>` 读取，不额外托管技能内容。

## 测试与验收

- Unit tests 在 `tests/unit`，使用 `vitest`；涉及真实 npm/npx 的测试放 `tests/e2e`。
- 修改缓存/协议/构建逻辑后至少运行：`pnpm typecheck && pnpm test && pnpm build:registry && pnpm build:netlify`。
- 部署后运行 `pnpm verify:deploy <url>`，并确认 `/-/pstack/manifest`、`/-/openspec/manifest`、`/-/blender/manifest`、`/-/peri/manifest`、`/-/pstack/health`、`/-/openspec/health`、`/-/blender/health`、`/-/peri/health`、`/v0.1/servers?version=latest`、`/` 都正常。
- 验收时区分「本地通过」与「生产通过」；本任务的完成标准是生产 `verify:deploy` 通过。
