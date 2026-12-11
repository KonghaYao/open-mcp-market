/**
 * Pure dispatch used by the Netlify function entry. Kept separate from the
 * concrete handlers so it can be tested without Netlify Blobs or a registry
 * data directory.
 */
export interface NetlifyHandlers {
  registry(request: Request, context: unknown): Promise<Response>;
  pstack(request: Request): Promise<Response>;
  openspec(request: Request): Promise<Response>;
  blender(request: Request): Promise<Response>;
  peri(request: Request): Promise<Response>;
}

export function createDispatcher(handlers: NetlifyHandlers) {
  return async (request: Request, context: unknown): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === "/-/pstack" || pathname.startsWith("/-/pstack/")) {
      return await handlers.pstack(request);
    }
    if (pathname === "/-/openspec" || pathname.startsWith("/-/openspec/")) {
      return await handlers.openspec(request);
    }
    if (pathname === "/-/blender" || pathname.startsWith("/-/blender/")) {
      return await handlers.blender(request);
    }
    if (pathname === "/-/peri" || pathname.startsWith("/-/peri/")) {
      return await handlers.peri(request);
    }
    return await handlers.registry(request, context);
  };
}
