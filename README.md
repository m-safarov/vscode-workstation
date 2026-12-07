# VS Code Workstation

Профиль Visual Studio Code Stable (v4.1.3) для Windows 10/11 и macOS под проекты на React, Next.js, TypeScript, Node.js и Tailwind CSS. В комплект входят **Git Branch Panel**, **Aster Atelier**, **Workstation Stability**, **Calm TypeScript** и расширения из Visual Studio Marketplace.

[Установка на Windows](#две-команды-powershell) · [Установка на MacBook с AI-агентом](#macbook--установка-с-ai-агентом) · [Что нового в 4.1.3](#что-нового-в-413)

## Две команды PowerShell

Сохраните открытые файлы, закройте VS Code и откройте **Windows PowerShell** из меню «Пуск». Вставьте один блок целиком. Предварительное клонирование не требуется. Команда берёт точную ревизию с GitHub, подготавливает VS Code, Node.js, Git и GitHub CLI через WinGet, когда это необходимо. **Первым шагом** в терминале подключается ваш собственный аккаунт GitHub (через официальный вход в браузере) и сразу настраивается автор Git до загрузки и применения профиля — коммиты, push и PR всегда выполняются от вашего имени, никогда от автора этого репозитория.

### КОД 1 — чистая установка

~~~powershell
& {
    $ErrorActionPreference = 'Stop'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $repo = 'https://api.github.com/repositories/1482672623'
    $headers = @{ 'Cache-Control' = 'no-cache'; 'User-Agent' = 'VSCode-Workstation' }
    $commit = $env:WORKSTATION_SOURCE_COMMIT
    if (-not $commit) { $commit = (Invoke-RestMethod "$repo/commits/main" -UseBasicParsing -Headers $headers -TimeoutSec 30).sha }
    if ($commit -notmatch '^[0-9a-f]{40}$') { throw 'GitHub did not provide a valid VS Code Workstation commit.' }
    $commit = $commit.ToLowerInvariant()
    $launcher = Join-Path ([IO.Path]::GetTempPath()) ('vscode-workstation-' + [guid]::NewGuid().ToString('N') + '.ps1')
    try {
        $headers['Accept'] = 'application/vnd.github.raw+json'
        Invoke-WebRequest "$repo/contents/scripts/bootstrap.ps1?ref=$commit" -UseBasicParsing -Headers $headers -TimeoutSec 60 -OutFile $launcher
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $launcher -PinnedCommit $commit -CleanExtensions
        if ($LASTEXITCODE -ne 0) { throw "VS Code Workstation setup ended with exit code $LASTEXITCODE." }
    } finally {
        if (Test-Path -LiteralPath $launcher) { Remove-Item -LiteralPath $launcher -Force }
    }
}
~~~

Старый профиль VS Code уходит в резервную копию. Папки проектов и вход GitHub CLI сохраняются. Путь копии выводится в ходе установки.

### КОД 2 — обновление

~~~powershell
& {
    $ErrorActionPreference = 'Stop'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $repo = 'https://api.github.com/repositories/1482672623'
    $headers = @{ 'Cache-Control' = 'no-cache'; 'User-Agent' = 'VSCode-Workstation' }
    $commit = $env:WORKSTATION_SOURCE_COMMIT
    if (-not $commit) { $commit = (Invoke-RestMethod "$repo/commits/main" -UseBasicParsing -Headers $headers -TimeoutSec 30).sha }
    if ($commit -notmatch '^[0-9a-f]{40}$') { throw 'GitHub did not provide a valid VS Code Workstation commit.' }
    $commit = $commit.ToLowerInvariant()
    $launcher = Join-Path ([IO.Path]::GetTempPath()) ('vscode-workstation-' + [guid]::NewGuid().ToString('N') + '.ps1')
    try {
        $headers['Accept'] = 'application/vnd.github.raw+json'
        Invoke-WebRequest "$repo/contents/scripts/bootstrap.ps1?ref=$commit" -UseBasicParsing -Headers $headers -TimeoutSec 60 -OutFile $launcher
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $launcher -PinnedCommit $commit
        if ($LASTEXITCODE -ne 0) { throw "VS Code Workstation setup ended with exit code $LASTEXITCODE." }
    } finally {
        if (Test-Path -LiteralPath $launcher) { Remove-Item -LiteralPath $launcher -Force }
    }
}
~~~

Команда обновляет управляемые настройки, сохраняет личный внешний вид, сеансы и сторонние расширения. При ошибке установщик восстанавливает копию управляемых файлов. Полная установка обращается к GitHub, Visual Studio Marketplace и npm.

Из уже загруженной рабочей копии для обновления можно запустить `.\scripts\bootstrap.ps1 -LocalSource`, для чистой установки добавить `-CleanExtensions`. Флаги `-PreviewChanges`, `-ExtensionProfile lite` и `-SkipGitHubConnect` можно передать локальному скрипту напрямую.

## MacBook — установка с AI-агентом

Откройте агента с доступом к терминалу **на самом MacBook** и отправьте ему весь блок. Для настройки профиля используйте агента вне VS Code, чтобы его работа продолжилась после закрытия редактора. Источник — [репозиторий VS Code Workstation](https://github.com/m-safarov/vscode-workstation).

```text
Установи и проверь VS Code Workstation на этом MacBook. Репозиторий:
https://github.com/m-safarov/vscode-workstation

Выполни установку в терминале на этом MacBook. Продолжай после исправимых ошибок и проверяй результат каждого шага. Проси меня вмешаться, только когда система, GitHub или Google требуют моего подтверждения либо нужен выбор аккаунта. Пароли, коды и токены остаются в официальном интерфейсе и системном хранилище.

1. Проверь Mac. Выполни `sw_vers -productVersion` и `uname -m`. Если оболочка работает через Rosetta, определи физическую архитектуру с помощью `sysctl -n hw.optional.arm64` и выбери нативную сборку для Apple silicon или Intel. Проверь `git --version`, `node --version`, `npm --version`, `gh --version` и наличие Microsoft VS Code Stable. Сохрани установленные инструменты подходящих версий.

2. Поставь отсутствующие инструменты. Если Git недоступен, начни с `xcode-select --install` и дождись завершения, затем заново проверь Git. Если Homebrew уже установлен, но отсутствует в PATH, примени его `brew shellenv`. При необходимости установи Homebrew по https://docs.brew.sh/Installation, если он подходит этой macOS. Для недостающих компонентов используй `brew install gh`, `brew install node@24` и `brew install --cask visual-studio-code`. Если Node из формулы `node@24` не найден, добавь `$(brew --prefix node@24)/bin` в PATH этой установки. На системе без совместимого Homebrew используй официальные установщики, подходящие системе и чипу: https://nodejs.org/en/download, https://github.com/cli/cli/releases и https://code.visualstudio.com/docs/setup/mac. Если для системы нет доступной совместимой сборки, укажи ограничение и продолжи независимые шаги. Найди нужную `Visual Studio Code.app` в `/Applications` или `~/Applications` либо по её фактическому пути. Проверь версию через `Contents/Resources/app/bin/code --version` внутри этой `.app`, даже если глобальной команды `code` нет.

3. Подключи GitHub. В процессе проверки не используй временные `GH_TOKEN` и `GITHUB_TOKEN` вместо сохранённой сессии. Запусти `gh auth status --active --hostname github.com`. Если сохранённого входа нет, запусти `gh auth login --hostname github.com --git-protocol https --web` и дождись подтверждения. Сверь логин через `gh api user --jq .login`, затем выполни `gh auth setup-git --hostname github.com`. Для глобального автора Git используй имя из `gh api user` и GitHub-адрес вида `<id>+<login>@users.noreply.github.com` с ID и логином из того же ответа. Установи их, если автор пуст или уже относится к этому аккаунту. Отдельного автора, настройки отдельных репозиториев и другие сохранённые аккаунты сохрани.

4. Получи одну ревизию и примени профиль. Выполни `checkout="$(mktemp -d)"`, затем `git clone --depth 1 --single-branch --branch main https://github.com/m-safarov/vscode-workstation.git "$checkout"`. Перейди в `"$checkout"` и запиши SHA через `git rev-parse HEAD`. Используй этот checkout для скрипта, каталога и VSIX. Сохрани открытые документы и закрой VS Code штатно через Cmd+Q. Задай `app_path` равным полному пути к `.app` и из корня checkout выполни `node scripts/macos-setup.cjs --mode 2 --app "$app_path" --node "$(command -v node)"`. Режим 2 применяется и при первой установке, и при обновлении. Запиши поля `cli`, `extensionsDir`, `ideVersion` и `backup` из JSON-отчёта. При ошибке скрипта сначала разбери её причину. Режим сброса, очистку каталога профиля и принудительное завершение VS Code не используй.

5. Установи расширения и MCP. Читай `config/extensions.json` как JSON. Для каждой записи `gallery` используй её ID, для `local-vsix` найди соответствующий VSIX по ID и версии в `extensions/` этой ревизии. Передавай каждый ID или абсолютный путь к VSIX в CLI из отчёта через `--install-extension`, указав `--extensions-dir` из того же отчёта. Сохрани сторонние расширения. По завершении сверь ID и версии через `--list-extensions --show-versions` с тем же каталогом. Для недоступного расширения укажи ID и причину вместо замены на похожее. Выполни `npm ci --omit=dev --prefix "$HOME/.vscode-workstation/config/mcp-runtime"` и проверь запускаемость Chrome DevTools MCP. Шрифты проверь через Aster после первого запуска. Для Google-чата используй официальное расширение из каталога. Для браузерного навыка переиспользуй совместимый `agent-browser` или установи пакет из `cliPackage` в `skills/agent-browser/metadata.json` в отдельный каталог `~/.vscode-workstation/agent-browser-runtime`. Проверь запуск тестовой страницы через доступный браузер. Если браузер отсутствует, используй `agent-browser install` из этого каталога и повтори проверку.

6. Проверь результат в открытом VS Code. Создай временный пример TSX с `<About />`, проверь автоимпорт и форматирование, иконки, плавную каретку и предпросмотр светлой и тёмной темы Aster. В Git Panel сверяй имя, аватар и логин с `gh api user --jq .login` из встроенного терминала. Во временном локальном Git-репозитории создай один commit с известным сообщением и сверь имя, email и сообщение через `git log -1`. Проверь `push` в локальный bare-репозиторий. Публичный репозиторий, сетевой push и Pull Request требуют моего отдельного поручения. Перезапусти VS Code и проверь сохранённую тему и автоматическое открытие официального Google-чата справа. Если Google запрашивает вход, дай мне его подтвердить и затем продолжи проверку.

7. Подведи итог только после проверок. Укажи SHA, macOS и архитектуру, версии VS Code, Node.js, Git и `gh`, активный логин, путь резервной копии при её создании, число сверенных расширений и результаты проверок в открытом редакторе. Если часть проверки требует подтверждения или компонент несовместим, укажи точный шаг, причину и как продолжить.
```

Настройки macOS применяет `scripts/macos-setup.cjs`. Установку инструментов и расширений выполняет агент. Подтверждение входа остаётся за пользователем. [VS Code для macOS](https://code.visualstudio.com/docs/setup/mac) · [Вход в GitHub CLI](https://cli.github.com/manual/gh_auth_login)

## Что нового в 4.1.3

- **Интерактивный выбор аккаунта GitHub `[Enter / 2]`, отдельная команда `npm run github` и проверки GitHub в Doctor:** если в `GitHub CLI` (`gh`) уже сохранён вход, установщик (`bootstrap.ps1` и CLI) в интерактивном терминале предлагает нажать `Enter`, чтобы оставить текущий аккаунт, или `2`, чтобы сразу войти в другой через браузер. Для отдельного подключения или смены аккаунта добавлена команда `npm run github` (`workstation-setup github`), а `npm run doctor` дополнительно проверяет установку `gh`, активную сессию и нужные права токена, HTTPS credential helper Git и согласованность глобального автора Git.
- **Обновлённая панель GitHub (`Git Branch Panel` 1.19.0):** карточка профиля показывает аватар с автоматическим переходом на инициалы при отсутствии или ошибке загрузки изображения и индикатор активного входа, клик или `Enter` по профилю открывает его на GitHub, кнопка смены аккаунта открывает умный QuickPick (переключение между сохранёнными аккаунтами `gh` или вход в новый), добавлены **Открыть в GitHub** для текущего репозитория/ветки, **Отменить последний commit** (`git reset --soft HEAD~1` только для неотправленных не-merge и не-корневых коммитов с полным сохранением правок в файлах) и восстановление удалённой неслитой ветки в один клик из резервной копии (`refs/workstation-backup/`).
- **Часто используемые подсказки и встроенный автоимпорт Node.js без лишней настройки:** для `[javascript]`, `[javascriptreact]`, `[typescript]` и `[typescriptreact]` включён режим `"editor.snippetSuggestions": "inline"`, а глобально — `"editor.suggest.matchOnWordStartOnly": true`, `"editor.suggest.localityBonus": true`, `"editor.suggestSelection": "recentlyUsedByPrefix"` и `"editor.suggest.shareSuggestSelections": true`. Браузерные и Node.js API, сниппеты (`log`/`clg`/`rfc`/`rafce`) и автоимпорты (`zod`, `react`, локальные файлы) остаются полностью доступными, а чаще всего выбираемые варианты запоминаются между проектами и автоматически оказываются сверху. Дополнительно **Workstation Stability** даёт готовый автоимпорт и подсказки встроенных модулей Node.js (`pbkdf2Sync` из `node:crypto`, `readFileSync` из `node:fs`, `process.`, `Buffer.`, `node:*`) даже в обычных папках без `@types/node` и автоматически уступает нативному TypeScript, когда `@types/node` установлен.
- **Настройки применяются сразу после перезапуска без «Разрешить» и Ограниченного режима:** `security.workspace.trust.enabled: false` и поддержка untrusted workspaces во всех четырёх локальных расширениях (`Workstation Stability`, `Aster Atelier`, `Calm TypeScript`, `Git Branch Panel`) гарантируют, что темы, шрифты, форматирование, диагностика и Google Chat работают сразу при открытии VS Code и никогда не пропадают после рестарта.
- **Тихий Vitest и YAML без лишних окон:** расширение Vitest автоматически обнаруживает и запускает тесты в проектах с установленным `vitest`, но полностью молчит в обычных Vite- и не-Vitest-папках (без уведомлений `Vitest not found`). Отдельная телеметрия Red Hat YAML и crash reporter отключены.
- **Подключение вашего GitHub-аккаунта первым шагом:** `bootstrap.ps1`, CLI-установщик и `scripts/macos-setup.cjs` проверяют/подключают **ваш** аккаунт через `GitHub CLI` (`gh`), проверяют нужные права токена и сразу синхронизируют глобального автора Git (и обновляют его при переключении аккаунта).
- **Быстрее установка, повторные запуски и работа расширений без потери функций и внешнего вида:** пакетная установка локальных VSIX, общие кеши инвентаризации и хешей, кеширование проверок браузера и шрифтов, нативный `zlib.crc32` при сборке VSIX, ленивая загрузка тем и модулей локальных расширений, фильтрация шума в watcher'ах с обновлением Git-панели только при видимости, а также расширенные исключения `files.watcherExclude` / `search.exclude` / автоимпорта. Все темы, шрифты, иконки, цвета и плавная каретка сохранены без изменений.

## Темы и внешний вид

При первом запуске **Aster Atelier** предлагает **Dark Modern**, **Solarized Dark**, **Light Modern** и **Solarized Light**. Наведение мыши и фокус клавиатуры показывают любую тему, включая остальные тёмные и светлые. Образец остаётся видимым при прокрутке. Клик по карточке выбирает тему, а кнопка **Применить тему** сохраняет выбор. **Просмотр в VS Code** открывает встроенный список тем с предпросмотром всего окна. Студию можно снова открыть кнопкой **Aster** в строке состояния или командой **Aster Atelier: Темы и шрифты**. Стандартный профиль выбирает Material Icon Theme и плавную каретку VS Code.

Функции, переменные, свойства, CSS и имена компонентов получают мягкие оттенки своей темы. Даже базовый текст кода получает оттенок палитры. Красный и оранжевый используются в диагностике ошибок и предупреждений. Значки файлов, режимы высокой контрастности и личные правила подсветки сохраняются.

Поиск проектов доступен через `Ctrl+Shift+F`, поиск файлов через `Ctrl+P`. Поле поиска и встроенный Copilot скрыты с верхней панели. Официальный чат Google открывается справа при запуске VS Code, в том числе без открытой папки. Вход выполняется в самом расширении Google. Команда **Workstation: Open Google Chat** повторно открывает чат после закрытия. В настройке `workstationStability.googleChat.openOnStartup` можно выключить автоматическое открытие.

[Студия и стартовые темы](docs/images/vscode-first-entry.png) · [Чат справа](docs/images/vscode-google-right.png) · [Автоимпорт zod](docs/images/vscode-autoimport-zod.png)

## GitHub

Установщик проверяет и подключает GitHub CLI **первым шагом** в терминале — до загрузки и настройки профиля. При первом запуске `gh` открывает официальный вход GitHub в браузере; при повторном запуске в интерактивном терминале можно нажать `Enter`, чтобы оставить текущую сессию, или `2`, чтобы сразу войти в другой аккаунт, с проверкой необходимых прав токена. Установщик сразу записывает подтверждённые имя и GitHub noreply-адрес **вашего** аккаунта для новых терминалов (сохраняя отдельно заданного пользовательского автора). **Git Branch Panel** в Explorer показывает активный аккаунт из `gh`, его имя и аватар (или инициалы), в том числе без открытой папки, позволяет открыть профиль или текущий репозиторий/ветку на GitHub, переключить сохранённый аккаунт, отменить последний неотправленный commit без потери правок и восстановить удалённую неслитую ветку из резервной копии. Коммиты, HTTPS fetch/push и pull request всегда выполняются под вашим активным аккаунтом GitHub. Сообщение коммита вводит или подтверждает пользователь.

Для повторного подключения или смены аккаунта из терминала используйте `npm run github` (`workstation-setup github`) или `gh auth switch --hostname github.com`. Для проверяемого HTTPS push в Git Branch Panel требуется один HTTPS-адрес отправки на github.com.

## Проверки и документация

| Команда | Проверка |
| --- | --- |
| `npm run github` | Подключение или смена аккаунта GitHub CLI и автора Git (`workstation-setup github`) |
| `npm test` | Локальные Node-тесты |
| `npm run test:bootstrap` | PowerShell и сценарии установки |
| `npm run test:coverage` | Покрытие локальных тестов |
| `npm run test:editor-tooling` | IntelliSense и импорт в настоящем VS Code |
| `npm run doctor` | Диагностика установленного профиля и подключения GitHub |

Подробности: [Настройки](docs/SETTINGS-GUIDE.md) · [Расширения](docs/EXTENSIONS.md) · [Установка и обновление](docs/SETUP-AUTOMATION.md) · [Диагностика](docs/TROUBLESHOOTING.md) · [Правила и навыки](docs/SKILLS.md)

План и критерии находятся в [.agent/plan.md](.agent/plan.md). Точные результаты, пропуски и следующий шаг записаны в [.agent/progress.md](.agent/progress.md).
