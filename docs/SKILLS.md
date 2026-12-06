# Skills, правила и агент

Установка кладёт в `~/.vscode-workstation` только то, что нужно для работы с Next.js, Node.js и React-проектами. Ничего лишнего: чем меньше контекста, тем быстрее отвечает агент.

| Что | Куда ставится | Зачем |
| --- | --- | --- |
| [WORKSTATION.md](../rules/WORKSTATION.template.md) | `~/.vscode-workstation/WORKSTATION.md` | Главные правила: язык, scope задачи, простой код, проверка |
| Правила design и full-stack | `~/.vscode-workstation/config/rules/` | Подключаются только для задач по дизайну или full-stack (Next.js App Router, Node.js, Prisma, API) |
| [workstation-frontend-mentor](../skills/workstation-frontend-mentor/SKILL.md) | `~/.vscode-workstation/config/skills/` | Модули: state, API, формы, Next.js/React routing, Node.js/Prisma backend, MUI/Tailwind, проверка |
| [workstation-practice](../skills/workstation-practice/SKILL.md) | там же | Учебные задачи |
| [in-chat-screenshot-to-code](../skills/in-chat-screenshot-to-code/SKILL.md) | там же | Вёрстка по screenshot. Источник: [provenance](upstream/IN-CHAT-SCREENSHOT-TO-CODE-PROVENANCE.md) |
| [agent-browser](../skills/agent-browser/SKILL.md) | там же | Проверка страницы в браузере |

Устаревшие дубликаты (`project-coding-rules`, `workstation-workflow`, `agents/workstation-verifier.md`) удалены в 3.13.0, так как современные AI-инструменты выполняют планирование, артефакты и независимую проверку встроенными средствами (`/plan`, `/goal`, subagents), а `WORKSTATION.md` уже загружается автоматически. При обновлении нетронутые копии этих файлов удаляются автоматически.

Skill загружается только когда задача ему подходит; наличие файла не значит, что агент прочитал его в конкретном чате. Только правила без skills: `install --rules-only` ([UNIFIED-RULES.md](UNIFIED-RULES.md)).
