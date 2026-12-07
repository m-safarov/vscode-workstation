# Настройки VS Code Workstation

Основной профиль хранится в [settings.json](../config/settings.json), привязки — в [keybindings.json](../config/keybindings.json). Настройки локальной установки проверяет `npm run doctor`.

| Область | Настройки |
| --- | --- |
| Рабочее окно | Поиск в заголовке скрыт. Ctrl+P ищет файлы, Ctrl+Shift+F ищет по проекту. Copilot отключён. Официальный чат Google открывается справа в Secondary Side Bar. |
| Доверие и запуск | `security.workspace.trust.enabled: false` и поддержка untrusted workspaces в локальных расширениях: настройки, темы и инструменты применяются сразу после перезапуска без Ограниченного режима и запросов «Разрешить». |
| Оформление | Aster Atelier, Material Icon Theme, JetBrains Mono и набор шрифтов. Поддерживаются плавное движение и мигание каретки. |
| Автоимпорт | Встроенный TypeScript/JavaScript IntelliSense, пакеты из `package.json`, локальные файлы, React-компоненты и встроенные модули Node.js (`node:crypto`, `node:fs`, `process.`, `Buffer.`, даже без `@types/node`); `editor.snippetSuggestions: "inline"` для JS/TS/JSX/TSX, `matchOnWordStartOnly: true`, `localityBonus: true`, `suggestSelection: "recentlyUsedByPrefix"` и `shareSuggestSelections: true` сохраняют все браузерные и Node.js API доступными и автоматически поднимают чаще всего используемые подсказки наверх во всех проектах. Ctrl+Space показывает кандидатов. Enter принимает подсказку или создаёт строку, если список закрыт. |
| Форматирование | Сохранение через секунду после паузы, Prettier, форматирование по Ctrl+Alt+F. |
| Диагностика и тесты | TypeScript и ESLint используют настройки проекта. Error Lens выделяет диагностические строки. Vitest работает в проектах с установленным `vitest` и не показывает ложных уведомлений в остальных папках. |
| Терминал | Windows-профиль выбирает Git Bash. macOS сохраняет выбранную оболочку. |
| Нагрузка и приватность | Кэш, артефакты сборки и lock-файлы исключены из поиска и лишнего наблюдения. Лимит памяти TypeScript учитывает RAM. Телеметрия VS Code, crash reporter и Red Hat YAML отключены. |

**КОД 1** архивирует профиль. **КОД 2** обновляет управляемые параметры и сочетания клавиш, сохраняя личные настройки. Для просмотра изменений запустите `node bin/workstation-setup.js preview`.

При первой настройке Aster предлагает Dark Modern, Solarized Dark, Light Modern и Solarized Light. Галерея позволяет сменить тему позже.
