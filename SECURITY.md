# Public-source privacy

## Team coordination and AI write protection

Coordination requires online mode, repository access, and permission to update the
dedicated registry branch. A server rejection or failed registry refresh is not a
successful synchronization. Offline mode deliberately disables shared-lock checks
and publication; it is not a protected-work mode.

Enabled editor hooks refresh the registry once before a write. A stale free result,
failed refresh or internal preflight error cannot authorize the write. Explicit
whole-file locks block the file and its Unity sidecar; Lite claims protect overlapping
line ranges. Online protection always defers to foreign locks; legacy overwrite and
disabled-hook flags cannot bypass it. Profile Offline mode is the only coordination
pause and also disables these protections deliberately.
Cleanup and queue promotion require fresh registry and integration-branch evidence.
AI preflight fetches only the registry, not integration history. A verified registry
can be displayed even when integration cleanup must wait. A new/missing registry is
distinguished from an unreachable server; successful publication is still required.
Registry-only preflight never dismisses active claims using cached integration blobs;
it waits for an explicit release rather than inferring completion from old history.

Online coordination automatically claims eligible modified and new, untracked files.
There are no project opt-in switches; legacy false values do not disable it. Ignored
and service paths remain excluded. Profile Offline mode stops automatic publication.
The backend verifies Git eligibility; ignored untracked paths are excluded. Claims
publish paths, ownership and coordination metadata, not working-copy file contents.
Seeing a new path in Coordination does not create that file in another worktree.

These are cooperative hooks, not operating-system file permissions. They cover the
configured editing tools, not arbitrary shell commands, external editors or cloud
orchestration. Codex must trust the current hook definitions through `/hooks` before
they run. An unavailable hook runtime, disabled/untrusted hooks or host-side timeout
can still prevent enforcement. Do not describe a local configuration/syntax check as
proof that the agent host executed a blocking hook. Two simultaneous unclaimed edits
can also race before either client publishes a claim; claim a Full Lock first for
exclusive multi-user work. Installed engine files are rechecked on startup rather
than trusting a version stamp alone.

## GitLab account management

Member management currently supports only exact gitlab.com HTTPS/SSH remotes. API
credentials are never sent to a host taken from an arbitrary remote URL, redirects,
Git commands, registry records, logs, shared settings, or the updater. This feature
does not reuse a publisher/deploy token. An owner supplies their own personal token
with the `api` scope; prefer a short expiry and revoke it in GitLab when no longer needed.
It is stored under app userData using Electron safeStorage/OS encryption. Unavailable
encryption and Linux basic_text storage fail closed; no plaintext fallback is allowed.
OS encryption does not protect against malware running as the same local user.

Coordination owner keys and nicknames do not authorize repository administration.
The API verifies the current account, exact project and actual GitLab Owner role.
The local account is verified through `/user`. Peer bindings use the numeric author
of a GitLab project snippet and current project membership, never a nickname or an
account ID asserted in the snippet body. Confirmation automatically registers a small,
project-private installation binding, independently of optional appearance sharing.
It contains only a schema version and opaque installation ID, with no files, email
addresses, styling or credentials. A renamed nickname keeps the same binding;
conflicting account claims remain unlinked. Explicit local owner mappings remain
available as a fallback. None of these display associations grants administration.
Management resolves the configured coordination remote, not an assumed `origin`.
Fetch and push must point to the same single GitLab project; mirror/multi-URL and
divergent push configurations fail closed. Confirmation and recovery also pin a
digest of the registry transport, so a remote change cannot free another project's claims.
Removal selects an authoritative numeric GitLab member ID, then requires two separate
short-lived, single-use confirmations. Permissions, remote, identity and target records
are rechecked before action. Self, owner and non-direct memberships are not removed.

Direct membership removal may leave inherited/group membership in effect. Claims are
retired only after an effective-membership check confirms absence, and guarded registry
publication is verified. A failed or unknown HTTP outcome is not success. Encrypted
local recovery intent supports a separate cleanup retry without another DELETE. Renewed
coordination records stop stale cleanup. Public repositories remain publicly readable;
already-downloaded clones and a user's local files cannot be remotely erased. Group
membership is never removed automatically because that could affect other projects.
Offline mode disables this functionality as well as normal coordination.

