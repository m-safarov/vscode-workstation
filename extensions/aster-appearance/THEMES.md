# Aster palettes and their sources

Each Aster palette follows the colours of a widely used editor theme. Aster does
not copy theme files: it takes the published colour values of the original
(keyword, function, type, variable, property, string, number, tag, attribute,
parameter, comment, operator, regex) and generates every theme file from them
with `scripts/build-aster.cjs`.

All twenty-two themes colour the same 22 code roles through one shared scope map
(TextMate scopes and semantic tokens), so no theme falls back to the IDE's own
colours: keyword, storage (`const`, `function`), function declaration, function
call, method, variable declaration, variable, parameter, property, type, JSX tag
or component, JSX attribute, library name (imports, `support.function`, `console`, `Math`, default library methods), string,
template string, constant (numbers, `true`, `null`), regex, operator,
punctuation, comment, doc comment and invalid. A declaration and its later use
share one hue; the declaration is a little brighter, while user-created functions
and library/built-in calls always stay visibly distinct.

- Every code colour reads at 4.5:1 or more on the editor background; comments
  at 5:1 or more in a clear comment green (OKLCH chroma 0.12; sea green, teal
  or olive green where the palette's strings are green), never grey. Plain
  text reads at 7:1.
- Keyword, string, function, type, comment and variable stay visibly apart
  (OKLab distance 0.07 or more); a colour that comes too close moves in
  lightness first, then slightly in hue.
- Dark palettes keep their hues but not the neon edge: colourfulness is capped
  at OKLCH chroma 0.16 (0.19 on light backgrounds).
- Where the original leaves names in the plain text colour, they take the colour
  VS Code recommends for names (Dark+ light blue, Light+ dark blue).
- Workbench, terminal (each ANSI colour from the palette colour nearest its hue),
  selection, find, bracket pairs (three calm colours in turn) and Git
  decorations are defined in every theme. Squiggles and Error Lens messages use
  the palette's error, warning, info and muted colours at the opacity of the
  managed profile (70, 55, 45 and 35 %); Error Lens draws no backgrounds.

Every two palettes of a kind differ by at least 0.10 in OKLab on average. Since
Aster 2.0.0 every palette is a real IDE colour theme named **Aster <palette>**
(also listed in the IDE's own theme picker), so `workbench.colorTheme` names it
directly and settings.json keeps no colour blocks (brightness and contrast, when
changed, add one block for that theme only). Aster 2.0.0 adds five dark
(**Darcula**, **Xcode Dark**, **Noctis**, **Andromeda**, **Bluloco Dark**) and five
light palettes (**Tokyo Night Light**, **Bluloco Light**, **Flexoki Light**,
**IntelliJ Light**, **Xcode Light**): 12 dark and 10 light in total. Earlier saved
choices open their mapped replacement automatically.

| Aster palette | Follows / Style | Licence of the original |
| --- | --- | --- |
| One Dark Pro | One Dark Pro (Binaryify), after Atom One Dark | MIT |
| One Dark Obsidian | Original Aster dark studio palette (One Dark Pro style, amber/cyan accents) | MIT |
| One Dark Carbon | Original Aster dark studio palette (One Dark Pro style, teal/mint accents) | MIT |
| Dracula | Dracula Theme | MIT |
| Tokyo Night | Tokyo Night (enkia) | MIT |
| Catppuccin Mocha | Catppuccin | MIT |
| GitHub Dark | GitHub VS Code Theme (Primer) | MIT |
| Latte Mist | Original Aster cool soft light palette (Catppuccin Latte style) | MIT |
| Catppuccin Latte | Catppuccin | MIT |
| Latte Cream | Original Aster warm soft light palette (Catppuccin Latte style) | MIT |
| One Light | Atom One Light | MIT |
| GitHub Light | GitHub VS Code Theme (Primer) | MIT |
| Darcula | JetBrains Darcula (VS Code port by rokoroku) | MIT (port) |
| Xcode Dark | Xcode "Default (Dark)" colour scheme (Apple) | colour values only |
| Noctis | Noctis (liviuschera) | MIT |
| Andromeda | Andromeda (EliverLara) | MIT |
| Bluloco Dark | Bluloco Dark (uloco) | LGPL-3.0 (colour values only) |
| Tokyo Night Light | Tokyo Night Light (enkia) | MIT |
| Bluloco Light | Bluloco Light (uloco) | LGPL-3.0 (colour values only) |
| Flexoki Light | Flexoki (Steph Ango) | MIT |
| IntelliJ Light | JetBrains IntelliJ Light colour scheme | colour values only |
| Xcode Light | Xcode "Default (Light)" colour scheme (Apple) | colour values only |

The names identify the colour scheme a palette follows. They are not the
original extensions and are not endorsed by their authors.

## Studio controls

- The gallery has two sections, dark and light; each goes from the darkest
  editor background to the brightest. A click on a theme card applies the
  theme at once.
- **Яркость цветов кода** (−30 … +30 %) makes code colours more or less colourful.
- **Контраст кода** (−20 … +30 %) moves code colours away from or towards the
  background. Text never drops below 4.5:1. A code sample follows both sliders
  live (with the same colour math as the editor); the editor changes with their
  own **Применить** button.

Brightness and contrast controls apply to Aster palettes. VS Code's built-in themes keep their base colours.
