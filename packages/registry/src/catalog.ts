/** Private build snapshot. Only toResponse() projects it onto the Registry wire. */
export interface Release {
  id: string;
  identifier: string;
  description: string;
  version: string;
  requiredEnv: string[];
  serviceUrlEnv?: string;
  publishedAt: string;
  updatedAt: string;
  isLatest: boolean;
  status: "active" | "deleted";
}

export const catalogFile = "registry.json";
export const official = "io.modelcontextprotocol.registry/official";
const namespace = "io.github.konghayao";

export function serverName(release: Release): string {
  return `${namespace}/${release.id}`;
}

export function publicBase(value: string): string {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Expected a public HTTP(S) registry base URL");
  }
  return url.href.replace(/\/+$/, "");
}

export function toResponse(release: Release, base: string) {
  const { id, identifier, version, status, publishedAt, updatedAt, isLatest } =
    release;
  const registryBaseUrl = `${base}/`;
  const environmentVariables = release.requiredEnv.map((name) => ({
    name,
    isRequired: true,
    ...(name === release.serviceUrlEnv
      ? {
          default: registryBaseUrl,
          description: "Base URL of the MCP skills service",
        }
      : {}),
  }));
  return {
    server: {
      $schema:
        "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
      name: serverName(release),
      title: Array.from(id).slice(0, 100).join(""),
      description: Array.from(release.description.trim() || id)
        .slice(0, 100)
        .join(""),
      version,
      repository: {
        url: "https://github.com/KonghaYao/open-mcp-market",
        source: "github",
        subfolder: `mcps/${id}`,
      },
      ...(status === "deleted"
        ? {}
        : {
            packages: [
              {
                registryType: "npm",
                registryBaseUrl,
                identifier,
                version,
                runtimeHint: "npx",
                transport: { type: "stdio" },
                environmentVariables,
              },
            ],
          }),
    },
    _meta: { [official]: { status, publishedAt, updatedAt, isLatest } },
  };
}

export type ServerResponse = ReturnType<typeof toResponse>;
