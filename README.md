# VS Code Workstation

Профиль Visual Studio Code Stable для Windows 10/11 и проектов на React, Next.js, TypeScript, Node.js и Tailwind CSS. В комплект входят Git Branch Panel, Aster Atelier, Workstation Stability, Calm TypeScript и расширения из Visual Studio Marketplace.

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

## Темы и внешний вид

Запустите **Aster Atelier: Темы и шрифты** из `Ctrl+Shift+P`. В начале галереи находятся **Dark Modern**, **Solarized Dark**, **Light Modern** и **Solarized Light**. Остальные варианты доступны в той же галерее и через **Preferences: Color Theme**. Стандартный профиль выбирает Material Icon Theme и плавную каретку VS Code.

Поиск проектов доступен через `Ctrl+Shift+F`, поиск файлов через `Ctrl+P`. Поле поиска и встроенный Copilot скрыты с верхней панели. Официальный чат Google открывается через собственную иконку в панели активности. Вход выполните через Google в расширении.

Чтобы разместить чат справа, откройте `Ctrl+Shift+P` → **View: Move View** → **Antigravity** → **New Secondary Side Bar Entry**. `Ctrl+Shift+E` возвращает Explorer слева. VS Code сохраняет расположение в профиле.

[Четыре темы при первом запуске](docs/images/vscode-first-entry.png) · [Тёмный вид после перезапуска](docs/images/vscode-dark-layout.png) · [Чат справа](docs/images/vscode-google-right.png) · [Автоимпорт zod](docs/images/vscode-autoimport-zod.png)

## GitHub

Установщик проверяет GitHub CLI перед настройкой профиля. При первом запуске `gh` открывает официальный вход GitHub. Следующие запуски используют сохранённый вход. **Git Branch Panel** читает активный аккаунт из `gh`, использует его GitHub-адрес для авторства коммита, а для HTTPS push и pull request использует этот же аккаунт. Сообщение коммита вводит или подтверждает пользователь.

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
