# Source

The Langfuse Agent Skill served by this MCP comes from:

- Repository: https://github.com/KonghaYao/peri
- Path: `.claude/skills/`
- Ref: `main`
- Locked preview commit: `296da77414220b5ba54b787755608befff8cc830`
- License: Apache-2.0

Only the `langfuse` skill is exposed. The cache server filters the upstream
snapshot to the configured allowlist; other skills in `.claude/skills/` are
not published by this market.

This repository does **not** vendor the skill files. `mcps/peri-skills` is a
thin sync client: it reads the manifest and blobs from the shared skills cache
at `/-/peri/*`. The public origin is baked in at build time; no URL
environment variable is read at runtime. The cache server tracks the upstream
repository and refreshes its snapshot; the locked commit above records the
revision used for preview verification, not a bundled copy.

Upstream content changes are picked up by the server, not by editing this
package.
