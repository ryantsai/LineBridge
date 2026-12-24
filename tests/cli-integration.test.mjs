import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub} from '../server/hub.mjs';
import {Tunnels} from '../server/tunnels.mjs';
import {createApps} from '../server/app.mjs';
import {removeClientFixture} from './client-test-utils.mjs';
import {VERSION} from '../server/version.mjs';

async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'linebridge-cli-integration-'));
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic test key'),hub=new Hub(store,vault);
  const tunnels=new Tunnels(store,vault,resolve('.'),0),apps=createApps({hub,tunnels,root:resolve('.'),gatewayPort:0});
  const server=apps.gateway.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  // createApps checks the gateway Host against the port it was constructed with.
  const port=server.address().port;server.close();await new Promise(resolve=>server.once('close',resolve));
  const gateway=createApps({hub,tunnels,root:resolve('.'),gatewayPort:port}).gateway.listen(port,'127.0.0.1');
  await new Promise(resolve=>gateway.once('listening',resolve));
  t.after(async()=>{hub.close();tunnels.close();gateway.closeAllConnections();await new Promise(resolve=>gateway.close(resolve));store.close();await removeClientFixture(directory);});
  const account=await hub.addAccount({label:'CLI synthetic sandbox',kind:'demo'});hub.designate(account.id,'demo-group',true);hub.designate(account.id,'demo-openchat',true);await hub.monitor(account.id,true);
  const other=await hub.addAccount({label:'Ungrantable synthetic sandbox',kind:'demo'});
  const writer=hub.createToken({name:'Synthetic CLI writer',grants:[{accountId:account.id,read:true,send:true}]});
  const reader=hub.createToken({name:'Synthetic CLI reader',grants:[{accountId:account.id,read:true,send:false}]});
  async function cli(args,{token=writer.token,input=''}={}) {
    const env={...process.env,LINE_BRIDGE_URL:`http://127.0.0.1:${port}`,LINE_BRIDGE_TOKEN:token,LINE_BRIDGE_CLIENT_CONFIG:directory};
    delete env.CF_ACCESS_CLIENT_ID;delete env.CF_ACCESS_CLIENT_SECRET;
    return new Promise((resolvePromise,reject)=>{
      const child=spawn(process.execPath,['bin/linebridge.mjs',...args],{env,windowsHide:true,stdio:['pipe','pipe','pipe']});
      const timer=setTimeout(()=>{child.kill();reject(new Error('Synthetic CLI subprocess timed out'));},15000);
      let stdout='',stderr='';child.stdout.on('data',b=>{stdout+=b;});child.stderr.on('data',b=>{stderr+=b;});child.on('error',error=>{clearTimeout(timer);reject(error);});
      child.on('close',code=>{clearTimeout(timer);try{resolvePromise({code,json:JSON.parse(stdout),stdout,stderr});}catch{reject(new Error('CLI did not return JSON'));}});child.stdin.end(input);
    });
  }
  return {store,hub,account,other,writer,reader,directory,cli};
}
test('CLI accounts exposes per-stream receiver success and missing-stream health through the scoped gateway',async t=>{
  const {hub,store,account,cli}=await fixture(t);
  // Keep the synthetic driver; change metadata only to exercise live health.
  store.db.prepare("UPDATE accounts SET kind='line' WHERE id=?").run(account.id);
  const lastSuccessAt=new Date().toISOString();
  hub.runtime.get(account.id).monitorStreams={talk:{channel:'talk',status:'polling',lastAttemptAt:lastSuccessAt,lastSuccessAt,ready:true}};
  const result=await cli(['accounts']);assert.equal(result.code,0);
  const monitor=result.json[0].monitor;
  assert.equal(monitor.health,'waiting');assert.equal(monitor.streams.talk.lastSuccessAt,lastSuccessAt);
  assert.equal(monitor.streams.talk.health,'healthy');assert.equal(monitor.streams['demo-openchat'].lastSuccessAt,null);
  assert.equal(monitor.intervalSeconds,15);assert.equal(monitor.staleAfterMs,75000);assert.ok(monitor.checkedAt);
  hub.runtime.get(account.id).driver.check=async()=>{throw Object.assign(new TypeError('private profile URL and token'),{cause:{code:'ECONNRESET'}});};
  await hub.healthcheck();const retryAccount=(await cli(['accounts'])).json[0];
  assert.equal(retryAccount.status,'connected');assert.equal(retryAccount.accountHealth.status,'retrying');
  assert.equal(retryAccount.accountHealth.lastFailure.code,'ECONNRESET');assert.equal(retryAccount.accountHealth.lastFailure.retryInMs,5000);
  assert.equal(retryAccount.monitor.streams.talk.lastSuccessAt,lastSuccessAt);assert.ok(!JSON.stringify(retryAccount).includes('private profile'));
  const streams=hub.runtime.get(account.id).monitorStreams;
  streams['demo-openchat']={status:'running',lastSuccessAt,ready:true};
  Object.assign(streams.talk,{error:'monitor_poll_failed',pollTimeoutMs:180000,pollDeadlineAt:new Date(Date.now()+180000).toISOString(),lastFailure:{at:lastSuccessAt,kind:'timeout',stage:'poll',errorName:'TimeoutError',elapsedMs:180000,pollTimeoutMs:180000,retryInMs:2000}});
  const retry=(await cli(['accounts'])).json[0].monitor;
  assert.equal(retry.status,'retrying');assert.equal(retry.health,'retrying');assert.equal(retry.streams.talk.status,'polling');
  assert.equal(retry.streams['demo-openchat'].health,'healthy');assert.deepEqual(retry.streams.talk.lastFailure,streams.talk.lastFailure);
  assert.equal(retry.streams.talk.pollTimeoutMs,180000);assert.equal(retry.streams.talk.pollDeadlineAt,streams.talk.pollDeadlineAt);
});

