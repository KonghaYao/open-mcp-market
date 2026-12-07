# Source

The OpenSpec Agent Skills served by this MCP come from:

- Repository: https://github.com/Fission-AI/OpenSpec
- Path: `skills/`
- Ref: `main`
- Locked preview commit: `2826b8889e5223a9a8095d4428b60b56597e1020`
- License: MIT

This repository does **not** vendor the skill files. `mcps/openspec` is a thin
sync client: it reads the manifest and blobs from the shared skills cache at
`/-/openspec/*`, configured through `OPENSPEC_SERVER_URL`. The cache server
tracks the upstream repository and refreshes its snapshot; the locked commit
above records the revision used for preview verification, not a bundled copy.

Upstream content changes are picked up by the server, not by editing this
package.
