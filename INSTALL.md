# Установка и раздача `git-connector`

## Требования
- **Node.js >= 18** и **git** на машине каждого разработчика.
- Git нужен **в самих проектах**, которые вы координируете: реестр блокировок хранится на
  git-ветке `claude-connector` и синхронизируется через общий remote (origin). Без git в
  проекте координировать нечего. А вот **раздавать сам плагин** можно и без git (см. ниже).

---

## Способ 1 — через Git-хостинг (рекомендуется, есть авто-обновления)

Ты один раз публикуешь репозиторий плагина:
```
git init && git add -A && git commit -m "git-connector plugin"
git remote add origin https://github.com/<you>/git-connector.git
git push -u origin main
```
Каждый разработчик (в интерактивном терминале `claude`):
```
/plugin marketplace add https://github.com/<you>/git-connector.git
/plugin install git-connector@gitconnector
```
Обновление у всех: `/plugin marketplace update gitconnector`.

> Подойдёт любой git-хостинг (GitHub / GitLab / Bitbucket / self-hosted) — нужен просто
> git-URL, доступный команде.

---

## Способ 2 — через общую/сетевую папку (без Git-хостинга)

Плагин уже готов быть локальным marketplace (есть `.claude-plugin/marketplace.json`).
Положи папку на общий/сетевой диск, доступный команде, и каждый добавляет её по пути:
```
/plugin marketplace add "\\\\server\\share\\git-connector"     # UNC-путь на Windows
# или локально скопированную папку:
/plugin marketplace add "D:\\tools\\git-connector"
/plugin install git-connector@gitconnector
```
Обновление: перезаписать папку новой версией и `/plugin marketplace update gitconnector`.

---

## Способ 3 — zip-архив (без Git-хостинга)

1. Заархивируй эту папку (всю, вместе с `.claude-plugin/`, `scripts/`, `hooks/`,
   `commands/`, `skills/`).
2. Разработчик распаковывает к себе и добавляет как локальный marketplace (как в Способе 2):
   ```
   /plugin marketplace add "C:\\Users\\<name>\\git-connector"
   /plugin install git-connector@gitconnector
   ```

---

## Способ 4 — вручную через settings.json (без системы плагинов)

Если не хочешь пользоваться marketplace, пропиши хуки напрямую в `~/.claude/settings.json`
(или `<project>/.claude/settings.json`), подставив абсолютный путь к папке `scripts`:
```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [ { "type": "command", "command": "node \"C:/path/to/git-connector/scripts/hook-sessionstart.js\"", "timeout": 20 } ] }
    ],
    "PreToolUse": [
      { "matcher": "Edit|Write|MultiEdit|NotebookEdit", "hooks": [ { "type": "command", "command": "node \"C:/path/to/git-connector/scripts/hook-pretooluse.js\"", "timeout": 15 } ] }
    ],
    "PostToolUse": [
      { "matcher": "Edit|Write|MultiEdit|NotebookEdit", "hooks": [ { "type": "command", "command": "node \"C:/path/to/git-connector/scripts/hook-posttooluse.js\"", "timeout": 15 } ] }
    ],
    "Stop": [
      { "hooks": [ { "type": "command", "command": "node \"C:/path/to/git-connector/scripts/hook-stop.js\"", "timeout": 20 } ] }
    ]
  }
}
```
Минус способа: путь абсолютный и свой на каждой машине; команды/скил через marketplace
подключать всё равно удобнее. Плюс: не нужен marketplace вовсе.

---

## После установки — ничего настраивать не надо
При первой сессии в проекте с общим remote всё инициализируется автоматически
(создаётся локальный `.claude-connector/config.json`, ветка `claude-connector`, стартовые
правила). Отключить авто-инициализацию: `GIT_CONNECTOR_AUTOINIT=0`.

## Проверка, что всё живо
```
node scripts/selftest.js     # e2e-тест плагина: должно быть "ALL PASS"
```
