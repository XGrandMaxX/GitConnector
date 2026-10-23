# GitConnector

**File coordination for teams that share a git repository — including the AI agents working in it.**

Two people edit the same Unity scene. Git cannot merge it, so one of them loses an
afternoon. The usual answer is file locking, and it has existed for years in Perforce and
in `git lfs lock`.

The newer version of the problem has no established answer: two developers each run an AI
coding agent against the same repository, and the agents do not know about each other.
They edit the same files, in parallel, quickly.

GitConnector keeps a small **lock registry inside the repository itself** and puts it in
front of both — the person and the agent.

---

## How it works

The registry is an orphan git ref, `refs/claude-connector/registry`, holding one small
JSON record per claimed file. It travels by ordinary `fetch` and `push`, merged as a union
so two machines writing at once cannot lose each other's records.

```
                  ┌──────────────────────────────────────────────┐
   Machine A ────►│  origin                                      │◄──── Machine B
   (branch X)     │   ├─ main / dev                (your code)   │      (branch Y)
                  │   └─ claude-connector          (the registry)│
                  └──────────────────────────────────────────────┘
```

That design has consequences worth stating plainly:

- **No server, no account, no per-seat service.** Any git host works — GitLab, GitHub,
  Gitea, a bare repo on a NAS. If your team can push, coordination works.
- **Your working tree is never touched.** The registry is written with git plumbing, on a
  ref no branch points at. It does not appear in your history or your file list.
- **Locks are advisory.** They warn; they do not block git. Someone determined to overwrite
  a teammate still can. Enforcement would need a server-side hook, which this does not have.
- **A lock frees itself.** It is released once the file stops differing from the shared
  branch — that is, when the work was reverted or reached everyone. There is no "please
  remember to unlock".

### With AI agents

Enabling coordination adds hooks to supported local Claude Code and Codex installations on
that machine:

- **before a supported editor/apply_patch call** — every target file is checked against the
  registry. If a teammate (or their agent) holds one, the patch is stopped before it runs.
- **after that edit call** — all target files are claimed automatically, so the other side
  defers too.
- **`.cs` and other mergeable code** is claimed by *line range* rather than whole-file, so
  two people can work in one file as long as they are not on the same lines.

## What is in this repository

| Path | What it is |
| --- | --- |
| `scripts/` | The engine: registry, lock semantics, queue, hand-off, Claude Code/Codex hooks. Node, no dependencies beyond git. |
| `commands/`, `skills/` | Claude Code slash commands and the skill description. |
| `desktop/` | A desktop git client (Electron) with the coordination built in — changes, history, branches, diffs, plus the lock views. |
| `desktop/build/` | Release pipeline: staging, obfuscation, publishing to a package registry, registry cleanup. |

## Try it

**The engine** (coordination only, works alongside any git client):

```bash
node scripts/connector.js init
```

Run it inside a git repository. It creates machine-local config, adds the registry ref and
seeds a shared rules file. `node scripts/connector.js status` shows who holds what.

**The desktop app**:

```bash
cd desktop && npm install && npm start
```

## Configuration

Machine-local, in `.claude-connector/config.json` inside each coordinated repository:

| Key | Default | Meaning |
| --- | --- | --- |
| `owner` | `email@host` | Identity in the registry. |
| `policy` | `defer` | Read-only online protection: block and queue when a foreign lock conflicts. |
| `integrationBranch` | `main` | The branch everyone merges into; releasing a lock is judged against it. |
| `remote` | `origin` | Remote used to exchange the registry. |
| `syncBranch` | `claude-connector` | Ref holding the registry. |
| `autoClaimOnEdit` | `true` | Read-only: claim a free file on first supported edit. |
| `ttlHours` | `72` | Local threshold: a claim older than this is treated as stale. |

`integrationBranch` is the one setting shared by the whole team rather than the machine.
If two machines disagree about it they disagree about whether work is finished, and
whichever has the wrong one holds every lock forever.

Online automatic claims always include eligible modified and new files. The desktop
app observes filesystem changes even with its window hidden. Only Profile → Offline
mode pauses coordination; it also disables AI lock enforcement. Claims exchange paths,
owners and ranges, not file contents. Ignored/service files remain excluded, and
working-copy content previews still require separate consent.

