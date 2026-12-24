import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:net';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import vm from 'node:vm';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {Tunnels} from '../server/tunnels.mjs';
import {createApps} from '../server/app.mjs';
import {debugDescription} from '../public/activity.js';
import {label,errorText} from '../public/locale.js';

const DAY=86400000,HOUR=3600000;
async function setup(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'test'),hub=new Hub(store,vault);
  t.after(async()=>{await hub.drain();store.close();});
  const account=async()=>{const {id}=await hub.addAccount({label:'Retention sandbox',kind:'demo'});hub.designate(id,'demo-group',true);await hub.monitor(id,true);return id;};
  const add=(id,messageId,days=0)=>{const seq=hub.capture(id,'demo-group',{id:messageId,senderId:'synthetic-sender',text:`needle ${messageId}`,timestamp:null});if(days&&seq)at(id,messageId,new Date(Date.now()-days*DAY).toISOString());return seq;};
  const at=(id,messageId,value)=>store.db.prepare('UPDATE messages SET at=? WHERE account_id=? AND message_id=?').run(value,id,messageId);
  const ids=id=>store.db.prepare('SELECT message_id FROM messages WHERE account_id=? ORDER BY seq').all(id).map(row=>row.message_id);
  const audits=action=>store.audits(2000).filter(row=>row.action===action);
  const set=(id,days)=>store.setSetting(`archiveRetentionDays:${id}`,days);
  return {store,vault,hub,account,add,at,ids,audits,set};
}
const count=(store,table)=>store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
const confirmation=({currentDays,before,messages,sequence})=>({confirmed:true,preview:{currentDays,before,messages,sequence}});
async function until(check){for(let i=0;i<400&&!check();i++)await delay(5);assert.ok(check(),'timed out waiting for the background clean-up');}
// The hourly timer is the only interval: account checks keep their own shorter one.
async function started(t,hub){t.mock.timers.enable({apis:['setInterval']});await hub.initialize();return ms=>t.mock.timers.tick(ms);}

test('retention defaults to keeping everything, and an unreadable or invalid stored value counts as 0',async t=>{
  const {store,hub,account,add,ids,set}=await setup(t),id=await account();add(id,'ancient',4000);
  const shown=()=>{const {retention,retentionPolicy}=hub.view(store.account(id)).monitor;assert.equal(hub.events(adminActor,id).retention,retention);return [retention,retentionPolicy];};
  assert.deepEqual(shown(),[null,'until_account_removed']);
  for(const bad of [-1,1.5,3651,'30',null,true,[30],{days:30}]){set(id,bad);assert.deepEqual(shown(),[null,'until_account_removed'],JSON.stringify(bad));await hub.cleanExpired();}
  store.db.prepare('UPDATE settings SET value=? WHERE key=?').run('{broken',`archiveRetentionDays:${id}`);
  assert.deepEqual(shown(),[null,'until_account_removed']);assert.equal(hub.retentionPreview(id,30).currentDays,0);await hub.cleanExpired();
  assert.deepEqual(ids(id),['ancient']);assert.equal(count(store,'archive_tombstones'),0);
  set(id,3650);assert.deepEqual(shown(),[3650,'days_since_archived']);
});

