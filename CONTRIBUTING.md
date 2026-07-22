# Contributing

**Short version: bug reports yes, code no.**

GitConnector is source-available, not open source. The code is published so that the
people relying on it can read what runs on their machines and check the claims made in the
README — not as an invitation to fork it. See [LICENSE](LICENSE).

## What is welcome

**Bug reports.** The most useful ones say what you did, what happened, and what you
expected. For anything involving locks, the output of

```bash
node scripts/connector.js status --json
```

is usually enough to tell whose claim is involved and why it has not been released.

**Reproductions.** A sequence of git commands that produces the wrong state is worth more
than a description of it. The test suites build real repositories in a temp directory and
are a reasonable model for one — see `scripts/selftest.js`.

**Questions about behaviour.** If something is surprising, that is worth knowing even when
it turns out to be working as intended: surprise usually means the interface is saying the
wrong thing.

## What cannot be accepted

**Pull requests and patches.** Not because they would be unwelcome in spirit, but because
merging outside code into a proprietary work creates ownership that cannot be undone
later. Please do not spend your time on one.

If you have a change you would genuinely like to see, describe it in an issue. Ideas cost
nothing to discuss, and a good description of a problem is more useful than a patch that
solves the wrong half of it.

## Security

Do not open a public issue for anything exploitable. Report it privately to the maintainer
first, with enough detail to reproduce it.
