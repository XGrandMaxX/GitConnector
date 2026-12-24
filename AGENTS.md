# Public repository privacy

This repository is public. Treat every tracked file, commit message, author/committer,
tag, branch, CI log, and uploaded artifact as public information.

- Never commit or print real credentials, personal email addresses, full personal
  names, home/workspace paths, private project names, local settings, session history,
  screenshots, database dumps, certificates, backups, installers, or build caches.
- Use neutral examples: `D:/Projects/DemoGame`, `C:/Users/DemoUser`, reserved
  `example.com` / `.invalid` / `.test` domains, and explicit placeholders.
- Use the owner's public GitLab alias and GitLab's private `noreply` commit email,
  configured for this checkout. Never copy a private address into instructions.
- Do not remove upstream copyright/licence attribution. A licence holder's identity
  is an explicit owner decision, not a scanner exemption for arbitrary documents.
- `.gitignore` does not protect already-tracked files or Git history. Never bypass a
  privacy failure with force-add, `--no-verify`, a skip flag, or a broad allowlist.
- Run `npm run privacy:check` and `npm run test:privacy` before committing or publishing.
  Install this checkout's hooks with `npm run privacy:install`. Releases must also
  pass the mandatory privacy gate even when authentication isolates Git hooks.
- An optional untracked `.git/info/gitconnector-private-terms.json` policy can protect
  explicitly designated, genuinely non-public identifiers. Add values only after an
  explicit decision; legitimate historical public nicknames are not leaks and must not
  be automatically blacklisted. Use `mergePrivateTerms` / `copyPrivateTerms` from
  `tools/repository-privacy.cjs` to preserve a chosen policy in release clones. Never put
  credentials in it. Malformed policies fail closed; do not delete one to bypass a
  finding. This feature does not authorize rewriting Git history.
- A new root directory, binary format, large file, or scanner exception requires a
  deliberate review. Scanner output must contain only rule IDs and safe locations,
  never matched values. Keep audit evidence only under ignored `.cache/`.
- If a real secret is exposed, revoke/rotate it first, then use GitLab's server-side
  removal/redaction and housekeeping. A deletion commit or force-push alone does not
  erase server caches, forks, or downloaded clones. Report remaining limits honestly.

# Disk and output hygiene

- Keep terminal/tool output bounded; report counts, hashes and short filtered excerpts.
- Prefer disposable build/test caches on D:. Remove only verified task-owned temporary
  directories after release builds. Preserve unrelated user files and changes.

# Tests: add only what earns its place

A suite runs again whenever something it reaches has changed, so each one keeps costing
release time.

- Add a check only for a real defect that could come back, or for a safety rule whose
  break would lose data, leak data or ship a broken update. Not for code that cannot
  realistically regress, and not to restate what an existing check already proves.
- Prefer a few assertions in the existing test file for that area over a new file.
  A new `*.test.js` file needs a reason no existing file covers.
- Keep a check fast: reuse the suite's fixtures, avoid real network, sleeps and large
  data. A check over 30 seconds needs a reason and must not run twice in one release.
- When a check becomes redundant (a later one covers it, or the code is gone), delete it.
- `npm run ship -- <version>` runs every suite itself, once. A full run beforehand only
  repeats it: while working, run the suites of the files being changed.
- A suite that already passed is skipped until a file it really read, or one those files
  can load, changes (receipts in `.cache/suite-receipts`, 14 days). `GC_TEST_FRESH=1` runs
  everything again. Start child processes with the inherited environment: that is how
  `suite-trace.cjs` sees what they read. Otherwise name the file in the suite.
- Starting Git costs 50-90 ms on Windows and is nearly all of the suites' time. Before
  adding a check, and in the engine itself, count the processes it starts.
- A suite must not depend on how busy the computer is or on other programs' processes:
  give Git and network waits generous limits unless the limit itself is under test.
