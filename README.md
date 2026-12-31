# GitConnector

### A Git client for teams coding with AI

**See who is editing. Keep local AI tools away from occupied files and conflicting lines.**

**[Download for Windows](https://gitlab.com/XGrandMaxX/gitconnector/-/releases/permalink/latest/downloads/GitConnector-Setup.exe)** · [Get started](INSTALL.md) · [По-русски](#по-русски) · [What's new](RELEASE_NOTES.md)

![GitConnector: a teammate reserves a whole asset or lines of code; your local AI can work on the free parts](docs/images/desktop-overview.svg)

- **Full locks:** reserve an entire scene, design file or other asset.
- **Lite locks:** coordinate code by line range, so teammates can edit different parts.
- **One Git workflow:** changes, staging, commits, history, Push/Pull/Fetch and Git LFS.
- **Your existing remote:** shared coordination without an additional server.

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

- **Full** — файл занят целиком: удобно для сцен, дизайна и других ассетов.
- **Lite** — заняты отдельные строки; в остальных частях файла можно работать параллельно.
- Новые и изменённые файлы занимаются автоматически, когда свободны.
- Stage, коммиты, история, Push/Pull/Fetch и LFS доступны в одном приложении.
- **Подсказки ИИ (Beta)** по умолчанию выключены. Включите их для проекта в «Настройки → ИИ-интеграции». Подключённые Codex и Claude Code получают инструкцию при запуске чата или при следующей поддерживаемой правке. Лампочка в «Локальных изменениях» открывает локальный поиск. По кнопке «Поделиться» читатели репозитория получат текст подсказки, пример, путь, номер строки и отпечаток файла.

[Скачайте Windows-версию](https://gitlab.com/XGrandMaxX/gitconnector/-/releases/permalink/latest/downloads/GitConnector-Setup.exe), откройте общий репозиторий и подключите ИИ в настройках.
Участникам нужна одна общая ветка и включённая онлайн-координация. Для локальных ИИ-хуков требуется Node.js 18+.

Синхронизация замков передаёт метаданные; предпросмотр содержимого включается отдельно.
Защита действует на поддерживаемые инструменты правки ИИ. Обычные редакторы и произвольные shell-команды она не блокирует.
В публичном репозитории метаданные координации тоже публичны.

</details>

---

Windows desktop · Claude Code & Codex integration · **[Source-available, proprietary license](LICENSE)**
