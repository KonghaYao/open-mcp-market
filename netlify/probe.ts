import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

/**
 * Temporary production diagnostic: reads the deployed registry bundle as text
 * (without importing it) and reports what is actually on disk.
 */
export default async function probe(): Promise<Response> {
  const file = new URL("./registry.mjs", import.meta.url);
  const info: Record<string, unknown> = { file: file.pathname };
  try {
    const text = await readFile(file, "utf8");
    info.size = text.length;
    info.sha256 = createHash("sha256").update(text).digest("hex");
    info.head = text.slice(0, 800);
    info.tail = text.slice(-300);
    info.hasRegistryPackage = text.includes("@mcp-market/registry");
    info.exportStatements = text.match(/export \{[^}]*\}/g)?.slice(-3) ?? [];
  } catch (error) {
    info.readError = error instanceof Error ? error.message : String(error);
  }
  return Response.json(info);
}
