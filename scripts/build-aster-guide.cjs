'use strict';
// Renders the "how to open Aster Atelier" pictures for the extension Details
// page in Russian, English and Tajik: media/open-ru.png, open-en.png, open-tg.png.
// Development only (needs Playwright with Chromium): node scripts/build-aster-guide.cjs
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../extensions/aster-appearance');
const themes = require(path.join(root, 'themes.cjs'));

const TEXT = {
  ru: { title: 'Как открыть Aster Atelier', press: 'Нажмите', type: 'Введите', pick: 'Выберите и нажмите Enter',
    command: 'Aster Atelier: Темы и шрифты', footer: '22 темы и 10 шрифтов — применяются сразу', dark: 'Тёмные', light: 'Светлые' },
  en: { title: 'How to open Aster Atelier', press: 'Press', type: 'Type', pick: 'Select it and press Enter',
    command: 'Aster Atelier: Themes and Fonts', footer: '22 themes and 10 fonts — applied instantly', dark: 'Dark', light: 'Light' },
  tg: { title: 'Aster Atelier-ро чӣ хел кушодан', press: 'Пахш кунед', type: 'Нависед', pick: 'Интихоб кунед ва Enter-ро пахш кунед',
    command: 'Aster Atelier: Темы и шрифты', footer: '22 тема ва 10 шрифт — дарҳол иваз мешаванд', dark: 'Торик', light: 'Равшан' },
};
const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function swatches(kind) {
  return themes.THEMES.filter(theme => theme.type === kind).map(theme => {
    const bg = theme.colors['editor.background'], fg = theme.colors['editor.foreground'], r = theme.roles;
    return `<div class="sw" style="background:${bg};color:${fg}"><code><b style="color:${r.keyword}">if</b> <i style="color:${r.functionCall}">fn</i> <u style="color:${r.string}">"s"</u></code><span>${escape(theme.name)}</span></div>`;
  }).join('');
}

function html(t) {
  const font = pathToFileURL(path.join(root, 'fonts/jetbrainsmono/JetBrainsMono[wght].ttf')).href;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face { font-family: 'JB'; src: url('${font}'); font-weight: 100 800; }
* { box-sizing: border-box; margin: 0; }
body { width: 1200px; height: 590px; background: linear-gradient(135deg, #0f172a, #111827 60%, #0b1220); color: #e5e7eb;
  font-family: Inter, 'Segoe UI', sans-serif; padding: 34px 44px; }
h1 { font-size: 40px; font-weight: 800; letter-spacing: -.5px; margin-bottom: 26px; color: #f8fafc; }
.steps { display: grid; grid-template-columns: 1fr 44px 0.9fr 44px 1.35fr; align-items: stretch; }
.card { background: #1e293b; border: 2px solid #334155; border-radius: 18px; padding: 20px 22px; display: flex; flex-direction: column; gap: 16px; }
.num { width: 38px; height: 38px; border-radius: 50%; background: #38bdf8; color: #0b1220; font-weight: 800; font-size: 22px; display: grid; place-items: center; }
.cap { font-size: 25px; font-weight: 700; color: #f1f5f9; line-height: 1.2; }
.keys { display: flex; align-items: center; gap: 8px; }
kbd { font-family: 'JB', monospace; font-size: 25px; font-weight: 700; background: #f8fafc; color: #0f172a; border-radius: 10px; padding: 8px 12px; box-shadow: 0 4px 0 #94a3b8; }
.plus { font-size: 24px; color: #94a3b8; font-weight: 700; }
.input { font-family: 'JB', monospace; font-size: 26px; background: #0f172a; border: 2px solid #38bdf8; border-radius: 10px; padding: 10px 14px; color: #f8fafc; }
.input s { text-decoration: none; color: #64748b; }
.caret { display: inline-block; width: 3px; height: 28px; background: #38bdf8; vertical-align: -5px; margin-left: 2px; }
.item { font-size: 22px; font-weight: 700; background: #0ea5e9; color: #04111d; border-radius: 10px; padding: 12px 14px; }
.arrow { display: grid; place-items: center; font-size: 40px; color: #38bdf8; font-weight: 800; }
.gallery { margin-top: 26px; display: grid; grid-template-columns: 84px 1fr; row-gap: 10px; align-items: center; }
.row { display: grid; grid-template-columns: repeat(12, 1fr); gap: 6px; }
.label { font-size: 17px; font-weight: 700; color: #94a3b8; }
.sw { border-radius: 8px; padding: 7px 6px 5px; border: 1px solid #ffffff22; overflow: hidden; }
.sw code { font-family: 'JB', monospace; font-size: 12.5px; display: block; white-space: nowrap; }
.sw b, .sw i, .sw u { font-style: normal; font-weight: 700; text-decoration: none; }
.sw span { display: block; font-size: 10.5px; font-weight: 600; opacity: .85; margin-top: 3px; line-height: 1.15; min-height: 24px; }
.footer { margin-top: 18px; font-size: 22px; font-weight: 700; color: #7dd3fc; }
</style></head><body>
<h1>${escape(t.title)}</h1>
<div class="steps">
  <div class="card"><div class="num">1</div><div class="cap">${escape(t.press)}</div>
    <div class="keys"><kbd>Ctrl</kbd><span class="plus">+</span><kbd>Shift</kbd><span class="plus">+</span><kbd>P</kbd></div></div>
  <div class="arrow">→</div>
  <div class="card"><div class="num">2</div><div class="cap">${escape(t.type)}</div>
    <div class="input"><s>&gt;</s> aster<span class="caret"></span></div></div>
  <div class="arrow">→</div>
  <div class="card"><div class="num">3</div><div class="cap">${escape(t.pick)}</div><div class="item">${escape(t.command)}</div></div>
</div>
<div class="gallery"><div class="label">${escape(t.dark)}</div><div class="row">${swatches('dark')}</div>
<div class="label">${escape(t.light)}</div><div class="row">${swatches('light')}</div></div>
<div class="footer">${escape(t.footer)}</div>
</body></html>`;
}

async function main() {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-guide-'));
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 590 }, deviceScaleFactor: 1.5 });
    for (const [language, text] of Object.entries(TEXT)) {
      const file = path.join(directory, language + '.html');
      fs.writeFileSync(file, html(text));
      await page.goto(pathToFileURL(file).href);
      await page.evaluate(() => document.fonts.ready);
      const target = path.join(root, 'media', 'open-' + language + '.png');
      await page.screenshot({ path: target });
      console.log(target);
    }
  } finally {
    await browser.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { TEXT, html };
