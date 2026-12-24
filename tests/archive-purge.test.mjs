import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import vm from 'node:vm';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {Tunnels} from '../server/tunnels.mjs';
import {createApps} from '../server/app.mjs';
import {createArchive} from '../public/archive.js';

async function setup(t,path=':memory:'){
  const store=new Store(path),vault=new Vault(randomBytes(32),'test'),hub=new Hub(store,vault);
  t.after(()=>{hub.close();store.close();});
  const {id}=await hub.addAccount({label:'Purge sandbox',kind:'demo'});
  for(const chat of ['demo-group','demo-openchat'])hub.designate(id,chat,true);
  await hub.monitor(id,true);
  const add=(messageId,chat='demo-group',account=id)=>hub.capture(account,chat,{id:messageId,senderId:'synthetic-sender',text:`needle ${messageId}`,timestamp:'2026-10-06T00:00:00Z'});
  const ids=(chat,account=id)=>store.db.prepare('SELECT message_id FROM messages WHERE account_id=? AND chat_id=? ORDER BY seq').all(account,chat).map(row=>row.message_id);
  return {store,vault,hub,id,add,ids};
}
const count=(store,table)=>store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n;

test('a purge deletes only the previewed messages of one chat and leaves everything else in place',async t=>{
  const {store,hub,id,add,ids}=await setup(t);
  add('a-1');add('b-1','demo-openchat');const last=add('a-2');
  const other=await hub.addAccount({label:'Other sandbox',kind:'demo'});hub.designate(other.id,'demo-group',true);await hub.monitor(other.id,true);add('a-1','demo-group',other.id);
  store.reserve('client','synthetic-key','fingerprint');store.putSecret(id,'monitor.square:demo-group','synthetic-cursor');
  hub.createToken({name:'Reader',grants:[{accountId:id,read:true,send:false,chatIds:['demo-group']}]});
  const kept=()=>JSON.stringify(['chats','secrets','sends','tokens','settings'].map(table=>store.db.prepare(`SELECT * FROM ${table}`).all())),before=kept(),audits=count(store,'audit');

  const preview=hub.archivePreview(id,'demo-group');
  assert.deepEqual(preview,{accountId:id,chatId:'demo-group',name:store.chat(id,'demo-group').name,messages:2,sequence:last});
  assert.equal(kept(),before);assert.equal(count(store,'audit'),audits,'the preview writes nothing');
  add('a-3');
  assert.deepEqual(hub.purgeArchive(id,'demo-group',{confirmed:true,sequence:preview.sequence}),{deleted:2,walCleared:true});
  assert.deepEqual(ids('demo-group'),['a-3'],'a message that arrived after the preview survives');
  assert.deepEqual(ids('demo-openchat'),['b-1']);assert.deepEqual(ids('demo-group',other.id),['a-1']);
  assert.equal(count(store,'message_search'),3);assert.equal(kept(),before);

  // The tombstone is identifiers only, and the audit carries a count but no content or message ID.
  assert.deepEqual(store.db.prepare('SELECT * FROM archive_tombstones ORDER BY message_id').all().map(row=>({...row})),['a-1','a-2'].map(message_id=>({account_id:id,chat_id:'demo-group',message_id})));
  const [entry]=store.audits(1);assert.deepEqual([entry.actor,entry.action,entry.account_id,entry.chat_id,entry.outcome,entry.details],['local-admin','chat.archive-purge',id,'demo-group','ok',{deletedMessages:2}]);
  assert.deepEqual(hub.search(adminActor,{query:'needle',accountId:id,chatId:'demo-group'}).results.map(r=>r.message.id),['a-3']);
  // Nothing left to delete under the same confirmation is a harmless success.
  assert.deepEqual(hub.purgeArchive(id,'demo-group',{confirmed:true,sequence:preview.sequence}),{deleted:0,walCleared:true});assert.deepEqual(ids('demo-group'),['a-3']);
});