## How it compares

Being accurate about this matters more than being flattering:

| | Enforced? | Server needed | Works with your git host | Covers AI agents |
| --- | --- | --- | --- | --- |
| **Perforce** | yes | yes | no (it replaces git) | no |
| **Unity Version Control** | yes | yes | no | no |
| **`git lfs lock`** | partly | host support | GitHub, GitLab | no |
| **Anchorpoint** | yes | yes | yes | no |
| **GitConnector** | no, advisory | **no** | any | **yes** |

If you need a lock nobody can ignore, use Perforce. If you need coordination that costs
nothing to adopt, leaves your workflow alone and covers the agents your team already runs,
that is what this is for.

## Limits, stated plainly

- **Soft, eventually-consistent coordination, not a mutex.** It prevents most collisions;
  between two machines' fetches there is a window.
- **A shared remote is required.** Without one, everything works locally and reconciles later.
- **Release-by-merge is judged against `remote/integrationBranch`.** Everyone has to merge
  into the same branch and fetch it.
- **Line endings matter.** With `core.autocrlf` on, the same file can hash differently
  across machines. A `.gitattributes` with `* text=auto eol=lf` keeps comparisons stable.
- **The desktop app is Windows-first.** The engine is platform-independent Node; the
  installer and the pre-commit hook helper are not yet.
- **Agent hooks are local and tool-scoped.** The desktop installer writes user hooks on that
  machine. It does not cover Codex/ChatGPT sessions running in a browser or a separate cloud
  environment, and it cannot preflight arbitrary shell writers or external editors. A Codex
  config file proves only that hooks are configured; confirm they are trusted/active in
  `/hooks` and that the installed runtime honors a test deny before relying on enforcement.
- **Codex patches are preflight-bounded.** One local `apply_patch` call may coordinate at most
  64 resolved targets; split larger patches so the deny cannot be lost to Codex's hook timeout.
  Because the patch engine can write early targets before a later target fails, PreToolUse keeps
  a machine-local pre-image journal; PostToolUse, Stop, or a later SessionStart claims only the
  paths whose bytes actually changed. A different live session cannot consume that journal.

## Development

```bash
node scripts/selftest.js                                # engine: registry, locks, queue, hooks
node desktop/test/services.test.js                      # desktop backend against real repositories
node desktop/test/renderer.test.js                      # renderer markup checks
node desktop/test/prune.test.js                         # release-registry cleanup rules
cd desktop && node build/stage.js && node test/smoke.js  # the built renderer, driven
```

The suites create real git repositories in a temp directory and remove them afterwards.
Nothing touches the network.

Engine modules under `scripts/`: `util.js` (git helpers), `config.js`, `gitstore.js`
(plumbing store), `locks.js` (lock model), `queue.js`, `deferred.js`, `connector.js` (CLI),
`hook-*.js` (local Claude Code/Codex integration).

The comments in this codebase carry the reasoning behind decisions that are not obvious
from the code — why differential downloads are disabled, why a rename uses `-m` and never
`-M`, why the background poll must not prompt for credentials but a push must. They are
meant to be read before changing the lines around them.

## Security

- **No credentials live in this repository.** The update-feed token is injected from the
  environment at build time into a file that is git-ignored and never committed.
- **The renderer runs with `contextIsolation`, without node integration, under a strict
  CSP** (`default-src 'none'; script-src 'self'`). It loads no remote content.
- **Git is invoked with `execFile`, never through a shell**, so a path or a branch name
  cannot turn into a command.
- **The built-in console runs git and only git.** It is a console for the person using the
  app on their own machine, with the reach they already have in a terminal.
- **Hooks are installed on consent and are reversible.** Claude Code hooks are added to
  `~/.claude/settings.json`; local Codex hooks go to `~/.codex/hooks.json`. The optional
  pre-commit hook is per-repository, never pushed, never blocks on error, and
  `git commit --no-verify` always skips it.

If you find something exploitable, please report it privately rather than in an issue.

## License

See [LICENSE](LICENSE). The source is published for review and for the teams using it;
rights are reserved.
