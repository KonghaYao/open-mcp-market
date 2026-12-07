import { defineMcp } from "@mcp-market/sdk";
import { createRemoteSkillSource } from "@mcp-market/sdk/client";
import { createFileSkillCache } from "@mcp-market/sdk/node-cache";
import type { SkillSource } from "@mcp-market/sdk/skills";

/** Injected by the compiler; the origin this package was built for. */
declare const __MCP_MARKET_SERVICE_URL__: string;

/**
 * Revalidate on every operation by default: the manifest request is a cheap
 * conditional GET, and a 304 keeps the previously synced manifest.
 */
function parseRevalidateMs(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

let source: SkillSource | undefined;

function getSource(): SkillSource {
  if (source) return source;
  source = createRemoteSkillSource({
    baseUrl: __MCP_MARKET_SERVICE_URL__,
    routeBase: "/-/blender",
    cache: createFileSkillCache({
      namespace: "blender-skills",
      envVar: "BLENDER_CACHE_DIR",
    }),
    revalidateMs: parseRevalidateMs(process.env.BLENDER_REVALIDATE_MS),
  });
  return source;
}

/**
 * The npm package is only a sync client. Blender skills live on the skills
 * cache server, which tracks the upstream GitHub repository; this process
 * keeps an immutable local blob cache and revalidates the manifest with
 * If-None-Match.
 */
const skills: SkillSource = {
  list: (params, context) => getSource().list(params, context),
  get: (uri, context) => getSource().get(uri, context),
  read: (uri, context) => getSource().read(uri, context),
};

export default defineMcp({
  name: "blender-skills",
  description:
    "Blender Agent Skills（MIT，源自 EL4CTEO/blender-skills）：通过官方 MCP Skills 扩展提供，内容由技能缓存服务同步，MCP 客户端负责本地缓存。",
  skills,
  skillsRemote: true,
  tools: [],
});
