# GitConnector: security and performance, 2026-09-05

## Scope and guarantees

Reviewed desktop renderer/preload/main IPC, repository paths and Git arguments,
discard/undo and handoff storage, updater downloads, avatars, background workers,
usage-log readers, dependency advisories and Windows packaging. Repository data,
filenames, commit metadata and remote responses are treated as untrusted.

This is a source review plus regression and runtime testing, not a guarantee that
every possible vulnerability has been found. The existing Git coordination is
**soft locking**: repository writers can edit shared coordination records. It is
not an authorization boundary against a malicious repository administrator.

## Changes

- Escape quotes as well as HTML delimiters in renderer output; constrain dynamic
  status classes and typed ranges. Adversarial paths and author/owner strings are
  covered by runtime tests.
- Require registered, canonical repositories for repository IPC. Alternate path
  spellings use the same mutation gate. Reject dangerous remote helpers, option
  injection, console bypasses and Windows ADS/device/dot-Git path aliases.
- Validate regular-file descriptors, identity and size for file reads. Reject
  unsafe symlinks/junctions and malformed persisted discard/handoff paths; avoid
  truncating a hard-linked ignore file. Recheck editor content after asynchronous
  authorization so an intervening external save is not silently overwritten.
- Check the 4 MiB Discard Undo manifest budget before running the destructive Git
  operation; reserve fixed-size post-operation fingerprints so finalization cannot
  make the snapshot unreadable. Oversized selections are refused with an EN/RU
  explanation; existing snapshots with legacy fingerprints remain supported.
  Handoff Undo restores large backups in bounded chunks rather than requiring an
  equally large in-memory buffer.
- Strip both release credentials from every Git launch environment, including
  overrides and synchronous routes; disable the `ext` transport even through
  `insteadOf` and environment protocol overrides. Normal SSH/GCM credentials are
  preserved.
- Deny unneeded renderer permissions and subframe navigation. Allow sanitized
  clipboard writes only from the app's own main frame. Match both process ID and
  creation time before terminating a renderer, avoiding recycled Windows PIDs.
- Bound HTTPS bytes, concurrency, redirects and total/idle deadlines. Validate
  DNS addresses for public downloads and strip application headers on redirects.
  A configured private self-hosted GitLab origin remains explicitly trusted for
  avatars. Avatar caches are repository/host scoped and bounded (400 entries,
  4 MiB of data URIs); SVG responses are not embedded.
- Stream historical installers to exclusive private temporary files and verify
  expected size/SHA-512 through bounded file descriptors, with a verification
  deadline and cleanup. Register `DEPLOY-TOKEN` with the updater runtime's
  sensitive-header redirect policy. Hash verification is integrity checking,
  **not** an independent publisher signature.
- Upgrade Electron 31 to 44.2.0 and Windows build tooling; resolve known npm
  dependency advisories. Disable packaged RunAsNode, Node environment options
  and Node CLI inspection; enable ASAR-only loading and embedded ASAR integrity.
- Initialize the new builder's PowerShell process-check state in the custom NSIS
  hook. Remove the custom reboot-delayed recursive deletion override, restoring
  the builder's update rollback. Reject known broad installation/removal roots
  before destructive phases, including previous registered installation paths.
  Resolve existing path aliases, escape apostrophes for the builder's PowerShell
  process search, and use real absolute executable paths for process-control commands.
- Read branches in two Git processes independent of branch count; coalesce
  simultaneous status reads without caching settled status. Parallelize history,
  count and overview reads. Read one immutable registry tip instead of six
  repeated resolutions, and bound configuration/registry caches and shared JSON.
- Propagate canceled reads as transient failures, not empty successful models
  that could erase or cache an empty history/branch panel.
- Remove external Node version probes from startup engine refresh and usage cache
  keys. UI health checks use one bounded asynchronous probe; a single-entry cache
  expires after 60 seconds (10 seconds for failures) and invalidates on relevant
  environment changes. Enabling hooks still forces a fresh Node check. Both release
  credentials are excluded from synchronous and asynchronous probe environments.
