---
description: View or append to the shared, synced project rules
argument-hint: "[append <text>]"
allowed-tools: Bash(node:*)
---

Manage the shared project-rules section (stored on the `claude-connector` branch and shown
to every machine at session start).

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/connector.js" rules $ARGUMENTS`

- With no argument this prints the current rules — summarise or quote them for the user.
- With `append <text>` it adds a line/block and queues it for sync — confirm what was added.

If the user asked you to **edit or restructure** the rules (not just append): take the current
rules shown above, produce the full revised document, write it to a temp file, and apply it with
`node "${CLAUDE_PLUGIN_ROOT}/scripts/connector.js" rules set --file <that-temp-file>`. Confirm the
change with the user before applying if it removes or rewrites existing rules.
