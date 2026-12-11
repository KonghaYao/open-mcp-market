# Peri MCP Market · Registry API

Peri 只需配置部署基址。客户端将 `/v0.1` 追加到基址后即可发现服务。服务只收录仓库 `mcps/<id>/src/index.ts` 中定义并成功构建的 MCP。市场目录匿名可读，发布随构建完成。运行本服务不会同步外部 Registry，也不会把条目发布到公共目录。

实现以 [Generic Registry API](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/api/generic-registry-api.md)、[OpenAPI](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/api/openapi.yaml) 和 [server.json Schema](https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json) 为准。范围为 v0.1 的三个读取端点。没有远程发布、编辑、审核或登录接口。

## 请求

| GET 路径 | 返回 |
|---|---|
| `/v0.1/servers` | `servers[]` 与 `metadata`。默认包含所有可见版本 |
| `/v0.1/servers/{serverName}/versions` | 同形版本列表，按首次发布时刻降序 |
| `/v0.1/servers/{serverName}/versions/{version}` | 单个 `server` 和外层 `_meta`。可用 `latest` 选择当前版本 |

服务标识固定为 `io.github.konghayao/<id>`，与站点域名分离。这是本目录的命名约定，不代表条目已在公共 Registry 登记。整个名称作为一个 URL 路径段编码。例如 `io.github.konghayao%2Fopenspec`。同样编码版本，含加号时使用 `%2B`。兼容网关提前解开的名称斜线。

| 查询字段 | 行为 |
|---|---|
| `version` | 列表接受 `latest` 或精确值。默认按完整名称、版本字符串依次升序，禁止将第一行当最新版本 |
| `search` | 对完整名称做大小写不敏感的子串搜索。非空查询去除两端空白后至少三个 Unicode 字符 |
| `limit` / `cursor` | 每页 1 至 100，默认 30。`metadata.count` 是本页条数。原样传回 `metadata.nextCursor` 并保留过滤条件，末页省略游标 |
| `updated_since` | 列表返回晚于给定 RFC 3339 时间的记录，包含可用的删除记录 |
| `include_deleted` | 三个端点均支持。默认隐藏已删除记录。被移除的旧记录不再提供安装包声明 |

目录支持 HEAD 和浏览器匿名跨域读取。未知名称或版本返回 404，非法查询返回 422，非法路径编码返回 400，已知只读路径上的写方法返回 405。未生成目录时返回 503。空搜索结果返回 200 和空数组。

## 安装链路

```bash
BASE=http://127.0.0.1:4321
curl -fsS "$BASE/v0.1/servers?version=latest&limit=1"
curl -fsS "$BASE/v0.1/servers?search=openspec&version=latest"
curl -fsS "$BASE/v0.1/servers/io.github.konghayao%2Fopenspec/versions"
curl -fsS "$BASE/v0.1/servers/io.github.konghayao%2Fopenspec/versions/latest"
```

1. 客户端读取 `server.name`、`server.version` 和 `_meta["io.modelcontextprotocol.registry/official"]` 中的 `status`、`isLatest`、时间戳。展示和安装时检查状态。
2. 每个可安装版本都提供一个 `packages[]` 条目。`registryType=npm`，`transport.type=stdio`，`runtimeHint=npx`。目前仓库的五个 MCP 均通过 stdio 运行。技能缓存使用 HTTP，但这些地址不是 Streamable HTTP MCP 端点。
3. `registryBaseUrl` 指向本部署提供的 npm 包源。把 `--@mcp-market:registry=<registryBaseUrl>` 放在包规格前，包规格由 `identifier`、`@` 和精确 `version` 组成。这样调用只改变该 scope 的下载来源。禁止把目录路径 `/v0.1` 拼入 npm 源。
4. `requiredEnv` 映射为标准 `environmentVariables`。内置的四个技能客户端不声明 URL 环境变量：部署基址在构建期写入 bundle，条目的 `environmentVariables` 为空。SDK 的 `serviceUrlEnv` 仍可供需要由 Registry 公布默认值的包使用；调用方需将默认值或用户提供值传给子进程。
5. 对外接口无需任何 Peri 私有字段。客户端自行保存安装来源，决定何时手动更新。