- Bundle 159 updater modules into one approximately 382 KB CommonJS file. The
  frozen staged entry and declared production dependencies remain the inputs;
  native build tooling does not inherit release credentials. This removes repeated
  ASAR module lookups rather than merely postponing them until after first paint.
- Read registry timestamps/conflicting JSON records with one strict Git batch.
  A failed, malformed, incomplete or mismatched response is rejected rather than
  treated as an empty registry. LWW selection and compare-and-swap are preserved.
- Use bounded blob-only packs for large registry writes, with a pack-count budget.
  Smaller batches and repositories at the budget retain the existing loose-object
  path. No automatic GC/repack or user Git configuration changes are introduced.
- Reuse unchanged file rows, bound pathological syntax highlighting and discard
  stale cross-repository and same-file replies. Delayed diffs cannot replace the
  current patch used for Stage-lines; hunk actions retain their original repository.
  Incremental usage readers honor actual bytes
  read and preserve incomplete UTF-8 records. Reverse and forward passes read at
  most 8 MiB per file and report budget-limited answers as partial so they resume.
  Individual records up to 8 MiB are retained; oversized records are skipped
  without dropping the valid neighboring records.
- Remove runtime base64 string decoding and string-array rotation from release
  obfuscation. Indexed strings, identifier obfuscation and a reproducible seed
  remain enabled. Delay loading the updater dependency tree until it is needed,
  outside the automatic first-window path. Obfuscation is not a security boundary;
  sandbox, IPC validation and ASAR integrity protections remain enforced.

## Measurements

Same Windows machine, same repository, alternating baseline/current backend
samples (five per revision). Baseline: `fb839560e73b84bbe77821fbf7cfa56be98cb6af`
(0.36.6). Results are warm medians unless stated otherwise; they are not universal
latency guarantees. DemoGame was inspected read-only, without editing its
working tree, index or remotes.

| Workload | Before | After |
| --- | ---: | ---: |
| DemoGame branches | 330 ms | 133 ms |
| DemoGame history | 305 ms | 197 ms |
| DemoGame shared configuration | 418 ms | 61 ms |
| 3,000-row initial file tree | 238 ms | 107 ms |
| One Stage tree update, 3,000 rows | 198 ms | 21 ms |
| Pathological 150,000-byte single-line C# highlight | 233 ms | 0–1 ms (plain-text fallback) |
| Obfuscated i18n bootstrap, isolated Node VM | 148 ms median | 3–6 ms |
| 300-record registry timestamp validation, real Git | per-record subprocesses | 205 ms / 2 Git processes |
| 300 conflicting registry records, real Git | per-record subprocesses | 572 ms / 6 Git processes |
| Real PostToolUse, 300 targets | 20.506 s | 4.873 s |
| Blob storage within that 300-target operation | 16.406 s | 600 ms |

The UI comparison includes the Electron runtime upgrade. Ordinary syntax
highlighting remains enabled. 2,999 of 3,000 rows are reused for a one-file Stage.
Eighty refresh cycles took 1.89 s total, with about 66 KiB retained heap growth
after forced GC in that run; cache size stayed at 3,000 and cleared on repository
close. This finite soak test cannot prove the absence of all long-running leaks.

Real DemoGame overview + branches + 200 commits + coordination worker:
1.56–1.96 s warm; 3.33 s on the first worker request. Uncached disk reads and
network operations can exceed two seconds. Do not replace useful data with
incomplete results merely to meet a timing target.

The obfuscation comparison executes the actual translation bundle with identical
contents and disabled dynamic code generation. The old configuration took
151/141/148 ms; the revised staged-bundle regression took 6/4/3 ms. These are
translation initialization measurements, not whole-application startup timings.
The generated preload and IPC/path checks also pass behavioral regressions.

