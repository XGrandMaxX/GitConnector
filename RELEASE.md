# Releasing GitConnector Desktop

This guide is for the publisher. Users download the Windows installer from the
[latest release](https://gitlab.com/XGrandMaxX/gitconnector/-/releases/permalink/latest/downloads/GitConnector-Setup.exe).
They do not create tokens or configure a package registry.

`ship.bat` builds and tests an installer, publishes it to the public GitLab package
registry, and updates the channel manifest last. Public builds contain no registry
credential. Installed apps verify the download and install it on restart.

---

## Publisher setup

### 1. Use the pinned public channel

The official release coordinator and updater are pinned to the public GitConnector
project and its generic package:

```
https://gitlab.com/api/v4/projects/84578514/packages/generic/gitconnector/latest/
```

Anonymous access must work for the probe, manifests, installer and blockmap. A login
page or denied read aborts publication. The first release may have no channel manifest
yet, but its upload probe must still be anonymously readable.

Fork publishers must deliberately review the source/feed pins and provenance checks
before configuring their own channel. Changing a URL alone is insufficient.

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

### 3. Keep the publisher credential outside the build

Provide `GITLAB_DIST_TOKEN` through the publisher's local environment or secret store,
with only the project access required for registry publication and release management.
Source Git authentication must also permit the canonical branch and annotated tags.
Never paste credentials into files, command arguments, CI output or screenshots.

The coordinator removes publisher and legacy read credentials from dependency-install,
build and test child environments. The staged public updater configuration contains
only `publicUpdates: true`; its requests use no authorization header.

`GITLAB_DIST_READ_TOKEN` is not needed to publish a public build.

### 4. Migrate older private-channel installations separately

Older installers used a read-only deploy token for a separate private distribution
project. Do not upload those token-bearing binaries to the public channel.
After verifying a new credential-free public installer, mirror those exact bytes and
matching integrity/provenance metadata to the legacy channel. Preserve its rollback
inventory, verify readback using an existing client's read-only access, and publish
the legacy channel feed last. The new installation then reads public updates.

Keep legacy read access limited to `read_package_registry`; never widen it to source
or API access. Retiring that access requires a deliberate migration decision so
existing installations can still receive the transition build.

---

## Shipping a release

```
ship.bat 0.12.0
```

If a qualification check fails **before publication starts**, keep the same clean
checkout and build output, then continue with:

```
cd desktop
npm run ship -- 0.12.0 --resume
```

The coordinator rechecks privacy, publisher access, the source branch, and the exact
installer, packaged files, tests and runtime. Only successful checks for those
unchanged inputs are reused. Failed, timed-out or interrupted checks run again.
Changed or missing inputs refuse resume. Source publication, the release lease,
immutable tags and download verification remain mandatory. Each check reports its
name, duration and whether a verified result was reused.

Use a disposable SSD folder for `GC_TEST_CACHE_ROOT`, `TEMP` and `TMP` when running
native Git fixtures. Build output can stay on a separate drive. Remove only the
verified task-owned temporary folder after preserving release evidence.

What it does, aborting on any failure:

1. Preflight — clean tree on the freshly fetched canonical `origin/master`, pinned public
   feed, publisher credential, anonymous reads, and a matching release-notes section.
   `npm ci` runs with both release credentials removed from the child environment, unless
   the installed packages are still exactly the ones the last release was built from.
2. Writes the version into every manifest at once.
3. Regenerates third-party notices, commits the exact source snapshot, and records its SHA
   **before** the build. Late edits abort publishing instead of being swept into the tag.
4. Regenerates the ignored icon and checks the winCodeSign cache (see below).
5. Copies only Git-tracked files from `src` + `scripts` into `build/stage` and
   **obfuscates them**. Ignored leftovers cannot enter a tagged installer. Any failure
   here is fatal — a half-obfuscated build would now reach every install at once.
6. Builds the NSIS installer. The source suites run beside it, and a failure ends the
   release here. Suites whose inputs did not change since they last passed are skipped.
7. Verifies `latest.yml`'s version and sha512 against the actual file on disk.
8. Runs automated smoke tests against the staged, obfuscated app, including the packaged
   worker boundary, then the timing and native lock suites alone. For a visual change, run `npm run ship -- <version> --ask` as well: it
   launches the installer and waits for `y` before publishing.
9. Acquires a remote compare-and-swap release lease, then proves `HEAD` and the working tree
   still match the frozen SHA and pushes that exact `master` commit without force.
10. Reads the previous `versions.json` and a complete registry listing. Any incomplete read
    aborts rather than replacing rollback history with a partial list. Before migrating
    legacy entries without integrity metadata, archives and verifies the original
    inventory as `versions-before-<version>.json`.
11. Uploads the `.exe` and optional `.blockmap`, then downloads the installer through the
    anonymous client path and compares its full byte count and SHA-512.
12. Creates and pushes the immutable **annotated** source tag only after artifact readback.
13. Re-downloads and SHA-512 checks every retained rollback artifact, publishes
    `versions.json`, then reads the complete ordered list back anonymously.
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

**GitLab CI.** A release does not wait for CI and does not read its status: every suite runs on
the release computer before anything is published. CI checks the same commit once more, on its
branch only; the tag of a `release X.Y.Z` commit starts no second pipeline, and a later push does
not cancel the release commit's check. A push of documentation alone (the root guides and
`docs/**/*.md`, but not `RELEASE_NOTES.md`) skips the two long test jobs if the commit before it
passed; the privacy and secret checks run on every push.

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
