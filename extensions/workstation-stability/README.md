# Workstation Stability

Служебное расширение VS Code. Применяет настройки профиля и показывает конфликты с настройками проекта. Обычные подсказки IntelliSense и импорт остаются доступны при отключённых AI-подсказках.

- **Workstation: Apply and Check Editor Settings** применяет локальный план и показывает результат в **Output → Workstation Stability**.
- **Workstation: Inspect Project Setting Conflicts (Read Only)** проверяет настройки проекта.
- **Workstation: Open Conflicting Settings File** открывает найденный файл настроек.
- **Workstation: Reconnect MCP (Reload Window)** перезагружает активное окно VS Code.

Встроенная помощь с настройкой по умолчанию выключена. Личный API-ключ добавляется командой **Workstation: Configure AI API Key** и хранится в SecretStorage.
