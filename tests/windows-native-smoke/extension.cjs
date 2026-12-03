'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const { auditManagedSettings } = require('../settings-audit-host.cjs');
const { acceptsSettingsAudit, until } = require('./controller.cjs');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function auditSettings() {
  const profilePath = path.join(os.homedir(), '.vscode-workstation/config/workstation-setup/editor-profile.json');
  const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  let audit = auditManagedSettings(vscode, profile.settings);
  // Newly activated extensions can register their settings just after the editor starts.
  for (const deadline = Date.now() + 45000; audit.unregistered.length && Date.now() < deadline;) {
    await pause(3000);
    audit = auditManagedSettings(vscode, profile.settings);
  }
  return { passed: acceptsSettingsAudit(audit), phase: 'readme-audit', editorVersion: vscode.version, appName: vscode.env.appName,
    extensions: vscode.extensions.all.filter(item => !item.packageJSON?.isBuiltin).map(item => item.id + '@' + item.packageJSON.version).sort(), audit };
}

async function run(directory) {
  let result;
  try { result = await auditSettings(); }
  catch (error) { result = { passed: false, phase: 'readme-audit', error: error.stack }; }
  const report = path.join(directory, 'readme-audit-ready.json');
  fs.writeFileSync(report + '.tmp', JSON.stringify(result, null, 2));
  fs.renameSync(report + '.tmp', report);
  await until(() => fs.existsSync(path.join(directory, 'readme-audit-quit')), 'isolated VS Code settings audit exit', 240000);
}

function activate() {
  const directory = process.env.WORKSTATION_NATIVE_SMOKE_SIGNALS;
  if (process.env.WORKSTATION_NATIVE_SMOKE_PHASE !== 'readme-audit' || !directory) {
    throw new Error('Launch this test extension with the isolated VS Code settings audit');
  }
  void run(directory).catch(error => console.error(error.stack)).finally(() => vscode.commands.executeCommand('workbench.action.quit'));
}

module.exports = { activate };