test('saving a limit deletes only the previewed messages, by archive time, and leaves everything else in place',async t=>{
  const {store,hub,account,add,ids,audits}=await setup(t),id=await account(),other=await account();
  add(id,'old-1',31);const last=add(id,'old-2',30.01);add(id,'new',29.9);add(other,'old-1',500);
  store.putSecret(id,'monitor.square:demo-group','synthetic-cursor');const secrets=()=>JSON.stringify(store.db.prepare('SELECT * FROM secrets').all().concat(store.db.prepare('SELECT * FROM chats').all())),kept=secrets(),audited=count(store,'audit');
  const preview=hub.retentionPreview(id,30);
  assert.deepEqual([preview.accountId,preview.currentDays,preview.retentionDays,preview.messages,preview.sequence],[id,0,30,2,last]);
  assert.equal(count(store,'audit'),audited);assert.deepEqual(ids(id),['old-1','old-2','new'],'a preview changes nothing');
  add(id,'late',40); // expired already, but archived after the preview
  assert.deepEqual(await hub.setRetention(id,{retentionDays:30,...confirmation(preview)}),{accountId:id,retentionDays:30,deleted:2,complete:true,walCleared:true});
  assert.deepEqual(ids(id),['new','late']);assert.deepEqual(ids(other),['old-1']);assert.equal(secrets(),kept);assert.equal(count(store,'message_search'),3);
  assert.equal(add(id,'old-1'),null,'the tombstone refuses a replay');assert.ok(add(id,'next')>last+2,'sequences are never reused');
  const [change]=audits('account.archive-retention'),[cleaned]=audits('archive.retention-cleanup');
  assert.deepEqual([change.actor,change.account_id,change.outcome,change.details],['local-admin',id,'ok',{retentionDays:30}]);
  assert.deepEqual([cleaned.actor,cleaned.account_id,cleaned.chat_id,cleaned.outcome,cleaned.details],['local-admin',id,null,'ok',{deletedMessages:2}]);
  assert.equal(hub.view(store.account(id)).monitor.retention,30);
  await hub.cleanExpired();assert.deepEqual(ids(id),['new','next'],'the next background run applies the limit to the rest');
});

test('turning a limit on or shortening it needs the confirmation of an unchanged preview',async t=>{
  const {store,hub,account,add,ids,audits,set}=await setup(t),id=await account();add(id,'a',50);add(id,'b',50);
  const refused=async(input,expected)=>{const before=store.setting(`archiveRetentionDays:${id}`,0);await assert.rejects(async()=>hub.setRetention(id,input),expected,JSON.stringify(input));assert.equal(store.setting(`archiveRetentionDays:${id}`,0),before);},changed={code:'retention_changed'},unconfirmed={code:'retention_confirmation_required'};
  const preview=hub.retentionPreview(id,30),{confirmed,preview:seen}=confirmation(preview);
  await refused({retentionDays:30},unconfirmed);await refused({retentionDays:30,confirmed},unconfirmed);await refused({retentionDays:30,preview:seen},unconfirmed);
  for(const bad of [{},{retentionDays:-1},{retentionDays:3651},{retentionDays:1.5},{retentionDays:'30'},{retentionDays:NaN},{retentionDays:30,confirmed:false,preview:seen},{retentionDays:30,confirmed,preview:{...seen,before:'yesterday'}},{retentionDays:30,confirmed,preview:{...seen,before:null}},{retentionDays:30,confirmed,preview:seen,all:true}])await refused(bad,{name:'ZodError'});
  // The preview must be for these days, recent, and not claim a later cutoff than the limit allows.
  await refused({retentionDays:7,confirmed,preview:seen},changed);await refused({retentionDays:40,confirmed,preview:seen},changed);
  for(const shift of [60000,-2*HOUR])await refused({retentionDays:30,confirmed,preview:{...seen,before:new Date(Date.parse(seen.before)+shift).toISOString()}},changed);
  await refused({retentionDays:30,confirmed,preview:{...seen,messages:1}},changed);await refused({retentionDays:30,confirmed,preview:{...seen,sequence:Number.MAX_SAFE_INTEGER}},changed);
  set(id,60);await refused({retentionDays:30,confirmed,preview:seen},changed);await refused({retentionDays:30},unconfirmed);set(id,0);
  hub.purgeArchive(id,'demo-group',{confirmed:true,sequence:1});await refused({retentionDays:30,confirmed,preview:seen},changed);
  await refused({retentionDays:30},unconfirmed);assert.deepEqual(ids(id),['b']);assert.equal(audits('account.archive-retention').length,0);
  await assert.rejects(async()=>hub.setRetention('missing',{retentionDays:0}),{code:'account_not_found'});assert.throws(()=>hub.retentionPreview('missing',1),{code:'account_not_found'});
  for(const bad of [-1,3651,1.5,NaN,'30'])assert.throws(()=>hub.retentionPreview(id,bad),{name:'ZodError'});
});

