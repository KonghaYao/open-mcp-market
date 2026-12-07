import { defineMcp } from "@mcp-market/sdk";
import { createRemoteSkillSource } from "@mcp-market/sdk/client";
import { createFileSkillCache } from "@mcp-market/sdk/node-cache";
import type { SkillSource } from "@mcp-market/sdk/skills";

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
  const serverUrl = process.env.PSTACK_SERVER_URL;
  if (!serverUrl) {
    throw new Error("PSTACK_SERVER_URL is required");
  }
  source = createRemoteSkillSource({
    baseUrl: serverUrl,
    cache: createFileSkillCache({
      namespace: "pstack-skills",
      envVar: "PSTACK_CACHE_DIR",
    }),
    revalidateMs: parseRevalidateMs(process.env.PSTACK_REVALIDATE_MS),
  });
  return source;
}

/**
 * The npm package is only a sync client. Skills live on the pstack server,
 * which owns the GitHub cache; this process keeps an immutable local blob
 * cache and revalidates the manifest with If-None-Match.
 */
const skills: SkillSource = {
  list: (params, context) => getSource().list(params, context),
  get: (uri, context) => getSource().get(uri, context),
  read: (uri, context) => getSource().read(uri, context),
};

export default defineMcp({
  name: "pstack-skills",
  description:
    "pstack Agent Skills（MIT，Lauren Tan，源自 cursor/plugins）：通过官方 MCP Skills 扩展提供，内容由 pstack server 同步。",
  skills,
  tools: [],
  serviceUrlEnv: "PSTACK_SERVER_URL",
  requiredEnv: ["PSTACK_SERVER_URL"],
});
