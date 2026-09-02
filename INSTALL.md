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
      { "matcher": "apply_patch|Edit|Write|MultiEdit|NotebookEdit", "hooks": [ { "type": "command", "command": "node \"C:/path/to/git-connector/scripts/hook-pretooluse.js\"", "timeout": 15 } ] }
    ],
    "PostToolUse": [
      { "matcher": "apply_patch|Edit|Write|MultiEdit|NotebookEdit", "hooks": [ { "type": "command", "command": "node \"C:/path/to/git-connector/scripts/hook-posttooluse.js\"", "timeout": 15 } ] }
    ],
    "Stop": [
      { "hooks": [ { "type": "command", "command": "node \"C:/path/to/git-connector/scripts/hook-stop.js\"", "timeout": 20 } ] }
    ]
  }
}
```
Минус способа: путь абсолютный и свой на каждой машине; команды/скил через marketplace
подключать всё равно удобнее. Плюс: не нужен marketplace вовсе.

Для локального Codex тот же объект `hooks` записывается в `~/.codex/hooks.json`. Codex
передаёт файловые правки как `tool_name: "apply_patch"`, а сам патч — в
`tool_input.command`; matcher выше и скрипты учитывают этот формат. После установки проверь
и доверь определения через `/hooks`, как требует
[документация Codex hooks](https://developers.openai.com/codex/hooks).
Само наличие `~/.codex/hooks.json` означает только, что hook настроен: конкретная версия
локального Codex должна показать его trusted/active в `/hooks` и действительно остановить
тестовый deny до того, как на эту защиту можно полагаться. `policy=ask` для Codex работает
как безопасный defer: текущий hook API не даёт одноразового approval, поэтому пользователь
должен сам выбрать другую policy в GitConnector Settings перед повтором.

Desktop-подключение проверяет, что команда `node` версии 18+ доступна в `PATH`, и считает
подключение исправным только при наличии всех четырёх hook events. Это всё ещё не доказывает
trust/activation внутри Codex — это подтверждается только через `/hooks` и тестовый deny.
Один вызов `apply_patch` ограничен 64 целями: более крупный патч нужно разделить, иначе
проверка не уложится в timeout. Если сам patch engine успел изменить ранний файл, а затем
упал на более позднем, локальный pre-image journal восстанавливает claims на Stop/SessionStart.

Это подключение машинное: оно не распространяется на Codex/ChatGPT, запущенный в браузере
или в отдельном cloud-окружении. Оно также не перехватывает произвольную запись файла через
shell-команду или внешний редактор — такие изменения обнаруживаются только постфактум.

---

## После установки — ничего настраивать не надо
При первой сессии в проекте с общим remote всё инициализируется автоматически
(создаётся локальный `.claude-connector/config.json`, ветка `claude-connector`, стартовые
правила). Отключить авто-инициализацию: `GIT_CONNECTOR_AUTOINIT=0`.

## Проверка, что всё живо
```
node scripts/selftest.js     # e2e-тест плагина: должно быть "ALL PASS"
```
