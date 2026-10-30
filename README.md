# GitConnector

### Your team and its AI agents, working without stepping on each other.

A Windows-first Git desktop client with shared file and line-range coordination.
See who is editing, keep supported local AI tools away from conflicting changes,
and use your existing Git remote. No separate coordination server.

[Quick start](#quick-start) · [How it works](#how-coordination-works) · [По-русски](#по-русски) · [Security](SECURITY.md)

![Illustrated GitConnector desktop with changes, commits, and team locks](docs/images/desktop-overview.svg)

## Why use it?

- **Avoid expensive conflicts.** Full locks cover non-mergeable assets; Lite locks coordinate code by line range.
- **Include local AI agents.** Supported Claude Code and Codex hooks check relevant locks before supported edits.
- **Keep a familiar workflow.** Changes, staging, commits, history, branches, and coordination in one app.
- **Know what is shared.** Normal lock synchronization exchanges metadata, not your uncommitted file contents.

## Quick start

1. Open your local repository in GitConnector. Each teammate needs access to the same Git remote.
2. In **Settings → Profile**, choose your display name and keep **Offline mode off**.
3. In **Settings → AI integrations**, connect a supported local tool. Check its hook status; complete any trust prompt in that tool.
4. Work normally. Eligible modified **and new/untracked files** are claimed automatically when free. Check **Coordination** to see teammates and occupied files.

Use the same integration branch across the team. A new file's lock can appear on another
machine before the file itself: content still travels through a commit/push/pull or an explicit hand-off.

## How coordination works

![Two developers exchange lock metadata through a separate ref on their existing Git remote](docs/images/coordination-flow.svg)

The engine fetches and pushes a separate Git registry ref, away from code history.
Online automatic claiming is always enabled. **Profile → Offline mode** pauses
coordination and AI lock enforcement; it does not turn ordinary Git into an offline-only client.

| Lock | What a supported AI edit may do |
| --- | --- |
| **Full** | Defer when another participant holds the file. |
| **Lite** | Edit unrelated lines; defer when ranges overlap or cannot be checked safely. |

Local commits keep editing claims. After work reaches the shared branch, a metadata-only
published receipt protects older checkouts until they actually receive it through Pull or
merge. Fetch alone is not receipt. Published work has a collapsed, searchable list rather
than filling the active-work list; one receipt per file and author replaces earlier ones.
Reverting work or explicitly releasing a claim ends the active editing reservation.
Both teammates need the current coordination protocol. Optional working-copy previews and explicit
hand-offs are separate content-sharing features, not implicit lock synchronization.

Owners can opt into protected registry history with clients **0.42.3 or later**.
The dedicated `claude-connector` branch then accepts only updates retaining the
previous server commit. Disallow force pushes on that branch and publish the
`settings/registry-protocol.json` marker with `{"version":1,"mode":"append-v1"}`.
This retains coordination metadata history and prevents older clients from replacing
it with an incomplete snapshot. Upgrade every participant before enabling it.
Source branches and working files are not part of this migration.

## Safety and limits

**GitLab member management:** the verified repository owner can connect a personal
`api` token in Coordination, explicitly link profiles to real GitLab logins, and revoke
direct membership with two confirmations. Tokens stay in OS-encrypted local storage.
Currently gitlab.com only; group-inherited access and public read access need separate
handling. See [the access and recovery policy](SECURITY.md#gitlab-account-management).

- **Soft coordination, not a server-side mutex.** Synchronization is eventually consistent; simultaneous first claims can race.
- **Hooks are local and tool-scoped.** They must be trusted/active in a supported tool. Arbitrary shell writes, external editors, and separate cloud AI sessions are not intercepted. Confirm a test denial before relying on protection.
- **Automatic coordination does not delete your working files.** Explicit Git actions such as Discard, checkout, reset, or conflict resolution can change them. Read confirmations and keep independent backups.
- **Hand-off keeps a local sender copy.** Receive and recoverable Discard save recovery data before replacing files. Recovery windows are limited; these copies do not replace backups.
- **No software can promise protection from every BSOD, disk failure, filesystem corruption, or unsupported external writer.** Atomic writes and recovery copies reduce risk, not eliminate it.
- **Paths, participant labels and lock ranges are shared metadata.** Do not put secrets in them. Never post tokens, private logs, or unsanitized screenshots in public issues.

See [Security](SECURITY.md), [installation details](INSTALL.md), and [contribution policy](CONTRIBUTING.md).

## Engine and development

The engine requires **Node.js 18+ and Git**. Run inside a repository you intend to coordinate:

```sh
node /path/to/GitConnector/scripts/connector.js init
node /path/to/GitConnector/scripts/connector.js status
```

For an authorized local development checkout:

```sh
npm run test:privacy
npm test
cd desktop
npm ci
npm start
```

Source map: `scripts/` contains the coordination engine and hooks; `desktop/` contains the
Electron client and tests. Illustrations use fictional data, not user screenshots.

For this public source checkout, repository privacy hooks support an **optional, untracked
local** identifier policy at `.git/info/gitconnector-private-terms.json`. Add only explicitly
designated, genuinely non-public identifiers with `mergePrivateTerms(root, identifiers)` from
`tools/repository-privacy.cjs`; `copyPrivateTerms(sourceRoot, cloneRoot)` preserves the
policy in release clones. Store identifiers, never credentials. Findings show only rule
IDs and redacted locations. Missing entries do not replace a privacy review; malformed
policies fail closed. Legitimate historical public nicknames are not automatically
sensitive, and this feature does not authorize blacklisting them or rewriting history.
Normal source checks remain strict, including Git history.

## По-русски

GitConnector помогает разработчикам и их локальным AI-агентам не менять одни и те же
файлы одновременно. **Full** занимает файл целиком, **Lite** — изменяемые строки.
Свободные изменённые и новые файлы занимаются автоматически. В координации видно,
кто над чем работает; содержимое новых файлов само по себе на другие компьютеры не копируется.

Коммит сохраняет активный замок. После Push запись переходит в свёрнутый список
опубликованных изменений: она защищает старую копию коллеги до настоящего Pull или
слияния. Одного Fetch недостаточно. Получившим изменения эта защита уже не мешает.
Для нового протокола обоим участникам нужна актуальная версия GitConnector.

Откройте общий Git-репозиторий, задайте имя в профиле, подключите поддерживаемую
AI-интеграцию и проверьте, что её hooks активны и доверены. Единственный переключатель
автоматической координации — **Настройки → Профиль → Офлайн-режим**.

Это мягкая координация, не серверный запрет записи и не резервное копирование.
Внешние редакторы и произвольные shell-команды не блокируются. Фоновые замки не удаляют
рабочие файлы; явные операции Git могут их менять. Сохраняйте независимые резервные копии.
Подробнее: [установка](INSTALL.md), [безопасность](SECURITY.md).

## License

**Source-available, not open source.** The public source is provided for inspection;
usage and distribution are governed by the [proprietary license](LICENSE).
Third-party components retain their own licenses and attribution.
