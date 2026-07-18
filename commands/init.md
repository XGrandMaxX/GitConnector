---
description: Initialise git-connector in this repo (config, sync branch, project rules)
argument-hint: "[--policy defer|overwrite|ask] [--branch main] [--remote origin]"
allowed-tools: Bash(node:*)
---

Initialise cross-machine file coordination for this repository.

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/connector.js" init $ARGUMENTS`

Summarise the result for the user in their language. Explain briefly:
- files they plan to edit will be **claimed** so other machines defer instead of colliding;
- if a file is locked by someone else, the configured **policy** decides what happens
  (defer / overwrite / ask);
- shared **project rules** now live on the `claude-connector` branch and are shown at the
  start of every session;
- they should run `/git-connector:sync` (or just keep working — the Stop hook pushes
  automatically) so other machines see the registry.
