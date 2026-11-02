# Sign in with your Git account

## Connect your account

**Settings → Profile → Confirm Git account → GitLab / GitHub → Continue in browser.**
The provider must match the repository's fetch and push destinations. GitLab opens
the normal browser; approve GitConnector and return, with no copying or setup.
GitHub's device flow uses a displayed short code once its publisher client is enabled.
Success requires an actual API identity and project-role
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

<details>
<summary><strong>For the publisher: OAuth app registration</strong></summary>

Git transport credentials and account API authorization are different. Opening a
repository or a normal sign-in page does not grant GitConnector API permissions.
The account dialog uses **OAuth authorization code with PKCE** for GitLab and
the public-client **OAuth device flow** for GitHub. No
client secret or Git password belongs in this app or its public repository.

## One-time registration (GitConnector publisher)

### GitLab.com

1. Open [Applications](https://gitlab.com/-/user_settings/applications) and add an
   application named **GitConnector**.
2. Redirect URI: `http://127.0.0.1/`. **Uncheck Confidential**. Select **api**.
   GitConnector listens briefly on an ephemeral IPv4 loopback port for the browser
   callback; random state, PKCE S256 and exact Host/path checks protect the exchange.
3. Copy the public **Application ID** only. Do not copy the Secret.

### GitHub.com

1. [Register an OAuth application](https://github.com/settings/applications/new),
   named **GitConnector**, with the public project homepage and callback
   `http://127.0.0.1/` (unused by device flow).
2. In its settings, enable **Device Flow**. Copy **Client ID**, not Client Secret.
3. GitConnector requests `read:user read:org repo` to verify the signed-in user and
   private repository role. Organization policies/SSO may require additional approval.

Enter each public ID in `desktop/src/main/oauth-clients.json` for the next reviewed
release. GitLab's publisher application is registered; its public ID is included.
No registration form or Client ID field is exposed to ordinary users, and local
settings cannot replace the publisher application. An unavailable provider shows a
simple availability message and cannot start authorization. GitHub registration
remains a publisher task before enabling its button in a release.

</details>
