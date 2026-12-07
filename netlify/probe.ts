/**
 * Temporary production diagnostic: imports the deployed registry bundle and
 * reports its exports. Remove once the function invocation regression is
 * understood.
 */
export default async function probe(): Promise<Response> {
  const specifier = "./" + "registry" + ".mjs";
  try {
    const mod = (await import(specifier)) as Record<string, unknown>;
    return Response.json({
      keys: Object.keys(mod),
      default: typeof mod.default,
      handler: typeof mod.handler,
      fetch: typeof mod.fetch,
      config: mod.config ?? null,
    });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
