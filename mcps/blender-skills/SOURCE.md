# Source

The Blender Agent Skills served by this MCP come from:

- Repository: https://github.com/EL4CTEO/blender-skills
- Path: `skills/`
- Ref: `main`
- Locked preview commit: `9e2c3aa216bafc7561287b1dcd3a40a09e69f508`
- License: MIT

This repository does **not** vendor the skill files. `mcps/blender-skills` is a
thin sync client: it reads the manifest and blobs from the shared skills cache
at `/-/blender/*`. The public origin is baked in at build time; no URL
environment variable is read at runtime. The cache server tracks the upstream
repository and refreshes its snapshot; the locked commit above records the
revision used for preview verification, not a bundled copy.

Upstream content changes are picked up by the server, not by editing this
package.
