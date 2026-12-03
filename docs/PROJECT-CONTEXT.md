# Контекст VS Code Workstation

Workstation подготавливает Microsoft Visual Studio Code Stable под Windows. Настройки распространяются через `config/settings.json`, `config/keybindings.json` и `config/extensions.json`. `scripts/bootstrap.ps1` подготавливает VS Code, Node.js, Git и вход GitHub CLI. Затем `bin/workstation-setup.js` применяет профиль и проверяет его через Doctor. Результаты отслеживаются в [.agent/plan.md](../.agent/plan.md) и [.agent/progress.md](../.agent/progress.md).

| Слой | Назначение |
| --- | --- |
| `lib/` | Поиск редактора, безопасный профиль, резервные копии, установка расширений и диагностика |
| `extensions/aster-appearance` | Нативные темы VS Code, управление палитрами и шрифтами |
| `extensions/git-branch-panel` | Ветки, stage, commit, push/pull и GitHub pull request |
| `extensions/workstation-stability` | Применение профиля и диагностика настроек в хосте расширений |
| `extensions/calm-typescript` | IntelliSense и параметры TypeScript |
| `rules/`, `skills/`, `resources/` | Переиспользуемые инструкции, руководства и локальные MCP-процессы |
| `tests/`, `.github/workflows/` | Автономные, PowerShell и редакторные проверки |

Обычный профиль находится в `%APPDATA%\Code\User`. Папка расширений находится в `%USERPROFILE%\.vscode\extensions`. Папка `%USERPROFILE%\.vscode-workstation` содержит инструкции, индекс и резервные копии. Portable VS Code использует `data` рядом с `Code.exe`. Поиск установки учитывает плоскую и вложенную схему файлов VS Code.

GitHub CLI хранит вход в системном хранилище. Git Panel сверяет активный аккаунт и использует его для GitHub-операций. Временные проверки используют отдельные домашние каталоги и локальные Git-репозитории.

При возобновлении прочитать план, прогресс и этот контекст, сверить ветку и состояние рабочей копии. Любое утверждение о завершении привязывать к исполненной проверке текущих файлов.