| 内部定义 | npm 标识 | 必填环境 |
|---|---|---|
| echo | `@mcp-market/echo` | 无 |
| openspec | `@mcp-market/openspec` | 无（服务基址构建期内置） |
| pstack-skills | `@mcp-market/pstack-skills` | 无（服务基址构建期内置） |
| blender-skills | `@mcp-market/blender-skills` | 无（服务基址构建期内置） |
| peri-skills | `@mcp-market/peri-skills` | 无（服务基址构建期内置） |

## 路由迁移

| 原用途 | 当前入口 |
|---|---|
| 静态 `/market.json` | 已移除，返回 404。网页、Peri、部署验证共用 `/v0.1/servers?version=latest` 并跟随游标 |
| Node 根路径服务信息 | 307 跳转到标准列表 |
| Netlify 根页面 | 保留 HTML 和技能预览。工具摘要、展示链接按包和精确版本嵌入 HTML，不参与目录发现或安装 |
| npm 客户端 | 保留 scoped packument、压缩包下载、ping 和原有 audit 兼容响应 |
| pstack、OpenSpec、Blender 与 Peri | 保留 manifest、按摘要读取 blob、健康检查及受保护的刷新路径。它们服务于技能同步 |

## 版本、迁移与运维

构建器先打包，最后原子替换内部 `registry-data/registry.json`。Node 与 Netlify 复用同一处理器。公开响应按白名单生成。目录不返回运行时密钥、工具实现或整个内部清单。

版本形如 `0.<整数>.<整数>`。构建器从待发布文件和元数据计算 SHA-256，将前 96 位分为两个可精确表示的整数。版本用于相等判断，顺序由当前构建选定的 `latest` 和发布时间表达。相同输入重复构建保留版本，内容变化才切换。工具链变化若改变包字节也可能改变版本。已存在版本的压缩包完整性冲突会中止构建。

- 升级时先完整执行 `pnpm build:registry`。历史 npm 包保持原下载路径。旧构建缺少逐版依赖快照，目录不会用今天的环境声明冒充旧版本。
- 保留 `registry-data` 的部署可提供仍有包文件的历史记录和下架标记。过滤构建保留其他已构建的内部条目。完整构建应在独立输出目录完成，再切换部署，避免并发写同一目录。
- 干净构建只保证当前版本，时间戳反映该快照的生成时间。需要跨部署持续提供旧版本或增量同步时，须持久保留上次的目录与包产物。相同内容可复现精确版本，已移除的包仍可能无法重新下载。
- 生产建议显式设置 `MCP_REGISTRY_PUBLIC_BASE_URL` 为稳定 HTTPS 基址。该值统一用于 npm 源、tarball，并在构建期写入四个技能客户端的 bundle。反向代理须校验 Host，保留编码路径，挂载子路径时先剥离对应前缀。不要把复用的预览站点域名写入生产配置。
- Node 上启动 `node dist/node.mjs --pstack --openspec --blender --peri` 才能同时提供四个技能源。Netlify 默认挂载四者。peri 源只同步 `KonghaYao/peri` 的 `langfuse`。不要把需要保密的包或文件放进匿名市场。

## 验证

```bash
pnpm install --frozen-lockfile
pnpm verify
pnpm build:netlify
pnpm verify:deploy https://market.example.org
```

部署验证从远端目录发现包，逐页核对搜索、历史、最新、精确版本、旧路径下线、npm 两种路径和 tarball，再检查技能与网页。纯 Node 可加 `--no-market` 跳过 HTML 检查。没有启用技能路由时可另加 `--no-pstack --no-openspec --no-blender --no-peri` 做目录联调。正式验收需对实际部署执行适用的完整检查。
