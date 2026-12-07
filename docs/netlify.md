# 部署到 Netlify

Netlify 运行面只提供 **npm registry**。pstack 需要长驻进程和可持久化的缓存目录，
不在这里部署；见 [README 的 pstack 章节](../README.md#内置-mcppstack-skills)。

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
   并把 `netlify/registry-function.ts` 预打包成自包含的
   `netlify/functions/registry.mjs`。

函数入口预打包是必要的：Netlify 自己的打包器会把 workspace 包（`@mcp-market/registry`）
当作外部依赖，运行时再去 `node_modules` 里找它的 TypeScript 入口就会 502
（`Cannot find module .../packages/registry/src/index.ts`）。`build:netlify` 用 esbuild
把 workspace 源码内联，并断言产物只 import `node:` 内建模块，出现其他裸导入直接让构建失败。

函数只处理 packument 与 npm 协议路由。tarball 通过 `config.preferStatic = true` 由 CDN
直接返回，不进入函数。`included_files` 只包含 `registry-data/**`，供函数读取 packument；
冷启动不会扫描仓库其他目录。

## 首次部署

```bash
pnpm build:netlify          # 本地预检：构建 + 生成发布目录
npx netlify-cli login
npx netlify-cli init        # 关联或创建站点
npx netlify-cli deploy --build --prod
```

也可以把仓库接到 Netlify 的 Git 集成：构建命令与发布目录会从 `netlify.toml` 读取，
每次 push 自动部署。

可选环境变量：

- `MCP_REGISTRY_PUBLIC_BASE_URL`：覆盖 packument 中 `dist.tarball` 的 origin。
  不设置时依次使用 `DEPLOY_PRIME_URL`、`URL`（Netlify 自动注入）。只有使用自定义
  域名且希望 tarball 固定走该域名时才需要设置。
- `MCP_REGISTRY_DATA`：registry 数据目录，默认 `/var/task/registry-data`。

## 部署后验证

```bash
pnpm verify:deploy https://<site>.netlify.app
```

脚本会检查：

- `/<scope>%2f<pkg>` 与 `/<scope>/<pkg>` 两种 packument 路径都返回 200；
- `dist.tarball` 的 origin 与站点一致；
- tarball `HEAD` 返回 200、`application/octet-stream`、非零 `content-length`；
- tarball 下载内容以 gzip magic（`1f 8b`）开头；
- 提示 `cache-control` 是否包含 `immutable`（缺失只告警）。

手动验证 npm 侧：

```bash
npm view @mcp-market/echo --registry=https://<site>.netlify.app/
```

## 已知限制

- **没有鉴权**：任何人可以读取 registry。不要在 packument 里放私有内容。
- **历史版本不跨部署保留**：`registry-data/` 不进 git，每次构建只包含当次生成的
  版本；`dist-tags.latest` 指向当次版本。
- **`%2f` 依赖 Netlify 透传**：npm 通常请求 `/@scope%2fname`。函数会先
  `decodeURIComponent` 再路由，因此两种写法都能处理；如果 Netlify 边缘层直接拒绝
  编码斜杠，`verify:deploy` 的第一个检查会失败。
- **函数冷启动**：packument 请求会触发函数；tarball 不走函数。
- **pstack 不在此部署**：需要单独运行 `node dist/node.mjs --pstack`，并把 client 的
  `PSTACK_SERVER_URL` 指向它。
