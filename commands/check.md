---
description: Check whether files are free or locked by another machine before editing
argument-hint: <path> [<path> ...]
allowed-tools: Bash(node:*)
---

Check the shared registry for these files before doing any work on them.

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/connector.js" check $ARGUMENTS`

Read the output above. For each file:
- **free / yours / stale** → safe to proceed (claim the free ones with `/git-connector:claim`).
- **BUSY** → follow the shown recommendation, which reflects the project policy:
  - *defer* → do not edit it; tell the user it will be queued until the file is freed/merged,
    and continue with other work;
  - *overwrite* → you may proceed but warn the user you might clobber unpushed work;
  - *ask* → ask the user whether to override the lock.

Report the verdict concisely in the user's language.
