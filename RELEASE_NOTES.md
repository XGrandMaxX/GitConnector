# Release notes

The top section must be headed by the version being shipped, or `ship.bat` refuses to
release. These notes are shown to users in the update prompt, so write them for the
person deciding whether to restart now.

## 0.2.0

- Auto-update: the app now checks for new versions and can install them itself.
- Shared waiting queue: join a line for a busy file instead of just being blocked, and
  the file is claimed for you automatically when it frees.
- Hand off a locked file to a specific teammate instead of force-unlocking it.
- Push dialog matches Fork: pick any local branch and any existing remote branch.
- Much faster staging: local reads no longer wait behind network sync.
- Fixed: the count badge was invisible in the dark theme.
- Fixed: the tray icon was missing from packaged builds.
