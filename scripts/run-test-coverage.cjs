'use strict';
const path=require('node:path'),{spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..'),command=require('../package.json').scripts.test;
// The main test command is `node [--import ./tests/helpers/<file>] --test <files>`.
const shape=/^node (?:--import (\.\/tests\/helpers\/[a-zA-Z0-9_.-]+\.mjs) )?--test (.+)$/.exec(command);
if(!shape)throw new Error('Review the coverage runner after changing the main test command');
const preload=shape[1]?['--import',shape[1]]:[],files=shape[2].trim().split(/\s+/);
if(!files.length||files.some(file=>!/^tests\/[a-zA-Z0-9_./-]+\.(?:mjs|cjs|js)$/.test(file)))throw new Error('Unsupported test path in the main test command');
const result=spawnSync(process.execPath,[...preload,'--experimental-test-coverage','--test-coverage-include=lib/**','--test-coverage-include=extensions/**',
  ...process.argv.slice(2),'--test',...files],{cwd:root,stdio:'inherit'});
if(result.error)throw result.error;
if(result.signal)console.error('Coverage test process terminated by '+result.signal);
process.exitCode=result.status??1;
