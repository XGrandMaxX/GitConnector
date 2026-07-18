---
description: Fetch the registry, auto-release freed/merged locks, and push updates
allowed-tools: Bash(node:*)
---

Synchronise the shared lock registry with the remote.

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/connector.js" sync`

Report what changed: which of your locks were freed (because your files were reverted or
merged), and whether the push succeeded. If any deferred items became ready, mention them.
