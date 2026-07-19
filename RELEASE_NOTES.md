# Release notes

The top section must be headed by the version being shipped, or `ship.bat` refuses to
release. These notes are shown to users in the update prompt, so write them for the
person deciding whether to restart now.

## 0.3.1

- Номер версии теперь виден прямо в приложении, рядом с названием слева вверху.
  Раньше единственным способом узнать версию было открыть About в трее — а это первое,
  что спрашивают, когда что-то работает не так.

Первый релиз, который приезжает автообновлением. Если ты читаешь это в окне обновления —
значит всё работает.

## 0.3.0

Главное: теперь двое могут спокойно работать в одном скрипте.

- **Построчные блокировки заработали для ручных правок.** Раньше файл, изменённый
  руками в Rider или VS, не отмечался вообще — видны были только правки через Claude.
  Теперь приложение публикует те же диапазоны строк.
- **Починена ложная блокировка.** Нажатие Lock на `.cs` закрывало весь файл всем и
  навсегда, даже если люди правили разные строки. Теперь весь файл закрывает только
  осознанное действие, а автоматические отметки ничего не блокируют.
- **Строки сравниваются правильно.** Номера строк приводятся к общей системе координат —
  раньше твои собственные правки выше по файлу сдвигали расчёт и давали как ложные
  срабатывания, так и пропущенные конфликты.
- **Заметно быстрее.** Обращения к серверу объединены, лишние пропускаются, а цикл
  опроса больше не спит лишнее время после синхронизации.
- **Видно разницу в интерфейсе:** `✎ имя · 40-52` серым — человек правит эти строки,
  остальной файл свободен; `🔒 имя` красным — файл закрыт целиком.
- **Автообновление**: окно по центру с описанием изменений, кнопки «обновить» и
  «позже» (позже = поставится при закрытии приложения). В настройках — версия и
  кнопка проверки.
- Починена невидимая цифра счётчика в тёмной теме и пропавшая иконка в трее.

## 0.2.0

- Auto-update: the app now checks for new versions and can install them itself.
- Shared waiting queue: join a line for a busy file instead of just being blocked, and
  the file is claimed for you automatically when it frees.
- Hand off a locked file to a specific teammate instead of force-unlocking it.
- Push dialog matches Fork: pick any local branch and any existing remote branch.
- Much faster staging: local reads no longer wait behind network sync.
- Fixed: the count badge was invisible in the dark theme.
- Fixed: the tray icon was missing from packaged builds.
