# Если установка завершилась с ошибкой

Найди первую ошибку этапа в Windows PowerShell. В основном выводе указаны папка диагностики и файл с причиной. После исправления повтори [ту же команду README](../README.md#две-команды-powershell).

| Сообщение или проблема | Действие |
|---|---|
| `VS Code Stable installation is unavailable` | Установи VS Code Stable или укажи в `VSCODE_INSTALL_DIR` абсолютную папку с `Code.exe` и `bin\code.cmd`. [Загрузки Microsoft](https://code.visualstudio.com/download) |
| `VS Code portable mode uses a separate data folder` | Для двух команд README выбери обычную установку VS Code Stable. |
| `PAUSED: VS Code is still running` | Сохрани работу и закрой окна VS Code. Установщик продолжит после повторного запуска команды. |
| `PAUSED: this is the terminal of an editor` | Запусти Windows PowerShell через меню «Пуск» и перейди в папку проекта. |
| `Node.js >=24`, `Git Bash` или `winget is unavailable` | Установи недостающий инструмент, открой новое окно PowerShell и повтори команду. |
| `GitHub connection failed before setup` | Проверь `gh auth status --active --hostname github.com`. Если входа нет, пройди официальную авторизацию. Для автономного прогона передай `-SkipGitHubConnect`. |
| Сбой npm или регистрации расширения | Проверь доступ к npm/Marketplace и сообщение о конкретном пакете. Для диагностики репозитория используй изолированный тестовый профиль. |
| Настройки проекта перекрыли профиль | Открой `Workstation: Inspect Project Setting Conflicts (Read Only)` через палитру. Сверь настройки Workspace и User, а также языковые блоки и указанный источник. |
| Нет подсказки автоимпорта | Установи зависимость в проект, проверь её exports и типы, начни набирать имя экспорта и нажми Ctrl+Space. После установки нового пакета помогает команда `TypeScript: Restart TS Server`. |
| Форматирование отличается | Проверь проектные `.prettierrc`, `prettier.config.*`, `.editorconfig` и `editor.defaultFormatter`. |
| GitHub Panel не отправляет push | Проверь активный вход `gh`, доступ к репозиторию и адрес отправки `git remote get-url --push --all origin`. Панель проверяет один HTTPS-адрес на github.com. |
| MCP не подключается | Открой пользовательский `%APPDATA%\Code\User\mcp.json`, проверь путь команды и состояние сервиса. Секреты оставь в хранилище, поддерживаемом выбранным MCP. |
| PowerShell `ParserError` на пути `/c/...` | В PowerShell используй Windows-путь и оператор `&`: `& 'C:\Program Files\Git\bin\bash.exe' --version`. Запись `/c/...` подходит для Git Bash. |

Резервные копии находятся в `%USERPROFILE%\.vscode-workstation\backups`. Для управляемой копии используется `node bin/workstation-setup.js restore <папка>`, для копии расширений — `node bin/workstation-setup.js extensions-restore <папка>`. Для полного сброса сверь пары путей в `manifest.json` перед ручным восстановлением.
