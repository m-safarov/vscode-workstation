# VS Code Workstation

Профиль Visual Studio Code Stable для Windows 10/11 и проектов на React, Next.js, TypeScript, Node.js и Tailwind CSS. В комплект входят Git Branch Panel, Aster Atelier, Workstation Stability, Calm TypeScript и расширения из Visual Studio Marketplace.

[Установка на Windows](#две-команды-powershell) · [Установка на MacBook с AI-агентом](#macbook--установка-с-ai-агентом)

## Две команды PowerShell

Сохраните открытые файлы, закройте VS Code и откройте **Windows PowerShell** из меню «Пуск». Вставьте один блок целиком. Предварительное клонирование не требуется. Команда берёт точную ревизию с GitHub, подготавливает VS Code, Node.js, Git и GitHub CLI через WinGet, когда это необходимо. При первом запуске подтвердите вход GitHub в браузере до загрузки установочного архива.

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

Выполни доступные шаги сам в терминале. Проси меня вмешаться, только если macOS, GitHub или Google требуют подтверждения, либо обнаружена настройка, которую я должен выбрать. Пароли и коды я ввожу в официальном интерфейсе.

1. Проверь версию macOS, архитектуру Mac и установленные VS Code Stable, Git, Node.js 24+ с npm и GitHub CLI (`gh`). Переиспользуй рабочие версии. Недостающие инструменты поставь из официальных источников или через Homebrew. Для VS Code выбери сборку, совместимую с версией macOS и процессором Mac (Apple silicon или Intel). Найди реальный `.app` и его CLI `Contents/Resources/app/bin/code`, даже если `code` отсутствует в PATH.
2. Проверь сохранённый аккаунт через `gh auth status --active --hostname github.com`. Если вход нужен, запусти `gh auth login --hostname github.com --git-protocol https --web` и дождись моего подтверждения. Сверь аккаунт через `gh api user --jq .login`, затем выполни `gh auth setup-git --hostname github.com`. Для обычных Git-коммитов заполни отсутствующие имя и email данными этого аккаунта. Используй подтверждённый email или GitHub noreply. Существующего отдельного автора и настройки проектов сохрани. Данные авторизации не выводи и не копируй.
3. Получи полную копию `main` во временной папке и запиши SHA. Перед настройкой дождись штатного закрытия VS Code. Из корня копии запусти `node scripts/macos-setup.cjs --mode 2 --app "$app_path" --node "$(command -v node)"`, подставив в `app_path` фактический путь к `.app`. Режим 2 обновляет профиль с резервной копией при изменениях. Используй `cli` и `extensionsDir` из JSON-отчёта скрипта. Если редактор новее проверенной базовой версии, проверь работу на фактически установленной версии.
4. Из `config/extensions.json` установи расширения `gallery` по ID через CLI VS Code, а `local-vsix` — из файлов `extensions/` той же ревизии. Используй `--install-extension` и передай полученный `extensionsDir` через `--extensions-dir`. Сохрани сторонние расширения. Подготовь зависимости MCP командой `npm ci --omit=dev --prefix "$HOME/.vscode-workstation/config/mcp-runtime"`. После запуска VS Code проверь шрифты и темы в Aster. Для чата используй официальное расширение Google из каталога.
5. Открой VS Code и проверь версии и список расширений, шаблон TSX с JSX, предпросмотр светлой и тёмной тем Aster, имя и аватар в Git Panel и запуск чата Google справа. Проверь автора Git временным локальным коммитом и перезапусти VS Code, чтобы сверить профиль и сохранённый вход. Создание публичного репозитория, push и Pull Request требуют моего отдельного поручения. В конце перечисли SHA, версию VS Code, установленные компоненты, путь резервной копии при её создании и проверки, которые реально прошли. Для незавершённых шагов укажи причину и что требуется для продолжения.
```

Настройки macOS применяет `scripts/macos-setup.cjs`. Установку инструментов и расширений выполняет агент. Подтверждение входа остаётся за пользователем. [VS Code для macOS](https://code.visualstudio.com/docs/setup/mac) · [Вход в GitHub CLI](https://cli.github.com/manual/gh_auth_login)

## Темы и внешний вид

При первом запуске **Aster Atelier** предлагает **Dark Modern**, **Solarized Dark**, **Light Modern** и **Solarized Light**. Наведение мыши и фокус клавиатуры показывают любую тему, включая остальные тёмные и светлые. Образец остаётся видимым при прокрутке. Клик по карточке выбирает тему, а кнопка **Применить тему** сохраняет выбор. **Просмотр в VS Code** открывает встроенный список тем с предпросмотром всего окна. Студию можно снова открыть кнопкой **Aster** в строке состояния или командой **Aster Atelier: Темы и шрифты**. Стандартный профиль выбирает Material Icon Theme и плавную каретку VS Code.

Функции, переменные, свойства, CSS и имена компонентов получают мягкие оттенки своей темы. Даже базовый текст кода получает оттенок палитры. Красный и оранжевый используются в диагностике ошибок и предупреждений. Значки файлов, режимы высокой контрастности и личные правила подсветки сохраняются.

Поиск проектов доступен через `Ctrl+Shift+F`, поиск файлов через `Ctrl+P`. Поле поиска и встроенный Copilot скрыты с верхней панели. Официальный чат Google открывается справа при запуске VS Code, в том числе без открытой папки. Вход выполняется в самом расширении Google. Команда **Workstation: Open Google Chat** повторно открывает чат после закрытия. В настройке `workstationStability.googleChat.openOnStartup` можно выключить автоматическое открытие.

[Студия и стартовые темы](docs/images/vscode-first-entry.png) · [Чат справа](docs/images/vscode-google-right.png) · [Автоимпорт zod](docs/images/vscode-autoimport-zod.png)

## GitHub

Установщик проверяет GitHub CLI перед настройкой профиля. При первом запуске `gh` открывает официальный вход GitHub. Следующие запуски используют сохранённый вход. Если глобальный автор Git пуст или уже привязан к этому аккаунту, установщик сохраняет подтверждённые имя и GitHub-адрес для новых терминалов. **Git Branch Panel** в Explorer показывает активный аккаунт из `gh`, его имя и аватар, в том числе без открытой папки. Коммиты используют привязанный к этому аккаунту адрес, а HTTPS push и pull request выполняются под этим же аккаунтом. Сообщение коммита вводит или подтверждает пользователь.

Для выбора другого сохранённого аккаунта используйте `gh auth switch --hostname github.com`. Для проверяемого HTTPS push в Git Branch Panel требуется один HTTPS-адрес отправки на github.com.

## Проверки

| Команда | Проверка |
| --- | --- |
| `npm test` | Локальные Node-тесты |
| `npm run test:bootstrap` | PowerShell и сценарии установки |
| `npm run test:coverage` | Покрытие локальных тестов |
| `npm run test:editor-tooling` | IntelliSense и импорт в настоящем VS Code |
| `npm run doctor` | Диагностика установленного профиля |

План и критерии находятся в [.agent/plan.md](.agent/plan.md). Точные результаты, пропуски и следующий шаг записаны в [.agent/progress.md](.agent/progress.md).
