---
description: View or change git-connector settings (policy, integration branch, owner, ...)
argument-hint: "get [key] | set <key> <value>"
allowed-tools: Bash(node:*)
---

View or change this machine's git-connector configuration.

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/connector.js" config $ARGUMENTS`

Common keys:
- `policy` — `defer` (block & queue), `overwrite` (edit anyway), or `ask` (confirm with user).
- `integrationBranch` — the branch everyone merges into (default `main`); decides when a file
  counts as "merged" and its lock auto-releases.
- `owner` — your identity shown to other machines.
- `autoClaimOnEdit` — `true`/`false`; auto-claim files the first time you edit them.
- `enabled` — `false` disables all hooks.

Confirm the change (or report the current values) for the user.
