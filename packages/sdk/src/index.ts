import type { z } from "zod";
import type { SkillSource } from "./skills.js";

export type {
  SkillEntry,
  SkillFileContent,
  SkillManifest,
  SkillManifestFile,
  SkillManifestSkill,
  SkillManifestSource,
  SkillResourceRef,
  SkillSource,
} from "./skills.js";

/** A content block returned by a tool handler. Kept structurally compatible with the MCP SDK. */
export interface ToolContent {
  type: string;
  [key: string]: unknown;
}

/** The subset of an MCP tool result this platform relies on. */
export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
  [key: string]: unknown;
}

/**
 * Context passed through to a tool handler.
 *
 * `env` is a copy of the environment of the local stdio process. Values flow
 * only from the host into the handler; nothing is sent back to the registry.
 */
export interface ToolContext {
  /** Environment variables of the process that started this MCP. */
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
}

export interface ToolDefinition<
  TSchema extends z.ZodType = z.ZodType,
  TResult extends ToolResult = ToolResult,
> {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: TSchema;
  readonly handler: (
    input: z.output<TSchema>,
    context: ToolContext,
  ) => TResult | Promise<TResult>;
}

/** Erased tool type used when a collection holds tools with different schemas. */
export type AnyToolDefinition = ToolDefinition<any, ToolResult>;

/**
 * Placeholder for the future resources surface. The phase-1 shell only
 * implements tools; resources are stored in the definition but never registered.
 */
export interface ResourceDefinition {
  readonly name: string;
  readonly description?: string;
  readonly uri?: string;
  readonly handler?: (...args: unknown[]) => unknown;
}

export interface McpDefinition {
  readonly name: string;
  readonly description?: string;
  readonly tools: readonly AnyToolDefinition[];
  readonly resources?: readonly ResourceDefinition[];
  /**
   * Serves skills through the official MCP Skills extension (SEP-2640). The
   * shell wires this source into `@modelcontextprotocol/server/ext/skills`;
   * the protocol methods are owned by that extension, never by this package.
   */
  readonly skills?: SkillSource;
  /** URI prefix every skill URI starts with. Default `skill://`. */
  readonly skillsBaseUri?: string;
  /**
   * The skills source is a remote service. The compiler skips build-time
   * `skills.list()` for these packages; the deployment serves the live
   * catalog instead.
   */
  readonly skillsRemote?: boolean;
  /** Environment variable names that must be present before the MCP starts. */
  readonly requiredEnv?: readonly string[];
  /** A required URL whose public default is the origin serving this package. */
  readonly serviceUrlEnv?: string;
}

export interface ToolManifest {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface McpManifest {
  id: string;
  packageName: string;
  version: string;
  description?: string;
  tools: ToolManifest[];
  requiredEnv: string[];
}

/**
 * Declares a tool. The generic gives handlers the output type of the schema.
 */
export function defineTool<TSchema extends z.ZodType>(
  definition: ToolDefinition<TSchema>,
): ToolDefinition<TSchema> {
  return definition;
}

/**
 * Declares an MCP and applies the lightweight runtime checks the platform
 * promises. Schema conversion belongs to the compiler, not to this function.
 */
export function defineMcp(definition: McpDefinition): McpDefinition {
  if (!definition || typeof definition !== "object") {
    throw new Error("@mcp-market/sdk: MCP definition must be an object");
  }

  if (typeof definition.name !== "string" || definition.name.trim() === "") {
    throw new Error("@mcp-market/sdk: MCP name must be a non-empty string");
  }

  if (!Array.isArray(definition.tools)) {
    throw new Error(
      `@mcp-market/sdk: MCP "${definition.name}" tools must be an array`,
    );
  }
  if (definition.tools.length === 0 && definition.skills === undefined) {
    throw new Error(
      `@mcp-market/sdk: MCP "${definition.name}" must declare at least one tool or a skills source`,
    );
  }

  const names = new Set<string>();
  for (const [index, tool] of definition.tools.entries()) {
    if (!tool || typeof tool !== "object") {
      throw new Error(
        `@mcp-market/sdk: MCP "${definition.name}" tool #${index} must be an object`,
      );
    }
    if (typeof tool.name !== "string" || tool.name.trim() === "") {
      throw new Error(
        `@mcp-market/sdk: MCP "${definition.name}" tool #${index} must have a non-empty name`,
      );
    }
    if (names.has(tool.name)) {
      throw new Error(
        `@mcp-market/sdk: MCP "${definition.name}" has duplicate tool name "${tool.name}"`,
      );
    }
    names.add(tool.name);
    if (typeof tool.handler !== "function") {
      throw new Error(
        `@mcp-market/sdk: MCP "${definition.name}" tool "${tool.name}" must have a handler function`,
      );
    }
    if (tool.inputSchema === undefined || tool.inputSchema === null) {
      throw new Error(
        `@mcp-market/sdk: MCP "${definition.name}" tool "${tool.name}" must have an inputSchema`,
      );
    }
  }

  if (definition.requiredEnv !== undefined) {
    if (
      !Array.isArray(definition.requiredEnv) ||
      definition.requiredEnv.some(
        (name) => typeof name !== "string" || name.trim() === "",
      )
    ) {
      throw new Error(
        `@mcp-market/sdk: MCP "${definition.name}" requiredEnv must be an array of non-empty strings`,
      );
    }
  }

  if (definition.serviceUrlEnv !== undefined && !definition.requiredEnv?.includes(definition.serviceUrlEnv)) {
    throw new Error(`@mcp-market/sdk: MCP "${definition.name}" serviceUrlEnv must be a required environment variable`);
  }
  const skills: unknown = definition.skills;
  if (skills !== undefined) {
    const source = skills as Partial<SkillSource> | null;
    if (
      !source ||
      typeof source !== "object" ||
      typeof source.list !== "function" ||
      typeof source.get !== "function" ||
      typeof source.read !== "function"
    ) {
      throw new Error(
        `@mcp-market/sdk: MCP "${definition.name}" skills must provide list/get/read functions`,
      );
    }
  }

  if (definition.skillsBaseUri !== undefined) {
    if (
      typeof definition.skillsBaseUri !== "string" ||
      !/^[a-z][a-z0-9+.-]*:\/\//i.test(definition.skillsBaseUri)
    ) {
      throw new Error(
        `@mcp-market/sdk: MCP "${definition.name}" skillsBaseUri must be a "scheme://" URI`,
      );
    }
  }

  if (
    definition.skillsRemote !== undefined &&
    typeof definition.skillsRemote !== "boolean"
  ) {
    throw new Error(
      `@mcp-market/sdk: MCP "${definition.name}" skillsRemote must be a boolean`,
    );
  }

  return definition;
}