test('installed entrypoint uses scoped gateway reads/search/events and preserves replay for file/stdin sends',async t=>{
  const {hub,account,other,reader,directory,cli}=await fixture(t);
  const version=await cli(['version']);assert.equal(version.code,0);assert.deepEqual(version.json,{service:'LineBridge',version:VERSION});assert.equal(version.stderr,'');
  const accounts=await cli(['accounts']);assert.equal(accounts.code,0);assert.deepEqual(accounts.json.map(a=>a.id),[account.id]);assert.equal(accounts.stderr,'');
  const chats=await cli(['chats','--account',account.id]);assert.deepEqual(chats.json.map(c=>c.id).sort(),['demo-group','demo-openchat']);
  const text='會議 日本語 😀\nمتعدد الأسطر\r\n最後一行\n',path=join(directory,'unicode message.txt');await writeFile(path,text);
  const target=['send','--account',account.id,'--chat','demo-group','--key','cli-integration-key'];
  const first=await cli([...target,'--text-file',path]);assert.equal(first.code,0);assert.equal(first.json.delivery,'sandbox_only');assert.equal(first.json.replayed,false);
  const replay=await cli([...target,'--stdin'],{input:text});assert.equal(replay.code,0);assert.equal(replay.json.messageId,first.json.messageId);assert.equal(replay.json.replayed,true);
  const conflict=await cli([...target,'--text','other synthetic text']);assert.equal(conflict.code,6);assert.equal(conflict.json.error,'idempotency_conflict');
  const read=await cli(['read','--account',account.id,'--chat','demo-group','--limit','1']);assert.equal(read.json.messages.length,1);assert.equal(read.json.messages[0].text,text);assert.equal(read.json.untrustedContent,true);
  const events=await cli(['events','--account',account.id,'--limit','1']);assert.equal(events.json.events.length,1);assert.equal(events.json.events[0].message.text,text);
  const after=await cli(['events','--account',account.id,'--after',String(events.json.cursor)]);assert.deepEqual(after.json.events,[]);assert.equal(after.json.cursor,events.json.cursor);
  for(let i=0;i<3;i++)hub.capture(account.id,'demo-group',{id:`synthetic-search-${i}`,text:`會議 page ${i}`,timestamp:new Date().toISOString()});
  const sequences=[];let before;
  do {
    const page=await cli(['search','--query','會議','--account',account.id,'--chat','demo-group','--limit','1',...(before?['--before',String(before)]:[])]);
    assert.equal(page.code,0);assert.ok(page.json.results.length<=1);sequences.push(...page.json.results.map(r=>r.sequence));before=page.json.hasMore?page.json.nextBefore:null;
  } while(before);
  assert.equal(sequences.length,4);assert.equal(new Set(sequences).size,4);
  const denied=await cli([...target.slice(0,5),'--key','cli-readonly-key','--text','synthetic denial'],{token:reader.token});assert.equal(denied.code,4);assert.equal(denied.json.error,'scope_denied');
  const outside=await cli(['chats','--account',other.id]);assert.equal(outside.code,4);
  hub.designate(account.id,'demo-group',false);assert.equal((await cli(['read','--account',account.id,'--chat','demo-group'])).json.error,'chat_not_designated');
});
test('CLI refresh fetches upstream immediately with monitoring off, preserves scope, and refuses cached-only fallback',async t=>{
  const {hub,store,account,other,reader,cli}=await fixture(t);
  hub.capture(account.id,'demo-group',{id:'cached',text:'old cached message',timestamp:new Date().toISOString()});
  await hub.monitor(account.id,false);await hub.setRefreshSettings({intervalSeconds:3600});
  const driver=hub.driver(account.id),calls=[];
  driver.read=async(chat,limit)=>{calls.push([chat.id,limit]);return {messages:[{id:'fresh',text:'fresh upstream message',timestamp:new Date().toISOString()}],cursor:null,coverage:'Synthetic upstream'};};
  const args=['refresh','--account',account.id,'--chat','demo-group','--limit','1'];
  const refreshed=await cli(args,{token:reader.token});assert.equal(refreshed.code,0);assert.equal(refreshed.json.messages[0].id,'fresh');assert.deepEqual(calls,[['demo-group',1]]);
  assert.equal(store.setting(`monitor:${account.id}`),false);assert.equal(hub.refreshSettings().intervalSeconds,3600);
  driver.read=async()=>{throw new Error('Synthetic upstream unavailable');};
  const failed=await cli(args,{token:reader.token});assert.equal(failed.code,7);assert.equal(failed.json.error,'upstream_unavailable');assert.equal(failed.json.messages,undefined);
  const cached=await cli(['read','--account',account.id,'--chat','demo-group'],{token:reader.token});assert.equal(cached.code,0);assert.equal(cached.json.upstreamError,'upstream_unavailable');
  assert.equal((await cli(['refresh','--account',other.id,'--chat','demo-group'])).code,4);
  hub.designate(account.id,'demo-group',false);assert.equal((await cli(args)).json.error,'chat_not_designated');
});

