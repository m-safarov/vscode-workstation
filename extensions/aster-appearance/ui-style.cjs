'use strict';
const fs = require('node:fs');
const path = require('node:path');
// The IDE draws its own interface in Segoe UI and offers no setting for it.
// Aster writes workstation-ui.css beside workbench.html; the workstation's
// interface addon (loaded by workbench.html) reads that file every second and
// applies it, so the whole interface follows the editor font while the
// checkbox is on, and the IDE's own font returns as soon as it is off.
const FILE = 'workstation-ui.css';
const HEADER = '/* Aster Atelier writes the workbench style here. */\n';
const directory = appRoot => path.join(appRoot, 'out', 'vs', 'code', 'electron-browser', 'workbench');
// Only plain family lists are written: names, spaces, quotes, commas, dashes.
const safeFamily = family => typeof family === 'string' && family.trim() && /^[\w\s,'"-]+$/.test(family) ? family.trim() : null;

function css({ uiFont, family }) {
  const safe = uiFont ? safeFamily(family) : null;
  if (!safe) return HEADER;
  // The root carries the IDE's own font; every element that sets its own UI
  // font follows it. Icon fonts, the editor and the terminal keep theirs.
  return HEADER + [
    `.monaco-workbench, .monaco-workbench.windows, .monaco-workbench.mac, .monaco-workbench.linux { font-family: ${safe} !important; }`,
    '.monaco-workbench *:not(.codicon):not([class*="codicon"]):not([class*="icon"]):not([class*="symbol"]):not(.monaco-editor *):not(.xterm *) { font-family: inherit !important; }',
  ].join('\n') + '\n';
}

function write(appRoot, settings) {
  const folder = directory(appRoot);
  if (!fs.existsSync(path.join(folder, 'workbench.html'))) return { skipped: 'workbench.html was not found in ' + folder };
  const file = path.join(folder, FILE), text = css(settings);
  try { if (fs.readFileSync(file, 'utf8') === text) return { unchanged: true, file }; } catch {}
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, text);
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY')) {
      fs.writeFileSync(file, text);
      try { fs.unlinkSync(temporary); } catch {}
    } else {
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
  }
  return { written: true, file };
}

// Setup adds the addon while the IDE is closed. Before Workstation Stability
// 1.3.27 it rode inside Jelly Cursor's script, which also counts.
const addonCache = new Map();
function addonReady(appRoot) {
  if (!appRoot || typeof appRoot !== 'string') return false;
  if (addonCache.has(appRoot)) return addonCache.get(appRoot);
  let ready = false;
  try {
    const folder = directory(appRoot), html = fs.readFileSync(path.join(folder, 'workbench.html'), 'utf8');
    if (html.includes('<!-- workstation-ui:start -->')) ready = fs.existsSync(path.join(folder, 'workstation-ui.js'));
    else ready = html.includes('<!-- jelly-cursor:start -->') && fs.readFileSync(path.join(folder, 'jelly-cursor.js'), 'utf8').includes('/* workstation-ui:start */');
  } catch { ready = false; }
  addonCache.set(appRoot, ready);
  return ready;
}
function resetCache() { addonCache.clear(); }

module.exports = { FILE, HEADER, css, write, directory, safeFamily, addonReady, resetCache };