## Working-file recovery and shutdown

Background presence, lock expiry and roster cleanup write registry metadata only.
Hand-off retains the sender's working copy even after successful upload. Receive and
recoverable Discard flush recovery data before replacing working files. Undo prepares
a separate file and atomically renames it, rather than deleting the destination first.
Replacing an existing directory is refused rather than recursively deleting it.
Failed Discard retains its recovery token; it never force-restores over a concurrent
editor save. Normal Quit and updates wait for accepted file mutations before terminating
workers. Forced OS termination cannot wait; retained recovery records are used instead.

Durability depends on the OS, filesystem and hardware honoring writes. Directory fsync
is not available through Node on every Windows filesystem. Recovery is not a guarantee
against media corruption, hostile/unsupported writers, or loss of the entire drive.

## Large-file transfer safety

Files at least 100 MiB in unpublished branch history are inspected by object metadata,
not by loading asset contents into the UI. Git LFS preparation requires a separate
confirmation, a clean tracked worktree, the current branch, and fetched published refs.
It does not disable server push rules, force-push, delete assets, replace user hooks,
rewrite published commits, or change unrelated branches and tags. Server LFS support,
authentication and available storage/transfer quota are still required.

Preparation rewrites unpublished commit IDs in an isolated bare repository. Original
commits remain under `refs/gitconnector/lfs-backups/`; the private Git metadata directory
also retains the original index and a recovery record. Never publish those private refs
with a mirror push. Do not delete recovery records during an interrupted preparation.
Worktree asset bytes are never replaced by migration. Index/ref adoption uses Git's
index lock and compare-and-swap, with rollback of only the application's own changes.
An unexpected OS interruption may require recovery from the retained local records.

LFS objects are uploaded before the normal Git Push, including when an existing
custom pre-push hook is present. Unverified custom LFS endpoints/transfers are not
used automatically. Failed uploads keep local content and do not publish new pointers.
Push failures retain bounded original server diagnostics with credential redaction;
a generic server-hook rejection is never classified as branch protection by itself.

GitConnector's source repository is public. Local credentials and personal files
belong outside its tracked set, never in source, tests, examples, commit messages or
author/committer metadata. Release credentials remain in local environment variables.
The updater's read-only deploy token is injected into ignored build output only;
it must never be promoted to a source/API/write credential.

## Before working in this repository

1. Configure a public alias and your GitLab **private commit email** locally in this
   checkout (Profile → Commit email → Use a private email). Do not use a personal
   mailbox in commit metadata. Do not change other repositories' identities.
2. Run `npm run privacy:install`. These hooks protect the GitConnector source
   checkout only and chain previously configured hooks; they are not installed in
   the game repositories that GitConnector manages.
3. Run `npm run privacy:check` and `npm run test:privacy` before publication.

The guard checks the actual Git index, so a clean disk copy cannot hide a secret in
staged bytes. The push hook additionally checks new commits and historical files,
including a secret added and subsequently deleted before the push. Unknown source
directories/formats, private state, credentials, binary dumps and oversized source
files fail closed. CI and the release preflight repeat the checks; Git hooks alone
can be skipped. The release preflight scans the complete source ancestry, including
intermediate files, before publishing. The CI Gitleaks scan provides a second
independent set of rules, pinned to a verified container digest.

Use `D:/Projects/DemoGame`, `C:/Users/DemoUser`, `.invalid` / `.test` / `example.com`
addresses and explicit placeholders in examples. Upstream licence notices are kept.
Do not add a broad scanner allowlist to accommodate a real secret or local file.

## If something was exposed

Do not publish the value in an issue, report or command output. Revoke/rotate any
credential first. Removing a file in a new commit is not removal from Git history.
Use [GitLab's repository data removal](https://docs.gitlab.com/user/project/repository/repository_size/#remove-data-from-a-repository),
then its server-side housekeeping/pruning and verify the old object is inaccessible.
History rewriting changes commit/tag hashes and requires fresh clones; old local
clones must not push the removed history back. Existing downloaded copies cannot
be erased remotely, so an audit must not claim absolute permanent deletion.

Never publish raw scanner reports. Report only the affected locations and categories.
For exploitable issues, contact the maintainer privately, not through a public issue.
