# Install GitConnector

## Windows desktop

1. [Download the latest Windows installer](https://gitlab.com/XGrandMaxX/gitconnector/-/releases/permalink/latest/downloads/GitConnector-Setup.exe).
2. Run it, then open GitConnector. Starting with 0.46.7, read and accept the terms before opening projects. Declining closes the app.
3. Use **+** to open an existing repository or clone one by URL. Choose its local destination folder.
4. Sign in to your Git host when prompted.

The desktop build includes Git and Git LFS. Teammates need access to the same remote repository.

### Free personal and commercial use

Individuals and organizations can use official builds for paid work, commercial games and internal projects. You can deploy GitConnector to your team without a subscription or separate approval. You need written permission to resell GitConnector or incorporate its code into another product.

The [Free-1.1 license](LICENSE) also offers a choice for earlier releases without revoking their original terms. Acceptance is saved locally per desktop profile and text. The same terms do not prompt again on update. Read the full agreement in `LICENSE.txt` next to the executable. Optional future paid features require separate agreement.

## Connect a local AI tool

1. Install the local tool you use: **Claude Code** or **Codex**.
2. Make sure **Node.js 18+** is available as `node`.
3. In GitConnector, open **Settings → AI integrations** and connect that tool.
4. Complete any hook-trust prompt in the local AI tool. Check the integration status.

GitConnector updates its connected hooks with the application. The integrations cover supported local edit tools;
they do not intercept arbitrary shell commands, external editors or cloud-only sessions.

## Work with your team

- Use the same shared integration branch.
- Keep **Settings → Profile → Offline mode** off for online coordination.
- Open **Coordination** to see participants and occupied files.
- Modified and new/untracked files are claimed automatically when eligible and free.
- A commit keeps the active claim. Published-work metadata protects teammates who have not received the change yet;
  Fetch alone does not update their working copy.

Lock synchronization exchanges metadata. Enable **working-copy previews** separately if you want to share eligible file contents.
In public repositories, coordination metadata is public.

When a supported AI edit hits a teammate's lock, the hook denies the write and instructs the AI to
ask you: **edit anyway (not recommended)** or **wait up to ten minutes**. Editing anyway requires
an explicit takeover of that file in **Coordination**, followed by another normal lock check.
Waiting uses a separate bounded command; retries do not extend its deadline. After ten minutes
the AI skips that file for the task without releasing the teammate's lock. The host AI displays
the question; the hook does not supply a custom dialog to every host.
For a later explicit task in the same AI session, `connector.js todo --retry <path>` clears
only the expired local wait. The next edit must still pass the normal guard.

Git transport sign-in and optional profile/account verification are separate.
For profile verification, use **Settings → Profile → Confirm Git account → Continue in browser**.
[Account sign-in details](docs/ACCOUNT-SIGN-IN.md) · [Security and limitations](SECURITY.md) · [Coordination diagram](docs/images/coordination-flow.svg)

## Updates

The public Windows build downloads updates without a shared client credential.
Existing installations can receive the migration build through their previous update channel.
To update manually, run the current Windows installer. Normal installation does not require cloning this source repository.

<details>
<summary><strong>Advanced: plugin and CLI deployments for maintainers</strong></summary>

The source is provided for inspection under [LICENSE](LICENSE). Deployment and redistribution must follow its terms.

### Claude Code plugin

For an authorized deployment, add the supplied marketplace:

```text
/plugin marketplace add https://gitlab.com/XGrandMaxX/gitconnector.git
/plugin install git-connector@gitconnector
```

For a supplied local plugin, use its local directory as the marketplace source.
Use `/plugin marketplace update gitconnector` to refresh that deployment.

### Tracked-only plugin archive

Maintainers preparing a plugin build should pass the privacy checks and export only required tracked files:

```powershell
npm run privacy:check
npm run test:privacy
git archive --format=zip --output=D:/Builds/GitConnector-plugin.zip HEAD .claude-plugin scripts hooks commands skills package.json LICENSE
```

Keep the archive outside the tracked source tree. A working directory can contain credentials, private settings and build caches;
do not zip the whole checkout for distribution.

### Manual hook configuration

The canonical event definitions and current timeouts are in [hooks/hooks.json](hooks/hooks.json).
Replace `${CLAUDE_PLUGIN_ROOT}` with the authorized installation directory when configuring a manual deployment.
The desktop setup is recommended for Codex because it writes the matching local command-hook format automatically.

The coordination CLI runs from the supplied engine:

```powershell
node D:/Tools/GitConnector/scripts/connector.js status --json
node D:/Tools/GitConnector/scripts/connector.js sync
```

Keep the engine files together and use the same current protocol across the team.

</details>

## По-русски

Скачайте Windows-установщик, откройте репозиторий или клонируйте его по ссылке через **+**.

GitConnector бесплатен для личной и коммерческой работы, включая заказы, проекты компаний и продажу игр. Отдельное разрешение на такую работу не требуется. Для перепродажи самого приложения или включения его кода в другой продукт нужно письменное разрешение.

Начиная с версии 0.46.7 перед открытием проектов нужно принять [условия Free-1.1](LICENSE). При отказе приложение закроется. Согласие сохраняется локально для профиля и текста условий. При обычном обновлении с тем же текстом повторного запроса не будет. Полный текст есть в `LICENSE.txt` рядом с приложением. Будущие платные функции потребуют отдельного согласия.

Git и Git LFS уже входят в приложение. Для локального ИИ нужен Node.js 18+;
подключение находится в **Настройки → AI-интеграции**.

Участникам нужны доступ к одному remote, одинаковая общая ветка и включённая онлайн-координация.
Замки передают метаданные; отправка предпросмотра содержимого включается отдельно.

При занятом файле хук запрещает правку и просит ИИ предложить выбор: **всё равно редактировать
(не рекомендуется)** через явный перехват файла в «Координации» или **ждать до 10 минут**.
После тайм-аута ИИ пропускает файл; чужой замок не снимается. Вопрос показывает сам ИИ.