test('raising the limit or setting 0 needs no confirmation and deletes nothing',async t=>{
  const {store,hub,account,add,ids,audits,set}=await setup(t),id=await account();add(id,'old',500);set(id,30);
  for(const retentionDays of [90,90,0])assert.deepEqual(await hub.setRetention(id,{retentionDays}),{accountId:id,retentionDays,deleted:0,complete:true,walCleared:true});
  assert.deepEqual(ids(id),['old']);assert.equal(store.setting(`archiveRetentionDays:${id}`),0);
  assert.deepEqual(audits('account.archive-retention').map(row=>row.details.retentionDays),[0,90],'an unchanged value is not audited');assert.equal(audits('archive.retention-cleanup').length,0);
});

test('the background clean-up starts an hour after start, repeats hourly and covers disconnected accounts',async t=>{
  const {store,hub,account,add,ids,audits,set}=await setup(t),off=await account(),on=await account(),unlimited=await account();
  for(const id of [off,on,unlimited])add(id,'old',11);add(on,'fresh',9);set(off,10);set(on,10);hub.disconnect(off);store.connect(off,false);
  const tick=await started(t,hub);hub.disconnect(off);tick(HOUR-1);await delay(30);assert.deepEqual(ids(off),['old']);
  tick(1);await until(()=>!ids(off).length&&ids(on).length===1);assert.deepEqual(ids(on),['fresh']);assert.deepEqual(ids(unlimited),['old']);
  assert.deepEqual(audits('archive.retention-cleanup').map(row=>[row.actor,row.outcome,row.details]),Array(2).fill(['system','ok',{deletedMessages:1}]));
  tick(HOUR);await delay(30);assert.equal(audits('archive.retention-cleanup').length,2,'a run that deleted nothing is not audited');
  add(on,'older',12);tick(HOUR);await until(()=>!ids(on).includes('older'));
});

test('batches stay small, runs never overlap, and a new setting stops the running one',async t=>{
  const {store,hub,account,add,ids,audits,set}=await setup(t),id=await account(),next=await account();
  for(let i=0;i<350;i++)add(id,`old-${i}`,20);add(next,'old',20);set(id,10);set(next,10);
  let batches=0;const purge=store.purgeExpired.bind(store);store.purgeExpired=(...args)=>{const before=count(store,'messages'),result=purge(...args);assert.ok(before-count(store,'messages')<=100);batches++;return result;};
  const run=hub.cleanExpired();assert.equal(hub.cleanExpired(),undefined,'a second run is skipped while one is active');
  await until(()=>batches===1);assert.equal(ids(id).length,250);add(id,'arrived');
  await hub.setRetention(id,{retentionDays:0});await run;
  assert.equal(ids(id).length,251,'0 stops the clean-up at the next batch');assert.deepEqual(ids(next),[],'other accounts continue');
  assert.deepEqual(audits('archive.retention-cleanup').map(row=>row.details.deletedMessages),[1,100]);
  // A save waits for the running clean-up, which must not apply the new limit itself.
  set(id,10);const active=hub.cleanExpired();await until(()=>ids(id).length===151);
  add(id,'between',7);const preview=hub.retentionPreview(id,5);add(id,'unseen',7);
  const saved=await hub.setRetention(id,{retentionDays:5,...confirmation(preview)});await active;
  assert.equal(saved.deleted,151);assert.deepEqual(ids(id),['arrived','unseen']);
  assert.equal(audits('archive.retention-cleanup')[0].details.deletedMessages,151,'one record per run, not per batch');
});

