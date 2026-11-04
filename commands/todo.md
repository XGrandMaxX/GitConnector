---
description: Show deferred work; re-check whether blocked files are now free
argument-hint: "[--recheck] [--retry <path>]"
allowed-tools: Bash(node:*)
---

Show files that were deferred because they were locked, and whether they can now be resumed.
Automatic waits expire after ten minutes. Skip expired files for the current task.
Only when the user explicitly starts a new attempt on a skipped file, `--retry <path>` clears
its expired local task state; it does not release any lock or bypass the next edit check.

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/connector.js" todo --recheck $ARGUMENTS`

For every item marked **ready**, offer to do the originally intended work now (the files are
free/merged). For items still **waiting**, tell the user who holds them. Ask before making
edits.
