import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {packInfo,validateArchive} from '../scripts/package.mjs';
import {npm} from '../scripts/npm.mjs';
import {VERSION} from '../server/version.mjs';
test('pack metadata is read from both the npm 11 array and the npm 12 object keyed by package name',()=>{
  const info={name:'line-bridge',filename:'line-bridge-0.0.0.tgz',files:[]};
  assert.deepEqual(packInfo(JSON.stringify([info])),info);
  assert.deepEqual(packInfo(JSON.stringify({'line-bridge':info})),info);
});
test('npm archive contains only the portable application and no desktop, private data or executables',()=>{
  const pack=packInfo(npm(['pack','--dry-run','--json','--ignore-scripts'],{cwd:process.cwd()}));validateArchive(pack.files);
  assert.equal(pack.name,'line-bridge');assert.equal(pack.version,VERSION);
  assert.equal(JSON.parse(readFileSync('package.json','utf8')).license,'MIT');
  assert.ok(pack.files.some(file=>file.path==='LICENSE'));
  assert.throws(()=>validateArchive(pack.files.filter(file=>file.path!=='LICENSE')),/Missing package file: LICENSE/);
  const pkg=JSON.parse(readFileSync('package.json','utf8'));assert.equal(pkg.bin.linebridge,'bin/linebridge.mjs');assert.equal(pkg.engines.node,'>=24.0.0');assert.equal(pkg.scripts.postinstall,undefined);assert.equal(pkg.devDependencies?.['@tauri-apps/cli'],undefined);assert.deepEqual(pkg.os,['win32','darwin','linux']);
  for(const path of ['data/bridge.sqlite','public/vault-key.bin','src-tauri/tauri.conf.json','runtime/node.exe','crates/bridge-core/src/main.rs','public/../data/secret','protocol/line-worker.cjs'])assert.throws(()=>validateArchive([...pack.files,{path}]),/unexpected file/);
});
