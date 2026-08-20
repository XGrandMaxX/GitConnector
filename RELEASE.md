# Releasing GitConnector Desktop

Auto-update works like this: `ship.bat` builds an installer and uploads it plus a
`latest.yml` manifest to a private GitLab package registry. Installed apps read that
manifest, download the new installer, and install it on restart.

You still build an artifact for every release — that never goes away. What goes away is
zipping it, sending it to people, and them not knowing a new version exists.

---

## One-time setup (~30 minutes, do this first)

### 1. Create the dist project

A **separate private project**, e.g. `gitconnector-dist`. It holds release artifacts
only, never source. This separation is the point: the token that ships inside the app
can read this project, and that must not be the project with your source code in it.

### 2. Duplicate uploads — usually nothing to do

`latest.yml` is re-uploaded to the same path on every release, so duplicate uploads must
be permitted. **They are permitted by default**: "when you publish a package with the
same name and version as an existing package, the new files are added to the existing
package."

So there is normally nothing to change here. Two clarifications, because both are easy
to get wrong:

- The toggle is called **Duplicate packages** and lives at **group** level
  (`group → Settings → Packages and registries → Duplicate packages → Generic`), not on
  the project. Only check it if a release fails with HTTP 403 — that means someone
  turned it off. `ship.bat` prints exactly that hint on a 403.
- **"Number of duplicate assets to keep"** (project → Settings → Packages and
  registries) is a different, storage-cleanup setting. Leave it on **All**. It only ever
  removes files that share a filename, and per the docs "unique filenames … are not
  counted as duplicated assets" — so the versioned installers and blockmaps are never
  touched by it.

### 3. Create two tokens

Two, never one:

| Token | Where | Scope | Why |
|---|---|---|---|
| Project Access Token | dist project | `api` | Uploads releases. Lives only in your environment. |
| Deploy Token | dist project | `read_package_registry` **only** | Baked into the app so it can download updates. |

The deploy token ships inside the binary and **can be extracted** — treat it as public
the day you ship it. That is acceptable because `read_package_registry` cannot clone
source. Do not widen it to `read_api` to fix some future inconvenience; that would hand
away the thing you are selling.

### 4. Fill in the feed URL

Get the dist project's numeric ID (project page → ⋮ → Copy project ID) and put it in
`desktop/package.json` → `build.publish.url`:

```
https://gitlab.com/api/v4/projects/12345678/packages/generic/gitconnector/latest/
```

`ship.bat` refuses to run while it still says `PROJECT_ID`.

### 5. Set the environment variables

```
setx GITLAB_DIST_TOKEN       glpat-xxxxxxxxxxxx
setx GITLAB_DIST_READ_TOKEN  gldt-xxxxxxxxxxxx
```

Open a new terminal afterwards (`setx` affects new sessions only).

---

## Shipping a release

```
ship.bat 0.12.0
```

What it does, aborting on any failure:

1. Preflight — clean tree, both tokens set, feed URL filled in, `RELEASE_NOTES.md` has a
   `## 0.12.0` section.
2. Writes the version into every manifest at once.
3. Checks the winCodeSign cache (see below).
4. Copies `src` + `scripts` into `build/stage` and **obfuscates them**. Any failure here
   is fatal — a half-obfuscated build would now reach every install at once.
5. Builds the NSIS installer.
6. Verifies `latest.yml`'s version and sha512 against the actual file on disk.
7. Runs automated smoke tests against the staged, obfuscated app, including the packaged
   worker boundary. For a visual change, run `npm run ship -- <version> --ask` as well: it
   launches the installer and waits for `y` before publishing.
8. Uploads `.exe`, then `.blockmap`, then `latest.yml` **last** — the manifest is the
   commit point, so it must never advertise a version whose installer is still uploading.
9. Commits the version bump and tags `v0.12.0`.

Then `git push && git push --tags`.

Clients pick it up within 4 hours, or immediately via tray → **Check for updates**.

---

## Things worth knowing

**Migrating existing users.** Portable-zip installs cannot auto-update — electron-updater
does not support portable builds. Everyone installs the NSIS build once by hand; after
that they are on the update track permanently.

**No code signing.** Windows shows a SmartScreen warning on first install. Updates
themselves still work. Two cases where unsigned breaks outright: Windows 11 Smart App
Control, and enterprises that disable the "Run anyway" bypass. If you sell to businesses,
budget signing (~$10/month for Microsoft Artifact Signing). Do **not** buy EV — it no
longer bypasses SmartScreen. Never ship a mixed-signing release: switching signing state
mid-stream is what produces the "not signed by the application owner" update failure.

**Rollback.** The client sets `allowDowngrade = true`, so re-publishing an older version
does bring clients back. Test that once deliberately, not during an incident.

**"Cannot create symbolic link" from electron-builder.** That error is misleading — it
means the winCodeSign cache is half-downloaded, not that your machine is unsupported.
`build/fix-wincodesign.js` detects and deletes a broken cache automatically, and runs as
part of every build. If it recurs, enable Windows Developer Mode or run the build once
as administrator.

**Portable build.** `npm run portable` still exists as an escape hatch. It produces the
old folder-style build, which does not auto-update.