test('CLI delivery_unknown does not dispatch again, and revocation/pause still apply through the gateway',async t=>{
  const {store,hub,account,writer,cli}=await fixture(t);
  let sends=0;hub.driver(account.id).send=async()=>{sends++;throw new Error('synthetic lost acknowledgement');};
  const args=['send','--account',account.id,'--chat','demo-group','--key','cli-unknown-key','--text','synthetic ambiguity'];
  const first=await cli(args);assert.equal(first.code,8);assert.equal(first.json.error,'delivery_unknown');assert.equal(sends,1);
  const explicitReplay=await cli(args);assert.equal(explicitReplay.code,8);assert.equal(sends,1);
  // receipt reads the ledger only: it exits 0 with the state, never 8, and never dispatches.
  const receipt=await cli(['receipt',...args.slice(1)]);assert.equal(receipt.code,0);assert.equal(receipt.json.state,'unknown');assert.equal(receipt.json.evidence,'unavailable');
  const missing=await cli(['receipt','--account',account.id,'--chat','demo-group','--key','cli-never-sent','--stdin'],{input:'synthetic ambiguity'});assert.equal(missing.json.state,'not_found');
  const conflict=await cli(['receipt',...args.slice(1,-1),'other text']);assert.equal(conflict.code,6);assert.equal(conflict.json.error,'idempotency_conflict');
  assert.equal((await cli(['receipt',...args.slice(1),'--payload','{}'])).code,2,'Exactly one text or payload source');
  assert.equal(sends,1);
  store.setSetting('aiEnabled',false);assert.equal((await cli(['accounts'])).code,7);store.setSetting('aiEnabled',true);
  store.revoke(writer.id);assert.equal((await cli(['accounts'])).code,4);assert.equal(sends,1);
});
test('CLI send is refused outside sendChatIds while reads and accounts still work',async t=>{
  const {hub,account,cli}=await fixture(t),{token}=hub.createToken({name:'Narrow sender',grants:[{accountId:account.id,read:true,send:true,sendChatIds:['demo-openchat']}]});
  const send=(chat,key)=>cli(['send','--account',account.id,'--chat',chat,'--key',key,'--text','synthetic'],{token});
  assert.deepEqual((await cli(['accounts'],{token})).json[0].permissions.sendChatIds,['demo-openchat']);
  assert.equal((await cli(['read','--account',account.id,'--chat','demo-group'],{token})).code,0);
  const denied=await send('demo-group','cli-scope-001');assert.equal(denied.code,4);assert.equal(denied.json.error,'scope_denied');
  assert.equal((await send('demo-openchat','cli-scope-002')).json.delivery,'sandbox_only');
});