test('a running clean-up leaves a limit confirmed meanwhile to its own confirmed deletion',async t=>{
  const {store,hub,account,add,at,ids,audits,set}=await setup(t),first=await account(),second=await account();
  for(let i=0;i<150;i++)add(first,`first-${i}`,50);add(second,'shown',50);set(first,30);
  const [busy,later]=store.accounts()[0].id===first?[first,second]:[second,first];
  if(busy!==first){set(first,0);set(second,30);for(let i=0;i<150;i++)add(second,`second-${i}`,50);}
  const before=ids(later).length,running=hub.cleanExpired(),preview=hub.retentionPreview(later,30);assert.equal(preview.messages,before);
  const saving=hub.setRetention(later,{retentionDays:30,...confirmation(preview)});add(later,'unseen');at(later,'unseen',new Date(Date.now()-40*DAY).toISOString());
  assert.equal((await saving).deleted,before);await running;assert.deepEqual(ids(later),['unseen']);
  assert.deepEqual(audits('archive.retention-cleanup').filter(row=>row.account_id===later).map(row=>row.actor),['local-admin']);
});

test('a limit changed away and back during a clean-up is a new limit',async t=>{
  for(const away of [0,60]){
    const {store,hub,account,add,at,ids,audits,set}=await setup(t);await account();await account();const [busy,later]=store.accounts().map(a=>a.id);
    for(const id of [busy,later]){set(id,30);for(let i=0;i<150;i++)add(id,`old-${i}`,50);}
    const running=hub.cleanExpired();await until(()=>ids(busy).length<150);await hub.setRetention(later,{retentionDays:away});
    const saving=hub.setRetention(later,{retentionDays:30,...confirmation(hub.retentionPreview(later,30))});add(later,'unseen');at(later,'unseen',new Date(Date.now()-40*DAY).toISOString());
    assert.equal((await saving).deleted,150);await running;assert.deepEqual(ids(later),['unseen']);
    assert.deepEqual(audits('archive.retention-cleanup').filter(row=>row.account_id===later).map(row=>row.actor),['local-admin']);
  }
});

test('an hourly run that cannot read the accounts never stops the service',async t=>{
  const {store,hub,account,add,ids,set}=await setup(t),id=await account();add(id,'old',50);set(id,30);const tick=await started(t,hub),accounts=store.accounts;
  store.accounts=()=>{throw Error('synthetic disk error');};assert.doesNotThrow(()=>tick(HOUR));
  store.accounts=accounts;tick(HOUR);await until(()=>!ids(id).length);
});

test('the background clean-up never waits for another program holding the database',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'linebridge-retention-')),path=join(dir,'test.sqlite');
  const store=new Store(path),hub=new Hub(store,new Vault(randomBytes(32),'test')),other=new DatabaseSync(path);
  t.after(async()=>{other.close();await hub.drain();store.close();await rm(dir,{recursive:true,force:true});});
  const {id}=await hub.addAccount({label:'Retention sandbox',kind:'demo'});hub.designate(id,'demo-group',true);await hub.monitor(id,true);
  hub.capture(id,'demo-group',{id:'old',senderId:'s',text:'x',timestamp:null});store.db.prepare('UPDATE messages SET at=?').run(new Date(Date.now()-40*DAY).toISOString());store.setSetting(`archiveRetentionDays:${id}`,30);
  other.exec('BEGIN IMMEDIATE');assert.equal(count(store,'messages'),1);const start=performance.now();await hub.cleanExpired();const waited=performance.now()-start;other.exec('ROLLBACK');
  assert.ok(waited<1000,`blocked for ${Math.round(waited)} ms`);assert.equal(count(store,'messages'),1);
  assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout,5000);
  await hub.cleanExpired();assert.equal(count(store,'messages'),0);
});

test('drain waits for the running batch and stops before the store closes',async t=>{
  const {hub,account,add,ids,set}=await setup(t),id=await account();for(let i=0;i<250;i++)add(id,`old-${i}`,20);set(id,10);
  const run=hub.cleanExpired();await until(()=>ids(id).length===150);await hub.drain();await run;
  assert.equal(ids(id).length,150);assert.equal(hub.cleanExpired(),undefined);
  const closed=new Hub(new Store(':memory:'),new Vault(randomBytes(32),'test'));t.mock.timers.enable({apis:['setInterval']});await closed.initialize();closed.close();closed.store.close();t.mock.timers.tick(5*HOUR);
});

