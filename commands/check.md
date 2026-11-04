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
  - *defer* → do not edit. Ask: **edit anyway (not recommended)** or **wait up to ten minutes**.
    Editing anyway requires the user's explicit takeover of this exact file in Coordination
    and another normal guard check. Use the hook's bounded `wait-for-file.js` command for
    waiting. Retries do not extend the first blocked attempt's deadline; after timeout skip
    the file for this task without releasing the foreign owner;
  Legacy *overwrite* or *ask* values do not bypass online lock verification.

Report the verdict concisely in the user's language.
