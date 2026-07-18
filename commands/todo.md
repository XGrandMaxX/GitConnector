---
description: Show deferred work; re-check whether blocked files are now free
argument-hint: "[--recheck]"
allowed-tools: Bash(node:*)
---

Show files that were deferred because they were locked, and whether they can now be resumed.

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/connector.js" todo --recheck $ARGUMENTS`

For every item marked **ready**, offer to do the originally intended work now (the files are
free/merged). For items still **waiting**, tell the user who holds them. Ask before making
edits.
