import { createNetlifyRegistryHandler } from "./registry-handler.js";
import { handleOpenspec, handlePstack } from "./pstack.js";
import { createDispatcher } from "./dispatch.js";

const handler = createDispatcher({
  registry: createNetlifyRegistryHandler(),
  pstack: handlePstack,
  openspec: handleOpenspec,
});

export default handler;

// Netlify's bootstrap prefers a callable `fetch` export when the module
// namespace is passed through, so expose the same handler under both names.
export const fetch = handler;

// Tarballs are also copied to the publish directory. Let the CDN serve them
// before invoking the function; packuments and npm protocol routes still hit
// the function. pstack routes are dispatched inside the same function because
// Netlify rejects overlapping function paths.
export const config = {
  path: "/*",
  preferStatic: true,
};
