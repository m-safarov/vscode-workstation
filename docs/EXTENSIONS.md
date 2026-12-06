# Расширения для VS Code

[Каталог](../config/extensions.json) определяет источники и версии. Профиль `full` применяет полный список. В `lite` остаются Git Branch Panel, Aster, Workstation Stability, Calm TypeScript, Material Icon Theme, русский язык, Tailwind, Prettier и официальный чат Google.

Для TypeScript, JSON, Emmet, поиска и Git доступны встроенные функции VS Code. Полный профиль добавляет ESLint, EditorConfig, React snippets, Error Lens, Prisma, YAML, Vitest (тихо работает только там, где установлен `vitest`, без ложных предупреждений в обычных Vite-проектах) и просмотр статического HTML.

Локальные VSIX ставятся из этого репозитория и поддерживают работу без Ограниченного режима, чтобы настройки и оформление применялись сразу после перезапуска. Doctor сверяет регистрацию и выявляет лишние активные копии. Список расширений доступен через `code --list-extensions --show-versions`.