test('bad clock values and archive times never cause a deletion',async t=>{
  const {store,hub,account,add,at,ids,set}=await setup(t),id=await account();set(id,10);
  const kept=['','not a time','2020-99-99T00:00:00.000Z','-000001-01-01T00:00:00.000Z','+010000-01-01T00:00:00.000Z','1970-01-01T00:00:00.000Z',new Date(Date.now()+DAY).toISOString()];
  kept.forEach((value,i)=>{add(id,`k${i}`);at(id,`k${i}`,value);});add(id,'recent',9);
  assert.equal(hub.retentionPreview(id,1).messages,1);await hub.cleanExpired();assert.equal(ids(id).length,kept.length+1);
  add(id,'old',20);const now=Date.now;
  for(const bad of [NaN,-1,0,Infinity,-Infinity,9e15]){Date.now=()=>bad;try{assert.equal(hub.retentionPreview(id,10).messages,0,String(bad));await hub.cleanExpired();}finally{Date.now=now;}}
  assert.ok(ids(id).includes('old'));await hub.cleanExpired();assert.ok(!ids(id).includes('old'));
  assert.equal(count(store,'archive_tombstones'),1);
});

test('a failed clean-up rolls back its batch, records a safe code, spares other accounts and is retried',async t=>{
  const {store,hub,account,add,ids,audits,set}=await setup(t),id=await account(),other=await account();add(id,'old',20);add(other,'old',20);set(id,10);set(other,10);
  const prepare=store.db.prepare.bind(store.db);
  store.db.exec(`CREATE TRIGGER synthetic_failure BEFORE DELETE ON messages WHEN old.account_id='${id}' BEGIN SELECT RAISE(ABORT,'secret synthetic detail'); END`);
  await hub.cleanExpired();assert.deepEqual(ids(id),['old']);assert.deepEqual(ids(other),[]);assert.equal(count(store,'archive_tombstones'),1);
  const failed=audits('archive.retention-cleanup').find(row=>row.outcome==='failed');assert.deepEqual([failed.actor,failed.account_id,failed.details],['system',id,{failureKind:'storage'}]);
  // The setting is saved even if its own clean-up fails, and the answer says so.
  const saved=await hub.setRetention(id,{retentionDays:5,...confirmation(hub.retentionPreview(id,5))});assert.deepEqual([saved.retentionDays,saved.deleted,saved.complete],[5,0,false]);
  store.db.exec('DROP TRIGGER synthetic_failure');await hub.cleanExpired();assert.deepEqual(ids(id),[]);
  // An unrecordable failure must not become an unhandled rejection or stop later runs.
  add(id,'again',20);store.db.prepare=sql=>{if(sql.startsWith('INSERT INTO audit'))throw new Error('synthetic audit failure');return prepare(sql);};
  await hub.cleanExpired();store.db.prepare=prepare;assert.deepEqual(ids(id),['again'],'no deletion without its audit record');await hub.cleanExpired();assert.deepEqual(ids(id),[]);
});

test('finding expired messages is index-only, and the new index leaves sequence polls on theirs',async t=>{
  const {store,hub,account}=await setup(t),id=await account(),plan=sql=>store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row=>row.detail).join('\n');
  let preview;const prepare=store.db.prepare.bind(store.db);store.db.prepare=sql=>{if(/COUNT/.test(sql))preview=sql;return prepare(sql);};hub.retentionPreview(id,1);store.db.prepare=prepare;
  assert.match(plan(preview),/COVERING INDEX messages_archived/);
  assert.match(plan('SELECT * FROM messages WHERE account_id=? AND seq>? ORDER BY seq LIMIT 100'),/messages_account/);
});

