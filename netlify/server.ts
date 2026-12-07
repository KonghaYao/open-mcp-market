import { createNetlifyRegistryHandler } from "./registry-handler.js";
import { handlePstack } from "./pstack.js";
import { createDispatcher } from "./dispatch.js";

const handler = createDispatcher({
  registry: createNetlifyRegistryHandler(),
  pstack: handlePstack,
});

export default handler;

// Tarballs are also copied to the publish directory. Let the CDN serve them
// before invoking the function; packuments and npm protocol routes still hit
// the function. pstack routes are dispatched inside the same function because
// Netlify rejects overlapping function paths.
export const config = {
  path: "/*",
  preferStatic: true,
};