test('purged messages cannot be archived again by any insert, sequences stay monotonic and tombstones leave with the account',async t=>{
  const {store,vault,hub,id,add,ids}=await setup(t);
  add('kept','demo-openchat');const last=add('gone');
  hub.purgeArchive(id,'demo-group',{confirmed:true,sequence:last});
  assert.equal(add('gone'),null,'a LINE replay is dropped like a duplicate');
  // The guard is in the database, so a path that bypasses capture() is covered too.
  for(const verb of ['INSERT','INSERT OR REPLACE','INSERT OR IGNORE']){const event=randomUUID();store.db.prepare(`${verb} INTO messages(event_id,account_id,chat_id,message_id,cipher,at) VALUES(?,?,?,?,?,?)`).run(event,id,'demo-group','gone',vault.seal({id:'gone'},`message:${event}`),new Date().toISOString());}
  assert.deepEqual(ids('demo-group'),[]);assert.equal(count(store,'message_search'),1);
  const driver=hub.driver(id),live={id:'gone',senderId:'synthetic-sender',text:'needle gone',timestamp:'2026-10-06T00:00:00Z'};driver.read=async()=>({messages:[live],cursor:null});
  assert.equal((await hub.read(adminActor,id,'demo-group',30,undefined,true)).messages.length,1,'LINE may still show it live');
  assert.deepEqual(ids('demo-group'),[]);await assert.rejects(hub.media(adminActor,id,'demo-group','gone'),{code:'media_not_archived'});
  hub.designate(id,'demo-group',false);hub.designate(id,'demo-group',true);assert.equal(add('gone'),null);
  assert.ok(add('gone','demo-openchat')>last,'the same ID in another chat is a different message');
  assert.ok(add('next')>last);
  hub.remove(id);assert.equal(count(store,'archive_tombstones'),0);
});

test('a purge works while the chat is undesignated and the account disconnected, and undesignating alone deletes nothing',async t=>{
  const {hub,id,add,ids}=await setup(t);const last=add('old');
  hub.designate(id,'demo-group',false);assert.deepEqual(ids('demo-group'),['old']);hub.disconnect(id);
  assert.equal(hub.archivePreview(id,'demo-group').sequence,last);
  assert.equal(hub.purgeArchive(id,'demo-group',{confirmed:true,sequence:last}).deleted,1);assert.deepEqual(ids('demo-group'),[]);
  const empty=hub.archivePreview(id,'demo-openchat');assert.deepEqual([empty.messages,empty.sequence],[0,0]);
  assert.equal(hub.purgeArchive(id,'demo-openchat',{confirmed:true,sequence:0}).deleted,0);
});

test('deletion, tombstones and audit commit together or not at all',async t=>{
  const {store,hub,id,add,ids}=await setup(t);const last=add('atomic'),audits=count(store,'audit'),prepare=store.db.prepare.bind(store.db);
  store.db.prepare=sql=>{if(sql.startsWith('INSERT INTO audit'))throw new Error('synthetic audit failure');return prepare(sql);};
  assert.throws(()=>hub.purgeArchive(id,'demo-group',{confirmed:true,sequence:last}),/synthetic audit failure/);store.db.prepare=prepare;
  assert.deepEqual(ids('demo-group'),['atomic']);assert.equal(count(store,'archive_tombstones'),0);assert.equal(count(store,'message_search'),1);assert.equal(count(store,'audit'),audits);
});

test('purged ciphertext leaves the database and WAL, and a held WAL is reported rather than failing',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'linebridge-purge-')),path=join(directory,'bridge.sqlite');
  const {store,hub,id,ids}=await setup(t,path);t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const fill=(chat,name)=>{for(let i=0;i<40;i++)hub.capture(id,chat,{id:`${name}-${i}`,text:randomBytes(i%10===9?6000:20+i*7).toString('base64')});return store.db.prepare('SELECT cipher FROM messages WHERE account_id=? AND chat_id=?').all(id,chat).flatMap(row=>row.cipher.match(/.{32}/gs));};
  const residue=chunks=>{const bytes=['','-wal'].map(suffix=>readFileSync(path+suffix,'latin1')).join('\0');return chunks.filter(chunk=>bytes.includes(chunk)).length;};
  const purge=chat=>hub.purgeArchive(id,chat,{confirmed:true,sequence:hub.archivePreview(id,chat).sequence});
  const first=fill('demo-group','first');assert.ok(residue(first)>0,'the scan must find the ciphertext before deletion');
  assert.deepEqual(purge('demo-group'),{deleted:40,walCleared:true});assert.equal(residue(first),0);
  const held=fill('demo-openchat','held'),reader=new DatabaseSync(path);reader.exec('BEGIN');reader.prepare('SELECT count(*) FROM messages').get();store.db.exec('PRAGMA busy_timeout=1');
  assert.deepEqual(purge('demo-openchat'),{deleted:40,walCleared:false});assert.deepEqual(ids('demo-openchat'),[]);assert.ok(residue(held)>0);
  reader.exec('COMMIT');reader.close();assert.equal(purge('demo-openchat').walCleared,true,'repeating the empty deletion clears the held WAL');assert.equal(residue(held),0);
});

