# GitConnector

### See who’s editing before your AI writes

GitConnector is a Windows Git client for teams using Claude Code and Codex. It checks shared file and line locks before supported AI edits.

**[Download for Windows](https://gitlab.com/XGrandMaxX/gitconnector/-/releases/permalink/latest/downloads/GitConnector-Setup.exe)** · [Get started](INSTALL.md) · [По-русски](#по-русски) · [What's new](RELEASE_NOTES.md)

**Free for personal and commercial use.** Use GitConnector for paid client work, company projects and games you sell on Steam. No separate permission or subscription is required.
The [proprietary license](LICENSE) lets you sell your own work. Reselling GitConnector or building another product from its code requires written permission.

Starting with desktop 0.46.7, review the agreement before opening projects, including after an upgrade. Your acceptance stays on this device. Updates with unchanged terms do not ask again. Any future paid features require separate consent.

![Two developers coordinate an asset and separate lines of code](docs/images/desktop-overview.svg)

### Two developers, one file

| Alex | Sam and Codex |
| --- | --- |
| Edits lines 40–58 of `Movement.cs` with a line lock. | Sees Alex’s lock after sync. |
| Keeps working on acceleration. | A supported edit to line 47 pauses. Sam can wait or explicitly take over. |
| Keeps the lock on lines 40–58. | A separate edit to line 92 can proceed if that line is free. |

If Sam chooses to wait, the assistant skips the file after ten minutes. [How the lock check works](INSTALL.md)

Use a whole-file lock for scenes and other assets. GitConnector also handles staging, commits, history, Push, Pull, Fetch and Git LFS. Lock metadata travels through your existing Git remote.

## Start in 3 steps

1. Install GitConnector and open a repository, or use **+ → Clone by URL**.
2. Set your name in **Settings → Profile**. Connect Claude Code or Codex in **AI integrations**.
3. Use the same shared branch as your teammates, keep coordination online, and work normally.

New and modified files are claimed automatically when available. Open **Coordination** to see who owns them.
Local AI integrations require **Node.js 18+** and the corresponding local tool.

**What is shared?** Lock metadata goes through Git. Working-copy contents stay local unless you explicitly enable previews or use a hand-off.

**AI hints (Beta)** are off by default. Enable them for a project in Settings → AI integrations. Connected Codex and Claude Code chats receive guidance at session start or on the next supported edit. Use the lightbulb in Local Changes to search locally and jump to a method. Sharing a note publishes its text, example, path, line and file hash to repository readers.

**Scope:** protection covers supported AI edit tools. External editors and arbitrary shell commands remain outside it.
Coordination metadata is publicly readable in a public repository.

[Installation & AI setup](INSTALL.md) · [Security & limits](SECURITY.md) · [Release history](https://gitlab.com/XGrandMaxX/gitconnector/-/releases)

## По-русски

<details>
<summary><strong>Кратко о GitConnector</strong></summary>

**Git-клиент для разработчиков и их локальных ИИ.** Показывает, кто занял файл, и помогает избежать одновременных конфликтующих правок.

Например, Алекс занимает строки 40–58 в `Movement.cs`. После синхронизации Сэм видит замок. Если Codex попытается изменить строку 47 через поддерживаемый инструмент, проверка остановит запись. Отдельную правку свободной строки 92 можно выполнить сразу.

- **Full** — файл занят целиком: удобно для сцен, дизайна и других ассетов.
- **Lite** — заняты отдельные строки; в остальных частях файла можно работать параллельно.
- Новые и изменённые файлы занимаются автоматически, когда свободны.
- Stage, коммиты, история, Push/Pull/Fetch и LFS доступны в одном приложении.
- **Подсказки ИИ (Beta)** по умолчанию выключены. Включите их для проекта в «Настройки → ИИ-интеграции». Подключённые Codex и Claude Code получают инструкцию при запуске чата или при следующей поддерживаемой правке. Лампочка в «Локальных изменениях» открывает локальный поиск. По кнопке «Поделиться» читатели репозитория получат текст подсказки, пример, путь, номер строки и отпечаток файла.

[Скачайте Windows-версию](https://gitlab.com/XGrandMaxX/gitconnector/-/releases/permalink/latest/downloads/GitConnector-Setup.exe), откройте общий репозиторий и подключите ИИ в настройках.

**Бесплатно для личной и коммерческой работы.** Можно выпускать игры в Steam, выполнять платные заказы и работать в компании без подписки и отдельного разрешения.
Для перепродажи самого GitConnector или использования его кода в другом продукте нужно письменное разрешение правообладателя. [Условия использования](LICENSE).

С версии 0.46.7 при первом запуске приложения, в том числе после обновления, нужно принять соглашение. Согласие сохраняется на устройстве. Если текст не меняется, повторно принимать его не нужно. Будущие платные функции потребуют отдельного согласия.

Участникам нужна одна общая ветка и включённая онлайн-координация. Для локальных ИИ-хуков требуется Node.js 18+.

Синхронизация замков передаёт метаданные; предпросмотр содержимого включается отдельно.
Защита действует на поддерживаемые инструменты правки ИИ. Обычные редакторы и произвольные shell-команды она не блокирует.
В публичном репозитории метаданные координации тоже публичны.

</details>

---

Windows desktop · Claude Code & Codex integration · **[Source-available, proprietary license](LICENSE)**
