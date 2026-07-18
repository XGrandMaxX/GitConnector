---
description: Release your file claims (a specific set, or --all of your own)
argument-hint: <path> ... | --all
allowed-tools: Bash(node:*)
---

Release soft locks you hold so other machines can work on those files.

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/connector.js" release $ARGUMENTS`

Confirm which files were released. Note that claims usually release themselves once your
changes are reverted or merged, so manual release is mainly for abandoning work.
