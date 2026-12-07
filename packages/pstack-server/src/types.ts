import type { SkillManifest } from "@mcp-market/sdk/skills";

/** The upstream repository and subtree a pstack server mirrors. */
export interface PstackSource {
  repo: string;
  ref: string;
  path: string;
  license: string;
}

export type RefResolution =
  | { notModified: true; etag?: string }
  | { notModified?: false; commit: string; etag?: string };

export interface BuiltSnapshot {
  manifest: SkillManifest;
  /** `sha256:<hex>` -> raw file bytes. */
  blobs: Map<string, Uint8Array>;
}

/**
 * The only upstream boundary the cache/refresh service depends on. Tests can
 * provide snapshots without a network or archive parsing.
 */
export interface SkillUpstream {
  resolveRef(ref: string, etag?: string): Promise<RefResolution>;
  buildSnapshot(commit: string): Promise<BuiltSnapshot>;
}