The large PostToolUse improvement addresses Windows loose-object write costs,
not an assertion timeout change: the strict 12 s test remains. Both revisions
used 34 and 36 Git processes respectively; the revised bounded blob-only pack
path avoids one loose object write per record. The final guarded result was
measured while the core compatibility suite was also running. All 300 claims
and exactly one registry-ref update were
verified. These are local hook timings, not a 300-file network Sync benchmark.
The fast path requires at least 64 records, at most 16 MiB including framing, and
fewer than 32 existing packs in Git's resolved object store. This limits pack churn
from recurring heartbeats; the quoted fast-path timings do not apply after the
pack budget is exhausted. Existing packs and their contents are never removed.

Native Electron main/preload/renderer integration **from source** on an isolated
small fixture measured 630 ms from requiring the main module to renderer
`did-finish-load`, plus 172 ms for status and branches. This excludes launching
the Electron process and preparing the fixture, and is not an installed-build
cold-start claim. Stage/Unstage were verified against the actual Git index.

An earlier obfuscated ASAR measured 6.594 s on its first unprofiled run and
2.844 s on a repeat. Intermediate profiling exposed two additional costs:
synchronous Node health probes and a 4.937 s updater dependency import. Both
were addressed: health checks no longer block startup/refresh, and the bundled
updater imported and instantiated in 24–27 ms in actual ASAR tests.

An instrumented ASAR smoke passed 20 checks, including asynchronous
agent-status IPC. Main-module load was 159 ms; the window was created at 595 ms;
renderer load completed at 2.909 s, then status/branches took 286 ms. These
busy-host measurements exclude Electron process launch/fixture preparation and
are not a promise of a universal two-second installed cold start. Instrumented
and unprofiled timings are not directly comparable.

After the final registry budget and stale-diff fixes, the rebuilt ASAR passed all
20 real-main checks again: **2.601 s** main/preload/renderer load and **177 ms**
status/branches, unprofiled. The staged renderer passed **307/307**; its final
3,000-row update took 20 ms and reused 2,999 rows. Eighty refreshes took 1.857 s
with approximately 188 KiB post-GC heap growth; caches remained bounded and
cleared on close. Windows renderer launch failed in the restricted test sandbox;
the isolated test passed when allowed to launch its normal Windows subprocesses.

A streamed 32 MiB installer-transfer test retained roughly 32 KiB additional
external buffer memory rather than buffering the file.

## Verification and reproduction

Run from the repository root:

```powershell
npm test
npm --prefix desktop test
npm --prefix desktop run test:main-smoke
node desktop/test/smoke.js --source
node desktop/test/main-smoke.test.js --packaged-dir desktop/release/win-unpacked --profile
node desktop/test/obfuscation.test.js
node desktop/test/build-compatibility.test.js --nsis-guards
node desktop/test/registry-batch.test.js
node desktop/test/hook-batch-performance.test.js
node desktop/test/prune.test.js
node desktop/test/benchmark-backend-reads.js --baseline fb83956 --samples 5
# Optional: specify your own registered repository for read-only measurements.
# Add --repo D:/path/to/repository --overview for the full coordination view.
```

`desktop/test/benchmark-backend-reads.js` includes a real-Git benchmark; its
`--overview` mode uses the isolated read-only coordination fixture. Synthetic
renderer timings and soak assertions are in `desktop/test/smoke.js`.

The regression suites cover path/IPC confinement, index mutation serialization,
editor races, discard/undo, handoff, cancellation, renderer injection, cache
bounds, download redirects/timeouts, installer hash/size and file substitution,
worker teardown and release provenance. Some Windows file-symlink tests require
Developer Mode or elevated symlink privilege; junction and hard-link checks run
without that privilege.

The pure package-retention planner passed 33/33 checks. It used fabricated
registry listings; no network requests or real release-artifact deletions ran.

