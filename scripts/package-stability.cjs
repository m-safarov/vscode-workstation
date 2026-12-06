'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { zipEntries } = require('./vsix-zip.cjs');

function payload(root = path.resolve(__dirname, '..')) {
  const source = path.join(root, 'extensions/workstation-stability');
  return new Map(['package.json', 'extension.js', 'profile.cjs', 'import-suggestions.cjs', 'inline-diff-guard.cjs', 'google-chat.cjs', 'questions.cjs', 'ai-assistant.cjs', 'react-snippets.cjs', 'README.md', 'icon.png'].map(name => [name, fs.readFileSync(path.join(source, name))]));
}
function buildVsix(root = path.resolve(__dirname, '..')) {
  const source = path.join(root, 'extensions/workstation-stability');
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  if (manifest.publisher !== 'workstation' || manifest.name !== 'stability-helper' || !/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error('Unexpected helper identity');
  const entries = [
    ['[Content_Types].xml', Buffer.from('<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="json" ContentType="application/json"/><Default Extension="png" ContentType="image/png"/><Default Extension="js" ContentType="application/javascript"/><Default Extension="cjs" ContentType="application/javascript"/><Default Extension="md" ContentType="text/markdown"/><Default Extension="txt" ContentType="text/plain"/><Default Extension="vsixmanifest" ContentType="text/xml"/></Types>')],
    ['extension.vsixmanifest', Buffer.from('<?xml version="1.0" encoding="utf-8"?><PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011"><Metadata><Identity Language="en-US" Id="stability-helper" Version="'+manifest.version+'" Publisher="workstation"/><DisplayName>Workstation Stability</DisplayName><Description xml:space="preserve">Applies the managed VS Code profile and verifies editor settings.</Description><Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.107.0"/></Properties></Metadata><Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/><Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/><Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/><Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/icon.png" Addressable="true"/></Assets></PackageManifest>')],
    ...[...payload(root)].map(([name, bytes]) => ['extension/' + name, bytes]),
    ['extension/LICENSE.txt', fs.readFileSync(path.join(root, 'LICENSE'))],
  ];
  return { file: path.join(source, 'workstation-stability-' + manifest.version + '.vsix'), bytes: zipEntries(entries) };
}
if (require.main === module) {
  const result = buildVsix();
  fs.writeFileSync(result.file, result.bytes);
  console.log(path.relative(path.resolve(__dirname, '..'), result.file));
}
module.exports = { buildVsix, payload };