async function freePort(){const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const {port}=s.address();await new Promise(r=>s.close(r));return port;}
test('only the dashboard session can preview or change the limit',async t=>{
  const {store,vault,hub,account,add,ids}=await setup(t),id=await account();add(id,'old',20);
  const adminPort=await freePort(),gatewayPort=await freePort(),root=resolve('.'),tunnels=new Tunnels(store,vault,root,gatewayPort),apps=createApps({hub,tunnels,root,adminPort,gatewayPort});
  const servers=[apps.admin.listen(adminPort,'127.0.0.1'),apps.gateway.listen(gatewayPort,'127.0.0.1')];t.after(()=>{tunnels.close();for(const s of servers){s.closeAllConnections();s.close();}});
  const local=`http://127.0.0.1:${adminPort}`,cookie=(await fetch(local)).headers.getSetCookie()[0].split(';')[0],path=`/admin/accounts/${id}/archive-retention`,route=local+path;
  const headers={Cookie:cookie,Origin:local,'X-Line-Bridge':'dashboard','Content-Type':'application/json'},put=(body,requestHeaders=headers,url=route)=>fetch(url,{method:'PUT',headers:requestHeaders,body:JSON.stringify(body)});
  assert.equal((await fetch(`${route}?days=10`)).status,401);assert.equal((await put({retentionDays:0},{'Content-Type':'application/json'})).status,401);assert.equal((await put({retentionDays:0},{Cookie:cookie,'Content-Type':'application/json'})).status,403);
  for(const query of ['','?days=x','?days=-1','?days=3651'])assert.equal((await fetch(route+query,{headers})).status,400,query);
  assert.equal((await put({retentionDays:10})).status,409);assert.equal((await put({retentionDays:10,confirmed:false})).status,400);
  const {token}=hub.createToken({name:'AI',grants:[{accountId:id,read:true,send:true}]}),bearer={Authorization:`Bearer ${token}`,'Content-Type':'application/json'},gateway=`http://127.0.0.1:${gatewayPort}`;
  for(const url of [gateway+path,`${gateway}/api/v1/accounts/${id}/archive-retention`])for(const method of ['GET','PUT','POST','PATCH','DELETE'])assert.equal((await fetch(url,{method,headers:bearer,...(method==='GET'?{}:{body:'{"retentionDays":0}'})})).status,404);
  assert.doesNotMatch(readFileSync(new URL('../server/mcp.mjs',import.meta.url),'utf8')+readFileSync(new URL('../client/cli.mjs',import.meta.url),'utf8'),/setRetention|archive-retention/);
  assert.deepEqual(ids(id),['old']);
  const preview=await (await fetch(`${route}?days=10`,{headers})).json(),saved=await put({retentionDays:10,...confirmation(preview)});
  assert.equal(saved.status,200);assert.equal((await saved.json()).deleted,1);assert.deepEqual(ids(id),[]);
  const [listed]=(await (await fetch(`${gateway}/api/v1/accounts`,{headers:bearer})).json());assert.equal(listed.monitor.retention,10);
});

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const section=(start,end)=>{const from=source.indexOf(start),to=source.indexOf(end,from);assert.ok(from>=0&&to>from,start);return source.slice(from,to);};
function dashboard(retention=null){
  const nodes=new Map(),requests=[],toasts=[];
  const node=selector=>{if(!nodes.has(selector))nodes.set(selector,{textContent:'',innerHTML:'',value:'',classes:new Set(),listeners:{},disabled:false,open:false,focused:false,matches(){return this.focused;},classList:{toggle:(name,on)=>nodes.get(selector).classes[on?'add':'delete'](name)},addEventListener(type,fn){this.listeners[type]=fn;},showModal(){this.open=true;},close(){this.open=false;}});return nodes.get(selector);};
  const context={$:node,monitorAccount:'a',monitorVersion:'old',sending:false,state:{accounts:[{id:'a',monitor:{retention}},{id:'b',monitor:{retention:null}}]},archive:{purged(){context.cleared=true;}},readerLoading:()=>'',readMessages:async()=>{},refresh:async()=>{context.renderRetention();},accountName:()=>'Synthetic <account>',
    action:async job=>job(),toast:(...args)=>toasts.push(args),api:async(path,options)=>{requests.push({path,...options});return context.respond(path,options);}};
  vm.runInNewContext(section('let archiveEpoch','async function refreshMonitorFeed('),context);context.renderRetention();
  const submit=(value)=>{node('#retention-days').value=String(value);node('#retention-days').listeners.input();return node('#retention-form').listeners.submit({preventDefault(){}});};
  return {context,node,requests,toasts,submit};
}

