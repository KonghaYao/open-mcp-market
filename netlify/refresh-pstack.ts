import type { RefreshResult } from "@mcp-market/pstack-server";
import {
  blenderRuntime,
  openspecRuntime,
  periRuntime,
  pstackRuntime,
  type RefreshStatus,
  type SkillRuntime,
} from "./pstack.js";

async function record(
  runtime: SkillRuntime,
  status: RefreshStatus,
): Promise<void> {
  try {
    await runtime.recordRefreshStatus(status);
  } catch (error) {
    console.error(
      `failed to record ${runtime.label} refresh status`,
      error,
    );
  }
}

/**
 * Netlify scheduled function: keeps the GitHub caches fresh. A not-modified
 * upstream short-circuits after the commit API check, so most runs do not
 * download the archive. Each source is attempted even if another fails; the
 * function only throws after all attempts so Netlify still reports failure.
 */
export default async function refresh(): Promise<Response> {
  const startedAt = new Date().toISOString();
  const results: {
    pstack?: RefreshResult;
    openspec?: RefreshResult;
    blender?: RefreshResult;
    peri?: RefreshResult;
  } = {};
  const failures: string[] = [];

  const runtimes = [
    { key: "pstack", runtime: pstackRuntime },
    { key: "openspec", runtime: openspecRuntime },
    { key: "blender", runtime: blenderRuntime },
    { key: "peri", runtime: periRuntime },
  ] as const;

  for (const { key, runtime } of runtimes) {
    // Record the start before refreshing so a 30 second timeout is observable.
    await record(runtime, { stage: "start", startedAt });

    try {
      const result = await runtime.refresh();
      results[key] = result;
      await record(runtime, {
        stage: "done",
        startedAt,
        finishedAt: new Date().toISOString(),
        result,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${runtime.label}: ${message}`);
      await record(runtime, {
        stage: "error",
        startedAt,
        finishedAt: new Date().toISOString(),
        error: message,
      });
    }
  }

  if (failures.length > 0) {
    throw new Error(`scheduled skills refresh failed: ${failures.join("; ")}`);
  }

  return new Response(
    JSON.stringify({
      pstack: results.pstack,
      openspec: results.openspec,
      blender: results.blender,
      peri: results.peri,
    }),
    { headers: { "content-type": "application/json; charset=utf-8" } },
  );
}

// The cron expression lives in netlify.toml ([functions."pstack-refresh"]).
