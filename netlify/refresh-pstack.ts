import {
  recordRefreshStatus,
  refreshPstack,
  type PstackRefreshStatus,
} from "./pstack.js";

async function record(status: PstackRefreshStatus): Promise<void> {
  try {
    await recordRefreshStatus(status);
  } catch (error) {
    console.error("failed to record pstack refresh status", error);
  }
}

/**
 * Netlify scheduled function: keeps the GitHub cache fresh. A not-modified
 * upstream short-circuits after the commit API check, so most runs do not
 * download the archive.
 */
export default async function refresh(): Promise<Response> {
  const startedAt = new Date().toISOString();
  // Record the start before refreshing so a 30 second timeout is observable.
  await record({ stage: "start", startedAt });

  try {
    const result = await refreshPstack();
    await record({
      stage: "done",
      startedAt,
      finishedAt: new Date().toISOString(),
      result,
    });
    return new Response(JSON.stringify(result), {
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  } catch (error) {
    await record({
      stage: "error",
      startedAt,
      finishedAt: new Date().toISOString(),
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// The cron expression lives in netlify.toml ([functions."pstack-refresh"]).
