import { refreshPstack } from "./pstack.js";

/**
 * Netlify scheduled function: keeps the GitHub cache fresh. A not-modified
 * upstream short-circuits after the commit API check, so most runs do not
 * download the archive.
 */
export default async function refresh(): Promise<Response> {
  const result = await refreshPstack();
  return new Response(JSON.stringify(result), {
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// The cron expression lives in netlify.toml ([functions."pstack-refresh"]).
