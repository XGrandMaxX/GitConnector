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

1. Preflight — clean tree on the freshly fetched canonical `origin/master`, pinned dist
   feed, write token, **gldt- read-only deploy token**, and a matching release-notes section.
   `npm ci` runs with both release credentials removed from the child environment.
2. Writes the version into every manifest at once.
3. Regenerates third-party notices, commits the exact source snapshot, and records its SHA
   **before** the build. Late edits abort publishing instead of being swept into the tag.
4. Regenerates the ignored icon and checks the winCodeSign cache (see below).
5. Copies only Git-tracked files from `src` + `scripts` into `build/stage` and
   **obfuscates them**. Ignored leftovers cannot enter a tagged installer. Any failure
   here is fatal — a half-obfuscated build would now reach every install at once.
6. Builds the NSIS installer.
7. Verifies `latest.yml`'s version and sha512 against the actual file on disk.
8. Runs automated smoke tests against the staged, obfuscated app, including the packaged
   worker boundary. For a visual change, run `npm run ship -- <version> --ask` as well: it
   launches the installer and waits for `y` before publishing.
9. Acquires a remote compare-and-swap release lease, then proves `HEAD` and the working tree
   still match the frozen SHA and pushes that exact `master` commit without force.
10. Reads the previous `versions.json` and a complete registry listing. Any incomplete read
    aborts rather than replacing rollback history with a partial list. Before migrating
    legacy entries without integrity metadata, archives the original inventory as
    `versions-before-<version>.json` and verifies its bytes through the client token.
11. Uploads the `.exe` and optional `.blockmap`, then downloads the installer through the
    app's read token and compares its full byte count and SHA-512.
12. Creates and pushes the immutable **annotated** source tag only after artifact readback.
13. Re-downloads and SHA-512 checks every retained rollback artifact, publishes
    `versions.json`, then reads the complete ordered list back through the client token.
14. Freezes the channel manifest in memory, uploads `beta.yml` and then `latest.yml`
    **last**, then reads each back byte-for-byte.
15. Trims only the pinned generic package. Every installer in the verified final manifest
    is protected, as are the newest ten installers per channel, including legacy builds.
    Cleanup failure cannot unpublish a build. The lease is then released.
16. Copies the installer to `SEND-TO-DEVS` for first-time installs.

Clients pick it up within 4 hours, or immediately via tray → **Check for updates**.

---

## Things worth knowing

**Migrating existing users.** Portable-zip installs cannot auto-update — electron-updater
does not support portable builds. Everyone installs the NSIS build once by hand; after
that they are on the update track permanently.

**No code signing.** SHA-512 detects corruption and a mismatched registry artifact, but
it does not prove publisher identity if the distribution project itself is compromised.
Windows shows a SmartScreen warning on first install. Updates
themselves still work. Two cases where unsigned breaks outright: Windows 11 Smart App
Control, and enterprises that disable the "Run anyway" bypass. If you sell to businesses,
budget signing (~$10/month for Microsoft Artifact Signing). Do **not** buy EV — it no
longer bypasses SmartScreen. Never ship a mixed-signing release: switching signing state
mid-stream is what produces the "not signed by the application owner" update failure.

**Rollback.** The client sets `allowDowngrade = false`. Publish the last good code as a
newer version; re-publishing an older number is intentionally ignored. Historical-build
installation is available only for entries carrying release-generated SHA-512 metadata.
Legacy installers without complete integrity/source metadata remain in the registry under
the normal retention policy, but are not offered in the new in-app historical-build picker.
Their original inventory is archived during the migration; hashes or source provenance
must not be invented merely to make older entries visible again.
Once an annotated tag exists, that version is immutable: an interrupted tagged release is
recovered with a higher version, never by rebuilding the same number.

**Third-party notices.** Missing licence text blocks the release. The one reviewed
supplement for `lazy-val@1.0.5` lives in `desktop/build/licenses/`: upstream declares
MIT but omits a licence file. The supplement records that provenance, reproduces
the standard SPDX MIT terms, and attributes the author without inventing a copyright
year. It is accepted only for the reviewed package/version/licence/author/repository;
new versions and other missing notices still require review.

**"Cannot create symbolic link" from electron-builder.** That error is misleading — it
means the winCodeSign cache is half-downloaded, not that your machine is unsupported.
`build/fix-wincodesign.js` detects and deletes a broken cache automatically, and runs as
part of every build. If it recurs, enable Windows Developer Mode or run the build once
as administrator.

**Portable build.** `npm run portable` creates the folder-style build in
`desktop/release/win-unpacked` without publishing anything. It uses the same staged sources,
dependencies, ASAR integrity and Electron fuses as the installer. Distribute the whole
folder; the regular NSIS installer remains the supported auto-update installation path.

**Build runtime and cache.** Use Node.js 24 LTS (minimum 22.12); CI uses Node 24 too.
Set `ELECTRON_BUILDER_CACHE` to an absolute directory on D: to keep builder downloads and
legacy winCodeSign cache checks there instead of the default cache under LocalAppData.

**Bundled Windows Git.** Installed x64 builds use a pinned, unmodified official MinGit
runtime instead of the system Git. `desktop/build/git-runtime.js` verifies the official
archive SHA-256 and both executable hashes before staging; it preserves all vendor
licences. Pins live in `desktop/src/main/git-runtime-release.json` and require deliberate
review when updated. Binary downloads and generated vendor files stay ignored, never in
public Git history. Startup verifies the pinned launcher and native executable and refuses
a damaged runtime instead of silently using a different Git. Only the app's child-process
environment changes; the system installation, user Git settings and credentials do not.
