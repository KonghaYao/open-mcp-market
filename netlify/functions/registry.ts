import { createNetlifyRegistryHandler } from "../registry-handler.js";

const handler = createNetlifyRegistryHandler();

export default handler;

// Tarballs are also copied to the publish directory. Let the CDN serve them
// before invoking the function; packuments and npm protocol routes still hit
// the function.
export const config = {
  path: "/*",
  preferStatic: true,
};
