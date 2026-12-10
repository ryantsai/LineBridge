import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {staleText} from '../public/wizard.js';

test('wizard staleness text uses the service threshold instead of a hardcoded 60 seconds',async()=>{
  assert.equal(staleText(75000),'超過 75 秒未成功接收');
  assert.equal(staleText(120000),'超過 120 秒未成功接收');
  for(const missing of [undefined,null,0,-1,'75000',NaN,Infinity,1.5])assert.equal(staleText(missing),'超過接收健康門檻未成功接收',String(missing));
  const source=await readFile(new URL('../public/wizard.js',import.meta.url),'utf8');
  assert.ok(!source.includes('超過 60 秒'));assert.match(source,/stale:staleText\(setup\?\.monitor\?\.staleAfterMs\?\?a\?\.monitor\?\.staleAfterMs\)/);
});