async function freePort(){const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const {port}=s.address();await new Promise(r=>s.close(r));return port;}
test('only the dashboard session can preview or delete, with an explicit confirmation and sequence',async t=>{
  const {store,vault,hub,id,add,ids}=await setup(t);const last=add('http');
  const adminPort=await freePort(),gatewayPort=await freePort(),root=resolve('.'),tunnels=new Tunnels(store,vault,root,gatewayPort),apps=createApps({hub,tunnels,root,adminPort,gatewayPort});
  const servers=[apps.admin.listen(adminPort,'127.0.0.1'),apps.gateway.listen(gatewayPort,'127.0.0.1')];t.after(()=>{tunnels.close();for(const s of servers){s.closeAllConnections();s.close();}});
  const local=`http://127.0.0.1:${adminPort}`,cookie=(await fetch(local)).headers.getSetCookie()[0].split(';')[0];
  const headers={Cookie:cookie,Origin:local,'X-Line-Bridge':'dashboard','Content-Type':'application/json'},route=`${local}/admin/accounts/${id}/chats/demo-group/archive`,body=JSON.stringify({confirmed:true,sequence:last});
  const remove=(value,requestHeaders=headers,url=route)=>fetch(url,{method:'DELETE',headers:requestHeaders,body:value});
  assert.equal((await fetch(route)).status,401);assert.equal((await remove(body,{'Content-Type':'application/json'})).status,401);
  assert.equal((await remove(body,{Cookie:cookie,'Content-Type':'application/json'})).status,403);
  for(const bad of [undefined,'{}',JSON.stringify({sequence:last}),JSON.stringify({confirmed:false,sequence:last}),JSON.stringify({confirmed:true}),...[-1,1.5,'1',null].map(sequence=>JSON.stringify({confirmed:true,sequence})),JSON.stringify({confirmed:true,sequence:last,all:true})])assert.equal((await remove(bad)).status,400,String(bad));
  for(const missing of [`${local}/admin/accounts/${id}/chats/missing/archive`,`${local}/admin/accounts/missing/chats/demo-group/archive`]){assert.equal((await fetch(missing,{headers})).status,404);assert.equal((await remove(body,headers,missing)).status,404);}
  const token=hub.createToken({name:'AI',grants:[{accountId:id,read:true,send:true}]});
  for(const path of [`/api/v1/accounts/${id}/chats/demo-group/archive`,`/api/v1/accounts/${id}/chats/demo-group/messages`,`/admin/accounts/${id}/chats/demo-group/archive`])assert.equal((await fetch(`http://127.0.0.1:${gatewayPort}${path}`,{method:'DELETE',headers:{Authorization:`Bearer ${token.token}`,'Content-Type':'application/json'},body})).status,404);
  assert.deepEqual(ids('demo-group'),['http'],'no refused request deleted anything');
  const preview=await (await fetch(route,{headers})).json();assert.deepEqual([preview.messages,preview.sequence],[1,last]);
  const done=await remove(body);assert.equal(done.status,200);assert.deepEqual(await done.json(),{deleted:1,walCleared:true});assert.deepEqual(ids('demo-group'),[]);
});

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const section=(start,end)=>{const from=source.indexOf(start),to=source.indexOf(end,from);assert.ok(from>=0&&to>from,start);return source.slice(from,to);};
function dashboard(){
  const nodes=new Map(),requests=[],toasts=[];
  const node=selector=>{if(!nodes.has(selector))nodes.set(selector,{textContent:'',innerHTML:'',listeners:{},disabled:false,open:false,classList:{add(){},remove(){},toggle(){}},querySelectorAll(){return [];},addEventListener(type,fn){this.listeners[type]=fn;},setAttribute(){},showModal(){this.open=true;},close(){this.open=false;}});return nodes.get(selector);};
  const context={$:node,requests,toasts,selectedAccount:'a',selectedChat:'c',monitorAccount:'a',monitorReading:false,monitorVersion:'old',feedAccount:null,seenEvents:new Set(),seenMessages:new Set(),readerChat:null,chatInfoOpen:false,
    chats:[{id:'c',name:'Synthetic <room>',kind:'group'}],state:{accounts:[{id:'a',kind:'line',monitor:{lastSequence:9}}]},reading:false,sending:false,zone:'Asia/Taipei',
    action:async job=>job(),toast:(...args)=>toasts.push(args),refresh:async()=>{},archive:{purged(){context.searchCleared=true;}},escape:String,icon:()=>'',avatar:()=>'',nice:String,coverage:String,senderName:()=>'Synthetic',accountName:()=>'Synthetic account',chatName:chat=>chat.name,when:String,short:String,
    renderChatMonitoring(){},readerLoading:()=>'',flushDiscoveredChats(){},switchTab(){},document:{},
    api:async(path,options)=>{requests.push({path,...options});return context.respond(path,options);}};
  vm.runInNewContext([section('let archiveEpoch','async function refreshMonitorFeed('),section('async function refreshMonitorFeed(',"$('#monitor-account').addEventListener"),section('async function readMessages(',"$('#add-account').addEventListener")].join('\n'),context);
  return {context,node,requests,toasts};
}

