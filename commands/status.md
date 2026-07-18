---
description: Show current locks (yours and others) and the deferred queue
allowed-tools: Bash(node:*)
---

Show the current coordination state for this repo.

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/connector.js" status`

Summarise for the user: what they hold, what others hold (flag anything they want to work
on that is BUSY), and any deferred items that are now ready to resume.
