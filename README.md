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
