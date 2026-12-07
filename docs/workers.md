# Workers + R2 存储接入

本文只描述如何把现有 registry handler 接到 Cloudflare Workers + R2。当前仓库没有 Workers 入口、Wrangler 配置或 R2 实现，这些都不在阶段 1-4 范围内。

## 为什么可以复用 handler

`createRegistryHandler()` 只依赖：

- Web `Request` / `Response`
- `URL`、`TextEncoder`、`JSON`
- `RegistryStorage` 接口

它不读文件系统、不引用 `node:http`、不依赖进程内状态。`packages/registry/src/fs.ts` 是 Node 默认部署的存储实现，不应被 Workers bundle 引入。

## 需要实现的读取操作

R2 版本只需实现同一个 `RegistryStorage`：

| 接口 | R2 操作 | 说明 |
| --- | --- | --- |
| `getCatalog()` | `bucket.get("registry.json")` | 读取服务版本快照，缺失时目录返回 503 |
| `getPackument(id)` | `bucket.get("packuments/<id>.json")` | 取不到返回 `null`；用 `arrayBuffer()` 转 `Uint8Array` |
| `getTarball(id, filename)` | `bucket.head("tarballs/<id>/<filename>")` | 取 `size`；`null` 表示 404 |
| `open()` | `bucket.get("tarballs/<id>/<filename>")` | 取 `body`（`ReadableStream`）；`null` 说明对象在 head 与 get 之间消失 |

注意：

- `head` 只用于 HEAD 请求和 `Content-Length`，不能提供 body。
- `getTarball()` 的 `open()` 应该每次重新 `get`，不要把单次 R2 body 缓存成全局状态；body 只能消费一次。
- 路径安全仍由 handler 负责（一次 decode、拒绝二次编码/`..`/反斜杠、id 与 filename 规则）。R2 没有目录穿越，但不要把用户输入直接拼成前缀之外的 key。
- 缺失的 npm 资源返回 `null` 而不是抛异常，才能让 handler 输出标准 404。

## 对象布局

与本地 `registry-data/` 一一对应：

```text
registry.json
packuments/<id>.json
tarballs/<id>/<id>-<version>.tgz
```

构建流水线写 R2 的顺序：

1. 先 `put` tarball；
2. 再 `put` packument。
3. 最后发布 `registry.json`。

R2 单对象写入是原子的；两步之间如果失败，只会留下一个没有被 packument 引用的 tarball，不会出现“latest 指向不存在 tarball”的状态。相同输入可复用相同版本的 tarball。

## Worker 入口

Worker 的 `fetch(request)` 直接调用 `createRegistryHandler({ storage, publicBaseUrl })`，不需要 Node 适配器。

- `storage`：上面的 R2 实现。
- `publicBaseUrl`：建议显式设为对外域名（例如内部 npm 域名或自定义域）。否则 handler 用当前 `Request` 的 origin 重写 `dist.tarball`；经代理改写 Host 时可能生成错误 URL。
- handler 返回的 `Response` 可以直接返回给 Workers。

不要把这个 Worker 和 MCP 执行混在一起：registry 只负责下载包，MCP 的 stdio 进程仍在用户本机运行。

## 响应头与缓存

handler 已给出：

- packument：`application/json; charset=utf-8`、`Cache-Control: no-cache`
- tarball：`application/octet-stream`、`Content-Length`、`Cache-Control: public, max-age=31536000, immutable`

如果前面再加 CDN：

- 不要缓存 packument 的旧 `latest`；按 `no-cache` 配置。
- tarball 文件名带版本，可安全长缓存。
- 不要改写 `Content-Length` 或把 HEAD 变成带 body 的 GET。

## 认证边界

阶段 1-4 没有认证，接 R2 后也不会自动获得认证：

- 不要把 bucket 设为公开可列；只通过 Worker 的精确 key 读取。
- Worker 路由仍只暴露 packument、tarball、ping、audit 和根路径。
- 若需要企业内部访问控制，放在 Cloudflare Access、私有网络或 API gateway；不要在 handler 里临时塞 token 校验，除非重新设计认证契约。
- R2 凭证只存在于部署环境；运行时使用 binding，不把 access key 写进 Worker 变量或仓库。

## 写入方式

构建发生在本机或 CI，不在 Worker 里：

- 本地产出 `registry-data/`；
- CI 用 R2 上传工具逐对象写入；
- 或者构建 job 调用内部发布脚本（当前不存在）。

Worker 不需要 `PUT` 端点，也不应接受上传。否则就违反了“没有发布动作、没有认证”的边界。

## 验证建议

1. 用内存 `RegistryStorage` 跑现有 handler 单测，确认 Web 标准路径未退化。
2. 部署前用 `wrangler dev` 指向测试 bucket，执行 `GET/HEAD` packument 与 tarball。
3. 用临时 `.npmrc` 指向 Worker URL，重复现有 E2E：`npx -y @mcp-market/echo@latest` 与断网后的已安装 bin。
4. 检查 `dist.tarball` 是 `publicBaseUrl` 的绝对 URL，而不是 `workers.dev` 内部地址。

## 已知限制

- 没有 Range 请求；npm 安装路径不需要。
- 没有审计服务；audit 端点返回空对象。
- 没有版本删除、回滚、灰度。
- R2 的强一致读取满足“构建后立即可安装”；如果前面加 CDN，packument 的 `no-cache` 必须保留。
