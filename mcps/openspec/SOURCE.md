# Source

The OpenSpec Agent Skills served by this MCP come from:

- Repository: https://github.com/Fission-AI/OpenSpec
- Path: `skills/`
- Ref: `main`
- Locked preview commit: `7413e4142d8e1639f03dd718f654b771cc2b874d`
- License: MIT

This repository does **not** vendor the skill files. `mcps/openspec` is a thin
sync client: it reads the manifest and blobs from the shared skills cache at
`/-/openspec/*`. The public origin is baked in at build time; no URL
environment variable is read at runtime. The cache server tracks the upstream
repository and refreshes its snapshot; the locked commit above records the
revision used for preview verification, not a bundled copy.

Upstream content changes are picked up by the server, not by editing this
package.
