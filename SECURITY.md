# Public-source privacy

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