Harness note: moving fixtures from C: into the D: checkout initially caused a
negative repository test to inherit the parent's `.git`. The runner now sets a
Git discovery ceiling. Two full service runs each passed 732 of 733 assertions:
the first failed that fixture check, and the second passed it but exceeded a
wall-clock threshold under load (dead-remote summary: 2.495 s). This is not
represented as an entirely green single full-suite run; targeted regression and
performance results are recorded separately. Final post-change checks follow.

Final short desktop rerun: **15/15 suites passed** (agent setup, usage, runtime and
HTTP boundaries, avatars, IPC, file security, renderer assertions, updater integrity,
reservation/lazy/bundle handling, renderer lifecycle, build compatibility and
obfuscation). Final source renderer smoke: **307/307**, including reversed
same-file responses and A→B→A selection races. Its 80-refresh soak retained no
positive post-GC heap delta in that run; these finite tests are not a universal
memory-leak guarantee. Registry batch regressions also cover 32 real existing
packs, worktree object-directory resolution and unchanged pack/index hashes.
Final core selftest: **111/111**, 1,265.6 seconds, using isolated local repositories
with network Git transports disabled. Release manifest **56/56** and third-party
notices **12/12** also passed again.
Final Codex hooks suite: **63/63**, 432.4 seconds, including the unchanged 12-second
budget for 300 targets, single registry-ref CAS, claim races and journal recovery.
Cross-version coordination with **v0.36.6: 6/6**, 127.3 seconds. The final sequential
core/hooks/interoperability run completed with **180/180 assertions passing**;
its repositories and old engine were isolated local fixtures, with no network
Git transport or changes to DemoGame.
An additional isolated dead-remote summary diagnostic made zero network calls in
three fresh fixtures, but local reseeding measured 1.274/1.754/2.359 seconds: the
last sample still exceeds the unchanged two-second cold-summary test threshold.

Dependency audit after lockfile remediation: **0 known npm vulnerabilities** on
2026-09-05, including development dependencies. This statement covers that
advisory snapshot, not unknown flaws or the entirety of native Chromium/Electron.
No Authenticode publisher certificate was configured during this work. ASAR
integrity does not replace signing the executable/installer with a trusted
publisher certificate.

Installer scope: recursive removal is dangerous for a mistakenly shared install
directory; the [NSIS manual explicitly warns about this](https://nsis.sourceforge.io/Docs/Chapter4.html#4.9.1.9).
The new guards protect known broad roots and validate old registered locations
before launching the previous uninstaller. They are not an installed-file
allowlist and cannot identify every arbitrary folder shared with unrelated data;
custom installations still need a dedicated application directory.

An upgrade can still invoke the uninstaller already shipped with the previous
version. Removing the custom reboot-deletion override fixes the newly generated
uninstaller; it does not retroactively change older binaries. No pending Windows
reboot operations are edited. The old delayed-deletion risk requires elevated
rights to schedule successfully. Actual application installation/uninstallation
against the user's running instance, profile and registry was not performed;
native guard tests and isolated app runtime tests do not require those mutations.
The built application executable's Authenticode status was checked: **NotSigned**.
The final native NSIS guard/process harness passed **66 cases**, including aliases,
new custom directories, command quoting and user filters with spaces. It executes
only path predicates and harmless command probes, not the real install/remove flow.
The installer compiled successfully with warnings-as-errors still enabled. The
native test is Windows-only and requires the NSIS compiler cache downloaded by a
local Windows build; it explicitly skips on other platforms. Its temporary junction
links are unlinked without following or deleting their targets.

## References

- [Electron security checklist](https://www.electronjs.org/docs/latest/tutorial/security)
- [electron-builder credential redirect advisory](https://github.com/electron-userland/electron-builder/security/advisories/GHSA-p2f4-r6v6-j797)
- [Electron process metrics and PID reuse](https://www.electronjs.org/docs/latest/api/structures/process-metric)
- [NSIS recursive removal and reboot-delayed deletion warnings](https://nsis.sourceforge.io/Docs/Chapter4.html#4.9.1.9)