test('the dashboard confirms the count before a stricter limit and saves a looser one directly',async()=>{
  const f=dashboard(90),c=f.context,path='/accounts/a/archive-retention',preview={accountId:'a',currentDays:90,retentionDays:30,before:'2026-11-24T00:00:00.000Z',messages:1234,sequence:42};
  assert.equal(f.node('#retention-days').value,90);
  c.respond=(url,options)=>options?{retentionDays:JSON.parse(options.body).retentionDays,deleted:1234,complete:true,walCleared:true}:preview;
  await f.submit(120);assert.deepEqual(f.requests.map(r=>[r.path,r.method,JSON.parse(r.body)]),[[path,'PUT',{retentionDays:120}]]);assert.equal(f.node('#retention-dialog').open,false);
  f.requests.length=0;await f.submit(0);assert.deepEqual(JSON.parse(f.requests[0].body),{retentionDays:0});
  f.requests.length=0;await f.submit(30);assert.deepEqual(f.requests,[{path:`${path}?days=30`}],'a stricter limit only previews');assert.equal(f.node('#retention-dialog').open,true);
  for(const phrase of [/Synthetic <account>/,/1,234/,/30 天/])assert.match(f.node('#retention-target').textContent,phrase);
  await f.node('#retention-confirm-form').listeners.submit({preventDefault(){}});
  assert.deepEqual(JSON.parse(f.requests.at(-1).body),{retentionDays:30,confirmed:true,preview:{currentDays:90,before:preview.before,messages:1234,sequence:42}});
  assert.equal(f.node('#retention-dialog').open,false);assert.equal(c.cleared,true);assert.equal(c.monitorVersion,'');assert.match(f.toasts.at(-1)[0],/1,234/);assert.equal(f.toasts.at(-1)[1],false);
  c.respond=(url,options)=>options?{retentionDays:30,deleted:3,complete:false,walCleared:true}:preview;await f.submit(30);await f.node('#retention-confirm-form').listeners.submit({preventDefault(){}});assert.equal(f.toasts.at(-1)[1],true);

  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8'),dialog=html.slice(html.indexOf('id="retention-dialog"'),html.indexOf('</dialog>',html.indexOf('id="retention-dialog"')));
  for(const phrase of ['無法復原','背景','每小時','自動','備份'])assert.ok(dialog.includes(phrase),phrase);assert.match(dialog,/class="btn danger[^"]*" type="submit"/);
  assert.match(html.slice(html.indexOf('id="monitoring"'),html.indexOf('id="archive"')),/id="retention-days"[^>]*min="0" max="3650" step="1"/);
});

test('a refresh keeps an unsaved limit but switching accounts never carries it over',()=>{
  const f=dashboard(90),c=f.context,field=f.node('#retention-days');
  field.value='30';c.renderRetention();assert.equal(field.value,'30');assert.ok(f.node('#retention-form').classes.has('dirty'));
  c.monitorAccount='b';c.renderRetention();assert.equal(field.value,0);
  c.state.accounts[1].monitor.retention=7;c.renderRetention();assert.equal(field.value,7);
  c.monitorAccount=null;c.renderRetention();assert.equal(field.disabled,true);
});

test('the activity log and errors name retention in Traditional Chinese',()=>{
  for(const action of ['account.archive-retention','archive.retention-cleanup'])assert.match(label(action),/封存/);
  assert.match(debugDescription({retentionDays:30}),/30 天/);assert.match(debugDescription({retentionDays:0}),/不限/);
  for(const code of ['retention_changed','retention_confirmation_required'])assert.doesNotMatch(errorText(code),/操作無法完成/);
});
