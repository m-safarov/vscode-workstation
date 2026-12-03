# MCP для VS Code

Workstation обновляет `mcp.json` в активной папке пользователя VS Code. Локальные процессы `chrome-devtools-mcp` и `workstation-github-mcp` запускаются из `~/.vscode-workstation/config/mcp-runtime`. Настройки сторонних серверов, пользовательские `inputs` и личные значения в `env` и `headers` сохраняются.

VS Code управляет запуском и доверием к серверам. Если ваш чат использует собственные MCP-настройки, настройте подключение через интерфейс его расширения. GitHub CLI используют Git Panel и отдельный локальный GitHub MCP. Вход в сам Google Chat настраивается отдельно.

Локальная проверка — `npm run test:mcp`. `npm run doctor` сверяет пути запуска и закреплённые версии зависимостей.
