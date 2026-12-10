import { readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { promisify } from 'node:util';
// One `node --check` per file, run in parallel: same coverage as a serial loop in a fraction of the time.
const run=promisify(execFile),files=[];
for(const dir of ['bin','client','server','protocol','scripts','tests','public','examples']) {
  for(const name of await readdir(dir)) if(/\.(mjs|js)$/.test(name))files.push(`${dir}/${name}`);
}
let next=0;const failures=[];
async function worker(){
  while(next<files.length){
    const file=files[next++];
    try{await run(process.execPath,['--check',file],{windowsHide:true});}
    catch(error){failures.push(`${file}\n${error.stderr||error.message}`);}
  }
}
await Promise.all(Array.from({length:Math.min(availableParallelism(),files.length)},worker));
if(failures.length){process.stderr.write(failures.join('\n')+'\n');console.error(`JavaScript syntax checks failed in ${failures.length} of ${files.length} files.`);process.exit(1);}
console.log(`JavaScript syntax checks passed (${files.length} files).`);
