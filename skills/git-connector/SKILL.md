---
name: git-connector
description: Coordinate file edits across machines when 2+ developers use Claude Code on the same git repo. Use at the START of any request that will modify files — check the shared lock registry, claim files you will edit, and defer/overwrite/ask on files another machine is already editing (even on a different branch, before push). Also use to view or update the shared project rules.
---

# git-connector — cross-machine file coordination

## What this is
Two or more people running Claude Code against the same repository can end up editing the
same files at the same time on different machines and branches, producing merge conflicts.
This plugin shares a small **lock registry** through a dedicated git branch
(`claude-connector`) so each machine can see which files are being edited elsewhere but not
yet pushed/merged, and coordinate instead of colliding.

**Drive everything through the plugin's slash commands** (`/git-connector:*`) — they run the
engine for you. Only fall back to the raw engine (`connector.js`) if you must; in that case
it lives under the plugin root (`${CLAUDE_PLUGIN_ROOT}/scripts/connector.js` when that
variable is set for you).

## When to use
- The user gives a request that will **create or modify files** → run the pre-flight below.
- The user asks about locks, "who is editing X", deferred work, or project rules.
- Hooks already enforce the rules automatically; this skill is the *proactive* layer that
  avoids blocked edits by claiming up front.

## Pre-flight for any file-modifying request
1. **Confirm setup.** If `.claude-connector/config.json` does not exist, tell the user to run
   `/git-connector:init` first (or run it yourself if they agree).
2. **Plan the files.** Decide which paths this request will realistically touch.
3. **Check them:** run `/git-connector:check <paths...>`.
4. **Act per file state:**
   - `free` / `stale` → **claim**: run `/git-connector:claim <paths...>` (add a short note).
   - `self` → already yours, proceed.
   - `busy` → apply the **policy** from the check output:
     - `defer` → do **not** edit; it is queued. Tell the user which file is blocked, by whom,
       and that you will resume it after it is freed/merged. Continue with unblocked work.
     - `overwrite` → you may edit, but warn the user you might clobber unpushed work.
     - `ask` → ask the user whether to override the lock before editing.
5. **Do the work.** The PreToolUse hook is a safety net; claiming first just avoids surprises.
6. **Finish.** Locks auto-release once your file matches the shared branch again (you reverted
   or your change got merged). The Stop hook pushes the registry automatically; you can also
   run `/git-connector:sync`.

## "Free" semantics (how a lock releases)
A file is **busy** while its owner has local changes that differ from the integration branch.
It becomes **free** only when the owner's working copy matches the shared/integration version
again — i.e. the change was **reverted** (back to the original) or **merged** (the shared
branch now has it and the owner pulled). `sync`/`gc` detect this and drop the lock.

## Resuming deferred work
Run `/git-connector:todo --recheck`. Items marked **ready** now have free files — offer to do
the originally intended edits. Items still **waiting** name who holds them.

## Shared project rules
`rules/RULES.md` on the sync branch holds project conventions shared by all machines and is
injected at session start. Use `/git-connector:rules` to view/append. To restructure them,
produce the full new document, write it to a temp file, and run
`... connector.js rules set --file <temp>` (confirm first if you are removing anything).

## Commands
```
/git-connector:check   <paths...>
/git-connector:claim   <paths...>
/git-connector:release <paths...> | --all
/git-connector:status
/git-connector:sync
/git-connector:todo     [--recheck]
/git-connector:rules    [append <text>]
/git-connector:config   [get [key] | set <key> <value>]
```
For a full rewrite of the rules, write the new document to a temp file and run the engine's
`rules set --file <temp>` (the raw engine lives at the plugin root).

## Guardrails
- Never edit files under `.claude-connector/` as part of user work — that's machine-local state.
- Coordination is best-effort and eventually-consistent; it prevents *most* collisions, not a
  hard mutex. If offline, it degrades to local-only and re-syncs later.
- Local hooks cover supported edit/apply_patch tools. Arbitrary shell writers, external editors,
  and Codex/ChatGPT sessions running in another browser/cloud environment are not intercepted.
- Do not disable the plugin or override a lock without telling the user.
