# Дастурҳои ҳозираи VS Code

Snapshot-и 14.10.2026 як **WORKSTATION.md мустақил**, ду contextual rule ва ду guide дорад. Қоидаҳои кӯҳнаи `workstation-01`, `workstation-02`, `workstation-03`, `workstation-unified-core`, `workstation-unified-sources` ва дигар нусхаҳои такрорӣ ба payload-и ҳозира дохил намешаванд. Дастури асосӣ дар ҳар чати нав бе slash command истифода мешавад; ду rule бо `trigger: model_decision` барои мавзӯъҳои мувофиқанд.

| Source дар repo | Ҷойи насб |
|---|---|
| [rules/WORKSTATION.template.md](../rules/WORKSTATION.template.md) | `~/.vscode-workstation/WORKSTATION.md` |
| [rules/workstation-unified-design.template.md](../rules/workstation-unified-design.template.md) | `~/.vscode-workstation/config/rules/workstation-unified-design.md` |
| [rules/workstation-unified-full-stack.template.md](../rules/workstation-unified-full-stack.template.md) | `~/.vscode-workstation/config/rules/workstation-unified-full-stack.md` |
| [resources/guides/design.md](../resources/guides/design.md) | `~/.vscode-workstation/config/workstation-unified/guides/design.md` |
| [resources/guides/full-stack.md](../resources/guides/full-stack.md) | `~/.vscode-workstation/config/workstation-unified/guides/full-stack.md` |

Full [bootstrap](../README.md#две-команды-powershell) ҳамин панҷ файлро ҳамроҳи settings, skills ва extensions мегузорад. Барои фақат ҳамин панҷ файл аз папкаи repo:

```powershell
node bin/workstation-setup.js install --rules-only --name "Разработчик" --dry-run
node bin/workstation-setup.js install --rules-only --name "Разработчик"
```

`--dry-run` файлҳоро намегардонад. Ҳангоми тағйири воқеӣ backup сохта мешавад. `--rules-only` editor settings, MCP, font ва extensions-ро насб намекунад; барои профили пурра командаи README-ро истифода кун. Файлҳои шахсии дигар дар ин папкаҳо аз рӯйи тахмин пок карда намешаванд.

Барои санҷиши runtime, баъди Reload Window чати нав кушо ва кори хурди frontend ё design бидеҳ. Мавҷуд будани файл ва frontmatter танҳо насбро нишон медиҳад; истифодаи воқеии rule дар чати AI алоҳида санҷида мешавад.
