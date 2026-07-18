---
description: Claim files you are about to edit so other machines defer to you
argument-hint: <path> [<path> ...] [--note "why"]
allowed-tools: Bash(node:*)
---

Record a soft lock on these files so other Claude sessions on other machines will
defer instead of editing them concurrently.

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/connector.js" claim $ARGUMENTS`

Confirm what was claimed. If any file was **skipped** because it is locked by someone
else, tell the user and follow the project policy (defer / overwrite / ask). Claims are
released automatically once your version matches the shared branch again (reverted or
merged), or manually with `/git-connector:release`.