test('the dashboard confirms the previewed count, deletes that sequence once and clears stale views',async()=>{
  const f=dashboard(),c=f.context,path='/accounts/a/chats/c/archive';let result={deleted:1234,walCleared:true};
  c.respond=(url,options)=>url===path?options?.method==='DELETE'?result:{name:'Synthetic <room>',messages:1234,sequence:42}:url.includes('/events?')?{events:[]}:url.endsWith('/messages')?{messages:[]}:c.chats;
  await c.openArchivePurge();
  assert.equal(f.node('#purge-dialog').open,true);assert.equal(f.requests.length,1,'opening only previews');
  assert.match(f.node('#purge-target').textContent,/Synthetic <room>/);assert.match(f.node('#purge-target').textContent,/1,234/);
  const submit=()=>f.node('#purge-form').listeners.submit({preventDefault(){}});
  f.node('#monitor-feed').innerHTML='stale feed';await submit();
  const deletion=f.requests.find(r=>r.method==='DELETE');assert.equal(deletion.path,path);assert.deepEqual(JSON.parse(deletion.body),{confirmed:true,sequence:42});
  assert.equal(f.node('#purge-dialog').open,false);assert.equal(c.searchCleared,true);assert.equal(c.monitorVersion,'');assert.equal(f.node('#monitor-feed').innerHTML,'');
  assert.ok(f.requests.at(-1).path.endsWith('/chats/c/messages'),'the open reader is read again');assert.equal(f.toasts.at(-1)[1],false);
  result={deleted:1,walCleared:false};await c.openArchivePurge();await submit();assert.equal(f.toasts.at(-1)[1],true);assert.match(f.toasts.at(-1)[0],/加密內容/);

  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8'),dialog=html.slice(html.indexOf('id="purge-dialog"'),html.indexOf('</dialog>',html.indexOf('id="purge-dialog"')));
  for(const phrase of ['無法復原','只會刪除這台電腦','LINE','備份','不會再次封存'])assert.ok(dialog.includes(phrase),phrase);
  assert.match(dialog,/class="btn danger[^"]*" type="submit"/);
});

test('reads that started before a purge are repeated instead of rendering deleted messages',async()=>{
  const f=dashboard(),c=f.context;let release,reads=0;const gate=new Promise(resolve=>{release=resolve;}),old={id:'gone',text:'stale text',senderId:'s'};
  c.respond=async url=>{
    if(url==='/accounts/a/chats/c/archive')return {name:'Synthetic',messages:1,sequence:1,deleted:1,walCleared:true};
    if(url.endsWith('/chats'))return c.chats;
    if(++reads<=2){await gate;return url.includes('/events?')?{events:[{sequence:1,chatId:'c',message:old}]}:{messages:[old]};}
    return url.includes('/events?')?{events:[]}:{messages:[]};
  };
  const reader=c.readMessages(),feed=c.refreshMonitorFeed(true);
  await c.openArchivePurge();await f.node('#purge-form').listeners.submit({preventDefault(){}});
  // The reader's minimal DOM ends after its markup is written; only the rendered messages matter here.
  release();await Promise.all([reader,feed]);
  assert.equal(reads,4);assert.doesNotMatch(f.node('#reader').innerHTML,/stale text/);assert.doesNotMatch(f.node('#monitor-feed').innerHTML,/stale text/);
});

test('a purge clears archive search results and ignores an in-flight search',async t=>{
  const nodes=new Map(),node=()=>({value:'',listeners:{},hidden:false,innerHTML:'',textContent:'',addEventListener(type,fn){this.listeners[type]=fn;},replaceChildren(){this.innerHTML='';},querySelectorAll(){return [];}});
  const $=selector=>{if(!nodes.has(selector))nodes.set(selector,node());return nodes.get(selector);};
  $('#archive-form').elements=Object.fromEntries(['query','mode','accountId','chatId','startTime','endTime','timeOffset'].map(key=>[key,node()]));$('#archive-form').elements.query.value='needle';
  const original=globalThis.document;globalThis.document={querySelector:$};t.after(()=>{if(original===undefined)delete globalThis.document;else globalThis.document=original;});
  let release;const found={results:[{accountId:'a',chatId:'c',chatName:'Synthetic',message:{text:'needle'}}],hasMore:true,nextBefore:5},replies=[found,new Promise(resolve=>{release=()=>resolve(found);})];
  const archive=createArchive({api:async()=>replies.shift(),action:job=>job(),escape:String,when:String,short:String,getState:()=>({accounts:[{id:'a',label:'Synthetic'}]}),openChat(){}}),submit=()=>$('#archive-form').listeners.submit({preventDefault(){}});
  await submit();assert.match($('#archive-results').innerHTML,/needle/);
  archive.purged();assert.equal($('#archive-results').innerHTML,'');assert.equal($('#archive-more').hidden,true);
  const pending=submit();archive.purged();release();await pending;assert.equal($('#archive-results').innerHTML,'');
});
