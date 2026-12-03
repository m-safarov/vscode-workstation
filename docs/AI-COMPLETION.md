# IntelliSense и AI-подсказки

Обе команды установки отключают серые inline-подсказки с `editor.inlineSuggest.enabled: false`. Встроенные подсказки TypeScript и JavaScript, Ctrl+Space, Enter и быстрые исправления остаются доступны.

Команда для существующего профиля:

~~~powershell
node bin/workstation-setup.js quiet-completion
~~~

Для предварительного просмотра добавьте `--dry-run`. Если нужно вернуть настройки, передайте путь резервной копии в `node bin/workstation-setup.js restore <путь>`.

Локальная проверка в реальном окне использует установленный Code.exe и временный профиль:

~~~powershell
$env:WORKSTATION_VSCODE_PATH = "$env:LOCALAPPDATA\Programs\Microsoft VS Code\Code.exe"
node tests/calm-typescript-editor.cjs --auto-imports
~~~
