# Browser account confirmation

Git transport credentials and account API authorization are different. Opening a
repository or a normal sign-in page does not grant GitConnector API permissions.
The account dialog uses the provider's public-client **OAuth device flow**. No
client secret or Git password belongs in this app or its public repository.

## One-time registration (GitConnector publisher)

### GitLab.com

1. Open [Applications](https://gitlab.com/-/user_settings/applications) and add an
   application named **GitConnector**.
2. Redirect URI: `http://127.0.0.1/` (required by the registration form; this flow
   does not listen on that address). **Uncheck Confidential**. Select **api**.
3. Copy the public **Application ID** only. Do not copy the Secret.

### GitHub.com

1. [Register an OAuth application](https://github.com/settings/applications/new),
   named **GitConnector**, with the public project homepage and callback
   `http://127.0.0.1/` (unused by device flow).
2. In its settings, enable **Device Flow**. Copy **Client ID**, not Client Secret.
3. GitConnector requests `read:user read:org repo` to verify the signed-in user and
   private repository role. Organization policies/SSO may require additional approval.

Enter each public ID in `desktop/src/main/oauth-clients.json` for the next reviewed
release. An empty ID intentionally displays setup instructions instead of pretending
that browser sign-in works. For development, the dialog can save a validated public
ID locally. This is not a token; normal teammates should use the publisher's IDs
included in the release, rather than register their own applications.

## User flow

**Settings → Profile → Confirm Git account → GitLab / GitHub → Continue in browser.**
The provider must match the repository's fetch and push destinations. Enter the
displayed short code in the provider's browser page, approve the request you started,
then return to GitConnector. Success requires an actual API identity and project-role
check. Closing the dialog, changing repository, going offline, or quitting cancels it.

Access/refresh tokens stay in OS-encrypted storage in the main process. They are not
returned to the renderer, written to project files, sent to Git, or placed in logs.
Expired OAuth tokens are refreshed once per provider, with concurrent requests
coalesced; disconnected accounts cannot be restored by a late refresh response.

Red nickname shades and pulse require verified ownership, not a local nickname,
coordination admin flag or generic repository admin permission. GitHub organization
ownership requires active organization-admin membership. GitHub account confirmation
and local appearance are supported; **team appearance sharing remains GitLab-only**.
The dialog never rewrites repository URLs, Git credentials or Git history.

References: [GitLab OAuth device flow](https://docs.gitlab.com/api/oauth2/#device-authorization-grant-flow),
[GitHub device flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow).
