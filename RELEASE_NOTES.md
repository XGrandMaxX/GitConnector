# Release notes

The top section must be headed by the version being shipped, or `ship.bat` refuses to
release. These notes are shown to users in the update prompt and in the What's new panel,
so write them for the person deciding whether to restart now.

## How to write an entry

**Both interface languages are required.** Each release carries an English `<!-- short -->`
list for the update dialog, the matching Russian `<!-- short-ru -->` list, a full Russian
`<!-- ru -->` block for the What's new panel, and the full English bullets outside comments.
Keep the RU and EN full lists in the same order, with the same ⚡ markers. The build refuses
to ship when any of the newest five visible versions is missing either language.

**Impersonal voice.** Describe what changed and why it matters, not who or what changed
it. "Two independent causes, both fixed" - not "both of them mine". No first person, no
authorship, no mention of how the work was produced or reviewed. A changelog is about the
software.

**Structure.** Each version is `## <version>`, then `<!-- short ... -->` and
`<!-- short-ru ... -->` blocks holding the one-line summaries for the update dialog
(300 characters per language), then `<!-- ru ... -->` with the full Russian entries,
then the full English entries as `- **Lead.** Explanation.` bullets.

**Highlights.** Prefix a bullet with ⚡ to lift it into the "Speed and optimisation" band
at the top of its version in the What's new panel. Mark deliberately: it means "this is
why you would restart now", not "this mentions performance".

## 0.46.8

<!-- short
- Switch between up to five visible tabs and search all projects under More.
- Keep staged and unstaged edits separate through Pull and Checkout.
- Get fewer AI hints, with examples of how to change a method.
-->
<!-- short-ru
- До пяти вкладок сверху. Остальные проекты доступны через поиск в меню «Ещё».
- Pull и Checkout сохраняют разделение правок в индексе и рабочей копии.
- Подсказки ИИ появляются реже и показывают, как изменить логику метода.
-->
<!-- ru
- **Вкладки проектов.** Активный проект остаётся на панели. В меню «Ещё» можно искать проекты по названию и пути и переключаться стрелками.
- **Pull и Checkout.** При временном сохранении правок GitConnector восстанавливает индекс и рабочую копию из своего снимка. Если одноимённая ветка связана с другим сервером, можно создать отдельную локальную ветку.
- **Push, Fetch и Merge Request.** При смене исходной ветки обновляется назначение Push. Ссылка на форму Merge Request учитывает адрес отправки. В списке Fetch видны новые серверы до первой загрузки веток.
- **Синхронизация и история.** Синхронизация одного проекта не задерживает другой. История учитывает новые теги и пропускает служебные обновления замков. Завершение коммита сохраняет новый черновик.
- **Подсказки ИИ.** Агенту предложено выбирать один важный алгоритм и объяснять замену на примере. Простые замены чисел и повторные записи в течение минуты пропускаются.
-->

- **Project tabs.** The active project stays visible. Search by name or folder under More and navigate with the arrow keys.
- **Pull and Checkout.** When temporarily stashing changes, GitConnector restores the index and working tree from its own snapshot. If a local branch tracks a different remote, you can create a separate branch.
- **Push, Fetch and merge requests.** Changing the source branch resets the push destination. The merge request form uses the push address. Fetch lists newly added remotes before their first fetch.
- **Sync and history.** Projects can sync independently. History picks up new tags and ignores coordination heartbeats. Finishing a commit preserves a new draft.
- **AI hints.** Agents are asked to explain one useful algorithm change with an example. Simple number swaps and repeated saves within a minute are skipped.

## 0.46.7

<!-- short
- Review the license once before opening projects. Personal and commercial use remain free.
- Pick projects and branches for commit notifications in a separate panel.
- Restore the GitConnector taskbar icon on Windows.
-->
<!-- short-ru
- Перед открытием проектов примите соглашение один раз. Личная и коммерческая работа остаётся бесплатной.
- Выбирайте проекты и ветки для уведомлений в отдельной панели.
- На панели задач Windows снова используется значок GitConnector.
-->
<!-- ru
- **Соглашение при первом запуске.** После установки или обновления откройте условия и подтвердите согласие. До этого приложение не открывает проекты и не запускает синхронизацию. Если текст не изменится, повторно принимать его не потребуется.
- **Бесплатно для коммерческой работы.** Можно разрабатывать игры для продажи, выполнять заказы и работать в компании. Согласие сохраняется локально и не оформляет подписку.
- **Выбор веток для уведомлений.** В общих настройках откройте отдельную панель, найдите проект или ветку и проверьте выбранные подписки.
- **Значок на панели задач.** В Windows окно использует значок GitConnector вместо стандартного значка Electron.
-->
- **First launch agreement.** Review the terms after installation or upgrade. Projects and synchronization stay paused until you accept. Updates with unchanged terms do not ask again.
- **Free commercial use.** Use GitConnector for games you sell, paid client work and company projects. Acceptance is stored locally and starts no subscription.
- **Branch notifications.** Find projects and branches in a dedicated picker in General settings. Review your selections before saving.
- **Taskbar icon.** The Windows application window uses the GitConnector icon instead of the default Electron icon.

## 0.46.6

<!-- short
- Send a test notification from General settings.
- Hear the quiet chime even after closing the window to the tray.
- See the project and branch in Windows notifications for new commits.
- Retry repository reads if Windows cannot start Git.
-->
<!-- short-ru
- Проверьте уведомления Windows кнопкой в общих настройках.
- Тихий звук работает и после закрытия окна в трей.
- В баннере о новых коммитах видны проект и ветка.
- Повтор чтения при сбое запуска Git в Windows.
-->
<!-- ru
- **Проверка уведомлений.** В общих настройках включите уведомления Windows и нажмите «Отправить тестовое уведомление». Проверка работает до сохранения настроек и не требует нового коммита.
- **Звук в трее.** Если тихий звук включён, он воспроизводится даже после закрытия главного окна. Нажатие на баннер открывает GitConnector.
- **Новые коммиты.** Баннер показывает проект и обновлённые ветки. Если изменилась одна ветка, виден и короткий идентификатор коммита.
- **Запуск Git.** При временном сбое запуска Git в Windows приложение повторяет чтение состояния. Если Windows сообщает о нехватке памяти, появляется подсказка.
-->

- **Test notifications.** Enable Windows notifications in General settings and click “Send test notification”. You can check delivery before saving settings without creating a commit.
- **Sound in the tray.** The optional quiet chime now plays even after closing the main window. Click the banner to open GitConnector.
- **New commits.** The banner shows the project and updated branches. For a single branch it also shows the short commit ID.
- **Git startup.** GitConnector retries repository reads after a Windows Git launcher failure. If memory appears low, a message explains what to try.

## 0.46.5

<!-- short
- Get Windows notifications for updates to selected branches across projects.
- Choose which file alerts to receive and turn the quiet sound on or off.
- Interface zoom applies when you release the slider.
-->
<!-- short-ru
- Уведомления Windows об обновлениях выбранных веток в нескольких проектах.
- Отдельные переключатели для событий с файлами и тихого звука.
- Масштаб интерфейса меняется при отпускании ползунка.
-->
<!-- ru
- **Обновления веток.** В общих настройках включите уведомления Windows и выберите проекты и ветки. GitConnector проверяет их примерно раз в минуту без загрузки файлов. При первой проверке и после собственного Push из приложения уведомления не приходят.
- **Уведомления о файлах.** Можно отдельно включить сообщения об очереди, снятии вашего замка и занятии файлов коллегами. Последние по умолчанию выключены. Для активного проекта они приходят не чаще раза в минуту. Тихий звук можно отключить.
- **Масштаб интерфейса.** При перетаскивании ползунка меняется только процент. Текст и панели меняют размер один раз, когда вы отпускаете ползунок.
-->

- **Branch updates.** Turn on Windows notifications in General settings and select projects and branches. GitConnector checks about once a minute without downloading files. The first check and your own pushes from the app are silent.
- **File notifications.** Choose alerts for queue changes, removal of your locks and files locked by teammates. Teammate lock alerts are off by default and limited to once a minute for the active project. You can mute the quiet chime.
- **Interface scale.** Only the percentage changes as you drag the slider. Text and panels resize once when you release it.

## 0.46.4

<!-- short
- See weekly and five-hour token totals, including cache reads.
- Enable AI hints in an active chat. Open hints for the selected file first.
- New mechanical keyboard sounds, smoother Terminal animations and 60–120% interface scaling.
-->
<!-- short-ru
- Расход токенов за неделю и пять часов с отдельной строкой для кеша.
- Подсказки ИИ в текущем чате и поиск по выбранному файлу.
- Звуки механической клавиатуры, более плавный «Терминал» и масштаб от 60 до 120%.
-->
<!-- ru
- ⚡ **Расход токенов.** GitConnector дочитывает большие журналы в фоне. Если Claude Code запущен на папку выше, учитываются сообщения с рабочей папкой внутри проекта. Нажмите на значок помощника, чтобы увидеть оценку за неделю и пять часов. Повторное чтение из кеша показано отдельно.
- **Подсказки ИИ (Beta).** После включения в настройках проекта подключённый чат получает инструкцию при следующей поддерживаемой правке. Лампочка открывает подсказки выбранного файла. Без выделения поиск охватывает весь проект.
- **Терминал.** Звуки печати записаны на механической клавиатуре. Анимации сосредоточены на заголовках и элементах управления.
- **Язык и масштаб.** Названия на арабском, иврите и персидском выровнены, добавлены переводы. Неполные переводы отмечены в списке. Масштаб интерфейса ограничен диапазоном 60–120%.
-->

- ⚡ **Token usage.** Large logs finish loading in the background. When Claude Code starts one folder above the project, messages with a working directory inside the project count. Click an assistant to see weekly and five-hour estimates with a separate cache read count.
- **AI hints (Beta).** After enabling hints in project settings, a connected chat receives guidance on the next supported edit. The lightbulb opens hints for the selected file. With no selection it searches the whole project.
- **Terminal.** Typing sounds use real mechanical keyboard recordings. Animations focus on headers and controls.
- **Language and scale.** Arabic, Hebrew and Persian names align with their labels and more controls are translated. The picker marks partial translations. Interface scale is limited to 60–120%.

## 0.46.3

<!-- short
- AI hints (Beta) show what to change in a formula. Enable them per project in Settings → AI integrations.
- Claude Code and Codex connection indicators work even without chat history.
- Terminal has softer typing sounds and new animations.
-->
<!-- short-ru
- Подсказки ИИ (Beta) показывают, что менять в формуле. Включите их для проекта в «Настройки → ИИ-интеграции».
- Статус Claude Code и Codex виден даже без истории чатов.
- В «Терминале» стали мягче звуки печати и появились новые анимации.
-->
<!-- ru
- ⚡ **Меньше фоновых проверок.** При частых изменениях файлов GitConnector повторно использует результаты проверки подключения и статистику ИИ. После подключения или отключения индикатор обновляется сразу.
- **Подсказки ИИ (Beta).** Включите их для проекта в «Настройки → ИИ-интеграции» и начните новую сессию Codex или Claude Code. ИИ сможет оставлять пояснения при правках. Это расходует дополнительные токены. По умолчанию функция выключена.
- **Примеры «Было» и «Стало».** Лампочка в «Локальных изменениях» открывает поиск по файлу или проекту. Карточка выделяет изменения в формуле и позволяет перейти к найденному классу или методу. Если файл изменился, пример скрывается.
- **Вы решаете, чем поделиться.** Поиск работает локально. После подтверждения читатели репозитория увидят текст подсказки, пример, путь, номер строки и отпечаток файла. Проверьте текст перед отправкой.
- **Индикаторы Claude Code и Codex.** Зелёная точка означает, что локальная интеграция подключена, красная — что она отключена или требует внимания. Прочерк у счётчика означает отсутствие статистики.
- **Тема «Терминал».** Звуки клавиш стали мягче. При смене вкладок, открытии панелей и вводе появились короткие анимации. Звук и анимации можно отключить отдельно.
-->

- ⚡ **Fewer background checks.** GitConnector reuses connection and usage results during bursts of file changes. Connecting or disconnecting an agent updates its indicator immediately.
- **AI hints (Beta).** Enable hints for a project in Settings → AI integrations and start a new Codex or Claude Code session. Agents can leave notes while editing. This uses additional tokens. Hints are off by default.
- **Before and after examples.** Use the lightbulb in Local Changes to search a file or project. The card highlights changes in a formula and links to detected classes and methods. If the file changes, the example stays hidden.
- **Choose what to share.** Search runs locally. After confirmation, repository readers can see the note, example, path, line number and file hash. Review the text before sharing.
- **Claude Code and Codex indicators.** Green means the local integration is connected. Red means it is disconnected or needs attention. A dash means usage data is unavailable.
- **Terminal theme.** Softer typing sounds and short animations accompany tab switches, opening panels and typing. Sounds and animations have separate controls.

## 0.46.2

<!-- short
- Commit times stay visible down to the second, even in a narrow history panel.
- The Terminal theme has a redesigned Git console, optional typing sounds and separate animation controls.
-->
<!-- short-ru
- В истории коммитов время видно до секунды даже на узкой панели.
- В теме «Терминал» обновлена консоль Git. Звуки печати и анимации включаются отдельно.
-->
<!-- ru
- **Время коммитов видно полностью.** В узкой панели остаются часы, минуты и секунды. Наведите указатель на время, чтобы увидеть полную дату.
- **Обновлённая консоль в теме «Терминал».** Команды и результаты теперь проще различать. В разделе «Внешний вид» под выбором темы можно отдельно включить звуки печати и анимации. По умолчанию звук выключен.
-->

- **Commit times stay visible.** Narrow history panels show hours, minutes and seconds. Hover over a time to see the full date.
- **Redesigned Git console in the Terminal theme.** Distinct colours separate commands from output. Under Appearance, use the two switches below the theme picker to control typing sounds and animations independently. Sounds are off by default.

## 0.46.1

<!-- short
- Commit and Push no longer read the whole project again after every restart.
- A slow disk no longer blocks the commit at the conflict-marker check.
-->
<!-- short-ru
- Commit и Push больше не перечитывают весь проект после каждого перезапуска.
- Медленный диск больше не срывает коммит на проверке маркеров конфликта.
-->
<!-- ru
- ⚡ **Коммит не перечитывает весь проект.** Перед коммитом приложение ищет незакрытые маркеры конфликта. После каждого перезапуска оно читало для этого все файлы проекта, а не только изменённые. Теперь результат сохраняется, и полная проверка нужна один раз на проект.
- **Занятый диск реже срывает коммит.** Если полная проверка не укладывалась в две минуты, она начиналась с нуля, и коммит не проходил ни с какой попытки. Теперь у неё до пяти минут. Сама защита прежняя: файлы с маркерами конфликта не попадают ни в Commit, ни в Push.
-->

- ⚡ **A commit no longer reads the whole project.** Before a commit the app looks for leftover conflict markers. After every restart it read all the project's files for that, not only the changed ones. The result is now kept, so the full check is needed once per project.
- **A busy disk is less likely to block a commit.** A full check that did not fit into two minutes started from the beginning, so no attempt could succeed. It now has up to five minutes. The protection itself is unchanged: files with conflict markers get into neither Commit nor Push.

## 0.46.0

<!-- short
- Sync is faster and no longer keeps the project disk busy.
- Force unlock waits for the server, and the file no longer returns to its previous holder.
- New coordination panel: a board by person, one button for a tree view.
- The team radar is a clear table.
-->
<!-- short-ru
- Sync быстрее и больше не держит диск проекта занятым.
- Force Unlock ждёт ответа сервера, и файл не возвращается прежнему владельцу.
- Новая панель координации: доска по людям, дерево одной кнопкой.
- Радар команды стал понятной таблицей.
-->
<!-- ru
- ⚡ **Диск проекта больше не занят постоянно.** Каждая синхронизация писала в репозиторий десятки мелких файлов с принудительным сбросом на диск, а очистка прерывалась следующей синхронизацией и не успевала закончиться. Теперь список блокировок лежит в отдельной маленькой папке и убирает за собой сам.
- ⚡ **Sync быстрее.** Пока ничего не изменилось, приложение задаёт серверу один короткий вопрос и запускает 2 процесса Git вместо 9. Когда изменения есть, передаётся только разница, а не весь список.
- **Force Unlock работает до конца.** Кнопка ждёт ответа сервера и сообщает, что получилось на самом деле. Приложение прежнего владельца не занимает файл снова, пока файл там не изменится, и показывает, кто снял блокировку. Для этого всем в команде нужна версия 0.46.0.
- **Новая панель координации.** Доска показывает файлы по людям: ваши, коллег и ожидающие. Одна кнопка переключает на дерево папок, выбор запоминается. Сверху собрано только то, что требует решения, есть поиск, а настройки убраны под шестерёнку.
- **Радар команды.** Проекты и люди собраны в одну таблицу: сначала проекты, где есть конфликт или общий файл, спокойные ниже.
- **Меньше работы в фоне.** Если за компьютером никого нет, приложение проверяет сервер реже, а тяжёлая очистка репозитория ждёт перерыва в работе.
- **Старый ключ GitLab удаляется с диска.** Ключ от убранной вкладки «Команда» больше не хранится в файле настроек. Если он ещё действует, его стоит отозвать в GitLab.
-->

- ⚡ **The project disk is no longer kept busy.** Every sync wrote dozens of small files into the repository and forced each one to disk, while the cleanup was interrupted by the next sync and never finished. The lock list now lives in a small folder of its own and tidies up after itself.
- ⚡ **Sync is faster.** While nothing has changed, the app asks the server one short question and starts 2 Git processes instead of 9. When something has changed, only the difference travels, not the whole list.
- **Force unlock sees it through.** The button waits for the server's answer and reports what really happened. The previous holder's app does not take the file again until the file changes there, and shows who removed the lock. Everybody in the team needs 0.46.0 for this.
- **A new coordination panel.** The board shows files by person: yours, your teammates' and the ones being waited for. One button switches to a folder tree, and the choice is remembered. Only what needs a decision is gathered at the top, there is a search, and the settings are behind a gear.
- **Team radar.** Projects and people share one table: projects with a conflict or a shared file come first, quiet ones below.
- **Less work in the background.** When nobody is at the computer, the app asks the server less often, and the heavy repository cleanup waits for a break in the work.
- **The old GitLab key is removed from disk.** The key from the retired Team tab is no longer kept in the settings file. If it is still valid, revoke it in GitLab.

## 0.45.4

<!-- short
- Taking, releasing and syncing file locks is faster and starts about 40% fewer Git processes.
- Less load on the computer while the app and Claude Code work with locks.
-->
<!-- short-ru
- Блокировка, снятие и синхронизация файлов идут быстрее: запускается примерно на 40% меньше процессов Git.
- Меньше нагрузки на компьютер, пока приложение и Claude Code работают с блокировками.
-->
<!-- ru
- ⚡ **Блокировки работают быстрее.** Чтобы узнать состояние блокировок, приложение много раз подряд запускало Git ради одной короткой строки. Теперь эта строка читается прямо из файла репозитория, и на взятие, снятие и синхронизацию блокировок уходит примерно на 40% меньше процессов Git.
- **Необычные репозитории обслуживаются по-прежнему.** Если Git хранит эту строку в другом виде, ответ, как и раньше, даёт сам Git.
-->

- ⚡ **Locks work faster.** To learn the state of the locks, the app kept starting Git for one short line. That line is now read straight from the repository's file, so taking, releasing and syncing locks starts about 40% fewer Git processes.
- **Unusual repositories are served as before.** When Git stores that line in another form, Git itself still gives the answer.

## 0.45.3

<!-- short
- A Pull stopped by a conflict can be continued or cancelled in one click; set-aside changes come back by themselves.
- "My version" always keeps your edits.
- Amend warns when the commit is already on the server.
-->
<!-- short-ru
- Pull, остановившийся на конфликте, можно продолжить или отменить одной кнопкой, отложенные правки вернутся сами.
- «Мой вариант» всегда сохраняет ваши правки.
- Amend предупреждает, если коммит уже на сервере.
-->
<!-- ru
- **Выход из конфликта.** Если merge или rebase остановился на конфликте, сверху появляется плашка с кнопками «Продолжить» и «Отменить». Раньше rebase после решения конфликта оставался незавершённым, и закончить его можно было только командой.
- **«Мой вариант» сохраняет ваши правки.** В дополнительной рабочей папке (git worktree) во время rebase и при возврате правок из stash эта кнопка оставляла серверную версию файла.
- **Отложенные перед Pull правки не теряются из виду.** Если Pull остановился на конфликте, приложение сообщает, что правки целы, и возвращает их после «Продолжить» или «Отменить».
- **Предупреждение перед Amend.** Если последний коммит уже на сервере, приложение спрашивает подтверждение: такая замена разводит историю с коллегами.
-->

- **A way out of a conflict.** When a merge or rebase stops on a conflict, a banner at the top offers Continue and Cancel. A rebase used to stay unfinished after its conflicts were resolved and could only be completed with a command.
- **"My version" keeps your edits.** In a linked worktree during a rebase, and when changes came back from a stash, that button kept the server's copy of the file.
- **Changes set aside before Pull stay in sight.** If Pull stops on a conflict, the app says the changes are safe and brings them back after Continue or Cancel.
- **A warning before Amend.** If the last commit is already on the server, the app asks first: replacing it makes history diverge for teammates.

## 0.45.2

<!-- short
- Hand off shows teammate names and the full file path. History marks the current commit, and repository switches show a loading screen while commands pause.
-->
<!-- short-ru
- Hand off показывает имена коллег и полный путь к файлу. В истории виден текущий коммит, а при смене проекта экран загрузки временно блокирует команды.
-->
<!-- ru
- **Передача файла.** В Hand off отображаются имена и аватары из координации. Те, кто ждёт файл, идут первыми. Имя файла и папка показаны отдельно, длинный путь переносится на несколько строк.
- **Текущий коммит.** В списке всех коммитов появилась отметка «Текущий». Она обновляется после checkout, в том числе при переходе между коммитами без смены веток.
- **Открытие проекта.** Экран загрузки показывает название проекта и временно блокирует вкладки, команды и горячие клавиши.
-->

- **File handoff.** The picker shows names and avatars from Coordination. Teammates waiting for the file appear first. The filename has its own line and long folder paths wrap.
- **Current commit.** All Commits marks the checked-out commit, including when switching between commits without changing any branch refs.
- **Opening repositories.** A loading screen names the repository being opened and pauses tabs, commands and shortcuts until the view is ready.

## 0.45.1

<!-- short
- Pushed work no longer stays locked for the team while its author is away, Force unlock is no longer offered on committed work, and Discard is much faster on a busy disk.
-->
<!-- short-ru
- Запушенная работа больше не остаётся заблокированной для команды, пока автора нет, Force unlock не предлагается для закоммиченной работы, а Discard стал намного быстрее на загруженном диске.
-->
<!-- ru
- ⚡ **Запушенные построчные блокировки снимаются без автора.** Любой участник может снять чужую блокировку, если её содержимое уже лежит в общей ветке на сервере. Это правило не действовало для построчных блокировок, а Unity-скрипты блокируются именно построчно. Поэтому если коллега пушил и сразу выключал компьютер, команда до его следующего входа видела десятки блокировок «Committed · not pushed» на работу, которая уже была на сервере. Теперь такие блокировки снимаются при первой же синхронизации любого участника. Блокировка снимается и тогда, когда после пуша в тот же файл успела попасть чужая правка: достаточно, чтобы коммит общей ветки, сделанный после начала блокировки, содержал ровно эти байты. Более старая история не учитывается.
- **Force unlock не предлагается для закоммиченной работы.** Закоммиченная правка уже стала частью истории автора и уйдёт на сервер с его следующим пушем. Принудительное снятие не могло этого отменить: оно только убирало предупреждение, а конфликт оставался. Для таких файлов остаётся «Wait for it».
- ⚡ **Discard на загруженном диске стал быстрее.** Для защиты «Отмены» каждый файл сбрасывался на диск отдельно, а заодно и каждая папка, хотя Windows вообще не умеет сбрасывать папку — такой вызов всегда завершался ошибкой. Пока диск был занят, каждый сброс ждал больше полсекунды, и Discard пяти файлов растягивался на минуту. Теперь сбросы папок на Windows не выполняются, копии для «Отмены» сбрасываются одной серией, а повторный сброс файла, байты которого уже надёжно сохранены, убран: на 5 файлах 12 сбросов вместо 39. Помощник подмены файлов запускается одновременно со снимком. Защита «Отмены» не изменилась.
- **Discard больше не убирает файлы по одному.** Пока шёл Discard, список перерисовывался после каждого подменённого файла, и строки исчезали по одной, как будто приложение подвисло. Теперь список обновляется один раз, когда Discard закончен.
-->

- ⚡ **Pushed line claims are retired without their author.** Any participant may retire a teammate's claim once its recorded content is on the shared branch, but that rule skipped line claims, which is how Unity scripts are claimed. A teammate who pushed and switched the computer off left the team looking at dozens of "Committed · not pushed" claims on work that was already on the server until they came back. Such claims are now retired by the next sync on any machine. This also holds when another edit reached the same file after the push: a commit on the shared branch, made after the claim began, must hold exactly those bytes. Older history is not consulted.
- **Force unlock is no longer offered on committed work.** A committed change is already part of its author's history and reaches the server with their next push. Forcing the claim open could not take that back; it only removed the warning while the conflict stayed. "Wait for it" remains for such files.
- ⚡ **Discard is faster on a busy disk.** Undo protection flushed every file to disk on its own, and every directory too, although Windows cannot flush a directory at all: the call always failed. While the disk was busy each flush waited over half a second, and a five-file Discard took a minute. Directory flushes are now skipped on Windows, Undo copies are flushed as one batch, and a second flush of a file whose bytes were already safely stored is gone: 12 flushes instead of 39 for five files. The file-replacement helper starts while the Undo copy is being made. Undo protection is unchanged.
- **Discard no longer removes files one at a time.** While a Discard ran, the list redrew after each replaced file and rows vanished one by one, as if the app were stalling. The list now refreshes once, when the Discard is done.

## 0.45.0

<!-- short
- A more modern look: pill tabs, indent guides in the file tree, monospace paths and line ranges, a waveform audio preview; a new Terminal theme; the update notice no longer covers the window.
-->
<!-- short-ru
- Более современный вид: вкладки-плашки, направляющие в дереве файлов, моноширинные пути и строки, волна вместо аудиоплеера; новая тема «Терминал»; уведомление об обновлении больше не закрывает окно.
-->
<!-- ru
- **Обновлённый вид.** Те же цвета, но спокойнее оформление: вкладки проектов стали плашками, у активного пункта меню и выбранного файла появилась акцентная полоска, тонкие направляющие показывают вложенность папок в дереве. Пути, номера строк, счётчики и ветки набраны моноширинным шрифтом, буквы статуса M/D/A стали цветными без плашек, а Amend — переключателем.
- **Волна вместо аудиоплеера.** Звуковой файл показывается своей волной: видно, где звук и насколько он громкий. Клик по волне переносит воспроизведение в это место.
- **Тема «Терминал».** Почти чёрный фон, зелёный акцент и моноширинный шрифт во всём интерфейсе. Выбирается в Настройки → Внешний вид.
- **Обновление не перекрывает работу.** Сообщение о новой версии появляется карточкой в правом нижнем углу, а не окном поверх всего приложения.
- **Иконка C#-файлов в розовой теме.** Она была белой на светлом фоне и не была видна.
-->

- **A refreshed look.** The same colours with quieter chrome: project tabs are pills, the active menu item and the selected file carry an accent bar, and thin guides show folder nesting in the file tree. Paths, line numbers, counts and branches use a monospace face, the M/D/A status letters are coloured text without boxes, and Amend is a switch.
- **A waveform instead of the audio player.** An audio file shows its waveform, so you can see where the sound is and how loud it gets. Clicking the waveform jumps playback there.
- **Terminal theme.** A near-black background, a green accent and monospace throughout. Choose it in Settings → Appearance.
- **Updates no longer cover your work.** A new version is announced by a card in the bottom-right corner instead of a dialog over the whole app.
- **C# file icon in the Rose theme.** It was white on a light background and could not be seen.

## 0.44.1

<!-- short
- C# scripts in Unity are locked by lines again, not as whole files; faster start after an update; the commit being viewed is marked and Pull is hidden; avatars and colours show without GitLab sign-in.
-->
<!-- short-ru
- C#-скрипты в Unity снова блокируются по строкам, а не целиком; запуск после обновления легче; открытый коммит отмечен, Pull скрыт; аватар и цвет видны без входа в GitLab.
-->
<!-- ru
- **C#-скрипты в Unity блокируются по строкам.** Каждый скрипт в Assets/ лежит рядом со своим .meta, и из-за этой пары любая правка .cs блокировала весь файл. Теперь заявка снова покрывает только изменённые строки, и коллеги могут работать в других методах того же файла. Пара по-прежнему защищена: пока у коллеги заняты строки скрипта, его .meta не редактируется.
- ⚡ **Запуск и перезапуск после обновления легче.** Фоновые проекты больше не начинают проверку все сразу через долю секунды после открытия окна: первая ждёт 20 секунд, остальные идут по одной. Прогрев индекса Git помнит время последнего запуска и не обходит заново всё дерево Unity после каждого перезапуска. Из установки убраны языки Chromium, кроме английского и русского, поэтому обновление записывает на диск почти на 50 МБ меньше.
- **Видно, на каком коммите вы находитесь.** Во время просмотра старого коммита его строка подсвечена в истории и отмечена меткой HEAD, а Pull не предлагается, пока вы не вернётесь на ветку.
- **Аватар и цвет ника без аккаунта GitLab.** Оформление профиля передаётся вместе с присутствием, поэтому коллеги видят выбранный цвет и аватар по умолчанию, даже если вход в GitLab недоступен. Для таких участников в Sync указано, что аккаунт GitLab не подтверждён.
- **Понятнее, почему не удаётся войти в GitLab.** Если GitLab недоступен из-за региональной блокировки или сети, сообщение говорит об этом прямо и напоминает, что замки и Sync продолжают работать.
- **Подготовка больших файлов к отправке не срывается.** Если во время подготовки LFS другая программа запускала `git status` и Git обновлял в индексе только отметки времени, подготовка отменялась. Теперь сравниваются сами проиндексированные файлы, а настоящее изменение индекса по-прежнему её останавливает.
-->

- **C# scripts in Unity are locked by lines.** Every script under Assets/ sits next to its .meta, and that pair made every .cs edit lock the whole file. A claim now covers only the changed lines again, so teammates can work in other methods of the same file. The pair stays protected: while a teammate holds lines in a script, its .meta cannot be edited.
- ⚡ **Lighter start and restart after an update.** Background projects no longer all start checking a fraction of a second after the window opens: the first waits 20 seconds and the rest follow one at a time. The Git index warm-up remembers when it last ran and no longer walks the whole Unity tree after every restart. Chromium languages other than English and Russian are left out of the install, so an update writes almost 50 MB less to disk.
- **The commit you are on is visible.** While an old commit is open, its row is highlighted in the history and marked HEAD, and Pull is not offered until you return to the branch.
- **Avatar and name colour without a GitLab account.** Profile styling travels with presence, so teammates see the chosen colour and a default avatar even when GitLab sign-in is unavailable. Such participants are marked in Sync as not confirmed with GitLab.
- **Clearer GitLab sign-in failures.** When GitLab is unreachable because of a regional block or the network, the message says so and notes that locks and Sync keep working.
- **Large-file preparation is no longer cut short.** A `git status` from another program during LFS preparation could rewrite only file timestamps in the index, and preparation was abandoned. The staged entries themselves are now compared, and a real change to the index still stops it.

## 0.44.0

<!-- short
- Checkout of any commit from All Commits, with local changes put aside and restored on return; teammates are recognised by their GitLab account, with the Owner badge; faster releases.
-->
<!-- short-ru
- Checkout любого коммита из «Все коммиты»: изменения откладываются и возвращаются при возврате; участники узнаются по аккаунту GitLab с меткой Owner; выпуски быстрее.
-->
<!-- ru
- **Checkout коммита.** Правый клик по коммиту в «Все коммиты» → «Checkout этого коммита» открывает проект таким, каким он был в этом коммите. Незакоммиченные изменения, включая новые файлы, временно откладываются, а плашка сверху возвращает на прежнюю ветку и восстанавливает их. Правки, сделанные на старом коммите, не смешиваются с вашей работой и остаются в списке stash. Пока открыт старый коммит, файлы не заявляются.
- **Участники узнаются по аккаунту GitLab.** Установка, которая ни разу не входила в GitLab, теперь связывается с аккаунтом по журналу push-событий проекта: сервер сам указывает, какой аккаунт публиковал её присутствие. У владельца проекта появляется метка Owner, а старые неактивные записи того же человека, без замков, сворачиваются в одну строку.
- ⚡ **Выпуски быстрее.** Независимые группы проверок выпуска идут параллельно, а не друг за другом, и набор, уже проверенный на собранном приложении, не запускается повторно.
-->

- **Checkout of a commit.** Right-click a commit in All Commits → "Checkout this commit" shows the project as it was at that commit. Uncommitted changes, new files included, are put aside, and the banner at the top returns to the previous branch and restores them. Edits made while on the old commit are never mixed into your work and stay in the stash list. No files are claimed while an old commit is open.
- **Participants are recognised by their GitLab account.** An installation that never signed in to GitLab is now tied to its account through the project's push log: the server itself says which account published its presence. The project owner gets the Owner badge, and older idle records of the same person that hold no locks fold into one row.
- ⚡ **Faster releases.** Independent release check groups run side by side instead of one after another, and a suite already proven against the built app is not run a second time.

## 0.43.10

<!-- short
- Fewer "could not confirm publication" warnings, with the reason named; files outside the project can be written; leftover temporary Git packs are cleaned up.
-->
<!-- short-ru
- Реже предупреждение «не удалось подтвердить публикацию», и в нём указана причина; файлы вне проекта можно записывать; брошенные временные пакеты Git удаляются.
-->
<!-- ru
- **Реже «не удалось подтвердить публикацию».** Отправка заявки обрывалась через 6 секунд, хотя на обычном соединении она занимает 3–7 секунд, и часто уже успевала дойти до сервера. Теперь на неё отводится до 12 секунд, а после обрыва одна быстрая проверка сервера подтверждает, что заявка дошла. В оставшихся предупреждениях указана причина: таймаут сервера, занятый диск или код ошибки Git.
- **Запись файлов вне проекта больше не блокируется.** Заметки и временные файлы за пределами репозитория не координируются, поэтому теперь проходят без отказа. Ссылки, уводящие за пределы проекта, и вложенные репозитории по-прежнему отклоняются, и в отказе указана причина.
- ⚡ **Мусор от прерванного обслуживания Git удаляется.** Прерванная перепаковка оставляла временные пакеты по сотням мегабайт и блокировку multi-pack-index. Через час, если ни один процесс Git не мог их писать, они удаляются, а прерванная перепаковка повторяется всё реже. Просроченные ожидания в локальной очереди отложенных правок удаляются через сутки.
-->

- **Fewer "could not confirm publication" warnings.** A claim upload was cut off after 6 seconds although it takes 3-7 seconds on a healthy connection, and it had often reached the server already. It now gets up to 12 seconds, and after a cut-off one quick read of the server confirms that the claim landed. The remaining warnings name the reason: a server timeout, a busy disk or a Git exit code.
- **Writing files outside the project is no longer refused.** Notes and scratch files outside the repository are not coordinated, so they now pass. Links that lead outside the project and nested repositories are still refused, and the refusal names why.
- ⚡ **Leftovers of interrupted Git maintenance are removed.** An interrupted repack left temporary packs of hundreds of megabytes and a multi-pack-index lock behind. After an hour, when no Git process could still be writing them, they are removed, and an interrupted repack is retried less and less often. Timed-out waits in the local deferred-edit queue are dropped after a day.

## 0.43.9

<!-- short
- Files changed by a script or shell command are now claimed at the end of the AI turn, and a C# conflict where both sides only added members can be resolved with "Keep both additions".
-->
<!-- short-ru
- Файлы, изменённые скриптом или командой, теперь заявляются в конце хода ИИ, а конфликт C#, где обе стороны только добавили члены класса, решается кнопкой «Оставить оба добавления».
-->
<!-- ru
- **Правки в обход редактора больше не остаются невидимыми.** Проверка замков срабатывает на инструментах редактирования, а файл, переписанный скриптом или командой оболочки, проходил мимо неё: коллега не видел, что файл занят, и правил то же место. Теперь в конце каждого хода ИИ изменённые файлы без заявки заявляются автоматически, а сессия получает предупреждение — с названием файла, если он занят другим участником.
- **«Оставить оба добавления» для конфликтов C#.** Когда вы и коллега добавили по новому методу или полю в одно и то же место класса, Git останавливается, хотя оба изменения нужны. Если каждая сторона только добавила код и ничего не меняла и не удаляла, в окне конфликта появляется кнопка, которая называет добавляемые члены и после подтверждения оставляет оба, сохраняя переводы строк файла. Любой другой конфликт остаётся решать человеку.
-->

- **Edits made outside the editor no longer go unseen.** Lock checks run on the edit tools, and a file rewritten by a script or a shell command passed them by: a teammate could not see the file was taken and edited the same spot. At the end of every AI turn, changed files without a claim are now claimed automatically, and the session is told so, naming the file if another participant holds it.
- **"Keep both additions" for C# conflicts.** When you and a teammate each added a method or field at the same spot of a class, Git stops although both changes are needed. If each side only added code and changed or removed nothing, the conflict view offers a button that names the members being added and, once confirmed, keeps both, preserving the file's line endings. Every other conflict is still left to the person.

## 0.43.8

<!-- short
- The same machine no longer turns into a second teammate after its settings file is rewritten; earlier duplicate keys of this installation are merged into one row.
-->
<!-- short-ru
- Один компьютер больше не превращается во второго участника после перезаписи файла настроек; прежние ключи этой установки сливаются в одну строку.
-->
<!-- ru
- ⚡ **Один компьютер — один участник.** Две записи настроек проекта, сделанные одновременно, могли использовать один временный файл, а неудачное чтение настроек принималось за их отсутствие. Тогда приложение выдавало установке новый ключ и сохраняло его поверх прежнего: коллеги видели второго человека с вашим именем, иногда с вашей же блокировкой, а настроенное имя и роль к нему не привязывались. Теперь каждая запись идёт через свой временный файл, настройки, которые не удалось прочитать, никогда не перезаписываются, а при любой смене ключа прежний остаётся привязанным к установке — следующая синхронизация объединяет строки и переносит блокировки.
-->

- ⚡ **One machine, one teammate.** Two simultaneous saves of a project's settings could share one temporary file, and a failed settings read was taken as "no settings". The app then minted a new key for the installation and saved it over the old one: teammates saw a second person with your name, sometimes holding your own lock, and the customised name and role did not attach to it. Each save now uses its own temporary file, settings that cannot be read are never overwritten, and any change of key keeps the earlier one linked to this installation, so the next Sync merges the rows and moves the locks.

## 0.43.7

<!-- short
- The team list no longer shows a second copy of you that was published before the profile was read.
-->
<!-- short-ru
- Список команды больше не показывает вторую копию вас, опубликованную до чтения профиля.
-->
<!-- ru
- ⚡ **Временная запись первого запуска больше не выглядит как участник.** В первые секунды, пока профиль не прочитан, приложение работает под анонимным ключом. Если запись присутствия под этим ключом успевала уйти в общий реестр с первой успешной синхронизацией, все участники видели второго человека с вашим именем, «активного N часов назад» и работающего с веткой по умолчанию. Анонимный ключ никогда не является человеком, поэтому его неподтверждённая запись присутствия больше не даёт строку в списке команды — ни у вас, ни у коллег. Блокировки и очередь под таким ключом по-прежнему видны, ничего не скрывается.
-->

- ⚡ **A first-start placeholder no longer looks like a teammate.** For the first seconds, before the profile is read, the app runs under an anonymous key. If a heartbeat under that key reached the shared registry with the first successful Sync, everyone saw a second person with your name, "active N hours ago" and resolving against the default branch. An anonymous key is never a person, so its unverified heartbeat no longer produces a team row, for you or for your teammates. Locks and queue entries under such a key are still shown; nothing is hidden.

## 0.43.6

<!-- short
- Sync works again on projects whose address has no `.git` suffix, the team list no longer shows you twice after a first start, and Sync no longer waits on helper processes or starts Git's own background repack.
-->
<!-- short-ru
- Синхронизация снова работает в проектах, чей адрес записан без `.git`, список команды больше не показывает вас дважды после первого запуска, а синхронизация не ждёт вспомогательные процессы и не запускает фоновую перепаковку Git.
-->
<!-- ru
- ⚡ **Синхронизация работает с адресом без `.git`.** GitLab отвечает на такой адрес перенаправлением, а авторизованный запрос намеренно не следует перенаправлениям, чтобы учётные данные не ушли на другой адрес. Поэтому каждая синхронизация в таком проекте завершалась ошибкой HTTP 301, и блокировки не публиковались. Теперь запрос сразу идёт на канонический адрес с `.git`, а учётные данные по-прежнему привязаны только к нему. Настройки репозитория менять не нужно.
- ⚡ **Вы больше не видите себя в команде дважды.** При первом запуске приложение регистрируется под временным именем, пока не прочитан профиль. Если эта запись успевала попасть в реестр, после смены имени она оставалась отдельным «участником» с вашим именем. Теперь неопубликованная временная запись и все прежние имена этой установки считаются вашими и сливаются в одну строку.
- ⚡ **Синхронизация не запускает фоновую перепаковку Git.** Авторизованные получение и отправка реестра собирают окружение Git заново и теряли запрет на встроенное автообслуживание. После каждой синхронизации Git мог запустить перепаковку всего хранилища, которая часами занимала диск.
- **Завершённая команда Git не ждёт чужой вывод.** Вспомогательный процесс, оставленный Git, наследовал его вывод, и приложение ждало закрытия этого вывода до предела времени — в строке состояния это было видно как «ожидание закрытия вывода вспомогательных процессов». Теперь после короткой паузы вывод закрывается, и команда завершается.
- **Закрытое приложение не оставляет работающий Git.** Фоновая синхронизация запускает Git внутри приложения, и при выходе во время синхронизации он продолжал работать без родителя — один такой процесс после закрытия окна ещё два часа перепаковывал другой проект. Теперь при выходе завершаются процессы Git, запущенные самим приложением; установщик обновления и посторонние процессы это не затрагивает.
- **Переключение репозитория видно сразу.** Пока открытая вкладка обновляет данные, сверху на ней бежит полоска, поэтому сохранённое состояние, которое вот-вот обновится, не выглядит ни зависшим, ни окончательным.
-->

- ⚡ **Sync works with an address that has no `.git`.** GitLab answers such an address with a redirect, and an authenticated request deliberately follows no redirect so its credential cannot travel to another address. Every Sync in such a project therefore failed with HTTP 301 and no lock was published. The request now goes straight to the canonical `.git` address, and the credential is still scoped to it alone. The repository settings need no change.
- ⚡ **You no longer appear twice in the team.** On a first start the app registers under a temporary name until the profile is read. If that record reached the registry, it stayed behind as a separate "participant" with your name once the real one was set. An unpublished temporary record and every earlier name of the same installation now count as yours and merge into one row.
- ⚡ **Sync no longer starts Git's background repack.** An authenticated registry fetch or push rebuilds Git's environment from scratch and lost the setting that keeps Git's built-in auto-maintenance off. After a Sync, Git could start a whole-store repack that held the disk for hours.
- **A finished Git command no longer waits for someone else's output.** A helper process Git left running inherited its output, and the app waited for that output to close until the deadline, shown in the status bar as "waiting for helper output to close". After a short drain the output is now closed and the command finishes.
- **A closed app no longer leaves Git running.** Background sync runs Git inside the app, and quitting during a sync left that Git running without a parent — one kept repacking another project for two hours after the window closed. On exit the app now ends the Git processes it started itself; the update installer and unrelated processes are not touched.
- **A repository switch shows at once.** While the open tab refreshes its data, a bar runs across its top, so a saved view about to be refreshed never looks frozen or final.

## 0.43.5

<!-- short
- Sync no longer times out while background maintenance holds the disk: maintenance now yields the moment you act, stops grinding on an oversized object store, and Sync no longer waits behind staging or a branch switch. Large lock-registry writes stay packed instead of making thousands of loose files.
-->
<!-- short-ru
- Синхронизация больше не падает по таймауту, пока диск занят фоновым обслуживанием: обслуживание уступает диск при первом же действии и перестаёт бесконечно перебирать разросшееся хранилище объектов, а синхронизация не ждёт в очереди за подготовкой и переключением ветки.
-->
<!-- ru
- ⚡ **Фоновое обслуживание уступает диск.** Перепаковка всего хранилища могла занимать медленный диск часами: процессор при этом почти не нагружен, но любая операция рядом стоит в очереди к диску. Теперь такой проход прерывается при первом же действии пользователя, а также перед получением и отправкой данных: до завершения он ничего не публикует, поэтому прерывание не теряет результат. Повторная попытка — не раньше чем через 10 минут.
- ⚡ **Обслуживание больше не перебирает разросшееся хранилище бесконечно.** На «слишком много несвязанных объектов» встроенное обслуживание отвечает перепаковкой всего хранилища, которая обязана перечислить каждый объект и не сохраняет ничего, если её прервать. В проекте, где таких объектов больше миллиона, проход не завершался никогда и занимал единственный слот обслуживания — остальные проекты не обслуживались вовсе. Теперь размер хранилища оценивается по выборке каталогов, и при переполнении выполняется только ограниченный и прерываемый шаг: удаление несвязанных копий объектов, которые уже лежат в пакете. Такое хранилище требует разовой осознанной чистки, а не бесконечного фона.
- ⚡ **Синхронизация не стоит в очереди за записью в индекс.** Она меняет только реестр блокировок и никогда не читает и не пишет индекс Git. Раньше общая очередь мешала в обе стороны: подготовка файлов ждала весь сетевой бюджет синхронизации, а синхронизация тратила это ожидание внутри своего предела в 20 секунд на шаг и сообщала о таймауте, которого не было.
- ⚡ **Крупная запись реестра снова упаковывается.** Порог отказа от упаковки был настолько низким, что в проектах с несколькими десятками пакетов каждая запись создавала отдельный файл на каждую запись реестра — именно там, где хранилище объектов и без того было слишком большим для обслуживания. Порог поднят, и такая запись снова укладывается в один пакет.
- **Брошенные временные файлы индекса убираются.** Если процесс Git снимали по таймауту или при выходе между записью и переименованием, в `.git` оставался файл блокировки временного индекса, и его никто не удалял. Теперь он удаляется сразу, а накопившиеся ранее — при первой записи реестра.
- **Разогрев кэша состояния выполняется раз в сессию.** Полный обход неотслеживаемых файлов — это десятки тысяч каталогов в большом проекте. Он нужен как кэш, а не как восстановление, и повторять его каждым фоновым проходом незачем.
-->

- ⚡ **Background maintenance gives the disk back.** A whole-store repack could hold a slow disk for hours: it uses almost no CPU, yet everything beside it queues for I/O. Such a pass is now interrupted by the first thing you do, and before a fetch or a push. It publishes nothing until it completes, so interrupting it loses no result, and it is not retried for at least ten minutes.
- ⚡ **Maintenance no longer grinds on an oversized object store.** Built-in maintenance answers "too many loose objects" with a whole-store repack, which must enumerate every object and keeps nothing if it is interrupted. In a project holding over a million of them the pass never finished and owned the single maintenance slot, so no other project was maintained at all. The store is now sized from a sample of its fanout directories, and beyond that size only the bounded, resumable step runs: dropping loose copies of objects a pack already holds. A store that far gone needs one deliberate cleanup, not an endless background one.
- ⚡ **Sync no longer queues behind an index writer.** It changes only the lock registry and never reads or writes the Git index. The shared queue blocked both ways: staging waited out a sync's whole network budget, and a sync spent that wait inside its own twenty-second-per-step ceiling and reported a timeout it never had.
- ⚡ **A large registry write is packed again.** The ceiling that disabled packed writes was low enough that a project with a few dozen packs created one separate file per registry record instead — in exactly the repositories whose object store was already too big to maintain. The ceiling is raised, and such a write lands in one pack again.
- **Leftover temporary index files are removed.** A Git process killed by a timeout or by quitting, between writing a temporary index and renaming it, left its lock file behind in `.git`, and nothing ever removed it. It is now removed immediately, and ones that accumulated earlier are swept on the first registry write.
- **The status cache warm-up runs once per session.** A full untracked-file walk covers tens of thousands of directories in a large project. It is a cache rather than a repair, and there is no reason to repeat it on every background pass.

## 0.43.4

<!-- short
- Projects without a remote work again: the app no longer locks and releases every unchanged file in an endless loop, and a stale Git lock left after a crash no longer stops lock updates. Both kept the disk busy and made the project hang on loading.
-->
<!-- short-ru
- Проекты без удалённого репозитория снова работают: приложение больше не блокирует и не освобождает все неизменённые файлы по кругу, а брошенный после сбоя файл блокировки Git больше не останавливает обновление блокировок. Оба сбоя нагружали диск, и проект зависал на загрузке.
-->
<!-- ru
- ⚡ **Проект без удалённого репозитория больше не крутится по кругу.** В таком проекте список «ещё не отправленных» файлов состоял из всех файлов репозитория. Приложение блокировало их пачками по 32, а фоновая очистка тут же освобождала неизменённые, и так бесконечно: запись блокировок каждые несколько секунд, занятый диск и зависшая загрузка истории. Без общей ветки неотправленной работы нет, и автоматически блокируются только реально изменённые файлы.
- ⚡ **Брошенная блокировка реестра больше не грузит диск.** Если Git аварийно завершился во время записи, в проекте оставался файл блокировки реестра. Автоматически он снимался только при получении данных с сервера, поэтому в проекте без удалённого репозитория каждая фоновая проверка заново упаковывала все блокировки, пыталась их записать и получала отказ. Теперь такой файл старше минуты, который не держит ни один процесс Git, убирается в карантин прямо при записи. Если снять его нельзя, запись отказывает сразу, без повторной работы, а новая попытка снять блокировку делается не чаще раза в 5 минут.
-->
- ⚡ **A project without a remote no longer spins in a loop.** There the list of "not yet published" files held every file in the repository. The app claimed them 32 at a time and background cleanup released the unchanged ones right away, forever: a lock write every few seconds, a busy disk and history that never finished loading. With no shared branch there is no unpublished work, so only files that actually changed are claimed automatically.
- ⚡ **A stale registry lock no longer keeps the disk busy.** When Git crashed mid-write, a registry lock file stayed in the project. It was repaired only while fetching from the server, so in a project without a remote every background pass re-packed all locks, tried to write them and failed. Such a file, older than a minute and held by no Git process, is now quarantined right in the write path. When it cannot be removed, the write fails at once without redoing the work, and repair is retried at most every 5 minutes.

## 0.43.2

<!-- short
- The app no longer keeps a hard drive busy while idle: unchanged locked files are not re-read on every sync, inactive projects sync every few minutes, and a minimized window polls rarely.
-->
<!-- short-ru
- Приложение больше не нагружает жёсткий диск в простое: неизменённые заблокированные файлы не перечитываются при каждой синхронизации, неактивные проекты синхронизируются раз в несколько минут, свёрнутое окно опрашивает редко.
-->
<!-- ru
- ⚡ **Тихий диск в простое.** Каждая синхронизация заново читала целиком каждый файл с автоматической блокировкой, чтобы понять, изменился ли он. В проектах Unity это текстуры, звук и сцены: сотни мегабайт каждые несколько секунд, и медленный HDD оставался загруженным, даже когда приложение было свёрнуто. Теперь файл перечитывается, только если изменились его размер, время изменения или идентификатор, как это делает сам Git для индекса. Файлы, изменённые в последние секунды, всегда перечитываются.
- ⚡ **Неактивные проекты не мешают активному.** Сохранённые проекты, которые не открыты на экране, синхронизируются раз в 5 минут и полностью проверяются раз в 15 минут вместо 30 и 60 секунд. Сохранение файла в таком проекте по-прежнему сразу запускает его проверку.
- **Редкий опрос в фоне.** Свёрнутое или спрятанное в трей окно опрашивает репозиторий раз в 2 минуты, окно за другими окнами — раз в 30 секунд. При возвращении в приложение данные обновляются сразу, а ожидание освобождения файла по-прежнему проверяется каждые 2 секунды.
- **Меньше лишних обновлений от сборок.** Папки сборок (`Build`, `Builds`, `dist`), служебные папки IDE, вложенные `Library`, `Temp` и `obj`, а также перегенерируемые Unity файлы `.csproj` и `.sln` больше не запускают обновление списка изменений. Содержимое `Assets/` по-прежнему отслеживается полностью.
- **Кэш неотслеживаемых файлов Git.** Фоновое обслуживание один раз за сеанс обновляет кэш индекса и включает untracked cache Git, поэтому последующие проверки состояния не обходят заново каждую папку проекта.
-->
- ⚡ **A quiet disk while idle.** Every sync read each automatically locked file in full to find out whether it had changed. In Unity projects those are textures, audio and scenes: hundreds of megabytes every few seconds, keeping a slow hard drive busy even with the app minimized. A file is now read again only when its size, modification time or file identity changes, the same rule Git uses for its index. Files changed within the last few seconds are always read again.
- ⚡ **Inactive projects stay out of the way.** Saved projects that are not on screen sync every 5 minutes and run a full check every 15 minutes instead of every 30 and 60 seconds. Saving a file in such a project still starts its check right away.
- **Poll rarely in the background.** A minimized window or one hidden in the tray polls every 2 minutes, a window behind others every 30 seconds. Returning to the app refreshes immediately, and waiting for a file to be released is still checked every 2 seconds.
- **Fewer refreshes from builds.** Build folders (`Build`, `Builds`, `dist`), IDE state, nested `Library`, `Temp` and `obj` folders, and the `.csproj` and `.sln` files Unity regenerates no longer trigger a refresh of the change list. Everything under `Assets/` is still watched.
- **Git untracked cache.** Background maintenance refreshes the index stat cache once per session and enables Git's untracked cache, so later status checks no longer walk every project folder again.

## 0.43.0

<!-- short
- Stage writes large selections as one compressed pack instead of thousands of loose files, about 20 times faster on a busy hard drive.
- Git housekeeping no longer delays Commit, Fetch or Pull and recovers from an abandoned lock in the background.
-->
<!-- short-ru
- Stage записывает большие наборы одним сжатым pack-файлом вместо тысяч отдельных файлов, на загруженном HDD примерно в 20 раз быстрее.
- Обслуживание Git больше не задерживает Commit, Fetch и Pull и в фоне восстанавливается после брошенной блокировки.
-->
<!-- ru
- ⚡ **Быстрый Stage больших наборов файлов.** Содержимое выбранных файлов записывается в репозиторий одним сжатым pack-файлом вместо отдельного файла на каждый объект. На загруженном жёстком диске с проверкой антивирусом добавление 108 файлов общим объёмом 66 МБ сократилось с 94 до 4 секунд. Индекс по-прежнему обновляет сам Git, поэтому результат совпадает с обычным `git add`, включая преобразование окончаний строк. Файлы с фильтрами (например, LFS), небольшие наборы и файлы, изменившиеся во время записи, проходят прежним путём.
- ⚡ **Commit без ожидания обслуживания.** Git больше не запускает автоматическое обслуживание репозитория в конце Commit, Fetch и Pull, где оно могло занимать минуты и обрываться по тайм-ауту. Обслуживание выполняется в фоне с пониженным приоритетом, по одному репозиторию за раз и только когда приложение не записывает в этот репозиторий.
- **Восстановление после брошенной блокировки.** Прерванное обслуживание могло оставить lock-файл, после которого Git молча переставал упаковывать объекты, и репозиторий накапливал сотни тысяч отдельных файлов. Такой lock-файл удаляется, только если он старше 10 минут, не менялся во время проверки и ни один процесс Git не может быть его владельцем. Временные pack-файлы завершившихся процессов старше часа тоже удаляются. Первое обслуживание запущенного репозитория на HDD может занять заметное время, но идёт в фоне.
- ⚡ **Быстрая проверка маркеров конфликтов перед Commit.** Для файлов, не изменившихся относительно последнего коммита, используется уже проверенный результат; заново читаются только изменённые файлы. Найденные маркеры по-прежнему блокируют Commit, в том числе старые маркеры в неизменённых файлах.
- **Надёжная запись pack-файлов.** Исправлен параметр синхронизации с диском при массовом добавлении. Из-за неверного имени Git пропускал его и не гарантировал сохранность метаданных pack-файлов при сбое питания.
-->
- ⚡ **Stage large selections quickly.** Selected file contents are written into the repository as one compressed pack instead of one file per object. On a busy hard drive with antivirus scanning, staging 108 files totalling 66 MB dropped from 94 to 4 seconds. Git itself still updates the index, so the result matches a plain `git add`, line-ending conversion included. Filtered files (such as LFS), small selections and files that change during the write take the previous path.
- ⚡ **Commit without waiting for housekeeping.** Git no longer runs automatic repository maintenance at the end of Commit, Fetch and Pull, where it could take minutes and be cut off by a timeout. Maintenance runs in the background at low priority, one repository at a time, and only while the app is not writing to that repository.
- **Recover from an abandoned maintenance lock.** Interrupted maintenance could leave a lock file that silently stopped Git from packing objects, letting a repository pile up hundreds of thousands of loose files. Such a lock is removed only when it is older than 10 minutes, unchanged during the check, and no Git process can own it. Temporary packs of exited processes older than an hour are removed as well. The first maintenance of a neglected repository on a hard drive can take a while, but it runs in the background.
- ⚡ **Check conflict markers before Commit quickly.** Files unchanged since the last commit reuse their verified result; only changed files are read again. Markers still block Commit, including old markers in unchanged files.
- **Write packs durably.** A disk synchronisation setting used during bulk staging is corrected. Git ignored its misspelled name and did not guarantee pack metadata survived a power loss.

## 0.42.14

<!-- short
- AI lock checks recover automatically from an orphaned Git registry reference lock.
- Fresh server verification and teammate file protection remain required.
-->
<!-- short-ru
- Автовосстановление проверки замков ИИ при зависшем служебном lock-файле Git.
- Актуальные замки проверяются на сервере; защита чужих файлов сохраняется.
-->
<!-- ru
- **Восстановление проверки замков.** Зависший служебный lock-файл ссылки реестра Git больше не требует постоянного перезапуска приложения. В Windows проверяются возраст и неизменность файла, отсутствие работающего владельца Git и возможность исключительного доступа. Подтверждённый зависший файл сохраняется в служебном карантине, затем замки заново запрашиваются с сервера.
- **Защита работы команды.** Восстановление не снимает замки участников, не меняет рабочие файлы и не затрагивает индекс Git. Свежий или используемый lock-файл остаётся на месте. Без успешной проверки сервера запись по-прежнему запрещена.
- ⚡ **Меньше лишнего ожидания.** При занятой служебной ссылке убраны повторные заведомо неуспешные запросы. Для этой ошибки показывается точная причина вместо предложения повторно войти в аккаунт.
-->
- **Recover lock verification.** An orphaned Git registry reference lock no longer requires repeated application restarts. On Windows, recovery verifies age, unchanged bytes, absence of a potential Git owner and exclusive file access. The confirmed orphan is quarantined before requesting fresh locks from the server.
- **Preserve team protection.** Recovery never releases teammate claims, edits working files or touches the Git index. Fresh or in-use reference locks remain intact. Writes still require successful server verification.
- ⚡ **Avoid redundant waits.** A blocked registry reference no longer triggers repeated doomed fetches. Its precise local cause replaces misleading sign-in advice.

## 0.42.13

<!-- short
- Connect projects to repositories with existing history: review files and choose local or server versions before setup.
- More than 50 collisions require confirmation; backups and freshness checks protect local work.
-->
<!-- short-ru
- Подключение к репозиторию с историей: сравнение файлов и выбор локальной или серверной версии.
- При более чем 50 совпадениях требуется подтверждение. Резервные копии и повторная проверка защищают свежие правки.
-->
<!-- ru
- **Понятные последствия подключения.** Файлы на сервере сравниваются с существующим проектом до настройки Git. Видно, что добавится, что совпадает и где версии различаются. История коммитов сохраняется; Commit и Push остаются отдельными действиями.
- **Выбор версий.** Поиск, страницы по 50 файлов и просмотр двух версий помогают выбрать локальный или серверный вариант. Для более чем 50 различающихся файлов предлагается отдельное клонирование или подтверждённое продолжение вручную.
- **Сохранность правок.** Перед применением повторно проверяются локальные файлы и серверная ветка. Заменяемые локальные версии сохраняются в резервной копии; небезопасные пути требуют отдельного клонирования.
-->
- **Review connection consequences.** Server files are compared with the existing project before Git setup. Additions, identical files and differing versions are listed. Complete commit history is preserved; Commit and Push remain separate actions.
- **Choose file versions.** Search, 50-file pages and two-sided previews help select local or server content. More than 50 differing files offer separate cloning or explicitly confirmed manual continuation.
- **Preserve local work.** Local files and the server branch are rechecked before application. Replaced local versions are backed up; unsafe paths require a separate clone.

## 0.42.12

<!-- short
- Connect an existing project without Git to an empty GitHub or GitLab repository from the + menu.
- Review your files, create the first commit and Push from GitConnector.
-->
<!-- short-ru
- Новый пункт в меню «+» подключает проект без Git к пустому репозиторию GitHub или GitLab.
- Проверьте файлы, создайте первый коммит и нажмите Push в GitConnector.
-->
<!-- ru
- **Подключение существующего проекта.** В меню «+» появился третий пункт «Подключить проект к Git…». Укажите ссылку на пустой репозиторий GitHub или GitLab и выберите папку проекта. Приложение проверит доступ, создаст локальный Git с веткой main, настроит origin и откроет «Локальные изменения».
- **Контроль первой публикации.** Существующие файлы сохраняются. Выберите нужные файлы, создайте первый коммит и нажмите Push. Папки с уже существующими данными Git и репозитории с коммитами на сервере получают понятное объяснение, чтобы выбрать подходящее действие.
-->
- **Connect an existing project.** The + menu now includes Connect a project to Git. Enter an empty GitHub or GitLab repository URL and choose the existing project folder. GitConnector verifies access, initializes Git on main, configures origin and opens Local Changes.
- **Control the first publication.** Existing files are preserved. Review the files, create the first commit and Push. Folders containing Git metadata and remote repositories containing commits receive a clear explanation for choosing the appropriate workflow.

## 0.42.11

<!-- short
- Discard immediately clears restored files from Local Changes, including Windows line endings.
- Existing staged work and recoverable Undo are preserved.
-->
<!-- short-ru
- После Discard восстановленные файлы сразу исчезают из локальных изменений, включая файлы с Windows-переводами строк.
- Сохраняются staged-правки и возможность вернуть отменённые изменения.
-->
<!-- ru
- **Корректный результат Discard.** После безопасного восстановления файла обновляется статистика индекса Git. Преобразование LF/CRLF больше не оставляет восстановленные материалы и другие текстовые файлы в списке изменений при пустом diff.
- **Сохранность работы.** Обновление метаданных выполняется под блокировкой индекса. Уже добавленные в индекс версии и посторонние правки сохраняются. Копия для Undo позволяет вернуть точные байты до отмены.
-->
- **Accurate Discard results.** Safe file restoration now refreshes Git's cached index statistics. LF/CRLF conversion no longer leaves restored materials and other text files in Local Changes with an empty diff.
- **Preserved work.** Metadata refresh holds the index lock and retains existing staged versions and unrelated edits. Recoverable Undo restores the exact bytes from before Discard.

## 0.42.10

<!-- short
- AI asks before continuing with a teammate's locked file.
- Waiting stops after ten minutes without releasing the teammate's lock.
-->
<!-- short-ru
- ИИ предлагает выбор при занятом файле вместо простого предупреждения.
- Ожидание ограничено десятью минутами; чужой замок сохраняется.
-->
<!-- ru
- **Выбор при занятом файле.** Хук запрещает конфликтующую правку и просит ИИ предложить два действия: всё равно редактировать (не рекомендуется) через явный перехват конкретного замка в «Координации» или ждать освобождения. После перехвата обычная проверка замков остаётся обязательной. Вопрос показывает сама ИИ в чате.
- **Ожидание до десяти минут.** Повторные попытки не продлевают срок. После тайм-аута файл пропускается для текущей задачи, автоматическая очередь истекает, чужие замки и содержимое файлов сохраняются. Ожидание выполняется отдельной командой и использует проверку актуальности и восстановление доступа из обычного хука.
- **Проверенный сценарий команды.** Две независимые копии обмениваются замками трёх новых файлов; хуки Claude/Codex отклоняют чужие правки. Проверены освобождение, явный перехват, истечение срока, отмена и повторная проверка перед записью. Тот же сценарий входит в обязательную проверку упакованного движка перед публикацией.
-->
- **A choice for busy files.** The hook denies conflicting edits and asks the AI to offer two actions: edit anyway (not recommended) through an explicit takeover of that specific lock in Coordination, or wait for release. Normal lock verification remains mandatory after takeover. The AI displays the question in its chat.
- **A ten-minute waiting limit.** Retries cannot extend the deadline. On timeout the file is skipped for the current task and its automatic queue entry expires, preserving foreign locks and file contents. A separate wait command reuses the editor hook's freshness verification and access recovery.
- **Verified team workflow.** Two independent checkouts exchange locks for three new files; real Claude/Codex hooks deny foreign edits. Release, explicit takeover, timeout, cancellation and verification before writing are covered. The same scenario is mandatory against the packaged engine before publication.

## 0.42.9

<!-- short
- Show the real coordination failure and clear obsolete warnings after recovery.
- Stop redundant registry retries after network failures.
-->
<!-- short-ru
- Понятные причины сбоев координации; устаревшие предупреждения исчезают после восстановления.
- Убраны лишние повторные загрузки реестра при сетевых ошибках.
-->
<!-- ru
- **Достоверный результат Sync.** Неподтверждённая отправка замков больше не помечается как завершённая синхронизация. Журнал сохраняет причину ошибки вместо заголовка отладки Git; сетевые сбои отличаются от отказа сервера и правил защищённой ветки.
- **Восстановление без старых предупреждений.** После подтверждённой публикации убирается прежнее предупреждение этого проекта. Запоздалый ответ проверки входа не возвращает уже неактуальное сообщение. Замки и рабочие файлы при сбоях сохраняются.
- ⚡ **Меньше лишних запросов.** Сетевые и локальные ошибки Git не запускают повторные загрузки и объединения неизменившегося реестра. Повтор при гонке отправителей и ограниченное автоматическое восстановление сохраняются. Обмен замками проверен между 0.42.7, 0.42.8 и этим исправлением.
-->
- **Accurate Sync results.** Unconfirmed lock publication is no longer reported as completed synchronization. Logs retain the failure reason instead of Git's debug header and distinguish network errors from server refusals and protected-branch policy.
- **Recovery without obsolete warnings.** Confirmed publication dismisses the previous warning for that project. A late authentication check cannot resurrect an outdated sign-in notice. Failures preserve locks and working files.
- ⚡ **Fewer redundant requests.** Network and local Git failures no longer repeatedly fetch and reconcile an unchanged registry. Lease-race retries and bounded automatic recovery remain enabled. Lock exchange was verified between 0.42.7, 0.42.8 and this fix.

## 0.42.8

<!-- short
- Link custom nicknames to confirmed GitLab accounts automatically.
- Speed up Sync and automatic line locks with batched Git checks.
-->
<!-- short-ru
- Изменённые ники автоматически связываются с подтверждёнными аккаунтами GitLab.
- Ускорены Sync и автоматические строковые замки за счёт пакетных проверок Git.
-->
<!-- ru
- **Один участник при смене ника.** Подтверждённый аккаунт GitLab автоматически связывается с идентификатором установки, независимо от публикации оформления. Изменённый ник и GitLab-логин показываются вместе, без дополнительной неподтверждённой строки.
- ⚡ **Пакетная проверка строковых замков.** Sync и автоматический захват проверяют группы файлов вместо запуска Git отдельно для каждого файла. Координаты строк привязаны к одному исходному коммиту; ошибки и неполные ответы сохраняют защиту.
- **Проверяемая связь аккаунтов.** Привязка использует серверного автора и текущий состав проекта, а не совпадение имён. Автоматически отправляется только небольшой идентификатор установки. Содержимое файлов и оформление не публикуются; неоднозначные связи не выбираются автоматически.
-->
- **One participant after a nickname change.** A confirmed GitLab account is linked automatically to its installation, independently of appearance publication. The custom nickname and GitLab login appear together without an extra unconfirmed roster row.
- ⚡ **Batched line-lock checks.** Sync and automatic acquisition inspect groups of files instead of starting Git for each file. Line coordinates stay bound to one baseline commit; failed and incomplete checks preserve protection.
- **Verifiable account association.** Bindings use the server-authenticated author and current project membership, never matching names. Automatic publication contains only a small installation identifier. File contents and appearance remain private until explicitly shared; ambiguous bindings are not selected automatically.

## 0.42.7

<!-- short
- Coordinate files across open projects.
- Reuse confirmed GitLab sign-in for team locks.
- Restore AI checks and clarify participant activity.
- Prepare LFS alongside coordination updates.
-->
<!-- short-ru
- Координация работает во всех открытых проектах.
- Подтверждённый вход GitLab используется для замков.
- Проверки ИИ восстанавливаются, активность коллег показана понятнее.
- Подготовка LFS совместима с обновлением замков.
-->
<!-- ru
- ⚡ **Координация фоновых проектов.** Новые и изменённые файлы продолжают получать замки после переключения вкладки. Большие захваты выполняются порциями, чтобы остальные проекты тоже обновлялись.
- **Стабильный вход координации.** Подтверждённый аккаунт GitLab используется для проверки и отправки замков. Истёкший вход Git больше не выдаётся за потерю прав и не скрывает сохранённые ветки и замки; непроверенные данные отмечаются предупреждением.
- ⚡ **Независимые проверки ИИ.** Работающее приложение может подтвердить свежие замки и публикацию правок для ИИ-хуков без передачи им токена. Короткая проверка реестра не ждёт тяжёлую синхронизацию и не запускает очистку замков.
- **Понятный список участников.** Участники проекта GitLab видны и без подтверждённой сессии GitConnector. Отсутствие свежей координации отображается как неизвестная активность, а не как отсутствие работы или офлайн-режим.
- **Подготовка крупных файлов.** Проверка LFS учитывает независимые изменения служебных веток во время подготовки. Уже опубликованные коммиты остаются защищены от переписывания.
- **Сохранность работы.** Чужие замки, ограничения строк, офлайн-режим и проверки свежести остаются обязательными. Ошибка соединения не превращается в разрешение на запись и не удаляет рабочие файлы.
-->

- ⚡ **Background project coordination.** New and modified files keep acquiring locks after switching tabs. Large acquisitions yield between batches so other projects can refresh too.
- **Reliable coordination sign-in.** A confirmed GitLab account authenticates lock verification and publication. Expired Git sign-in no longer impersonates revoked permissions or hides saved branches and locks; unverified data carries a warning.
- ⚡ **Independent AI checks.** The running app can verify fresh team locks and publication for AI hooks without giving them a token. The small registry check does not wait for heavy synchronization or run lock cleanup.
- **Clear participant status.** GitLab project members remain visible without a confirmed GitConnector session. Missing coordination data appears as unknown activity rather than no work or Offline mode.
- **Large-file preparation.** LFS checks account for independent service-branch updates during preparation. Published commits remain protected from rewriting.
- **Work preservation.** Foreign ownership, line limits, Offline mode and freshness checks remain enforced. Connection failures never become write permission or delete working files.

## 0.42.6

<!-- short
- Fix false conflict-marker warnings during Stage/Unstage. Separate interrupted background checks from real conflicts while preserving Commit/Push protection.
-->
<!-- short-ru
- Исправлены ложные предупреждения о маркерах конфликта при Stage/Unstage. Отмена фоновой проверки больше не выдаётся за найденный конфликт; защита Commit/Push сохранена.
-->
<!-- ru
- **Корректная проверка после Stage/Unstage.** Отменённое фоновое чтение сохраняет прежнее состояние интерфейса до повторной проверки после записи в индекс. Оно больше не показывает ложное предупреждение о конфликте.
- **Понятные предупреждения.** Незавершённая проверка отображается как предупреждение и не утверждает, что маркеры найдены. Обнаруженные маркеры по-прежнему показываются с файлами и строками.
- **Независимая защита Push.** Проверка отправляемого коммита не наследует отмену более раннего фонового чтения. Реальные маркеры и ошибки обязательной проверки по-прежнему останавливают Commit/Push; файлы и индекс сохраняются.
-->

- **Correct checks after Stage/Unstage.** An interrupted background read preserves the previous interface state until the post-write refresh. It no longer raises a false conflict warning.
- **Clear warnings.** An incomplete check appears as a warning without claiming markers were found. Confirmed markers still show their file paths and line numbers.
- **Independent Push protection.** The outgoing snapshot check no longer inherits cancellation from an older background read. Actual markers and failed mandatory checks still stop Commit/Push while preserving files and the index.

## 0.42.5

<!-- short
- Public Windows downloads and credential-free updates. Faster lock checks, automatic recovery from local Git read timeouts, and atomic AI hook updates.
-->
<!-- short-ru
- Публичная загрузка Windows-версии и обновления без встроенного токена. Быстрее проверка замков, автоматическое восстановление после тайм-аутов Git и атомарное обновление ИИ-хуков.
-->
<!-- ru
- ⚡ **Быстрее проверка замков.** Пакетное чтение путей реестра и повторное использование проверок объектов внутри одной попытки восстановления уменьшают число запусков Git. Неизменившийся удалённый реестр не требует повторной полной сборки локального состояния.
- **Автоматическое восстановление хуков.** Свежая проверка замков повторяет локальное согласование после временного сбоя чтения. При возврате онлайн локальный автозахват запускается напрямую, не ожидая фонового сетевого опроса. Незавершённая публикация не выдаётся за успешную; чужие замки и проверки целостности остаются обязательными.
- **Атомарное обновление интеграций.** Каждая версия движка хранится в отдельном проверенном снимке. Переключение настроек происходит после его подготовки; старая открытая версия приложения не перезаписывает новый движок.
- **Публичная загрузка без служебного токена.** Новый установщик и канал обновлений доступны без учётных данных издателя. Проверки источника, версии и SHA-512 установщика сохранены. Упрощены описание проекта и начало работы.
- **Ограниченное чтение метаданных.** Ошибка запуска или переполнение буфера не считаются успешной проверкой даже при коде завершения Git 0. Слишком большие общие настройки отвергаются до разбора и кэширования.
-->

- ⚡ **Faster lock checks.** Batch registry path reads and reuse object probes within one recovery attempt to reduce Git process launches. An unchanged remote registry no longer requires rebuilding the full local state.
- **Automatic hook recovery.** A fresh lock check retries local reconciliation after a transient read failure. Returning online wakes local automatic claims directly instead of waiting for a background network poll. Unconfirmed publication is never reported as success; foreign locks and integrity checks remain mandatory.
- **Atomic integration updates.** Keep each engine version in a separate verified snapshot. Switch configuration after preparation; an older open app cannot overwrite the newer engine.
- **Public downloads without a service token.** The new installer and update channel need no publisher credentials. Installer source, version and SHA-512 checks remain enforced. Simplify the project introduction and getting started.
- **Bounded metadata reads.** A process error or buffer overflow is never accepted as a successful check, even with Git exit status 0. Reject oversized shared settings before parsing or caching them.

## 0.42.4

<!-- short
- Faster startup and independent project loading. Fix obsolete tab requests, repeated Git errors, and bundled Git selection in coordination workers.
-->
<!-- short-ru
- Быстрее запуск и независимая загрузка проектов. Исправлены запросы закрытых вкладок, повторяющиеся ошибки Git и выбор встроенного Git для координации.
-->
<!-- ru
- ⚡ **Отзывчивый запуск.** Проверка и обновление движка агентских хуков выполняются в отдельном потоке. Работа с агентами дожидается готовности, а установка обновления учитывает незавершённую подготовку.
- ⚡ **Независимые вкладки проектов.** Медленная загрузка одного проекта больше не удерживает очередь другого. Список вкладок появляется без обхода всех дисков; сведения о выбранном проекте загружаются отдельно.
- **Корректное завершение запросов.** Ответы закрытых вкладок не запускают чтение веток с пустым путём и не показывают устаревшие ошибки IPC в другом проекте. Проверки доступа к сохранённым проектам и общая очередь записи для путей одного репозитория сохранены.
- **Проверенный Git для координации.** Потоки замков используют встроенный Git по полному проверенному пути. Хуки правок пропускают ненужные настройки интерфейса перед публикацией замков. Удалённая папка проекта и отсутствующий исполняемый файл получают разные сообщения; ошибка чтения сохраняет реестр замков.
- **Читаемая диагностика.** Одинаковые ошибки чтения Git объединяются на короткое время. Исправленная операция сразу сбрасывает это объединение; новые ошибки остаются видимыми.
-->

- ⚡ **Responsive startup.** Verify and refresh the agent hook engine on a worker thread. Agent operations wait for readiness, and update installation accounts for unfinished preparation.
- ⚡ **Independent project tabs.** A slow project no longer holds another project's refresh queue. Show saved tabs without walking every disk; load the selected project's display details separately.
- **Correct request completion.** Closed tabs cannot start branch reads with an empty path or show obsolete IPC errors in another project. Preserve saved-project authorization and shared write serialization for aliases of one repository.
- **Verified Git for coordination.** Lock workers use the full validated bundled Git path. Edit hooks skip unused interface-only settings before publishing locks. Distinguish an unavailable project folder from a missing executable; preserve the registry on read failure.
- **Readable diagnostics.** Briefly group identical Git read failures. A successful operation immediately resets grouping, and new failures remain visible.

## 0.42.3

<!-- short
- Faster registry merges, clearer write failures, and optional server protection against legacy registry rewrites. Update all participants before enabling protected history.
-->
<!-- short-ru
- Быстрее объединение замков, точные ошибки записи и защита сервера от перезаписи реестра старыми клиентами. Перед включением защиты необходимо обновить всех участников.
-->
<!-- ru
- ⚡ **Быстрее объединение замков.** Проверенные неизменившиеся объекты используются повторно; общий кеш ограничен 8 МиБ. Таблицы замков читаются одним запросом.
- **Сохранение локального реестра.** Сбой записи дерева или коммита останавливает следующие операции и сохраняет исходную причину ошибки.
- **Защищённая история реестра.** Добавлен режим, совместимый с серверным запретом перезаписи служебной ветки. Включается владельцем после обновления участников и сохраняет историю метаданных координации.
- **Проверка служебной отправки.** Ускоренный путь LFS привязан к точной серверной версии. Обычные Git-хуки и проверка версии реестра сохраняются.
- **Точные результаты синхронизации.** Исправлены подтверждения отправки для клонов одной ветки. Дубли Sync объединяются только до запуска; последующие изменения ИИ требуют новой проверки.
-->

- ⚡ **Faster registry merges.** Reuse complete verified objects with an 8 MiB process-wide cache limit. Read derived lock tables in one batch.
- **Preserve the local registry.** Tree and commit write failures stop later operations and retain the original failure reason.
- **Protected registry history.** Add an owner-enabled mode compatible with server rejection of registry rewrites. Upgrade participants before enabling it; coordination metadata history is retained.
- **Verify metadata publication.** Bind the LFS fast path to the exact shared server parent. Keep ordinary Git hooks and publication leases active.
- **Accurate synchronization results.** Update publication receipts for single-branch clones. Collapse duplicate Sync requests only before dispatch; later AI edits still require a fresh check.

## 0.42.2

<!-- short
- Automatic recovery preserves healthy lock registries after temporary Git failures.
- Concurrent startup cannot replace existing locks with an initial empty snapshot.
-->
<!-- short-ru
- Автовосстановление сохраняет исправный реестр замков при временных сбоях Git.
- Параллельный запуск больше не может заменить существующие замки пустым начальным снимком.
-->
<!-- ru
- **Безопасное автовосстановление.** Ошибка запуска процесса или чтения Git больше не считается доказательством потери объекта реестра. Перед удалением служебной ссылки Git должен явно подтвердить отсутствие объекта или его неподходящий тип. Неполный, неоднозначный ответ и ошибка ввода-вывода сохраняют ссылку и останавливают восстановление. Ошибки чтения указателей и деревьев не считаются пустым или совпадающим реестром. Повторная независимая проверка может сразу восстановить работу после единичного сбоя. Файлы проекта не удаляются.
- **Замки при параллельном запуске.** Начальный снимок и перенос старого реестра создаются только при подтверждённом отсутствии локальной ссылки. Если другой обработчик уже записал замки, его снимок сохраняется. Проигранная гонка удаления больше не выдаётся за успешное исправление.
-->

- **Safe automatic recovery.** A Git process or read failure no longer proves that a registry object is missing. Git must explicitly confirm an absent object or an unsuitable object type before its reference can be removed. Incomplete, ambiguous responses and I/O failures preserve the reference and stop recovery. Failed ref and tree reads never count as an empty or matching registry. An independent second check can immediately recover from a single transient failure. Project files are not deleted.
- **Preserve locks during concurrent startup.** Initial snapshots and legacy-registry adoption create a reference only if it is still absent. If another worker has already saved claims, its snapshot remains intact. A lost deletion race is no longer reported as a successful repair.

## 0.42.1

<!-- short
- Protect lock records during parallel coordination writes.
- Publish pending locks before optional cleanup.
- Faster large-registry reads and responsive project checks.
- Queued synchronization requests keep their original time budget.
-->
<!-- short-ru
- Защищены записи замков при параллельной синхронизации.
- Замки отправляются до необязательной очистки.
- Ускорено чтение больших реестров и убраны зависания при проверке проектов.
- Ожидание в очереди учитывается в лимите синхронизации.
-->
<!-- ru
- **Сохранность замков.** Каждая операция координации получает уникальный временный индекс. Перед сохранением проверяются все пути, идентификаторы объектов и режимы файлов. Параллельные потоки больше не могут случайно использовать один индекс и отправить неполный реестр. Проверки чужих замков и защита от одновременного обновления ветки сохраняются.
- ⚡ **Более ранняя отправка замков.** После получения актуального реестра локальные замки публикуются до необязательной очистки и обслуживания профилей. Если отправка не подтверждена, очистка откладывается, а статус остаётся неподтверждённым.
- ⚡ **Большие реестры без повторных чтений.** Короткий срок повторного использования снимка отсчитывается после завершения проверки Git. Медленный диск больше не делает только что прочитанный снимок немедленно устаревшим. Изменение указателя ветки продолжает отменять повторное использование.
- ⚡ **Меньше мелких записей на диск.** Служебный Fetch сохраняет проверенный пакет Git целиком вместо распаковки небольшого обновления в отдельные файлы. Количество пакетов ограничено; при исчерпании бюджета используется обычный режим Git. Проверки объектов и надёжность их сохранения не отключаются.
- **Тайм-ауты очереди.** Ожидание запроса учитывается в общем времени операции. Просроченный запрос не запускает новые команды Git непосредственно перед остановкой рабочего потока.
- ⚡ **Отзывчивость интерфейса.** Проверка сохранённых проектов и альтернативных путей выполняется асинхронно. Занятый диск другого проекта больше не блокирует главный поток приложения; одинаковые репозитории продолжают использовать общую очередь изменений.
-->

- **Preserve lock records.** Every coordination write gets a unique private index. All paths, object IDs and file modes are verified before saving. Parallel worker threads can no longer accidentally reuse one index and publish an incomplete registry. Foreign-lock checks and concurrent ref-update protection remain enforced.
- ⚡ **Publish locks earlier.** After verifying the current registry, pending local claims are published before optional cleanup and profile maintenance. Unconfirmed publication defers cleanup and retains an unconfirmed status.
- ⚡ **Large registries without repeated reads.** The short snapshot reuse window starts after Git validation completes. A slow disk no longer makes a newly read snapshot immediately expire. A changed ref still invalidates reuse.
- ⚡ **Fewer small disk writes.** Coordination Fetch keeps Git's verified pack instead of unpacking a small update into loose files. Pack creation is bounded; the native default is used when that budget is exhausted. Object checks and storage durability remain enabled.
- **Queue deadlines.** Time spent waiting consumes the original operation budget. An expired request cannot start fresh Git commands immediately before worker termination.
- ⚡ **Responsive interface.** Saved-project and alternative-path checks run asynchronously. A busy disk belonging to another project no longer blocks the application's main thread; aliases still share one mutation gate.

## 0.42.0

<!-- short
- Faster mixed-file Stage, Unstage and verified LFS Push.
- File sizes next to both change-list counters.
- No false lock-sync warning while Stage is running.
- Faster automatic lock-publication recovery.
- LFS byte progress no longer overloads the project disk.
-->
<!-- short-ru
- Ускорены Stage смешанных файлов, Unstage и проверенный Push LFS.
- Рядом со счётчиками файлов показан их размер.
- Убрано ложное предупреждение о замках во время Stage.
- Ускорено автоматическое восстановление отправки замков.
- Прогресс LFS больше не перегружает диск проекта.
-->
<!-- ru
- ⚡ **Большой Stage с LFS.** Наличие нескольких LFS-файлов больше не отключает быструю подготовку остальных файлов. Работа распределяется по объёму, а не только по количеству путей. В изолированном тесте 2444 файлов объёмом около 600 МиБ Stage сократился с 282,8 до 49,5 секунды; результат зависит от диска и данных. Итоговый индекс совпал с обычным Git. Подготовленные объекты сохраняются надёжно, а окончательное добавление повторно читает текущие файлы и индекс.
- ⚡ **Быстрее Unstage.** Убрано повторное чтение и применение фильтров к файлам внутри Reset перед обязательным обновлением списка изменений. Рабочие файлы сохраняются, включая несохранённые в индексе части правок и обе стороны переименования.
- ⚡ **Push без повторной отправки LFS.** Обычная отправка ветки может использовать уже проверенный неизменяемый снимок после загрузки LFS. Проверка сервера сохраняется; локальный указатель ветки обновляется с защитой от параллельного Fetch. Пользовательские hooks, особые настройки remote, теги и другие неподходящие случаи сохраняют штатный путь Git/LFS.
- **Размеры файлов рядом со счётчиками.** В обоих разделах изменений показан полный размер файлов: для индекса — размер подготовленного снимка с исходным объёмом LFS, для рабочей копии — размер на диске. Измерение идёт асинхронно, без чтения больших файлов и задержки Stage. Недоступные данные не подменяются нулём.
- **Правильные предупреждения.** Отмена фонового чтения статуса во время Stage больше не выдаётся за потерю связи с реестром замков и не откладывает следующие сетевые проверки. Реальные ошибки синхронизации продолжают отображаться.
- ⚡ **Восстановление отправки замков.** Сетевой лимит больше не обрезает время локальной проверки после гонки за замок: восстановление использует остаток общего бюджета без увеличения его предела. Автопроверка перед редактированием также больше не обрывает здоровый запрос из-за сохранённой старой настройки ожидания. Неизменившийся служебный индекс повторно не записывается; совпадение байтов проверяется через Git. Чужие замки и ошибки чтения продолжают останавливать неподтверждённую публикацию.
- ⚡ **Прогресс LFS без лишней нагрузки.** Временный журнал процентов перенесён с диска проекта в локальный кэш пользователя. В контрольной передаче 8 МиБ под нагрузкой это сократило время с 48,5 до 2,4 секунды; скорость по интернету зависит от соединения. Проценты по-прежнему получаются из реальных счётчиков Git LFS, а надёжность сохранения файлов и объектов Git не меняется.
- **Undo в длинных папках Windows.** Восстановление больше не срывается, когда служебный путь резервной копии превышает старый предел Windows в 260 символов. Расширенный формат путей применяется после проверок безопасности. Рабочие и резервные данные продолжают сохраняться при отказе операции.
-->

- ⚡ **Large mixed-LFS Stage.** A few LFS assets no longer disable fast preparation for ordinary files. Batches balance bytes as well as path counts. In an isolated 2444-file, approximately 600 MiB test, Stage fell from 282.8 to 49.5 seconds; results depend on storage and data. The resulting index matched native Git. Prepared objects are durable, and the final add re-reads current files and index entries.
- ⚡ **Faster Unstage.** Reset no longer repeats file reads and clean filters immediately before the required status refresh. Working files, partially staged edits and both halves of renames remain intact.
- ⚡ **Avoid duplicate LFS work during Push.** Ordinary branch pushes can use the verified immutable snapshot after LFS upload. Server verification remains, and tracking refs update without overwriting a concurrent Fetch. Custom hooks, special remote settings, tags and unsupported cases retain native Git/LFS handling.
- **Sizes beside file counters.** Both change lists show full file sizes: the staged snapshot includes original LFS payload sizes, while unstaged files use working-copy sizes. Asynchronous metadata reads do not open large files or delay Stage. Unavailable measurements are never presented as zero.
- **Accurate warnings.** Cancelling a background status read during Stage no longer impersonates a lock-server outage or postpones network checks. Genuine synchronization failures remain visible.
- ⚡ **Lock-publication recovery.** The network timeout no longer cuts short local verification after a lease race: recovery uses the remaining shared budget without increasing its limit. Automatic checks before edits also tolerate healthy responses beyond the saved legacy timeout. An unchanged derived index is reused only after Git verifies identical bytes. Competing claims and read failures still prevent unconfirmed publication.
- ⚡ **LFS progress without extra disk pressure.** The temporary byte-counter journal moves from the project volume to the local user cache. An isolated 8 MiB transfer under load fell from 48.5 to 2.4 seconds; internet speed still depends on the connection. Percentages continue to use real Git LFS counters, and file and Git-object durability are unchanged.
- **Undo in long Windows directories.** Recovery no longer fails when its private backup path exceeds the legacy Windows limit of 260 characters. Extended paths are passed only after safety checks. Working and recovery bytes remain protected if replacement fails.

## 0.41.12

<!-- short
- Fix lost teammate locks after a concurrent Fetch or heartbeat.
- Faster verified metadata publication, with normal project LFS preserved.
- All teammates need this update to prevent older clients restoring stale snapshots.
-->
<!-- short-ru
- Исправлена потеря чужих замков при одновременном Fetch или heartbeat.
- Ускорена отправка проверенных метаданных; обычный LFS проекта сохранён.
- Обновиться нужно всем участникам: старые клиенты ещё могут отправить устаревший снимок.
-->
<!-- ru
- **Сохранение замков коллег.** Перед отправкой реестр объединяется с точным серверным снимком, для которого получена защита от параллельной записи. Обновление remote-tracking ref другим потоком больше не позволяет отправить старый локальный реестр с новой версией сервера и стереть чужие записи. Отправляется неизменяемый идентификатор проверенного снимка; параллельная локальная правка остаётся ожидающей отправки.
- **Полная таблица для Git hook.** При объединении заново строится служебная таблица замков из выбранных JSON-записей. Более поздний heartbeat больше не может оставить в таблице только старую часть реестра, скрыв остальные замки от обычного commit hook.
- ⚡ **Без повторной отправки одинаковых данных.** Клиенты с одинаковым содержимым принимают серверный идентификатор снимка. Это прекращает обмен эквивалентными orphan-коммитами и лишние отказы из-за смены версии реестра. Настоящие конфликты версий получают повторную попытку и явное предупреждение о неотправленных замках.
- ⚡ **Быстрее служебная синхронизация.** Для ограниченного, проверенного снимка метаданных без истории и LFS-указателей не выполняется сканирование объектов в LFS pre-push. Все остальные Git hooks продолжают работать. При неподходящем формате сохраняются обычные проверки LFS; Push файлов проекта не меняется.
- **Обновление всей команды.** Исправление должно быть установлено у каждого участника. Клиенты предыдущих версий ещё могут записать неполный снимок; один удачный Push не подтверждает совместимость оставшихся старых клиентов.
-->

- **Preserve teammate locks.** Before publication, the registry is merged with the exact server snapshot bound to its concurrency lease. Another worker advancing a remote-tracking ref can no longer pair an old local tree with a newer lease and erase peer records. The inspected immutable object is pushed; parallel local edits retain their pending status.
- **Complete native-hook index.** Registry unions rebuild the derived lock table from the selected JSON records. A later heartbeat cannot leave only the older subset in the table and hide merged locks from the ordinary commit hook.
- ⚡ **Stop equivalent snapshot churn.** Clients with identical contents adopt the server's snapshot identifier instead of bouncing equivalent orphan commits. Genuine lease contention receives a retry and an explicit unpublished-lock warning.
- ⚡ **Faster coordination publication.** A bounded, verified metadata snapshot with no history or LFS pointers avoids LFS pre-push object scanning. Every other Git hook still runs. Unsupported snapshots retain ordinary LFS checks; project-file Push is unchanged.
- **Update every teammate.** Every participant needs this fix. Previous clients can still publish an incomplete snapshot; one successful Push does not establish compatibility with remaining old clients.

## 0.41.11

<!-- short
- Live previews refresh saved teammate edits while open.
- View changes separately; full files have 2/4/5 MiB safeguards.
- Closing cancels loading and releases preview contents.
-->
<!-- short-ru
- Предпросмотр обновляет сохранённые правки коллег, пока открыт.
- Изменения отдельно от файла; пороги загрузки 2/4/5 МБ.
- Закрытие отменяет загрузку и освобождает содержимое.
-->
<!-- ru
- ⚡ **Живой просмотр правок.** Окно занятого файла проверяет обновления каждые три секунды. Сохранения в редакторе запускают отправку снимка и при свёрнутом GitConnector. Сетевые запросы не накладываются друг на друга; при скрытом окне чтение приостанавливается. Для отправки нужен явный выбор владельца в «Настройки → Проект», а для нового формата обеим сторонам нужна эта версия.
- ⚡ **Изменения без загрузки всего файла.** По умолчанию открывается отдельный diff; полный текст запрашивается только в режиме «Весь файл». Свыше 2 МБ требуется подтверждение, свыше 4 МБ — усиленное предупреждение. Файлы больше 5 МБ целиком не открываются и не отправляются новым предпросмотром, но их изменения доступны. Очень длинный diff ограничивается с видимой отметкой об усечении.
- **Очистка при закрытии.** Закрытие, смена проекта и завершение окна отменяют текущую загрузку, удаляют таймеры и очищают содержимое предпросмотра. Поздние ответы не возвращают закрытый файл на экран. Содержимое не сохраняется в кэше приложения; скачанные объекты остаются под управлением Git на диске.
- **Приватность и восстановление.** Отправка по-прежнему выключена по умолчанию; секреты, двоичные и незатреканные файлы исключены. Офлайн-режим останавливает предпросмотр. Служебные снимки удаляются при отключении отправки и смене владельца; сохранённый реестр позволяет завершить очистку после перезапуска. История проекта и его индекс не изменяются.
-->

- ⚡ **Live teammate edits.** The claimed-file window checks for updates every three seconds. Editor saves trigger snapshot publication even while GitConnector is in the background. Requests never overlap, and reading pauses while the window is hidden. Sharing requires the owner's explicit Project setting; both sides need this version for the new format.
- ⚡ **Changes without downloading the entire file.** A separate diff opens by default; complete text is requested only in Whole file mode. Files over 2 MiB require confirmation, with a stronger warning over 4 MiB. Files larger than 5 MiB cannot be opened or shared whole through the new preview, but their changes remain available. Very long diffs have a visible truncation notice.
- **Release contents on close.** Closing, switching projects and destroying the window cancel loading, remove timers and clear the preview. Late replies cannot repopulate a closed view. The application keeps no content cache; downloaded objects remain managed by Git on disk.
- **Privacy and recovery.** Sharing remains off by default; secrets, binary and untracked files are excluded. Offline mode stops previews. Service snapshots are withdrawn when sharing is disabled or ownership changes; a persistent ledger supports cleanup after restart. Project history and the real index remain untouched.

## 0.41.10

<!-- short
- Push and large-file preparation now have a shared 15-minute budget.
- Reuse verified object metadata instead of scanning outgoing history twice.
- Installed Git reads and cloning use the verified executable directly.
-->
<!-- short-ru
- Для Push и подготовки крупных файлов лимит увеличен до 15 минут.
- Исходящая история больше не проверяется повторно без необходимости.
- Встроенный Git запускается напрямую, независимо от изменений PATH.
-->
<!-- ru
- **Больше времени для больших Push.** Общий предел Push и подготовки крупных файлов увеличен с 5 до 15 минут. Тайм-аут вложенной отправки LFS и миграции также увеличен, поэтому операция не обрывается прежним внутренним пределом. Обычные локальные операции сохраняют прежние ограничения. Таймер, настоящий прогресс и безопасная остановка продолжают работать.
- **Меньше повторной подготовки.** Между предварительной проверкой размеров и отправкой LFS повторно используется ограниченный набор метаданных тех же коммитов. Перед использованием снова проверяются адрес и опубликованные ссылки сервера. Изменение исходного коммита, тегов или сервера требует новой проверки. Содержимое больших файлов для этой оптимизации не загружается в память; собственная передача и проверки Git LFS сохраняются.
- **Прямой запуск встроенного Git.** После проверки целостности Windows-сборка использует полный путь к встроенному Git для чтения репозитория и клонирования. Изменения PATH больше не переключают эти операции на отсутствующую или другую копию Git. Отсутствующий или повреждённый runtime по-прежнему требует восстановления установки.
-->

- **More time for large pushes.** Push and large-file preparation now have a shared 15-minute limit instead of five minutes. Nested LFS upload and migration timeouts are extended too. Ordinary local operations retain their previous bounds. Elapsed time, real progress and safe stopping remain available.
- **Less repeated preparation.** A bounded object inventory is reused between size inspection and LFS upload for the same commits. The server destination and advertised refs are revalidated first. A changed source, tags or server requires a new inspection. Large asset contents are not buffered for this optimisation; native Git LFS transfer and checks remain active.
- **Launch the bundled Git directly.** After integrity verification, Windows builds use the bundled executable's full path for repository reads and cloning. Later PATH changes cannot select a missing or different Git for these operations. A missing or damaged runtime still requires repairing the installation.

## 0.41.9

<!-- short
- The + menu can now clone a repository from an HTTPS or SSH link.
- Choose a destination, follow real progress and open the downloaded project automatically.
- Existing folders are protected; downloads can be cancelled.
-->
<!-- short-ru
- В меню + добавлено клонирование по ссылке HTTPS или SSH.
- Выбор папки, настоящий прогресс и автоматическое открытие проекта после загрузки.
- Существующие папки защищены от перезаписи; загрузку можно отменить.
-->
<!-- ru
- **Репозиторий по ссылке.** В меню «+» доступны открытие существующей папки и клонирование по ссылке. Укажите адрес проекта GitLab, GitHub или другого совместимого сервера по HTTPS/SSH, затем выберите место в системном окне. После успешной загрузки проект добавляется и открывается отдельной вкладкой.
- **Понятная загрузка.** Отображаются настоящие проценты получения объектов и подготовки файлов. Используется сохранённый вход Git; при необходимости менеджер учётных данных предлагает авторизацию. Загрузку можно отменить вместе с дочерними процессами Git.
- **Защита существующих файлов.** Проект скачивается только в новую подпапку. Уже существующая папка не перезаписывается. Незавершённая загрузка не выдаётся за успешную и не добавляется как готовый проект; путь к возможным частичным данным остаётся на экране. Пароли и токены в ссылках не принимаются и не возвращаются интерфейсу.
- **Последовательная очистка снимков Discard.** Перекрывающиеся фоновые очистки одного репозитория дожидаются друг друга. Завершение очистки больше не сообщается, пока предыдущая ещё удаляет просроченные снимки. Незавершённое восстановление по-прежнему защищено от автоматического удаления.
-->

- **Clone from a link.** The + menu offers opening an existing folder and cloning a repository. Enter a GitLab, GitHub or other compatible HTTPS/SSH project address, then choose a destination in the system dialog. A completed download is added and opened in its own tab.
- **Visible download progress.** Real object-transfer and file-preparation percentages are shown. Saved Git credentials are used; the credential manager can request authorization when needed. Cancellation stops Git and its child processes.
- **Protect existing files.** Downloads use a new child folder and never overwrite an existing destination. An incomplete download is not reported or registered as a completed project; the possible partial-data location stays visible. Repository URLs containing passwords or tokens are rejected, and credentials are not returned to the interface.
- **Serialized Discard retention cleanup.** Overlapping background sweeps of one repository wait for each other. Cleanup no longer reports completion while an earlier sweep is still removing expired snapshots. Unfinished recovery remains protected from automatic deletion.

## 0.41.8

<!-- short
- Saved GitLab sign-in gets a quiet recovery attempt before a browser prompt.
- Project metadata updates no longer discard rotated account tokens.
- Renewed access is confirmed through live coordination.
-->
<!-- short-ru
- Сохранённый вход в GitLab восстанавливается до предложения войти через браузер.
- Обновление данных проекта больше не приводит к потере продлённого токена.
- После восстановления проверяется настоящая синхронизация.
-->
<!-- ru
- **Меньше повторных входов.** Перед предложением войти через браузер выполняется ограниченная тихая попытка восстановления через менеджер учётных данных Git. Продление получает до 30 секунд и не открывает браузер или окно ввода пароля. Если восстановление удалось, окно входа не показывается; отозванный или невосстанавливаемый вход по-прежнему требует подтверждения пользователя.
- **Продлённый токен сохраняется.** Обновление данных другого проекта, прав или другого провайдера больше не отбрасывает новый токен после обновления на сервере. Новые метаданные также сохраняются. Отключение аккаунта, смена его ключей и офлайн по-прежнему отменяют устаревший результат.
- **Одна попытка вместо конкурирующих запросов.** Повторные сообщения об ошибке объединяются. Во время тихого продления фоновые запросы не запускают дополнительные короткоживущие менеджеры учётных данных. Неудачные попытки имеют ограниченную паузу; временная ошибка связи не считается истечением входа.
- **Подтверждение доступа и защита секретов.** Восстановление считается успешным только после настоящей синхронизации. Срок действия и ключ продления от Git-помощника сохраняются без подмены адреса репозитория. Пароли и токены не возвращаются интерфейсу и не попадают в настройки или журнал. Проверки установленной сборки включают медленное тихое продление и сохранение обновлённых токенов.
-->

- **Fewer repeated sign-ins.** Before offering browser sign-in, a bounded quiet recovery uses Git's credential manager. Renewal gets up to 30 seconds without opening a browser or password window. Successful recovery suppresses the sign-in dialog; revoked or unrecoverable credentials still require user confirmation.
- **Keep renewed tokens.** Updates to another project's metadata, roles or another provider no longer discard a replacement token after server-side rotation. New metadata is retained too. Disconnecting, replacing credentials and Offline mode still invalidate stale results.
- **One recovery instead of competing requests.** Repeated errors coalesce. Background requests do not start additional short-lived credential managers during quiet renewal. Failed attempts have a bounded cooldown; a transient connection failure is not treated as expired sign-in.
- **Verified access and secret handling.** Recovery succeeds only after live coordination. Credential-helper expiry and refresh information is preserved without accepting a different repository destination. Passwords and tokens stay out of renderer responses, settings and logs. Packaged-build checks cover slow quiet renewal and retention of refreshed tokens.

## 0.41.7

<!-- short
- AI hooks retry transient lock uploads within one bounded deadline.
- Recovered uploads no longer ask for manual synchronization.
- Access refusals and competing owners remain explicit.
-->
<!-- short-ru
- AI-хук автоматически повторяет отправку замков при временном сбое.
- После успешного восстановления не требуется ручная синхронизация.
- Отказы доступа и чужие замки обрабатываются отдельно.
-->
<!-- ru
- ⚡ **Восстановление отправки замков.** После AI-правки первая отправка получает до шести секунд вместо прежнего отсечения через четыре. При временном сетевом сбое выполняется одна повторная попытка в остатке общего бюджета 11 секунд. Быстрый ответ завершает проверку сразу; повтор выполняется для всей пачки, а не отдельно для каждого файла.
- **Понятное состояние без лишних ручных действий.** Успешное восстановление не выдаёт предупреждение. Если публикация остаётся неподтверждённой, локальные правки и записи замков сохраняются для повторной отправки при завершении хода и фоновой синхронизации активного проекта. Одиночный тайм-аут больше не требует от пользователя вручную восстанавливать координацию.
- **Подтверждение без подмены результата.** Отказ в доступе, некорректная локальная проверка и конфликт владельцев не считаются успешной отправкой. При гонке сохраняется уже опубликованный чужой замок; режим офлайн останавливает дальнейшие сетевые попытки. Проверки сборки включают отдельный Git-сервер, второго клиента, потерянное подтверждение успешной отправки и постоянный сбой.
-->

- ⚡ **Lock upload recovery.** After an AI edit, the first upload gets up to six seconds instead of the former four-second cutoff. A transient transport failure gets one retry within the remaining shared 11-second budget. Fast responses complete immediately; recovery covers the whole batch rather than each file separately.
- **Clear status without unnecessary manual action.** Successful recovery emits no warning. Unconfirmed publication retains local edits and claim records for the end-of-turn retry and active-project background synchronization. A single timeout no longer tells the user to repair coordination manually.
- **Confirmation without false success.** Access refusals, invalid local verification and competing ownership never count as successful publication. A racing upload preserves the remote incumbent; Offline mode stops further network attempts. Build checks cover an independent Git server and reader, a lost successful-upload acknowledgement, and persistent failure.

## 0.41.6

<!-- short
- Conflict markers stay visible even after a clean Pull; Commit/Push check their contents.
- Safer Discard/Undo with recoverable file handling and content-based checks.
- Unreadable hidden-file policy stops Stage/Discard instead of silently exposing paths.
-->
<!-- short-ru
- Маркеры конфликта видны даже после чистого Pull; Commit/Push проверяют содержимое.
- Безопаснее Discard/Undo: восстановимые операции и проверка байтов.
- Ошибка списка скрытых файлов останавливает Stage/Discard, а не снимает защиту.
-->
<!-- ru
- **Маркеры конфликта не исчезают вместе со статусом Git.** В «Локальных изменениях» есть отдельное предупреждение для маркеров, уже попавших в скачанный коммит, даже когда локальных изменений нет. Из предупреждения открывается полное содержимое файла. Pull сообщает о проблемных файлах, не выбирает сторону и не удаляет строки автоматически. Неизменяемые версии проверяются с ограниченным кешем; для следующей версии переиспользуется результат только для действительно неизменившихся путей.
- **Проверка перед публикацией.** Commit проверяет содержимое индекса, а не более новую рабочую копию; Push проверяет отправляемую версию до загрузки LFS. При незавершённой проверке разрешение не выдаётся. Локальный pre-commit хук также останавливает коммит с остаточными маркерами в других Git-клиентах, в том числе офлайн. Автоматически обновляется только точная ранее выпущенная версия хука; пользовательские изменения и чужие хуки сохраняются.
- **Безопаснее Discard и Undo.** Проверка изменений учитывает байты файла, а не только размер и время. Обработка удаления сохраняет вытесненное содержимое для восстановления, в том числе неожиданно появившуюся новую версию. Небезопасные или неполные проверки завершаются отказом с сохранением данных для восстановления. Обычные копии ограничены сроком 24 часа и 20 операциями; незавершённое восстановление не очищается автоматически. Каталоги целиком не удаляются: выбираются отдельные файлы.
- **Скрытые файлы не становятся открытыми при ошибке.** Повреждённый, слишком большой или недоступный локальный список больше не превращается в пустой. Stage, частичный Stage и Discard останавливаются с понятным сообщением; список и правила исключения не сбрасываются. После восстановления корректных метаданных работа продолжается без перезапуска. Это локальная защита интерфейса, не замена серверным правам доступа.
-->

- **Conflict markers outlive Git status.** Local changes shows a separate warning for residual markers already stored in a pulled commit, including a clean checkout. A warning opens the complete file. Pull reports affected paths without choosing a side or deleting lines. Immutable revisions use a bounded cache; later revisions reuse results only for paths proved unchanged.
- **Checks before publication.** Commit checks the actual index rather than a newer working file; Push checks the source revision before LFS upload. Incomplete checks never authorize publication. The local pre-commit hook also stops residual markers in other Git clients, including offline. Automatic refresh accepts only an exact previously shipped hook; customized and foreign hooks are preserved.
- **Safer Discard and Undo.** Change detection includes file bytes, not just size and timestamp. Destructive handling preserves displaced content for recovery, including unexpectedly created new versions. Unsafe or incomplete verification refuses the operation while retaining recovery data. Ordinary copies are bounded to 24 hours and 20 operations; unfinished recovery is not automatically expired. Whole-directory deletion is refused: select individual files.
- **Hidden files stay protected on errors.** A damaged, oversized or unreadable local list no longer becomes an empty policy. Stage, partial Stage and Discard stop with an explicit message; metadata and exclusion rules are not reset. Restoring valid metadata restores normal operation without a restart. This is local UI protection, not server access control.

## 0.41.5

<!-- short
- One current-server request before an AI edit, including Unity import settings.
- Avoids duplicate network work while the lock registry is changing.
- Foreign locks and offline safety remain enforced.
-->
<!-- short-ru
- Один запрос к серверу перед AI-правкой, включая настройки импорта Unity.
- Без двойной сетевой проверки при изменяющемся реестре замков.
- Защита чужих файлов и отказ при недоступном сервере сохранены.
-->
<!-- ru
- ⚡ **Один запрос перед правкой.** AI-хук сразу получает актуальный реестр замков, без предварительного отдельного запроса его версии. Когда коллега или фоновая синхронизация обновляют реестр, проверка больше не тратит два сетевых прохода на одну правку. Лимит времени и автоматическая ограниченная повторная попытка при временном сетевом сбое сохранены.
- ⚡ **Меньше локальных запусков Git.** В пределах одной проверки обычные локальные ссылки реестра читаются напрямую по пути, определённому Git. Сам идентификатор версии перечитывается каждый раз и не кешируется по времени файла: изменение от другого процесса видно сразу. Упакованные и символические ссылки по-прежнему разбирает Git; связанные рабочие копии используют общий каталог репозитория.
- **Время для рабочего соединения.** При соответствующей настройке сети первый запрос получает до шести секунд вместо жёсткого предела в четыре, но не больше остатка общего бюджета. Время для локальной проверки сохраняется, а повторная попытка использует только остаток исходного лимита.
- **Проверка настроек импорта Unity.** Отдельный тест с двумя клиентами подтверждает разрешение правки собственного файла `.meta` после обновления серверного реестра и запрет изменения чужого занятого ресурса. Рабочие файлы при проверке не изменяются. Отказ сервера, истёкший вход и недоступность связи не превращаются в разрешение записи по старому кешу.
-->

- ⚡ **One request before an edit.** The AI hook fetches the current lock registry directly, without a separate preliminary revision probe. Registry changes from peers or background synchronization no longer require two network round trips per edit. The time budget and one bounded retry for a transient transport failure remain in place.
- ⚡ **Fewer local Git processes.** Within a preflight, ordinary loose registry pointers are read directly from Git-resolved paths. Revision IDs are reread every time, never cached by file timestamp, so concurrent pointer changes are immediately visible. Git still resolves packed and symbolic refs; linked worktrees use the common repository directory.
- **Time for a working connection.** Where the network setting permits it, the first request gets up to six seconds instead of a rigid four-second ceiling, still within the remaining shared budget. Local verification keeps reserved time and any retry uses only the original deadline's remainder.
- **Unity import-settings coverage.** A real two-client test verifies an own `.meta` edit after a server registry change and denial of a foreign locked asset. Verification does not change working files. Server denials, expired authentication and unavailable networking never permit writes based on stale cached claims.

## 0.41.4

<!-- short
- Faster AI lock checks with fresh server proof for an unchanged registry.
- Automatic recovery after a transient timeout, within the hook deadline.
- Clearer diagnostics without weakening whole-file or line locks.
-->
<!-- short-ru
- Быстрее проверка AI-замков: неизменившийся реестр подтверждается сервером без полной загрузки.
- Автовосстановление после временного тайм-аута в пределах лимита хука.
- Точная диагностика с сохранением защиты файлов и строк.
-->
<!-- ru
- ⚡ **Меньше лишней работы перед правкой.** Если сервер подтверждает ту же версию реестра замков, AI-хук не запускает полную загрузку Git. Изменившийся реестр по-прежнему загружается и проверяется. Повторное чтение небольших неизменяемых деревьев переиспользуется в ограниченном по памяти кеше; при отсутствии чужих строковых замков не запускаются лишние преобразования координат строк.
- **Восстановление временного сбоя.** Сетевые операции больше не могут занять весь лимит проверки: оставляется время для локальной проверки замков и записи журнала. Временный сетевой сбой получает одну ограниченную повторную попытку; чтение неизменяемого дерева также может восстановиться после единичного тайм-аута. Истёкший вход, отказ в правах и повреждённые данные не маскируются бесконечными повторами.
- **Безопасные и понятные отказы.** Медленное локальное чтение не выдаётся за чужой замок или обязательный повторный вход. Успешная проверка сервера привязана к точной версии реестра и не разрешает очистку замков. При реальной недоступности сервера устаревший собственный замок не становится разрешением на запись. Полные замки, пересечения строк и изменения в начале файла проверяются прежними правилами; рабочие файлы диагностикой не изменяются.
- **Точная проверка файлов в Windows.** Защита от подмены файла при открытии сравнивает полные 64-битные идентификаторы без числового округления. Это сохраняет проверку даже на томах с большими идентификаторами файлов.
-->

- ⚡ **Less work before an edit.** When the server confirms the same lock-registry revision, the AI hook avoids a full Git fetch. Changed registries are still fetched and validated. Small immutable trees use a memory-bounded cache; unnecessary line-coordinate mapping is skipped when no foreign region can conflict.
- **Transient recovery.** Networking can no longer consume the complete verification budget: local lock checks and journaling keep reserved time. One bounded retry handles a transient network failure; an immutable tree read may also recover from one timeout. Expired authentication, permission denials and malformed data do not trigger endless retries.
- **Safe, actionable denials.** A slow local read is not described as a foreign lock or an automatic sign-in requirement. Server proof is bound to the exact registry revision and cannot authorize lock cleanup. A cached own claim never permits a write when server state is genuinely unavailable. Whole-file locks, overlapping regions and beginning-of-file insertions retain protection; diagnostics do not edit working files.
- **Exact Windows file checks.** File-open replacement protection compares complete 64-bit identifiers without numeric rounding, preserving the check on volumes with large file IDs.

## 0.41.3

<!-- short
- Green verified-account badge and a clear Sign in again action.
- Faster appearance saves without unnecessary coordination writes.
- Visible sharing progress; edits made during upload are preserved.
-->
<!-- short-ru
- Зелёная отметка подтверждённого аккаунта и понятная кнопка «Войти заново».
- Быстрее сохранение оформления без лишних записей координации.
- Видимый статус отправки; новые правки во время загрузки не теряются.
-->
<!-- ru
- **Понятный статус входа.** После проверки аккаунта рядом с логином появляется зелёная отметка «Аккаунт подтверждён», а кнопка меняется на «Войти заново». Успешный вход сопровождается отдельным сообщением. При отключении аккаунта и в офлайн-режиме отметка скрывается; подписи сохраняются при смене языка.
- ⚡ **Быстрее сохранение аватара и рамки.** Обычное сохранение оформления больше не обновляет неизменённое имя во всех репозиториях, не перезаписывает настройки координации и не перечитывает проект. При отправке команде независимые запросы выполняются параллельно. Свежая проверка прав на оформление владельца и проверка сохранённой версии на сервере остаются обязательными.
- **Отправка без потери новых правок.** Во время сохранения и отправки показывается текущий статус. Повторное сохранение не запускается поверх отправки; правки, сделанные во время загрузки, остаются в редакторе с напоминанием сохранить их отдельно. Старая операция не подменяет оформление после переключения проекта.
-->

- **Clear sign-in status.** Verified accounts show a green Account verified badge beside the login, and the action changes to Sign in again. Successful sign-in also shows a confirmation message. Disconnecting or going offline hides the badge; action labels remain correct when changing languages.
- ⚡ **Faster avatar and frame saves.** Ordinary appearance saves no longer update an unchanged name across every repository, rewrite coordination settings or reload the project. Independent team-sharing reads run in parallel. Fresh authority checks for owner styling and server-side publication readback remain mandatory.
- **Sharing without losing newer edits.** Saving and sharing display their current status. Overlapping saves are blocked while sharing; edits made during upload remain in the editor with a reminder to save them separately. A superseded operation cannot replace appearance after switching projects.

## 0.41.2

<!-- short
- Ready-to-use GitLab browser sign-in: no application registration, Client ID or code copying.
- Automatic browser confirmation with protected callbacks and clear provider availability.
-->
<!-- short-ru
- Готовый вход через GitLab: без регистрации приложения, Client ID и копирования кода.
- Автоматическое подтверждение из браузера и понятная доступность платформ.
-->
<!-- ru
- **GitLab-вход настроен для всех.** Общее публичное приложение GitConnector уже зарегистрировано издателем. Пользователь нажимает подтверждение аккаунта, разрешает доступ в обычном браузере и возвращается в приложение. Регистрация OAuth-приложения, ручной Client ID и создание токена больше не нужны; служебная форма удалена из обычного интерфейса.
- **Подтверждение возвращается автоматически.** GitLab использует браузерный вход с PKCE, а не отклоняемый платформой запрос кода устройства. Настоящий вход и права владельца проверены через API. Временный callback принимает ответы только на локальном адресе, проверяет случайное состояние и закрывается после подтверждения, отмены или тайм-аута. Пароль, секрет приложения и токены не передаются в окно профиля.
- **Недоступная платформа не требует настройки от пользователя.** Если вход ещё не включён издателем, вместо технической инструкции показывается понятное сообщение. Локальные настройки и окно приложения не могут подменить общее OAuth-приложение. GitHub остаётся недоступным до отдельной регистрации издателем; синхронизация оформления по-прежнему предназначена для GitLab.
-->

- **GitLab sign-in is ready for everyone.** The publisher has registered GitConnector's shared public application. Users confirm the account, approve access in their normal browser and return to the app. Registering an OAuth application, entering a Client ID and creating a personal token are no longer required; developer setup fields have been removed from the normal interface.
- **Browser confirmation returns automatically.** GitLab uses authorization code with PKCE instead of its rejected device-code request. A real sign-in and project-owner role have been verified through the API. The temporary callback accepts only loopback requests, validates random state and closes on confirmation, cancellation or timeout. Passwords, client secrets and tokens never reach the profile renderer.
- **Unavailable providers do not ask users to configure anything.** A clear availability message replaces technical registration instructions. Local settings and renderer requests cannot replace the publisher's shared OAuth application. GitHub remains unavailable pending separate publisher registration; team appearance sharing remains GitLab-only.

## 0.41.1

<!-- short
- One Git account confirmation dialog with browser sign-in and GitLab/GitHub selection.
- Clearer profile layout, confirmed appearance reset and corrected owner controls.
-->
<!-- short-ru
- Единое подтверждение аккаунта Git с браузером и выбором GitLab/GitHub.
- Удобнее профиль, подтверждение сброса оформления и исправленная проверка владельца.
-->
<!-- ru
- **Единый вход через браузер.** В профиле осталось одно подтверждение аккаунта Git с выбором GitLab или GitHub, кодом входа, отменой и понятными сообщениями вместо GITLAB_CONNECT. Издателю нужно один раз зарегистрировать OAuth-приложение: пока публичный Client ID не настроен, окно показывает инструкцию, а не обещает успешный вход. Пароль Git не запрашивается; токены хранятся в защищённом хранилище системы, истёкшие OAuth-сессии обновляются автоматически. Вход GitHub проверяет аккаунт и права; отправка оформления команде пока доступна только для GitLab.
- **Упорядоченное оформление профиля.** Имя и аккаунт, предпросмотр, аватар, ник и рамка собраны в понятные группы. Сброс аватара и цветов требует подтверждения; отмена сохраняет оформление. Окно входа открывается поверх настроек, а кнопки остаются доступны при прокрутке.
- **Корректные права владельца.** Убрана зависимость пульсации ника от необязательного доступа к списку адресов профиля. Владелец личного пространства GitLab определяется и при отсутствии поля owner в ответе проекта; роль проверяется через API, а не по локальному нику. При недоступных особых эффектах показывается причина. Отмена входа, офлайн-режим и смена проекта не позволяют запоздалому ответу восстановить отменённую сессию.
-->

- **One browser sign-in flow.** Profile now has one Git account confirmation with GitLab/GitHub selection, a short authorization code, cancellation and actionable messages instead of GITLAB_CONNECT. The publisher must register its OAuth application once: until a public Client ID is configured, setup instructions appear instead of a false sign-in promise. Git passwords are never requested; credentials stay in OS-encrypted storage and expired OAuth sessions refresh automatically. GitHub verifies identity and repository roles; team appearance sharing remains GitLab-only.
- **An organized profile editor.** Identity, account, preview, avatar, nickname and frame controls are grouped clearly. Resetting appearance requires confirmation; cancelling preserves the draft. Account confirmation opens above Settings with accessible actions while its content scrolls.
- **Correct owner controls.** Optional email-list permissions no longer disable an already verified owner's text pulse. GitLab personal-namespace ownership is recognized even when the project response omits owner; authority comes from the provider API, never a local nickname. Disabled effects explain why. Cancellation, Offline mode and repository changes prevent late replies from restoring a cancelled session.

## 0.41.0

<!-- short
- Custom avatars, gradient frames and nickname colours in commit history and Coordination.
- Verified owner styling and one-time reuse of the existing GitLab account.
-->
<!-- short-ru
- Свои аватары, градиентные рамки и цвет ника в коммитах и координации.
- Оформление владельца с проверкой прав и однократное подтверждение входа GitLab.
-->
<!-- ru
- **Свой профиль.** Картинка аватара, градиенты, форма и толщина рамки, скругление и цвет ника видны в истории и деталях коммитов. Исходное авторство Git остаётся неизменным.
- **Оформление команды.** Профиль можно отправить в отдельный приватный Snippet проекта. Изменения читаются другими обновлёнными клиентами, не добавляя файлов в рабочую копию. Для сопоставления используются хеши подтверждённых email; картинки очищаются от метаданных и уменьшаются перед отправкой.
- **Подтверждённый владелец.** Красные оттенки ника и пульсация доступны только владельцу проекта, чьи права проверены через GitLab API. В координации заголовок сокращён до «Участники», а возле владельца отображается подпись цветом ника.
- **Понятный вход.** Существующую авторизацию Git можно использовать после однократного подтверждения. Токены не попадают в окно интерфейса и не копируются из Git-хранилища в настройки. Если прав API не хватает, показывается явный запрос API-авторизации.
- ⚡ **Спокойная история.** Анимация работает только для видимых элементов, останавливается в скрытом окне и учитывает системное уменьшение движения. История по-прежнему отрисовывает только нужные строки, а повторные запросы профилей объединяются и кешируются.
-->

- **Your own profile.** Choose an avatar image, gradients, frame shape and width, rounded corners and a nickname colour for commit history and details. Original Git authorship is preserved.
- **Team appearance.** Share appearance through a separate private project Snippet. Other updated clients read it without adding working-copy files. Matching uses confirmed-email hashes; images are resized and stripped of metadata before upload.
- **Verified owner.** Red nickname shades and text pulse require project ownership verified through the GitLab API. Coordination now says “Participants” and labels the owner in their nickname colour.
- **Clear account verification.** Reuse the existing Git sign-in after one confirmation. Credentials never reach the interface or get copied from Git storage into settings. Insufficient API permissions produce an explicit API sign-in prompt.
- ⚡ **Quiet history.** Animations run only on visible elements, pause in hidden windows and respect reduced motion. History still renders only necessary rows; duplicate profile reads are coalesced and cached.

## 0.40.0

<!-- major -->
<!-- short
- Coordination now follows edits, commits, publication and actual receipt by teammates.
- Faster lock publication, clear delivery states and a refreshed major-update card.
-->
<!-- short-ru
- Координация учитывает правки, коммиты, Push и настоящее получение изменений коллегой.
- Быстрее отправка замков, понятные статусы и новая рамка глобального обновления.
-->
<!-- ru
- **Полный цикл защиты.** Созданные и изменённые файлы занимают активные замки; локальный коммит их не освобождает. После попадания работы в общую ветку сохраняется запись об опубликованном изменении. Коллега со старой копией видит требование получить изменения; одного Fetch недостаточно. Получение подтверждается историей его локального HEAD или совпадающим закоммиченным содержимым. Координация сама не делает Pull и не меняет рабочие файлы.
- **Понятные списки и статусы.** Активная работа отделена от свёрнутого списка опубликованных изменений с поиском и порционной загрузкой. Повторные публикации заменяют одну запись файла, а не создают карточку на каждый коммит. Видно, что редактируется, сохранено только в коммите, зарезервировано, опубликовано или пока ожидает отправки. Неподтверждённая отправка явно помечается предупреждением.
- **Одна защита для ИИ и интерфейса.** Поддерживаемые хуки ИИ и встроенный редактор учитывают активные Full/Lite-замки и неполученные опубликованные изменения. Свободные строки совместимого Lite-файла остаются доступны во время редактирования; опубликованное изменение на старой базе требует сначала Pull или слияния. Очередь не выдаёт файл до получения необходимой версии. Обоим участникам нужна эта версия протокола.
- ⚡ **Быстрее синхронизация.** Хук отправляет замки после правки, не дожидаясь окончания ответа ИИ. Успешная отправка нового пакета не сопровождается лишним повторным Fetch. В открытом окне проверки ориентируются на трёхсекундный период, в фоне — на 15 секунд при обычных настройках; реальная задержка зависит от сети и Git-сервера. Фоновая отправка и автозахват больше не используют короткий четырёхсекундный сетевой предел хуков. Явный отказ авторизации или политики ветки не запускает бесполезные повторные отправки.
- **Автозахват без пропусков и лишних файлов.** Учитываются изменения в ещё не отправленных коммитах, даже если наблюдатель уже видит ноль локальных изменений. Приложение и хуки одинаково исключают новые Git-игнорируемые файлы. Устаревшие собственные автоматические замки таких файлов снимаются без изменения содержимого; явные резервы и чужие замки не удаляются этим правилом.
- **Новая карточка глобального обновления.** Чёткая градиентная рамка с читаемым фоном в тёмной, светлой и розовой темах. Постоянная анимация рамки убрана; закрытый список опубликованных файлов не создаёт тысячи скрытых карточек.
-->
- **Complete protection lifecycle.** New and modified files acquire active claims; a local commit does not release them. Once work reaches the shared branch, a published-change receipt remains. Older checkouts show that the changes must be received; Fetch alone is insufficient. Receipt is proved by local HEAD ancestry or matching committed file content. Coordination never performs Pull or edits working files itself.
- **Clear lists and states.** Active work is separate from a collapsed, searchable, paginated published-changes list. Repeated publications replace one file receipt rather than adding a card per commit. Editing, committed-only, reserved, published and awaiting-publication states are distinct. Unconfirmed publication is explicitly shown as a warning.
- **One protection model for agents and the UI.** Supported AI hooks and the built-in editor enforce active Full/Lite claims and unreceived published changes. Unoccupied lines of compatible Lite files remain editable during active work; published changes against an old base require Pull or merge first. The queue cannot grant a file before the required version is received. Both teammates need this protocol version.
- ⚡ **Faster synchronization.** Hooks publish claims after an edit instead of waiting for the AI turn to end. Successful acquisition batches avoid a redundant Fetch. Visible-window checks target a three-second period, with 15 seconds in the background under normal settings; real latency depends on the network and Git server. Background publication and automatic acquisition no longer use the short four-second hook network ceiling. Explicit authentication or branch-policy refusals do not trigger redundant publication retries.
- **Automatic claims without gaps or clutter.** Committed-but-unpushed changes remain discoverable even when the watcher sees no local changes. The app and hooks consistently exclude new Git-ignored paths. Legacy own automatic claims on those paths are retired without changing content; explicit reservations and foreign claims are not removed by this rule.
- **Refreshed major-update card.** A crisp gradient frame keeps text readable in dark, light and Rose themes. The perpetual border animation is removed; a collapsed published-files list creates no thousands of hidden cards.

## 0.39.12

<!-- short
- Clear GitLab sign-in prompt when Git credentials are missing or expired.
- Coordination is rechecked after sign-in; credentials stay outside the interface and logs.
-->
<!-- short-ru
- Понятное окно входа в GitLab, если авторизация Git отсутствует или истекла.
- После входа координация проверяется заново; учётные данные не попадают в интерфейс и журналы.
-->
<!-- ru
- **Вход в GitLab.** При явной ошибке авторизации активного онлайн-проекта появляется окно с объяснением и красным предупреждением: для продолжения координации нужно подтвердить вход. Кнопка запускает браузерную авторизацию через настроенный Git Credential Manager. Повторить вход можно в настройках профиля; пароль внутри приложения не запрашивается. Поддерживается HTTPS-доступ к gitlab.com; отсутствие подходящего помощника показывается отдельно.
- **Проверка после входа.** Синхронизация замков проверяется заново, и только подтверждённый результат считается успехом. Недоступность сети, медленный локальный Git и отказ защищённой ветки не выдаются за необходимость входа. Непроверенные замки по-прежнему защищают файлы; неудавшаяся правка ИИ автоматически не повторяется.
- **Безопасное управление сессией.** Учётные данные передаются только между Git и его настроенным помощником, без сохранения в настройках приложения, IPC или журналах. Одновременно открывается один процесс входа. Отмена, смена проекта, офлайн-режим и закрытие прекращают ожидание; запоздалый ответ не считается успешным входом.
-->
- **GitLab sign-in.** An explicit credential failure in the active online project opens a clear dialog with a red warning that sign-in is required to continue coordination. The button starts browser authentication through the configured Git Credential Manager. Sign-in is also available in Profile settings; the app never asks for a password. HTTPS remotes on gitlab.com are supported, with a separate message when the required helper is unavailable.
- **Verification after sign-in.** Lock synchronization is checked again, and only a verified result counts as success. Network failures, slow local Git reads and protected-branch rejection are not mistaken for missing authentication. Unverified locks continue protecting files; failed AI edits are never replayed automatically.
- **Safe session handling.** Credentials pass only between Git and its configured helper, not app settings, IPC or logs. Only one sign-in flow runs at a time. Cancel, project changes, offline mode and shutdown stop waiting; a late response cannot report successful sign-in.

## 0.39.11

<!-- short
- Faster coordination recovery after temporary local or network timeouts.
- Less repeated registry work and adaptive bulk claims, with foreign locks still protected.
-->
<!-- short-ru
- Быстрее восстановление координации после временных сбоев.
- Меньше повторных проверок и быстрее массовое занятие файлов; чужие замки защищены.
-->
<!-- ru
- ⚡ **Восстановление синхронизации.** После временной ошибки активный проект перепроверяется через секунду; при повторных сбоях интервал постепенно растёт до 30 секунд. Успешная полная проверка сбрасывает задержку. Офлайн-режим, смена проекта и закрытие отменяют отложенную перепроверку. Повторяются проверки, а не правки файлов.
- ⚡ **Меньше лишней работы.** Неизменившийся реестр замков повторно использует проверенный снимок. Проверка перед правкой ИИ не читает ненужные ей настройки интерфейса. Размер пакета автоматического занятия файлов адаптируется к скорости обработки от 32 до 128 путей; при замедлении пакеты уменьшаются.
- **Понятнее временные ошибки.** Задержка локального чтения Git показывается одним предупреждением, без ошибочного совета заново войти на сервер. Только безопасное чтение неизменяемого дерева может повториться один раз в общем ограниченном бюджете времени; сетевые и пишущие команды этим механизмом не повторяются.
- **Защита замков сохранена.** Непроверенное состояние не считается свободным. Подтверждённый серверный захват нельзя вытеснить более ранней локальной датой файла; чужие Full-замки и занятые строки Lite остаются защищены. Автоматическая перепроверка не восстанавливает потерянное содержимое файлов и не заменяет резервное копирование.
-->
- ⚡ **Synchronization recovery.** After a temporary failure, the active project is rechecked after one second; repeated failures gradually back off to 30 seconds. Only a complete successful check resets recovery. Offline mode, project changes and shutdown cancel pending retries. Checks are retried, never filesystem edits.
- ⚡ **Less redundant work.** An unchanged lock registry reuses its verified snapshot. AI edit preflight skips unrelated UI configuration reads. Automatic claim batches adapt from 32 to 128 paths and shrink when processing slows down.
- **Clearer temporary errors.** A slow local Git read produces one warning instead of misleading sign-in advice. Only an immutable tree read may retry once within the shared deadline; network and write commands are not replayed by that mechanism.
- **Lock safety retained.** Unverified state is never treated as free. An earlier local file timestamp cannot displace a confirmed server claim; foreign Full Locks and occupied Lite lines remain protected. Recovery checks cannot restore lost file contents or replace backups.

## 0.39.10

<!-- short
- Window buttons and icons scale with the interface and stay inside the header.
- Controls remain reachable above Settings; normal close and unsaved-edit protection are preserved.
-->
<!-- short-ru
- Кнопки окна и значки масштабируются вместе с интерфейсом и не выходят за заголовок.
- Кнопки доступны поверх настроек; сохранена защита несохранённых правок при закрытии.
-->
<!-- ru
- **Кнопки окна без наложений.** Свернуть, развернуть/восстановить и закрыть масштабируются вместе с интерфейсом от 15% до 200%, включая плавный переход размера. Место справа резервируется и для кнопок, и для индикаторов AI; значки не перекрывают содержимое. Поддерживаются тёмная, светлая и розовая темы.
- **Обычное поведение окна.** Кнопки остаются доступны поверх настроек и стартового экрана; значок восстановления обновляется при изменении состояния окна. Закрытие проходит через обычный механизм с защитой несохранённых правок, без принудительного завершения. На macOS сохранена системная рамка окна.
-->
- **Window controls without overlaps.** Minimize, Maximize/Restore and Close scale with the interface from 15% to 200%, including smooth size transitions. Header space is reserved for the buttons and AI indicators, keeping the controls clear of content in dark, light and Rose themes.
- **Normal window behavior.** Controls remain reachable above Settings and setup; the Restore icon follows actual window state. Close follows the normal unsaved-edit protection rather than forcibly terminating the window. macOS retains its native frame.

## 0.39.9

<!-- short
- Searchable claim cards and owner-verified GitLab member removal.
- Safer hand-off, Discard, recovery and shutdown; clearer public guide.
-->
<!-- short-ru
- Поиск и карточки занятых файлов; удаление участников владельцем GitLab.
- Безопаснее передача, откат, восстановление и закрытие; новый понятный README.
-->
<!-- ru
- **Участники GitLab.** Владелец подключает свой аккаунт через защищённое локальное хранилище, явно связывает профиль с настоящим логином и удаляет прямое участие с двумя подтверждениями. Унаследованный доступ проверяется отдельно; публичное чтение не блокируется. Офлайн-режим отключает управление.
- **Удобнее координация.** Поиск по файлу, папке и владельцу в обоих списках; адаптивные карточки и порционная загрузка больших списков. Пустой устаревший профиль можно убрать отдельно, без удаления аккаунта.
- **Сохранность рабочих файлов.** Передача всегда оставляет локальную копию. Receive и откат сохраняют recovery-данные перед заменой; восстановление файла атомарное. Ошибка отката не перезаписывает новые правки и сохраняет кнопку восстановления. Закрытие ждёт завершения принятых операций записи.
- **Публичный проект.** Новый короткий README с нейтральными иллюстрациями и честными ограничениями. Проверки приватности распространяются на каждое разрешённое изображение; добавлены тесты аварийного завершения и прав GitLab.
- **Анимация часов.** Часы недавних изменений надёжно запускаются после прокрутки обратно к файлу. Невидимые анимации остаются остановленными, без циклов перерасчёта размеров и удержания объектов анимации.
- **Проверки публичности.** Служебная ветка координации проверяется по строгой схеме, а не как исходный код: корректные замки снова синхронизируются. Устаревшие пустые профили скрываются отдельно от Git-истории; переименование не требует удаления коммитов.
-->
- **GitLab members.** The verified owner connects an account using encrypted local storage, explicitly associates profiles with real logins, and removes direct membership with two confirmations. Effective inherited access is checked; public reading remains public. Offline mode disables management.
- **Clearer coordination.** Search files, folders and owners in both lists; responsive cards and incremental display keep large lists manageable. Obsolete empty profiles can be retired without deleting accounts.
- **Working-file safety.** Hand-off always keeps a sender copy. Receive and Discard flush recovery data before replacing files; file recovery is atomic. Failed Discard does not force-restore over newer edits and retains an Undo action. Quit waits for accepted file writes.
- **Public project.** A short illustrated README uses fictional data and documents real limits. Privacy validation covers every approved illustration; crash-interruption and GitLab permission regressions are included.
- **Clock animations.** Recently edited file clocks reliably restart after scrolling back into view; offscreen animations remain cancelled without layout loops or retained animation objects.
- **Public-repository checks.** The coordination service ref uses strict metadata validation instead of source-layout rules, allowing valid claims to synchronize. Obsolete empty profiles are retired separately from Git history; a nickname change never requires deleting commits.

## 0.39.7

<!-- short
- Online coordination always includes new and modified files; no project opt-in is needed.
- Background file watching keeps claims current with a hidden window.
- Profile Offline mode pauses coordination. Foreign Full Locks and overlapping Lite lines remain protected online.
-->
<!-- short-ru
- Новые и изменённые файлы координируются онлайн без отдельных переключателей.
- Автозахват работает и при скрытом окне.
- Офлайн-режим профиля приостанавливает координацию. Онлайн чужой Full-замок запрещает запись, Lite защищает занятые строки.
-->
<!-- ru
- **Координация без дополнительных настроек.** Автозахват изменённых и новых, ещё не отслеживаемых файлов всегда работает онлайн. Переключатели убраны; старые выключенные значения больше не отключают защиту. Игнорируемые и служебные файлы по-прежнему исключены. Замки передают пути и владельцев, а не содержимое файлов; отдельное согласие на предпросмотр рабочей копии сохранено.
- **Фоновый автозахват.** Наблюдение за файлами выполняется в основном процессе и не зависит от открытой вкладки или видимости окна. События объединяются, большие списки обрабатываются ограниченными пакетами, а повторная инициализация сохраняет ключ участника.
- **Один офлайн-переключатель и строгая защита.** Офлайн-режим в профиле приостанавливает синхронизацию и автоматические замки, включая отложенные пакеты. Возврат онлайн возобновляет обработку изменений. Онлайн автоматическая защита не допускает обход чужого Full-замка через старую политику; Lite-замки запрещают пересечение строк, оставляя остальные строки доступными поддерживаемым AI-инструментам.
-->
- **Coordination without extra settings.** Automatic claims always cover modified and new, untracked files online. The project switches are removed, and legacy disabled values no longer turn off protection. Ignored and service files stay excluded. Claims share paths and owners, not file contents; the separate working-copy preview consent is preserved.
- **Background automatic claims.** Filesystem observation runs in the main process independently of the selected view or window visibility. Events coalesce, large lists use bounded batches, and repeated initialisation preserves the participant key.
- **One Offline switch and strict protection.** Profile Offline mode pauses synchronization and automatic claims, including queued batches. Returning online resumes pending changes. Online automatic protection cannot bypass a foreign Full Lock through a legacy policy; Lite claims block overlapping lines while leaving unrelated lines available to supported AI tools.

## 0.39.6

<!-- short
- Changing a profile nickname keeps the same participant, locks and queue.
- Proven legacy aliases are grouped without guessing by names or mail prefixes.
- Coordination shows your selected profile name and marks your own row.
-->
<!-- short-ru
- Смена ника сохраняет участника, замки и очередь.
- Подтверждённые старые псевдонимы объединяются без догадок по имени или почте.
- Координация показывает выбранный ник профиля и отмечает вашу строку.
-->
<!-- ru
- **Ник отдельно от участника.** Изменение имени в профиле сохраняет постоянный ключ владельца, существующие замки и место в очереди. Имя сохраняется локально даже без сети и передаётся при следующей подтверждённой синхронизации.
- **Безопасное исправление старых дублей.** Старые псевдонимы связываются только по сохранённым идентификаторам установки. Совпадающие имена и префиксы почты не считаются доказательством. Миграция сохраняет Full/Lite-замки, адресатов передач и возраст задач; неоднозначные записи не удаляются.
- **Понятный список участников.** Собственная строка отмечена «вы» и использует выбранный ник профиля. Подтверждённые псевдонимы показываются вместе; разные участники с одинаковыми именами остаются отдельными. Для передачи профиля между компьютерами обеим сторонам нужна обновлённая версия.
-->

- **Nickname separate from identity.** Changing the profile name preserves the stable ownership key, existing locks and queue position. The label saves locally even offline and publishes with the next verified synchronization.
- **Safe legacy duplicate repair.** Old aliases are linked only through saved installation identifiers. Matching names or email prefixes are not evidence. Migration preserves Full/Lite locks, transfer recipients and task ages; ambiguous records are not deleted.
- **Clear participant roster.** Your own row is marked “you” and uses the selected profile nickname. Proven aliases appear together; distinct participants with identical names stay separate. Both clients need the update to exchange profile labels.

## 0.39.5

<!-- short
- New-file locks can appear before the first commit, with explicit opt-in.
- AI lock checks no longer download integration history.
- Fresh locks are distinguished from delayed cleanup and failed publication.
-->
<!-- short-ru
- Замки новых файлов видны до первого коммита при явном согласии.
- Проверка AI не загружает историю основной ветки.
- Актуальные замки, отложенная очистка и сбой отправки различаются.
-->
<!-- ru
- **Новые файлы в координации.** В Настройки → Проект добавлена отдельная опция включения новых, ещё не отслеживаемых файлов в автозахват. Нужен также включённый автозахват локальных изменений. Передаются только пути и метаданные замков, не содержимое. Обе опции требуют согласия; игнорируемые Git файлы исключаются на стороне движка. Собственные Lite-замки обновляют диапазоны при последующих правках.
- **⚡ Небольшая проверка перед записью AI.** Обработчик получает только реестр замков, без загрузки истории основной ветки. Повторная отправка реестра после конфликта также не загружает эту историю.
- **Точные состояния синхронизации.** Свежий реестр больше не считается устаревшим из-за задержки основной ветки; очистка замков при этом безопасно откладывается. Подтверждённое отсутствие нового реестра и успешный повторный запрос учитываются корректно. Ошибки чтения и отправки замков показываются раздельно; сбой проверки по-прежнему запрещает поддерживаемые правки AI.
-->

- **New files in Coordination.** Settings → Project has a separate opt-in to include new, untracked files in automatic claims. Local-change auto-claim must also be enabled. Only paths and lock metadata are shared, not contents. Both choices require consent; the engine excludes Git-ignored untracked files. Own Lite claims update their ranges after subsequent edits.
- **⚡ Smaller checks before AI writes.** Preflight fetches only the lock registry, without downloading integration history. Registry push conflict retries also avoid that history.
- **Accurate synchronization states.** A fresh registry is no longer considered stale because integration refresh is delayed; destructive cleanup safely waits. Confirmed missing new registries and successful retries are recognized correctly. Lock read and publication failures are reported separately; failed verification still denies supported AI edits.

## 0.39.4

<!-- short
- AI writes verify fresh team locks and stop safely when verification fails.
- Incomplete synchronization is no longer shown as success.
- Stale installed integration scripts are repaired automatically.
-->
<!-- short-ru
- AI проверяет актуальные замки и откладывает запись при сбое проверки.
- Неполная синхронизация больше не выдаётся за успешную.
- Устаревшие скрипты интеграции автоматически обновляются.
-->
<!-- ru
- **Проверка перед записью AI.** Подключённый обработчик обновляет реестр перед редактированием, включая файлы, которые раньше считались свободными. При сбое сети или внутренней ошибке возвращается явный запрет вместо молчаливого пропуска. Проверка ограничена по времени; один запрос обновляет весь набор файлов.
- **Безопасная синхронизация.** Недостаточно получить доступ только к основной ветке: актуальность реестра блокировок проверяется отдельно. Без свежих данных обработчики начала и завершения AI-сеанса не снимают замки и не передают очередь. В интерфейсе неполная синхронизация отмечается предупреждением.
- **Актуальная интеграция.** При запуске проверяется содержимое установленных скриптов, а не только номер версии. Отсутствующие и устаревшие файлы восстанавливаются без изменения посторонних настроек и обработчиков.
- **Честные границы защиты.** Полный замок запрещает редактирование файла и Unity-пары; Lite защищает пересекающиеся строки. Офлайн-режим отключает координацию. Для Codex необходимо доверие к обработчикам через /hooks; произвольные команды терминала и внешние редакторы не являются защищёнными инструментами записи.
-->

- **Check before AI writes.** Connected editor hooks refresh the registry before editing, including paths previously considered free. Network and internal verification failures produce an explicit deny instead of a silent pass. One bounded refresh covers the complete target set.
- **Safer synchronization.** Access to the integration branch alone does not prove registry freshness. Session-start and stop hooks do not release locks or promote queued work without fresh coordination and integration data. Incomplete synchronization is shown as a warning.
- **Current integration scripts.** Startup verifies installed script contents rather than only the version stamp. Missing or outdated files are repaired without replacing unrelated settings or hooks.
- **Honest protection boundaries.** Full locks block the file and its Unity sidecar; Lite claims protect overlapping lines. Offline mode disables coordination. Codex requires hook trust through /hooks; arbitrary shell commands and external editors are outside the protected write tools.

## 0.39.3

<!-- short
- Small pushes inspect only objects missing from the selected server.
- LFS uploads use exact payload IDs, without scanning all history again.
-->
<!-- short-ru
- Push проверяет только объекты, которых ещё нет на выбранном сервере.
- LFS отправляет конкретные данные без повторного обхода всей истории.
-->
<!-- ru
- ⚡ **Быстрый Push небольших изменений.** Опубликованная история исключается по актуальному ответу именно выбранного сервера. Даже после перезапуска приложения наличие старых LFS-файлов больше не заставляет заново проверять весь проект. Устаревшие локальные ссылки, другой сервер и резервные ветки не считаются доказательством публикации.
- ⚡ **LFS без второго обхода истории.** Проверяются все непубликовавшиеся коммиты и выбранные теги, включая указатели на уже удалённые файлы. Передаются конкретные неизменяемые данные с настоящим прогрессом; если новых LFS-данных нет, отдельная отправка LFS не запускается. Объём кэша ограничен.
- **Безопасность ускоренного Push.** Изменение ветки, тегов или адреса отправки после проверки требует новой проверки. Подтверждение конечного коммита на сервере, защита адреса LFS и пользовательские Git-хуки сохранены. Время ожидания сети по-прежнему учитывается честно.
-->

- ⚡ **Faster small pushes.** Already published history is excluded using a current response from the selected server. Existing historical LFS files no longer trigger another complete project scan, even after restarting the application. Stale tracking refs, other servers and recovery branches are not publication evidence.
- ⚡ **LFS without a second history walk.** All outgoing commits and selected tags are checked, including pointers deleted from the current tree. Exact immutable payload IDs are uploaded with real progress; no new LFS payloads means no separate LFS upload. Cache size is bounded.
- **Safe accelerated Push.** Branch, tag or destination changes after inspection require rechecking. Final server-tip verification, LFS endpoint protection and user Git hooks remain enabled. Network waiting time is still reported honestly.

## 0.39.2

<!-- short
- Ordinary pushes skip unnecessary Git LFS commands.
- Recent files: lightning, three clock ages, filters and visible-only animations.
- Disk load is a warning, not an error.
-->
<!-- short-ru
- Push без LFS больше не запускает лишние команды Git LFS.
- Недавние: молния, три цвета часов, фильтры и анимации только видимых строк.
- Нагрузка на диск показывается предупреждением, не ошибкой.
-->
<!-- ru
- ⚡ **Push без лишней проверки LFS.** Наличие LFS-указателей проверяется по небольшим неизменяемым объектам Git. Неизменившиеся коммиты используют ограниченный кэш; без указателей отдельные команды Git LFS не запускаются. Исторические удалённые указатели и отправляемые теги не пропускаются; настоящая передача LFS сохраняет проверку безопасности и прогресс.
- **Только действительно недавние файлы.** Молния действует первую минуту, белые часы — от 1 до 4 минут, жёлтые — от 4 до 7, красные — от 7 до 10. В недавнем списке нет файлов без действующего значка; через 10 минут файл плавно исчезает. Повторное изменение возвращает молнию. Проверяется настоящее время файла, а не момент обнаружения приложением.
- **Удобный выбор недавних.** Небольшое меню предлагает только молнии, только часы или все недавние файлы. Есть возврат ко всем изменениям, клавиатурная навигация и сохранение выбранного фильтра. Добавление всего в индекс по-прежнему действует на все изменённые файлы.
- ⚡ **Анимации только на экране.** Молния даёт короткую вспышку, стрелки часов движутся только у видимых строк. Один наблюдатель обслуживает список, скрытые и удалённые строки освобождаются; свёрнутое окно и другие разделы приостанавливают эффекты. Режим уменьшенного движения поддерживается; обновление метаданных не заставляет строки временно исчезать.
- **Нагрузка на диск — предупреждение.** Сообщение выделяется оранжевым и сохраняет безопасную остановку операции; непроверенное влияние другого процесса не выдаётся за установленный факт.
-->

- ⚡ **Push without redundant LFS checks.** Small immutable Git objects determine whether LFS pointers exist. Unchanged commits use a bounded cache; no pointers means no separate Git LFS commands. Deleted historical pointers and pushed tags remain covered, with actual LFS transfer safety and progress intact.
- **Only genuinely recent files.** Lightning covers the first minute; white clocks cover minutes 1–4, yellow 4–7, and red 7–10. The recent list excludes files without active markers and fades them out after ten minutes. Editing resets the lightning marker. Actual file timestamps are used, not discovery time.
- **A useful recent-file menu.** Choose lightning only, clocks only or all recent files, or return to all changes. Keyboard navigation and saved filters are supported. Stage all still includes all changed files.
- ⚡ **Visible-only animations.** Lightning flashes briefly and clock hands move only in visible rows. One observer serves the list; hidden and removed rows release their effects, while a hidden window or another view pauses them. Reduced motion is supported and metadata refresh does not temporarily remove known rows.
- **Disk load is a warning.** The message uses orange warning styling and retains safe operation stopping, without claiming an unverified process is the cause.

## 0.39.1

<!-- short
- Smooth interface resizing from 15% to 200%.
- Theme choices use a brief text gleam instead of a decorative dot.
-->
<!-- short-ru
- Плавная смена размера интерфейса от 15% до 200%.
- Короткий блик текста у выбора темы вместо декоративной точки.
-->
<!-- ru
- **Плавная смена размера.** Ползунок и пресеты мягко меняют масштаб без рассинхронизации окна и интерфейса. Настройки сохраняют удобный размер, а панели не пересчитываются на каждом промежуточном шаге. Максимум уменьшен до 200%; прежние большие значения безопасно ограничиваются. Сброс, отмена и режим уменьшенного движения поддерживаются.
- **Аккуратный выбор темы.** Розовая точка убрана. При наведении или фокусе клавиатуры текст невыбранной темы получает короткий блик соответствующего цвета; уже выбранная тема не анимируется.
-->

- **Smooth interface resizing.** The slider and presets ease between scales without window/interface timing mismatches. Settings retains a usable size and panels are not repeatedly recalculated at intermediate steps. The maximum is now 200%; older larger values are safely clamped. Reset, Cancel and reduced motion remain supported.
- **Cleaner theme choices.** The Rose dot is removed. Hover or keyboard focus gives an unselected theme a brief matching text gleam; the selected theme does not animate.

## 0.39.0

<!-- short
- Optional recent-file markers and newest-first sorting in Unstaged.
- Readable Rose theme and searchable 30-language menu (core labels; English fallback).
- Three size presets plus a 15–400% slider, reset and readable Settings.
-->
<!-- short-ru
- Метки свежих файлов и сортировка от новых к старым вне индекса.
- Розовая тема и поиск среди 30 языков (основные подписи; остальное на английском).
- Три размера, свой масштаб 15–400%, сброс и читаемые настройки.
-->
<!-- ru
- **Свежие файлы видны сразу.** В «Настройки → Внешний вид» можно включить небольшие значки только для файлов вне индекса. По умолчанию они выключены. Бирюзовая молния обозначает первые 60 секунд, фиолетовые часы — от 1 до 3 минут, нейтральное кольцо — от 3 до 6 минут; затем значок исчезает, не сдвигая название. Подсказка показывает реальную дату и время изменения или добавления файла, а не время его обнаружения приложением. Читаются только метаданные, без содержимого файлов и сетевых запросов.
- **Новые файлы сверху, старые снизу.** Кнопка сортировки возле фильтров переключает дерево папок и общий список по времени изменения. Полные пути различают одинаковые имена; неизвестное время отправляет файл в конец. Сортировка сохраняется, работает вместе с фильтрами и не меняет область действия «Добавить всё в индекс».
- **Розовая тема с читаемыми цветами.** Отдельная палитра для текста, панелей, предупреждений, статусов, подсветки кода, различий и заголовка окна. Контраст основного и вспомогательного текста проверяется автоматически.
- **30 языков с поиском.** Выпадающий список ищет по родному, английскому и локализованному названию языка. Основные подписи и новые настройки переведены; остальные тексты явно используют английский, а не выдают себя за полный перевод. На новой установке выбран английский; сохранённый язык не сбрасывается. Выбор поддерживает клавиатуру, мгновенное превью и отмену.
- **Свой размер от 15% до 400%.** Три прежних пресета дополнены ползунком с точным процентом и кнопкой сброса до 100%. Масштабируется интерфейс, а настройки сохраняют удобный размер для восстановления. Ctrl+0 возвращает 100%; «Отмена» возвращает сохранённый размер.
-->

- **Recent edits at a glance.** Settings → Appearance can enable small markers in Unstaged, off by default. A teal flash covers the first 60 seconds, a violet clock covers minutes 1–3, and a neutral ring covers minutes 3–6; it then disappears without moving the filename. Hover shows the actual modification or addition date and time, never the app's discovery time. Only filesystem metadata is read, with no file-content reads or network requests.
- **Newest files first.** The sort button beside the filters switches between the folder tree and a globally time-ordered list. Full paths distinguish identical filenames; unknown timestamps sort last. The preference persists and works with filters without changing Stage all's scope.
- **A readable Rose theme.** A dedicated palette covers text, panels, warnings, statuses, syntax, diffs and the window title bar. Main and secondary text contrast is checked automatically.
- **A searchable 30-language menu.** Search native, English or localized language names. Core labels and new settings are translated; other text explicitly falls back to English, not a claimed full translation. Fresh installs use English and saved choices remain intact. Keyboard navigation, live previews and Cancel are supported.
- **Custom interface size from 15% to 400%.** Three existing presets now have a custom slider, precise percentage and reset to 100%. The interface scales while Settings retains a readable recovery size. Ctrl+0 restores 100%; Cancel restores the saved size.

## 0.38.9

<!-- short
- Faster LFS preparation without repacking existing assets.
- Real LFS percentages, readable history during upload and server-verified Push results.
-->
<!-- short-ru
- Быстрее подготовка LFS без повторной упаковки имеющихся ассетов.
- Реальные проценты LFS, доступная история во время отправки и проверка результата Push на сервере.
-->
<!-- ru
- ⚡ **Подготовка LFS без лишнего копирования.** В основной репозиторий переносятся только новые коммиты, деревья и указатели LFS, а не повторно упакованные ассеты. Исходные коммиты сохраняются в локальной резервной ссылке.
- **Понятная отправка LFS.** Отдельный компактный статус показывает этап, настоящие проценты, номер передаваемого файла и объём данных. Процент файла и счётчик завершённых объектов различаются; предполагаемый общий процент не выдумывается.
- **История остаётся доступной.** Просмотр коммитов не блокируется на время изолированной подготовки или отправки LFS. Короткая блокировка используется только для безопасного применения подготовленной истории.
- **Достоверный результат Push.** Успех подтверждается сравнением выбранной серверной ветки и тегов с отправленными данными. История и счётчик обновляются до уведомления; запоздавшие ответы не возвращают старые значения. Если проверка не удалась, предлагается Fetch вместо ложного сообщения об успехе.
- **Без дублей из резервной истории.** Служебные резервные ссылки LFS исключены из списка коммитов, общего количества и подсказок заголовка. Сами резервные данные не удаляются.
-->
- ⚡ **LFS preparation without redundant copies.** Only new commits, trees and LFS pointers are imported into the original repository, rather than repacked existing assets. Original commits remain reachable through a local recovery ref.
- **Clear LFS transfers.** A compact status shows the phase, real percentages, current file and transferred bytes. Per-file percentages and completed-object counters are distinct; no overall percentage is fabricated.
- **History stays available.** Commit browsing is not blocked during isolated preparation or LFS upload. The short write barrier covers only safe adoption of the prepared history.
- **Trustworthy Push results.** Success is confirmed against the intended server branch and tags. History and counters refresh before the notification; late responses cannot restore stale values. Unconfirmed results recommend Fetch instead of claiming success.
- **No recovery-history duplicates.** Private LFS backup refs are excluded from commit history, counts and title suggestions. Recovery data itself is retained.

## 0.38.8

<!-- short
- Large-file warnings and confirmed Git LFS preparation for unpublished commits.
- Real Push rejection diagnostics, console links and corrected branch-protection messages.
-->
<!-- short-ru
- Предупреждения о крупных файлах и подготовка неопубликованных коммитов через Git LFS с подтверждением.
- Точный ответ сервера при отказе Push, ссылка на консоль и исправленная диагностика защиты веток.
-->
<!-- ru
- **Крупные файлы через Git LFS.** Перед Push проверяются версии файлов от 100 МиБ,
  включая старые версии в неопубликованных коммитах. Подготовка требует подтверждения,
  сохраняет исходные коммиты локально и не удаляет ассеты. Опубликованная история,
  другие ветки и теги не изменяются. Нужны поддержка LFS и свободная квота на сервере.
- **Правдивая диагностика Push.** Общий отказ серверного обработчика больше не выдаётся
  за защиту ветки. Исходный ответ Git и сервера сохраняется в консоли и журнале;
  уведомление открывает соответствующую запись. Данные авторизации скрываются.
- **Готовый компонент LFS.** Установщик Windows включает официальный Git LFS 3.8.0
  с проверкой архива и исполняемого файла. Сохраняются лицензии компонента и зависимостей.
-->

- **Large files through Git LFS.** Push inspects file versions of at least 100 MiB,
  including old versions in unpublished commits. Preparation requires confirmation,
  keeps original commits locally and does not delete assets. Published history,
  other branches and tags stay unchanged. Server LFS support and quota are required.
- **Truthful Push diagnostics.** A generic server-hook rejection is no longer called
  branch protection. Original Git/server replies are retained in the console and journal;
  the notification opens the relevant entry. Authentication data is redacted.
- **Ready-to-use LFS component.** The Windows installer includes official Git LFS 3.8.0
  with verified archive and executable checksums. Component and dependency licences are preserved.

## 0.38.7

<!-- short
- Measured disk-load warning after 20 seconds; safe-boundary Stop.
- Real Push/Fetch phases, Git step timings and a separate red Amend warning.
-->
<!-- short-ru
- Предупреждение о нагрузке диска после 20 секунд и безопасная остановка между шагами.
- Этапы Push/Fetch, длительность шагов Git и отдельное красное предупреждение Amend.
-->
<!-- ru
- **Нагрузка диска без догадок.** Долгая операция показывает красное предупреждение
  только после двух свежих измерений высокой загрузки и очереди диска. Источник нагрузки
  не приписывается другому процессу без подтверждения. Короткие операции не запускают
  помощник измерений. Проверка работает локально в Windows, без отправки телеметрии.
- **Остановка на безопасной границе.** Кнопка отменяет ожидающую операцию или запрещает
  следующие шаги после завершения текущего. Запись Git не обрывается посередине;
  Pull со stash завершает связанную последовательность. Выполненные изменения не
  откатываются. Остановка не означает мгновенного завершения текущей команды Git.
- **Понятнее длительные операции.** Push и Fetch показывают реальные этапы сжатия,
  передачи и получения. В копируемой консоли сохраняется время отдельных команд,
  включая ожидание закрытия вывода вспомогательных процессов. Предупреждение Amend
  о коммите, который коллега мог забрать, вынесено в отдельную красную строку.
-->

- **Measured disk pressure.** A long operation shows a red warning only after two
  fresh high-utilization/queue measurements. Another process is not blamed without
  evidence. Short operations do not launch the probe. Windows measurements stay local;
  no telemetry is sent.
- **Safe-boundary Stop.** Stop cancels a queued operation or prevents later steps once
  the current step completes. Git writes are not interrupted midway; Pull with stash
  completes its linked sequence. Completed changes are not rolled back. Stop does not
  promise immediate termination of an already-running Git command.
- **Clearer long operations.** Push and Fetch show actual compression, transfer and
  reception phases. Copyable Console diagnostics include individual Git command timings
  and waits for helper output to close. Amend's teammate warning is a separate red line.

## 0.38.6

<!-- short
- **Verified Git runtime included; no dependency on the crashing system Git.**
- **Crashes and timeouts stay visible even after line-ending warnings.**
-->

<!-- short-ru
- **Проверенный Git внутри приложения вместо падающей системной версии.**
- **Предупреждения о переносах строк больше не скрывают сбой или таймаут.**
-->

<!-- ru
- **Проверенный Git внутри приложения.** Установленная Windows x64-сборка использует
  официальный Git for Windows 2.56.0. Архив проверяется по опубликованной SHA-256,
  а исполняемые файлы — дополнительно при запуске. Системный Git, пользовательские
  настройки и учётные данные других программ не изменяются. Повреждённый компонент
  вызывает понятное сообщение о переустановке, а не незаметный переход к другой версии.
- **Настоящая причина сбоя.** Падение процесса Git, остановка, превышение времени
  или лимита вывода показываются перед исходными предупреждениями. Сообщения CRLF/LF
  сохраняются для диагностики, но не подменяют код падения. Автоматического повторения
  записи в индекс или удаления блокировки нет: восстановление остаётся явным и проверяемым.
-->

- **Verified Git included.** Installed Windows x64 builds use official Git for Windows
  2.56.0. The archive is checked against its published SHA-256, with executable integrity
  checked again at startup. System Git, user settings and other applications' credentials
  remain unchanged. A damaged runtime prompts reinstallation instead of silently switching
  to a different Git version.
- **Actual failure preserved.** Git process crashes, termination, deadlines and output
  limits appear before the original warnings. CRLF/LF messages remain available without
  hiding the crash code. Index writes are not automatically retried and locks are not
  silently removed; recovery remains explicit and checked.

## 0.38.5

<!-- short
- **Original activity indicator restored; no misleading completion fill.**
- **Clearer branches, offline status and connected AI integrations.**
- **Git read failures retain their cause and can open the exact console entry.**
-->

<!-- short-ru
- **Прежний индикатор работы вместо неточной заполняющейся шкалы.**
- **Понятнее ветки, офлайн-режим и подключённые AI-интеграции.**
- **Ошибка чтения Git сохраняет причину и открывается в консоли.**
-->

<!-- ru
- **Прежний индикатор работы.** Stage, Unstage и остальные операции снова
  используют тонкий бегущий индикатор без процента заполнения. Таймер и реальные
  счётчики этапов сохранены. После завершения или ошибки индикатор сразу
  отключается; списки файлов и кнопка создания коммита не сдвигаются.

- **Понятные ошибки чтения репозитория.** Когда Git завершается без текста
  ошибки, сохраняется код завершения, сигнал или причина невозможности запуска.
  Для временного сбоя процесса предусмотрен один безопасный повтор чтения.
  Настоящая ошибка не подменяется пустым списком файлов или веток. Уведомление
  переведено и открывает точную запись в консоли для копирования.

- **Переводы и компактный офлайн-режим.** Локальные и удалённые ветки названы
  явно в обоих языках; коммит и изменение последнего коммита переведены на русский.
  Длинную офлайн-надпись заменяет оранжевая иконка. При наведении или фокусе
  появляются пояснение и переход к настройке синхронизации в профиле.
  Переход не включает синхронизацию без подтверждения пользователя.

- **Заметные подключённые интеграции.** Подключение обозначено отдельной
  зелёной меткой и мягким фоном, отключение — красной кнопкой. Локальная проверка
  показана отдельно: подключение не выдаётся за успешную проверку. Недоступная
  программа получает статус «Требует внимания», а не зелёную метку подключения.
  Системное отключение анимаций учитывается.
-->

- **Original activity indicator.** Stage, Unstage and other operations again use
  the thin travelling indicator, without a completion percentage. Timers and real
  phase counts remain. Completion or failure stops the indicator immediately;
  file lists and the Commit button stay stationary.

- **Clear repository read failures.** Git exits without stderr now retain their
  exit code, signal or launch failure. Temporary process failures get one safe
  read retry. Real errors never become fabricated empty file or branch lists.
  The localized notice opens the exact copyable console entry.

- **Localization and compact offline status.** Local and remote branch headings
  are explicit in both languages; Commit and Amend are translated into Russian.
  An orange icon replaces the lengthy offline label. Hover or keyboard focus
  reveals its explanation and a shortcut to the profile's synchronization setting.
  Navigation does not silently enable synchronization.

- **Clear connected integrations.** A separate green badge and subtle background
  identify connected integrations, while Disconnect is red. The local check is
  independent: connection is not presented as a passed check. Unavailable programs
  show Needs attention rather than a green connected badge. Reduced motion is respected.

## 0.38.4

<!-- short
- **One smooth top progress rail replaces duplicate moving loaders.**
- **File counts stay visible; progress does not rewind between phases.**
-->

<!-- short-ru
- **Одна плавная полоса сверху вместо двух бегущих загрузок.**
- **Счётчики файлов остаются видны; прогресс не откатывается между этапами.**
-->

<!-- ru
- **Один понятный индикатор вместо двух загрузок.** Stage, Unstage и остальные
  действия используют одну тонкую полосу сверху. Реальный счётчик подготовки
  плавно заполняет её слева направо. Когда точный прогресс не измеряется,
  используется спокойная дорожка ожидания без бегущей анимации и выдуманного
  процента. При переходе к сохранению объектов и обновлению индекса последнее
  измеренное заполнение сохраняется; завершение подтверждается зелёным цветом
  только после успешного ответа команды, а ошибка — красным.

- **Списки остаются на своём месте.** Дополнительные полосы внутри Stage/Unstage
  удалены, заголовки постоянно показывают число файлов. Этап и таймер доступны
  в строке состояния и подсказке верхнего индикатора. Место под верхнюю полосу
  зарезервировано, поэтому начало и окончание действия не сдвигают интерфейс.
  Поздние счётчики или этапы не возвращают полосу назад. Системное отключение
  анимации учитывается; обработка файлов и правила работы Git не изменены.
-->

- **One clear indicator instead of duplicate loaders.** Stage, Unstage and other
  actions share a single thin top rail. Actual preparation counts smoothly fill
  it from left to right. Unmeasured work uses a quiet waiting track without
  travelling animations or invented percentages. Saving objects and final
  indexing retain the last measured fill; green confirms a successful command
  response, while red indicates failure.

- **File lists stay in place.** Extra Stage/Unstage bars are removed and headers
  keep displaying file counts. The phase and elapsed time remain available in
  the status bar and the top rail's tooltip. Reserved rail space prevents layout
  shifts when work starts or ends. Late counters/phases cannot rewind progress.
  Reduced-motion preferences are respected; file processing and Git rules are unchanged.

## 0.38.3

<!-- short
- ⚡ **Large commits skip an expensive printable file summary.**
- **Clear all-files buttons and an animated Stage/Unstage progress bar.**
-->

<!-- short-ru
- ⚡ **Большие коммиты не тратят время на печатную сводку всех файлов.**
- **Постоянные кнопки для всего списка и плавная полоса Stage/Unstage.**
-->

<!-- ru
- ⚡ **Быстрее коммиты с тысячами файлов.** Git не рассчитывает лишнюю печатную
  сводку изменений после успешного коммита. В отдельной копии последнего коммита
  с 15 129 файлами замер составил 1,5 секунды вместо 5,7; результат зависит от
  диска, кэша и проверок проекта. Проверки, подпись, Amend и реальные ошибки
  сохранены. Проверка замков больше не сравнивает содержимое ради определения
  переименований: исходный и новый пути по-прежнему защищены. Автоматически
  обновляется только точная прежняя версия проверки; пользовательские изменения
  и настройки репозитория не перезаписываются.

- **Верхняя кнопка всегда относится ко всему списку.** «Добавить всё в индекс»
  и «Убрать всё из индекса» больше не меняют название и действие после щелчка
  по файлу. Фильтры типов влияют только на просмотр: кнопка обрабатывает весь
  список, включая скрытые фильтром строки. Исключённые из репозитория файлы
  и чужие замки по-прежнему проверяются. Действия с выбранными файлами доступны
  через контекстное меню; исключение из индекса не удаляет рабочие файлы.

- **Плавный прогресс Stage и Unstage.** Полоса находится под заголовком своей
  панели и не сдвигает списки, прокрутку или кнопку Commit. Подготовка большого
  Stage показывает фактическое число обработанных путей; сохранение объектов,
  обновление индекса и Unstage используют анимацию ожидания без выдуманных
  процентов. Видны текущий этап и прошедшее время. Успех и ошибка имеют разные
  цвета, устаревший прогресс другой операции или вкладки не появляется.
  Отключение анимации в системных настройках учитывается; постоянных фоновых
  таймеров и обработки каждого файла в интерфейсе не добавлено.
-->

- ⚡ **Faster commits with thousands of files.** Git skips its expensive printable
  change summary after a successful commit. An isolated copy of the last
  15,129-file commit took 1.5 seconds instead of 5.7; disk, cache and project
  checks still affect timing. Hooks, signing, Amend and real errors remain intact.
  The claim guard no longer compares file contents to infer renames: both old
  and new paths remain protected. Only an exact previously shipped guard is
  automatically refreshed; custom hooks and repository settings are not overwritten.

- **Header buttons always cover the entire list.** Stage all and Unstage all
  no longer change their labels or scope after clicking a file. Type filters
  only control the view: the header action includes rows hidden by the filter.
  Repository-excluded files and other people's claims remain checked. Selected-file
  actions remain in the context menu; unstaging does not remove working files.

- **Smooth Stage and Unstage progress.** Each bar sits beneath its own header
  without moving file viewports, scroll positions or Commit. Large Stage
  preparation uses actual processed-path counts; saving objects, final indexing
  and Unstage animate without invented percentages. The current phase and elapsed
  time remain visible. Success and failure have distinct colors, and stale
  progress from a different operation or tab is ignored. System reduced-motion
  preferences are respected; no always-running timers or per-file UI work is added.

## 0.38.2

<!-- short
- ⚡ **Large Stage selections prepare in bounded parallel batches.**
- **Live progress shows preparation, saving objects and updating the index.**
-->

<!-- short-ru
- ⚡ **Большой Stage подготавливается фрагментами, до четырёх одновременно.**
- **Виден прогресс: подготовка, сохранение объектов и обновление индекса.**
-->

<!-- ru
- ⚡ **Пакетный Stage без тысяч отдельных сбросов на диск.** На Windows выборки
  от 256 путей подготавливаются фрагментами по 512 файлов, до четырёх одновременно.
  Временные объекты сохраняются надёжным пакетом, затем обычный Git обновляет
  рабочий индекс одной командой. Нормальные правила .gitignore, преобразования
  текста, уже добавленные файлы и точный выбор сохраняются. Пользовательские
  clean/process-фильтры и sparse checkout используют обычный безопасный путь.
  Настройки репозитория не меняются. Повторный замер на 14 527 файлах / 1,1 ГБ
  занял 54,9 секунды; результат зависит от диска, содержимого и нагрузки,
  поэтому минута не гарантируется для каждого проекта.

- **Понятный прогресс большого Stage.** Рядом с таймером видны число подготовленных
  путей и текущий этап: подготовка, сохранение объектов или обновление индекса.
  Подготовленные файлы не выдаются за уже добавленные в Stage. Ошибка или отмена
  подготовки не меняет рабочий индекс; все временные процессы завершаются до
  очистки и снятия блокировки обновления приложения. Общий лимит пять минут
  и обычная диагностика ошибок сохраняются.
-->

- ⚡ **Batched Stage without thousands of individual disk flushes.** On Windows,
  selections of at least 256 paths prepare in batches of 512 files, with up to four
  workers. Temporary objects are saved as a durable pack, then ordinary Git updates
  the live index in one command. Normal ignore rules, text conversions, existing
  staging and exact selection are preserved. Custom clean/process filters and sparse
  checkout use the ordinary safe path. Repository settings are not changed. A repeat
  measurement on 14,527 files / 1.1 GB took 54.9 seconds; disk, content and load affect
  results, so one minute is not guaranteed for every project.

- **Clear progress for large Stage operations.** The timer shows prepared-path counts
  and the current phase: preparation, saving objects or updating the index. Prepared
  paths are never presented as already staged. Preparation failure or cancellation
  leaves the live index unchanged; all temporary processes exit before cleanup and
  before the update reservation is released. The shared five-minute limit and normal
  error diagnostics remain in place.

## 0.38.1

<!-- short
- **Move the entire commit panel below the files or the diff.**
- **Local AI checks show a short, honest result without a wall of text.**
-->

<!-- short-ru
- **Панель коммита целиком переносится под файлы или под изменения.**
- **Локальная проверка AI показывает короткий честный результат без лишнего текста.**
-->

<!-- ru
- **Перенос всей панели коммита.** Заголовок, описание, Amend и кнопка Commit
  перемещаются вместе: под списки файлов слева или под изменения справа.
  Место назначения подсвечивается при перетаскивании; перенести панель также
  можно кнопкой или клавишами влево/вправо. Положение сохраняется после перезапуска,
  текст и курсор не теряются. Изменение высоты работает на обеих сторонах;
  перетаскивание полей друг относительно друга заменено переносом всей панели.

- **Короткий результат локальной проверки.** В AI-интеграциях показывается одна
  строка: проверка пройдена, не пройдена или ещё не выполнена. Причина появляется
  только при проблеме. Неожиданный ответ не считается успехом, непроверенная
  интеграция не подсвечивается зелёным. Кнопка «Проверить локально» ясно указывает
  область проверки; она не обещает проверку входа в аккаунт или сервера провайдера.
  Подпись времени активности тоже стала короче.
-->

- **Move the complete commit panel.** Subject, description, Amend and Commit move
  together below the file lists on the left or below the diff on the right.
  Drop targets are highlighted; the panel can also move using a button or left/right
  keys. Placement survives restart without losing text or cursor position. Height
  resizing works on either side; field reordering is replaced by whole-panel docking.

- **Concise local check results.** AI integrations show one status line: passed,
  failed or not checked yet. A cause appears only on failure. Unexpected responses
  never count as success, and unchecked integrations are not highlighted green.
  The "Check locally" button makes the scope clear; it does not claim to verify
  provider account authentication or server availability. Activity labels are shorter too.

## 0.38.0

<!-- short
- **Clearer settings and dated build cards.**
- **Local AI integration checks and estimated activity time.**
- **Reorder commit fields and resize Stage/Unstage panels.**
-->

<!-- short-ru
- **Понятнее настройки и выбор сборок с датами.**
- **Проверка AI-интеграций и оценка времени активности.**
- **Перетаскивание полей коммита и изменение высоты Stage/Unstage.**
-->

<!-- ru
- **Настройки с понятным назначением.** Профиль расположен первым и отделён от
  остальных разделов. Раздел проекта показывает текущий репозиторий, объясняет
  настройки координации и приводит безопасные и опасные примеры исключений.
  Параметры проекта не заменяют .gitignore и не мешают локальным Stage и Commit.

- **Удобный выбор сборки.** Карточки показывают версию, канал, дату выпуска без
  времени и установленную сборку. Для сохранённых проверенных сборок даты
  восстанавливаются из реестра публикаций; неизвестные даты не выдумываются.
  Выбор другой сборки по-прежнему проверяет целостность установщика.

- **Настоящая локальная проверка AI-интеграций.** Кнопка проверки диагностирует
  наличие Codex или Claude, работоспособность доступного CLI, Node.js, настройки
  hooks и локальный движок интеграции. Отсутствующая программа и неполная настройка
  объясняются отдельно. Проверка ограничена по времени, не запускает платный запрос
  и не подтверждает доступность сервера или вход в аккаунт. Для Codex отдельно
  напоминается о проверке доверия hooks.

- **Время активности интеграций.** Для текущего проекта показывается оценка по
  журналам за период статистики, с объединением пересекающихся сессий. Это не
  точный секундомер: используется шаг пять минут, а неполные данные отмечаются.
  Подсчёт использует существующую фоновую обработку без дополнительного сканирования.

- **Рабочая область под себя.** Заголовок и описание коммита можно менять местами
  за рукоятки или клавишами вверх/вниз, не теряя введённый текст. Разделитель между
  Stage и Unstage изменяет высоту панелей; двойной щелчок возвращает равные размеры.
  Расположение сохраняется. Подсказки заголовка остаются видимыми при любом порядке
  полей, а обе панели файлов остаются доступными в небольшом окне.
-->

- **Settings with a clear purpose.** Profile is first and separated from the other
  sections. Project settings show the active repository, explain coordination options
  and provide safe and unsafe exclusion examples. Project options do not replace
  .gitignore or interfere with local Stage and Commit operations.

- **Easier build selection.** Cards show version, channel, publication date without
  time and the installed build. Dates for retained verified builds are restored from
  the publication registry; unknown dates are not invented. Selecting another build
  still verifies installer integrity.

- **Real local AI integration checks.** The check button diagnoses Codex or Claude
  installation, available CLI execution, Node.js, hook configuration and the local
  integration engine. Missing programs and incomplete setup have distinct guidance.
  Checks have a time limit, never send a billable request, and do not verify server
  availability or account authentication. Codex also shows a hook trust-review reminder.

- **Integration activity time.** The current project's log-based estimate covers
  the statistics period and merges overlapping sessions. This is not an exact
  stopwatch: it uses five-minute intervals and marks incomplete data. Counting reuses
  existing background processing without an additional scan.

- **An adjustable workspace.** Commit subject and description can swap positions
  using drag handles or up/down keys without losing text. The Stage/Unstage divider
  changes panel heights; double-click restores equal sizes. Layout is saved. Subject
  suggestions remain visible in either field order and both file panels remain usable
  in a small window.

## 0.37.2

<!-- short
- **Offline mode also hides Coordination in the sidebar.**
- **An open Coordination panel returns to Local Changes when going offline.**
-->

<!-- short-ru
- **Офлайн-режим скрывает и пункт «Координация» слева.**
- **При отключении синхронизации открытая координация возвращает к файлам.**
-->

<!-- ru
- **Полностью скрытая координация офлайн.** При отключённой синхронизации пункт
  «Координация» больше не остаётся в боковом меню рядом с локальными изменениями
  и историей. Он скрыт и при запуске, пока не загружены настройки. В онлайн-режиме
  пункт снова доступен; работа с файлами и ручные Fetch, Pull и Push сохранены.

- **Без открытой командной панели после перехода офлайн.** Если при отключении
  синхронизации открыты координация или радар, приложение возвращается к локальным
  изменениям. Повторная попытка открыть эти панели офлайн не запускает их загрузку.
  Поведение проверено в настоящем Electron вместе с остальными операциями интерфейса.
-->

- **Coordination fully hidden offline.** Disabling synchronization also hides
  Coordination from the sidebar alongside Local Changes and history. It is hidden
  during startup until settings have loaded. The entry returns online; file operations
  and manual Fetch, Pull and Push remain available.

- **No open team panel after switching offline.** If Coordination or Team Radar
  is open when synchronization is disabled, the app returns to Local Changes.
  Attempts to reopen either panel offline do not start loading it. This behavior
  is covered in real Electron checks alongside the other interface operations.

## 0.37.1

<!-- short
- **Completion notifications show operation time, including Fetch, Pull, Push and Commit.**
- **Filter buttons are 15% smaller; Stage and Unstage no longer jump.**
- **Offline mode hides Sync and Team Radar while keeping manual Git operations available.**
-->

<!-- short-ru
- **Уведомления показывают время Stage, Unstage, Fetch, Pull, Push и Commit.**
- **Фильтры меньше на 15%; Stage и Unstage больше не сдвигаются.**
- **Офлайн-режим скрывает синхронизацию и радар, сохраняя ручные операции Git.**
-->

<!-- ru
- **Время в уведомлении о завершении.** Stage, Unstage, Fetch, Pull, Push, Commit
  и другие явные операции показывают собственную измеренную длительность прямо
  в уведомлении: секунды, минуты и часы. Быстрые действия отмечаются «<1с».
  Время сохраняется при смене языка; уведомление не использует результат другой
  команды. Для подсчёта не добавляются новые фоновые таймеры.

- **Компактные фильтры без скачков интерфейса.** Кнопки и иконки уменьшены на 15%.
  Для Stage и Unstage выделено постоянное место: узкая панель всегда использует
  две строки, широкая — одну. Фильтр, счётчик, выделение файлов и более длинная
  надпись не перемещают кнопки и не меняют высоту заголовка. Проверены оба языка,
  светлая и тёмная темы, разные размеры панели и текста.

- **Офлайн-интерфейс без лишних командных кнопок.** При отключённой синхронизации
  скрыты обе кнопки синхронизации замков и радар команды. Открытый радар закрывается,
  его запоздавший ответ не возвращает старые данные; Push не запускает последующую
  синхронизацию замков. Fetch, Pull, Push и локальная работа остаются доступны вручную.
  При возвращении в онлайн командные кнопки снова появляются.
-->

- **Time in completion notifications.** Stage, Unstage, Fetch, Pull, Push, Commit
  and other explicit operations show their own measured duration directly in the
  notification: seconds, minutes and hours. Fast actions display "<1s".
  Time survives language changes and never comes from an unrelated command.
  No additional background timers are introduced.

- **Compact filters without layout jumps.** Buttons and icons are 15% smaller.
  Stage and Unstage have reserved space: narrow panes always use two rows and
  wide panes use one. Filtering, counts, selection and longer labels do not move
  buttons or change header height. Both languages, light and dark themes,
  different pane widths and text sizes are covered by layout checks.

- **Offline UI without unnecessary team controls.** Disabling synchronization
  hides both lock-sync buttons and Team Radar. An open radar closes, late responses
  cannot restore stale data, and Push no longer starts a follow-up lock sync offline.
  Fetch, Pull, Push and local work remain manually available. Team controls return
  when online mode is restored.

## 0.37.0

<!-- short
- **Quick filters: source code, assets and images, including Unity .meta pairs.**
- **Live operation time and a shared five-minute Git deadline.**
- **Timeouts link to the exact console error; Console and Log copy in one click.**
-->

<!-- short-ru
- **Быстрые фильтры: код, ресурсы и изображения, включая Unity .meta.**
- **Время операций и общий предел ожидания Git в пять минут.**
- **Переход из таймаута к ошибке; консоль и журнал копируются одной кнопкой.**
-->

<!-- ru
- ⚡ **Фильтры в заголовках Stage и Unstage.** Небольшие контрастные иконки показывают
  исходники разных языков, включая C#, 1С/BSL, C++, Java, JavaScript и Python;
  отдельные кнопки выбирают ресурсы Unity, модели, медиа и шрифты либо изображения.
  Кнопка «Все» сбрасывает фильтр. Unity .meta остаются рядом со своим типом файлов.
  Фильтры не читают содержимое файлов и не запускают дополнительные Git-процессы.

- **Понятный объём действия.** Счётчики показывают видимое и общее количество.
  «Stage видимые», «Unstage видимые» и действия с папками применяются только к
  показанным файлам; прежнее выделение сбрасывается при смене фильтра. Коммит по-прежнему
  включает весь индекс, что указано в подсказке кнопки. Правки в редакторе не теряются.

- **Время выполнения.** Stage, Unstage, Commit, Fetch, Pull, Push, команды консоли
  и явные действия координации показывают время в строке состояния: секунды,
  затем минуты и часы. Название операции, результат, время и репозиторий сохраняются
  в консоли и журнале. В простое таймер не работает.

- **Общий предел ожидания — пять минут.** Очередь, повторы и последовательные
  Git-команды одной операции делят общий бюджет. Просроченная задача в очереди
  не запускается позднее. Зависший Git завершается вместе с дочерними процессами;
  очередь записи освобождается после завершения очистки. Более короткие ограничения
  фоновых чтений сохранены. Перед повтором стоит проверить состояние репозитория:
  шаги, завершённые до таймаута, не откатываются автоматически.

- **Диагностика без ручного выделения.** Уведомление о таймауте остаётся пять минут,
  закрывается крестиком и открывает точную выделенную запись в консоли. Кнопка
  «Копировать» на вкладках консоли и журнала собирает видимый вывод, путь проекта,
  версию и время. Очень большой вывод копируется с явным ограничением последних
  двух миллионов символов, чтобы не подвешивать интерфейс.
-->

- ⚡ **Filters in the Stage and Unstage headers.** Small high-contrast icons select
  source code across languages, including C#, 1C/BSL, C++, Java, JavaScript and Python;
  separate filters show Unity assets, models, media and fonts, or images. All resets
  the filter. Unity .meta companions follow their source type. Filtering performs
  no content reads and starts no additional Git processes.

- **Honest action scope.** Counts show visible and total files. Stage visible,
  Unstage visible and folder actions operate only on shown files; changing the
  filter clears the previous selection. Commit still includes the whole index,
  explicitly noted in its tooltip. Unsaved editor content remains intact.

- **Operation timing.** Stage, Unstage, Commit, Fetch, Pull, Push, console commands
  and explicit coordination actions show seconds, minutes and hours in the status
  bar. The command, result, duration and repository enter Console and Log.
  No operation interval runs while idle.

- **One five-minute budget.** Queuing, retries and successive Git subprocesses
  share an operation deadline. Expired queue entries cannot start later. Hung Git
  is stopped with its child processes; the write gate remains held through cleanup.
  Shorter background-read limits remain. Check repository state before retrying:
  steps completed before a timeout are not automatically rolled back.

- **Copyable diagnostics.** A timeout notification stays for five minutes, has a
  dismiss button and opens its exact highlighted console entry. Copy on Console
  and Log collects the output, project path, version and timestamp. Very large
  output is explicitly limited to its most recent two million characters to avoid
  blocking the interface.

## 0.36.13

<!-- short
- **Offline mode in Profile pauses background team sync and AI claims, not local Git.**
- **Already-staged deletions no longer break Stage for other selected files.**
- **Offline status is explicit; online team guards and custom hooks stay protected.**
-->

<!-- short-ru
- **Офлайн-режим в профиле отключает фоновую синхронизацию команды и AI-замки, но не локальный Git.**
- **Уже добавленные в Stage удаления больше не срывают добавление других файлов.**
- **Режим явно обозначен; онлайн-защита и пользовательские хуки сохранены.**
-->

<!-- ru
- ⚡ **Офлайн-режим в Настройках → Профиль.** По умолчанию синхронизация команды
  включена. Переключатель приостанавливает фоновые запросы координации, присутствие,
  автоматический захват и публикацию предпросмотров во всех проектах, включая
  установленные AI-хуки. Локальные Stage/Unstage, Commit и редактор остаются доступны;
  Fetch/Pull/Push можно запускать вручную. Настройка сохраняется между запусками.

- **Понятное состояние вместо устаревшей команды.** Индикатор режима постоянно
  виден в строке состояния. Координация и радар сообщают, что актуальные замки
  не проверяются, а локальные ветки остаются видимыми даже при прошлой ошибке входа.
  Уже опубликованные замки переключатель не удаляет на сервере: их стоит освободить
  перед отключением. Возврат онлайн возобновляет обычную проверку и синхронизацию.

- **Повторный Stage удаления не срывает всю операцию.** Если файл уже удалён и
  удаление находится в индексе, повторный выбор сохраняет его и добавляет остальные
  выбранные файлы. Уже проиндексированные удаления не считаются новыми перемещениями.

- **Безопасное переключение и сохранение онлайн-защиты.** Новые и ожидающие
  запросы координации не начинают работу офлайн; начатые операции не обрываются
  посреди записи. Точное прежнее штатное содержимое pre-commit-хука обновляется
  автоматически, а изменённые пользователем и командные хуки не перезаписываются.
  Онлайн-предупреждения о чужих замках сохраняются. Проверены настоящие Stage/Commit,
  AI-хуки, массовая работа с Unity-файлами и повторные чтения без роста таймеров.
-->

- ⚡ **Offline mode in Settings → Profile.** Team synchronization stays enabled by
  default. The switch pauses background coordination, presence, auto-claims and
  working-copy publication in every project, including installed AI hooks. Local
  Stage/Unstage, Commit and editing remain available; Fetch/Pull/Push can still be
  launched manually. The preference survives restarts.

- **Explicit status instead of a stale team.** A persistent status-bar indicator,
  Coordination and Team Radar explain that current team locks are not checked.
  Local branches remain visible despite a previous sign-in failure. Previously
  published locks are not removed from the server by this switch: release them
  before disconnecting. Returning online resumes normal checks and synchronization.

- **Repeated Stage of a deletion no longer aborts the selection.** An absent file
  whose deletion is already staged is preserved while other selected files are
  staged. Already-indexed deletions are not counted as newly moved files.

- **Safe switching with online protection retained.** New and queued coordination
  requests do not start offline; operations in progress are not interrupted during
  writes. Only the exact previously shipped pre-commit hook is refreshed
  automatically; customized or team-managed hooks are not overwritten. Online
  teammate-lock warnings remain active. Real Stage/Commit, AI hooks, Unity bulk
  workflows and repeated reads without timer growth are covered by tests.

## 0.36.12

<!-- short
- **Stage/Unstage feedback no longer waits for slow background coordination.**
- **Missing generated files no longer break the whole selection; headless commit hooks receive EOF.**
- **Large Unity diffs render progressively, with resource cleanup and clearer diagnostics.**
-->

<!-- short-ru
- **Stage/Unstage не ждёт медленное фоновое обновление интерфейса.**
- **Исчезнувшие файлы не ломают весь выбор; устранено ожидание ввода в фоновом Git.**
- **Большие Unity-diff рисуются порциями; улучшены очистка памяти и диагностика.**
-->

<!-- ru
- ⚡ **Stage, Unstage и Commit не стоят в очереди за фоновым автоматическим захватом.**
  Операции индекса отделены от сетевой координации. После Stage/Unstage результат
  подтверждается быстрым локальным статусом, не дожидаясь уже запущенного обзора
  замков. Запоздавший ответ обзора не может вернуть старые файлы или стереть ветки.
  Для массового Stage на подтверждённых локальных NTFS/ReFS объекты Git
  сбрасываются на диск пакетом с сохранением надёжности fsync. Явные настройки
  пользователя не меняются; неизвестные и сетевые диски используют прежний режим.

- **Исчезнувшие с диска файлы не срывают весь Stage.** После ошибки устаревшего
  пути выбор сверяется с Git и повторяется один раз без исчезнувших файлов.
  Отслеживаемые удаления остаются в выборе; другие файлы не добавляются.
  Пропущенные пути не учитываются как успешно добавленные.

- **Фоновый Git не оставляет открытый ввод для хуков.** Неинтерактивные команды
  получают конец входного потока, чтобы хук, ожидающий ввод, не держал Commit
  бесконечно. Проверены настоящий Commit и обновление интерфейса на 525 Unity-файлах.
  Проверки хуков, таймауты и безопасное завершение процессов сохраняются.

- ⚡ **Большие Unity-diff отрисовываются небольшими порциями.** Интерфейс получает
  время для ввода и действий между порциями; сохраняются подсветка, номера строк
  и выбор строк для Stage. Закрытие или замена файла отменяет незавершённую работу
  и освобождает ссылки на старую панель. Добавлена подсветка материалов и анимаций.

- **Понятная диагностика координации и скорости на русском и английском.** Ошибка
  входа больше не описывается как запрет ветки: предлагается выполнить Fetch и
  проверить авторизацию. Повторные одинаковые предупреждения не засоряют журнал;
  паузы интерфейса обозначаются как диагностика, а не ошибка Git. Если реестр
  замков недоступен, Stage файлов, блоков и строк не обходит защиту коллег.
-->

- ⚡ **Stage, Unstage and Commit no longer queue behind background auto-claims.**
  Index operations use a separate lane from network coordination. Stage/Unstage
  feedback uses a fresh local Git snapshot instead of joining an in-flight lock
  overview. Late overview replies cannot restore old files or erase branch state.
  Bulk Stage batches Git object flushes on confirmed local NTFS/ReFS volumes
  while preserving fsync durability. Explicit user policies remain unchanged;
  unknown and network filesystems retain the existing write mode.

- **Vanished generated files do not break the entire Stage selection.** A stale
  path failure reconciles the exact selection and retries once without vanished
  files. Tracked deletions remain selected; unrelated files stay untouched and
  skipped paths are not counted as successfully staged.

- **Headless Git closes stdin for hooks.** Noninteractive commands deliver EOF,
  preventing a hook waiting for input from holding Commit indefinitely. Real
  Commit and renderer feedback are tested with 525 Unity files. Hook checks,
  timeouts and safe process termination remain enabled.

- ⚡ **Large Unity diffs render in small batches.** Input can be handled between
  batches without changing syntax colors, line numbers or selected-line Stage.
  Replacing or closing a preview cancels pending work and releases the old pane.
  Materials and animation files now use the data syntax colors too.

- **Clearer coordination and performance diagnostics in both languages.** Auth
  failures no longer masquerade as protected-branch failures, and suggest Fetch
  to check sign-in. Repeated identical warnings are deduplicated; UI pauses are
  diagnostics, not failed Git commands. Unreadable lock registries fail closed
  for file, hunk and selected-line Stage instead of bypassing teammate protection.

## 0.36.11

<!-- short
- **Large Stage/Unstage selections no longer fail with spawn ENAMETOOLONG on Windows.**
- **Exact file selection and both halves of renames are preserved.**
-->

<!-- short-ru
- **Исправлена ошибка spawn ENAMETOOLONG при массовом Stage/Unstage в Windows.**
- **Сохраняется точный выбор файлов, включая обе части переименований.**
-->

<!-- ru
- **Массовый Stage и Unstage без ограничения длины командной строки Windows.**
  Список выбранных файлов передаётся Git через входной поток. Тысячи длинных путей
  больше не приводят к ошибке spawn ENAMETOOLONG. Весь выбор обрабатывается одним
  запуском Git с прежними проверками блокировки индекса и отмены операции.

- **Точный выбор файлов при больших операциях.** Пробелы, кириллица и квадратные
  скобки в именах передаются буквально. Пары Unity `.meta`, добавленные и удалённые
  файлы обрабатываются корректно; Unstage снимает обе части переименования и
  сохраняет рабочие файлы. Пустой выбор не снимает с индекса остальные файлы.
-->

- **Bulk Stage and Unstage bypass the Windows command-line length limit.**
  Selected paths are sent to Git over standard input. Thousands of long paths no
  longer cause spawn ENAMETOOLONG. One Git process handles the entire selection,
  retaining index-lock checks, retries and cancellation.

- **Exact file selection during large operations.** Spaces, Unicode and brackets
  in filenames are passed literally. Unity `.meta` pairs, additions and deletions
  work correctly; Unstage handles both halves of a rename while preserving working
  files. An empty selection cannot unstage other files.

## 0.36.10

<!-- short
- **Compact notifications in the lower-left corner leave Commit accessible.**
- **Long errors scroll inside the card; recovery buttons and Close stay visible.**
-->

<!-- short-ru
- **Компактные уведомления слева снизу не перекрывают Commit.**
- **Длинные ошибки прокручиваются внутри карточки; кнопки действий и крестик остаются видны.**
-->

<!-- ru
- **Компактные уведомления слева снизу.** Карточки расположены над строкой состояния,
  а короткие сообщения занимают только нужную ширину. Уведомления Stage, Unstage и
  Commit больше не растягиваются по центру окна и не перекрывают кнопку Commit.

- **Длинные ошибки не закрывают рабочую область большой панелью.** Полный текст
  доступен с прокруткой внутри карточки. Кнопки повторения, Undo и восстановления
  блокировки располагаются под текстом и переносятся на следующую строку при
  необходимости; крестик остаётся сверху. Размер всей стопки уведомлений ограничен.

- **Сохранены время показа и доступность действий.** Важные ошибки остаются на пять
  минут, простые проблемы — минимум на десять секунд. Независимое закрытие карточек,
  обе темы и увеличенный размер текста поддерживаются и в узком окне.
-->

- **Compact notifications in the lower-left corner.** Cards sit above the status
  bar, while short messages use only the width they need. Stage, Unstage and Commit
  notifications no longer stretch across the center of the window or cover Commit.

- **Long errors no longer take over the workspace.** The complete message remains
  available by scrolling inside the card. Retry, Undo and lock-recovery buttons sit
  below the text and wrap when needed, while Close stays at the top. The notification
  stack also has a bounded height.

- **Display times and accessible actions are preserved.** Critical errors remain
  for five minutes and routine problems for at least ten seconds. Independent card
  dismissal, both themes and enlarged text remain supported in narrow windows.

## 0.36.9

<!-- short
- **Stable scrolling during Stage, Unstage and right-click.**
- **Faster selection in large file lists.**
- **Context menus stay open until an actual scroll or dismissal.**
-->

<!-- short-ru
- **Прокрутка не прыгает при Stage, Unstage и ПКМ.**
- **Быстрее выбор файлов в больших списках.**
- **Контекстное меню не закрывается от запоздавших событий прокрутки.**
-->

<!-- ru
- ⚡ **Быстрее выбор файлов и открытие меню в больших списках.** Обычный клик и ПКМ
  больше не пересобирают дерево файлов. При Stage и Unstage неизменившиеся строки
  файлов и папок обновляются на месте; вложенность пар файлов и `.meta` сохраняется.

- **Прокрутка обеих панелей сохраняется при Stage и Unstage.** Перенос файлов и
  фоновое обновление не сбрасывают положение списков. Высота строк за пределами
  экрана учитывает выбранный размер текста. Исправление работает и при отключённой
  подсветке перемещения; опустевший список возвращается к началу независимо от второго.

- **Контекстное меню не закрывается само сразу после ПКМ.** Запоздавшие события
  без фактического перемещения списка больше не закрывают меню. Настоящая прокрутка,
  Escape и клик за пределами меню по-прежнему закрывают его.
-->

- ⚡ **Faster file selection and context menus in large lists.** Clicking or
  right-clicking no longer rebuilds the file tree. Stage and Unstage update unchanged
  file and folder rows in place, preserving nesting for files and their `.meta` pairs.

- **Both panes retain their scroll positions during Stage and Unstage.** Moving
  files and background refreshes no longer reset the lists. Off-screen row heights
  respect the selected text size. This also works with movement highlighting disabled;
  an emptied list returns to the top independently of the other pane.

- **Context menus stay open after right-click.** Delayed events without an actual
  change in scroll position no longer dismiss the menu. Actual scrolling, Escape
  and clicking outside the menu still close it.

## 0.36.8

<!-- short
- **Checked index.lock recovery is now available in Pull errors.**
- **Retry keeps the original repository, branch and options.**
- **A failed pre-Pull stash no longer risks applying an older stash.**
-->

<!-- short-ru
- **В ошибках Pull доступны кнопки безопасного восстановления index.lock.**
- **Повтор сохраняет исходный репозиторий, ветку и параметры.**
- **Ошибка stash перед Pull больше не приводит к попытке применить старый stash.**
-->

<!-- ru
- **Понятная ошибка index.lock при Pull и безопасное восстановление.** Вывод Fetch
  перед ошибкой больше не скрывает кнопки «Повторить» и «Удалить зависший index.lock
  и повторить…». Удаление доступно только для проверенной устаревшей блокировки и
  требует подтверждения; работающий Git-процесс, свежий или изменившийся lock
  останавливают восстановление. Полный вывод остаётся в журнале, а панель ошибки
  показывается пять минут и закрывается крестиком.

- **Повтор Pull не зависит от повторно открытого диалога.** Сохраняются исходные
  репозиторий, удалённая ветка, режим rebase и параметр stash. При смене вкладки
  повтор и восстановление блокировки не запускаются в другом репозитории. Те же
  проверки действуют после предложения автоматически сохранить локальные правки.

- **Старые записи stash защищены при ошибке перед Pull.** Если сохранить текущие
  правки не удалось, Pull останавливается и возвращает исходную ошибку. Больше нет
  продолжения операции с попыткой применить ранее существовавший stash.
-->

- **Readable index.lock errors and checked recovery in Pull.** Fetch progress
  before the error no longer hides Retry and Remove stale index.lock and retry.
  Removal is offered only for a verified old lock and requires confirmation;
  active Git processes, fresh locks and changed lock identities stop recovery.
  The complete output remains in the log, while the error card lasts five minutes
  and can be closed manually.

- **Pull retries retain their original request.** The repository, remote branch,
  rebase mode and stash option no longer depend on a reopened dialog. Switching
  tabs prevents Retry or lock recovery from acting in another repository. The
  same checks apply after accepting the automatic stash offer.

- **Existing stashes are protected when preparing Pull fails.** If current edits
  cannot be stashed, Pull stops and returns the original failure. It no longer
  proceeds to an attempt to apply a pre-existing stash.

## 0.36.7

<!-- short
- **Faster repository loading and large file lists.**
- **Stronger protection for Git commands, files and updates.**
- **Bounded caches, downloads and log scans reduce memory pressure.**
-->

<!-- short-ru
- **Быстрее загрузка репозиториев и больших списков файлов.**
- **Усилена защита Git-команд, файлов и обновлений.**
- **Ограничены кэши, загрузки и сканирование логов для снижения расхода памяти.**
-->

<!-- ru
- ⚡ **Быстрее открываются ветки, история и координация.** Повторяющиеся чтения статуса
  объединяются, независимые запросы выполняются параллельно, а общие настройки читаются
  из одного согласованного снимка. Отменённый запрос больше не сохраняется как пустая
  история и не создаёт впечатление пропавшего репозитория. Проверки и согласование
  записей Sync используют пакетное чтение вместо отдельных Git-процессов на запись.
  Крупные пакеты замков записываются быстрее с ограничением количества служебных pack-файлов.

- ⚡ **Большие списки файлов отзывчивее при Stage и Unstage.** Неизменившиеся строки
  интерфейса переиспользуются. Для чрезмерно сложных одиночных строк кода включается
  облегчённое отображение без потери текста; обычная подсветка и переходы сохраняются.
  Запоздавший diff больше не подменяет актуальные строки для Stage.

- ⚡ **Меньше лишней работы перед открытием главного окна.** В релизной сборке убрано
  ненужное декодирование строк, а загрузка компонента обновлений больше не выполняется
  на пути первого открытия окна. Его зависимости собраны в один файл; повторные
  синхронные проверки Node убраны из обновления интерфейса. Защита приложения и
  проверка IPC остаются включены.

- **Усилена защита локальных файлов и Git-команд.** Проверяются границы открытого
  репозитория, опасные пути Windows, символические ссылки и аргументы Git. Данные из
  репозитория безопаснее выводятся в интерфейсе; редактор повторно проверяет внешние
  изменения перед сохранением. Release-токены не передаются запускаемым Git-процессам.

- **Безопаснее обновления и сетевые изображения.** Добавлены ограничения размера,
  времени и параллельных загрузок, защищённая обработка перенаправлений и потоковая
  проверка исторических установщиков. Обновлён Electron и устранены известные проблемы
  зависимостей; Windows-сборки получили дополнительную защиту загрузки приложения.
  Установщик проверяет опасные общие каталоги. В новом деинсталляторе возвращено штатное
  восстановление при ошибке обновления и убран собственный обход с удалением после перезагрузки.

- **Undo проверяется до отмены изменений.** Если резервная запись для возврата
  слишком велика, Discard предлагает выбрать меньше файлов и ничего не удаляет.
  Поддержан прежний формат записей Undo, а большие резервные файлы Hand off
  восстанавливаются частями без загрузки целого файла в память.

- ⚡ **Меньше лишнего расхода памяти при длительной работе.** Ограничены кэши и порции
  чтения журналов, корректно обрабатываются незавершённые записи и смена репозитория.
  При выходе проверяется принадлежность renderer-процесса, включая повторное
  использование Windows его идентификатора.
-->

- ⚡ **Branches, history and coordination load faster.** Concurrent status reads are
  coalesced, independent requests run in parallel, and shared settings use one
  consistent snapshot. Canceled reads no longer become cached empty history or make
  a busy repository appear to disappear. Sync record validation and reconciliation
  use batch reads instead of a separate Git process per record.
  Large lock batches use faster writes with a budget for additional pack files.

- ⚡ **Large file lists respond faster to Stage and Unstage.** Unchanged interface
  rows are reused. Pathologically complex single code lines use a lightweight view
  without losing text; ordinary highlighting and navigation remain available.
  Delayed diff responses no longer replace the current lines selected for Stage.

- ⚡ **Less unnecessary work before the main window opens.** Release builds no longer
  decode strings unnecessarily, and loading the updater component is off the initial
  window-opening path. Its dependencies are bundled into one file, and repeated
  synchronous Node checks are removed from interface refreshes. Application protections
  and IPC validation remain enabled.

- **Stronger local-file and Git-command protection.** Registered repository boundaries,
  Windows path aliases, symbolic links and Git arguments are validated. Repository
  metadata is rendered more safely, and the editor rechecks external changes before
  saving. Release credentials are not inherited by Git processes.

- **Safer updates and remote images.** Downloads have size, time and concurrency limits,
  protected redirect handling and streamed historical-installer verification. Electron
  and vulnerable dependencies are updated; Windows packages have additional application
  loading protections.
  The installer checks dangerous shared directories. The new uninstaller restores
  standard update rollback and removes the custom reboot-delayed deletion override.

- **Undo is checked before changes are discarded.** If the recovery manifest would
  be too large, Discard asks for a smaller selection without deleting anything.
  The previous Undo fingerprint format remains supported, and large Hand off backups are restored
  in chunks without loading the entire file into memory.

- ⚡ **Less unnecessary memory pressure during long sessions.** Caches and log-reading
  batches are bounded, incomplete records and repository switches are handled safely.
  Shutdown verifies renderer ownership, including Windows process-ID reuse.

## 0.36.6

<!-- short
- **Commit no longer makes a busy repository look empty.**
- **Push counts refresh immediately without waiting for coordination.**
- **Large-repository Git work and update shutdown are faster and bounded.**
-->

<!-- short-ru
- **Commit больше не превращает занятый репозиторий в пустой.**
- **Счётчик Push обновляется сразу, не ожидая координацию.**
- **Git в больших проектах и завершение обновления стали быстрее и ограничены по времени.**
-->

<!-- ru
- ⚡ **Commit больше не скрывает ветки и Remotes в занятом репозитории.** Отменённое
  фоновое чтение теперь повторяется после завершения записи вместо подмены результата
  пустым `HEAD`. Последнее подтверждённое дерево веток остаётся на экране, поэтому упаковка
  объектов и packed refs в большом проекте больше не выглядят как потеря репозитория.

- ⚡ **Результат Commit и новый Push появляются сразу.** Статус и расхождение с upstream
  обновляются быстрым путём, не ожидая координацию, а проверка staged-файлов выполняется
  одним пакетным проходом вместо запуска отдельного процесса для каждого пути. Большие
  коммиты быстрее возвращают управление интерфейсу.

- **Фоновая координация больше не удерживает локальные Git-операции.** Чтение входящих
  передач не выполняет скрытый `fetch`, а синхронные проверки Git получили жёсткие таймауты
  и безопасные ошибки. Недоступная сеть или зависший worker больше не задерживают Commit,
  Stage и обновление счётчиков.

- ⚡ **Обновление полностью завершает старое поколение приложения.** Перед принудительным
  выходом завершаются только renderer-процессы текущего экземпляра, поэтому зависший старый
  интерфейс не остаётся после установки, не расходует ядро процессора и не накапливает память.
  Установщик при этом не попадает под принудительное завершение.
-->

- ⚡ **Commit no longer hides Branches and Remotes in a busy repository.** A cancelled
  background read is retried after the write completes instead of being converted into an
  empty `HEAD` result. The last confirmed branch tree stays visible, so object packing and
  packed refs in a large project no longer look like repository loss.

- ⚡ **Commit results and the new Push count appear immediately.** Status and upstream
  divergence use a fast refresh path that does not wait for coordination, while staged-path
  validation runs in one batched pass instead of starting a process for every file. Large
  commits return control to the interface sooner.

- **Background coordination no longer holds up local Git operations.** Incoming-transfer
  reads perform no hidden `fetch`, and synchronous Git probes now have hard timeouts and safe
  failures. An unavailable network or a stuck worker no longer delays Commit, Stage, or count
  refreshes.

- ⚡ **Updates now finish the previous app generation completely.** Before a forced exit,
  only renderer processes recorded for the current instance are terminated, so a stuck old
  interface cannot survive installation, consume a CPU core, or retain memory. The installer
  itself is deliberately excluded from that cleanup.

## 0.36.5

<!-- short
- **Concurrent edits now use race-safe ownership and keep Unity asset pairs together.**
- **Work-in-progress sharing is private by default and validates every transfer.**
- **Desktop commands and updates now enforce stricter trust boundaries.**
-->

<!-- short-ru
- **Параллельные правки защищены от гонок, а пары Unity-ассетов не разделяются.**
- **Черновики теперь приватны по умолчанию, а каждая передача проверяется.**
- **Команды приложения и обновления получили более строгие границы доверия.**
-->

<!-- ru
- ⚡ **Параллельная работа больше не выдаёт один файл двум владельцам.** Захват файлов
  выполняется атомарно, состояние очереди сходится после одновременных запросов, а Unity-ассет
  и его `.meta` всегда передаются вместе. Если другой клиент успел первым, изменение
  останавливается с явным конфликтом вместо скрытой перезаписи.

- **Интеграция с Codex безопасно переживает одновременные и прерванные правки.** Наблюдение за
  `apply_patch` защищено от обхода путей и повреждённых сообщений, незавершённая операция
  записывается в журнал и корректно восстанавливается после перезапуска.

- **Обмен незавершённой работой теперь выключен по умолчанию.** Передача включается явно,
  отклоняет секреты, слишком большие файлы и пути вне репозитория, подтверждается получателем
  и удаляется после успешного применения. Это уменьшает риск случайно показать локальный код.

- **Desktop-интерфейс принимает только разрешённые команды и пути.** IPC ограничен явным
  списком операций, все файловые действия остаются внутри выбранного репозитория, а завершение
  приложения блокирует новые изменения до полной остановки фоновых задач.

- **Публикация обновлений проверяет весь путь от исходников до установщика.** Релиз фиксирует
  точный commit, повторно скачивает и сверяет SHA-512 загруженного файла, защищает историю
  откатов и публикует канал обновлений только после успешной проверки всех артефактов.
  Старые установщики сохраняются в реестре по обычным правилам хранения, а прежний список
  архивируется. Версии без полных данных проверки больше не предлагаются для установки
  из списка предыдущих сборок.

- **Передача файлов не зависает на некорректных Windows-путях.** Попытки выйти за пределы
  репозитория отклоняются независимо от вида разделителя пути, а проверка родителей
  гарантированно заканчивается на корне диска. Обычная передача и Undo сохраняются.
-->

- ⚡ **Concurrent work no longer grants the same file to two owners.** Claims are acquired
  atomically, queue state converges after simultaneous requests, and a Unity asset always
  travels with its `.meta` file. If another client wins first, the edit stops with an explicit
  conflict instead of silently overwriting work.

- **Codex integration now survives concurrent and interrupted edits safely.** `apply_patch`
  observation rejects path traversal and malformed messages, journals unfinished operations,
  and recovers them consistently after a restart.

- **Work-in-progress sharing is now disabled by default.** Transfers require explicit opt-in,
  reject secrets, oversized files and paths outside the repository, require acknowledgement,
  and are removed after successful application. This reduces accidental exposure of local code.

- **The desktop interface accepts only approved commands and repository paths.** IPC uses an
  explicit operation allowlist, filesystem actions stay within the selected repository, and
  shutdown prevents new mutations until background work has fully stopped.

- **Update publication now verifies the complete source-to-installer path.** A release freezes
  the exact commit, downloads the uploaded installer and checks its SHA-512, preserves verified
  rollback history, and publishes the update channel only after every artifact passes readback.
  Legacy installers remain in the registry under normal retention and their original inventory
  is archived. Versions without complete verification metadata are no longer offered for
  installation from the historical-build picker.

- **Hand-off no longer hangs on malformed Windows paths.** Paths escaping the repository
  are rejected with either slash style, and parent traversal always stops at the filesystem
  root. Normal transfers and Undo remain available.

## 0.36.4

<!-- short
- **Commit search now understands numbered series, aliases and implicit first entries.**
- **Composite suggestions preserve new text and never rewrite issue references.**
- **Indexed search over 2,000 commits is faster and uses substantially less memory.**
-->

<!-- short-ru
- **Поиск коммитов понимает серии, варианты номера и неявную первую запись.**
- **Составные подсказки сохраняют новый текст и не меняют номера задач.**
- **Индексированный поиск по 2 000 коммитам стал быстрее и экономнее по памяти.**
-->

<!-- ru
- ⚡ **Поиск и подсказки названий коммитов теперь понимают историю проекта.** Варианты
  `#1`, `№1`, `No. 1` и завершающий номер считаются одной серией, регистр и пунктуация не
  мешают совпадению, а старая запись без номера распознаётся как вероятная первая. Поэтому
  после `Tempter fix` корректно предлагается `Tempter fix #2`, а опечатка всё равно находит
  подходящее название даже глубоко в истории.

- **Составные названия изменяются без потери нового текста.** Для
  `Tempter fix & Test clouds` номер добавляется только к найденной части, а `& Test clouds`
  остаётся на месте и при показе, и после принятия подсказки. Число внутри фразы, например
  `Fix #122 login`, считается ссылкой на задачу и никогда не увеличивается как номер серии.

- ⚡ **Поиск до 2 000 последних коммитов переведён на переиспользуемый ограниченный индекс.**
  Запрос разбирается один раз, дорогое исправление опечаток выполняется только для короткого
  списка кандидатов и имеет общий лимит даже для сложных составных фраз. Кэш сокращён до двух
  репозиториев, удерживаемая индексами память в стресс-тесте снижена примерно на 67%, а после
  освобождения ссылок полностью возвращается сборщику мусора.
-->

- ⚡ **Commit search and naming suggestions now understand the project's own history.**
  `#1`, `№1`, `No. 1` and a trailing bare number share one series, case and punctuation do
  not hide a match, and an older unnumbered entry is recognised as a likely first item.
  `Tempter fix` can therefore lead to `Tempter fix #2`, while a typo still finds the relevant
  name deep in history.

- **Composite names are changed without losing newly typed text.** For
  `Tempter fix & Test clouds`, numbering is applied only to the recognised clause and
  `& Test clouds` survives both the displayed suggestion and accepting it. A number inside
  a phrase such as `Fix #122 login` is treated as an issue reference and is never incremented
  as a series ordinal.

- ⚡ **Search across the latest 2,000 commits now uses one reusable bounded index.** The query
  is parsed once, expensive typo correction runs only on a small shortlist, and a global work
  budget also protects complex composite phrases. The cache now retains two repositories;
  retained index memory fell by roughly 67% in stress testing and is fully reclaimed after
  its references are released.

## 0.36.3

<!-- short
- **Stage, Unstage and Pull now take priority over background Git previews.**
- **Cancelled Git reads are fully reaped without leaving processes or busy-state behind.**
-->

<!-- short-ru
- **Stage, Unstage и Pull теперь получают приоритет над фоновыми Git-превью.**
- **Отменённые чтения Git завершаются полностью без оставшихся процессов и занятости.**
-->

<!-- ru
- ⚡ **Stage, Unstage и Pull больше не сталкиваются с фоновым `index.lock` самого
  GitConnector.** Перед изменением индекса уже запущенные `diff`, `status` и другие превью
  отменяются, а новые чтения не запускаются до завершения записи. Это устраняет внутреннюю
  гонку, из-за которой Fetch проходил успешно, но локальная часть Pull завершалась красной
  ошибкой `Unable to create index.lock` на больших Unity-репозиториях.

- ⚡ **Приоритет записи освобождает все ресурсы после операции.** На Windows GitConnector
  дожидается завершения всего дерева отменённого Git-процесса, барьер снимается даже после
  ошибки, а устаревшие превью не накапливаются в очереди. Блокировка от Unity, IDE или другого
  клиента по-прежнему обрабатывается безопасным ограниченным повтором и никогда не удаляется
  как активная.
-->

- ⚡ **Stage, Unstage and Pull no longer collide with GitConnector's own background
  `index.lock`.** Existing `diff`, `status` and other previews are cancelled before an index
  mutation, while new reads do not start until the write completes. This removes the internal
  race where Fetch succeeded but the local part of Pull ended with `Unable to create
  index.lock` on large Unity repositories.

- ⚡ **Writer priority releases every resource after the operation.** On Windows GitConnector
  waits for the complete cancelled Git process tree to exit, releases the barrier even after a
  failure, and never accumulates obsolete previews in a queue. A lock held by Unity, an IDE or
  another client still uses the safe bounded retry and is never removed while active.

## 0.36.2

<!-- short
- **A verified stale index.lock can now be recovered safely inside GitConnector.**
- **Ctrl+click navigation cancels obsolete searches and stays bounded under rapid use.**
- **Editor highlighting remains responsive on dense and very large files.**
-->

<!-- short-ru
- **Проверенный зависший index.lock теперь безопасно восстанавливается внутри GitConnector.**
- **Ctrl+клик отменяет устаревший поиск и не перегружает приложение при частых переходах.**
- **Подсветка редактора остаётся быстрой на плотных и очень больших файлах.**
-->

<!-- ru
- **Зависший `index.lock` теперь можно безопасно убрать прямо из уведомления.** GitConnector
  предлагает это действие только для неизменного старого обычного файла блокировки, повторно
  проверяет активные Git-процессы и состояние файла перед восстановлением, а затем повторяет
  исходную операцию. Путь из интерфейса не принимается на доверие; свежая, изменившаяся или
  используемая блокировка остаётся нетронутой с понятным объяснением на русском и английском.

- ⚡ **Ctrl+клик больше не накапливает устаревшие поиски методов.** Быстрая серия переходов
  объединяется до последнего запроса, поиск отменяется при смене файла или репозитория, число
  параллельных чтений ограничено, а горячие записи кэша удерживаются до завершения текущего
  прохода. Координаты результата сверяются со снимком редактора, поэтому внешняя правка файла
  не переносит курсор в неверную строку старого текста.

- ⚡ **Подсветка и частичное Stage/Unstage получили дополнительные ограничения ресурсов.**
  Токенизация прерывается на чрезмерно плотных строках, перерисовка редактора ограничена видимым
  диапазоном, а отменённые поиски освобождают файловые дескрипторы и очередь. Ошибка доступа к
  `index.lock` больше не распознаётся как зависшая блокировка, а разрешение конфликта не удаляет
  файл после постороннего сбоя Git.
-->

- **A stale `index.lock` can now be recovered safely from its notification.** GitConnector offers
  the action only for an unchanged old regular lock file, rechecks active Git processes and the
  file state immediately before recovery, then retries the original operation. A renderer path
  is never trusted; a fresh, changed or active lock remains untouched with a clear explanation
  in both English and Russian.

- ⚡ **Ctrl+click no longer accumulates obsolete method searches.** Rapid navigation is coalesced
  to the newest request, searches are cancelled when the file or repository changes, concurrent
  reads are capped, and hot cache entries stay pinned for the active pass. Result coordinates are
  checked against the editor snapshot, so an external file edit cannot move the cursor to a stale
  line in older text.

- ⚡ **Highlighting and partial Stage/Unstage now have tighter resource bounds.** Tokenisation
  stops safely on excessively dense lines, editor repainting stays limited to the visible range,
  and cancelled searches release file handles and queue slots. An `index.lock` permission error
  is no longer mistaken for a stale lock, and conflict resolution never deletes a file after an
  unrelated Git failure.

## 0.36.1

<!-- short
- **IDE syntax colours now remain visible while editing working files.**
- **Ctrl+click opens method declarations across changed C# scripts.**
- **Dense generated code and repeated searches stay bounded and responsive.**
-->

<!-- short-ru
- **Цвета синтаксиса IDE теперь сохраняются во время редактирования рабочих файлов.**
- **Ctrl+клик открывает объявления методов в изменённых C#-скриптах.**
- **Плотный сгенерированный код и повторный поиск остаются быстрыми и ограниченными.**
-->

<!-- ru
- ⚡ **Встроенный редактор сохраняет подсветку JetBrains и Visual Studio во время ввода.**
  Редактирование, выделение, undo, IME и сохранение по-прежнему выполняются обычным текстовым
  полем, а отдельный виртуальный слой окрашивает только видимую часть. Переключение темы меняет
  цвета сразу, не перечитывает файл и не теряет несохранённый текст. Очень большие или плотные
  сгенерированные участки безопасно остаются обычным текстом вместо создания неограниченного
  количества DOM-элементов.

- **Ctrl+клик по вызову метода теперь открывает его объявление.** Поиск ограничен изменёнными
  C#-файлами из Stage, Unstage и Untracked, учитывает текущий несохранённый буфер, предлагает
  выбор для перегрузок и умеет переходить в другой скрипт. Поддерживаются многострочные методы,
  generic, explicit-interface, tuple-return и конструкторы вложенных типов; комментарии и строки
  не создают ложных результатов.

- **Навигация остаётся безопасной и отзывчивой на больших наборах изменений.** Индекс, кэш,
  размер файлов и число совпадений ограничены; новый поиск отменяет предыдущий после текущей
  пачки. Результат не применяется после смены репозитория или правки буфера, а при более чем 200
  скриптах интерфейс честно сообщает об ограниченной области поиска.
-->

- ⚡ **The built-in editor keeps JetBrains and Visual Studio syntax colours while typing.**
  Editing, selection, undo, IME and Save still belong to the native textarea, while a separate
  virtual layer colours only the visible slice. Switching themes recolours immediately without
  rereading the file or losing unsaved text. Very large or token-dense generated regions fall
  back to safe plain text instead of creating an unbounded number of DOM elements.

- **Ctrl+click on a method call now opens its declaration.** Search is deliberately limited to
  changed C# files in Stage, Unstage and Untracked, includes the live unsaved buffer, offers a
  chooser for overloads and can move into another script. Multiline, generic, explicit-interface,
  tuple-return and nested-type constructors are recognised; comments and strings do not produce
  false results.

- **Navigation stays safe and responsive across large change sets.** Index, cache, file-size and
  match counts are bounded, and a newer search retires the previous one after its current batch.
  Results cannot act after a repository switch or buffer edit, and a scope above 200 scripts is
  reported honestly as limited rather than as a categorical not-found result.

## 0.36.0

<!-- short
- **Scripts, prefabs and meta files can now be edited safely inside the diff pane.**
- **Stage and Unstage report only confirmed moves and recover clearly from a busy Git index.**
- **Persistent, dismissible notifications keep actionable errors visible.**
-->

<!-- short-ru
- **Скрипты, prefab и meta-файлы теперь можно безопасно править прямо в панели diff.**
- **Stage и Unstage показывают только подтверждённый результат и корректно обрабатывают занятый индекс Git.**
- **Важные ошибки остаются видимыми и закрываются вручную.**
-->

<!-- ru
- **Рабочие текстовые файлы теперь можно редактировать прямо в панели diff.** Встроенный редактор
  поддерживает скрипты, Unity prefab и `.meta`, сохраняет UTF-8 BOM и исходные переносы строк,
  предупреждает о несохранённых правках и не добавляет файл в Stage автоматически. Атомарная запись
  и снимок открытой версии не дают молча затереть изменения Unity, IDE или другого процесса;
  небезопасные пути, ссылки, бинарные, слишком большие и неподдерживаемые файлы отклоняются без
  изменения данных.

- **Сохранение из встроенного редактора соблюдает координацию команды.** Проверяются именно
  изменённые строки для Lite-заявок и весь файл для Full-заявок; активная чужая работа блокирует
  запись, а текст остаётся в редакторе для повторной попытки. Участники, чей подтверждённый доступ
  уже отозван, не удерживают файл ложной блокировкой.

- **Заголовок diff стал компактнее и удобнее на узком окне.** Каталог и имя файла разделены,
  длинный путь больше не выталкивает элементы за границы интерфейса, а темы кода, встроенное
  редактирование и режим «Весь файл» собраны в адаптивную панель инструментов.

- ⚡ **Stage и Unstage теперь показывают только подтверждённый Git результат.** Ошибка `index.lock`
  больше не превращается в ложное сообщение об успешном перемещении: приложение кратко повторяет
  операцию при временной блокировке, сохраняет выделение, объясняет безопасное восстановление и
  предлагает повторить. Изменяющие индекс команды выполняются последовательно внутри одного
  репозитория, включая команды из консоли, а чтение не задерживается без необходимости.

- **Уведомления больше не перекрывают друг друга.** Ошибки остаются видимыми не менее пяти минут,
  обычные проблемы — не менее десяти секунд, каждую карточку можно закрыть крестиком, а действие
  «Повторить» относится к исходной операции и репозиторию. Точная диагностика сохраняется в
  журнале; интерфейс и инструкции доступны на русском и английском.
-->

- **Working-tree text files can now be edited directly in the diff pane.** The built-in editor
  supports scripts, Unity prefabs and `.meta` files, preserves a UTF-8 BOM and the original line
  endings, warns about unsaved edits, and never stages a file implicitly. Atomic replacement and
  an opening snapshot prevent Unity, an IDE or another process from being overwritten silently;
  unsafe paths, links, binary, oversized and unsupported files are refused without changing data.

- **Built-in saves honour team coordination.** Lite claims are checked against the exact edited
  lines and Full claims against the whole file; active work owned by somebody else blocks the write
  while keeping the text available for retry. Participants whose verified access has been retired
  do not leave a false editor block behind.

- **The diff header is cleaner and responsive in narrow windows.** Directory and filename are
  separated, long paths no longer push controls outside the interface, and code themes, built-in
  editing and Full file mode now share an adaptive toolbar.

- ⚡ **Stage and Unstage now report only a confirmed Git result.** An `index.lock` failure can no
  longer become a false moved-files message: the app briefly retries transient contention,
  preserves the selection, explains safe recovery and offers Retry. Index-changing commands are
  serialised within each repository, including console commands, while reads are not delayed
  unnecessarily.

- **Notifications no longer overwrite one another.** Errors remain visible for at least five
  minutes, routine problems for at least ten seconds, every card has a manual close button, and
  Retry remains tied to the original operation and repository. Exact diagnostics stay in the event
  log, with both Russian and English interface text.

## 0.35.1

<!-- short
- **Merge requests now push the source safely and always open GitLab for review.**
- **Update dialogs and release notes now stay in the selected Russian or English language.**
-->

<!-- short-ru
- **Merge request безопасно отправляет исходную ветку и всегда открывает GitLab для проверки.**
- **Окна обновления и заметки теперь остаются на выбранном русском или английском языке.**
-->

<!-- ru
- **Создание merge request больше не превращается в прямой Push в целевую ветку и не заканчивается
  молча.** Исходная ветка всегда отправляется на сервер под собственным именем, а выбранная ветка
  используется только как цель merge request. Если GitLab отвечает `Everything up-to-date` без
  ссылки, открывается предзаполненная страница проверки и создания. Цель можно ввести вручную для
  single-branch clone; при отказе Windows открыть браузер точная ссылка остаётся в журнале событий
  и доступна для копирования.

- **Обновления полностью следуют выбранному языку интерфейса.** Диалог доступной версии, прогресс,
  завершение установки, ошибки и раздел «Что нового» переведены на русский и английский. Feed
  обновлений теперь содержит отдельные краткие заметки для обоих языков, прежние версии получили
  русские описания, а события updater ждут загрузки сохранённых настроек, поэтому при запуске больше
  не появляется английский текст перед русским.
-->

- **Creating a merge request no longer turns into a direct push to its target or ends silently.**
  The source is always pushed under its own branch name, while the selected branch is used only as
  the merge-request target. If GitLab answers `Everything up-to-date` without a link, the app opens
  a pre-filled review and creation page. The target remains editable for single-branch clones; if
  Windows cannot open the browser, the exact URL stays in the event log with a Copy action.

- **Updates now follow the selected interface language throughout their lifecycle.** Available,
  downloading, installation, error and What's New states are localized in Russian and English.
  The update feed carries a separate compact notes field for each language, earlier visible
  releases have Russian descriptions, and replayed updater events wait for persisted settings so
  an English dialog no longer flashes before a Russian one.

## 0.35.0

<!-- short
- **Git operations no longer hang indefinitely, with cancellable deadlines.**
- **Conflict Forecast and Team Radar expose risks before work collides.**
- **Selected-line Stage, undoable Discard and verified Hand off make edits safer and faster.**
-->

<!-- short-ru
- **Git-операции больше не зависают навсегда: добавлены таймауты и отмена.**
- **Conflict Forecast и Радар команды показывают риски до столкновения правок.**
- **Выборочный Stage, отменяемый Discard и проверяемый Hand off делают работу безопаснее.**
-->

<!-- ru
- ⚡ **Время работы Git-операций теперь ограничено, а сами операции можно отменить.** Для
  локальных, сетевых и интерактивных команд используются подходящие таймауты; при переключении
  репозитория устаревшее чтение отменяется, а зависший процесс Git в Windows завершается вместе
  со всем деревом вспомогательных процессов. Изменения последовательно выполняются только внутри
  одного репозитория, поэтому другие проекты продолжают отвечать независимо.

- **Conflict Forecast находит вероятные столкновения до слияния.** Текущие конфликты, входящие
  общие изменения, заявки команды и пересечения изменённых строк объединяются в одну картину
  рисков. Unity-ассеты и их `.meta` считаются одним логическим изменением, а ограниченный по
  объёму анализ запускается только при открытии или обновлении «Координации».

- **Отдельные строки можно добавлять в индекс и убирать из него прямо в diff.** Поддерживаются
  клик, протягивание, выбор с Shift и Ctrl, единая закреплённая панель действий и один общий
  обработчик ввода. Сформированный патч применяется атомарно и работает с несколькими блоками,
  CRLF, пробелами в путях и частичным удалением без полной перезагрузки представления репозитория.

- **Discard теперь можно отменить.** Перед удалением изменений точное состояние выбранных
  отслеживаемых, неотслеживаемых, удалённых и бинарных файлов сохраняется в ограниченный локальный
  снимок. Undo не перезапишет правки, сделанные после Discard, без явного подтверждения, а старые
  снимки удаляются автоматически.

- **Радар команды показывает активную работу сразу по всем репозиториям приложения.** Он выводит
  доступ к репозиторию, участников, заявки, нагрузку очереди и входящие Hand off по локальным
  данным проектов, с ограниченной параллельностью и коротким кэшем. Постоянного фонового опроса
  нет, а любой проект открывается через обычный защищённый путь переключения.

- **Hand off теперь передаёт саму работу, а не только замок.** Незакоммиченные байты проходят
  через отдельный проверяемый transfer-ref, не меняя ветку, историю коммитов или индекс. Получатель
  видит diff до применения, подтверждает только реальную перезапись, получает защищённый Undo и
  сразу становится владельцем сохранённой Full- или Lite-заявки. Одновременные правки на любой
  машине обнаруживаются и не теряются молча.

- ⚡ **Большие рабочие наборы удерживают меньше данных и не вызывают полное обновление интерфейса.**
  Обычные и координационные diff ограничиваются до передачи в renderer, истории Undo и резервные
  копии Hand off имеют предел, проекты команды сканируются с ограниченной параллельностью, а после
  Stage или Unstage перечитывается только статус, необходимый для показа результата.
-->

- ⚡ **Git operations now have bounded, cancellable lifetimes.** Local, network and
  interactive commands use appropriate deadlines; switching repositories cancels obsolete
  reads, and a stalled Git process is terminated together with its helper-process tree on
  Windows. Repository mutations are serialised only within the same repository, so unrelated
  projects can keep responding independently.

- **Conflict Forecast identifies likely collisions before a merge.** Current conflicts,
  incoming shared changes, team claims and overlapping edited lines are combined into one
  risk view. Unity assets and their `.meta` files are treated as one logical change, while
  analysis is deliberately bounded and runs only when Coordination is opened or refreshed.

- **Selected lines can be staged or unstaged directly from the diff.** Clicking, dragging,
  Shift-selection and Ctrl-selection work across changed rows, with one sticky action bar and
  a single delegated input stream. The generated patch is applied atomically and supports
  multiple hunks, CRLF files, spaces in paths and partial deletions without rebuilding the
  entire repository view.

- **Discard is recoverable.** Before the selected paths are discarded, their exact tracked,
  untracked, deleted and binary state is saved in a bounded local snapshot. Undo refuses to
  overwrite edits made after the discard unless that overwrite is explicitly forced, and old
  snapshots expire automatically.

- **Team Radar provides an app-wide view of active work across repositories.** It reports
  repository access, teammates, claims, queue pressure and incoming hand-offs using local
  project data with limited concurrency and a short cache. It performs no permanent polling
  and opens any repository through the normal guarded switch path.

- **Hand off now transfers the actual work, not merely the lock.** Uncommitted bytes travel
  through a dedicated verified transfer ref without changing a branch, commit history or
  index. The recipient previews the diff, confirms genuine overwrites, receives a guarded Undo
  token and immediately owns the preserved Full or Lite claim. Concurrent edits on either
  machine are detected instead of being silently lost.

- ⚡ **Large working sets retain less data and avoid UI-wide refreshes.** Ordinary and
  coordination diffs are capped before crossing into the renderer, undo histories and transfer
  backups are bounded, team scans use limited parallelism, and Stage or Unstage refreshes only
  the status data needed to display their result.

## 0.34.1

<!-- short
- **Stage and Unstage are responsive again, even in large repositories.**
-->

<!-- short-ru
- **Stage и Unstage снова быстро работают даже в больших репозиториях.**
-->

<!-- ru
- ⚡ **Stage и Unstage больше не зависают, пока обновляется большой список изменений.** После
  операции теперь перечитывается только локальный статус Git, без повторной загрузки веток,
  доступа к репозиторию, координации и замков. Независимые проверки заявок выполняются параллельно,
  фильтр скрытых файлов повторно использует уже найденную директорию Git, а Unstage берёт исходный
  путь переименования из готовой модели вместо второго сканирования рабочего дерева.

- ⚡ **Подсветка перемещения остаётся заметной, не превращаясь в самую медленную часть операции.**
  Деревья изменений собираются вне живого DOM и подключаются целиком, целевая строка находится
  через прямой индекс вместо обхода всего списка, а принудительная перекомпоновка из-за
  автоматической прокрутки удалена. Массовые операции ограничивают число одновременных анимаций,
  сохраняя зелёное подтверждение Stage и янтарное подтверждение Unstage для Unity `.meta` и
  переименований с двумя путями.
-->

- ⚡ **Stage and Unstage no longer stall while a large Changes list is being refreshed.**
  Their follow-up refresh now reads only local Git status instead of rebuilding branches,
  repository access, coordination and lock state. Independent staging guards run in parallel,
  the hidden-file filter reuses its resolved Git directory, and Unstage reuses the rename
  source already present in the model instead of scanning the working tree twice.

- ⚡ **Move feedback stays visible without becoming the slowest part of the operation.**
  Change trees are assembled away from the live DOM and attached atomically, destination rows
  are found through a direct index rather than a full-list query, and the forced layout caused
  by automatic scrolling has been removed. Bulk operations cap simultaneous animations while
  preserving the green Stage and amber Unstage confirmation, including Unity `.meta` companions
  and two-path renames.

## 0.34.0

<!-- short
- **Settings are now organised into clear, scalable sections.**
- **Stage and Unstage now show exactly which files moved.**
-->

<!-- short-ru
- **Настройки теперь разделены на понятные масштабируемые разделы.**
- **Stage и Unstage теперь показывают, какие именно файлы переместились.**
-->

<!-- ru
- **Настройки теперь сгруппированы по назначению, а не растут одной длинной формой.** Общие
  параметры, внешний вид, локальный профиль команды, правила текущего проекта, интеграции ИИ и
  обновления получили отдельные разделы. Логические параметры используют единообразные
  переключатели, страница проекта называет репозиторий, правила которого будет менять, а на узком
  окне компоновка перестраивается. Везде поддерживаются русский и английский, клавиатурная
  навигация и режим уменьшенной анимации.

- **Stage и Unstage теперь сразу показывают результат.** Файлы, перемещённые в Stage, ненадолго
  получают зелёную рамку и фон; вернувшиеся в Unstage — янтарные, при необходимости с прокруткой
  к целевой строке. Поддерживаются операции с несколькими файлами, папками, Unity `.meta` и
  отдельными блоками diff, а отклонённые координацией файлы не помечаются как перемещённые.
  Подсветка включена по умолчанию и отключается в общих настройках.
-->

- **Settings are now organised by purpose instead of growing as one long form.** General
  behaviour, appearance, the local team profile, project-only rules, AI integrations and
  updates each have their own section. Boolean choices use consistent switches, the Project
  page names the repository its rules will modify, and the layout rearranges cleanly for a
  narrow window. Russian and English labels, keyboard navigation and reduced-motion mode are
  supported throughout.

- **Stage and Unstage now make their result visible immediately.** Files moving into Stage
  receive a brief green edge and tint; files returning to Unstage use an amber one, with the
  destination scrolled into view when necessary. Multi-file operations, folders, Unity `.meta`
  companions and individual diff hunks are covered, while files refused by the coordination
  gate are never marked as moved. The feedback is enabled by default and can be disabled under
  General settings.

## 0.33.0

<!-- short
- **Faster everyday UI: lightweight saves and reused history.**
- **Much faster startup: no per-project Git process storm.**
- **Lower Windows load: bounded caches and cleaned workers.**
-->

<!-- short-ru
- **Быстрее повседневная работа: лёгкое обновление после сохранений и повторное использование истории.**
- **Запуск заметно ускорен: больше нет шторма Git-процессов для каждого проекта.**
- **Ниже нагрузка на Windows: кэши ограничены, зависшие workers очищаются.**
-->

<!-- ru
- ⚡ **Повседневная навигация по репозиторию выполняет заметно меньше работы.** Состояние ветки и
  локальные изменения теперь получаются одним проходом Git, счётчики коммитов и история повторно
  используются, пока действительно не сдвинутся исходные refs, а heartbeat «Координации» больше
  не сбрасывает представления на основе исходного кода. Сохранение файла обновляет только локальный
  статус и замки вместо веток, истории, расхода ИИ и полной модели координации. Неизменившиеся
  панели «Изменения» и «Координация» сохраняют существующий DOM, не пересоздавая строки и
  обработчики на каждом опросе.

- ⚡ **Открытие и переключение репозиториев в Windows стало намного быстрее.** Список вкладок
  читает небольшие файлы метаданных Git напрямую вместо синхронного запуска двух `git.exe` на
  проект в основном потоке Electron. На машине сборки перечисление десяти проектов ускорилось
  примерно с 862 до 3 мс, а объединённый обзор ветки и статуса — приблизительно вдвое. Связанные
  worktree и submodule по-прежнему поддерживаются.

- ⚡ **Публикация WIP в простое теперь почти ничего не стоит.** Неизменившиеся занятые файлы
  повторно используют проверенное состояние файла и blob вместо хеширования, создания коммитов и
  ещё одной попытки push. Пересекающиеся фоновые публикации объединяются по репозиторию, неудачные
  push остаются доступными для повтора, а владение удалённым WIP сохраняется, пока сервер не
  подтвердит его удаление, поэтому ускорение не оставляет устаревшую копию у коллеги.

- **Долгие сеансы Windows удерживают меньше памяти и корректно восстанавливаются после зависаний.**
  Кэши репозиториев, истории, аватаров и журналов Claude/Codex ограничены, старые записи очищаются.
  Запросы к workers теперь снимают таймеры и завершаются ошибкой при выходе, не отвечающие workers
  заменяются, а Git-процесс зависшей публикации WIP завершается в Windows вместе со всем деревом,
  чтобы вспомогательные процессы не накапливались в фоне.

- **Временный индекс координации Git надёжнее работает на защищённых установках Windows.** Теперь
  он находится в служебной директории репозитория, вне рабочего дерева, а не зависит от того,
  разрешит ли `%TEMP%` создать соседний lock-файл Git. Остатки после сбоев также получают уникальные
  имена, исключая ложные ошибки «unable to write new index file» после повторного использования PID.
-->

- ⚡ **Everyday repository navigation does substantially less work.** Branch state and local
  changes now come from one Git pass, commit counts and history are reused until source refs
  actually move, and Coordination heartbeats no longer invalidate source-derived views. A
  filesystem save refreshes only local status and locks instead of reloading branches, history,
  usage and the full coordination model. Unchanged Changes and Coordination panels also keep
  their existing DOM rather than rebuilding every row and listener on every poll.

- ⚡ **Opening and switching repositories is much faster on Windows.** The repository tab list
  reads the small Git metadata files directly instead of synchronously spawning two `git.exe`
  processes per project on Electron's main thread. On the release machine, listing ten projects
  fell from roughly 862 ms to 3 ms, while the combined branch/status overview was about twice as
  fast. Linked worktrees and submodules remain supported.

- ⚡ **Idle WIP publishing is now close to free.** Unchanged locked files reuse verified file and
  blob state instead of hashing them, rebuilding commits and attempting another push. Overlapping
  poll publications are coalesced per repository, failed pushes remain eligible for retry, and
  live remote WIP ownership is retained until its deletion is accepted, so the speed-up cannot
  leave a stale teammate copy behind.

- **Long Windows sessions retain less memory and recover cleanly from stalled work.** Repository,
  history, avatar and Claude/Codex transcript caches are bounded and old entries are pruned.
  Worker requests now clear timers and reject on exit, unresponsive workers are replaced, and a
  timed-out WIP Git process is terminated as a Windows process tree so helpers cannot accumulate
  in the background.

- **Git's temporary coordination index is more robust on protected Windows installations.** It
  now lives inside the repository's administration directory, outside the working tree, instead
  of relying on `%TEMP%` accepting Git's adjacent lock file. Crash leftovers also receive unique
  names, avoiding false "unable to write new index file" failures after Windows reuses a PID.

## 0.32.0

<!-- short
- **Access loss is explicit:** stale branches/team are hidden; inactive members and tasks expire safely.
- **Sync is faster:** idle work is skipped, failed fetches are not tripled, and claims are checked in batches.
- **Smoother UI:** AI usage scans moved off the main thread and are cached.
-->

<!-- short-ru
- **Потеря доступа видна сразу:** устаревшие ветки и команда скрываются, неактивные участники и задачи безопасно удаляются.
- **Sync стал быстрее:** работа в простое пропускается, неудачные fetch не утраиваются, заявки проверяются пакетно.
- **Интерфейс плавнее:** подсчёт расхода ИИ вынесен из основного потока и кэшируется.
-->

<!-- ru
- **Потеря доступа к репозиторию больше не оставляет правдоподобное устаревшее рабочее пространство.**
  Явный отказ авторизации или прав заменяет кэшированные списки веток и «Координацию» сообщением
  **Нет доступа к этому репозиторию**. Таймауты, ошибки DNS и короткие периоды без сети остаются
  обычными проблемами соединения и не выдаются за отозванный доступ. Успешный Fetch или Sync сразу
  возвращает нормальный интерфейс.

- **Команда теперь определяется подтверждённой активностью в репозитории, а не историей приложения.**
  Успешный удалённый Sync продлевает отдельную аренду доступа. Старые tombstone больше не удерживают
  людей в списке навсегда: после существующего защитного окна в 72 часа без подтверждённого доступа
  неактивный участник удаляется, а его замки и задачи в очереди автоматически освобождаются. Длинное
  окно выбрано намеренно: сон, обед или временный сбой VPN не должны отдавать живую работу другим.

- ⚡ **Sync выполняет существенно меньше Git-операций.** Проход координации в простое не запускает
  проверок репозитория. Опубликованные заявки коллег проверяются одним пакетным чтением дерева вместо
  отдельного процесса на файл, ошибка авторизации или сети не повторяется как три последовательных
  fetch, а актуальный push читает вершину каждого ref один раз. Проверки существования удалённых refs
  также повторно используются в рамках одного прохода.

- ⚡ **Подсчёт расхода больше не блокирует окно приложения.** Сканирование журналов Claude и Codex
  выполняется в постоянном worker, одинаковые обновления используют один выполняющийся запрос, а
  свежие результаты и неизменившиеся хвосты запросов кэшируются. Большая локальная история сессий
  обновляется без задержек навигации по репозиторию и ввода текста.
-->

- **Losing repository access no longer leaves a convincing stale workspace.** An explicit
  authentication or permission denial replaces the cached branch lists and Coordination view
  with **No access to this repository**. Timeouts, DNS failures and short offline periods remain
  ordinary connection problems rather than being misreported as revoked access. A successful
  Fetch or Sync restores the normal view immediately.

- **The team now follows verified repository activity, not historical app records.** Successful
  remote Sync renews a separate access lease. Historical tombstones no longer keep people in the
  roster forever; after the existing 72-hour safety window without verified access, an inactive
  member is removed and their locks and queue tasks are retired automatically. The longer window
  is deliberate: sleep, lunch and a temporary VPN outage must not give live work away.

- ⚡ **Sync does substantially less Git work.** An idle coordination pass launches no repository
  probes. Published teammate claims are checked with one batched tree read instead of one process
  per file, an authentication or network failure is not retried as three sequential fetches, and
  an up-to-date push reads each ref tip once. Remote-existence checks are also reused across the
  same pass.

- ⚡ **Usage reporting no longer blocks the app window.** Claude and Codex transcript scans run in
  a persistent worker, identical refreshes share one in-flight request, and recent results and
  unchanged prompt tails are cached. Large local session histories can update without making
  repository navigation or typing wait for synchronous disk scans.

## 0.31.1

<!-- short
- **Чтение чужих файлов чинится**: недоступный сервер больше не выдаётся за «работы по файлу нет».
- **Код в окне чтения тоже раскрашен**, теми же двумя схемами.
-->

<!-- ru
- **Чужой файл снова читается, а сообщение говорит правду.** Открываешь занятый коллегой файл и
  видишь: «Читать нечего: файл совпадает с общей веткой, работа по нему не идёт». Утверждение о
  чужой машине — и неверное.

  Причин было две, обе устранены.

  **Неудачный запрос к серверу выдавался за ответ о файле.** Если `fetch` не прошёл — сеть,
  просроченный вход в GitLab, заминка сервера, — приложение объявляло, что работы нет. При этом
  копия, скачанная раньше, лежала в репозитории и прекрасно читалась. Именно так чтение
  «перестаёт работать» на машине, где истёк доступ: все занятые файлы отвечают одно и то же.
  Теперь запрос к серверу необязателен, и показывается то, что есть; когда копия была
  опубликована, окно и так подписывает.

  Отдельно различается случай, когда сервер отвечает «такой ссылки нет»: это уже ответ —
  владелец отозвал копию, потому что откатил правку или снял замок. Тогда устаревшая копия
  удаляется, а не показывается.

  **«Ничего не опубликовано» и «нечего публиковать» — разные вещи.** Раньше обе возвращали одно
  и то же, и окно превращало это в утверждение о чужой работе. Проверено на живом репозитории:
  из двадцати занятых файлов у одиннадцати заявка не содержала никаких следов правки — по ним
  ничего не публиковалось, и каждый отвечал той самой фразой. Нужный текст в приложении был, но
  добраться до него код не мог никогда.

- **Код в окне чтения раскрашен.** Теми же двумя схемами, JetBrains и Visual Studio, — это
  оставалось единственным местом, где чужой код показывался одним цветом.

- **Чтение стало быстрее.** Три независимых запроса к git выполняются вместе, а не по очереди:
  на Windows каждый запуск git стоит около 65 мс сам по себе. Кэш, чтобы не ходить на сервер
  повторно, пробовался и убран: он показывал уже отозванную работу как текущую, а свежесть здесь
  и есть смысл всей затеи.
-->

- **Reading a teammate's file works again, and the message tells the truth.** Opening a file
  somebody holds said: "Nothing to read: this file matches the shared branch, so no work is in
  progress on it." A claim about somebody else's machine, and a wrong one.

  Two causes, both fixed.

  **A failed request to the server was reported as an answer about the file.** If the fetch did
  not go through - network, a lapsed GitLab login, a server having a moment - the app announced
  there was no work. Meanwhile the copy fetched earlier was sitting in the repository, perfectly
  readable. That is exactly how reading "stops working" on a machine whose access expired: every
  held file gives the same answer. The fetch is now best effort and what is there is shown; the
  panel already stamps the content with when it was published.

  The case where the server does answer - "no such ref" - is told apart and treated as the
  answer it is: the owner withdrew the copy because the work was reverted or the claim released,
  so the stale copy is dropped rather than shown.

  **"Nothing published" is not "nothing to publish."** Both used to come back identically, and
  the window turned that into a statement about somebody else's work. Checked against the live
  repository: of twenty held files, eleven had a claim carrying no record of any edit at all, so
  nothing had been published for them and every one said that sentence. The right message
  existed in the app already and the code could never reach it.

- **The reading panel colours code too.** The same two schemes, JetBrains and Visual Studio - it
  was the last place where a teammate's code was shown in one colour.

- **Reading is quicker.** Three independent git questions are now asked together rather than one
  after another; on Windows each git process costs about 65 ms before it does anything. A cache
  to skip repeat trips to the server was tried and taken back out: it showed work that had since
  been withdrawn as though it were current, and freshness is the whole point here.

## 0.31.0

<!-- short
- **Код в диффе теперь раскрашен** - две схемы на выбор, JetBrains или Visual Studio, выбор запоминается.
- **Режим «рядом» убран**: он был сломан и рисовал текст по одной букве в столбик.
-->

<!-- ru
- **Код в диффе раскрашен, и схему можно выбрать.** Над кодом две кнопки: **JetBrains** и
  **Visual Studio**. Смысл не в том, чтобы повторить редактор до последней мелочи, а в том,
  чтобы слова, которые вы читаете весь день, носили привычные цвета — тогда дифф перестаёт
  выглядеть чужим. Схемы расходятся почти во всём: у JetBrains ключевые слова оранжевые, а
  строки зелёные, у Visual Studio — синие и кирпичные.

  Выбор запоминается и переживает перезапуск, переключение мгновенное: открытый дифф
  перекрашивается сразу. У светлой темы свои варианты обеих схем — цвета для тёмного редактора
  на белом фоне частью просто исчезают.

  Раскраска построчная, без разбора всего файла, и это осознанный потолок. Дифф показывает
  куски: комментарий, открытый выше первого блока, или строка, растянутая на несколько строк,
  из показанного не восстанавливаются, а догадка выкрасила бы полфайла цветом комментария. Что
  не удалось опознать, остаётся обычным текстом. Язык определяется по имени файла из самого
  патча, поэтому в списке файлов коммита каждый красится по своим правилам, а обычный текст не
  красится вовсе.

- **Режим «рядом» убран.** Он был выпущен в 0.30.0 сломанным: колонки схлопывались, и текст
  рисовался по одной букве в столбик. Убран, а не залатан — его никто не просил, просьба была
  про цвета, и кнопки заняли те, что нужны.
-->

- **The code in a diff is coloured, and you choose the scheme.** Two buttons above the code:
  **JetBrains** and **Visual Studio**. The point is not to reproduce either editor down to the
  last token, but that the words you read all day keep the colours you already know - then a
  diff stops looking foreign. The two disagree about nearly everything: JetBrains paints
  keywords orange and strings green, Visual Studio blue and brick.

  The pick is remembered across restarts and switching is immediate - the diff already open is
  repainted at once. The light theme has its own version of both schemes, since colours chosen
  against a dark editor partly vanish on white.

  Colouring reads one line at a time and never parses the whole file, which is a deliberate
  ceiling. A diff shows fragments: a comment opened above the first hunk, or a string spanning
  lines, cannot be resolved from what is on screen, and guessing would paint half a file the
  colour of a comment. Whatever cannot be classified stays plain. The language comes from the
  filename in the patch itself, so each file in a commit is coloured by its own rules and plain
  text is not coloured at all.

- **The side-by-side view is gone.** It shipped broken in 0.30.0: the columns collapsed and the
  text was drawn one letter per line. Removed rather than patched - nobody asked for it, the
  request was about colours, and the buttons now do what was asked.

## 0.29.1

<!-- short
- **Хранилище скрытых файлов стало панелью** - список, чтение каждого файла, возврат, удаление с диска и удаление всех с двойным подтверждением.
-->

<!-- ru
- **У скрытых файлов появилась своя панель.** В боковой панели теперь видно первые три имени, а
  остальное свёрнуто в «+N файлов» — список слева нужен для взгляда, а не для чтения, и десяток
  имён выталкивал всё, что под ним, за край.

  По нажатию открывается окно со всем сразу: слева список с размером каждого файла, справа —
  его содержимое. Читать можно прямо здесь, потому что читать больше негде: скрытый файл для git
  не существует, `git show` и `git diff` о нём ничего не скажут, и единственное место, где он
  есть, — диск.

  Оттуда же два выхода. **Вернуть** — файл снова появляется в списке изменений, содержимое
  прежнее. **Удалить с диска** — единственный способ такой файл потерять, поэтому он и живёт
  здесь, отдельно, за двумя подтверждениями: первое спрашивает про файл, второе напоминает, что
  он никогда не коммитился и восстановить его будет неоткуда. Есть и «удалить все» — с теми же
  двумя вопросами.

  Файл, который удалили или перенесли мимо приложения, из списка не пропадает, а помечается как
  отсутствующий: этот список — заодно и способ об этом узнать.
-->

- **The hidden store has a panel of its own.** The sidebar now shows the first three names and
  collapses the rest into "+N files" - that list is for glancing at, not reading, and a dozen
  names pushed everything below it off the panel.

  Opening it gives the whole thing at once: the files on the left with their sizes, the contents
  of the selected one on the right. Reading happens here because there is nowhere else: a hidden
  file does not exist as far as git is concerned, so `git show` and `git diff` have nothing to
  say about it, and the only place it exists is the disk.

  Two ways out from the same place. **Bring back** returns it to the changes list, contents
  unchanged. **Delete from disk** is the only way one of these files can be lost, which is why it
  lives here on its own behind two confirmations - the first asks about the file, the second
  points out that it was never committed and nothing can restore it. There is a delete-all beside
  it, behind the same two questions.

  A file deleted or moved outside the app is not dropped from the list but marked as missing:
  this list is also how that gets noticed.

## 0.29.0

<!-- short
- **Скрытие файлов по правой кнопке** - файл остаётся на диске, но пропадает из списка и не может попасть в Stage. Достать можно в любой момент.
- **Запрет через .gitignore, который действительно запрещает** - в том числе для файлов, уже лежащих в репозитории.
-->

<!-- ru
- **Файлы можно убрать с глаз, не выбрасывая их.** Правая кнопка на файле → два варианта.

  **Скрыть.** Файл остаётся на диске ровно там, где лежал, но исчезает из списка изменений и не
  может попасть в Stage — ни кнопкой, ни через «Stage all», ни по отдельному участку. Решение
  ваше и только ваше: в проект ничего не уезжает, никого больше это не касается. Под разделом
  Remotes появляется хранилище со списком скрытого — двойной щелчок возвращает файл обратно, с
  прежним содержимым.

  Зачем это нужно: `CLAUDE.md` и `AGENTS.md` уже есть на обеих машинах, их передали напрямую, и
  в репозитории им делать нечего. Но и выбросить их нельзя: «Отменить изменения» удалило бы их с
  диска. Теперь Отмена их не трогает вовсе.

  Для файла, которого git ещё не знает, скрытие делается **средствами самого git** — правилом в
  локальном `.git/info/exclude`, который никуда не отправляется. То есть его не подхватит ни
  `git add .` в консоли, ни другой клиент, ни хук. Это не фильтр в одном окне.

  Файл, уже лежащий в репозитории, так скрыть нельзя — правило исключения на него не действует.
  Приложение об этом прямо говорит, а не делает вид, что получилось: скрыть его в списке оно
  может, а убрать из репозитория — только вторым вариантом.

  **Запретить через .gitignore.** Правило для всей команды. Здесь и живёт та самая ловушка:
  строка в `.gitignore` действует только на файлы, которых git ещё не знает, поэтому на уже
  добавленном файле она выглядит запретом и не запрещает ничего. Поэтому файл заодно убирается
  из репозитория, а результат **проверяется у самого git** — если он отвечает, что всё равно не
  игнорирует, приложение так и скажет и не станет утверждать обратное.

  Последствия названы до нажатия: снятие с учёта попадает в коммит, и после него файл исчезнет у
  остальных при следующем pull. Имена вроде `a[1].md` экранируются, иначе скобки читались бы как
  шаблон и правило промахнулось бы мимо файла.
-->

- **Files can be put out of the way without being thrown away.** Right-click a file for two
  options.

  **Hide.** The file stays on disk exactly where it was, but leaves the changes list and cannot
  reach Stage - not by the button, not by "Stage all", not one hunk at a time. The choice is
  yours alone: nothing goes to the project and nobody else is affected. A store appears under
  Remotes listing what is hidden; double-click brings a file back, contents unchanged.

  What it is for: `CLAUDE.md` and `AGENTS.md` are already on both machines, handed over
  directly, and have no business in the repository. Nor are they disposable - Discard would
  delete them from disk. Discard now leaves them alone entirely.

  For a file git does not yet know about, hiding is done **by git itself**, through a rule in
  the local `.git/info/exclude`, which is committed nowhere. So `git add .` in a terminal cannot
  pick it up, and neither can another client or a hook. This is not a filter in one window.

  A file already in the repository cannot be hidden that way - an exclude rule has no effect on
  it. The app says so rather than pretending otherwise: it can hide the row, but only the second
  option takes the file out of the repository.

  **Ignore via .gitignore.** A rule for the whole team - and the home of the trap. A line in
  `.gitignore` governs files git does not yet know about, so on a file already added it looks
  like a ban and bans nothing. The file is therefore untracked as well, and the result is
  **verified with git** - if git says it would still not ignore the path, the app says so
  instead of claiming success.

  The consequences are named before you press it: untracking lands in a commit, and after that
  the file disappears from everyone else's checkout on their next pull. Names like `a[1].md` are
  escaped, or the brackets would read as a pattern and the rule would miss the file it names.

- **Every interface string is checked in both languages.** A missing key does not fail loudly -
  it renders as the key, or as English inside a Russian window. All 413 of them are now verified,
  which immediately turned up a Russian sentence sitting in the English table directly under its
  English twin: the later one wins in silence, so English windows had been showing Russian and
  the Russian table had no entry at all.

## 0.28.1

<!-- short
- **«Был в сети» наконец означает это** - раньше показывалось время последней заявки, и у того, кто ничего не занял, часы стояли.
-->

<!-- ru
- **«Был(а) в сети» показывает присутствие, а не последнюю заявку.** Сообщалось так: список
  участников утверждал, что коллега был в сети 15 часов назад, хотя приложение у него запущено и
  разговор шёл в этот момент. Нажатие «Синхронизировать» ничего не меняло.

  Время бралось из самой свежей записи о замках или очереди с его именем. Это не присутствие, а
  «когда он последний раз занял или освободил файл» — и тот, кто ничего не занял, в реестр ничего
  не пишет, поэтому его часы стоят, сколько бы приложение ни работало. Проверено на настоящем
  реестре: самой свежей записью было снятие замка 15.3 часа назад, и напротив его имени стояло
  «ничего не занято» — то есть датировать его было нечем. Синхронизация помочь не могла: она
  читает чужие записи и не создаёт своих.

  Это не только неверная подпись. Из того же значения выводится пометка «возможно, замок брошен»,
  которой оправдывают принудительное снятие — то есть замок можно было снять у человека, который
  в этот момент работает.

  Теперь каждая машина отмечается в реестре сама, независимо от того, занято у неё что-нибудь или
  нет. Одна запись на участника, перезаписывается на месте — реестр от этого не растёт. Отметка
  ставится не чаще раза в четыре минуты и едет вместе с той отправкой, которая и так происходит
  при синхронизации: каждая запись в реестр создаёт сиротский коммит, поэтому отмечаться на каждом
  опросе значило бы умножать мусор, который git потом упаковывает.
-->

- **"Last seen" now means last seen, not last claimed.** Reported like this: the roster said a
  teammate had last been seen 15 hours earlier, while his app was running and the two of them
  were talking at that moment. Pressing Synchronise changed nothing.

  The figure came from the newest lock or queue record carrying his name. That is not presence,
  it is "the last time he claimed or released something" - and somebody holding nothing writes
  nothing, so his clock stops however long his app keeps running. Checked against the real
  registry: his newest record was a release from 15.3 hours before, and his row read "nothing
  held", so there was nothing left to date him by. Synchronising could not help, because it
  reads other people's records and writes none of your own.

  It was more than a wrong label. The same figure sets the "may be abandoned" hint that invites
  a force-unlock, so a lock could be taken from somebody actively editing the file.

  Each machine now records that it is there, whether or not it holds anything. One record per
  person, overwritten in place, so the registry does not grow. It is written at most once every
  four minutes and rides the push that synchronising already makes: every registry write mints
  an orphan commit, so beating on each poll would multiply the loose objects git then packs.

## 0.28.0

<!-- short
- **Claude больше не отказывает в правке файла, который уже свободен** - перед отказом состояние замков проверяется заново.
- **Чужие занятые строки видно прямо в диффе**, а пересечения выделены фиолетовым с предупреждением.
-->

<!-- ru
- **Правка больше не отклоняется из-за устаревших данных о замках.** Сообщалось так: приложение
  показывает «никто ничего не занял», а Claude Code в ту же секунду отказывается править тот же
  файл — «занят коллегой». Оба читали один реестр, разной свежести.

  Локальную копию реестра обновляет опрос приложения. Если приложение закрыто или зависло —
  а в разобранном случае оно провисело четверо суток — копия не двигается, и хук решает по
  картине многодневной давности.

  Отказ и разрешение стоят по-разному, и это и есть решение. Разрешить по устаревшим данным
  стоит в худшем случае слияния, ради которого git и существует. Отказать — значит остановить
  работу над свободным файлом, причём сам текст отказа запрещает повторять попытку. Поэтому
  теперь за обращение к серверу платит только отказ: файл, который читается как свободный,
  пропускается мгновенно и без сети, а отказу предшествует одна проверка с тем же ограничением
  по времени, что и у остальных хуков. Не удалось проверить — прежний ответ остаётся в силе.

- **Чужая заявка, работа по которой уже на сервере, больше никого не держит.** Снимала заявку
  только машина владельца, потому что часть проверки — вернулась ли его рабочая копия к общему
  состоянию — доступна лишь ей. Остальные ждали публикации снятия. Та половина, которую видно
  со стороны, — доехала ли работа до сервера — теперь проверяется на месте: если байты уже на
  общей ветке или на любой отправленной ветке, держать нечего.

  Проверка требует доказательств, а не их отсутствия. «Этих байтов нигде нет» на чужой машине
  означает лишь «ещё не отправлено» — то есть именно тот случай, когда заявка и нужна.

- **Занятые коллегой строки видно в самом диффе.** Значок на строке файла говорил «занято
  29-232», но не отвечал на единственный важный вопрос: попадают ли туда ВАШИ правки. Теперь
  чужой участок помечен по левому краю, а изменённая вами строка внутри него выделена
  фиолетовым — это настоящее пересечение. Сверху диффа одна строка: сколько строк пересеклось и
  с кем договариваться. Фиолетовый потому, что зелёный и красный в диффе уже заняты, а золотой
  занят устареванием.

- **Список занятых строк больше не уезжает за край панели.** Он печатался по одному диапазону:
  «29-41, 43, 86, 167-177, 184, 210-217, 218, 221, 223-227, 229-232 и т.д.» — и выталкивал
  кнопки строки за пределы окна. Строке нужно ответить на два вопроса: где в файле и сколько.
  Оба помещаются в «29-232 (10)». Полный список остался в подсказке при наведении.

- **Крупные обновления снова отмечены золотой рамкой.** В правиле были потеряны служебные
  символы, поэтому оно не совпадало ни с одной версией и рамку не видел никто. Заодно изменено
  само правило: раньше отмечались версии, оканчивающиеся на ноль, но такая версия может быть
  отозвана — 0.27.0 отозвали через час, всю работу унесла 0.27.1, и она осталась бы без отметки.
  Теперь отмечается первая уцелевшая версия своей линейки.
-->

- **An edit is no longer refused on a stale view of the locks.** Reported like this: the app
  showed nobody holding anything while Claude Code, at the same moment, refused an edit to that
  same file as held by a teammate. Both were reading one registry, at different ages.

  The local copy of the registry is refreshed by the app's poll. With the app closed or hung -
  and in the case examined it had been hung for four days - that copy stops moving, and the hook
  decides from a days-old picture.

  A refusal and a pass are not worth the same, and that is the way out. Passing on stale
  information costs a merge at worst, which is what git is for. Refusing stops somebody working
  on a file that is free, and the refusal text itself forbids retrying. So only a refusal now
  pays for a round trip: a file that reads as free is allowed instantly with no network at all,
  while a refusal is preceded by one check, bounded by the same timeout the other hooks use. If
  that check cannot be made, the previous answer stands.

- **A claim whose work already reached the server no longer holds anyone.** Releasing a claim
  was the job of the machine that made it, because half the test - has the owner's working copy
  gone back to matching the shared branch - only that machine can answer. Everyone else waited
  for the release to be published. The half that is visible from outside - whether the work
  reached the server - is now asked locally: if the bytes are on the shared branch or on any
  pushed branch, there is nothing left to hold.

  It asks for evidence rather than the absence of it. "These bytes exist nowhere" means, on
  somebody else's machine, only "not pushed yet" - which is exactly when a claim matters.

- **A teammate's lines are marked in the diff itself.** A badge on the file row said "holds
  29-232" without answering the only question that matters: whether YOUR change is one of them.
  Their range is now marked down the left edge, and a line you changed inside it is marked in
  purple - that is a real collision. One line above the diff says how many lines collide and who
  to talk to. Purple because the diff already spends green and red, and staleness spends gold.

- **The list of held lines no longer runs off the panel.** It was printed range by range -
  "29-41, 43, 86, 167-177, 184, 210-217, 218, 221, 223-227, 229-232 etc." - and pushed the row's
  buttons out of the window. A row has two questions to answer: whereabouts in the file, and how
  much. Both fit in "29-232 (10)". The full list stays one hover away.

- **Feature releases are marked with a gold frame again.** The rule had lost its escape
  characters, so it matched no version at all and nobody ever saw the frame. The rule itself has
  changed too: it used to mark versions ending in zero, but such a version can be withdrawn -
  0.27.0 was withdrawn within the hour and 0.27.1 carried all of its work, which would have gone
  unmarked. What is marked now is the first surviving version of its line.

## 0.27.1

<!-- short
- **Приложение больше не зависает после загрузки репозитория** - чтение логов Codex укладывается в доли секунды вместо минут.
-->

<!-- ru
- **Приложение больше не замирает после загрузки репозитория.** Панель расхода читала логи сессий
  Codex в том же процессе, которому принадлежит окно, и на большом объёме логов первый проход шёл
  больше двух минут — всё это время окно не отвечало.

  Две причины, обе устранены. Чтение с конца файла останавливалось по записям о расходе, а Codex
  пишет их только в конце хода: между двумя такими записями лежат мегабайты других событий, кусок
  без них отвечал «возраста нет», и файл вычитывался до первого байта. Теперь возраст куска берётся
  из ближайшей отметки времени, а они есть у каждой записи.

  И главное: у одного прохода теперь есть предел по времени. Он тратит свою долю секунды и
  останавливается, запомнив место; следующий опрос продолжает оттуда. Цифры набираются за
  несколько секунд вместо того, чтобы приходить разом, а окно не замирает ни при каком объёме
  логов. Замерено на репозитории с гигабайтом логов: было больше двух минут, стало 429 мс.
- **Приложение чинит `.git/packed-refs`.** Это та поломка, из-за которой у человека переставал
  работать git целиком: `fatal: unterminated line in .git/packed-refs` — и дальше не выполняется
  ни `status`, ни `checkout`, ни `stash`. Выйти через сам git невозможно, потому что не работает
  ни одна его команда.

  Починка построена на пяти правилах, и каждое из них написано после того, как проверка на живых
  репозиториях показала, чем оборачивается его отсутствие.

  **Сначала спрашивается git.** Ремонт начинается только тогда, когда git сам отказывается читать
  ссылки. Решать по содержимому файла — значит решать против формата, которого можно не знать:
  идентификаторы объектов состоят из 40 знаков не везде, и на репозитории с SHA-256 разбор не
  понимает ни строки. Здоровый репозиторий не трогается, каким бы формат ни оказался.

  **Обрезанный хвост не сохраняется никогда, даже если выглядит целым.** Обрыв внутри имени ветки
  оставляет строку, проходящую любую проверку — укороченное имя ветки тоже допустимое имя.
  Сохранить её значит оставить git сломанным и вдобавок молча переименовать ветку.

  **Если разбор не понял ни одной строки, файл не переписывается.** Значит ошибается разбор, а не
  файл. Цена отказа — сообщение об ошибке; цена догадки — все ветки и теги репозитория.

  **Копия оригинала кладётся рядом и не перезаписывается** — как `packed-refs.gitconnector-bak`.
  Вторая поломка не затрёт то, что спасено от первой.

  **Файл пишется через `.lock` и переименование** — тем же способом, каким его пишет сам git.
  Параллельный `pack-refs` из Fork или из хука ждёт, а не гонится наперегонки, и другая программа
  видит либо старое содержимое, либо новое, но никогда недописанное.

  Ссылка, чья строка была обрезана, теряется и возвращается следующим fetch — альтернатива этому
  репозиторий, которым нельзя пользоваться вообще.

  **Рабочие файлы не затрагиваются ни при одной из этих починок** — там только указатели на
  коммиты. На это отдельная проверка в тестах.

  **Почему это наша забота, хотя файл принадлежит git.** Каждая запись в реестр создаёт сиротский
  коммит и делает предыдущий мусором, поэтому автоматическая упаковка у git запускается часто — а
  машина, умершая посреди упаковки, оставляет этот файл обрезанным. Окно для поломки расширяем мы,
  значит и закрывать его нам.

- **Имя ветки из настроек больше не может удалить файл.** Имя ссылки превращалось в путь на диске
  без проверок, поэтому опечатка вида `../..` указывала на файл в рабочей папке. Теперь имя
  проверяется по правилам git, а получившийся путь обязан находиться внутри `.git`.

- **Ветка с работой не принимается за старый реестр.** Реестр когда-то жил на обычной ветке, и
  такая ветка подхватывается и удаляется, чтобы не мусорить в Fork. Но её имя берётся из настроек:
  указав там ветку, на которой кто-то работает, человек молча терял её. Теперь проверяется, что на
  ветке действительно лежит реестр.

- **Ссылка реестра проверяется после починки, а не вместо неё.** Удаление испорченного файла ссылки
  могло открыть спрятанное под ним старое значение, и оно принималось на веру. Удаление ссылки идёт
  с указанием ожидаемого значения, поэтому заявка, пришедшая с другой машины в этот момент, не
  пропадает.

- **Крупные обновления отмечены в списке золотой рамкой.** Отметка выводится из номера версии, а не
  проставляется руками, поэтому забыть её нельзя. Свечение по рамке медленное и приглушённое, а при
  включённом в системе уменьшении анимации не двигается вовсе.
-->

- **The app no longer freezes once a repository has loaded.** The usage panel read Codex session
  logs on the process that owns the window, and on a large body of logs the first pass took over
  two minutes, with the window unresponsive throughout.

  Two causes, both fixed. The backwards read stopped on spend records, but Codex writes one only
  at the end of a turn - megabytes of other events lie between two of them, a chunk holding none
  answered with no age at all, and the file was read back to its first byte. A chunk is now dated
  by the nearest timestamp, which every record carries.

  And the decisive one: a pass now has a time budget. It spends its fraction of a second, stops,
  and remembers where; the next poll carries on from there. The figures fill in over a few seconds
  instead of arriving at once, and the window never stalls however large the logs are. Measured on
  a repository with a gigabyte of them: over two minutes before, 429 ms after.

- **The app now repairs `.git/packed-refs`.** This is the failure that stopped git entirely on a
  teammate's machine: `fatal: unterminated line in .git/packed-refs`, after which neither
  `status` nor `checkout` nor `stash` will run. There is no way out through git, because no git
  command works.

  The repair rests on five rules, each written after live repositories showed what its absence
  costs.

  **git is asked first.** The repair begins only once git itself refuses to read the refs.
  Deciding from the file's contents means deciding against a format this code may not know -
  object ids are not 40 hex characters everywhere, and on a SHA-256 repository the parser
  understands none of them. A healthy repository is left alone whatever its format turns out to be.

  **A truncated tail is never kept, however intact it looks.** A cut inside a branch name leaves a
  line that passes every test there is, because a shortened name is a valid name. Keeping it leaves
  git broken and silently renames the branch as well.

  **A parse that understands nothing rewrites nothing.** Then it is the parser that is wrong, not
  the file. Refusing costs an error message; guessing costs every branch and tag.

  **The original is set aside as `packed-refs.gitconnector-bak` and never overwritten.** A second
  corruption cannot erase what was rescued from the first.

  **The file is written through `.lock` and a rename**, the same way git writes it. A concurrent
  `pack-refs` from Fork or from a hook waits rather than races, and another program reading the
  file sees the old bytes or the new ones, never a half-written one.

  A ref whose line was truncated is lost and returns on the next fetch; the alternative is a
  repository nobody can use at all.

  **No repair here ever touches the working tree** - these files hold only pointers to commits. A
  test asserts it.

  **Why this is ours to fix although the file is git's.** Every registry write mints an orphan
  commit and abandons the previous one, so git's automatic packing runs often - and a machine that
  dies mid-pack leaves this file truncated. We widen the window, so we close it.

- **A branch name in the settings can no longer delete a file.** A ref name became a path on disk
  with nothing checking it, so a typo of the form `../..` pointed at a file in the working folder.
  The name is now checked against git's own rules, and the path it produces must lie inside `.git`.

- **A branch holding work is not mistaken for an old registry.** The registry once lived on an
  ordinary branch, and such a branch is adopted and deleted so it stops cluttering Fork. Its name
  comes from the settings, though: pointing that at a branch somebody works on lost it silently. It
  is now checked that the branch really does hold a registry.

- **The registry ref is verified after a repair, not instead of one.** Removing a corrupt ref file
  could uncover an older value hidden underneath it, which was then taken on trust. Deleting the
  ref now states the value it expects, so a claim arriving from another machine at that moment is
  not swept away.

- **Major releases are marked in the list with a gold frame.** The mark is derived from the version
  number rather than set by hand, so it cannot be forgotten. The sheen along the frame is slow and
  muted, and does not move at all when the system asks for reduced motion.

  With the previous releases, the app now handles by itself all four failures seen in the field: a
  corrupt `packed-refs`, a registry ref holding rubbish instead of an object id, a ref naming a
  vanished object, and the silent "success" reported over a broken registry.

## 0.25.4

<!-- short
- **Чинится и повреждённый файл ссылки** (`OID length must be 40`) - прошлая правка его пропускала. Автозапуск больше не молчит при отказе Windows.
-->

<!-- ru
- **Ремонт реестра пропускал самый частый вид поломки.** Fork показывал у человека:

  ```
  parse oid in '...\.git\refs\claude-connector\registry': OID length must be 40
  ```

  То есть в файле ссылки лежит не sha, а мусор. Прошлая правка спрашивала git, куда указывает
  ссылка - но git её распарсить не может (`warning: ignoring broken ref`), отвечает пустотой, и
  лечение делало вывод «ссылки просто нет» и не чинило ничего. При этом `gc` падал ровно с той
  ошибкой, что он и видел.

  Теперь файл проверяется **на диске**, а не через git: содержимое должно быть 40-значным
  идентификатором или символьной ссылкой `ref: refs/...`. Всё прочее удаляется вместе с его
  журналом. Воспроизвёл поломку в тесте: `gc` падает, после ремонта проходит.

- **Автозапуск молча не срабатывал.** Приложение просило Windows прописать запуск при входе и не
  проверяло ответ по-настоящему: если Windows отказывал - политика на машине, закрытая папка
  автозагрузки, антивирус - галочка оставалась стоять над пустотой. Теперь ответ системы
  возвращается в окно: галочка снимается обратно и говорится, что именно не получилось.
  Отдельно названа отладочная сборка, где автозапуск не прописывается намеренно.
-->

- **The registry repair missed the commonest form of the damage.** Fork showed this on a
  teammate's machine:

  ```
  parse oid in '...\.git\refs\claude-connector\registry': OID length must be 40
  ```

  The ref file holds something that is not a sha at all. The previous fix asked git where the
  ref pointed - but git cannot parse the file (`warning: ignoring broken ref`), answers nothing,
  and the repair concluded the ref was simply absent and did nothing. Meanwhile `gc` died with
  exactly the error they were seeing.

  The file is now checked **on disk** rather than through git: its contents must be a 40-digit
  object id or a symbolic `ref: refs/...`. Anything else is removed along with its reflog. The
  breakage is reproduced in a test: `gc` fails, and passes after the repair.

- **Launch at login failed silently.** The app asked Windows to register it and never really
  checked the answer, so when Windows declined - a policy on a managed machine, a locked-down
  Startup folder, antivirus - the tick stayed over nothing. The system's answer now comes back
  to the window: the tick is put back and the reason is stated. A development build, where this
  is deliberately not registered, says so separately.

## 0.25.3

<!-- short
- **Поломка реестра лечится и посреди работы**, а не только при запуске - раньше в этом состоянии приложение молча рапортовало об успехе.
-->

<!-- ru
- **Лечение битой ссылки теперь срабатывает и посреди сессии.** Оно стояло только в запуске
  реестра, а тот выполняется один раз за процесс - значит репозиторий, сломавшийся при
  работающем приложении, оставался сломанным до перезапуска.

  Это важнее, чем кажется. В таком состоянии приложение **сообщало об успехе, ничего не делая**:
  `push` отвечал «всё актуально», `reconcile` - «нечего делать» и запоминал этот ответ, а все
  локи из реестра читались как отсутствующие. Ни одной ошибки на экране - при том, что claim'ы
  человека не уходили никому. Похоже, именно поэтому его локи и пропадали у остальных.

  Проверка стоит теперь ещё и в сверке с сервером, то есть на каждом синке: две git-команды, и
  только если ссылка вообще есть.

- **Убрано утверждение о причине, которого я не проверял.** В комментарии было сказано, что так
  бывает после прерванного синка или силового пуша на сервере. Ни то, ни другое воспроизвести
  не удалось: git обновляет ссылки только после проверки целостности пакета, силовой пуш на
  сервере не удаляет локальный объект, а `update-ref` вообще отказывается записывать
  отсутствующий sha. Причина не установлена, и теперь так и написано - лечится состояние, а не
  предполагаемая причина.
-->

- **The repair now also runs mid-session.** It was only in the registry's start-up path, which
  executes once per process - so a repository that broke while the app was open stayed broken
  until a restart.

  That matters more than it sounds. In that state the app **reported success while doing
  nothing**: `push` answered "up-to-date", `reconcile` said "nothing to do" and memoised it, and
  every lock in the registry read as absent. No error anywhere on screen, while the person's
  claims reached nobody. That is the likely reason a teammate's locks kept disappearing for
  everyone else.

  The check now also sits in the reconcile step, so every sync notices: two git commands, and
  only when a ref is present at all.

- **A claim about the cause that I had not verified is gone.** The comment said this follows an
  interrupted sync or a force-push on the server. Neither reproduces: git updates refs only
  after a pack is indexed and connectivity-checked, a server-side force-push does not delete a
  local object, and `update-ref` refuses a sha that is not present. The cause is not
  established, and the code now says so - it repairs the state, not a guessed cause.

## 0.25.2

<!-- short
- **Чинит сам себя, если ссылка реестра указывает в пустоту** - из-за неё у человека переставали работать pull и gc.
-->

<!-- ru
- **Приложение само чинит повреждённую ссылку реестра.** У человека в команде она указывала на
  объект, которого в его репозитории нет, и это ломало git целиком:

  ```
  fatal: bad object refs/claude-connector/registry
  error: ... did not send all necessary objects
  fatal: failed to run repack error: task 'gc' failed
  ```

  Одна битая ссылка не даёт git упаковать репозиторий, а без этого перестаёт работать и pull -
  человек не может пользоваться git вообще, пока её не убрать. Обычно так бывает после
  прерванного синка.

  Теперь это проверяется **до** любого обращения к реестру и чинится молча. Воспроизвёл поломку
  в тесте: `gc` падает, после ремонта проходит.

  **Почему удалять безопасно именно здесь.** Эта ссылка - единственная локальная зацепка за
  реестр, и незапушенные claim'ы живут только под ней: удалять здоровую значит терять их.
  Поэтому проверка не «выглядит ли ссылка странно», а «есть ли объект на самом деле». Если
  объекта нет, записи уже невосстановимы, а ссылка только ломает git. Здоровый реестр не
  трогается - на это отдельная проверка в тестах.

  Отдельная тонкость: `rev-parse --verify` печатает sha даже для битой ссылки, поэтому проверка
  на нём считает сломанный реестр здоровым и не чинит ничего - первая версия этой правки так и
  делала. Спрашивать надо `cat-file -e`.
-->

- **The app now repairs a corrupted registry ref by itself.** On a teammate's machine it named
  an object their repository did not have, which broke git outright:

  ```
  fatal: bad object refs/claude-connector/registry
  error: ... did not send all necessary objects
  fatal: failed to run repack error: task 'gc' failed
  ```

  One dangling ref stops git packing the repository, and once that fails so does pull - the
  person cannot use git at all until it is cleared. It usually follows an interrupted sync.

  This is now checked **before** anything touches the registry and repaired silently. The
  breakage is reproduced in a test: `gc` fails, and passes after the repair.

  **Why deleting is safe here specifically.** That ref is the only local handle on the
  registry, and unpushed claims live nowhere else - deleting a healthy one would lose them. So
  the test is not "does the ref look odd" but "is the object actually there". If it is gone the
  records are already unrecoverable and the ref is doing nothing but breaking git. A healthy
  registry is left untouched, and a test asserts that.

  One subtlety worth recording: `rev-parse --verify` prints the sha even for a dangling ref, so
  a check built on it calls a broken registry healthy and repairs nothing - which is what the
  first version of this fix did. `cat-file -e` is the question that matters.

## 0.25.1

<!-- short
- **Чип и панель показывали разные числа** - 8.9M против 39.6M про одно и то же. Исправлено.
-->

<!-- ru
- **Чип в заголовке показывал старую цифру, а панель новую.** 8.9M на чипе и 39.6M в панели -
  два ответа на один вопрос. Взвешенную формулу я применил к панели и забыл про чип. Теперь оба
  берут одно и то же число из одного места.

- **Доля промпта считалась не от того.** После перехода на взвешенный итог полоски промптов
  делились на него, хотя число самого промпта осталось сырым - это сравнение двух разных
  величин, и цвета переставали значить то, что обещали. Доля снова считается от сырого итога:
  однородно с тем, что показано в самой строке.
-->

- **The chip showed the old figure while the panel showed the new one.** 8.9M on the chip beside
  39.6M in the panel is two answers to one question: the weighting was applied to the panel and
  the chip was missed. Both now read the same number from one place.

- **A prompt's share was measured against the wrong total.** After the switch the prompt bars
  divided by the weighted total while each prompt's own number stayed raw - two different
  quantities compared, so the colours stopped meaning what they promised. The share is measured
  against the raw total again, matching what the row itself shows.

## 0.25.0

<!-- short
- **Расход считается по реальной стоимости:** перечитывания кэша больше не выбрасываются, цифра была занижена в 4.4 раза.
-->

<!-- ru
- **Формула расхода переписана - старая занижала в 4.4 раза.** Считались «свежие» токены (вход +
  ответы + запись кэша), а **перечитывание кэша выбрасывалось совсем**. Разбор реальной недели:

  | часть | токенов | вес | стоимость |
  |---|---|---|---|
  | вход | 60K | x1 | 60K |
  | запись кэша | 8.4M | x1.25 | 10.5M |
  | **перечитывание кэша** | **261M** | **x0.1** | **26.1M** |
  | ответы | 440K | x5 | 2.2M |
  | | | | **38.9M** |

  Показывали 8.9M. Самая крупная часть - перечитывания: поштучно они дешёвые, но их сотни
  миллионов, и выбрасывать их значило отвечать на вопрос «сколько это стоило» самой мелкой
  частью ответа.

  Веса - это опубликованные ценовые пропорции, и они **одинаковы для всех моделей Claude**
  (Sonnet $3/$15, Opus $15/$75, Haiku $0.80/$4 - везде 1:5), поэтому смешанная неделя сходится
  без знания, какая модель когда работала. То же взвешивание применено к Codex, так что два
  коннектора наконец сравнимы между собой.

  Это оценка стоимости, а не собственный учёт Anthropic - он не публикуется. Но с реальным
  расходом она соотносится несравнимо лучше сырого счёта, и цифры двух человек теперь можно
  сравнивать: раньше это было бессмысленно.

- **Разбивка стала читаемой.** Каждая часть показана уже **взвешенной**, поэтому четыре числа
  под заголовком складываются в него же. Раньше строка «+21M кэш» стояла рядом с итогом, в
  который не входила, - сравнивать их было не с чем.
-->

- **The spend formula is rewritten - the old one understated by 4.4x.** It counted "fresh"
  tokens (input + replies + cache writes) and **discarded cache re-reads entirely**. A real week,
  broken down:

  | part | tokens | weight | cost |
  |---|---|---|---|
  | input | 60K | x1 | 60K |
  | cache writes | 8.4M | x1.25 | 10.5M |
  | **cache re-reads** | **261M** | **x0.1** | **26.1M** |
  | replies | 440K | x5 | 2.2M |
  | | | | **38.9M** |

  8.9M was being shown. The largest part is the re-reads: cheap each, hundreds of millions of
  them, and dropping them answered "what did this cost" with the smallest piece of the answer.

  The weights are the published price ratios, and they are **the same for every Claude model**
  (Sonnet $3/$15, Opus $15/$75, Haiku $0.80/$4 - all 1:5), so a mixed week adds up without
  knowing which model ran when. The same weighting is applied to Codex, so the two connectors
  are finally comparable with each other.

  It is an estimate of cost, not Anthropic's own accounting, which is not published. But it
  tracks real spend far better than a raw count, and two people's figures can now be compared -
  which they could not before.

- **The breakdown is readable.** Each part is shown **already weighted**, so the four numbers
  under the headline add up to it. Previously "+21M cache" sat beside a total it was not part
  of, with nothing to compare it against.

## 0.24.1

<!-- short
- **Чтение чужой работы наконец работает:** публикуется и то, что закоммичено локально, и Unity-сцены.
-->

<!-- ru
- **Публиковалось не то, что нужно - исправлено.** Сравнение шло с **локальным HEAD автора**, а
  не с общей веткой. В самом обычном случае это ломало всё: человек закоммитил у себя и не
  запушил - его рабочая копия совпадает с его же HEAD, публиковать «нечего», а у коллеги при
  этом старые байты и надпись «есть только у них». Ровно то, что было на скрине.

  Теперь сравнение с той веткой, которую делит команда. И незакоммиченное, и закоммиченное
  локально - для всех остальных это одно и то же: работа, которой у них нет.

- **Unity-сцены и префабы не публиковались вовсе.** Порог был тот же, что у отрисовки диффа -
  400 КБ, - и молча отсекал именно те файлы, ради которых всё это делалось: сцена это текст на
  несколько мегабайт и самое конфликтное, что есть в проекте. Теперь до 3 МБ. Бинарники
  по-прежнему не уходят, и файл отправляется только когда его байты изменились.

- **Сообщения перестали врать.** Было «обновите после того, как они запушат» - это неправда,
  приложение публикует само. Теперь: «их приложение ещё не опубликовало этот файл, появится
  само» и отдельно «читать нечего: файл совпадает с общей веткой».
-->

- **The wrong thing was being published - fixed.** The comparison was against the author's
  **local HEAD** rather than the shared branch. In the most ordinary case that broke everything:
  commit locally without pushing and your working copy matches your own HEAD exactly, so nothing
  was published - while the teammate still had the old bytes and was told "only they have it".
  Exactly what the screenshot showed.

  It is now measured against the branch the team shares. Work that has left neither the editor
  nor the machine is the same thing to everybody else: work they do not have.

- **Unity scenes and prefabs were never published at all.** The ceiling was the diff-drawing one
  - 400 KB - and it silently excluded precisely the files this exists for: a scene is text, runs
  to megabytes, and is the most collision-prone thing in the project. Now 3 MB. Binaries still
  never travel, and a file is only sent when its bytes changed.

- **The messages stopped lying.** "Fetch again after they push" was untrue - the app publishes by
  itself. It now says "their app has not published this file yet, it will appear on its own", and
  separately "nothing to read: this file matches the shared branch".

## 0.24.0

<!-- short
- **Чужие залоченные файлы больше не попадают в Stage**, Force unlock не морозит окно, а из очереди сразу отдаёт файл вам.
-->

<!-- ru
- **Файл, который держит коллега, больше нельзя добавить в Stage.** Коммит был защищён, а
  Stage - нет, хотя решение принимается именно там: можно было собрать индекс из чужого файла,
  посмотреть на готовый коммит и упереться в отказ только в самом конце.

  Проверка стоит **на канале**, а не на кнопке, поэтому её не обходит ни один путь: кнопка
  Stage, «Stage all», двойной клик по файлу, двойной клик по папке, контекстное меню файла и
  папки. Отдельно закрыт **«Stage hunk»** - он идёт мимо через `git apply --cached`, и одна
  строка за раз это ровно тот способ, которым чужой файл всё-таки попал бы в коммит.

  Не блокируются: свой лок, построчный клейм коллеги (это информация, а не стена) и протухший.
  Это то же правило `busy`, что применяет PreToolUse-хук - приложение и хук не могут говорить
  про один файл разное. Если выделено 50 файлов, а заняты два - 48 уйдут в Stage, а про два
  будет сказано, кто их держит: отказ всей пачки заставлял бы обходить защиту, а не пользоваться
  ей.

- **Force unlock больше не морозит окно.** Он ждал сетевой push, хотя запись в реестр локальная
  и мгновенная - работа была сделана задолго до того, как гас индикатор. Теперь список
  обновляется сразу, а отправка уходит в фон.

- **Force unlock из очереди сразу отдаёт файл вам.** Если вы стоите за файлом в очереди, снятие
  чужого лока и ваш клейм пишутся **одной** записью в реестр - между ними нет момента, в
  который файл мог бы перехватить кто-то ещё, и ваша запись в очереди снимается тем же
  действием. Без очереди поведение прежнее: лок просто снимается, файл никем молча не
  занимается.
-->

- **A file a teammate is holding can no longer be staged.** Committing was guarded; staging was
  not - although staging is where the decision is really made. You could build an index out of
  somebody's locked file, look at a finished commit, and be stopped only at the very end.

  The check sits on the **channel**, not on a button, so no path slips past it: the Stage
  button, "Stage all", double-click on a file, double-click on a folder, and both context
  menus. **"Stage hunk"** is closed separately - it reaches the index through
  `git apply --cached`, and one hunk at a time is exactly how a claimed file would have got
  committed anyway.

  Not blocked: your own claim, a teammate's line-level claim (information, not a wall), and an
  expired one. That is the same `busy` rule the PreToolUse hook applies, so the app and the hook
  cannot disagree about one file. With fifty files selected and two held, forty-eight still go
  in and the two are named with who holds them - refusing the lot would make people work around
  the guard rather than with it.

- **Force unlock no longer freezes the window.** It waited on a network push although the
  registry write is local and instant - the work was finished long before the spinner stopped.
  The list updates at once and the push goes out behind it.

- **Force unlock while queued hands you the file.** If you are waiting for a file, clearing
  their lock and claiming it for you are written as **one** registry commit - there is no moment
  in between for anybody else to take it, and your queue entry goes with it. Without a queue
  entry the behaviour is unchanged: the lock is cleared and the file is not silently claimed.

## 0.23.1

<!-- short
- **Поле названия коммита подсказывает из недавних:** пишешь `Build 1.` - предлагает `Build 1.360 fix #4`.
-->

<!-- ru
- **Поле названия коммита теперь подсказывает варианты из недавних коммитов.** Набираешь
  `Build 1.` - под полем появляется `Build 1.360 fix #4` с подписью `после "Build 1.360 fix #3"`.
  Стрелки вверх/вниз выбирают, Enter или Tab подставляют, Esc убирает.

  **Строка предлагает то, что вы бы закоммитили, а не то, что уже есть.** Существующее имя по
  определению занято, поэтому вместо него подставляется следующий свободный номер серии, а
  само имя-предшественник написано снизу - чтобы предложению можно было верить.

  **Регистр не имеет значения:** `build 1.`, `Build 1.` и `BUILD 1.` дают одно и то же. Никто
  не пишет `Build` дважды одинаково.

  **Серия предлагается один раз.** Проверил на вашей настоящей истории: до этого `Build 1.`
  выдавало `Build 1.360 fix #4` **трижды** - от #1, от #2 и от #3. Вся серия ведёт к одному
  свободному номеру, и повторять его - это три строки, говорящие одно.

  Имя без номера (например `Sanctum fix`) тоже предлагается - как напоминание - но помечается
  `уже существует`, чтобы его не закоммитили повторно по инерции.

  Совпадение в начале имени идёт раньше совпадения где-то в середине: набранное `Build 1.` -
  это начало названия, а не кусок посреди чужого.
-->

- **The commit name field now suggests from recent commits.** Type `Build 1.` and
  `Build 1.360 fix #4` appears below it, labelled `after "Build 1.360 fix #3"`. Arrow keys move
  through the offers, Enter or Tab takes one, Escape dismisses them.

  **A row offers what you would commit, not what already exists.** An existing name is by
  definition taken, so the next free number in that series is offered instead, with the name it
  follows underneath - which is what makes the offer trustworthy.

  **Capitals do not matter:** `build 1.`, `Build 1.` and `BUILD 1.` give the same answers.
  Nobody types `Build` the same way twice.

  **A series is offered once.** Checked against your real history: `Build 1.` used to produce
  `Build 1.360 fix #4` **three times** - from #1, from #2 and from #3. A whole series leads to
  one free number, and repeating it is three rows saying one thing.

  A name with no number (`Sanctum fix`) is still offered, as recall, but marked `already
  exists` so it is not committed again out of habit.

  A match at the start of a name ranks above one buried in the middle: typing `Build 1.` means
  the beginning of a name, not a fragment of somebody else's.

## 0.23.0

<!-- short
- **Работу коллеги теперь видно до того, как он её закоммитил** - открыл занятый файл и читаешь, что он делает прямо сейчас.
-->

<!-- ru
- **Чужую незакоммиченную работу теперь можно читать.** Раньше открытие занятого файла
  отвечало «файл заклеймлен, но ещё не менялся - читать нечего», даже когда человек в этот
  момент в нём печатал: байты существовали, но нигде, куда мог дотянуться коллега.

  Теперь приложение публикует рабочую копию каждого занятого файла, а тот, кто открывает
  файл, дотягивает **ровно один ref** в этот момент. Сверху пишется, когда работа была
  опубликована - незакоммиченное меняется, и читать его как окончательное было бы ошибкой.

  **В историю ничего не попадает.** Используется тот же приём, что уже работает в «Incoming
  files»: файл пишется блобом в собственный ref `refs/gitconnector/wip/...`. Это не ветка -
  её нет ни в списке веток, ни в логе, ни в мержах. Проверено тестом: после публикации на
  сервере остаётся ровно одна ветка, локально - ни одного нового коммита.

  **Что не публикуется:** бинарники (NUL в первом блоке - это и есть проверка самого git) и
  всё крупнее 400 КБ; у Unity-ассета это мегабайты вложенных данных, которые ни на что не
  отвечают.

  **Ничего лишнего не отправляется.** Файл, совпадающий с общей веткой, не публикуется вовсе;
  вернул файл к исходному - копия снимается; снял лок - снимается тоже. Показывать работу,
  которую никто не делает, хуже, чем не показывать ничего.

  **Публикуется из приложения, а не из хуков.** Движок в хуках крутится у всей команды внутри
  цикла редактирования, и сбой там ломает клеймы всем сразу; удобство не должно иметь такой
  возможности. Старая сборка просто ничего не публикует, и её владелец видит то же, что и
  раньше.

  Push идёт одним вызовом на все файлы и только когда что-то изменилось: неизменившийся файл
  не стоит ничего. Ошибка публикации не показывается - следующий цикл попробует снова.
-->

- **A teammate's uncommitted work can now be read.** Opening a locked file used to answer
  "they have claimed the file but have not changed it yet - there is nothing to read", even
  while the person was typing into it: the bytes existed, just nowhere anyone else could reach.

  The app now publishes the working copy of every file it holds, and whoever opens the file
  fetches **exactly one ref** at that moment. The panel says when the work was published -
  uncommitted work moves, and reading it as final would be the one way this misleads.

  **Nothing enters the history.** It uses the same trick "Incoming files" already relies on:
  the file is written as a blob on a ref of its own, `refs/gitconnector/wip/...`. That is not a
  branch, so it appears in no branch list, no log and no merge. Asserted by test: after
  publishing, the server still has exactly one branch and nothing was committed locally.

  **What is never published:** binaries (a NUL byte in the first block, which is git's own
  test) and anything over 400 KB - in a Unity asset that is megabytes of embedded data that
  answers nothing.

  **Nothing surplus is sent.** A file identical to the shared branch is not published at all;
  reverting one withdraws the published copy; releasing the claim withdraws it too. Showing
  work nobody is doing is worse than showing none.

  **Published by the app, not by the hooks.** The engine the hooks run sits inside every
  teammate's editing loop, and a fault there breaks claiming for the whole team - a convenience
  must not be able to do that. An older build simply publishes nothing and sees what it saw
  before.

  One push covers every file, and only when something changed: an unchanged file costs nothing.
  A failed publish is not reported - the next cycle tries again.

## 0.22.1

<!-- short
- **Подсказка про занятое имя теперь называет коммит и умеет его показать** одним нажатием.
-->

<!-- ru
- **Занятое имя коммита теперь называется целиком, и его можно сразу открыть.** Было просто
  «Такое имя уже было» - проверить это можно было только вручную, а непроверяемое
  предупреждение перестают принимать всерьёз. Теперь строка выглядит как
  `Уже было: "sanctum update #4"` и рядом кнопка **показать**: она открывает All Commits и
  подставляет это название в поиск.

  Имя показывается в **исходном написании** коммита, а не в том, как вы набрали. Это важно
  ровно потому, что проверка не различает регистр и пунктуацию: набранное `sanctum update 4`
  совпадёт с существующим `Sanctum Update#4`, и без исходного написания искать это вручную
  бессмысленно.
-->

- **A taken commit name is now quoted in full, and can be opened on the spot.** It used to say
  only "This name is already used" - which could only be checked by hand, and a warning nobody
  can verify is one people stop believing. The line now reads
  `Already used: "sanctum update #4"` with a **show it** button beside it, which opens All
  Commits with that subject already in the search.

  The name is shown in the commit's **original spelling**, not as you typed it. That matters
  precisely because the check ignores case and punctuation: typing `sanctum update 4` matches
  an existing `Sanctum Update#4`, and without the original spelling there is no way to find it
  by hand.

## 0.22.0

<!-- short
- **Конфликты теперь решаются, а не только дискардятся:** справа выбор «мой вариант» или «серверный», с разницей под ним.
-->

<!-- ru
- **У конфликтного файла справа появилась панель выбора.** Раньше выйти из конфликта можно
  было только через Discard - а это молча означает «взять серверную копию и потерять свою»,
  то есть самый разрушительный вариант подавался как единственный.

  Теперь две кнопки: **Мой вариант** и **Серверный вариант**, под ними - разница между ними
  сплитом, чтобы решать глядя на то, что реально отличается, а не по имени файла. Выбор
  спрашивает подтверждение и называет, какую сторону оставляем: вторая отбрасывается, отменить
  нельзя. После выбора файл сразу помечается решённым, иначе следующий коммит отказал бы с
  сообщением, которое никто не связывает с нажатой кнопкой.

  Случай «на одной стороне файл удалён» показывается отдельно, а не молчит.

  **Важная деталь, из-за которой это легко сломать:** у git флаги `--ours`/`--theirs` меняются
  местами во время rebase - там ваши коммиты накатываются поверх серверных, и HEAD это сервер.
  Кнопка, прибитая к фиксированному флагу, во время rebase вернула бы **противоположную**
  сторону и молча уничтожила работу. Операция определяется, стороны сопоставляются за вас, и
  на это есть тесты в обоих режимах.
-->

- **A conflicted file now gets a chooser in the right pane.** The only way out of a conflict
  used to be Discard - which silently means "take the server's copy and lose mine", the most
  destructive option offered as if it were the only one.

  There are two buttons now, **My version** and **Server version**, with the difference between
  them drawn underneath as a split, so the decision is made looking at what actually differs
  rather than at a file name. Choosing asks for confirmation and names the side being kept: the
  other is discarded and it cannot be undone. The file is marked resolved immediately, since
  leaving it merely written back makes the next commit refuse with a message nobody connects to
  the button they just pressed.

  "Deleted on this side" is stated rather than left silent.

  **The detail that makes this easy to get wrong:** git's `--ours`/`--theirs` swap meaning
  during a rebase - your commits are replayed on top of the server's, so HEAD is the server. A
  button wired to a fixed flag would hand back the **opposite** side mid-rebase and destroy
  work silently. The operation is detected, the sides are mapped for you, and both modes are
  covered by tests.

## 0.21.2

<!-- short
- **Иконки по типу файла в списках локов** и проверка имени коммита теперь галочкой, а не строкой текста.
-->

<!-- ru
- **В списках занятых файлов появились иконки по типу.** Сцена, префаб, C#-скрипт, шейдер,
  материал, анимация, картинка, звук, ассет, .meta - у каждого свой значок и свой цвет,
  близкий к юнитевскому. Тридцать путей `Assets/_Project/...` - это стена почти одинакового
  текста, а отличает их расширение, которое стоит в самом конце самой длинной колонки. Значок
  ставит его первым.

- **Проверка имени коммита больше не занимает строку, когда всё хорошо.** Свободное имя
  отмечается зелёной галочкой прямо в поле - без единого слова. Текст и кнопка «взять
  следующий» появляются только когда есть что решать: имя занято (жёлтый) или похоже на
  опечатку (красный). Подпись, которая всплывает на каждое нажатие клавиши, перестаёт
  читаться через день.
-->

- **The locked-file lists now carry an icon per file type.** Scene, prefab, C# script, shader,
  material, animation, image, sound, asset, .meta - each with its own glyph and a colour close
  to Unity's own. Thirty `Assets/_Project/...` paths are a wall of near-identical text, and
  what tells them apart is the extension, sitting at the far end of the longest column. The
  glyph puts it first.

- **The commit-name check no longer spends a line saying everything is fine.** A free name gets
  a green tick inside the field and not one word. The text and the "use the next one" button
  appear only when there is something to decide: name taken (amber) or looks like a typo (red).
  A caption that appears on every keystroke stops being read within a day.

## 0.21.1

<!-- short
- **Подсказка ловит и опечатки:** «Arena updatea #3» узнаётся как «Arena Update», с номерами серии и следующим свободным.
-->

<!-- ru
- **Подсказка теперь ловит опечатки, а не только точные совпадения.** Набранное
  `Arena updatea #3` узнаётся как серия `Arena Update`: панель скажет «Похоже на опечатку в
  "Arena Update #3"», покажет «уже есть: 1, 2, 3» и предложит `Arena Update #4`.

  Прощается один-два слипа на обычное имя (порог растёт с длиной, максимум три), опечатки
  ловятся и в именах без номера.

  **Разная цифра опечаткой не считается - это другая версия.** Правило появилось из замера:
  прогнал проверку по всем 270 названиям этого репозитория, и все 7 ложных срабатываний
  оказались одной формы - `release 0.21.0` принималось за опечатку `release 0.20.4`. Теперь
  цифры должны совпадать точно, а нечётко сравниваются только буквы: ложных срабатываний стало
  **0 из 270**, при этом `releas 0.21.0` по-прежнему ловится.

  Ещё две защиты от ложных тревог: если серия с точным именем существует, похожие не ищутся
  вовсе; короткие имена (`fix` и `six`) друг друга не задевают.

  Опечатка подсвечивается красным, а не жёлтым: точный повтор потом хотя бы находится поиском,
  а имя с опиской прячется от любого поиска настоящего.
-->

- **The hint now catches typos, not just exact matches.** Typing `Arena updatea #3` is
  recognised as the `Arena Update` series: it says "Looks like a typo for 'Arena Update #3'",
  lists "already: 1, 2, 3" and offers `Arena Update #4`.

  One or two slips are forgiven on an ordinary name (the threshold grows with length, capped at
  three), and typos are caught in names without a number too.

  **A differing digit is never a typo - it is a different version.** That rule came out of a
  measurement: run against all 270 subjects in this repository's own history, all 7 false
  positives were the same shape - `release 0.21.0` read as a typo of `release 0.20.4`. Digits
  must now match exactly and only letters are compared loosely: false positives went to **0 of
  270**, while `releas 0.21.0` is still caught.

  Two more guards against crying wolf: when a series with the exact name exists, no similar one
  is looked for at all; and short names (`fix` and `six`) never trip each other.

  A typo is flagged red rather than amber: an exact repeat can at least be found by searching
  later, while a misspelled name hides from every search for the real one.

## 0.21.0

<!-- short
- **Подсказка при вводе названия коммита:** занято имя или свободно, какие номера уже были, и следующий свободный - в одно нажатие.
-->

<!-- ru
- **При вводе названия коммита теперь видно, было ли такое имя.** Под полем: «Имя свободно»
  или «Такое имя уже было», рядом - какие номера этой серии уже заняты, и кнопка взять
  следующий свободный.

  Пример: набираете `Arena Update #2`, а он уже был - панель покажет «уже есть: 1, 2, 3» и
  предложит `Arena Update #4`. Два одинаковых `Arena Update #3` с разницей в неделю git никак
  не отметит: он просто оставит историю, по которой невозможно ориентироваться.

  **Нумерация распознаётся, а не требуется.** Число берётся с конца, всё до него - это серия,
  поэтому `Arena Update #4`, `Arena update 4`, `Arena Update No. 4` и `Arena-Update!4` попадают
  в одну серию: разделитель - это пунктуация, а именно в ней люди и расходятся. Сравнение не
  различает регистр и пунктуацию по той же причине. Номер предлагается в вашем же написании.

  Имена без номера тоже проверяются - просто на точный повтор. Соседняя серия свои номера
  не одалживает.

  История читается один раз (до 2000 названий) и перечитывается, когда ветки сдвинулись -
  после своего коммита, пула или пуша коллеги. Набор текста не стоит ничего.
-->

- **Typing a commit name now says whether it has been used.** Under the field: "Name is free"
  or "This name is already used", the numbers of that series that are taken, and a button that
  takes the next free one.

  Type `Arena Update #2` when it already exists and it shows "already: 1, 2, 3" and offers
  `Arena Update #4`. Two identical `Arena Update #3` a week apart is something git will never
  mention - it just leaves a history nobody can navigate.

  **Numbering is found, not required.** The trailing digits are the number and everything
  before them is the series, so `Arena Update #4`, `Arena update 4`, `Arena Update No. 4` and
  `Arena-Update!4` all land together: the separator is punctuation, and punctuation is exactly
  what people are inconsistent about. Matching ignores case and punctuation for the same
  reason, and the suggestion keeps your own spelling.

  Names with no number are checked too, for an exact repeat. A neighbouring series never lends
  its numbers.

  The history is read once (up to 2000 names) and re-read when the refs move - after your own
  commit, a pull, or a teammate's push. Typing costs nothing.

## 0.20.4

<!-- short
- **Панель показывает последние промпты и во что они обошлись** - и у каждого коннектора наконец свой сброс недели.
-->

<!-- ru
- **Панель переделана.** Две главные цифры стоят рядом, подпись прямо над значением - взгляд
  берёт обе разом, а не бежит через всю строку за каждой. Ниже одной строкой разбивка: ответы,
  запись в кэш, перечитывание.

- **Видно последние три промпта и во что каждый обошёлся.** Рядом с текстом промпта - его
  токены и полоса. Промпты ранжируются друг относительно друга (крупнейший занимает всю
  полосу), а цвет показывает долю от недели: зелёный - мелочь, жёлтый - от 3%, красный - от
  10%. Сразу видно, какой запрос съел неделю.

- **Исправлен баг: у Codex время сброса было общим с Claude.** Настройка сохранялась, но всем
  коннекторам отправлялся один сброс - от Claude. Codex молча считал по чужому окну. Теперь у
  каждого своё, и это закреплено тестами в обе стороны.
-->

- **The panel is rebuilt.** The two headline figures sit side by side with the label directly
  above each, so both are read at once instead of the eye tracking across a wide row. A single
  line underneath breaks the week down: replies, cache writes, re-reads.

- **The last three prompts are listed with what each one cost.** Tokens and a bar beside the
  prompt text. Prompts are ranked against each other - the largest fills the bar - and the
  colour shows the share of the week: green for small, amber from 3%, red from 10%. It is
  immediately obvious which request ate the week.

- **Fixed: Codex shared Claude's weekly reset.** The setting was saved but a single reset -
  Claude's - was sent to every connector, so Codex silently measured against someone else's
  window. Each has its own now, covered by tests in both directions.

## 0.20.3

<!-- short
- **Расход считался в 2.7-4 раза больше реального** - одно сообщение считалось по нескольку раз. Исправлено.
-->

<!-- ru
- **Расход был завышен в 2.7-4 раза.** Claude Code пишет отдельную запись на каждый блок
  ответа - размышление, текст, каждый вызов инструмента - и в каждой лежит **одна и та же**
  `usage`: она описывает всё сообщение целиком, а не блок. Мы складывали их все.

  Замерено на двух реальных проектах: 3836 записей на 1202 сообщения (×3.99) и 10694 на 6500
  (×2.70). DemoGame за неделю: было 3.7M, стало **1.23M**. Теперь каждое сообщение считается
  один раз - по его id.

- **В панели появилась разбивка:** «из них N ответы · M запись в кэш». Это ответ на вопрос
  «почему Claude Code под сообщением пишет 2.7k, а неделя выросла заметно сильнее»: подпись под
  сообщением показывает примерно сам ответ, а основная часть стоимости - это контекст,
  записанный в кэш. Он тарифицируется, поэтому входит в сумму, но теперь видно, из чего она
  складывается.
-->

- **Spend was overcounted by 2.7-4x.** Claude Code writes one record per content block of a
  reply - the thinking, the text, each tool call - and every one of them repeats the **same**
  `usage` object: it describes the whole message, not the block. All of them were being summed.

  Measured on two real projects: 3836 records for 1202 messages (x3.99) and 10694 for 6500
  (x2.70). DemoGame's week went from 3.7M to **1.23M**. Each message is now counted once, by
  its id.

- **The panel now breaks the figure down:** "of which N replies · M written to cache". That
  answers why Claude Code's own per-message footer says 2.7k while the week moves by much more:
  the footer shows roughly the reply itself, while most of the cost is context written to the
  cache. Cache writes are billed, so they belong in the total - but now you can see the split.

## 0.20.2

<!-- short
- **У Codex свой значок, и отключение коннектора сразу убирает его счётчик** - значения при этом не теряются.
-->

<!-- ru
- **У Codex теперь свой значок** справа сверху - зелёный шестиугольник, рядом с оранжевой
  звездой Claude. Когда коннекторов несколько, значок это единственное, что реально читают в
  заголовке окна, поэтому каждый носит свой.

- **Отключение коннектора в настройках сразу убирает его счётчик, включение - возвращает.**
  Раньше счётчик оставался, потому что логи агента никуда не деваются и продолжали читаться -
  выглядело так, будто переключатель ничего не сделал. Теперь показываются только подключённые
  агенты. **Ничего не теряется:** цифры читаются из тех же логов заново, и при обратном
  включении возвращаются ровно те же значения.

- **Панель перестала называть чужим именем.** В окне Codex было написано «из логов самого
  Claude Code» - теперь каждый текст называет своего агента.
-->

- **Codex has its own mark** in the title bar now - a green hexagon beside Claude's orange
  burst. With more than one connector the icon is the only thing anyone actually reads up
  there, so each carries its own.

- **Disconnecting a connector in Settings removes its figure at once, and reconnecting brings
  it back.** It used to stay put: the agent's logs remain on disk and were still being read, so
  the switch looked like it had done nothing. Only connected agents are reported now. **Nothing
  is lost** - the counts are read from those same logs again, and reconnecting restores exactly
  the same figures.

- **The panel no longer uses the wrong name.** The Codex window said "from Claude Code's own
  logs"; every string now names its own agent.

## 0.20.1

<!-- short
- **Коннекторы переехали в настройки, а стартовый экран можно пропустить** - GitConnector работает и без координации.
-->

<!-- ru
- **Из Coordination убраны обе служебные строки.** «Claude Code integration» переехала в
  **Настройки > ИИ-коннекторы** - отдельной панелью, вместе с Codex (ChatGPT). Это установка
  на машину, а не настройка координации, и место ей рядом с остальными машинными
  переключателями.

- **«Warn outside this app» больше нет нигде.** Этот git-хук ставится сам, всем и молча -
  теперь без тоста при установке. Переключатель только приглашал выключить единственное, что
  ловит ошибку за пределами этого окна (в Fork или в терминале).

- **Стартовый экран можно пропустить.** GitConnector - полноценный git-клиент сам по себе, так
  что это приглашение, а не стена. Пропуск запоминается и больше не переспрашивает.

- **Без коннекторов вкладка Coordination выключается, но не исчезает.** Она видна, приглушена
  и объясняет причину при наведении; на клик - подсказка, что нужен коннектор. Пропавшая
  вкладка не оставила бы дороги назад. Подключил агента в настройках - включилась сразу.
-->

- **Both service rows are gone from Coordination.** "Claude Code integration" has moved to
  **Settings > AI connectors** - its own panel, alongside Codex (ChatGPT). It is a per-machine
  install rather than a coordination setting, and it belongs with the other machine-level
  switches.

- **"Warn outside this app" is no longer shown anywhere.** That git hook installs itself, for
  everyone, silently - now without a toast either. The toggle only invited people to switch off
  the one thing that catches the mistake outside this window, in Fork or the terminal.

- **The first-run screen can be skipped.** GitConnector is a working git client on its own, so
  this is a prompt and not a wall. The choice is remembered rather than re-asked every launch.

- **With no connector the Coordination tab switches off without disappearing.** It stays
  visible, greyed, explains itself on hover, and says what is needed if clicked. A tab that
  vanished would leave no way back to it. Connect an agent in Settings and it returns at once.

## 0.20.0

<!-- short
- **Два коннектора: Claude Code и Codex (ChatGPT)** - оба подключаются на старте и работают одновременно, у каждого свой счётчик расхода.
-->

<!-- ru
- **Теперь коннекторов два: Claude Code и Codex (ChatGPT), и они работают одновременно.**
  На стартовом экране больше нет одной кнопки «включить Claude» - есть список найденных на
  машине агентов, каждый подключается отдельно. Агент, который не установлен, показан
  приглушённым, а не спрятан: вопрос «а где ChatGPT?» имеет ответ прямо на экране.

  Это не косметика. Локи держатся **хуками**: агент без хуков правит файлы, не занимая их, и
  коллега об этом не узнаёт. Поэтому подключить надо каждого, кем пользуешься, и любой один
  снимает «шлагбаум» - остальные можно добавить позже там же.

- **У каждого коннектора свой счётчик расхода** в заголовке окна. Codex читается из его
  собственных логов `~/.codex/sessions/…/rollout-*.jsonl`. Арифметика у него другая, и это
  учтено: `cached_input_tokens` **входит** в `input_tokens` (иначе кэш считался бы дважды), а
  reasoning уже входит в output. Складываются пооборотные `last_token_usage`, а не бегущий
  итог рядом с ними - проверено на реальной сессии: сумма сходится с итогом до токена.

- **Отключение одного агента не ломает второго.** Движок общий, поэтому он удаляется только
  когда отключён последний. Свои хуки и настройки в конфиге агента не трогаются, файл
  бэкапится перед первой правкой.

- Первый проход по логам Codex - 83 мс: принадлежность определяется по дешёвому чтению
  заголовка сессии, и целиком читаются только сессии этого репозитория (было 1.2 с).
-->

- **There are two connectors now - Claude Code and Codex (ChatGPT) - and they run at the same
  time.** The start screen no longer has a single "enable Claude" button: it lists the agents
  found on this machine, each connected on its own. An agent that is not installed is shown
  greyed rather than hidden, so "where is ChatGPT?" has an answer on screen.

  This is not cosmetic. Locks are enforced by the **hooks**: an agent without them edits files
  without claiming them, and teammates get no warning. So connect each one you actually use.
  Any single one lifts the gate; the rest can be added later from the same screen.

- **Each connector has its own spend figure** in the title bar. Codex is read from its own
  `~/.codex/sessions/…/rollout-*.jsonl`. Its arithmetic differs and that is handled:
  `cached_input_tokens` is **included** in `input_tokens` (counting both would charge the cache
  twice), and reasoning tokens are already part of output. The per-turn `last_token_usage` is
  summed rather than the running total beside it - verified against a real session, where the
  sum matches the final total exactly.

- **Disconnecting one agent does not break the other.** The engine is shared, so it is removed
  only when the last agent lets go of it. Your own hooks and settings in the agent's config are
  left alone, and the file is backed up before it is first touched.

- The first pass over Codex logs is 83 ms: ownership is decided by a cheap header read, and
  only this repository's sessions are read through (it was 1.2 s).

## 0.19.10

<!-- short
- **Панель Claude находит чаты, запущенные из подпапок проекта** - и больше не исчезает молча, когда данных нет.
-->

<!-- ru
- **Панель Claude не находила чаты, если Claude Code запускали из подпапки проекта.** Он
  заводит отдельную папку под каждый каталог, из которого его стартовали (живой пример на
  диске: `D--UnityWork-VampireLike-Assets--Project-...-UIEffects`), а искалось только точное
  совпадение с корнем репозитория. Теперь принадлежность определяется по полю `cwd` внутри
  самого транскрипта: сессии из **любой подпапки** проекта засчитываются, а чужой проект с
  похожим именем - нет.

- **Сравнение путей стало регистронезависимым.** На Windows один и тот же репозиторий на
  разных машинах пишется по-разному, и из-за этого расход мог не находиться.

- **Плашка больше не исчезает молча.** Если Claude Code установлен, но чатов по этому
  репозиторию нет, чип остаётся - приглушённым, с прочерком. По нажатию панель объясняет
  причину и показывает, в какой папке искали. Раньше отсутствие плашки было не отличить от
  поломки - именно так это и выглядело у коллеги.
-->

- **The Claude panel missed chats started from a subfolder of the project.** Claude Code files
  each session under the directory it was launched in (a real example on disk:
  `D--UnityWork-VampireLike-Assets--Project-...-UIEffects`), while only an exact match on the
  repository root was searched. Ownership is now decided by the `cwd` recorded inside the
  transcript itself: sessions started **anywhere inside** the project count, and a different
  project with a similar name does not.

- **Path comparison is now case-insensitive.** On Windows the same repository is spelled
  differently on different machines, which could hide the spend entirely.

- **The chip no longer vanishes silently.** When Claude Code is installed but has no chats for
  this repository, the chip stays - greyed, showing a dash - and clicking it explains why and
  names the folder that was searched. An absent chip was indistinguishable from a broken
  feature, which is exactly how it looked to a teammate.

## 0.19.9

<!-- short
- **The usage meter shows real tokens only - no hand-set percentage** - and the finished origin-move control is gone from Coordination.
-->

<!-- ru
- **Счётчик расхода больше не просит ничего вводить.** Поле «Claude Code за неделю» (ручная
  калибровка процента) убрано целиком: лимит тарифа локально не прочитать, а выдуманный
  процент только путал. Теперь показываются **настоящие токены** - за неделю и за 5 часов по
  этому репозиторию, плюс кэш отдельной строкой. Регулируется только день сброса недели.

- **Из Coordination убрана кнопка объявления/отмены переезда origin.** Команда уже перешла на
  новый репозиторий, так что объявлять и отменять нечего. Плашка для переподключения у тех,
  кто ещё не переехал, остаётся.
-->

- **The usage meter no longer asks you to enter anything.** The "Claude Code shows weekly"
  field (the manual percentage calibration) is gone entirely: the plan limit is not readable
  locally, and a made-up percentage only confused. It now shows **real tokens** - this week
  and the last five hours for this repository, with cache re-reads on their own line. Only the
  weekly-reset day stays adjustable.

- **The origin-move announce/withdraw control is removed from Coordination.** The team has
  already moved to the new repository, so there is nothing left to announce or retract. The
  reconnect banner for anyone not yet moved over stays.

## 0.19.8

<!-- short
- **The usage meter now counts only the repository you are in** - not other projects - and the plan % is calibrated once, not nudged.
-->

<!-- ru
- **Счётчик теперь считает только тот репозиторий, что открыт** - чаты Claude Code других
  проектов больше не подмешиваются ни в токены, ни в процент. И токены, и % лимита - строго
  по этому проекту.

- **Процент лимита калибруется один раз, а не двигается каждый раз.** Стрелки «плохо
  работали», потому что на каждый клик перерисовывалась вся панель. Теперь `−`/`+` меняют
  только число, а пересчёт - по кнопке OK. После этого стоит галочка «Лимит откалиброван» и
  ссылка «изменить»; трогать больше ничего не надо, пока не сменишь тариф.

- **Панель переразбита.** Сверху - расход этого репозитория (крупные токены + % от недельного
  лимита, если откалибровано), ниже - последние 5 часов, отдельной строкой кэш, затем разовая
  настройка (день сброса + калибровка). До калибровки процент не выдумывается - показывается
  подсказка, а кольцо в заголовке нейтральное.

- Знак Claude - рядом с цифрой. Вся эта часть - список коннекторов: добавить второй
  (например, ChatGPT) - это одна запись, без переделки интерфейса.
-->

- **The usage meter now counts only the repository you have open** - other projects' Claude
  Code chats are no longer folded in, neither into the tokens nor the percentage. Both the
  tokens and the % of limit are this project alone.

- **The plan % is calibrated once, not nudged every time.** The arrows "felt broken" because
  each click re-rendered the whole panel; now `−`/`+` only change the number and OK commits
  it. After that it shows "Plan limit calibrated" with a "change" link - nothing to touch
  again until your plan changes.

- **The panel is reorganised.** This repository's spend on top (big token figure + % of the
  weekly limit once calibrated), then the last 5 hours, cache on its own line, then a
  one-time setup (reset day + calibration). Before calibration no percentage is invented - a
  prompt is shown instead, and the title-bar ring stays neutral.

- Claude's mark sits by the figure, and the area is a connector list: a second one - ChatGPT,
  say - is a single entry, with no interface changes.

## 0.19.7

<!-- short
- **The usage panel's percentage is easier to set, and its text no longer runs off the edge.**
-->

<!-- ru
- **Процент в панели расхода теперь удобно поднимать,** а подсказка не уезжает за край.

  Родные стрелочки у числового поля - две половинки высотой пикселей в шесть - заменены на
  свои кнопки `−` и `+` нормального размера: один клик двигает на 1 и сразу пересчитывает
  потолок. Поле открывается на том проценте, который приложение считает сейчас, так что задача
  - подогнать под Claude Code, а не придумать с нуля.

  Сама панель больше не вылезает: высота ограничена окном со скроллом, длинный текст переносится,
  а подсказка стала на одно предложение короче.
-->

- **The usage panel's percentage is easier to set, and its text stays inside the panel.**

  The native number arrows - two half-height slivers about six pixels tall - are replaced with
  real `−` and `+` buttons: one click moves by one and re-derives the ceiling at once. The
  field opens on the percentage the app currently believes, so the task is to match Claude
  Code, not to invent a figure.

  The panel no longer spills past the window: its height is capped to the viewport with a
  scroll, long text wraps, and the note is a sentence shorter.

## 0.19.6

<!-- short
- **The usage meter was measuring the wrong thing.** Fixed, and it now calibrates against the real figure.
-->

<!-- ru
- **Счётчик расхода считал не то.** Он показывал десятки миллионов там, где сам Claude Code
  показывает 1%. Три причины, все исправлены:

  1. **Окно было скользящим.** Недельный лимит сбрасывается в конкретный день и час («Resets
     Wed 5:59 PM»), и всё, что было до этой границы, уже прощено. «Последние 7 дней»
     продолжали это считать. Замерено на этой машине: 120M скользящим окном против **6.6M с
     реального сброса**. Теперь окно - от сброса; день и время задаются в панели.
  2. **Считался только открытый репозиторий.** Лимит один на аккаунт, а не на проект. Теперь
     суммируются все проекты машины, а доля открытого репозитория показана отдельной строкой.
  3. **Потолок был выдуман.** Вместо этого - **калибровка**: выставляете день сброса как в
     Claude Code и вписываете процент, который он показывает; потолок считается из того, что
     реально измерено с этого сброса. Калибровать лучше на 10% и выше - на 1% одно только
     округление даёт разброс втрое.

- **Плашка больше не исчезает на нуле.** Она пряталась, когда расход равен нулю, - то есть
  ровно после недельного сброса, когда 0% и есть правильный ответ. Именно поэтому её не видел
  коллега. Теперь она скрыта только если коннектора на машине нет вообще.

- **Рядом с числом - знак Claude,** и вся эта часть переписана как **список коннекторов**:
  IPC отдаёт список, интерфейс рисует список, настройки лежат по id коннектора. Добавить
  второй (например, ChatGPT) - это одна запись в `connectors.js` и одна функция чтения,
  без правок интерфейса.

- Первый проход стал **90 мс вместо 2.5 с**: транскрипты дописываются в конец, поэтому файл
  читается с конца назад ровно до границы периода, а не целиком (121 МБ на проект).
-->

- **The usage meter was measuring the wrong thing.** It read tens of millions where Claude
  Code itself reports 1%. Three causes, all fixed:

  1. **The window was rolling.** The weekly allowance resets at a fixed weekday and time
     ("Resets Wed 5:59 PM"), and everything before that boundary has been forgiven. "Last 7
     days" kept counting it. Measured on this machine: 120M rolling against **6.6M since the
     real reset**. The window now starts at the reset; the day and time are set in the panel.
  2. **Only the open repository was counted.** The allowance is one pool per account, not per
     project. All projects on the machine are now summed, with the open repository's share
     broken out beside it.
  3. **The ceiling was invented.** Instead there is **calibration**: set the reset to what
     Claude Code shows, type the percentage it reports, and the ceiling is derived from what
     was actually measured since that reset. Calibrate at 10% or more - at 1% the rounding
     alone is a threefold spread.

- **The chip no longer disappears at zero.** It hid itself when spend was zero - which is
  exactly the state right after a weekly reset, when 0% is the correct answer. That is why a
  teammate could not see it at all. It now hides only when the connector is absent entirely.

- **Claude's mark sits beside the figure**, and this whole area is now a **list of
  connectors**: the IPC returns a list, the interface draws the list, settings are keyed by
  connector id. Adding a second one - ChatGPT, say - is an entry in `connectors.js` and one
  read function, with no interface changes.

- The first pass is **90 ms instead of 2.5 s**: transcripts are append-only, so each file is
  read backwards from the end only as far as the period boundary, rather than whole (121 MB
  for one project).

## 0.19.5

<!-- short
- **The Claude budget moved to the title bar and got a meter** - green, amber, red against a ceiling you set.
-->

<!-- ru
- **Расход Claude переехал из Coordination в заголовок окна и стал шкалой.**

  Слева от кнопок окна - кольцо и «72% · 72.0M / 100.0M». Цвет несёт смысл сам: зелёный пока
  есть запас, жёлтый с 65%, красный с 90%. Это бюджет, а не факт о файле - его смысл в том,
  чтобы заметить на 80%, а это работает только если он и так на экране.

  По клику - разбор: полоса за 7 дней, полоса за 5 часов (она рисуется от того же потолка,
  чтобы их можно было сравнивать глазом), перечитывания кэша отдельной строкой и поле
  **потолка**.

  **Потолок задаёте вы, и по умолчанию 100M.** Лимит тарифа не публикуется в токенах - он
  выражен в часах работы и сообщениях - и на машине нигде не записан, так что приложение его
  не знает и знать не может. Поэтому знаменатель ваш: это ваша оценка, показанная обратно
  вам, а не цифра, которую приложение выдумало и подало как факт. Так и написано под полем.

  Считается только своя машина - у транскриптов коллеги нет способа сюда попасть.
-->

- **The Claude budget moved out of Coordination into the title bar, and became a meter.**

  A ring and "72% · 72.0M / 100.0M" sit left of the window buttons. The colour carries the
  message on its own: green while there is room, amber from 65%, red from 90%. This is a
  budget, not a fact about a file - the point of it is noticing at 80%, and that only happens
  if it is already on screen.

  Click it for the breakdown: a bar for 7 days, a bar for the last 5 hours (drawn against the
  same ceiling so the two can be compared by eye), cache re-reads on their own line, and the
  **ceiling** as a field.

  **The ceiling is yours, and defaults to 100M.** The plan allowance is not published as a
  token count - it is expressed in usage hours and messages - and nothing records it on this
  machine, so the app does not know it and cannot. The denominator is therefore yours: your
  estimate shown back to you, not a number the app invented and dressed up as fact. The note
  under the field says exactly that.

  Still this machine only - a teammate's transcripts have no route here.

## 0.19.4

<!-- short
- **Coordination shows what Claude has spent on this project** - real tokens from its own transcripts, no invented limits.
-->

<!-- ru
- **В Coordination, рядом с занятыми файлами, видно расход Claude на этом проекте:** за
  последние 5 часов и за 7 дней.

  Считается по транскриптам самого Claude Code (`~/.claude/projects/…`) - это настоящие
  цифры, не оценка. В заголовке только **новые** токены: вход, выход и запись кэша.
  Перечитывания кэша вынесены отдельно и намеренно: на этом проекте их 1.7 млрд против 42 млн
  новых - если сложить, получится цифра, которая выглядит катастрофой и ни на один вопрос не
  отвечает.

  **Процентов от лимита здесь нет, и это осознанно.** Ни недельный, ни пятичасовой лимит
  аккаунта нигде локально не записан - я проверял. Значит процент можно было бы построить
  только на выдуманном знаменателе, а под такую цифру начинают планировать работу.

  Показывается только **свой** расход: транскрипты коллеги лежат у него на диске, отсюда их
  не видно. В подсказке так и написано, чтобы это не выглядело как «у коллеги нолик».

  Файлы транскриптов большие (121 МБ на проект, до 32 МБ на сессию), поэтому целиком они не
  перечитываются: они дописываются в конец, и читается только дописанное. Первый проход - 200
  мс, дальше 0.
-->

- **Coordination shows what Claude has spent on this project**, beside the files it has been
  editing: the last five hours and the last seven days.

  Counted from Claude Code's own transcripts (`~/.claude/projects/…`) - real numbers, not an
  estimate. The headline is **new** tokens only: input, output and cache writes. Cache
  re-reads are kept separate on purpose: on this project they are 1.7 billion against 42
  million new, and adding them in produces a figure that looks like a catastrophe and answers
  nothing.

  **There is no percentage of any limit, deliberately.** Neither the weekly nor the five-hour
  allowance is recorded locally - I looked. A percentage would need a denominator invented
  here, and that is a number people plan around.

  Only **your own** spend is shown: a teammate's transcripts are on their disk. The tooltip
  says so, rather than letting it read as "they used nothing".

  Transcripts are large (121 MB for one project, 32 MB in a session), so they are never
  re-read whole - they are append-only, and only what was appended is read. First pass 200 ms,
  after that nothing.

## 0.19.3

<!-- short
- **A teammate's change is shown side by side** - before beside after - and an oversized one is refused with its size.
-->

<!-- ru
- **Изменение коллеги показывается сплитом: слева было, справа стало,** строка напротив
  строки. Читать чужую правку - другая задача, чем свою: в своей вы и так помните, что было,
  а в чужой нет, и по unified-диффу приходится восстанавливать «до» в голове. Рядом - вопрос
  «их правка вообще близко к моей?» решается взглядом. Пропуски между кусками помечены, чтобы
  было видно: это не весь файл.

- **К этой панели применяются те же правила больших текстов**, что и везде: если дифф больше
  400 КБ, он не рисуется - вместо него размер и объяснение. В файле такого размера правка -
  это в основном встроенные данные, а не строки, которые кто-то писал.
-->

- **A teammate's change is shown side by side** - what the file was on the left, what they
  have made of it on the right, line against line. Reading someone else's change is a
  different job from reading your own: in your own you remember what was there, in theirs you
  do not, and a unified diff makes you rebuild the before-state in your head. Gaps between
  hunks are marked, so it stays obvious this is not the whole file.

- **The same large-text rules apply here as everywhere else**: past 400 KB of diff it is not
  drawn, and the size is given instead. In a file that big the change is mostly embedded
  data, not lines anybody wrote.

## 0.19.2

<!-- short
- **"away" explains itself on hover**, and a file somebody else holds can be opened to read their change.
-->

<!-- ru
- **Пометка «away» теперь объясняет себя при наведении.** Слово само по себе не говорило
  ничего. В подсказке: их приложение давно не выходило на связь (и когда именно в последний
  раз), это говорит только о молчании их машины - замок в силе и файл по-прежнему за ними.
  По этому и решают: подождать, написать им или снять принудительно. У «stale» подсказка
  своя: замок истёк, и снимать его здесь безопасно.

- **Файл, занятый коллегой, можно открыть и прочитать его изменения.** Клик по строке в
  «Locked by others» показывает их правку в отдельной панели. Замок говорит, что файл занят,
  но не говорит, рядом ли их изменение с тем местом, которое нужно вам - а это и есть
  единственное, что решает между «подожду», «напишу» и «займусь другим».

  Читается, когда их работа уже где-то на сервере и эта копия её забрала. Если работа пока
  только у них на диске, так и написано - вместо пустой панели, которая выглядит как поломка.
-->

- **The "away" marker explains itself on hover.** The word alone said nothing. The tooltip
  now does: their app has not checked in for a while (and when it last did), which only means
  their machine is quiet - the claim stands and the file is still theirs. That is what you
  decide on: wait, ask them, or force-unlock. "stale" has its own note: the claim has expired
  and clearing it here is safe.

- **A file somebody else holds can be opened to read their change.** Clicking a row in Locked
  by others shows their diff in a panel. A claim says a file is busy; it does not say whether
  their change is anywhere near the part you wanted, which is the only thing that decides
  between waiting, asking, and working elsewhere.

  Readable once their work is on the server and this clone has fetched it. Work still only on
  their disk is genuinely unavailable, and it says so instead of showing an empty pane.

## 0.19.1

<!-- short
- **The app now says when the server refuses your locks** instead of failing in silence.
-->

<!-- ru
- **Приложение больше не молчит, когда сервер отказывается принимать ваши замки.**

  Найдено на живом проекте: после переезда origin на новом репозитории ветка
  `claude-connector` оказалась защищённой, а GitLab запрещает force-push в защищённую ветку.
  Реестр - это один перекатываемый коммит, он всегда идёт force-push'ем, поэтому **каждая**
  публикация замков отклонялась. Двое суток. Молча.

  Снаружи это выглядело так: коллега работает весь день, а в команде числится «активен 3 дня
  назад»; его замков не видно; «Sync locks» не помогает. Экран при этом выглядит как
  работающая координация - и ей продолжают верить.

  Теперь такой отказ выводится заметно и с готовым решением: снять защиту с ветки
  `claude-connector` (GitLab: Settings → Repository → Protected branches) или разрешить для
  неё force push. Сообщение показывается один раз за запуск на репозиторий - предупреждение
  каждые восемь секунд просто учатся закрывать.
-->

- **The app says when the server refuses your locks**, instead of failing in silence.

  Found on a live project: after origin moved, the coordination branch on the new repository
  was protected, and GitLab denies a force push to a protected branch. The registry is a
  single rolling commit that can only be force-pushed, so **every** publish was rejected. For
  two days. Silently.

  What that looked like from outside: a teammate working all day showing as "active 3 days
  ago", his locks nowhere to be seen, and "Sync locks" changing nothing - over a screen that
  still looked like a working coordination tool.

  The refusal is now surfaced with the fix in it: unprotect the `claude-connector` branch
  (GitLab: Settings → Repository → Protected branches), or allow force push on it. Said once
  per repository per run - a warning repeated every eight seconds is one people learn to
  dismiss.

## 0.19.0

<!-- short
- **Confirmations are drawn on top of the window that asked them**, not behind it.
- **The audio preview no longer sits under its own speed menu.**
- **A committed file no longer leaves its preview on screen.**
-->

<!-- ru
- **Подтверждение рисуется поверх окна, которое его задало.** Установка сборки
  спрашивается из «Других сборок» внутри Настроек, а окно вопроса стояло на том же слое,
  что и Настройки - и проигрывало тому, что идёт позже в разметке. Вопрос оказывался за
  окном, которое его задало. Теперь подтверждение выше любого другого окна: оно всегда
  чей-то вопрос, и отвечать на него вслепую нельзя.

- **Меню скорости у аудио больше не перекрывается интерфейсом.** Плеер стоял вплотную к
  верху панели, и нативное меню скорости открывалось прямо в заголовок окна и кнопки.
  Теперь плеер по центру панели - меню открывается в её пределах.

- **Превью закоммиченного файла больше не залипает.** Если выбрать файл, а потом
  закоммитить (или отменить) его изменения, он уходит из всех списков - но рабочая копия
  цела на диске, и превью продолжало его показывать рядом с «Нет локальных изменений».
  Теперь при уходе файла из всех списков панель очищается.
-->

- **A confirmation is drawn on top of the window that asked it.** Installing a build is
  asked from Other builds inside Settings, and the question sat on the same layer as
  Settings - so it lost to whichever came later in the markup and ended up behind the window
  that asked it. A confirmation now outranks every other dialog: it is always something
  else's question, and it cannot be answered blind.

- **The audio speed menu is no longer covered by the interface.** The player sat against the
  top of the pane, and its native playback-speed menu opened straight into the window's title
  bar and buttons. It is centred in the pane now, so the menu has room to open.

- **A committed file's preview no longer lingers.** Select a file, then commit (or discard)
  its change, and it leaves every list - but its working copy is unchanged and still on disk,
  so the preview kept drawing it beside "No local changes". A file that leaves every list now
  clears the pane.

## 0.18.7

<!-- short
- **Stashing a locked file no longer leaves the row without its lock badge** - it syncs the locks at once.
-->

<!-- ru
- **После отправки изменения в стеш строка файла больше не остаётся без бейджа замка.**
  Стеш уводит работу туда, где обычная проверка «этот файл ещё редактируют?» её не видит:
  на диске возвращается общая версия, а изменение живёт в стеше. Состояние замка из такого
  рабочего дерева не вычитывается - его нужно пересобрать. Раньше это ждало следующего
  тика опроса, и несколько секунд файл выглядел незанятым - ровно тот момент, когда коллега
  смотрит и решает, что файл свободен. Кнопка «Sync locks» это чинила руками; теперь стеш
  делает это сам.
-->

- **Stashing a locked file no longer leaves its row without a lock badge.** A stash moves the
  work somewhere the ordinary "is this file still being edited?" reading cannot see: the
  shared version goes back on disk while the change lives on in the stash. The claim has to
  be re-derived rather than inferred from a working tree that now looks untouched. That used
  to wait for the next poll, so for a few seconds the file looked unlocked - which is exactly
  the moment someone else looks and decides it is free. "Sync locks" fixed it by hand; the
  stash does it for you now.

## 0.18.6

<!-- short
- **Confirmations look like the app now**, not like a Windows message box - and the destructive button is red.
-->

<!-- ru
- **Все подтверждения теперь в стиле приложения**, а не системные окна Windows. Раньше на
  вопрос о ваших же файлах отвечало окно другой программы: другой шрифт, другой порядок
  кнопок и заголовок «gitconnector-desktop». Оно ещё и подвешивало интерфейс, пока вы не
  ответите.

  Кнопка подтверждения красная, когда ответ что-то уничтожает - отмена изменений, удаление
  стеша, удаление ветки локально или на сервере, снятие чужого замка: «Удалить» и «Отмена»
  рядом одинаково серыми - это ровно то, как нажимают не ту. Фокус стоит на безопасной
  кнопке, поэтому Enter никогда не является разрушительным ответом, а Esc и ✕ отказываются:
  вопрос, который закрыли, - не вопрос, на который согласились.
-->

- **Confirmations are the app's own window now**, not a Windows message box. A question about
  your files used to be asked by another program: another font, another button order, and a
  title bar reading "gitconnector-desktop". It also froze the interface until answered.

  The confirming button is red when the answer destroys something - discarding changes,
  dropping a stash, deleting a branch locally or on the server, force-unlocking someone
  else's file. "Delete" and "Cancel" side by side in identical grey is how the wrong one gets
  clicked. Focus starts on the safe button, so Enter is never the destructive answer, and
  Escape or ✕ decline.

## 0.18.5

<!-- short
- **Pull no longer fails with "unrelated histories"** - the background sync was hijacking it. Measured on a real repository.
-->

<!-- ru
- **Pull больше не падает с «refusing to merge unrelated histories».** Это была наша вина, а
  не состояние вашего репозитория.

  `git pull` сливает ПЕРВУЮ запись в файле `.git/FETCH_HEAD`, а фоновая синхронизация замков
  писала туда свою ветку координации - orphan-ветку, у которой по определению нет общей
  истории ни с чем. Прочитано прямо из живого репозитория во время жалобы:

      6c8080c1  branch 'claude-connector' ...
      152ddd99  branch 'dev' ...

  Ветка координации первой, и ни одна не помечена «не для слияния». При этом локальная ветка
  была обычным fast-forward позади origin - то есть каждый неудавшийся pull был этим файлом,
  записанным нами за восемь секунд до нажатия кнопки. Отсюда и «возникает очень часто»: это
  гонка с опросом, а не поломка репозитория.

  Теперь фоновая синхронизация вообще не трогает `FETCH_HEAD` - ей нужны только
  remote-ветки, а этот файл она никогда не читала.
-->

- **Pull no longer fails with "refusing to merge unrelated histories".** That was ours, not
  the state of your repository.

  `git pull` merges the FIRST entry in `.git/FETCH_HEAD`, and the background lock sync was
  writing the coordination branch into it - an orphan branch, which by definition shares no
  history with anything. Read straight out of a live repository mid-complaint:

      6c8080c1  branch 'claude-connector' ...
      152ddd99  branch 'dev' ...

  The registry first, neither marked not-for-merge. The branch itself was a clean
  fast-forward behind origin - so every failed pull was this file, written by us eight
  seconds before the button was pressed. Hence "it happens all the time": a race with a
  poll, not a broken repository.

  The background sync no longer touches `FETCH_HEAD` at all. It only ever wanted the
  remote-tracking refs, and it never read that file.

## 0.18.4

<!-- short
- **The log and the git console can be copied now** - select the text, or right-click a line.
-->

<!-- ru
- **Из журнала и git-консоли теперь можно копировать.** Выделяйте текст мышью, или правый
  клик по строке журнала - «Скопировать сообщение» / «Скопировать весь журнал». Выделение в
  приложении запрещено намеренно, чтобы оно не ощущалось веб-страницей, но эти две панели
  существуют ровно для того, чтобы их читать: ошибку git пересылают коллеге, а не
  перепечатывают руками.

- Удаление ветки, которую сервер держит как ветку по умолчанию, теперь объясняется одной
  фразой вместо сырого вывода push - и подсказывает, где это поменять.
-->

- **The log and the git console can be copied.** Select the text, or right-click a logged line
  for "Copy this message" / "Copy the whole log". Selection is switched off across the app on
  purpose, so it does not feel like a web page - but these two panels exist to be read: a git
  error is something you paste to a teammate, not something you retype.

- Deleting a branch the server keeps as its default is explained in one sentence instead of
  the raw push output, and says where to change it.

## 0.18.3

<!-- short
- **Ctrl+F now works on a Russian keyboard** - it was checking the letter the key types, not the key.
- **The app no longer lingers in Task Manager** after it is closed - which is what broke updates.
- **An update is no longer refused** because one old file was busy for a moment.
- **Settings no longer draws its two columns over each other.**
- **Staging an asset takes its .meta with it**, and big audio files stage without the wait.
-->

<!-- ru
- **Ctrl+F в списке коммитов заработал на русской раскладке.** Проверялась буква, которую
  клавиша ПЕЧАТАЕТ, а на русской раскладке та же клавиша печатает «а» - то есть поиск ждал
  того, чего эта раскладка выдать не может, и открывался только в латинице. Теперь читается
  физическая клавиша, раскладка больше ни при чём.

- **Приложение больше не остаётся в диспетчере задач после закрытия.** Все git-вызовы в
  координационных потоках синхронные, а прервать поток внутри синхронного кода нельзя -
  fetch к неотвечающему серверу (упавший VPN, заблокированный хост) держал его весь таймаут,
  и Electron не мог выйти. Окно и трей исчезали, процесс оставался. Теперь у завершения есть
  предел: аккуратному пути даётся момент, дальше процесс уходит сам. Ждать было нечего -
  реестр это git-ветка, а прерванный fetch и так случался при обновлении.

- **Обновление больше не отменяется из-за одного занятого файла.** Именно тот зависший
  процесс и держал файлы, из-за чего появлялось «Не удалось удалить старые файлы приложения».
  Вдобавок Windows держит образ ещё момент после выхода, а антивирус потом читает 75 МБ
  свежезакрытых файлов - и штатный деинсталлятор прерывал ВСЁ обновление из-за одного такого.
  Теперь около десяти секунд повторов, а остаток отдаётся Windows на удаление при следующей
  перезагрузке.

- **Настройки больше не рисуют две колонки друг на друге.** Колонки сжимались до 186px, а
  переключателю размера текста нужно 247 - он и залезал на соседнюю. Теперь колонок столько,
  сколько реально помещается, окно настроек шире, а на узком окне всё встаёт в одну колонку.

- **При переносе ассета в Stage его `.meta` едет следом.** Unity пишет `.meta` рядом с каждым
  ассетом, и коммит со спрайтом, но без его `.meta` - это то, что придётся чинить следующему.
  Обратно НЕ работает: Unstage - это когда вы что-то вынимаете обратно, часто именно чтобы
  разделить коммит, и услужливая рука, вытаскивающая `.meta` следом, отменяла бы ваше решение,
  а не выполняла его.

- **Большие аудиофайлы больше не тормозят при Stage/Unstage.** У `.wav` есть превью, и после
  каждого переноса файл перечитывался целиком и кодировался в base64 - для 46 МБ это 286 мс
  впустую (плюс строка на треть больше через границу процессов), причём дважды на один клик.
  Перенос файла не меняет в нём ни байта, поэтому теперь сначала задаётся дешёвый вопрос
  «файл вообще менялся?» - это `stat`, 0 мс. Изменившийся файл по-прежнему перерисуется.

- Галочка «Запускать при старте системы» теперь перечитывается у Windows после установки:
  галочка при незарегистрированном автозапуске хуже, чем отсутствие настройки.
-->

- **Ctrl+F in the commit list now works on a Russian keyboard.** It tested the letter the key
  TYPES, and on that layout the same key types "а" - so the search was waiting for something
  the layout cannot produce, and opened only for whoever happened to be in Latin. It reads the
  physical key now, and the layout no longer matters.

- **The app no longer lingers in Task Manager after it is closed.** Every git call in the
  coordination threads is synchronous, and a thread inside synchronous code cannot be
  interrupted - a fetch against a remote that is not answering (a dropped VPN, a blocked host)
  held it for the whole timeout and Electron could not exit. The window and the tray icon
  went; the process stayed. Shutdown has a deadline now: the tidy path gets a moment, then the
  process ends on its own terms. Nothing was worth waiting for - the registry is a git branch,
  and an interrupted fetch is what an update already produced.

- **An update is no longer refused because one old file was busy.** That lingering process was
  itself holding the files, which is where "Cannot delete old application files" came from.
  On top of that Windows keeps an image mapped for a moment after exit and an antivirus then
  reads 75 MB of freshly closed binaries - and the stock uninstaller aborted the WHOLE update
  over a single one. It retries for about ten seconds now, and hands anything still held to
  Windows to remove at the next restart.

- **Settings no longer draws its two columns over each other.** The columns were shrinking to
  186px while the text-size control needs 247, so it hung into its neighbour. There are as
  many columns as actually fit now, the dialog is wider, and a narrow window puts everything
  in one column.

- **Staging an asset takes its .meta with it.** Unity writes a .meta beside every asset, and a
  commit with the sprite but not its .meta is one the next person has to fix. It does NOT work
  the other way: unstaging is where you take something back out, often precisely to split a
  commit, and a helpful hand pulling the .meta out with it would be undoing a decision rather
  than following one.

- **Large audio files no longer drag on Stage and Unstage.** A .wav has a preview, and every
  move re-read the whole file and re-encoded it - 286 ms of nothing for a 46 MB sound, plus a
  string a third larger again across the process boundary, twice per click. Staging changes
  no byte of a file, so the cheap question is asked first: has it changed at all? That is a
  stat, and it costs nothing. A file that really did change still repaints.

- The launch-at-login setting is read back from Windows after it is applied: a tick in
  Settings while nothing is registered is worse than no setting at all.

## 0.18.2

<!-- short
- **Ctrl+F searches the whole commit history** - highlights matches and near matches, does not filter.
- **Launch opens last time's repo**, so a lock made while the app was closed shows up on its own.
- **Settings no longer runs off its right edge**, and the Coordination icon is a drawn glyph.
- **Clearer update errors** for a VPN proxy or lost connection.
-->

<!-- ru
- **Ctrl+F ищет по всей истории коммитов.** Строка появляется поверх списка справа. Не
  фильтрует, а подсвечивает: ключевые слова золотым прямо в тексте, совпавшие коммиты
  подняты, остальные приглушены, счётчик и ↑↓ для перехода. Есть слой «похожие» (~) для
  полузабытого сообщения - подпоследовательность или слово с опечаткой; переключается.
  Ищет по теме, автору, e-mail и SHA.

- **При запуске открывается последний репозиторий.** Раньше приложение рисовало вкладки и
  ждало: активного репозитория не было, а фоновая синхронизация тянет реестр замков только
  для активного - поэтому замок, сделанный коллегой пока приложение было закрыто, не
  появлялся, пока не кликнешь репозиторий вручную. Теперь последний открытый репозиторий
  открывается сам, синхронизация идёт сразу, и чужой замок виден с первого обновления.
  Работает и из трея.

- **Настройки больше не уезжают за правый край.** Двухколоночная сетка не сжималась, и на
  русском (он длиннее) правая колонка вылезала за окно.

- **Иконка вкладки Coordination** - теперь нарисованный значок, наследует цвет соседних и
  меняется с темой, а не цветная эмодзи-наклейка.

- **Понятнее ошибки обновления.** VPN через мёртвый системный прокси показывался как сырой
  `net::ERR_PROXY_CONNECTION_FAILED` со стектрейсом - теперь это одна фраза с указанием на
  настройки прокси. Потеря соединения тоже названа по-человечески.
-->

- **Ctrl+F searches the whole commit history.** A find bar floats over the list, top-right.
  It highlights rather than filters - keywords marked in gold in the text, matched commits
  lifted, the rest dimmed, with a count and up/down to step. A "similar" layer (~) catches
  the half-remembered message - a subsequence, or a word a typo away - and toggles off. It
  searches the subject, author, email and SHA.

- **Launch re-opens the repository you had open last.** The app used to paint the tabs and
  wait: nothing was the active repo, and the background sync only fetches the shared lock
  registry for the active one - so a lock a teammate made while the app was closed did not
  appear until you clicked a repo by hand. Now it opens on its own, syncs at once, and that
  lock is on screen within the first sync. Works from the tray too.

- **Settings no longer runs off its right edge.** The two-column grid would not shrink, so
  the wordier column - worse in Russian - pushed past the window and was clipped.

- **The Coordination tab icon** is a drawn glyph now: it takes the dimmed colour of the icons
  beside it and turns with the theme, instead of a coloured emoji sticker.

- **Clearer update errors.** A VPN routed through a dead system proxy showed a raw
  `net::ERR_PROXY_CONNECTION_FAILED` with a stack; it now reads as one sentence pointing at
  the proxy settings. A lost connection is named as one too.

## 0.18.1

<!-- short
- **The coordination branch is out of the commit history** - it was walked in through a stale remote HEAD.
- **The commit detail no longer paints over the console**
- **Git console and Log look like tabs now**, and Clear is hidden on the log tab.
- **Right-click a remote branch**: check out, copy, or delete it from the server.
- **Commit authors show their GitLab avatar**
-->

<!-- ru
- **Ветка координации больше не показывается в истории коммитов.** Обход `--all` берёт и
  `refs/remotes/*/HEAD`, а этот symref устаревает - и указывал прямо на `claude-connector`,
  затаскивая реестр в граф с чёрного хода. Теперь исключены и remote-HEAD, и локальная
  ветка с этим именем, а метка `origin/HEAD` не рисуется отдельным чипом («HEAD -> dev»
  остаётся - она говорит, на какой вы ветке).

- **Деталь коммита больше не наезжает на консоль.** При растянутой консоли панель детали
  держала свою минимальную высоту и рисовалась ниже собственных границ, поверх консоли.
  Теперь содержимое обрезается по границе вида - каждая панель внутри скроллится сама.

- **Git console и Log стали вкладками, а не двумя ссылками рядом с Clear и Hide.** Заодно
  убран дублирующийся заголовок, а **Clear скрыт на вкладке Log** - чистить там нечего.

- **Правый клик по серверной ветке:** checkout, скопировать имя и «Удалить с сервера…».
  Удаление спрашивает дважды, и второй вопрос называет репозиторий, из которого ветка
  исчезнет. Ветку координации удалить нельзя - на ней держатся замки всей команды.

- **У авторов коммитов появились аватарки из GitLab.** Буква-инициал рисуется сразу и
  всегда, картинка подменяет её в том же кружке. Нет сети или адрес без аватарки - остаётся
  буква. Картинки забираются в основном процессе, чтобы не ослаблять запрет на внешние
  изображения в интерфейсе.
-->

- **The coordination branch is out of the commit history.** The walk excluded it, but `--all`
  also takes `refs/remotes/*/HEAD`, and that symref goes stale - it pointed straight at
  `claude-connector` and walked the registry back in through the side door. Remote HEAD
  symrefs and a local branch of that name are excluded now, and `origin/HEAD` is no longer
  drawn as a chip of its own ("HEAD -> dev" stays: that one says which branch you are on).

- **The commit detail no longer paints over the console.** With the console dragged tall, the
  detail pane kept its minimum height and simply drew past its own bottom edge, over the
  panel below. Views clip their content now - every pane inside scrolls on its own.

- **Git console and Log read as tabs**, not as two more links beside Clear and Hide, and the
  panel stopped repeating the name of a tab next to it. **Clear is hidden on the log tab** -
  it empties the git console and has nothing to act on there.

- **Right-click a remote branch**: check it out, copy its name, or delete it from the server.
  That last one asks twice, and the second question names the repository it is about to
  vanish from. The coordination branch is refused - the team's claims live on it.

- **Commit authors show the avatar GitLab knows them by.** The initial is drawn first and
  always; a real picture replaces it in the same circle, so nothing moves when it lands. No
  network, or an address with no picture, simply keeps the letter. The images are fetched in
  the main process so the interface keeps its ban on loading anything external.

## 0.18.0

<!-- short
- **The repo owner can announce that origin moved** - everyone gets a banner and a one-click reconnect instead of a broken git.
- **An event log in the console** keeps the last 30 things that mattered.
- **Clearer Pull errors, and remote branches name their repository**
- **Pull no longer trips over a stale remote HEAD**
- **Log rows no longer overlap, and an update error is readable**
-->

<!-- ru
- **Владелец репозитория может заранее объявить, что origin переехал.** Coordination →
  «Сообщить о переезде origin…», пока СТАРЫЙ адрес ещё доступен - именно туда публикуются
  данные координации. Объявление расходится через тот же реестр, что и замки, и каждый
  вместо сломанного git видит плашку: старый адрес → новый, кто объявил, и кнопку
  «Переподключить origin». Старый remote сохраняется как origin-old, так что работа,
  отправленная только на старый адрес, не теряется.

  Честно про безопасность: реестр - это git-ветка без подписи, поэтому переподключение -
  ВСЕГДА ваш клик по показанному целиком URL, никогда не автоматически; объявление
  принимается только от записанного владельца; смена владельца - отдельное красное
  предупреждение. Плашку показывают сборки начиная с 0.18.0 - кто на более старой,
  уведомления не увидит, и диалог объявления об этом прямо говорит.

- **Журнал событий в консоли.** Рядом с «Консоль git» вкладка «Журнал»: последние 30
  важных сообщений - ошибки, слияния, обновления версии - без рутинных «запулено/запушено».
  Сохраняется между запусками.

- **Понятнее ошибки Pull.** Локальные изменения мешают слиянию - предложит отложить их в
  stash, сделать Pull и вернуть. Нет общей истории («unrelated histories») - объяснит, что
  репозиторий, скорее всего, пересоздали или он переехал, и НЕ будет сливать насильно.

- **Pull больше не спотыкается о протухший HEAD у remote.** `git pull <remote>` без имени
  ветки берёт `refs/remotes/<remote>/HEAD`, а этот локальный symref устаревает - и на
  репозитории, куда ветку координации запушили первой, он указывает прямо на неё. Pull
  пытался влить orphan-ветку в работу и падал с «no history in common», что выглядит как
  катастрофа, а на деле - кривой symref. Теперь ветка всегда называется явно (та, которую
  отслеживает текущая), а слить ветку координации в рабочую нельзя вообще. Заодно она
  никогда не может стать integration branch - иначе ни один замок не завершался бы.

- **Видно, к какому репозиторию относится ветка.** При наведении на серверную ветку -
  fetch-URL её remote; в диалоге создания ветки под стартовой точкой написан её репозиторий.
  После переезда origin это отличает origin от origin-old с одного взгляда.

- **Починен журнал: строки больше не наезжают друг на друга.** Строка уровня info получала
  класс, совпадавший с оформлением круглого значка «(!)», и превращалась в него - длинный
  URL вываливался наружу, а следующая запись рисовалась поверх.

- **Ошибка обновления больше не печатает веб-страницу.** Если сервер отклоняет запрос по
  стране или IP, теперь выводится одна понятная фраза, а не разметка страницы блокировки со
  всеми заголовками. Бета-сборки помечены красным и в списке «Что нового».

- Разные версии продолжают работать вместе - это проверено по всем сборкам, которые
  предлагаются: формат реестра, поля записей и сроки жизни замков совпадают, и сборка,
  не знающая про новую запись, не может её уничтожить.
-->

- **The repo owner can announce that origin moved, in advance.** Coordination → "Announce
  origin moved…", while the OLD address is still reachable - that is where the coordination
  data is published. It travels through the same registry the locks use, and each teammate
  sees a banner - old address → new, who announced it, a "Reconnect origin" button - instead
  of a broken git. The old remote is kept as origin-old, so work pushed only to the old
  address is not lost.

  Honestly about security: the registry is a git branch and carries no signature, so
  reconnecting is ALWAYS your explicit click on a URL shown in full, never automatic; an
  announcement is acted on only when the recorded owner made it; and a change of owner is a
  separate red notice. The banner exists from 0.18.0 onwards, so anyone on an older build is
  not told - and the announce dialog says so.

- **An event log in the console.** Next to "Git console" there is a "Log" tab: the last 30
  things worth remembering - errors, merges, version updates - without the routine
  pulled/pushed toasts. Kept across restarts.

- **Clearer Pull errors.** Local changes blocking the merge offer to stash them, pull, and
  bring them back. Branches with no shared history are explained - the repository was likely
  re-created or moved - and never force-merged.

- **Pull no longer trips over a stale remote HEAD.** `git pull <remote>` with no branch named
  falls back to `refs/remotes/<remote>/HEAD`, and that local symref goes stale - on a
  repository where the coordination branch was pushed first it points straight at it. Pull
  then tried to merge an orphan branch into your work and failed with "no history in common",
  which reads as a catastrophe and is really a bad symref. The branch is now always named
  (the one your branch tracks), and the coordination branch cannot be merged into work at
  all. It can no longer be picked as the integration branch either, which would have meant no
  claim ever finished.

- **You can see which repository a branch belongs to.** Hovering a remote branch shows its
  remote's fetch URL, and the New branch dialog names the repository its starting point is
  from. After an origin move that tells origin from origin-old at a glance.

- **Fixed: log rows painted over one another.** An info row carried a class that also styles
  the little round (!) badge, so the row became one: a long URL spilled out of it and the
  next entry was drawn on top.

- **Fixed: an update error printed a whole web page.** When the server refuses a request by
  country or IP, that refusal is now one readable sentence instead of the block page's markup
  and every header. Beta builds are also marked red in What's new.

- Versions still work together, checked across every build on offer: registry paths, record
  fields and lock lifetimes are identical, and a build that has never heard of a newer record
  cannot destroy it.

## 0.18.0-beta.3

<!-- short
- **Announcing a move now says who will not see it** - builds older than 0.18.0-beta.1 cannot show the banner.
- **Versions still work together**: checked across every build on offer, and now covered by a test.
-->

<!-- ru
- **При объявлении переезда теперь честно сказано, кто его НЕ увидит.** Плашку показывают
  только сборки начиная с 0.18.0-beta.1 - в более старых этой механики просто нет. Владелец
  единственный, кто может предупредить таких людей напрямую, поэтому диалог об этом и говорит.

- **Разные версии продолжают работать вместе - это проверено.** По всем сборкам, которые
  сейчас предлагаются (с 0.16.2), совпадают пути в реестре, поля записей замков и регионов,
  колонки индекса, поля coordination.json и сроки жизни замков. Union-слияние сохраняет путь,
  который есть только с одной стороны, а запись накладывается на существующее дерево, а не
  заменяет его - поэтому сборка, ничего не знающая про новую запись, не может её уничтожить.
  Замки, claim'ы и общая ветка работают между версиями в обе стороны.
-->

- **Announcing a move now says who will not see it.** The banner exists only from
  0.18.0-beta.1 onwards, so anyone on an older build is not told a move was announced - and
  the owner is the only one who can go and tell them. The dialog says so.

- **Versions still work together, and it is checked.** Across every build still on offer
  (0.16.2 up) the registry paths, lock and region record fields, index columns,
  coordination.json fields and lock lifetimes are identical; the union merge keeps a path
  present on one side only, so a build that has never heard of a newer record cannot destroy
  it. Locks, claims and the shared branch work in both directions between versions.

## 0.18.0-beta.2

<!-- short
- **Hover a remote branch to see its repository URL** - and tell origin from origin-old after a move.
-->

<!-- ru
- **Наведи на серверную ветку - увидишь URL её репозитория.** В боковой панели ветки
  показаны как `<remote>/<ветка>`, но не было видно, куда этот remote смотрит - а после
  переезда origin их может быть два, origin и origin-old, на вид одинаковых, но ведущих в
  разные репозитории. Теперь при наведении видно fetch-URL remote'а, к какому репозиторию
  относится ветка - без диалогов.
-->

- **Hover a remote branch to see its repository URL.** The sidebar lists remote branches as
  `<remote>/<branch>`, but nothing said where the remote points - and after an origin move
  there can be two, origin and origin-old, that look alike and lead to different
  repositories. Hovering a remote branch now shows its remote's fetch URL, so which repo it
  belongs to is a glance away.

## 0.18.0-beta.1

<!-- short
- **The owner can announce that origin moved.** Teammates get a banner and a one-click reconnect instead of a broken git.
- **An event log in the console** keeps the last 30 things that mattered - errors, merges, updates - not the routine pulled/pushed.
- **Better Pull errors**: local changes offer stash-and-pull; unrelated histories is explained, not dumped as raw git.
-->

<!-- ru
- **Владелец репозитория может заранее объявить, что origin переехал.** Вкладка Coordination →
  «Сообщить о переезде origin…». Объявление расходится по команде через тот же реестр, что и
  замки, и каждый коллега вместо сломанного git видит плашку: старый адрес → новый, кто объявил,
  и кнопку «Переподключить origin». Старый remote при этом сохраняется как origin-old - если у
  кого-то была работа, отправленная только на старый адрес, она не потеряется.

  Честно про безопасность: реестр - это git-ветка, и подписи в нём нет, так что тот, у кого есть
  push в репозиторий, технически может подделать объявление. Поэтому переподключение - это ВСЕГДА
  ваш осознанный клик по показанному целиком URL, никогда не автоматически; объявление принимается
  к действию только если его сделал записанный владелец; а смена владельца показывается отдельным
  красным предупреждением, которое надо подтвердить. Объявить переезд может только владелец
  (первый, кто объявит, им и становится).

- **Журнал событий в консоли.** Рядом с «Консоль git» появилась вкладка «Журнал»: последние 30
  важных сообщений - ошибки, слияния, обновления версии - без рутинных «запулено / запушено /
  настройки сохранены». Сохраняется между запусками.

- **Понятнее ошибки Pull.** Если локальные изменения мешают слиянию - предложит отложить их в
  stash, сделать Pull и вернуть. Если у веток нет общей истории («unrelated histories») - объяснит,
  что репозиторий, скорее всего, пересоздали или он переехал, и НЕ будет сливать насильно.

- Это beta: механика новая и трогает координацию, поэтому выложена как beta - автообновление её не
  поставит, только вручную из «Другие сборки». Обкатаем - выпустим стабильно.
-->

- **The repo owner can announce that origin moved, in advance.** Coordination → "Announce origin
  moved…". It travels to the team through the same registry the locks use, and each teammate sees a
  banner - old address → new, who announced it, a "Reconnect origin" button - instead of a broken
  git. The old remote is kept as origin-old, so work pushed only to the old address is not lost.

  Honestly about security: the registry is a git branch and carries no signature, so anyone with
  push could forge an announcement. So reconnecting is ALWAYS your explicit click on a URL shown in
  full, never automatic; an announcement is acted on only when the recorded owner made it; and a
  change of owner is a separate red notice you must acknowledge. Only the owner can announce a move
  (whoever announces first becomes it).

- **An event log in the console.** Next to "Git console" there is a "Log" tab: the last 30 things
  worth remembering - errors, merges, version updates - without the routine pulled/pushed/saved
  toasts. Kept across restarts.

- **Clearer Pull errors.** Local changes blocking the merge now offer to stash them, pull, and bring
  them back. Branches with no shared history ("unrelated histories") are explained - the repository
  was likely re-created or moved - and never force-merged.

- This is a beta: the mechanic is new and touches coordination, so it is published as beta -
  auto-update will not install it; take it by hand from Other builds. Once it has been used for a
  while it ships stable.

## 0.17.3

<!-- short
- **Launch on system startup** - a new setting, on by default; the app starts into the tray with Windows.
- **Beta builds are marked in red and warn before they install** - and they are still never installed automatically.
-->

<!-- ru
- **Запуск при старте системы.** Новая галочка в настройках, по умолчанию включена:
  приложение запускается вместе с Windows сразу в трей, чтобы ваши замки публиковались
  ещё до того, как вы его откроете. Запуск при входе идёт в трей и не выводит окно на
  передний план. Выключить - снять галочку в настройках.

- **Beta-сборки помечены красным и предупреждают перед установкой.** В списке «Другие
  сборки» beta теперь красная, а не золотая, и при установке спрашивает подтверждение на
  вашем языке: это сборка, выложенная до обкатки, в ней могут быть проблемы, которых нет
  в стабильной. Автообновление beta по-прежнему не предлагает и не ставит - оно всегда
  берёт последнюю стабильную; beta ставится только вручную и осознанно.
-->

- **Launch on system startup.** A new setting, on by default: the app starts into the
  tray with Windows so your locks are published before you open it. The login launch goes
  to the tray and does not put a window in front of anything. Turn it off by unchecking
  it in Settings.

- **Beta builds are marked in red and warn before they install.** In the Other builds
  list a beta is now red rather than gold, and installing one asks for confirmation in
  your language first: it is a build put out before it has been used for long and may have
  problems the stable version does not. Auto-update still never offers or installs a beta -
  it always takes the newest stable; a beta is only ever installed by hand, on purpose.

## 0.17.2

<!-- short
- **Fetch no longer reports a red error for a collision that harmed nothing** - it stopped fetching the app's own bookkeeping branch, which is what the two processes were colliding on.
-->

<!-- ru
- **Fetch больше не показывает ошибку «incorrect old value provided».**

  Что происходило: git читает значение ref, затем записывает новое со сверкой - если
  между чтением и записью ref сдвинулся, запись отклоняется. Кнопка Fetch тянула
  `--prune` по всем веткам, а под общий шаблон `refs/heads/*` попадала и служебная ветка
  реестра замков - та самая, которую синхронизация переписывает каждые восемь секунд.
  Два процесса на одном ref, и кто-то обязательно проигрывал. Воспроизведено 40 из 40.

  Ничего при этом не терялось: ref в итоге всегда оказывался правильным, и красная
  надпись была единственным последствием. Теперь Fetch не забирает служебную ветку
  вовсе - она не нужна пользователю и её ведёт синхронизация. Стало 0 из 30 на том же
  сценарии. Всё остальное Fetch делает как раньше: новые ветки приходят, удалённые
  подчищаются, настоящая ошибка по-прежнему видна.

  Столкнуться на общей ветке всё ещё теоретически можно - хуки Claude Code работают в
  своём процессе, и никакой замок внутри приложения до них не дотянется, - поэтому обе
  стороны теперь один раз повторяют попытку, а гонку, которая ничему не навредила, не
  показывают как сбой.
-->

- **Fetch no longer reports a red error for a collision that harmed nothing.**

  What happened: git reads a ref, then writes the new value with a compare-and-swap - and
  if the ref moved in between, the write is refused. The Fetch button pruned across every
  branch, and the shared `refs/heads/*` pattern swept in the app's own lock-registry
  branch - the one the coordination sync rewrites every eight seconds. Two processes on
  one ref, and one of them always lost. Reproduced 40 times out of 40.

  Nothing was ever damaged by it: the ref ended up correct every time, and the red line
  was the whole of the consequence. Fetch now leaves that branch alone - it is not the
  user's, and the sync keeps it current. The same scenario now fails 0 times in 30.
  Everything else about Fetch is unchanged: new branches arrive, deleted ones are pruned,
  and a real failure is still reported as one.

  A collision on the shared branch is still possible in principle - the Claude Code hooks
  run in their own process, where no lock inside the app can reach them - so both sides
  now retry once, and a race that harmed nothing is not shown as a failure.

## 0.17.1

<!-- short
- **A dialog that opened while the window had no focus now takes the caret when it comes back** - the "I cannot type the branch name" case.
- **Discard sits last in the menu**, on a line of its own.
-->

<!-- ru
- **Поле в диалоге снова принимает ввод после Pull.** Fetch, Pull и Push запускают git
  в интерактивном режиме, и в Windows помощник по учётным данным может забрать фокус у
  окна и не вернуть его. Диалог при этом открыт и выглядит готовым, а нажатия уходят
  мимо - до тех пор, пока не кликнешь по окну. Раньше приложение пыталось поставить
  курсор в поле несколько кадров подряд и сдавалось; теперь запрос запоминается и
  выполняется в тот момент, когда окно снова получает фокус. Закрытый тем временем
  диалог не всплывает и курсор себе не забирает.

- **Discard теперь последний в меню**, за отдельной чертой, и заметнее остальных: это
  единственный необратимый пункт, а на строку выше - Stage, к которому рука тянется
  чаще всего.
-->

- **A field in a dialog accepts typing again after a Pull.** Fetch, Pull and Push run git
  interactively, and on Windows the credential helper can take focus from the window and
  not give it back. The dialog is on screen and looks ready while every keystroke goes
  somewhere else - until you click the window. The app used to try to place the caret for
  a few frames and give up; the request is now remembered and honoured the moment the
  window has focus again. A dialog closed in the meantime is not re-focused behind you.

- **Discard sits last in the menu**, behind a rule of its own and drawn a little heavier:
  it is the one item there that cannot be undone, and Stage - what the hand is usually
  reaching for - is one row up in every other menu.

## 0.17.0

<!-- short
- **A file the shared branch moved on without you is marked, and edits to it are refused** until you pull.
- **Stash a single file from its right-click menu**, and take it back from the Stashes list.
- **Stashed work no longer looks abandoned**: the lock stays while the work sits in a stash.
- **A .meta is drawn under the asset it belongs to** in Local Changes, the way Coordination already did.
- **Line numbers no longer run together** - "10" beside "10" read as "1010".
- **Discard is back**, on unstaged changes only.
-->

<!-- ru
- **Файл, который на общей ветке уже изменили, помечается - и править его не дают.**
  Раньше картина была такая: коллега закончил сцену, запушил, его замок снялся - всё
  правильно, работа дошла до всех. Но у того, кто ещё не сделал Pull, на диске лежит
  старая сцена, и об этом не говорил никто. Он её открывал, правил - и получались две
  версии, из которых выживет одна.

  Замком это не выразить: файл никто не держит. Теперь приложение просто спрашивает git,
  что на общей ветке появилось такого, чего здесь нет, и помечает такие файлы значком
  «устарел». А хук отказывает Claude в правке - для файлов, которые координируются
  целиком (сцены, префабы, ассеты). Отказ говорит, что делать: Pull всё снимает.

  Отказ намеренно НЕ срабатывает там, где он только мешает: если файл уже правили здесь
  (две версии всё равно существуют, и запрет отнимает возможность их свести), посреди
  незавершённого merge или rebase, на detached HEAD, и при policy=overwrite. Всё это
  проверено тестами.

- **Stash по одному файлу.** ПКМ по файлу в Local Changes -> Stash: изменение уходит из
  рабочей копии, но не пропадает. Список Stashes теперь показывает, что внутри каждой
  записи - имя файла или «2 файла» и сколько времени назад - и умеет вернуть работу
  обратно, вернуть и удалить запись, или удалить.

  Возвращается ровно тот файл, для которого запись делали: git при stash по одному пути
  всё равно снимает снимок всего дерева, и обычный apply притащил бы обратно чужие
  изменения. Если файл с тех пор успел измениться на диске - об этом спрашивают до того,
  как что-то будет перезаписано.

- **Отложенная работа больше не выглядит брошенной.** Это оказалось главной поломкой:
  stash возвращает на диск общую версию, содержимое не лежит ни на одной ветке - и
  сборка мусора делала вывод «работу выбросили» и снимала замок. То есть коллеге
  сообщалось, что сцена свободна, пока работа лежала в stash. Проверено до правки:
  один stash push, одна синхронизация - и замок снят. Теперь stash входит в число мест,
  где ищется незавершённая работа, замок держится, а вкладка Coordination прямо пишет,
  что работа отложена.

- **Файл .meta показывается под своим ассетом** в Local Changes - так, как это давно
  сделано во вкладке Coordination. Unity пишет .meta рядом с каждым ассетом, поэтому они
  всегда меняются парами, и плоский список читался как вдвое больше несвязанных строк.
  Строка остаётся полноценной: её можно выбрать, застейджить, вызвать меню - она просто
  перестаёт тянуть внимание на себя. Свернуть нельзя: это настоящее изменение.

- **Номера строк в диффе больше не слипаются.** Ширина колонки задавалась по числу цифр,
  а глобальный border-box вычитал из неё отступы - на две цифры оставался примерно
  пиксель, число вылезало влево и вставало вплотную к соседнему: «10» рядом с «10»
  читалось как «1010».

- **Discard вернулся** - только в Unstaged. В Staged остаётся Unstage: изменение никуда
  не девается, просто выходит из индекса, и вторая, необратимая кнопка рядом с ней была
  бы ловушкой. Клавиша Delete по-прежнему только анстейджит.

- Перед выпуском изменения прошли состязательное ревью: двенадцать подтверждённых
  находок, все закрыты. Три из них - потеря работы в stash: удаление записи по позиции
  могло стереть чужую запись, если другая программа трогала stash в ту же секунду;
  возврат из stash молча затирал изменение, которое уже добавлено в индекс; запись,
  сделанная через `git stash -u` вне приложения, теряла свою неотслеживаемую половину.
  Ещё одна - в новом запрете правки: он срабатывал раньше проверки замков и в одном
  случае пропускал правку файла, который занят другим человеком.
-->

- **A file the shared branch moved on without you is marked, and edits to it are refused.**
  The old picture: a teammate finishes a scene and pushes it, their lock releases - all
  correct, the work reached everyone. But whoever has not pulled still has the old scene on
  disk, and nothing said so. They open it, edit it, and two versions exist where only one
  can survive.

  No lock can express that, because nobody is holding the file. The app now asks git what
  the shared branch has gained that this checkout does not, marks those files "behind", and
  the hook refuses edits to them for files coordinated as a whole - scenes, prefabs, assets.
  The refusal says what clears it: pulling.

  It deliberately does NOT fire where it would only get in the way: a file already modified
  here (both versions exist regardless, and blocking removes the ability to reconcile them),
  during an unfinished merge or rebase, on a detached HEAD, and under policy=overwrite. All
  of those are pinned by tests.

- **Stash one file at a time.** Right-click a file in Local Changes -> Stash: the change
  leaves the working copy without being lost. The Stashes list now shows what is inside each
  entry - the file name, or "2 files", and how long ago - and can restore it, restore and
  delete the entry, or delete it.

  Exactly the file the entry was made for comes back. Git snapshots the whole working tree
  even when stashing one path, so an ordinary apply would drag unrelated changes back with
  it. If the file has changed on disk since, that is put to you before anything is written
  over.

- **Work set aside no longer looks abandoned.** This was the real defect underneath the
  feature: stashing puts the shared version back on disk and the content sits on no branch,
  so the collector concluded the work had been discarded and released the lock - telling
  everyone the scene was free while the work sat in a stash. Measured before the fix: one
  stash push, one sync, and the lock came back released. The stash is now one of the places
  unshared work is looked for, the lock stays, and Coordination says the work is set aside.

- **A .meta is drawn under the asset it belongs to** in Local Changes, the way Coordination
  already did. Unity writes one beside every asset, so they always change in pairs and a flat
  list read as twice as many unrelated rows. It stays a full row - selectable, stageable, with
  its own menu - it just stops competing for attention. Not collapsible: it is a real change.

- **Line numbers in the diff no longer run together.** The column was sized to the digits while
  the global border-box subtracted the padding from that width, leaving about a pixel for two
  digits - so the number overflowed left and landed against its neighbour: "10" beside "10"
  read as "1010".

- **Discard is back**, on unstaged changes only. In Staged the answer is Unstage - the change
  survives, it just leaves the index - and a second, irreversible option beside it would be a
  trap. The Delete key still only unstages.

- The release went through an adversarial review before shipping: twelve confirmed findings, all
  closed. Three were work loss in the stash - deleting an entry by position could remove someone
  else's entry if another program touched the stash in the same second; a restore silently
  overwrote a change that had already been staged; an entry made with `git stash -u` outside the
  app lost its untracked half. One more was in the new edit guard: it ran before the lock check
  and, in one case, let an edit through on a file somebody else was holding.

## 0.16.7

<!-- short
- **The diff pane carries line numbers** on both sides - the old file and the new one.
- **Nothing is clipped off the front of a line any more.** Every line was losing its first character.
-->

<!-- ru
- **В панели диффа появились номера строк** - с обеих сторон: слева номер в старом файле,
  справа в новом. У удалённой строки только левый номер, у добавленной только правый, у
  неизменённой оба. Номера не выделяются мышью, так что скопировать кусок кода можно, не
  захватив нумерацию. В режиме «Весь файл» пронумерован весь скрипт.

- **Первый символ строки больше не срезается.** Висячий отступ был задан на всей строке,
  а отступа слева не хватало, чтобы его вместить, - и первая видимая буква каждой строки
  уходила за край панели: «diff --git» читалось как «iff --git», «index» как «ndex», а
  «@@ -232,6» как «@ -232,6». Отступ перенесён на сам код, за номера, где ему и место:
  перенесённые длинные строки по-прежнему выравниваются под текстом.
-->

- **The diff pane carries line numbers**, both sides: the old file on the left, the new
  one beside it. A removed line is numbered on the left only, an added line on the right
  only, an unchanged line on both. The numbers are not selectable, so a block of code can
  be copied out without the numbering coming with it. In "Full file" the whole script is
  numbered.

- **Nothing is clipped off the front of a line any more.** A hanging indent was set on the
  whole row while the row had less left padding than the indent pulled back, so the first
  visible character of every line fell outside the pane: "diff --git" read as "iff --git",
  "index" as "ndex", "@@ -232,6" as "@ -232,6". The indent now sits on the code itself,
  past the numbers, where it was meant to be - long lines still wrap aligned under the text.

## 0.16.6

<!-- short
- **Branch lines in the history now show where they were cut from.** Ten fork points in the last forty commits were simply not drawn.
- **A line keeps one colour for its whole length**, and two lines side by side never share one.
-->

<!-- ru
- **Линии веток в истории показывают, откуда они начались.** Самый старый коммит ветки
  соединяется с той веткой, от которой она отрезана, - раньше эта линия просто не
  рисовалась: линия шла сверху и обрывалась, из-за чего ветка выглядела появившейся из
  пустоты. На последних сорока коммитах проекта таких неотрисованных развилок было десять.

- **Цвет принадлежит линии, а не колонке.** Раньше цвет брался по номеру колонки: колонка
  освобождалась, её занимала другая, ничем не связанная ветка - и та же красная линия
  будто обрывалась и через несколько строк начиналась заново на том же месте. Теперь цвет
  выдаётся линии, когда она открывается, и возвращается, когда закрывается; цвет, который
  сейчас носит соседняя линия, не выдаётся - две линии рядом никогда не совпадут.
-->

- **Branch lines in the history show where they were cut from.** A branch's oldest commit
  now connects to the line it was branched off; that segment was simply never drawn, so
  the line arrived from above and stopped, which reads as a branch appearing out of
  nowhere. Ten such fork points went undrawn in the last forty commits of this project.

- **Colour belongs to the line, not to the column.** It was taken from the column index,
  so a column freed by one branch and refilled by an unrelated one came back in the same
  colour in the same place - one line appearing to stop and restart a few rows lower. A
  colour is now taken when a line opens and given back when it closes, and one another
  live line is already wearing is skipped, so two lines side by side never match.

## 0.16.5

<!-- short
- **The Pull button shows what is waiting for you**, even on a branch that tracks nothing.
- **The Push dialog says the target is ahead** before the push, instead of a red toast after it is refused.
-->

<!-- ru
- **Кнопка Pull показывает, что вас ждёт.** Раньше счётчик считался только относительно
  upstream, и ветка, которая ничего не отслеживает (обычная фича-ветка), не показывала
  ничего - сколько бы коммитов ни накопилось на общей ветке. Теперь, если upstream нет,
  расстояние меряется до общей ветки: у Pull появляется число и синяя рамка, а подсказка
  называет ветку - «На origin/dev есть 3 коммита, которых нет у вас».

- **Диалог Push предупреждает заранее.** О том, что на целевой ветке есть чужие коммиты,
  раньше сообщал красный тост - уже после того, как сервер отклонил push. Теперь это
  написано в самом диалоге, рядом с выбранной целью, до нажатия кнопки.
-->

- **The Pull button shows what is waiting for you.** The count was measured against the
  upstream only, so a branch that tracks nothing - an ordinary feature branch - showed
  nothing at all however many commits piled up on the shared branch. With no upstream the
  distance is now measured against the shared branch instead: Pull gets a number and an
  outline, and its tooltip names the branch - "origin/dev has 3 commits you do not".

- **The Push dialog says it first.** That the target holds commits you do not was
  something a red toast explained after the server had already refused the push. It is
  written in the dialog now, beside the target you picked, before the button is pressed.

## 0.16.4

<!-- short
- **Nothing in the interface can throw a change away any more.** Discard is gone from every menu.
- **Del unstages** instead of opening a dialog with an irreversible button in it.
- The **"!"** beside Amend sits next to the checkbox it explains.
-->

<!-- ru
- **Из интерфейса убран Discard.** Ни в меню файла, ни в меню папки, ни по кнопке -
  выбросить изменения больше нечем. Убрана и сама возможность: канал, которым это
  делалось, снят вместе с кнопками, так что случайно вызвать нечего.

- **Del теперь анстейджит.** Раньше он открывал окно, где рядом с «Unstage» стояла
  кнопка, отменить которую невозможно, - в одной клавише от Backspace. Теперь Del просто
  убирает выбранные файлы из индекса, а если в индексе ничего не выбрано, не делает
  ничего.

- **Значок «!» рядом с Amend встал на место.** Строка растягивала три элемента по ширине,
  и подсказка оказывалась ровно посередине - не у чекбокса и не у кнопки. Теперь она
  вплотную к Amend, а Commit по-прежнему у правого края.
-->

- **Nothing in the interface can throw a change away any more.** Discard is gone from the
  file menu, the folder menu and the keyboard. The capability went with the buttons - the
  channel behind them was removed too, so there is nothing left to reach by accident.

- **Del unstages.** It used to open a dialog with an irreversible button sitting next to
  the reversible one, one key away from Backspace. Del now takes the selected files out
  of the index, and does nothing at all when nothing is staged.

- **The "!" beside Amend sits where it belongs.** The row spread its three items across
  the full width, parking the hint exactly halfway between the checkbox and the button -
  beside neither. It now sits against Amend, with Commit still at the far end.

## 0.16.3

<!-- short
- **Lite Lock can be taken back after a Full Lock.** The badge read the wrong field and kept the padlock, so the switch looked like it had failed.
- **A discard that fails now says why** instead of reporting success and changing nothing.
- **Branch chips on a commit** carry their own mark and explain themselves on hover.
-->

<!-- ru
- **После Full Lock можно вернуться к Lite Lock.** Сам замок переключался правильно, а
  вот значок в списке читал не то поле: он смотрел, откуда взялась запись, а не на то,
  закрыт ли файл для остальных. Поэтому после Full Lock значок оставался замком навсегда,
  и переключение выглядело сломанным. Заодно исправлено место, где из двух записей о
  вашем файле - построчной и на файл целиком - в интерфейс попадала только одна, так что
  номера строк или признак Full Lock терялись, смотря какую git отдал первой.

- **Discard больше не отчитывается об успехе молча.** Обе половины операции глотали
  ошибку: результат git не проверялся, а неудаление файла ловилось пустым catch. Файл,
  который держит открытым Unity или редактор, оставался на месте, а всплывашка говорила
  «Discarded». Теперь показывается причина - в том числе понятная подсказка, что файл
  занят другой программой.

- **Метки веток на коммите стало видно, что означают.** Текущая ветка помечена галочкой -
  той же, что и в списке Branches; у remote-ветки приглушено имя сервера, чтобы читалось
  «dev на origin», а не одно длинное слово. У каждой метки есть подсказка при наведении:
  где вы стоите, куда можно переключиться и что было на сервере на момент последнего fetch.
-->

- **Lite Lock can be taken back after a Full Lock.** The lock itself switched correctly;
  the badge in the file list read the wrong field - which record the entry came from,
  rather than whether the file is shut to everyone else. So the padlock stayed on after a
  Full Lock and the switch back looked broken. The same fix closes the place where a file
  you hold has two records - one for the lines, one for the whole file - and only one
  reached the interface, dropping either the line numbers or the Full Lock flag depending
  on which git listed first.

- **A discard that fails now says why.** Both halves of the operation swallowed their
  errors: the git result was dropped and a failed delete was caught and ignored. A file
  held open by Unity or an editor stayed exactly where it was while the toast said
  "Discarded". The reason is shown now, including a plain hint when another program is
  holding the file.

- **Branch chips on a commit explain themselves.** The current branch carries the same
  check mark the Branches list uses; a remote chip dims the server's name so it reads as
  "dev, on origin" rather than one long word. Each chip says on hover what it is: where
  you are standing, what you could switch to, and where the server had it at the last
  fetch.

## 0.16.2

<!-- short
- **Local Changes notices a save as it happens** instead of waiting up to eight seconds for the next poll.
- **Returning to the window repaints the file list immediately**, ahead of the network sync.
-->

<!-- ru
- **Local Changes замечает сохранение сразу.** Правишь скрипт в Rider или Unity,
  возвращаешься - а список ещё старый, пока не подойдёт очередной опрос: до восьми
  секунд вида, будто приложение не заметило. Теперь рабочая копия под наблюдением, и
  список обновляется, как только файл лёг на диск - замер на живом проекте: 405 мс от
  сохранения до обновления. Мусор Unity (Library, Temp, obj, .git) отфильтрован, а пачка
  сохранений - это одно обновление, а не по одному на файл.

- **Возврат в окно перерисовывает список сразу.** Опрос начинается с сетевой
  синхронизации и сообщал об изменениях только после неё - поэтому список локальных
  файлов, который лежит на этом же диске, ждал ответа от сервера. Теперь перерисовка
  идёт первой, синхронизация - следом.

- Кнопка «обновить» не понадобилась: обновляться по просьбе - это то же ожидание, только
  теперь ещё и вручную.
-->

- **Local Changes notices a save as it happens.** Editing a script in Rider or Unity and
  switching back showed the old list until the next poll came round - up to eight seconds
  of the app looking like it had not noticed. The working tree is watched now, so the list
  updates when the file lands on disk: measured at 405 ms from save to refresh on a live
  project. Unity's Library, Temp, obj and .git churn is filtered out, and a burst of saves
  is one refresh rather than one per file.

- **Returning to the window repaints the file list immediately.** The poll opens with a
  network sync and only reported changes after it, so the local file list - sitting on
  this same disk - waited on the server. The repaint goes first now, the sync follows.

- A refresh button was not the answer: asking for current information is the same wait,
  only performed by hand.

## 0.16.1

<!-- short
- **Sync locks is 25-40x faster.** Merging the shared registry cost one git process per record; the whole merge is one process now, and a repeat pass costs nothing.
- **A "Full file" toggle on the diff** shows the whole script with changes highlighted; past 3000 lines it opens File Explorer instead.
- **A push is followed by a lock sync automatically**, so claims let go seconds after the work goes up.
- **Installing a chosen build closes the app itself** instead of asking you to close it.
- **Lite and Full Locks look different now**: a pencil with line numbers versus the padlock.
-->

<!-- ru
- **«Синхронизировать замки» быстрее в 25-40 раз.** Слияние общего реестра стоило по
  git-процессу на каждую запись - при пятистах записях это 25 секунд на каждый проход,
  а неудачная гонка за пуш доводила до трёх минут. Теперь всё слияние - один процесс,
  а повторный проход по тем же данным не делает ничего: ответ уже известен. Замер на
  живом репозитории: слияние 25 с → 0,15 с, пуш в худшем случае 166 с → 3,7 с.
  Остаток - это дорога до gitlab.com (~2-3 с), её локально не убрать.

- **Кнопка «Весь файл» над диффом.** Показывает весь скрипт с подсветкой изменённых
  строк, а не только изменённые места с окрестностями. Дальше 3000 строк панель честно
  отказывается - читать столько в диффе никто не будет - и предлагает открыть файл через
  проводник, назвав его длину.

- **После пуша замки синхронизируются сами.** Запушено - значит доехало до всех, и claim
  отпускается через секунды, а не когда случится следующий опрос или заход во вкладку.

- Fetch реестра больше не дотягивает теги репозитория - на проекте, который тегирует
  релизы, это лишние объекты при каждом опросе.

- **Установка выбранной сборки закрывает приложение сама.** Установщик пытался закрыть
  работающую копию, но приложение живёт в трее и не закрывается по крестику - поэтому
  просило закрыть вручную. Теперь установщик запускается, а приложение выходит следом.

- **Построчный и полный замок выглядят по-разному.** Раньше оба показывали «🔒 вы», и
  какой именно у вас - выдавала только подсказка. Построчный теперь - карандаш с номерами
  строк и пунктирной рамкой; полный - прежний сплошной замок.

- Ускорение слияния прошло состязательное ревью до выпуска: три находки, все закрыты.
  Главная - пакетная запись могла молча выбросить запись с недопустимым для Windows
  путём там, где старый код громко останавливался; теперь построенное дерево пересчитывается,
  и недостача - это отказ от слияния, а не тихая потеря чьего-то замка.
-->

- **Sync locks is 25-40x faster.** Merging the shared registry cost one git process per
  record - at five hundred records that was 25 seconds per pass, and a lost race against
  another push compounded it to three minutes. The whole merge is one process now, and a
  repeat pass over the same tips does nothing at all: the answer is already known.
  Measured on the live repository: merge 25s to 0.15s, worst-case push 166s to 3.7s. What
  remains is the round trip to gitlab.com (~2-3s), which no local change can remove.

- **A "Full file" toggle above the diff.** Shows the whole script with the changed lines
  highlighted instead of only the hunks and their surroundings. Past 3000 lines the pane
  declines - nobody reads that much in a diff view - and offers to open the file in File
  Explorer, stating its length.

- **A push is followed by a lock sync automatically.** Pushed means shared, so the claims
  let go seconds after the work goes up rather than whenever the next poll happens.

- The registry fetch no longer follows the repository's tags - on a project that tags its
  releases, that was extra negotiation and objects on every poll.

- **Installing a chosen build closes the app itself.** The installer tried to close the
  running copy, but this app lives in the tray and ignores the window close - so it gave
  up and asked. The installer now starts and the app quits behind it.

- **Lite and Full Locks no longer wear the same badge.** Both used to show "🔒 you", with
  only the tooltip telling which one you held. A Lite Lock is now a pencil with its line
  numbers and a dashed outline; a Full Lock keeps the solid padlock.

- The merge speed-up went through an adversarial review before shipping: three findings,
  all closed. The main one - the batched write could silently drop a record whose path
  Windows cannot verify, where the old code stopped loudly; the built tree is now counted,
  and a shortfall aborts the merge instead of quietly deleting somebody's lock.

## 0.16.0

<!-- short
- **Saving Settings is instant again.** A local setting was queued behind the network, so saving waited out whatever sync was running.
- **The Stable/Beta switch is replaced by a list of builds** you can install by name.
- **Settings fits on one screen**, and long dashes are gone from the interface.
-->

<!-- ru
- **Сохранение настроек больше не подвисает.** Запись настройки - это один локальный файл,
  но она стояла в сетевой очереди и ждала, пока закончится текущий fetch или push. Причина
  была в одной настройке из семи: общая ветка команды действительно публикуется и уходит на
  сервер, и ради неё на сетевую очередь посадили все остальные. Теперь у общей ветки своя
  операция, а остальное пишется сразу.

- **Переключателя «Стабильные / Beta» больше нет — вместо него список сборок.** Настройки →
  Версия → «Другие сборки…»: последние десять с пометкой stable или beta, текущая отмечена,
  любую можно поставить. Канал требовал держать абстракцию в голове и верить ей; список
  показывает то же самое и позволяет ткнуть пальцем.

- **Настройки помещаются на один экран.** Компактные переключатели встали в две колонки,
  поля во всю ширину остались во всю ширину.

- **Из интерфейса убраны длинные тире** - они по-разному рисуются в разных шрифтах и плохо
  смотрятся в плотном интерфейсе.
-->

- **Saving Settings is instant again.** Writing a setting is one local file, but it was
  queued on the network lane and waited out whatever fetch or push was in flight. One
  setting of seven caused it: the team's integration branch really does publish and push,
  and every other setting had been put behind the network for its sake. It now has its own
  operation, and the rest are written immediately.

- **The Stable/Beta switch is gone, replaced by a list of builds.** Settings > Version >
  "Other builds…" lists the last ten with a stable or beta tag, marks the one running, and
  installs any of them. A channel asks somebody to hold an abstraction in their head and
  trust it; a list shows the same thing and lets them point at one.

- **Settings fits on one screen.** The compact controls sit in two columns; the fields that
  need the width keep it.

- **Long dashes are gone from the interface** - they render differently across fonts and
  read poorly in a dense layout.

## 0.15.2

<!-- short
- **A file that cannot be previewed now says so in the middle of the pane**, with its icon, name and size.
-->

<!-- ru
- **Сообщение о файле, который нельзя показать, встало по центру панели** — с иконкой типа
  файла, именем и размером.

  Раньше это была строка серого текста в левом верхнем углу пустой области, и читалась она
  как «что-то сломалось». На самом деле смысл другой: приложение само отказалось грузить
  65 МБ ради превью. Теперь так и выглядит — тем же спокойным центрированным блоком, что
  и заглушка слишком большого диффа.
-->

- **A file that cannot be previewed says so in the middle of the pane**, with the icon for
  its kind, its name and its size.

  It used to be a line of grey text in the top-left corner of an empty area, which reads as
  something having gone wrong. The meaning is the opposite: the app declined to load 65 MB
  to draw a thumbnail. It now looks like that - the same quiet centred block already used
  for a diff too large to draw.

## 0.15.1

<!-- short
- **Del acts on the selected files**, asking what to do: unstage them, or throw the changes away.
- **"Discard folder" is red**, like every other action that cannot be undone.
-->

<!-- ru
- **Del работает по выделенным файлам.** Открывается панель с перечнем того, что будет
  затронуто, и вариантами: для файлов в индексе — убрать из индекса или выбросить правки,
  для остальных — только выбросить.

- **«Отменить изменения в папке» стало красным**, как и все остальные необратимые действия.
  У пункта был указан не тот признак, поэтому цвет не применялся никогда — единственное
  разрушительное действие в приложении, которое не выглядело таковым.

- В панели перечисляются сами файлы, а не только их количество: «Выбросить 12 файлов?» —
  это число, с которым соглашаешься, а список — решение, которое принимаешь. Фокус стоит
  на «Отмена»: Enter в открытом окне не должен уничтожать работу.

- Del намеренно работает только во вкладке «Локальные изменения», не срабатывает при
  открытом диалоге и при вводе текста.
-->

- **Del acts on the selected files.** It opens a panel listing exactly what would be
  affected, with the choices that apply: files in the index can be unstaged or discarded,
  files outside it can only be discarded.

- **"Discard folder" is red now**, like every other action that cannot be undone. The row
  carried the wrong property, so the colour never applied - the one destructive action in
  the app that did not look like one.

- The panel lists the files rather than counting them. "Discard 12 files?" is a number to
  agree with; a list is a decision. Cancel holds the focus, so Enter on an open dialog
  cannot throw work away.

- Del is scoped to Local Changes, ignored while a dialog is open, and ignored while typing.

## 0.15.0

<!-- short
- **Two update channels: Stable and Beta.** Settings > Updates. Stable releases reach both.
- **The registry keeps the newest 10 builds per channel** instead of every build ever made.
-->

<!-- ru
- **Два канала обновлений: «Стабильные» и «Beta».** Настройки → Обновления. Beta получает
  сборки раньше; стабильные версии приходят в оба канала, поэтому beta означает «раньше»,
  а не «старее». По умолчанию — стабильный.

- **В реестре теперь хранятся последние 10 сборок каждого канала**, а не все, что когда-либо
  выпускались. Каналы считаются отдельно: beta выходят чаще, и общий лимит вытеснил бы все
  стабильные версии за неделю, не оставив куда откатываться.

- Разовая чистка уже сделана: было 99 установщиков и 7,3 ГБ, стало 10 и 0,74 ГБ. Заодно
  убрались 56 блокмапов без установщиков и 98 копий latest.yml — оказалось, каждая загрузка
  файла канала сохраняется отдельно.

- Чистка идёт после публикации, а не до: если бы она шла первой и загрузка потом упала,
  самой новой из оставшихся оказалась бы версия, которую никто не может поставить.
-->

- **Two update channels: Stable and Beta**, chosen in Settings > Updates. Beta receives
  builds sooner; a stable release is published to both feeds, so beta always means
  "earlier" rather than "older". Stable is the default - a fresh install following
  prereleases would be a surprise.

- **The registry keeps the newest 10 builds of each channel** instead of every build ever
  made. Channels are counted separately: betas are published far more often, and a single
  combined limit would push every stable version out within a week and leave nothing to
  roll back to.

- The backlog is already cleared: 99 installers and 7.3 GB became 10 and 0.74 GB. That also
  removed 56 blockmaps whose installers were gone and 98 stale copies of latest.yml - every
  upload of a channel file is stored separately, which nobody had noticed.

- Cleanup runs after the upload, never before. The other order means a failed upload leaves
  the newest surviving version as one nobody can install.

- The rule that decides what to delete is a pure function with 24 tests of its own, checked
  against a fabricated listing rather than the live registry. Deleting release artifacts is
  not something to find out about afterwards.

## 0.14.4

<!-- short
- **Opening Coordination syncs locks straight away**, then keeps syncing every two minutes while the tab is open.
- **A refresh asked for while one is running is no longer dropped.**
-->

<!-- ru
- **Открытие вкладки «Координация» сразу синхронизирует замки**, а пока вкладка открыта —
  повторяет это раз в две минуты. Кнопка «Синхронизировать» по-прежнему срабатывает
  мгновенно и заодно сбрасывает отсчёт, чтобы автоматический проход не повторял только что
  сделанную работу.

- **Просьба обновиться больше не теряется.** Открытие вкладки запрашивало обновление, но
  если в этот момент уже шёл фоновый опрос, запрос молча отбрасывался — и вкладка
  показывала данные предыдущего круга. Теперь такая просьба запоминается и выполняется
  сразу после текущего прохода.

- Двухминутный интервал — это нижняя граница, а не замена фоновому опросу: пока окно в
  фокусе, тот обновляет чаще. Но он замедляется после сетевой ошибки и когда окно свёрнуто,
  а «Координация» — то место, где устаревшие данные читаются не как старые, а как неверные.
-->

- **Opening the Coordination tab syncs locks immediately**, and keeps syncing every two
  minutes while the tab stays open. The Sync locks button still syncs at once, and now
  also restarts the countdown so the automatic pass does not repeat work just done.

- **A refresh asked for while one is already running is no longer dropped.** Opening the
  tab asked for one, and if a background poll happened to be in flight the request was
  discarded - leaving the tab showing what the previous round had found, with nothing to
  say it was stale. Such a request is now remembered and served as soon as the current
  pass finishes.

- The two-minute interval is a floor rather than a replacement for the background poll,
  which is faster than this while the window has focus. It backs off after a network
  failure and slows down when the window is hidden, and Coordination is the one view where
  stale data reads as a wrong answer rather than an old one.

## 0.14.3

<!-- short
- **Every tooltip is translated** - all 36 of them, from toolbar buttons to the long explanations.
- **Release notes are shown in the interface language**, so this panel is now in Russian when the app is.
-->

<!-- ru
- **Подсказки переведены.** Все 36 всплывающих подсказок — от кнопок на панели до длинных
  объяснений про rebase, force push и общую ветку. Раньше интерфейс был русским, а
  подсказка к нему английской.

- **Описания обновлений теперь на русском.** Эта панель показывает текст на языке
  интерфейса. Версии, вышедшие до появления русского, остаются на английском — это
  честнее, чем машинный перевод задним числом.
-->

- **Every tooltip is translated.** All 36 of them, from the toolbar buttons to the long
  explanations of rebase, force push and the integration branch. The interface was Russian
  while its own tooltips were still English.

- **Release notes follow the interface language.** This panel shows Russian when the app
  is in Russian. Versions released before the Russian interface existed stay in English -
  that is more honest than translating them after the fact.

- Tooltips were checked by scanning the running window for any that still contained no
  Russian at all, rather than by opening dialogs and reading them.

## 0.14.2

<!-- short
- **Right-clicking a branch actually opens its menu now** - it was being closed inside the same click.
- **Right-clicking a repository tab works again** for the same reason.
-->

<!-- ru
- **Правый клик по ветке наконец открывает меню.** Оно открывалось и закрывалось внутри
  того же клика, что неотличимо от «ничего не произошло»: строку обрабатывал сначала свой
  обработчик, а следом общий, который закрывает меню при клике вне списка файлов.

- **Правый клик по вкладке репозитория тоже заработал** — по той же причине. Close,
  Close all, «Открыть в проводнике» и «Копировать путь» были недоступны.
-->

- **Right-clicking a local branch opens the menu.** It was opening and closing inside the
  same click, which is indistinguishable from nothing happening.

  A right-click on a branch row is handled twice: once by the row, which opens the menu,
  and then again by a handler on the document that closes the menu whenever the click
  landed outside the file lists - which a branch row does. The row's handler now claims the
  event so it stops there.

- **Right-clicking a repository tab works again**, for exactly the same reason. Close,
  Close all, Open in File Explorer and Copy path had all been unreachable.

- The check that covered this menu was reading its contents while it was hidden - closing
  the menu leaves the items in place - so it passed against a menu nobody could see. It now
  requires the menu to be visible, and was confirmed to fail against the shipped build.

## 0.14.1

<!-- short
- **Fixes New branch from the "+" button**, which since 0.13.8 read "[object PointerEvent]" as its starting point and could not create a branch.
-->

<!-- ru
- **Исправлено создание ветки кнопкой «+».** С 0.13.8 в поле «Начиная с» стояло
  `[object PointerEvent]`, и ветка не создавалась: эта строка уходила в git как коммит,
  от которого ветвиться. Через меню правой кнопки всё работало, поэтому и не бросалось
  в глаза.
-->

- **Fixes "New branch" from the "+" button. Update promptly if you create branches that
  way.** Since 0.13.8 "Starting from" showed `[object PointerEvent]` and creating the
  branch failed, because that string was handed to git as the commit to branch from.

  The dialog gained a starting-branch argument in 0.13.8, for the branch context menu. The
  "+" button calls the same function, but a button hands its click event to whatever is
  wired to it - so the event arrived where a branch name was expected. The menu path was
  unaffected, which is why it went unnoticed.

  The value is now ignored unless it is a string, so the mistake cannot be made again by
  wiring the function to another button, and the check drives the button by clicking it -
  calling the function directly is exactly what failed to catch this.

## 0.14.0

<!-- short
- **Git's own vocabulary stays in Latin in the Russian interface** - Fetch, Pull, Push, Stage, Stash, Rebase, Remote, origin.
- **The Coordination tab is translated**, including the text the app builds as it runs.
- **Compact is now -15% and Small -25%**, so the three text sizes are actually distinguishable.
-->

<!-- ru
- **Термины git больше не переводятся.** Fetch, Pull, Push, Stage, Unstage, Stash,
  Rebase, Amend, Checkout, Remote, Branches, Tags, origin и merge request остаются как
  есть: так их называют вслух и так их печатает сам git. Кнопка «Влить» рядом с
  терминалом, где написано `pull`, — это два имени одной вещи.

- **Вкладка «Координация» переведена целиком**, включая то, что собирается на ходу.
  Счётчики склоняются правильно: 1 замок, 2 замка, 5 замков.

- **Размеры текста стали различимы:** обычный без изменений, компактный −15%, мелкий −25%.
-->

- **Git's own vocabulary is no longer translated.** Fetch, Pull, Push, Stage, Unstage,
  Stash, Rebase, Amend, Checkout, Remote, Branches, Tags, origin and merge request keep
  their names, because those are the words developers say out loud and the ones git itself
  prints. Translating them made the interface harder to read, not easier - a button saying
  "Влить" next to a terminal saying `pull` is two names for one thing. Sentences, hints and
  the ideas this app invented - locks, claims, the queue, the roster, project rules - are
  in real Russian.

- **The Coordination tab is translated.** Everything on it, including the parts the app
  builds while running: the integration-branch line, hook status, roster, "nothing locked"
  in the status bar, and the counters. Counted nouns get the right form - 1 замок,
  2 замка, 5 замков - rather than one form used for every number.

- **The three text sizes are actually different now.** Normal is unchanged, Compact is
  -15% and Small is -25%. The previous -10% and -18% were too close together to tell apart.

- The intro paragraph keeps its bold text in both languages: a few blocks are filled as
  markup rather than as plain text, which is safe here because these strings come from the
  application and never from a repository.

## 0.13.9

<!-- short
- **The interface is available in Russian.** Settings > Language, previewed live.
- **174 strings translated**, with anything untranslated falling back to English rather than to a blank.
-->

<!-- ru
- **Появился русский интерфейс.** Настройки → Язык, рядом с темой. Превью сразу, Отмена
  возвращает как было.

- **Непереведённое показывается по-английски**, а не пустотой и не служебным
  идентификатором: смешанный язык должен читаться как смешанный, а не как поломка.
-->

- **The interface is available in Russian.** Settings > Language, next to Theme. The
  preview is live and Cancel puts it back, the same as the other two.

- **174 strings, across the whole window.** Menus, dialogs, the sidebar, the status bar,
  the file lists, the context menus and the input placeholders. Sample values are left as
  they are - a glob pattern, a URL, `origin` and a branch name are examples rather than
  English.

- **Untranslated text falls back to English, never to a blank or an identifier.** That
  keeps a partial translation readable as mixed language rather than as damage, which
  matters because release notes and git's own output stay English.

- Switching language redraws the lists and the status bar, not only the static labels.
  Without that it looked half-applied: the dialog in front of you changed and everything
  behind it did not.

- Four checks on the built application cover a label from the markup, a placeholder, a
  string built in code, and switching back to English. A separate pass over the running
  window lists anything still showing Latin text, so the gaps were found by looking rather
  than by guessing.

## 0.13.8

<!-- short
- **Right-click a local branch for Checkout, New branch, Rename, Delete and Copy name.**
- **Release notes are English-only and the interface has a translation layer** ready for more languages.
-->

<!-- ru
- **Правый клик по локальной ветке открывает меню:** Checkout, новая ветка,
  переименовать, копировать имя, удалить. Раньше правый клик сразу удалял ветку, а
  переименования не было вовсе.

- **Новая ветка создаётся от той, по которой кликнули** — не нужно сначала переходить на
  неё и потом возвращаться.

- **Переименование работает и на текущей ветке.** Совпадение имён показывается ошибкой, а
  не «решается» затиранием чужой ветки вместе с её коммитами.
-->

- **Right-clicking a local branch opens a menu with everything you can do to it.**
  Checkout, New branch, Rename, Copy branch name and Delete. Previously a right-click went
  straight to Delete, which is a strange thing for a context menu to do and left renaming
  with no route at all.

- **New branch from the menu starts from the branch you clicked.** Right-click `dev`,
  choose New branch, and "Starting from" reads `dev` - no need to switch to it first and
  switch back afterwards.

- **Rename works on any local branch, including the one you are on** - git moves HEAD with
  it. Renaming onto a name that already exists is refused and reported rather than
  resolved: the forcing form of the command overwrites the other branch and takes its
  commits with it, which is not something a rename should ever do quietly.

- **Delete stays local.** A row in this list is a local branch, and the menu never reaches
  the server. On the branch you are currently on, Checkout and Delete are disabled with
  the reason shown, while Rename and Copy stay available.

- Seven tests cover the git side of renaming, and four more drive the menu in the built
  app: all five actions present, the two that cannot apply to the current branch disabled,
  and "New branch" carrying the right starting point.

## 0.13.7

<!-- short
- **Interface text is 10% smaller by default**, closer to the size other git clients use.
- **Settings > Interface text switches between Normal, Compact and Small**, previewed live.
-->

- ⚡ **Interface text is 10% smaller.** The app's own sizes were noticeably larger than the
  git clients it sits next to on the same screen, which stands out when both are open.

- **Settings > Interface text: Normal, Compact or Small.** Compact (-10%) is the new
  default and Small is -18%. The preview is live and Cancel puts it back. It is a choice
  rather than one fixed size because how much smaller depends on the monitor and the eyes
  in front of it.

- Underneath it is a single variable: all 113 font sizes in the stylesheet are written as
  `calc(Npx * var(--fs))`, so they move together and no rule needs a separate opinion. The
  value is clamped both in the interface and on the way to disk - a corrupted one would
  otherwise leave a window whose text is too small to reach this setting and undo it.

- Row heights come from padding rather than fixed values, so the Stage and Unstage lists
  tighten slightly along with the text without the rows closing up.

## 0.13.6

<!-- short
- **Click the GitConnector name in the title bar to see what's new** - the last five versions and what changed in each.
- **Speed and optimisation work is called out separately**, at the top of its version.
-->

- **Clicking the GitConnector name in the title bar opens What's new.** The last five
  versions and what changed in each, with no network involved - the notes are built into
  the application.

- **Speed and optimisation work is set apart** in a band at the top of its version, with
  everything else listed underneath. The marking is deliberate rather than guessed from
  keywords: whether a change is a big one is a judgement about the change, and a search
  for the word "faster" would both miss real work and promote passing mentions.

- The notes are parsed when the application is built and shipped as data, so an installed
  copy carries neither the source file nor a parser. Running from source the panel reads
  the file directly, which keeps it useful for whoever is editing it.

## 0.13.5

<!-- short
- **"Unstage all" no longer leaves renamed files behind.** A rename is one row but two index entries, and only the row's own path was being reset.
- **New files show "A" instead of git's "?"**, and a renamed row now says where the file came from.
- **Files are indented inside their folder**, and double-clicking a folder stages or unstages it.
- **A hidden window polls once a minute instead of every 8 seconds**, which is what kept the antivirus busy.
- **The New branch dialog always opens with the caret in its field.**
-->

- **"Unstage all" no longer leaves renamed files behind.** A rename is one row in git's
  status but two entries in the index: the new path added and the old path deleted. Only
  the path named by the row was being reset, so the deletion stayed staged - and since no
  row named the old path, nothing in the interface could clear it. Unity renames an asset
  together with its `.meta`, so these stranded in pairs. Both halves are now taken out
  together, whether by the button, the context menu or a double-click.

- **New files show `A` instead of `?`.** The question mark is git's internal word for
  "untracked", and it was also the one status code with no colour, so new files appeared
  as grey question marks among coloured rows. Hovering the letter still gives the precise
  meaning: "new, not tracked yet".

- **A renamed row says where the file came from.** The list can only show where it landed;
  the tooltip on the row and on the `R` gives the previous name.

- **Files are indented inside their folder.** A file used to line up under its folder's
  expander rather than under its name, so a folder and its contents read as siblings and
  the tree looked flat.

- **Double-clicking a folder stages or unstages it.** A single click still collapses it,
  now after a 200ms pause - otherwise the first of the two clicks rebuilt the list and the
  second landed on nothing.

- ⚡ **A hidden window polls once a minute instead of every 8 seconds.** One poll is about
  a dozen git processes, and on Windows every process start is inspected by Defender's
  real-time protection, so a minimised window quietly asking "anything new?" turns into a
  constant antivirus load while you work in Unity. Focus polls immediately, and if you are
  waiting on a file - or someone is waiting on you - the fast cadence stays.

- **The New branch dialog always opens with the caret in its field.** `focus()` is a
  request rather than a guarantee: it does nothing while an element is still hidden, and
  anything running afterwards can take focus back. The dialog made one attempt on a 30ms
  timer and never checked the result. Focus is now retried across frames until the field
  really holds it, in every dialog and in the console.

- **History no longer breaks on a repository git cannot read.** When `git log` returned
  something that was not a list - a bad path, a clone still in progress, no commits at all
  - the tab threw and kept showing the previous repository's rows.

## 0.13.4

<!-- short
- **A claim whose file stopped diverging can age out again.** It was being heartbeated forever, so the 72-hour safety valve could never fire on it.
-->

- **A claim whose file stopped differing from the shared branch can expire again.** A claim
  is dropped after 72 hours without an update, and that valve only works while the
  heartbeat is withheld from claims whose file already matches the shared branch. One of
  the two code paths applied that rule and the other did not. While verdicts were not being
  saved the second path was rarely reached, so the omission stayed invisible; 0.13.2 made
  it the common path. The effect: commit, switch to another branch, and the claim was
  renewed every three minutes forever, so the valve never fired on it. Both paths now apply
  the same rule.

## 0.13.3

<!-- short
- **Fixes a claim-releasing bug shipped in 0.13.2.** One unreadable path made a whole batch report every file as absent, releasing claims on work that existed only on your machine. Update now.
- **The lock registry no longer rewrites and re-pushes itself on every tick.**
-->

- **Fixes a defect in 0.13.2 that could release a claim on unshared work. Update
  promptly.**

  The 0.13.2 speed-up computed the hashes of all changed files in one command. It turns
  out `git hash-object` does not skip a path it cannot read: it fails and abandons every
  path after it. That was being read as "the batch returned nothing", which marked every
  file as absent from disk - and to the engine, absent means the edit was reverted and the
  claim can be dropped. One such path is enough: git reports a nested repository or a
  submodule as a single directory entry, and Windows gives the same error for a file held
  open by Unity or Rider. Directories and unreadable paths are now filtered out in advance,
  and a failure resumes at the next path, so one bad path can no longer speak for the good
  ones.

- **The same failure direction in a second place.** When the shared `git diff` failed - a
  broken git-lfs on a Unity project, for instance - an empty result was read as "nothing
  changed" and released the claims of the whole pass. Previously a git error meant "the
  file differs" and the claim was held. The safe direction is restored: on failure each
  file is asked about individually.

- ⚡ **The lock registry no longer rewrites and re-pushes itself on every tick.** The
  verdict cache was keyed partly on the registry's own branch - and publishing a verdict
  moves that branch. Writing the cache therefore invalidated it: every eight seconds all
  records were re-evaluated, rewritten and pushed, on every machine. The registry branch is
  no longer part of the key.

- Three regression tests, one per case, each verified to fail against 0.13.2. The speed of
  0.13.2 is unchanged: at 130 files the lock overview takes 20ms, auto-claiming 1.7s and
  re-evaluation 1.2s.

## 0.13.2

<!-- short
- **130 changed files no longer slow everything down.** The lock summary ran two or three git processes per claim after every action; it now reads a value gc stamps onto the record. Re-evaluating claims after a commit: 36 s -> ~1.3 s. Auto-claiming 130 files: 20+ s -> ~1.6 s.
- **The Push button counts unpushed commits even on a branch with no upstream.**
-->

- ⚡ **130 changed files no longer slow everything down.** Stage, unstage, commit, push and
  discard-with-branch-switch all led to one place: after every action the lock overview ran
  two or three git processes **per claim**. At 130 files that is hundreds of processes per
  click - the ten to thirty seconds that were being reported. The answer ("which branch is
  holding this work") is now worked out where the change-detection cache already lives and
  written into the registry itself, so the overview simply reads it: hundreds of processes
  became 16ms.

- ⚡ **Re-evaluating claims after a commit: 36s to about 1.3s.** A commit moves HEAD, HEAD
  is part of the cache key, so a single commit re-checked all 130 records at roughly six
  processes each. The questions shared by the whole pass - what is on the integration
  branch, what is on the server, the working-tree hashes - are now asked once instead of
  130 times.

- ⚡ **Auto-claiming 130 changed files: over 20s to about 1.6s.** Creating one claim cost
  about ten git processes; the whole batch now takes fewer than thirty. This is the spinner
  that appeared after a discard or a branch switch.

- ⚡ **Registry writes are batched.** Two processes per record (260 for a batch of 130)
  became two for the entire batch.

- **Push counter.** The number of unpushed commits on the Push button now also appears for
  a fresh branch with no upstream, counting commits that have not reached any remote.

- "Files unstaged, but nothing happened" was a stale repaint while the engine was busy with
  that same overview, and should go away along with the delays.

## 0.13.1

<!-- en
- **Claims let go after a push.** Two separate bugs kept them alive: a commit was never re-examined, and an automatic claim could be held forever.
-->

- **Claim'ы наконец отпускаются.** Две независимые причины, обе мои.

  **Первая: коммит вообще не пересматривался.** Быстрая проверка, добавленная в 0.9.9,
  пропускала claim, если не сдвинулись файл на диске и ссылки. Коммит не двигает ни то, ни
  другое - файл после коммита тот же байт в байт. Значит после коммита claim не
  проверялся вовсе. Теперь в ключ входит и HEAD.

  **Вторая, и она держала вечно:** claim, который ни разу не зарегистрировался как
  «файл изменён», считался бронью и не снимался **никогда** - только руками или через 72
  часа. Для ручного Lock это правильно: ты забронировал файл заранее. Для автозахвата -
  нет: он существует ровно потому, что файл изменён, и если этого не случилось, основания
  не было с самого начала.

  Теперь так: **автоматический** claim судится по обычному правилу - файл совпал с общей
  веткой и работа доехала до сервера, значит отпускаем. **Ручной Lock** и файл, который
  тебе передала очередь, остаются бронью до Unlock.

  Пять тестов на это: правка захватывает, коммит держит (работа ещё только у тебя), пуш
  отпускает, автозахват на неизменённом файле не залипает, ручной Lock не трогается.

## 0.13.0

<!-- en
- **Everything got faster at once**: the config the app re-reads on every operation cost ~200 ms and now costs ~0.3 ms.
-->

- ⚡ **Ускорилось всё сразу - fetch, push, pull, stage, unstage, сохранение настроек,
  запуск.** Не потому, что каждое чинили по отдельности, а потому, что все они начинались
  с одного и того же: чтения конфигурации репозитория. Замерено - **199 мс на одно
  чтение**, и оно происходит минимум четыре раза за каждое обновление. Около 800 мс
  накладных расходов на любое действие, включая те, где кроме них ничего и не было.

  Дорогими были ровно два поля: имя владельца и ветка интеграции - оба вычисляются
  запросами к git, и оба почти всегда тут же перекрываются сохранённым конфигом или общей
  настройкой команды. То есть приложение платило за вычисление ответа, который выбрасывало.
  Теперь они считаются, только если их некому дать. Плюс результат сборки конфига живёт
  полсекунды - ровно чтобы схлопнуть четыре одинаковых чтения одного обновления в одно.

  **199 мс → 0.34 мс.** Любая запись настройки сбрасывает память немедленно, и на это есть
  отдельный тест: сохранённое значение обязано быть видно следующему же чтению.

  Сеть быстрее не стала - fetch, push и pull упираются в сервер, и это не в нашей власти.
  Но всё, что вокруг них, перестало стоить почти секунду.

## 0.12.10

<!-- en
- **An ordinary push no longer opens a merge request page** you did not ask for.
-->

- **Обычный пуш больше не открывает страницу мержреквеста.** GitLab печатает «To create a
  merge request, visit ...» **после каждого** пуша ветки - это его постоянный совет, а не
  сообщение о том, что мержреквест создан. В 0.12.5 я стал открывать любую такую ссылку, и
  браузер перехватывал обычный пуш.

  Отсюда же и «странное описание»: GitLab заранее заполняет форму заголовком и текстом
  последнего коммита ветки - ты видел чужую старую работу, потому что страницу вообще не
  должны были открывать.

  Теперь браузер открывается только когда галочка мержреквеста стоит. В остальных случаях
  ссылка просто пишется в консоль - найти её можно, но она ничего не перехватывает.

## 0.12.9

<!-- en
- **Opening a repo or a view syncs immediately** instead of waiting out the poll interval.
-->

- **Открытие репозитория и переход на вкладку теперь сразу синхронизируются.** Раньше при
  переключении менялась только переменная - «какой репозиторий активен», - а первая
  синхронизация ждала таймер: до 8 секунд, плюс 1.5 секунды задержки на холодном старте.

  Всё это время счётчики Pull и Push стояли пустыми, а Coordination показывала то, что
  осталось от прошлого тика. Со стороны это выглядит как «приложение не заметило» - и
  нажатие на All Commits «чинило» ровно потому, что дёргало git вручную.

  Теперь смена репозитория и вход в Coordination или список коммитов запускают
  синхронизацию немедленно. Интерфейс при этом не блокируется: работа идёт на сетевом
  воркере, а экран перерисовывается, когда она доложит.

## 0.12.8

<!-- en
- **Switching back to a tab is instant** - it shows the last known state at once, then refreshes behind it.
- **A first open no longer freezes on a fetch** - the read worker never touches the network.
-->

- **Возврат на вкладку теперь мгновенный.** Раньше переключение пересчитывало всё заново -
  10-18 вызовов git, ~450 мс, даже если вернулся на репозиторий, покинутый две секунды
  назад и не изменившийся. Теперь у каждого пути хранится последнее известное состояние:
  переключение рисует его сразу, а свежие данные подтягиваются в фоне. Как в Fork -
  прочитал один раз, показал мгновенно.

- **Первое открытие репозитория больше не висит на fetch.** При самом первом открытии
  инициализация реестра координации делала `git fetch` к origin - и делала это на
  read-воркере, который по устройству не должен ждать сеть. На недоступном remote это
  блокировало первую отрисовку на ~4 секунды.

  Теперь read-воркер никогда не ходит в сеть: реестр заводится локально пустым и мгновенно,
  а настоящее содержимое подтягивает сетевой воркер на ближайшей синхронизации. Окно, где
  чужие замки ещё не видны, - это первые доли секунды самого первого открытия репозитория,
  и хук всё равно защищает от случайной правки занятого файла.

## 0.12.7

<!-- en
- **Opening a project shows the files ~4x sooner** - it no longer waits on the branch sidebar.
- **Staging a file no longer re-diffs an unrelated open file** - the multi-second freeze on heavy assets is gone.
-->

- **Проект открывается заметно быстрее.** Список файлов - то, ради чего репозиторий и
  открывают, - ждал боковую панель ветвей: сам список готов за ~150 мс, а панель на
  занятом репозитории считается ~560 мс (по ссылке на ветку плюс ahead/behind на каждую).
  Теперь список появляется сразу, а панель дозаполняется за ним.

- **Stage больше не пере-диффит посторонний открытый файл.** Ты стейджишь файл A, а
  открыт тяжёлый `.asset` B - и B заново диффился на каждый стейдж: мегабайты вывода git,
  тут же выброшенные. Отсюда фриз на секунды. Теперь дифф открытого файла перечитывается
  только когда меняется он сам - его статус или список, в котором он лежит.

  Замерено профилировщиком: открытие ~560 → ~150 мс до списка; стейдж перестаёт платить за
  дифф несвязанного файла вовсе.

## 0.12.6

<!-- en
- **A deleted or pushed branch leaves the sidebar on the next tick**, not on your next click.
-->

- **Удалённая ветка пропадает из списка на ближайшем опросе.** Раньше боковой список ветвей
  перерисовывался только при твоём действии - нажал что-нибудь, тогда и обновился. Ветка,
  которую слили и удалили на сервере, висела в списке до следующего клика (те самые
  ~20 секунд).

  Теперь в сводку добавлен дешёвый отпечаток всех ссылок - одна git-команда, - и список
  ветвей перерисовывается ровно тогда, когда ссылки действительно сдвинулись: пуш, fetch,
  удаление ветки. В остальное время лишней работы нет.

## 0.12.5

<!-- en
- **Creating a merge request opens it in the browser** instead of leaving you to find it.
-->

- **Мержреквест теперь открывается в браузере сам.** Раньше после пуша с галочкой в
  GitLab просто появлялась «1» в разделе Merge requests, а ссылку надо было искать
  вручную. GitLab отдаёт её прямо в ответ на push - приложение её ловит и открывает.

  Причина, почему не открывалось: старый разбор ловил только ссылку на **уже созданный**
  мержреквест (`merge_requests/1`), а на свежий push GitLab отвечает ссылкой
  `merge_requests/new?...` - то есть ровно тот случай, ради которого всё и делается, не
  распознавался. Теперь распознаются оба, и если браузер почему-то не открылся, ссылка
  остаётся в уведомлении и в консоли.

## 0.12.4

<!-- en
- **A huge diff is offered, not drawn.** It says how big it is and waits for you to ask.
-->

- **Слишком большой дифф больше не рисуется сам.** Раньше приложение всё равно выводило
  первые тысячи строк - у файлов вроде `SDF.asset` это стена нулей: не ответ на вопрос
  «что изменилось», а тот же неответ, только дольше.

  Теперь панель пишет, **сколько там** («3.2 MB of diff»), поясняет, что в таких файлах
  это в основном вшитые данные, а не написанные кем-то строки, - и предлагает кнопку
  **Load it anyway** для редкого случая, когда посмотреть всё-таки надо.

  Заодно текст такого диффа больше не пересылается между процессами впустую: раньше
  400 КБ отправлялись, чтобы почти сразу быть выброшенными.

## 0.12.3

<!-- en
- **No more ENOENT toast on a deleted file**, and the preview no longer draws twice.
-->

- **Красная ошибка при клике на удалённый файл убрана.** Панель уже справлялась - читала
  версию из последнего коммита, - но тост успевал вылезти раньше: «файла нет» сообщалось
  как сбой связи, а не как обычное положение дел. Для удалённого файла отсутствие рабочей
  копии - это норма, а не поломка.

- **Превью больше не рисуется дважды.** Выбор файла запускал одну отрисовку, а следующее
  за ним обновление списка - вторую для того же файла. Обе очищали панель и обе ждали
  чтения, поэтому обе успевали дорисоваться - отсюда две одинаковые картинки друг под
  другом. Теперь рисует только самая свежая.

## 0.12.2

<!-- en
- **A deleted image is previewed from HEAD**, instead of an ENOENT error.
-->

- **Клик по удалённому файлу больше не выдаёт ошибку.** Превью просило файл у диска, а
  удалённого файла там нет - отсюда красное `ENOENT: no such file or directory` и пустая
  панель.

  Теперь такие файлы читаются из последнего коммита: показывается **та версия, которую ты
  удаляешь**. Это единственное, что вообще можно показать, и заодно именно то, на что
  стоит посмотреть - ты решаешь, убирать ли эту картинку. Под превью подписано
  «being deleted», чтобы удалённый файл не выглядел как существующий.

## 0.12.1

<!-- en
- **Commit is disabled when nothing is staged**, and says why.
-->

- **Кнопка Commit выключена, когда ничего не застейджено** - и в подсказке написано, что
  сделать. Исключение одно: галочка Amend, где смысл может быть как раз в том, чтобы
  поправить сообщение коммита, файлы которого уже в нём.

## 0.12.0

<!-- en
- **A claim is released once the work is pushed**, not once it reaches the integration branch.
- **Pushing is now noticed at all** - the speed cache from 0.9.9 never looked at the server.
-->

- **Замок снимается, как только работа запушена.** Раньше он держался, пока правка не
  доедет до ветки интеграции. Это строже, чем сама задача: claim существует, чтобы работа,
  живущая на одной машине, не была молча перезаписана, - а как только она на сервере, это
  перестаёт быть правдой. Товарищ может её забрать, ветку видно, слита она или нет.

  Работа, которая закоммичена, но **не** запушена, замок держит по-прежнему. Это тот самый
  случай, ради которого всё и сделано.

- **И главное: пуш вообще не замечался.** Ускорение из 0.9.9 пропускало проверку замка,
  если не сдвинулись файл на диске и ветка интеграции. Пуш не двигает ни то, ни другое -
  значит после пуша замок не пересматривался **никогда**. Отсюда три файла, залоченных на
  ветке `UI_Update_#3`, которую давно слили и удалили, при полном отсутствии локальных
  изменений у обоих.

  Теперь в ключ кэша входит и состояние сервера - одна дополнительная git-команда на
  проход, не на файл.

## 0.11.8

<!-- en
- **A merge request no longer pushes your branch onto the target branch.**
- **A rejected push explains itself** in one sentence instead of eleven lines of git hints.
-->

- **Мержреквест больше не пушит твою ветку прямо в целевую.** В окне Push два списка -
  «куда пушить» и «во что делать мержреквест», - и в обоих есть `dev`. Выбор не в том
  означал «залей UI_Update_#3 прямо поверх dev»: ровно то, ради чего мержреквест и
  существует, чтобы не делать. А как только dev ушёл вперёд, git это отклонил - отсюда
  `UI_Update_#3 -> dev (non-fast-forward)`.

  Теперь при создании мержреквеста ветка всегда уходит под своим именем. Выбирать тут
  нечего, поэтому и не спрашивается.

- **Отклонённый пуш объясняет себя одной фразой.** Раньше в уведомление падала стена:
  рефспек, non-fast-forward, четыре строки hint и ссылка на руководство. Всё правда, но
  прочитать в всплывающем окне невозможно, и там не сказано, что именно случилось. Теперь:
  «origin/dev ушёл вперёд с последнего fetch. Сделай Pull и повтори» - или, если целевая
  ветка чужая, предложение открыть мержреквест.

## 0.11.7

<!-- en
- **A file refused once is offered again.** "Not right now" was being remembered as "never", and a text asset walked into a merge unclaimed.
-->

- **Файл, которому один раз отказали, снова предлагается к захвату.** Приложение помнит
  отказы, чтобы не предлагать одни и те же файлы каждые восемь секунд, - но помнило
  **все** отказы до конца сеанса. А среди них есть такие, которые перестают быть правдой:
  «ты сам его разлочил час назад» - до первой правки, «его на секунду держал товарищ» - до
  того, как он отпустит.

  Достаточно было одного «не сейчас», чтобы файл выпал из автозахвата насовсем. Так текст
  и уехал в мерж незалоченным.

  Теперь кэшируются только те отказы, которые не могут измениться: файл принадлежит самому
  приложению, или подходит под твой шаблон в Settings. Всё остальное спрашивается заново.

## 0.11.6

<!-- en
- **Push, pull, fetch and merge requests can ask you to sign in again.** Forbidding the prompt everywhere broke them.
-->

- **Push, pull, fetch и создание мержреквеста снова могут спросить логин.**
  `fatal: could not read Username for https://gitlab.com` - это моя правка из 0.9.1,
  доведённая до абсурда: я запретил git спрашивать учётные данные **везде**, чтобы фоновый
  опрос не копил зависшие процессы, и заодно запретил спрашивать в тот единственный
  момент, когда спросить правильно, - когда ты сам нажал кнопку и сидишь перед экраном.

  Теперь решает не глобальное правило, а то, кто затеял операцию. Фоновый опрос, хуки и
  чтения по-прежнему молчат: их никто не просил, отвечать на их вопросы некому. Push,
  pull, fetch и мержреквест - могут открыть окно входа.

## 0.11.5

<!-- en
- **Unpulled commits are marked by a bar down the edge**, not by a slightly greyer text.
-->

- **Незапуленные коммиты видно сразу.** Серого текста было мало: чуть более тусклая строка
  среди двадцати - это не различие, а оттенок, который замечаешь только сравнивая с
  соседями. То есть ровно та работа, которую пометка и должна была избавить тебя делать.

  Теперь у таких строк полоска по левому краю - это **форма**, она либо есть, либо нет, и
  читается без сравнения. Тем же приёмом отмечают непрочитанные письма, и по той же
  причине. Заголовок коммита стал плотнее по начертанию, но не ярче по цвету: строка
  должна читаться как незакрытое дело, а не перекрикивать двадцать закрытых.

  У своих неотправленных коммитов полоска другого цвета: «моё не ушло» и «чужое не
  забрано» - разные положения дел, и одна метка не должна значить оба.

## 0.11.4

<!-- en
- **No more freeze on a Unity .asset with a texture inside it.** The diff is cut where it is produced.
-->

- **Больше нет фриза на .asset с зашитой текстурой.** `CormorantGaramond-Regular SDF.asset`
  несёт в себе мегабайт данных (`image data: 1048576`), и git выдавал их целиком как
  дифф - строками нулей.

  Ограничение на отрисовку в четыре тысячи строк было, но платилось оно **слишком
  поздно**: мегабайт уже произведён git, передан между процессами и разрезан на массив, и
  только потом почти весь выброшен. Работа делалась полностью и выбрасывалась. Теперь
  обрезка стоит там, где текст рождается.

  Это же лечит и медленный Unstage: после него список перерисовывается и **заново
  запрашивает дифф выбранного файла** - то есть тот же мегабайт ещё раз. Отсюда и
  4-5 секунд на файле, в котором ты отменял всего одну строку.

## 0.11.3

<!-- en
- **Fixes "pathspec undefined" when right-clicking a folder**, and gives folders their own actions.
-->

- **Правый клик по папке больше не ломает git.** Строка папки не несёт пути, а обработчик
  был один на всё - её `undefined` уходил прямо в git, отсюда
  `fatal: pathspec undefined did not match any files`.

- **У папок появились свои действия.** Дерево - это теперь способ читать список, значит и
  действовать надо папками: **Stage folder (N)**, **Unstage folder (N)**, Discard folder,
  Show in File Explorer, Copy path. Стейджить двадцать файлов по одному - не работа.

## 0.11.2

<!-- en
- **Images, audio and video are shown, not printed.** No more thousands of lines of mojibake.
-->

- **Картинки, звук и видео теперь показываются, а не печатаются.** PNG, отрисованный как
  diff, - это несколько тысяч строк каракулей: они ничего не сообщают, долго верстаются и
  хоронят под собой единственное, что было нужно, - как выглядит картинка.

  Изображение показывается на шахматном фоне, поэтому прозрачность читается как
  прозрачность, а не как цвет темы. Под ним - размер в пикселях и вес файла. Для звука и
  видео - проигрыватель.

  Слишком большие файлы не читаются вовсе: смысл в том, чтобы **показать** файл, а
  двухсотмегабайтное видео показать всё равно не выйдет - его чтение только подвесило бы
  приложение ради нечитаемого результата.

## 0.11.1

<!-- en
- **The installer waits for the files to be free**, not for a guessed number of milliseconds.
-->

- **Установщик больше не спотыкается об «Не удалось удалить старые файлы приложения».**
  Процесс, которого больше нет, и файлы, которые уже свободны, - разные вещи: Windows
  какое-то время держит образ отображённым, а антивирус, проверяющий только что закрытый
  75-мегабайтный файл, держит его дольше. Отсюда ошибка на одной установке и её отсутствие
  на следующей.

  Раньше там стояла пауза в 300 мс - догадка о чужом расписании. Теперь установщик задаёт
  настоящий вопрос: открывается ли файл, который он собирается заменить, на запись.
  Заблокированный не открывается, поэтому он ждёт, пока откроется, - до десяти секунд.

## 0.11.0

<!-- en
- **Local Changes is a folder tree now**, with drawn type icons and filled status marks.
-->

- **Local Changes стал деревом папок.** Путь в репозитории - это почти целиком повторение:
  одиннадцать строк, начинающихся с `Assets/_Project/Develop/Scripts/Core/`, говорили одно
  и то же одиннадцать раз и выталкивали за правый край **имя файла** - единственное, чем
  они отличались. Теперь общую часть один раз несёт папка, а строка показывает файл.

  Папки с единственным вложением сворачиваются в одну строку (`Art/Sprites/UI/Game`),
  поэтому глубина стоит строки только там, где что-то реально ветвится. Папку можно
  свернуть щелчком.

- **Иконки типов нарисованы, а не набраны.** Раньше это были символы Unicode, и шрифт без
  нужного глифа рисовал `?` - отсюда колонка вопросиков вместо иконок. Теперь SVG:
  отдельные значки для сцен, префабов и ассетов Unity, картинок, звука, видео и кода.

- **Метки статуса стали цветными квадратами** `M / A / D / R` - буква читается сразу, а не
  как первый символ имени. В подсказке к ней написано словами, что произошло.

## 0.10.7

<!-- en
- **A half-written commit message survives** an update, a restart, and switching repositories.
- **Long diff lines wrap** instead of running off the right edge.
-->

- **Недописанное сообщение коммита больше не пропадает.** Обновление, перезапуск или
  переход на другой репозиторий стирали его - а это обычно самое обдуманное, что есть на
  экране. Черновик хранится отдельно для каждого репозитория и живёт, пока не станет
  коммитом.

- **Длинные строки в панели diff переносятся, а не обрезаются.** Текст был на месте - за
  горизонтальной полосой прокрутки, которую никто не догадывается тянуть, читая файл
  сверху вниз. Перенос идёт с висячим отступом, поэтому продолжение строки видно как
  продолжение, а не как новую строку.

## 0.10.6

<!-- en
- **Long line lists are cut at ten**, with the full list on hover.
-->

- **Длинные списки строк обрезаются на десяти.** Семнадцать номеров у `IceWallMesh.cs`
  растягивали строку на всю панель и выталкивали кнопки за край, а семнадцатый номер никто
  не читает: список отвечает на вопрос «какая часть файла», и десять диапазонов отвечают
  на него не хуже сорока. Дальше - одно слово `etc.`

  Полный список остался на расстоянии наведения мыши, до пятидесяти диапазонов, а сверх
  того подписано, сколько их всего.

## 0.10.5

<!-- en
- **A file you once unlocked can be auto-claimed again** as soon as you edit it.
-->

- **Файл, который ты когда-то разлочил вручную, снова захватывается - как только ты его
  тронул.** Раньше исключение автозахвата было вечным и невидимым: сцена, отданная или
  разлоченная месяц назад, больше не лочилась никогда, и в интерфейсе ничего не объясняло,
  почему именно она одна среди одиннадцати изменённых файлов без значка.

  Смысл исключения - чтобы опрос не залочил файл обратно через секунду после Unlock.
  Поэтому оно теперь живёт ровно до следующей правки этого файла: изменил - значит
  работаешь над ним, и claim возвращается.

## 0.10.4

<!-- en
- **Spaces in a branch name really do become underscores now.** The rule shipped twice broken.
-->

- **Пробелы в имени ветки наконец заменяются.** В 0.10.2 правило было написано дважды
  сломанным: обратный слэш потерялся при вставке, и вместо пробелов заменялась **буква s**
  - а строкой ниже стоял второй обработчик того же события, который молча затирал первый
  целиком. `oninput` - это свойство, а не список слушателей: присвоил дважды - остался
  последний, первый не выполняется никогда, и нигде ни одной ошибки.

  Теперь обработчик один, и есть тест, который падает с номерами обеих строк, если кто-то
  снова назначит одно и то же событие дважды.

## 0.10.3

<!-- en
- **A .meta file now sits under the asset it belongs to** in the claim lists.
-->

- **Файл .meta встал под своим ассетом.** Unity пишет мету рядом с каждым ассетом, они
  всегда ходят парой - а при сортировке по пути между ними попадало всё, что оказалось
  между ними по алфавиту. Так `portraits 108x121.png` и его мета разъезжались на разные
  концы одного списка.

  Теперь мета идёт сразу под ассетом, с отступом и уголком, и тише по цвету - это файл-
  спутник, и приходят смотреть почти всегда не на него. Это по-прежнему **отдельный claim**
  со своей кнопкой Unlock; изменилось только то, что теперь видно, к чему он относится.
  Мета без своего ассета в списке остаётся на своём месте.

## 0.10.2

<!-- en
- **Fixes the crash on opening Coordination** in 0.10.0.
- **Spaces in a branch name become underscores as you type.**
-->

- **Чинит падение при входе в Coordination** («LockService[...] is not a function»).
  Добавляя передачу файлов, я вписал операции в таблицу маршрутов и забыл вписать их в сам
  объект, который вызывает приложение. Проверка на это существовала - но смотрела на
  движок, где методы были с самого начала, а не на прокси, где их не было. Теперь
  проверяются оба.

- **Пробел в имени ветки сразу становится подчёркиванием.** git пробелы в ссылках
  запрещает, поэтому набранный пробел может быть только опиской на пути к разделителю.
  Ругаться постфактум - значит заставить вернуться и перепечатать; замена по ходу набора
  даёт тот же ответ в момент, когда он полезен.

## 0.10.1

<!-- en
- **Read-only fields stop pretending to be inputs** - Starting from, and the version in Settings.
- **Show in File Explorer** on files, and a full menu on the project tab.
-->

- **Поля, в которые нельзя писать, больше не выглядят как поля ввода.** «Starting from» в
  окне новой ветки и номер версии в настройках были рамкой с утопленным фоном - это
  обещание места для курсора, и клик по нему обещание нарушал. Теперь это просто текст.

- **По правой кнопке на файле: «Show in File Explorer»** - открывает папку и выделяет сам
  файл, - и «Copy path». Координация целыми днями говорит про пути, а посмотреть на путь
  было нельзя.

- **По правой кнопке на вкладке проекта:** Open in File Explorer, Copy path, Close, Close
  others, Close all. У Close подписано, что закрывается вкладка, а не папка - рядом с
  путём это читается двусмысленно.

## 0.10.0

<!-- en
- **Hand off now moves the file itself**, over a ref of its own - no commits, no branches, no pull.
- **Incoming files** panel in Coordination, with conflicts resolved by choosing.
-->

- **Hand off теперь передаёт сам файл.** Не коммитом, не веткой и без pull: рабочая копия
  уезжает в собственную ссылку `refs/gitconnector/transfer`, а на той стороне
  выкладывается прямо в рабочее дерево - и появляется в **Local Changes обычным
  незакоммиченным изменением**. В истории проекта не остаётся ничего: тесты проверяют, что
  ни одна ветка не сдвинулась и ни одной новой не появилось.

  У отправителя файл **уходит из Local Changes** - работа оказывается в одном месте, у
  того, кому её отдали, а не живёт в двух копиях сразу.

- **В Coordination появилась панель «Incoming files»**: что передаётся, от кого, какого
  размера и с какой запиской. Пустой не показывается.

- **Конфликты решаются выбором.** Если у получателя есть свои несохранённые правки того же
  файла, приложение не перезаписывает их молча: строка помечается, кнопка становится
  **Take theirs** и предупреждает, что своя версия не восстановится, рядом - **Keep mine**.

## 0.9.12

<!-- en
- **No more wip commits on dev.** Delivering a hand-off by committing to the shared branch is withdrawn.
-->

- **Больше никаких «wip: handing over…» в dev.** Доставка отданного файла коммитом в
  текущую ветку была неправильным транспортом дважды: она писала мусор прямо в общую
  историю, и получить один файл означало притянуть ветку.

  Историю чинить дороже всего, поэтому опция убрана сразу, не дожидаясь замены. Hand off
  пока передаёт только claim, и окно прямо говорит, что незакоммиченные изменения с ним
  не уезжают.

  Замена - боковая ссылка: коммит одного файла в `refs/gitconnector/handoff`, пуш только
  этой ссылки, а на той стороне fetch и выкладка этого пути в рабочее дерево, где он
  появляется обычным незакоммиченным изменением в Local Changes. Без коммита в общую
  ветку и без pull.

## 0.9.11

<!-- en
- **A handed-over claim now tells you to pull**, with the button in the row.
-->

- **Переданный claim теперь говорит, что работу надо забрать.** Файл-призрак получался
  так: товарищ отдал claim и запушил работу, у тебя на кнопке Pull загорелась единица - а
  в списке ничего про это не было сказано. Claim это право править, а не содержимое:
  работа лежит на сервере, пока её не заберёшь.

  Теперь строка такого claim пишет **«handed to you - pull to get the work (N to pull)»**
  и рядом стоит кнопка **Pull**. Уведомление о переходе файла тоже больше не
  заканчивается на «теперь твой».

## 0.9.10

<!-- en
- **The open view updates on its own again.** A refresh arriving while another was running was thrown away, not queued.
-->

- **Открытая вкладка снова обновляется сама.** Чтобы увидеть свежее состояние, приходилось
  уйти на другую вкладку и вернуться - потому что этот путь перерисовывает вид
  безусловно, а фоновый цикл к нему не доходил.

  Виноват мой же страж от наложения из 0.9.1: он **выбрасывал** обновление, если
  предыдущее ещё шло. Опрос идёт по таймеру, поэтому любой проход дольше интервала
  превращал все следующие тики в пустышки, и картинка замирала. Теперь запрос, пришедший
  во время работы, запоминается и выполняется один раз в конце - экран всегда сходится к
  текущему состоянию, а работа не копится.

## 0.9.9

<!-- en
- **Hand off can send the file, not just the claim.** A claim is permission; the bytes stay on your machine until pushed.
- **Sync is 5.6x faster** on a repository with many held claims.
-->

- **Hand off теперь может отдать и сам файл.** Claim - это право править, а не содержимое:
  незакоммиченные изменения физически лежат только на твоей машине. Поэтому получатель
  видел замок, но не работу.

  Если у отдаваемого файла есть изменения, в окне появляется галочка **«Send my changes
  too»** - она коммитит именно этот файл и пушит, и только после успешного пуша передаёт
  claim. Не удалось отправить - не передаётся ничего: claim без работы хуже, чем
  отсутствие claim. Галочку можно снять, тогда приложение прямо скажет, что изменения
  остались только здесь.

- **Синхронизация быстрее в 5.6 раза** там, где замков много. Решение «закончен ли claim»
  стоит несколько вызовов git, и оно принималось для каждого удерживаемого файла на каждом
  тике - при пятидесяти замках это сотни процессов каждые 8 секунд. Замерено на 40
  замках: **13.4 с → 2.4 с**.

  Ответ зависит ровно от двух вещей: байтов файла и того, куда указывает ветка интеграции.
  Обе - одно дешёвое чтение, и пока ни одна не сдвинулась, прошлый вердикт остаётся в
  силе. Плюс ветка интеграции читается один раз на проход, а не по разу на каждый замок.

## 0.9.8

<!-- en
- **Hand off now means now**, even when the file is still dirty.
- **The app checks every 2 seconds while somebody is waiting**, instead of every 8.
-->

- **Hand off передаёт сразу.** Если файл ещё изменён, замок раньше оставался у отдающего с
  пометкой «отдам, когда закончу», а получатель сидел в очереди - со стороны это выглядит
  как несработавшая передача. Причина у старого поведения настоящая (отдать грязный файл -
  это возможный конфликт при мёрже), но решать это тому, кто отдаёт. Теперь замок уходит
  сразу, а про незакоммиченные изменения приложение просто говорит.

- **Пока кто-то ждёт, опрос идёт раз в 2 секунды вместо 8.** Восемь секунд - разумно для
  «не изменилось ли чего». И совсем неразумно ровно в ту минуту, когда стоишь в очереди и
  смотришь на строку, которая должна вот-вот освободиться: товарищ отменил правку, а ты
  успеваешь усомниться, работает ли приложение вообще. Ожидание - это состояние, про
  которое приложение знает, поэтому в нём оно и торопится, а в остальное время нет.

## 0.9.7

<!-- en
- **Fixes the broken layout in 0.9.6** - the Settings footer was gone and a stray heading appeared under the commit box.
-->

- **Чинит сломанную вёрстку из 0.9.6.** Удаляя вкладку Team, я срезал на один закрывающий
  тег больше, чем нужно. Браузер на это не ругается - он молча переподчиняет всё, что
  идёт следом. Отсюда пропавший футер с настройками и осиротевший заголовок «Protected
  branches» под полем коммита.

  Ни одна проверка этого не заметила: id на месте, переменные CSS определены, всё
  «проходит». Поэтому теперь тест разбирает разметку и требует, чтобы каждый закрывающий
  тег закрывал именно то, что открыто - с указанием места. Убрал один тег обратно для
  проверки: тест падает с «</main> closes <section>».

## 0.9.6

<!-- en
- **A merged claim is retired by whoever notices**, not only by the machine that made it.
- **A teammate branch no longer pins your claim open.**
-->

- **Замок, чья работа уже влита, снимает любой, кто это заметил.** Раньше снять claim
  могла только та машина, что его поставила - она одна видит своё рабочее дерево. Значит
  товарищ смержил всё и ушёл (или у него старая версия) - и 50+ файлов заперты для
  остальных навсегда.

  Но claim хранит байты, которые произвела работа, а «лежат ли эти байты в ветке
  интеграции» - факт про общий репозиторий, видимый всем. Когда лежат - работа общая,
  и claim закончен, независимо от того, запущено ли приложение владельца. Ничего не
  угадывается: claim без записанного содержимого или с содержимым, которого нет в общей
  ветке, не трогается вовсе.

- **Чужая ветка больше не держит твой замок открытым.** Поиск работы шёл по всем веткам,
  включая чужие: ветка товарища, случайно несущая те же байты, удерживала claim и
  называлась в интерфейсе - «held until origin/Dani/feature-4 reaches dev». Теперь
  смотрим только свои ветки плюс удалённую копию той, где работа велась: запушить ветку и
  удалить локальную, пока открыт мержреквест, - обычное дело.

## 0.9.5

<!-- en
- **The Team tab is gone**, along with the GitLab integration and the token it needed.
-->

- **Вкладка Team удалена** вместе с интеграцией GitLab и токеном, который она требовала.
  681 строка кода минус: клиент GitLab, хранение токенов, роли, защищённые ветки, запросы
  доступа.

  Защищённые ветки на сервере это никак не трогает: GitLab по-прежнему отклоняет push в
  `main` независимо от того, знает ли о нём приложение. Убрано только отображение.

  Сохранённый токен, если он был, больше не попадает в интерфейс настроек.

## 0.9.4

<!-- en
- **The integration branch cannot be set on one machine only.** If the team cannot be told, nothing changes.
-->

- **Ветку интеграции больше нельзя поставить себе одному.** В проекте она одна на всех, и
  теперь это не соглашение, а свойство: если реестр недоступен и команде сообщить не
  вышло, изменение отменяется целиком - и на этой машине тоже.

  Раньше значение писалось локально даже при неудавшемся пуше, и результат сообщался как
  успех. Одной минуты без сети хватало, чтобы получить ровно то расхождение, ради
  предотвращения которого настройка и стала общей: у одного `dev`, у другого `main`, и
  тот, кто ошибся, держит все замки вечно.

## 0.9.3

<!-- en
- **One row per claimed file.** A claimed script had two records and both were listed.
- **A teammate resolving against the wrong branch is now named** instead of guessed at.
-->

- **Один файл - одна строка в YOUR CLAIMS.** У занятого скрипта две записи: сам claim и
  построчная для тронутых строк. Обе показывались, поэтому `Entity.cs` стоял дважды, и
  счётчик писал 2 для одного файла.

- **Видно, если у товарища другая ветка интеграции.** Каждая запись теперь несёт ветку той
  машины, что её написала, и в списке участников рядом с человеком появляется
  предупреждение: «resolving against main». Это не косметика - у такой машины **ни один
  замок никогда не освобождается**, а единственным симптомом раньше был чужой вопрос,
  почему файл не отпускает.

## 0.9.2

<!-- en
- **The Claude Code engine now updates with the app.** It was written once, at Enable, so
  every hook fix since then shipped to a directory nothing read.
- **Locking a script no longer shuts it.** Only Full Lock does, and it can be handed back.
- Full Lock / Lite Lock on the right-click menu.
-->

- **Движок для Claude Code наконец обновляется вместе с приложением.** Claude Code
  запускает не код приложения, а копию в `~/.claude/gitconnector-engine` - и эта копия
  писалась ровно один раз, при нажатии «Enable». Всё, что чинилось в хуках после этого,
  уезжало в каталог, который никто не читает: исправления были настоящие,
  протестированные, выпущенные - и мёртвые при доставке. Именно поэтому `Entity.cs`
  продолжал блокироваться после починки.

  Теперь при запуске приложение сверяет версию копии со своей и обновляет её.

- **Замок на скрипте больше не закрывает файл целиком.** Ты правишь три строки в
  `Player.cs` - товарищ должен спокойно править 900-ю: git сам сливает непересекающиеся
  правки, а построчные записи и так защищают именно те строки, которых ты касался.

  Закрыть файл полностью теперь отдельное решение: правой кнопкой - **Full Lock**. Вернуть
  обратно - **Back to Lite Lock**, там же. У сцен, префабов и текстур выбора нет: git их не
  сливает, поэтому любой замок на них по-прежнему стена.

  Заодно приложение и хук перестали расходиться: карта замков считала чужой файловый claim
  блокирующим, хотя хук его пропускал. Теперь правило одно на двоих.

## 0.9.1

<!-- en
- **Line-level locks work again.** An edit's own range was reported as the whole file, so it overlapped every claim.
- **Git never waits for a person.** An expired credential left one stuck process per poll - hundreds within hours.
- The Coordination tab no longer runs four git commands every 8 seconds.
- The console no longer keeps every line forever.
-->

- **Построчные замки снова работают.** Координация показывала, что NeTBoyBot держит строки
  38, 318 и 331 в `Entity.cs`, а любая правка этого файла отбивалась - даже в другом его
  конце. Проверка пересечения была исправна; врал **твой собственный диапазон**: хук
  сообщал `1-1000000000`, а такой пересекается с чем угодно.

  `Write` считался «весь файл» по определению - теперь содержимое на диске сравнивается
  с тем, что записывают, и берутся только отличающиеся строки. А поиск фрагмента
  спотыкался о переводы строк: на диске CRLF (любой Unity-проект на Windows), в запросе
  LF - совпадения не было, и код уходил в осторожный ответ. Теперь обе стороны
  нормализуются.

- **Git больше никогда не ждёт человека.** Когда сохранённый пароль к GitLab истёк, каждый
  опрос оставлял процесс, намертво вставший на запросе учётных данных, - и через 8 секунд
  запускался следующий. Замерено: **535 висящих git и 205 брошенных credential-manager**
  за два часа, машина еле шевелилась.

  `GIT_TERMINAL_PROMPT=0` стоял ровно на одном вызове. Теперь на каждом, вместе с
  `GCM_INTERACTIVE=never`: первое запрещает спрашивать самому git, второе - его хелперу
  с отдельным окном. Сохранённые данные при этом работают. Та же команда падает за секунду.

  Плюс таймаут теперь убивает всё дерево процессов: раньше он снимал только сам git, а его
  дети оставались жить открепившимися.

- **Вкладка Coordination больше не гоняет git по кругу.** Статус хука - это четыре вызова
  git, и они шли на каждом опросе: около 1800 процессов в час, 14 000 за рабочий день,
  чтобы перечитать три вещи, которые меняются только когда их кто-то меняет.

- **Консоль перестала копить строки без предела.** Сторож зависаний писал туда строку на
  каждую долгую операцию, а каждая запись перерисовывала всю высоту: 3.6 мс на тысяче
  строк и 177 мс на пятидесяти тысячах. Детектор зависаний, достаточно громкий, чтобы
  вызывать зависания, о которых сообщает.

- Уведомление держателю замка теперь называет человека, а не считает: вместо
  «1 person(s) queued» - «Dani is waiting for Entity.cs».

## 0.9.0

<!-- en
- **Locks now release when the work is shared, not when you switch branches.**
- **The commit guard installs itself** and catches deletes and renames, not only edits.
- Team is one card instead of four strips of prose, with avatars and roles.
- Amend has a tooltip; the hook status is finally green.
-->

- **Замок освобождается, когда работа стала общей - а не когда ты переключил ветку.**
  Раньше проверялось «совпал ли файл с общей веткой». Коммит в feature-ветку, пуш,
  `git checkout main` - и файл на диске совпадает с main, замок снимался, а товарищу
  показывалось, что сцена свободна, пока изменения лежали неслитыми. Ровно та беда,
  ради которой всё это и написано, устроенная самим механизмом.

  Теперь опорой служит **содержимое**, записанное пока файл ещё отличался. Лежит оно на
  общей ветке - работа влита, любым способом: merge, fast-forward, squash, rebase. Не
  лежит - ищем по веткам: нашлось - работа есть и не влита, держим; не нашлось нигде -
  откатили, отпускаем.

  В Coordination у такого замка подписано, какой ветки он ждёт, и рядом кнопка. И он
  теперь может протухнуть по сроку: heartbeat раз в 3 минуты сдвигал отсчёт до 72 часов
  вперёд, так что застрявший замок не истекал никогда.

- **Хук ставится сам** при открытии репозитория - с уведомлением, потому что молча
  появившееся неотличимо от того, что было всегда. Если ты его удалил, автоустановка не
  вернёт: приложение, восстанавливающее удалённое тобой, слушать перестают.

  И он наконец ловит то, что важнее правок: **удаление и переименование** чужого
  залоченного файла проходили молча. Пути с пробелами (`Assets/Scenes/Main Menu.unity`)
  не защищались вообще. Слияние чужой работы больше не блокируется - в merge-коммите
  числятся все файлы входящей ветки, то есть все её claim'ы.

  Установка чинена там, где она врала: из worktree и при `core.hooksPath` файл писался
  туда, куда git не смотрит, а приложение рапортовало «installed».

- **Вкладка Team переделана.** Четыре подряд идущие полосы текста оттесняли людей ниже
  сгиба. Теперь одна карточка: кто ты, какая роль, сколько человек; объяснение - в
  `(!)`, как везде. У людей появились аватары, роли сгруппированы.

- Мелочи: у **Amend** появился тултип; статус хука пишется зелёным - правило существовало
  только для строки Claude Code, поэтому две соседние строки об одном красились по-разному.

## 0.8.7

<!-- en
- **Two tooltips were cut off mid-sentence.** A quote inside a quoted attribute ends it,
  so the text stopped at "and " and the rest was swallowed silently.
- A test now checks every tooltip in the app for the same mistake.
-->

- **Две подсказки обрывались на полуслове.** Двойная кавычка внутри атрибута в кавычках
  закрывает атрибут - поэтому текст про хук заканчивался на «It never blocks on error,
  and », а всё после `"git commit --no-verify"` браузер молча разобрал как имена
  атрибутов. Та же поломка была в подсказке про stash при checkout.

  Ошибка совершенно бесшумная: разметка валидна, ничего не падает, а по исходнику текст
  выглядит целым. Поэтому теперь есть тест, который проверяет **все** атрибуты
  `title`, `placeholder`, `alt` и `aria-label` в приложении - и он падает, если
  вернуть эту ошибку обратно.

## 0.8.6

<!-- en
- **Access tokens are no longer listed as teammates.** GitLab counts each one as a project
  member, which is why three colleagues named "OwnerToken" appeared.
- **The roster is grouped by role** - Owners, Maintainers, Developers - instead of one flat list.
- A project token no longer reports its own role as if it were yours.
-->

- **Токены больше не сидят среди людей.** GitLab считает каждый access token участником
  проекта: под него заводится бот, и через API он приезжает в том же списке, что и люди.
  Отсюда трое коллег с именем «OwnerToken». В веб-интерфейсе они лежат на отдельной
  странице, поэтому там это не бросается в глаза.

  Теперь они не в списке, но и не выброшены: рядом с заголовком «Members» стоит
  «· 3 access tokens», а в подсказке - какие именно и с какой ролью. Токен с правами
  Owner знать полезно, просто это не человек.

  Заодно из списка ушли заблокированные и удалённые аккаунты - отозванный токен оставляет
  своего бота, пока GitLab его не уберёт.

- **Список разбит по ролям:** Owners, Maintainers, Developers, и так далее сверху вниз.
  Кто что решает - первый вопрос к команде, а плашка в конце строки заставляла собирать
  ответ чтением. Кого не удалось сопоставить с аккаунтом GitLab, попадают в отдельную
  группу внизу, а не притворяются безролевыми.

- **Токен проекта больше не выдаёт свою роль за твою.** Вместо «You are project_…bot -
  Owner» теперь честно: «Signed in with a project token - Owner on … · that is the
  token's role, not yours».

## 0.8.5

<!-- en
- **The GitLab token can be replaced or removed.** Storing one used to hide the only input,
  so a token that worked but belonged to the wrong account was a dead end.
- Team now shows which host the token is stored for, and who it signs you in as.
-->

- **Токен GitLab теперь можно заменить или удалить.** Раньше сохранённый токен прятал
  единственное поле ввода - и токен, который работает, но принадлежит не тому аккаунту,
  оказывался тупиком. Ровно та ситуация, в которую упирался project access token.

  На вкладке Team появилась строка «Token stored for gitlab.com · signed in as …» с
  кнопками **Change token** и **Disconnect**. Отключение забывает токен на этой машине и
  убирает роли и защищённые ветки из Team - на координацию, замки и git это не влияет
  никак.

- Там же подписано, что токен хранится **на хост**, а не на проект: один токен для всех
  проектов на этом GitLab, и в общий реестр он не попадает.

## 0.8.4

<!-- en
- **No more "Request access" on a project you own.** The app now tells a missing project
  apart from a missing membership - GitLab answers 404 to both.
- **Project access tokens are named as what they are:** a bot belonging to one project.
- Fixed "active active 3 min ago", and being shown as away while using the app.
-->

- **Больше никакой кнопки «Request access» на своём же репозитории.** GitLab отвечает
  `404` и на «ты не участник», и на «этот токен вообще не видит такой проект» - он
  скрывает само существование проектов, к которым нет доступа. Приложение спрашивало
  только про участие, поэтому вторую причину показывало как первую. Теперь сначала
  проверяется, виден ли проект, и предложение запросить доступ появляется, только если
  GitLab **показал** проект и определённо ответил, что тебя в нём нет.

- **Токен проекта теперь называется тем, чем является.** Project/group access token - не
  человек: GitLab заводит под него бота, который состоит ровно в одном проекте. Отсюда и
  `project_84583184_bot_…` на чужом проекте. Теперь приложение распознаёт такой токен,
  говорит, какому проекту он принадлежит, и предлагает personal access token.

- Мелочи: пропало «active active 3 min ago», и ты больше не показываешься как `away`,
  пока сидишь в приложении.

## 0.8.3

<!-- en
- **The integration branch is now a team setting.** Set it once and everyone follows it.
- Teammates whose own copy pointed at the wrong branch were holding every lock forever.
- The Coordination bar says who set it, and whether it has reached the team yet.
-->

- **Ветка интеграции стала общей настройкой команды.** Раньше она лежала в личном
  `config.json` каждой машины - и это была ошибка. Она решает, когда замок
  освобождается: claim снимается, как только файл перестаёт отличаться от неё. Если
  команда мержит в `dev`, а у кого-то стоит `main`, то его файлы **никогда** не
  перестают отличаться - и он держит все свои замки вечно, включая те, к которым
  не притрагивался неделями.

  Это не настройка вкуса: если две машины расходятся в ней, они расходятся в том,
  закончена работа или нет. Теперь значение публикуется в реестр координации - выбрал
  один раз, и оно действует у всех. Локальный `config.json` при этом не трогается,
  так что старое значение никуда не пропадает.

- **В панели Coordination видно, откуда взялось значение:** «team setting · by GrandMax»
  или «not shared with the team yet», если его ещё никто не опубликовал.

## 0.8.2

<!-- en
- **Team works without a token** and lists everyone the app has seen, not only GitLab members.
- **Pull defaults to the branch you are on**, instead of the first one alphabetically.
- **The commit list updates right after a pull** instead of when the view is next opened.
- **The sidebar is grouped** into Repository and People.
-->

- **Вкладка Team больше не требует токен.** Ты был прав: доступ к приватному репозиторию
  и есть членство в команде, и приложение его не выдаёт. Теперь Team показывает всех, кого
  видела координация, - поэтому NeTBoyBot, который был в Coordination, но отсутствовал в
  Team, теперь на месте.

  Подключение GitLab стало **необязательным дополнением**: оно добавляет роль каждого и
  список защищённых веток, то есть ровно то, что может сказать только сервер. Без него
  экран работает и показывает команду.

- **Pull подставляет ветку, на которой ты сейчас.** Список веток приходит без префикса
  `origin/`, а искал я в нём `origin/dev` - совпадения не было никогда, и выбиралась
  первая по алфавиту.

- **Список коммитов обновляется сразу после пула.** Серый текст непринятых коммитов
  оставался серым до перезахода во вкладку: после пула перерисовывались только Local
  Changes и Coordination, а история - нет.

- **Боковое меню разделено** на «Repository» (изменения и коммиты) и «People» (команда и
  координация). Это два разных вопроса: первый задают постоянно, второй - редко и про
  других людей. В одном списке они выглядели как четыре равные кнопки, и редкие мешались
  под руками у частых.

## 0.8.1

<!-- en
- **SHA and parents now sit under the date**, above the commit message, as in Fork.
-->

- **SHA и родители переехали под время**, а название и описание коммита - под них. Порядок
  теперь как в Fork: кто и когда, потом опознавательные строки, потом сообщение.

- Ради этого пришлось подвинуть остальное: три строки метаданных выше сообщения означают,
  что описание начинается ниже, и на обычном окне оно уезжало за край. Отступы поджаты, а
  доля панели с файлами уменьшена - теперь описание начинается в видимой части.

  Честно про размен: на окне 1280x800 панель деталей высотой 275 пикселей вмещает либо
  метаданные с началом описания, либо три строки файлов - не то и другое сразу. Выбрал
  первое, раз речь шла именно о порядке. Число файлов видно в заголовке, список
  прокручивается, а панель можно растянуть.

## 0.8.0

<!-- en
- **Coordination now reaches people who never open this app**: an optional git hook warns before committing over someone else's claim, in Fork or the terminal too.
- **It fails open** and never blocks on error; "git commit --no-verify" always skips it.
-->

- **Координация наконец работает и для тех, кто не открывает это приложение.** Это было
  самой большой дырой: Даня открывает Fork, коммитит поверх чужого лока, и никто не
  узнаёт до самого мержа. Приложение об этом просто не знало.

  Теперь в Coordination есть кнопка, которая ставит git-хук в репозиторий. Хук
  предупреждает перед коммитом файла, который занят кем-то другим - в Fork, в консоли,
  где угодно, потому что хуки выполняет любой git-клиент.

- **Хук устроен так, чтобы его не хотелось удалить:**
  - При любой неполадке он **пропускает коммит**. Нет реестра, не читается индекс, нет
    нужной программы - коммит проходит. Хук, который мешает работать, когда что-то просто
    не так, удаляют первым же делом.
  - Работает без сети и без Node: только git и обычный shell. Люди, которых он защищает,
    - как раз те, у кого ничего из этого не установлено.
  - Блокирует только **захват файла целиком**. Построчные локи он не трогает: git и сам
    сливает непересекающиеся правки.
  - `git commit --no-verify` его пропускает - так устроен git, и хук на это повлиять не
    может. Поэтому он защищает от ошибки, а не от намерения, и в сообщении так и сказано.
  - Чужой pre-commit хук не перезаписывается: он может быть тем, что запускает ваши тесты.

- **В реестр добавлен плоский список активных локов.** Настоящие записи - это JSON под
  именем в виде хеша пути, годный только для этого приложения. Теперь те же факты
  записываются ещё и построчно, чтобы их мог прочитать хоть grep. Пишется в том же
  коммите, что и сами записи, - разойтись они не могут.

## 0.7.0

<!-- en
- **New Team tab**: who has access to this project and what the server lets them do, read from GitLab.
- **Protected branches are shown** - the push rules that hold no matter which git client is used.
- **Request access**, and approve requests, without leaving the app.
-->

- **Появилась вкладка Team.** Там видно, у кого есть доступ к проекту и что сервер
  позволяет каждому: роли берутся из GitLab, а не придумываются приложением.

- **Показаны защищённые ветки** - кто может пушить в каждую и кто мержить. Это
  единственные правила, которые держатся **независимо от программы**: сервер отклонит
  push хоть из нашего приложения, хоть из Fork, хоть из консоли.

- **Запрос доступа и его одобрение** прямо в приложении. Человек без роли видит кнопку
  «Request access», у того, кто может одобрять, заявка появляется в списке.

- **Токен остаётся на твоей машине.** Он не попадает в общий реестр и не отдаётся
  интерфейсу обратно: приложение знает только, что токен для этого хоста задан. Токен к
  тому же не может дать больше, чем роль его владельца в GitLab, - то есть приложение
  физически не способно выдать кому-то прав больше, чем у него уже есть.

  Отдельно: если токен не может прочитать список участников, так и написано - «не
  участник» или «не тот доступ у токена», а **не** «прав нет». Иначе опечатка в
  настройке токена молча понижала бы админа до бесправного.

  Дальше - правила координации (локи, хендоффы, интегрирующая ветка). Они живут во
  вкладке Coordination и по своей природе договорённость, а не запрет: любой, кто может
  писать в реестр, может там всё. Это будет сказано в интерфейсе прямо, а не спрятано.

## 0.6.13

<!-- en
- **The commit graph is no longer clipped** at the left edge.
- **Only the detail tab you are looking at is built**, instead of all three at once.
-->

- **Граф веток больше не обрезается.** Замер: колонка 28 пикселей, но у ячейки 6 из них
  уходит на внутренний отступ - под рисунок оставалось 22, а рисовался он на все 28.
  Крайняя линия и кружок вылезали ровно на эти 6 пикселей и срезались краем интерфейса.
  Теперь ширина колонки считается вместе с отступом.

- **Вкладки Commit / Changes / File Tree строятся по требованию.** Раньше при выборе
  коммита рисовались все три сразу: на коммите с 1900 изменённых файлов это 1900 строк
  дважды плюс лишний запрос к git за подробностями, которые ты, может, и не открывал.
  Теперь строится только видимая, остальные - когда переключишься, и один раз.

  Само переключение, кстати, стоит 0 мс - я это замерил, прежде чем что-то менять.
  Тормозила не смена вкладки, а работа, которую я делал заранее и напрасно.

- Длинные списки файлов больше не считают то, что за пределами экрана.

## 0.6.12

<!-- en
- **The download bar now visibly reaches 100%** before the install screen replaces it.
- **Fetch asks which remote** only when there is more than one.
- **Unpulled commit text is dimmer**, as far as it can go and stay readable.
- **A stall watcher** records when the UI is blocked, so a frozen field can be diagnosed.
-->

- **Полоса загрузки теперь видимо доходит до 100%.** Раньше окно переключалось на
  установку в тот момент, когда приходило событие "скачано", и полоса до конца просто не
  дорисовывалась. Это не искусственная задержка: загрузка действительно завершена, просто
  последний кадр реального измерения больше не выбрасывается.
- **Fetch спрашивает, откуда тянуть, только если remote больше одного.** С единственным
  origin вопрос имеет ровно один возможный ответ, и он не задаётся - как и раньше.
  Появилась галочка "Fetch all remotes".
- **Текст непринятых коммитов ещё темнее** - настолько, насколько можно, оставаясь
  читаемым. Просили на 20-30%, но это дало бы 2.92:1, а на таком контрасте текст уже не
  читается, а угадывается. Взял предел: 4.60:1 в тёмной теме, 4.41:1 в светлой.
- **Добавлен сторож зависаний.** Если интерфейс заблокирован дольше четверти секунды -
  ровно то, из-за чего не набирается текст в полях, - это пишется в консоль приложения.
  Раньше такое не оставляло следов, и разбирать было нечего.

## 0.6.11

<!-- en
- **The commit date now sits under the author name**, not pushed to the far right.
-->

- **Дата коммита переехала под имя автора.** Раньше её отжимало к правому краю панели -
  то есть ровно настолько далеко от имени, к которому она относится, насколько это
  вообще возможно. Лишняя строка компенсирована отступами: описание коммита по-прежнему
  видно без прокрутки на обычном окне, перемерил.

## 0.6.10

<!-- en
- **Switching branches now asks what to do with uncommitted work**: keep it, stash and reapply, or discard.
- **Add Remote**, with a Test connection button, from a "+ New" beside Remotes.
-->

- **При переключении веток теперь спрашивается, что делать с незакоммиченным**: взять с
  собой, отложить в stash и вернуть, или выбросить. Вопрос задаётся только когда есть о
  чём спрашивать - на чистом дереве все три варианта делают одно и то же, и выбор без
  последствий это просто лишний клик на каждом переключении.

  Проверено на настоящих репозиториях во всех четырёх случаях. Отдельно важное: если
  изменения переписались бы веткой, git **отказывается** переключаться - и это правильный
  ответ, работа остаётся цела. А если stash не встаёт обратно из-за конфликта, приложение
  говорит об этом прямо, а не делает вид, что всё прошло.

- **Кнопка "+ New" у Remotes**, как у веток. Диалог с именем, адресом и кнопкой Test
  connection: проверка отвечает, доступен ли репозиторий и сколько в нём веток, с
  таймаутом и без запроса пароля - иначе неверный адрес молча висел бы минутами.
  Имя проверяется до того, как git его увидит, чтобы ошибка была понятной.

## 0.6.9

<!-- en
- **Commits waiting on the server are dimmed** - they are not in your tree yet, and muted text says so.
- Your own unpushed commits stay at full strength: those are here.
-->

- **Текст непринятых коммитов приглушён.** Их у тебя ещё нет - это превью того, что
  лежит на сервере, - и приглушённый текст ровно это и говорит.
- **Свои неотправленные остались в полную силу**: они-то никуда не делись, они прямо
  здесь. Приглушать их значило бы сказать неправду.
- Оттенок выбран по замеру, а не на глаз: `--text-faint` дал бы 2.98:1 и был бы просто
  нечитаем. Взят уровень темнее, 5.53:1 в тёмной теме и 4.97:1 в светлой.

## 0.6.8

<!-- en
- **Unsynced commits now read like unread mail**: a neutral grey row, with the colour spent only on the arrow.
- **Amber points down** (waiting for you to pull), **blue points up** (waiting to be pushed).
-->

- **Несинхронизированные коммиты теперь выглядят как непрочитанное письмо** — твоя же
  метафора и оказалась правильной. Строка подсвечена нейтральным серым: "ещё не
  разобрано", без оценки хорошо это или плохо.
- **Цвет остался только на стрелке, и означает направление, а не качество.** Янтарная
  вниз - ждёт, когда ты подтянешь; синяя вверх - ждёт отправки. Ни зелёного, ни красного:
  в этом приложении они уже значат "добавлен/удалён" и "твой лок/чужой лок", и целая
  строка такого цвета читалась бы как приговор коммиту.
- Цветной хеш убран: стрелка и так всё сказала, а два маркера на один факт - это шум.
  Контраст обеих стрелок замерен в обеих темах.

## 0.6.7

<!-- en
- **Author now comes before the commit message** in the Commit tab.
- **The update dialog is in English**, matching the rest of the app.
- **Total commit count** next to All Commits in the sidebar.
-->

- **Автор теперь идёт перед описанием коммита** во вкладке Commit, а не после.
- **Список изменений в окне обновления теперь на английском** — как и весь остальной
  интерфейс. Заметки к релизу остаются на русском, потому что их читаешь ты; короткий
  английский список лежит в том же разделе рядом с русским текстом, поэтому разойтись
  они не могут незаметно.
- **Общее число коммитов** показывается рядом с пунктом All Commits. Список отрисовывает
  не больше 300 строк, так что это единственное место, где видно настоящий размер
  истории. Считается по всем веткам, служебная ветка координации не учитывается.

## 0.6.6

- **Список коммитов больше не перестраивается при прокрутке.** Ниже первого экрана
  таблица разъезжалась в пять одинаковых колонок: текст коммита уползал вправо, а линия
  веток раздувалась на треть экрана и залезала под интерфейс. Причина - в 0.5.0 я стал
  рисовать только видимые строки, а ширины колонок браузер берёт из первой строки
  таблицы; стоило прокрутить, первой становилась распорка на всю ширину, и брать ширины
  было неоткуда. Теперь они объявлены отдельно и от строк не зависят.
- Проверка на это добавлена в предрелизный прогон: координаты колонок сверяются вверху
  списка и после прокрутки, релиз не уходит, если они разъехались.

## 0.6.5

- **Пометки несинхронизированных коммитов перекрашены.** Зелёный для непринятых читался
  как одобрение, хотя смысл обратный: у тебя чего-то нет. Красный, зелёный и золотой к
  тому же уже заняты смыслом в других местах (удалён / добавлен / просроченный лок), так
  что четвёртый цвет только добавил бы путаницы.

  Теперь оба состояния одного цвета, потому что состояние одно и то же: "не
  синхронизировано, нужно действие". Направление несёт стрелка в рамке: вниз - подтяни,
  вверх - отправь. Курсив убран, он делал ту же работу второй раз и мешал читать.
  Контраст всех сочетаний замерен и проходит порог в обеих темах.

## 0.6.4

- **Описание изменений в окне обновления теперь действительно короткое.** В 0.6.3 в фид
  уехал весь файл заметок целиком: я переименовал переменную в одном месте из трёх, и
  ничто этого не проверяло. Теперь после записи манифест перечитывается и сверяется -
  список должен совпадать с построенным и укладываться в 300 символов, иначе релиз
  останавливается.

## 0.6.3

- **В окне обновления появилось описание изменений.** Его там не было вообще: поля с
  заметками в фиде обновлений не существовало, поэтому окно показывало дежурное "доступна
  новая версия" и всё. Теперь список коротких пунктов, до 300 символов, простыми дефисами
  и без длинных тире и прочей типографики.
- **Второе окно после скачивания убрано.** Кнопка "Download and install" уже означала
  "поставь", а спрашивать то же самое второй раз - не решение, а помеха. Приложение
  показывает "Installing update" и перезапускается само, по-прежнему дожидаясь, пока
  завершатся git-операции.
- Само окно стало аккуратнее: шире, с выделенным блоком под список изменений.

## 0.6.2

- **Непринятые коммиты теперь отмечены** — те, что уже лежат на сервере, но ещё не у
  тебя в ветке. Зелёная строка и стрелка **↓**. В 0.6.1 я отметил противоположное:
  прочитал «не запулен» как «не запушен» и пометил свои неотправленные вместо чужих
  непринятых. Теперь видно обе стороны и они не путаются:

  - **↓ зелёная** — есть на сервере, у тебя нет. Нажми Pull.
  - **↑ синяя** — есть у тебя, на сервере нет. Нажми Push.
  - без стрелки — у всех одинаково.

  Кнопки Pull и Push показывали числа и раньше, но число не говорит, *какие именно*
  коммиты за ним стоят.

## 0.6.1

- **Незапушенные коммиты видно с первого взгляда.** Они идут с подсветкой строки,
  курсивом и синим хешем с точкой. Кнопка Push и раньше показывала «3», но не говорила
  *какие* три, а в списке, где все строки одинаковые, понять, что именно ты сейчас
  отправишь, было нельзя.

  Отметка ставится честно: коммит помечается, только если он есть на локальной ветке и
  отсутствует на всех удалённых. Как только запушил — отметка снимается. В репозитории
  без единого удалённого адреса не помечается ничего: там «не запушено» верно про всё
  подряд и потому бессмысленно.

## 0.6.0

- **Блокировки наконец снимаются сами.** Вот почему у вас копились замки на файлах,
  которых никто не трогал: замок снимается, когда файл перестаёт отличаться от
  **интегрирующей ветки**, а она была жёстко зашита как `main` — при том что команда
  сливает всё в `dev`. От ветки, куда работа не доходит, файл не перестаёт отличаться
  никогда, поэтому ни один замок не мог сняться. Воспроизвёл на тестовом репозитории:
  один и тот же файл в один и тот же момент — против `main` держится, против `dev`
  освобождается.

  Теперь ветка **видна и переключается** прямо в Coordination, а при первом подключении
  определяется по репозиторию, а не угадывается. Если она не сходится с тем, куда реально
  уходит твоя работа, приложение говорит об этом прямо и предлагает исправить в один клик.

- **Приложение больше не блокирует собственный файл настроек.**
  `.claude-connector/config.json` у каждого свой, поэтому он всегда отличается от общей
  ветки — такой замок не мог сняться в принципе, и висел он у обоих. Теперь эта папка
  исключена жёстко, в коде, а не через настройку, которую можно случайно убрать. То же
  самое на стороне Claude Code.

- **Кнопка «Unlock all»** в разделе «Your claims». Снять 35 замков по одному означало 35
  записей в реестр, 35 отправок в сеть и 35 перерисовок: движок умеет делать это одной
  операцией, просто интерфейс никогда его об этом не просил.

## 0.5.0

- **Список коммитов больше не тормозит при перетаскивании панелей.** Замер: тянуть
  боковую панель при открытом All Commits стоило 13.9 мс на кадр при бюджете 16.7 — то
  есть кадры терялись. Дело не в графе веток (без него было 10.4), а в количестве строк:
  300 строк — 11.9 мс, 50 строк — 1.13. Теперь рисуются только видимые строки, а вместо
  остальных стоят распорки, поэтому полоса прокрутки остаётся правильной длины. Стало
  **0.77 мс на кадр** — в 18 раз быстрее. Заодно снят потолок на длину истории.
- **Установщик сам закрывает приложение.** Принудительное закрытие там было и раньше, но
  команда шла с лишним фильтром по PID установщика, который отсеивал не то. Замер на
  живом приложении показал, что без фильтра закрываются все процессы разом. Проверено
  сквозь: установка поверх запущенной программы прошла целиком, без единого вопроса.
- **Обновления проверяются сразу после запуска**, а не через минуту — и ровно один раз за
  сеанс, а не при каждом открытии окна из трея.
- **Кнопки Fetch/Pull/Push/Sync перестали растягиваться**, когда боковую панель тянут
  широко. Её расширяют, чтобы читать длинные имена веток, а не чтобы раздувать кнопки.
- **Метки веток в списке коммитов больше не обрезаются** — раньше они делили одну ячейку
  с текстом коммита, и третья метка отрезалась посередине. Теперь ужимается только текст.
- **Кнопка Save в настройках показывает, что сохраняет**, и окно закрывается уже после:
  сохранение может переименовать владельца блокировок и сходить в сеть.
- **Выпуск версии больше не требует, чтобы кто-то смотрел на приложение глазами.** Вместо
  этого перед публикацией запускается собранный (обфусцированный) интерфейс и проверяется
  автоматически: списки рисуют пути, история открывается, все три вкладки коммита
  переключаются, координация грузится, каждое окно помещается в экран, нет ни одной
  необработанной ошибки. Именно этот шаг раньше пропустил 0.4.8 — у проверявшего в тот
  момент просто не было локальных изменений, и список был пуст. Проверено, что новая
  проверка ловит тот самый баг.

## 0.4.9

- **Починен список Local Changes**, который в 0.4.8 показывал `false` вместо имён файлов.
  Причина: в 0.4.8 я добавил для дерева файлов функцию с тем же именем, что уже была у
  списка изменений. JavaScript на это не ругается — вторая молча заменяет первую, — и
  список стал рисовать не путь, а свой второй аргумент. Им оказалось `false`.

  **Ничего не потерялось.** Сломан был только вывод на экран: та функция ничего не
  записывает, а действия над строками получали несуществующий путь и просто не
  срабатывали. Файлы, коммиты и незакоммиченные правки всё это время были на месте — их
  не показывали.

- Заодно чинится боковая панель: тем же способом была перекрыта отрисовка тегов и
  стэшей.
- **Добавлена проверка, которая ловит именно это** — сборка теперь падает, если в
  интерфейсе появились две функции с одним именем. Раньше такое не мог заметить ни один
  тест: они проверяли только серверную часть, а `node --check` на дубликат не жалуется.
- **Установщик больше не требует «закройте приложение вручную».** Он просил закрыть
  программу, которая свёрнута в трей (а её значок Windows обычно прячет под стрелкой
  «^»), потому что перечитывал список процессов сразу после команды на закрытие, не дав
  им времени завершиться. Теперь ждёт и перепроверяет до десяти секунд.

## 0.4.8

- **Своя строка заголовка.** Отдельной полосы Windows больше нет — шапка приложения сама
  стала заголовком, как в Fork. Освободилось 65 пикселей высоты (замерено). Кнопки
  свернуть/развернуть/закрыть остались системными, поэтому «свернуть в трей» и
  «обновление ставится при закрытии» работают ровно как раньше.
- **В All Commits три вкладки.** «Commit» (по умолчанию) — сообщение, автор, SHA,
  родители и список изменённых файлов, закреплённый внизу, чтобы не уезжал за длинное
  описание. «Changes» — прежний список с диффом. «File Tree» — весь проект на момент
  коммита: изменённые файлы помечены, у папок с изменениями точка, есть поиск по имени.
  Клик по изменённому файлу открывает дифф, по остальным — содержимое на тот момент.
- **При входе в All Commits сразу выбирается последний коммит вашей ветки** — не верхняя
  строка списка: `git log` идёт по всем веткам, и сверху часто оказывается чужая. Плюс
  ↑/↓ ходят по списку коммитов.

  Попутно исправлено то, что мешало всё это время:

- **Merge-коммиты показывали пустой список файлов.** `git show --name-status` на мерже не
  печатает ничего; теперь сравнение идёт с первым родителем. Для команды, которая мержит
  после каждой синхронизации, пустым был каждый второй интересный коммит.
- **Переименования пропадали из списка** — код `R100` не проходил проверку длины, и файл
  исчезал вместе с обоими путями. Теперь виден и старый путь (в подсказке), и дифф
  показывает переименование, а не «новый файл целиком».
- **Однострочное сообщение коммита дублировалось** — заголовок попадал ещё и в описание.
- **Сохранённые размеры панелей не восстанавливались при запуске.** Раскладка применялась
  только при изменении размера окна, так что обещание из 0.3.6 не выполнялось ни разу.
- Большие диффы больше не вешают окно: показ ограничен, остаток честно помечен.

## 0.4.7

- **У Pull появилось своё окно** — как у Push и как в Fork: remote, ветка, и куда она
  вливается. Раньше кнопка молча делала `git pull --ff` из ветки по умолчанию, без
  выбора.
- Две галочки с пояснениями: **Rebase instead of merge** (история остаётся линейной, но
  коммиты переписываются) и **Stash and reapply local changes** (позволяет тянуть, не
  коммитя). Стратегия задаётся явным флагом, а не берётся из `pull.rebase` — иначе одна
  и та же галочка работала бы по-разному на разных машинах. Если после pull твои правки
  не встают обратно, приложение говорит об этом прямо: они целы в stash.
- **Подсказки переделаны.** Свои панели в теме приложения вместо системных: появляются
  вдвое быстрее (250 мс против ~1 с), переносят длинный текст, не вылезают за окно и
  больше не прячутся за диалогами.
- **Кнопка Commit больше не уезжает под край окна.** Разделитель позволял сжать поле
  коммита до 100 пикселей, а содержимому нужно 126 — кнопка просто обрезалась. Теперь у
  блока жёсткий минимум по содержимому, который не обойти ни перетаскиванием, ни
  раскладкой, сохранённой старой сборкой.
- **В All Commits вернулись колонки автора, хеша и даты.** Колонка сообщения была задана
  как 100% ширины плюс фиксированные колонки рядом — сумма выходила за таблицу, и на
  окне уже 1800 пикселей правая часть просто уходила за край.
- **Панель с диффом коммита теперь тянется** — между списком коммитов и деталями
  появился разделитель, — а сам дифф прокручивается внутри своей области, а не вылезает
  за интерфейс.
- Шапка и строка состояния стали выше примерно на четверть.
- Значок ветки теперь совпадает с иконкой приложения вместо системного символа `⎇`.
- **Auto-lock ignore переехал в Settings** — это настройка, а не рабочая панель.
  У Project rules появилось пояснение и осмысленный пример вместо «Shared, synced
  project rules…».

## 0.4.6

- **Панель Coordination переделана.** Три узкие колонки заменены секциями во всю
  ширину: раньше имя файла, ник и кнопки делили примерно 250 пикселей и обрезались все
  трое, поэтому «Locked by others» показывал огрызки вместо данных.
- Каждая запись теперь в две строки: имя файла крупно, под ним папка и подробности
  («lines 40-52 · on Dani/feature-15»). Папка обрезается **слева**, потому что
  различает файлы конец пути, а не начало.
- **Ники стали читаемыми.** Вместо `toolumini@DESKTOP-KU3HSG9#f813f447` показывается
  `toolumini`, полный идентификатор — в подсказке при наведении.
- **Длинные списки прокручиваются** внутри своей секции, а не растягивают страницу.
  В заголовке каждой секции — количество записей.

## 0.4.5

- **Шапка очищена.** Сверху остались только название, вкладки проектов и «+».
- **Fetch / Pull / Push / Sync переехали в боковую панель** под название проекта —
  туда, где находится всё, на что они действуют. Раньше они стояли в общей шапке,
  далеко от репозитория, к которому относятся.
- **Счётчики ahead/behind наконец показываются.** Разметка под них была, но в неё
  никогда ничего не записывалось: приложение знало, что у тебя 3 коммита на отправку,
  и молчало об этом. Теперь число видно на кнопке.
- **Строка состояния внизу**: текущая ветка, сводка по блокировкам («1 yours · 2 by
  others»), время последнего обновления, а справа — «Console» и «Settings». Редкие
  приложенческие кнопки больше не соперничают за место с частыми действиями.

## 0.4.4

- **Окно Push переделано.** Ветки «откуда» и «куда» стоят рядом со стрелкой между
  ними, под ними — короткая строка итога. Настройки merge request вынесены в отдельную
  карточку во всю ширину, а не с отступом, который сжимал поля.
- **Тексты больше не обрезаются.** Поля ввода во всех диалогах были ограничены 260
  пикселями независимо от ширины окна — из-за этого подсказка в поле заголовка MR
  обрывалась на полуслове. Теперь поле занимает всю доступную ширину.
- Выровнены левые края блоков: галочки смещались на несколько пикселей относительно
  карточек над ними.
- У «Force push» вернулось пояснение, что именно он делает.

## 0.4.3

- **Обновление больше не просит закрыть приложение.** Причина была в том, что процесс
  переживал собственное закрытие: два рабочих потока координации никто не завершал, а
  каждый из них мог висеть на git-команде. Установщик видел приложение живым и
  останавливался. Теперь при выходе потоки и значок в трее закрываются явно.
- **«Later» действительно ставит обновление при закрытии.** Раньше закрытие окна просто
  прятало приложение в трей, и обещание не выполнялось — теперь, если обновление
  скачано, закрытие окна завершает приложение и установка проходит.
- **Кнопка «Check for updates» больше не молчит.** Если обновления в этой сборке
  недоступны или проверка не завершилась, об этом теперь написано прямо под кнопкой,
  вместе с последними строками журнала. Молчащая кнопка — худший из возможных ответов.

## 0.4.2

- **Переключение проектов стало быстрым.** При каждом клике по вкладке приложение
  запускало операцию переименования владельца локов — с записью в реестр и отправкой
  в сеть, — и ждало её. Теперь она выполняется только если имя действительно
  изменилось, а сам переход грузит данные параллельно и не блокируется на координации.
- **Клик по вкладке больше не «залипает».** Если нажать вторую вкладку, пока грузится
  первая, побеждает последний клик, а не тот, кто дольше грузился.
- **Консоль git переехала вниз** отдельной панелью, как терминал в редакторе: кнопка
  «Console» в верхней панели или Ctrl+` . Больше не занимает весь экран и не прячет
  список файлов. Панель тянется за верхний край и запоминает, была ли открыта.
- **Окно Push переделано.** Сверху — откуда и куда, под ними строка с итогом
  («dev → origin/dev»), ниже отдельными блоками необязательное: merge request со
  своими настройками и опасные галочки отдельно от остальных.
- **Окно обновления стало заметнее** и показывает список изменений именно этой версии,
  а не всю историю.

## 0.4.1

- **Кнопка «Restart now» больше не отказывается работать.** Она проверяла, не занято
  ли приложение, и отказывалась, если занято, — а «занятым» считался в том числе
  фоновый опрос, который идёт каждые 8 секунд и длится несколько секунд. Попасть в
  него кнопкой можно было примерно в половине случаев.

  Теперь: «занято» означает только реально опасное — выполняющуюся git-команду,
  меняющую индекс. И вместо отказа приложение **ждёт** её завершения (до 25 секунд),
  показывая «Finishing…» на кнопке. Отложить установку до закрытия оно предложит,
  только если операция не закончилась и за это время.
- В окне обновления вместо имени файла в скобках теперь показан размер загрузки.

## 0.4.0

- **Создание ветки заработало.** Кнопка «+ New» рядом с заголовком Branches открывает
  нормальный диалог: имя, от какой ветки, переключаться ли сразу. Раньше маленький «＋»
  вызывал системное окно ввода, которого в Electron просто нет — кнопка молча ничего
  не делала. Имя проверяется до запуска git: пробелы, недопустимые символы и занятые
  имена подсвечиваются сразу.
- **Выделение нескольких файлов.** Shift+клик выделяет диапазон, Ctrl+клик добавляет
  по одному. Stage/Unstage, блокировки и Discard работают со всем выделением, а
  количество показано прямо на кнопке и в меню.
- **Merge request прямо из Push.** Галочка «Create merge request» просит GitLab создать
  MR в момент отправки: можно выбрать целевую ветку, задать заголовок и включить
  удаление ветки после мержа. Токен не нужен — всё делает сам сервер. Ссылка на
  созданный MR показывается после отправки.
- **Консоль git.** Новый пункт в боковом меню: вводишь аргументы, видишь вывод.
  История команд по стрелкам вверх/вниз. После каждой команды списки файлов и веток
  обновляются сами.

  Честное ограничение: это консоль **для git**, а не полноценный терминал. Она не
  умеет интерактивные команды (`rebase -i`, ввод пароля, открытие редактора) — такие
  запросы некому показать и некому ответить, поэтому они отклоняются с понятным
  сообщением вместо зависания.

## 0.3.7

- Разделители больше нельзя утянуть слишком далеко. Панель растягивается максимум
  втрое от обычного размера, и при этом соседней всегда остаётся рабочий минимум —
  раньше дифф можно было схлопнуть в ноль.
- Раскладка, сохранённая на большом окне, подстраивается при уменьшении окна, а не
  остаётся сломанной.

## 0.3.6

- **Панели теперь можно тянуть.** Три разделителя: между деревом слева и списком
  файлов, между списком файлов и диффом, и между списком и полем коммита.
  Размеры запоминаются и восстанавливаются при следующем запуске.
- Двойной клик по разделителю возвращает его в исходное положение.

## 0.3.5

- **Починено меню по правой кнопке** — в 0.3.4 оно не открывалось вообще. Выделение
  файла перерисовывает список, строка отсоединялась, и обработчик «клик мимо меню»
  ошибочно считал клик внешним и закрывал меню в тот же миг.
- **Установка без лишних нажатий.** Установщик больше не спрашивает «для кого» и не
  показывает финальную страницу — ставит и запускает. Обновление ставится вообще
  незаметно: нажал «Restart now» — приложение перезапустилось уже новое.
- **Окно обновления больше не прячется за настройками.** Раньше нажатие «Check for
  updates» выглядело как «ничего не произошло», а окно обнаруживалось только после
  закрытия настроек.
- **Меньше тормозов при первом запуске.** Приложение теперь не лезет в git и в сеть,
  пока окно не отрисовалось, и не даёт запустить себя дважды.

## 0.3.4

- Действия над файлом переехали с наведения мыши на **правую кнопку**. Раньше кнопки
  (Discard, Unlock, Hand off, Lock) появлялись только при наведении на строку, теснили
  путь к файлу и прятались за длинными именами. Теперь — вертикальное меню по ПКМ,
  сгруппированное: сверху Stage/Unstage, ниже блокировки и очередь, а «Discard changes»
  отделён и выделен красным, чтобы не попасть в него случайно.
- Меню закрывается по Esc, клику мимо, прокрутке и переключению окна.

## 0.3.3

- Обновление больше не зависает на 1%. GitLab выдаёт одноразовые ссылки на скачивание,
  а докачка «по кусочкам» переиспользует одну такую ссылку для каждого следующего куска —
  первый кусок приходил, остальные получали отказ, и загрузка вставала намертво.
  Теперь обновление скачивается целиком, одним потоком: дольше, зато доходит до конца.

## 0.3.2

- Починена ситуация, когда проверка обновлений переставала работать до перезапуска:
  если самая первая проверка зависала (например, приложение стартовало раньше сети),
  внутренний флаг «проверка идёт» оставался поднятым навсегда, и все последующие
  нажатия «Check for updates» молча ничего не делали.
- Апдейтер перестал молчать: в настройках под версией теперь видно, что именно он
  делал и на чём споткнулся, а не только «last check: never».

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
