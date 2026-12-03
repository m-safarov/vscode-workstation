'use strict';
// Drives the IDE's own tsserver (TypeScript bundled with VS Code) and asks
// for completions of exports from installed-but-not-yet-imported packages.
// Usage: node autoimport-check.cjs <tsserver.js> <projectDir> <auto|on|off>
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const [tsserver, project, mode] = process.argv.slice(2);
const file = path.join(project, 'app', 'check.tsx');
const probes = [
  ['useRou', 'useRouter', 'next/navigation'],
  ['twMer', 'twMerge', 'tailwind-merge'],
  ['formatDist', 'formatDistance', 'date-fns'],
  ['useQue', 'useQuery', '@tanstack/react-query'],
  ['clsx', 'clsx', 'clsx'],
  ['Camer', 'Camera', 'lucide-react'],
  ['motio', 'motion', 'framer-motion'],
  ['useSta', 'useState', 'react'],
];
const lines = ['export default function Check() {', ...probes.map(([typed], i) => `  const v${i} = ${typed}`), '  return null', '}', ''];
fs.writeFileSync(file, lines.join('\n'));

const child = spawn(process.execPath, [tsserver, '--useInferredProjectPerProjectRoot', '--disableAutomaticTypingAcquisition', '--locale', 'en'], { stdio: ['pipe', 'pipe', 'inherit'] });
let buffer = Buffer.alloc(0), seq = 0;
const pending = new Map();
child.stdout.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const header = buffer.indexOf('\r\n\r\n');
    if (header < 0) return;
    const length = Number(/Content-Length: (\d+)/.exec(buffer.slice(0, header).toString())[1]);
    if (buffer.length < header + 4 + length) return;
    const message = JSON.parse(buffer.slice(header + 4, header + 4 + length).toString());
    buffer = buffer.slice(header + 4 + length);
    if (message.type === 'response' && pending.has(message.request_seq)) { pending.get(message.request_seq)(message); pending.delete(message.request_seq); }
  }
});
function request(command, args) {
  const id = ++seq;
  child.stdin.write(JSON.stringify({ seq: id, type: 'request', command, arguments: args }) + '\n');
  return new Promise(resolve => pending.set(id, resolve));
}
(async () => {
  await request('configure', { preferences: { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true,
    includePackageJsonAutoImports: mode, importModuleSpecifierPreference: 'shortest', quotePreference: 'double',
    autoImportFileExcludePatterns: (process.env.EXCLUDES || '').split(',').filter(Boolean) } });
  await request('open', { file, fileContent: lines.join('\n'), scriptKindName: 'TSX', projectRootPath: project });
  const results = [];
  for (const [index, [typed, expected, source]] of probes.entries()) {
    const started = process.hrtime.bigint();
    const response = await request('completionInfo', { file, line: index + 2, offset: `  const v${index} = ${typed}`.length + 1, prefix: typed, includeExternalModuleExports: true });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const entries = response.body?.entries || [];
    const hit = entries.find(entry => entry.name === expected && (entry.source === source || entry.data?.moduleSpecifier === source || entry.sourceDisplay?.[0]?.text === source));
    results.push({ typed, expected, from: source, suggested: Boolean(hit), entries: entries.length, incomplete: response.body?.isIncomplete === true, names: entries.slice(0,4).map(e => e.name + "<" + (e.source||"") + ">"), ms: Math.round(ms) });
  }
  console.log(JSON.stringify({ mode, results }, null, 1));
  child.kill();
})().catch(error => { console.error(error); child.kill(); process.exit(1); });
