import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createServer} from 'node:net';
import {Store} from '../server/store.mjs';
import {Vault,VaultStorage} from '../server/vault.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {LocalSetup} from '../server/local-setup.mjs';
import {DemoDriver} from '../server/drivers.mjs';
import {Tunnels} from '../server/tunnels.mjs';
import {createApps} from '../server/app.mjs';
import {monitorStatus} from '../server/inbox.mjs';
import {openapi} from '../server/openapi.mjs';

class SyntheticCredentials {
  constructor(){this.items=new Map();this.protection='synthetic protected store';}
  async create(profile,url,creds){this.items.set(profile,{url,...creds});}
  async get(profile){if(!this.items.has(profile))throw Object.assign(new Error('synthetic'),{code:'credentials_required'});return this.items.get(profile);}
  async forget(profile){this.items.delete(profile);}
}
const confirm={chatIds:['demo-group'],read:true,send:true,confirmed:true};
const profile={displayName:'Synthetic profile',mid:'synthetic-account'};
const settle=async()=>{for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));};
async function managed(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault,()=>new DemoDriver()),setup=new LocalSetup(hub,{credentials:new SyntheticCredentials(),gatewayPort:54321});
  t.after(()=>{hub.close();store.close();});
  const {id}=await hub.addAccount({label:'Synthetic account',kind:'demo'});
  return {store,vault,hub,setup,id};
}
async function archive(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);t.after(()=>{hub.close();store.close();});
  const ids=[];for(const label of ['First','Second']){const {id}=await hub.addAccount({label,kind:'demo'});for(const chat of ['demo-group','demo-openchat'])hub.designate(id,chat,true);await hub.monitor(id,true);ids.push(id);}
  let next=0;const add=(id,chat,text)=>hub.capture(id,chat,{id:`review-${++next}`,senderId:'person',text,timestamp:new Date(Date.UTC(2026,9,1)+next*1000).toISOString()});
  return {store,vault,hub,ids,add};
}
// Run a hub call and collect the plan of each prepared statement whose SQL matches.
function plans(store,pattern,run){
  const prepare=store.db.prepare.bind(store.db),details=[];
  store.db.prepare=sql=>{const statement=prepare(sql);if(!pattern.test(sql))return statement;return {get:(...args)=>{details.push(...prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(r=>r.detail));return statement.get(...args);},all:(...args)=>{details.push(...prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(r=>r.detail));return statement.all(...args);}};};
  try{run();}finally{delete store.db.prepare;}
  assert.ok(details.length,`No statement matched ${pattern}`);return details;
}
async function freePort(){const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const port=s.address().port;await new Promise(r=>s.close(r));return port;}
async function gateway(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault),adminPort=await freePort(),gatewayPort=await freePort(),root=resolve('.'),tunnels=new Tunnels(store,vault,root,gatewayPort);
  const server=createApps({hub,tunnels,root,adminPort,gatewayPort}).gateway.listen(gatewayPort,'127.0.0.1');
  t.after(()=>{hub.close();tunnels.close();server.closeAllConnections();server.close();store.close();});
  const account=await hub.addAccount({label:'Synthetic gateway',kind:'demo'});hub.designate(account.id,'demo-group',true);await hub.monitor(account.id,true);
  const bearer=(grants=[{accountId:account.id,read:true,send:true}])=>({Authorization:`Bearer ${hub.createToken({name:'Synthetic AI',grants}).token}`});
  return {store,hub,account,base:`http://127.0.0.1:${gatewayPort}`,bearer};
}
const rpc=(base,headers,body)=>fetch(`${base}/mcp`,{method:'POST',headers:{...headers,'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-06-18'},body:JSON.stringify(body)});
const tool=async(base,headers,name,args)=>(await (await rpc(base,headers,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})).json()).result;
const flex=(uri='https://example.com/')=>({altText:'Synthetic',acknowledgeTransportSecurity:true,contents:{type:'bubble',body:{type:'box',layout:'vertical',contents:[{type:'button',action:{type:'uri',label:'Open',uri}}]}}});

test('automatic discovery and enrollment never widen another client, and the managed list stays editable',async t=>{
  const f=await managed(t);await f.setup.enable(f.id,{...confirm,autoMonitorNewChats:true});
  const driver=f.hub.driver(f.id),runtime=f.hub.runtime.get(f.id),cloud=f.hub.createToken({name:'All designated chats',grants:[{accountId:f.id,read:true,send:true}]}),cloudActor=f.hub.authenticate(cloud.token);
  driver.rooms.push({id:'invited-group',name:'Invited group',kind:'group'});
  const found=await f.hub.discover(f.id,runtime);
  assert.equal(f.store.chat(f.id,'invited-group').enabled,0);assert.deepEqual(f.hub.chats(cloudActor,f.id).map(c=>c.id),['demo-group']);
  assert.deepEqual(f.setup.record(f.id).chatIds,['demo-group']);assert.match(found.warnings.join(' '),/Invited group/);
  assert.match(f.store.setting(`discovery:${f.id}`).warnings.join(' '),/another AI client/);
  f.store.revoke(cloud.id);f.hub.authentication=()=>'local';driver.rooms.push({id:'local-room',name:'Local room',kind:'group'});await f.hub.discover(f.id,runtime);
  assert.equal(f.store.chat(f.id,'local-room').enabled,0,'Token-free local access is another client');
  f.hub.setLocalAccess(f.id,{read:false,send:false});driver.rooms.push({id:'free-room',name:'Free room',kind:'group'});await f.hub.discover(f.id,runtime);
  assert.equal(f.store.chat(f.id,'free-room').enabled,1);assert.deepEqual(f.setup.record(f.id).chatIds,['demo-group','free-room']);
  const record=f.setup.record(f.id);f.setup.save(f.id,{...record,chatIds:[...record.chatIds,...Array.from({length:997},(_,i)=>`filler-${i}`)]});
  driver.rooms.push({id:'last-room',name:'Last room',kind:'group'},{id:'overflow-room',name:'Overflow room',kind:'group'});const full=await f.hub.discover(f.id,runtime);
  assert.equal(f.store.chat(f.id,'last-room').enabled,1);assert.equal(f.store.chat(f.id,'overflow-room').enabled,0);assert.equal(f.setup.record(f.id).chatIds.length,1000);assert.match(full.warnings.join(' '),/1000-chat limit/);
  const g=await managed(t),manual=g.hub.createToken({name:'All designated chats',grants:[{accountId:g.id,read:true,send:false}]});
  await assert.rejects(g.setup.enable(g.id,confirm),{code:'manual_grant_conflict'});assert.equal(g.store.chat(g.id,'demo-group').enabled,0);assert.deepEqual(g.store.tokens().map(token=>token.id),[manual.id]);
  g.store.revoke(manual.id);assert.equal((await g.setup.enable(g.id,confirm)).grantActive,true);
});

test('a transient login failure keeps the account connected and retries with bounded backoff; only login_required disconnects',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-01T00:00:00Z')});
  let mode='network',logins=0,emit;
  const store=new Store(':memory:'),hub=new Hub(store,new Vault(randomBytes(32),'synthetic'),(_account,_storage,events)=>{emit=events;return {ready:false,stops:0,
    async login(){logins++;if(mode==='network')throw Object.assign(new Error('synthetic fetch failure'),{code:'ECONNREFUSED'});if(mode==='auth')throw Object.assign(new Error('synthetic'),{code:'login_required'});this.ready=true;return profile;},
    async check(){return profile;},stop(){this.ready=false;this.stops++;}};});
  hub.jitter=()=>1;t.after(()=>{hub.close();store.close();});
  const a=store.addAccount('Synthetic phone','line','IOSIPAD');store.connect(a.id,true);
  await hub.initialize();const state=()=>hub.runtime.get(a.id),at=ms=>new Date(Date.now()+ms).toISOString();
  assert.equal(store.account(a.id).connected,1);assert.equal(state().status,'reconnecting');assert.equal(state().error,'line_login_failed');assert.equal(state().accountHealth.nextRetryAt,at(5000));
  t.mock.timers.tick(4999);await settle();assert.equal(logins,1);t.mock.timers.tick(1);await settle();assert.equal(logins,2);assert.equal(state().accountHealth.nextRetryAt,at(10000));
  assert.equal(store.audits().filter(row=>row.action==='account.connect'&&row.outcome==='failed').length,1,'Retries do not flood the audit trail');
  mode='ok';t.mock.timers.tick(10000);await settle();assert.equal(state().status,'connected');assert.equal(logins,3);
  await hub.healthcheck();emit.fault('protocol_error');assert.equal(state().status,'reconnecting');assert.equal(state().error,'protocol_error');assert.equal(state().accountHealth.nextRetryAt,at(5000),'A healthy check resets the backoff');
  t.mock.timers.tick(5000);await settle();assert.equal(state().status,'connected');assert.equal(logins,4);
  emit.fault('protocol_error');assert.equal(state().accountHealth.nextRetryAt,at(10000),'A crash loop backs off instead of storming LINE');
  hub.disconnect(a.id);t.mock.timers.tick(600000);await settle();assert.equal(logins,4,'Disconnect cancels a pending reconnect');
  await hub.connect(a.id);mode='auth';emit.fault('session_expired');t.mock.timers.tick(5000);await settle();
  assert.equal(logins,6);assert.equal(state().status,'error');assert.equal(state().error,'login_required');assert.equal(store.account(a.id).connected,0);
  t.mock.timers.tick(3600000);await settle();assert.equal(logins,6,'Rejected credentials stop retrying');
  store.connect(a.id,true);mode='network';await hub.connect(a.id,true);assert.equal(state().status,'error');assert.equal(store.account(a.id).connected,1,'A failed QR attempt keeps the saved connection');
  t.mock.timers.tick(3600000);await settle();assert.equal(logins,7,'An interactive QR attempt is never retried');
});

test('automatic discovery runs every 5 minutes with failure backoff and audits only additions; manual discovery is unchanged',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-01T00:00:00Z')});
  const f=await managed(t),driver=f.hub.driver(f.id),original=driver.discover.bind(driver),audits=()=>f.store.audits(5000).filter(row=>row.action==='chats.discover').length;let polls=0,fail=false;
  driver.discover=async()=>{polls++;if(fail)throw new Error('synthetic discovery failure');return original();};
  await f.setup.enable(f.id,{...confirm,autoMonitorNewChats:true});t.mock.timers.tick(0);await settle();assert.equal(polls,1);const before=audits();
  t.mock.timers.tick(15000);await settle();assert.equal(polls,1,'The message refresh interval does not drive discovery');
  t.mock.timers.tick(284999);await settle();assert.equal(polls,1);t.mock.timers.tick(1);await settle();assert.equal(polls,2);assert.equal(audits(),before,'An unchanged automatic discovery is not audited');
  driver.rooms.push({id:'audited-room',name:'Audited room',kind:'group'});t.mock.timers.tick(300000);await settle();assert.equal(polls,3);assert.equal(audits(),before+1);
  fail=true;t.mock.timers.tick(300000);await settle();assert.equal(polls,4);assert.match(f.store.setting(`discovery:${f.id}`).warnings[0],/retry/);
  t.mock.timers.tick(599999);await settle();assert.equal(polls,4,'One failure doubles the delay');t.mock.timers.tick(1);await settle();assert.equal(polls,5);
  fail=false;t.mock.timers.tick(1199999);await settle();assert.equal(polls,5);t.mock.timers.tick(1);await settle();assert.equal(polls,6);
  t.mock.timers.tick(300000);await settle();assert.equal(polls,7,'Success restores the base cadence');
  await f.hub.discover(f.id);assert.equal(polls,8);assert.equal(audits(),before+2,'Manual discovery is still audited');
});

test('search pages follow the FTS rowid, which is the message sequence, without sorting every match',async t=>{
  const {store,vault,hub,ids,add}=await archive(t);
  for(let i=0;i<640;i++)add(ids[i%2],i%3?'demo-group':'demo-openchat',i%4?`common needle ${i}`:`other words ${i}`);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM messages m LEFT JOIN message_search s ON s.rowid=m.seq WHERE s.rowid IS NULL').get().n,0,'Every archived sequence is its search rowid');
  const expected=store.db.prepare('SELECT seq,event_id,cipher FROM messages ORDER BY seq DESC').all().filter(row=>vault.unseal(row.cipher,`message:${row.event_id}`).text.includes('needle')).map(row=>row.seq);
  const seen=[];let before;
  do{const page=hub.search(adminActor,{query:'needle',limit:37,...(before?{before}:{})});seen.push(...page.results.map(r=>r.sequence));before=page.nextBefore;}while(before);
  assert.deepEqual(seen,expected);
  // Every shape streams FTS matches newest-first as the outer loop: no sort of all matches, and no
  // per-message FTS probes (a descending FTS5 cursor probed by rowid rereads its doclist each time).
  const scoped=hub.authenticate(hub.createToken({name:'Scoped reader',grants:[{accountId:ids[1],read:true,send:false,chatIds:['demo-group','demo-openchat']}]}).token);
  const details=plans(store,/message_search MATCH/,()=>{
    for(const before of [undefined,expected[100]]){
      hub.search(adminActor,{query:'needle',before});hub.search(adminActor,{query:'needle',accountId:ids[1],chatId:'demo-group',before});
      hub.search(scoped,{query:'needle',before});hub.search(adminActor,{query:'needle',startTime:'2026-10-01T00:01:00Z',endTime:'2026-10-01T00:05:00Z',before});
    }
  });
  assert.ok(!details.some(d=>/TEMP B-TREE|message_search VIRTUAL TABLE INDEX \d+:=/.test(d)),details.join('; '));
  assert.ok(details.filter(d=>/message_search/.test(d)).every(d=>/^SCAN message_search/.test(d)),details.join('; '));
});

test('archive status counts and latest time come from indexes, with and without a chat scope',async t=>{
  const {store,hub,ids,add}=await archive(t);
  for(let i=0;i<30;i++)add(ids[i%2],i%3?'demo-group':'demo-openchat',`status ${i}`);
  const expected=scope=>{const rows=store.db.prepare('SELECT seq,at,chat_id FROM messages WHERE account_id=?').all(ids[0]).filter(row=>!scope||scope.includes(row.chat_id));return {storedMessages:rows.length,lastSequence:Math.max(0,...rows.map(row=>row.seq)),lastMessage:rows.map(row=>row.at).sort().at(-1)??null};};
  for(const scope of [undefined,['demo-group'],['demo-openchat'],['demo-group','demo-openchat'],[]]){
    const {storedMessages,lastSequence,lastMessage}=monitorStatus(store,ids[0],{},'connected',scope);assert.deepEqual({storedMessages,lastSequence,lastMessage},expected(scope),JSON.stringify(scope));
  }
  const details=plans(store,/storedMessages/,()=>{monitorStatus(store,ids[0],{},'connected');monitorStatus(store,ids[0],{},'connected',['demo-group','demo-openchat']);hub.accounts(adminActor);});
  const reads=details.filter(d=>/\bmessages\b/.test(d));assert.ok(reads.length&&reads.every(d=>/COVERING INDEX|INTEGER PRIMARY KEY/.test(d)),details.join('; '));
});

test('event polling walks one account in sequence order without sorting its whole archive',async t=>{
  const {store,hub,ids,add}=await archive(t);
  for(let i=0;i<300;i++)add(ids[i%2],i%3?'demo-group':'demo-openchat',`event ${i}`);
  const expected=store.db.prepare('SELECT seq FROM messages WHERE account_id=? ORDER BY seq').all(ids[1]).map(row=>row.seq),seen=[];let after=0;
  for(;;){const page=hub.events(adminActor,ids[1],after,40);if(!page.events.length)break;seen.push(...page.events.map(e=>e.sequence));after=page.cursor;}
  assert.deepEqual(seen,expected);
  const token=hub.createToken({name:'Scoped reader',grants:[{accountId:ids[1],read:true,send:false,chatIds:['demo-openchat']}]}),actor=hub.authenticate(token.token);
  assert.deepEqual(hub.events(actor,ids[1],0,100).events.map(e=>e.chatId).filter(chat=>chat!=='demo-openchat'),[]);
  const details=plans(store,/ORDER BY m\.seq LIMIT/,()=>{hub.events(adminActor,ids[1],0,100);hub.events(adminActor,ids[1],expected.at(-5),100);});
  assert.ok(!details.some(d=>/TEMP B-TREE/.test(d)),details.join('; '));
});

test('event polling can be limited to one permitted chat and never turns a bad filter into a wider read',async t=>{
  const {store,hub,ids,add}=await archive(t);
  for(let i=0;i<60;i++)add(ids[0],i%3?'demo-group':'demo-openchat',`event ${i}`);
  const expected=store.db.prepare("SELECT seq FROM messages WHERE account_id=? AND chat_id='demo-openchat' ORDER BY seq").all(ids[0]).map(row=>row.seq),seen=[];let after=0;
  const reader=(name,chatIds)=>hub.authenticate(hub.createToken({name,grants:[{accountId:ids[0],read:true,send:false,...(chatIds?{chatIds}:{})}]}).token),wide=reader('Wide reader'),narrow=reader('Narrow reader',['demo-group']);
  for(;;){const page=hub.events(wide,ids[0],after,7,'demo-openchat');if(!page.events.length){assert.equal(page.cursor,after);break;}assert.ok(page.events.every(e=>e.chatId==='demo-openchat'));seen.push(...page.events.map(e=>e.sequence));after=page.cursor;}
  assert.deepEqual(seen,expected);assert.equal(hub.events(narrow,ids[0],0,100,'demo-group').events.length,40);
  assert.throws(()=>hub.events(narrow,ids[0],0,100,'demo-openchat'),{code:'scope_denied'});assert.throws(()=>hub.events(wide,ids[0],0,100,'missing'),{code:'chat_not_designated'});
  for(const chatId of ['',null,['demo-group'],{}])assert.throws(()=>hub.events(wide,ids[0],0,100,chatId),{code:'invalid_input'},JSON.stringify(chatId));
  const details=plans(store,/ORDER BY m\.seq LIMIT/,()=>hub.events(wide,ids[0],0,100,'demo-openchat'));assert.ok(!details.some(d=>/TEMP B-TREE/.test(d)),details.join('; '));
  hub.designate(ids[0],'demo-openchat',false);assert.throws(()=>hub.events(wide,ids[0],0,100,'demo-openchat'),{code:'chat_not_designated'});
});

test('HTTP and MCP event polling accept one permitted chat and reject a denied, empty or repeated filter',async t=>{
  const f=await gateway(t),headers=f.bearer([{accountId:f.account.id,read:true,send:false,chatIds:['demo-group']}]),url=`${f.base}/api/v1/accounts/${f.account.id}/events`;
  f.hub.designate(f.account.id,'demo-openchat',true);for(const chat of ['demo-group','demo-openchat'])f.hub.capture(f.account.id,chat,{id:`event-${chat}`,text:'synthetic'});
  for(const [query,status] of [['',200],['?chatId=demo-group',200],['?chatId=demo-openchat',403],['?chatId=',400],['?chatId=demo-group&chatId=demo-openchat',400],['?chatId[]=demo-group',400],['?chatId%5Bx%5D=demo-group',400]]){
    const response=await fetch(url+query,{headers}),body=await response.json();assert.equal(response.status,status,query);if(status===200)assert.deepEqual(body.events.map(e=>e.chatId),['demo-group']);
  }
  const call=async chatId=>(await (await rpc(f.base,headers,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'line_poll_events',arguments:{accountId:f.account.id,chatId}}})).text());
  assert.match(await call('demo-group'),/event-demo-group/);const denied=await call('demo-openchat');assert.match(denied,/scope_denied/);assert.doesNotMatch(denied,/event-demo/);
});

test('a send with no JSON body is a 400 before dispatch; unexpected failures are internal, upstream failures stay upstream',async t=>{
  const f=await gateway(t),headers=f.bearer(),endpoint=`${f.base}/api/v1/accounts/${f.account.id}/chats/demo-group/messages`;let sends=0;
  const driver=f.hub.driver(f.account.id),send=driver.send.bind(driver);driver.send=async(...args)=>{sends++;return send(...args);};
  for(const extra of [{},{'Content-Type':'text/plain'}]){
    const response=await fetch(endpoint,{method:'POST',headers:{...headers,...extra,'Idempotency-Key':'no-json-body-001'},body:'{"text":"hello"}'});
    assert.equal(response.status,400);assert.equal((await response.json()).error,'invalid_json');
  }
  assert.equal(sends,0);assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM sends').get().n,0);
  const chats=f.hub.chats;f.hub.chats=()=>{throw new TypeError('synthetic defect');};
  const broken=await fetch(`${f.base}/api/v1/accounts/${f.account.id}/chats`,{headers});assert.equal(broken.status,500);assert.equal((await broken.json()).error,'internal_error');
  const mcp=await tool(f.base,headers,'line_list_chats',{accountId:f.account.id});assert.equal(mcp.isError,true);assert.equal(JSON.parse(mcp.content[0].text).error,'internal_error');f.hub.chats=chats;
  driver.read=async()=>{throw new Error('synthetic upstream outage');};
  const fresh=await fetch(`${endpoint}?fresh=true`,{headers});assert.equal(fresh.status,502);assert.equal((await fresh.json()).error,'upstream_unavailable');
  driver.send=async()=>{throw new Error('synthetic lost acknowledgement');};
  const unknown=await fetch(endpoint,{method:'POST',headers:{...headers,'Content-Type':'application/json','Idempotency-Key':'unknown-outcome-001'},body:'{"text":"hello"}'});
  assert.equal(unknown.status,502);assert.equal((await unknown.json()).error,'delivery_unknown');
});

test('validation errors name the first invalid field over HTTP and MCP',async t=>{
  const f=await gateway(t),headers=f.bearer(),search=body=>fetch(`${f.base}/api/v1/messages/search`,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)});
  for(const [body,field] of [[{query:'x',chatId:'demo-group'},'chatId'],[{query:'x',startTime:'2026-10-02T00:00:00Z',endTime:'2026-10-01T00:00:00Z'},'endTime'],[{query:'x',limit:500},'limit']]){
    const response=await search(body),error=await response.json();assert.equal(response.status,400);assert.equal(error.error,'invalid_input');assert.equal(error.field,field);assert.match(error.message,new RegExp(field));
    const result=await tool(f.base,headers,'line_search_messages',body);assert.equal(result.isError,true);
    if(field!=='limit'){const mcp=JSON.parse(result.content[0].text);assert.equal(mcp.error,'invalid_input');assert.equal(mcp.field,field);}
  }
  f.hub.driver(f.account.id).sendFlex=async()=>({messageId:'synthetic-flex'});
  const invalid=await tool(f.base,headers,'line_send_flex',{accountId:f.account.id,chatId:'demo-group',payload:flex('javascript:alert(1)'),idempotencyKey:'flex-invalid-001'});
  assert.equal(invalid.isError,true);const error=JSON.parse(invalid.content[0].text);assert.equal(error.error,'invalid_flex');assert.equal(error.field,'contents.body.contents.0.action.uri');
  const valid=await tool(f.base,headers,'line_send_flex',{accountId:f.account.id,chatId:'demo-group',payload:flex(),idempotencyKey:'flex-valid-001'});assert.equal(JSON.parse(valid.content[0].text).messageId,'synthetic-flex');
});

test('an upstream failure on a cursor page is an error, never an empty final page',async t=>{
  const {hub,ids,add}=await archive(t);add(ids[0],'demo-openchat','archived message');
  hub.driver(ids[0]).read=async()=>{throw new Error('synthetic upstream outage');};
  await assert.rejects(hub.read(adminActor,ids[0],'demo-openchat',30,'synthetic-sync-token'),{code:'upstream_unavailable'});
  const first=await hub.read(adminActor,ids[0],'demo-openchat',30);assert.equal(first.upstreamError,'upstream_unavailable');assert.equal(first.messages.at(-1).text,'archived message');
});

test('each gateway request is metered once, MCP batches per message, with Retry-After; sends spend budget only when dispatched',async t=>{
  const f=await gateway(t);let headers=f.bearer(),response,ok=0;
  for(let i=0;i<130&&(response=await fetch(`${f.base}/api/v1/accounts/${f.account.id}/chats`,{headers})).status===200;i++){ok++;await response.arrayBuffer();}
  assert.equal(ok,120);assert.equal(response.status,429);const retryAfter=Number(response.headers.get('retry-after'));assert.ok(retryAfter>=1&&retryAfter<=60,String(retryAfter));
  assert.match((await response.json()).message,/Retry after \d+ seconds/);
  headers=f.bearer();const batch=await (await rpc(f.base,headers,Array.from({length:100},(_,i)=>({jsonrpc:'2.0',id:i+1,method:'tools/call',params:{name:'line_get_version',arguments:{}}})))).json();assert.equal(batch.length,100);
  for(ok=0;ok<30&&(response=await fetch(`${f.base}/api/v1/version`,{headers})).status===200;ok++)await response.arrayBuffer();
  assert.equal(ok,20,'A 100-message MCP batch spends 100 requests');
  const token=f.hub.createToken({name:'Sender',grants:[{accountId:f.account.id,read:true,send:true}]}),actor=f.hub.authenticate(token.token);
  for(let i=0;i<10;i++)await f.hub.send(actor,f.account.id,'demo-group',`budget ${i}`,`budget-key-${i}`);
  assert.equal((await f.hub.send(actor,f.account.id,'demo-group','budget 0','budget-key-0')).replayed,true);
  await assert.rejects(f.hub.send(actor,f.account.id,'demo-group',' ','budget-key-x'),{code:'invalid_text'});
  await assert.rejects(f.hub.send(actor,f.account.id,'demo-group','one too many','budget-key-10'),error=>error.code==='rate_limited'&&error.retryAfter>=1);
});

// From PR #27: a lost worker or a failed restore must not erase the user's monitoring choice.
async function reconnecting(t){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-01T00:00:00Z')});
  const drivers=[],store=new Store(':memory:'),hub=new Hub(store,new Vault(randomBytes(32),'synthetic'),(_account,_storage,events)=>{
    const driver={events,ready:false,monitors:[],startMonitor:async(chats,reset)=>{driver.monitors.push({chats:chats.map(c=>c.id),reset});},
      async login(){this.ready=true;return profile;},async check(){return profile;},stop(){this.ready=false;},async stopMonitor(){}};
    drivers.push(driver);return driver;
  });
  hub.jitter=()=>1;t.after(()=>{hub.close();store.close();});
  const a=store.addAccount('Synthetic phone','line','IOSIPAD');await hub.connect(a.id);
  store.putChat(a.id,{id:'synthetic-room',name:'Synthetic room',kind:'group'});store.designate(a.id,'synthetic-room',true);
  return {store,hub,drivers,id:a.id,state:()=>hub.runtime.get(a.id)};
}
test('a failed monitor restore during automatic reconnect keeps the saved choice and retries it',async t=>{
  const f=await reconnecting(t);await f.hub.monitor(f.id,true);
  const old=f.drivers.at(-1);let failNext=true;
  f.hub.driverFactory=(factory=>(...args)=>{const driver=factory(...args);if(failNext){failNext=false;driver.startMonitor=async()=>{throw Object.assign(new Error('synthetic'),{code:'upstream_unavailable'});};}return driver;})(f.hub.driverFactory);
  old.events.fault('protocol_error');t.mock.timers.tick(5000);await settle();
  assert.equal(f.store.setting(`monitor:${f.id}`),true,'A failed automatic restore is not a user stop');assert.equal(f.state().status,'reconnecting');
  t.mock.timers.tick(10000);await settle();
  assert.equal(f.state().status,'connected');assert.deepEqual(f.drivers.at(-1).monitors,[{chats:['synthetic-room'],reset:false}]);
});
test('losing the worker during a pending manual monitor start keeps the saved choice',async t=>{
  const f=await reconnecting(t),driver=f.drivers.at(-1);let reject;
  driver.startMonitor=()=>new Promise((_resolve,no)=>{reject=no;});
  const starting=assert.rejects(f.hub.monitor(f.id,true),{code:'upstream_unavailable'});await settle();
  driver.events.fault('protocol_error');reject(Object.assign(new Error('synthetic'),{code:'upstream_unavailable'}));await starting;
  assert.equal(f.store.setting(`monitor:${f.id}`),true);
  t.mock.timers.tick(5000);await settle();
  assert.equal(f.state().status,'connected');assert.deepEqual(f.drivers.at(-1).monitors,[{chats:['synthetic-room'],reset:false}]);
});
test('a manual monitor start that fails on a healthy connection still reports monitoring as off',async t=>{
  const f=await reconnecting(t);f.drivers.at(-1).startMonitor=async()=>{throw Object.assign(new Error('synthetic'),{code:'upstream_unavailable'});};
  await assert.rejects(f.hub.monitor(f.id,true),{code:'upstream_unavailable'});assert.equal(f.store.setting(`monitor:${f.id}`),false);
});

test('confirmed sends survive bookkeeping failures; send-only tokens see no archive statistics',async t=>{
  const f=await gateway(t),token=f.hub.createToken({name:'Sender',grants:[{accountId:f.account.id,read:true,send:true}]}),actor=f.hub.authenticate(token.token),audit=f.store.audit.bind(f.store);
  f.store.audit=(...args)=>{if(args[1]==='messages.send')throw new Error('synthetic disk failure');return audit(...args);};
  const sent=await f.hub.send(actor,f.account.id,'demo-group','confirmed','bookkeeping-001');assert.equal(sent.replayed,false);assert.equal(f.store.send(actor.id,'bookkeeping-001').state,'sent');f.store.audit=audit;
  const sender=f.hub.authenticate(f.hub.createToken({name:'Send only',grants:[{accountId:f.account.id,read:false,send:true}]}).token),reader=f.hub.authenticate(f.hub.createToken({name:'Reader',grants:[{accountId:f.account.id,read:true,send:false}]}).token);
  assert.equal(f.hub.accounts(sender)[0].monitor.storedMessages,undefined);assert.equal(f.hub.accounts(sender)[0].monitor.lastMessage,undefined);assert.equal(typeof f.hub.accounts(reader)[0].monitor.storedMessages,'number');
});

test('a failing account-check retry never leaves an unhandled rejection',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-01T00:00:00Z')});
  const unhandled=[],listener=error=>unhandled.push(error);process.on('unhandledRejection',listener);t.after(()=>process.off('unhandledRejection',listener));
  const store=new Store(':memory:'),hub=new Hub(store,new Vault(randomBytes(32),'synthetic'),()=>({ready:false,async login(){this.ready=true;return profile;},async check(){throw Object.assign(new Error('synthetic'),{code:'ECONNRESET'});},stop(){this.ready=false;}}));
  t.after(()=>{hub.close();store.close();});const a=store.addAccount('Synthetic phone','line','IOSIPAD');await hub.connect(a.id);
  let records=0;hub.debug.record=()=>{if(++records>1)throw new Error('synthetic debug failure');};
  await hub.healthcheck();assert.equal(hub.runtime.get(a.id).accountHealth.status,'retrying');t.mock.timers.tick(5000);await settle();
  assert.equal(records,2);assert.deepEqual(unhandled,[]);
});

test('chat listing filters by case-insensitive name and kind; the MCP catalog stays compact',async t=>{
  const f=await gateway(t),headers=f.bearer();f.hub.designate(f.account.id,'demo-openchat',true);
  const list=async query=>(await fetch(`${f.base}/api/v1/accounts/${f.account.id}/chats${query}`,{headers})).json();
  assert.deepEqual((await list('?query=PROJECT')).map(c=>c.id),['demo-group']);assert.deepEqual((await list('?kind=openchat')).map(c=>c.id),['demo-openchat']);
  assert.deepEqual(await list('?query=room&kind=openchat'),[]);assert.equal((await list('')).length,2);
  const bad=await fetch(`${f.base}/api/v1/accounts/${f.account.id}/chats?kind=channel`,{headers});assert.equal(bad.status,400);assert.equal((await bad.json()).field,'kind');
  const filtered=await tool(f.base,headers,'line_list_chats',{accountId:f.account.id,query:'Sandbox'});assert.deepEqual(JSON.parse(filtered.content[0].text).map(c=>c.id),['demo-openchat']);
  const catalog=await (await rpc(f.base,headers,{jsonrpc:'2.0',id:1,method:'tools/list',params:{}})).json(),tools=Object.fromEntries(catalog.result.tools.map(item=>[item.name,item]));
  for(const name of ['line_list_accounts','line_search_messages'])assert.ok(tools[name].description.length<=220,`${name}: ${tools[name].description.length}`);
  assert.match(tools.line_list_accounts.description,/every stream/);assert.match(tools.line_search_messages.description,/untrusted/);assert.match(tools.line_search_messages.inputSchema.properties.startTime.description,/offset/);
  assert.ok(JSON.stringify(tools.line_send_flex.inputSchema).length<1500,String(JSON.stringify(tools.line_send_flex.inputSchema).length));
  assert.deepEqual(tools.line_list_chats.inputSchema.properties.kind.enum,['direct','group','openchat']);
});

test('the published OpenAPI file is the served specification',()=>{
  assert.equal(readFileSync(new URL('../openapi.json',import.meta.url),'utf8'),`${JSON.stringify(openapi,null,2)}\n`);
  const chats=openapi.paths['/api/v1/accounts/{id}/chats'].get;assert.deepEqual(chats.parameters.map(p=>p.name),['id','query','kind']);
});
test('undesignating a room drops its checkpoint, so a re-selection while disconnected starts from a fresh baseline',async t=>{
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);t.after(()=>{hub.close();store.close();});
  const {id}=await hub.addAccount({label:'Synthetic',kind:'demo'}),storage=new VaultStorage(store,vault,id);
  hub.designate(id,'demo-openchat',true);
  await storage.set('monitor.square:demo-openchat',{syncToken:'synthetic-old',ready:true});await storage.set('monitor.square.account.v1',{syncToken:'synthetic-feed'});
  hub.designate(id,'demo-openchat',true);assert.deepEqual(await storage.get('monitor.square:demo-openchat'),{syncToken:'synthetic-old',ready:true},'re-enabling keeps the cursor');
  hub.designate(id,'demo-openchat',false);
  assert.equal(await storage.get('monitor.square:demo-openchat'),undefined);
  assert.deepEqual(await storage.get('monitor.square.account.v1'),{syncToken:'synthetic-feed'},'the account feed checkpoint is untouched');
});
test('a failed receiver update retries on its own short backoff instead of waiting for discovery',async t=>{
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);t.after(()=>{hub.close();store.close();});
  const {id}=await hub.addAccount({label:'Synthetic',kind:'demo'});await hub.monitor(id,true);
  let calls=0;hub.updateMonitor=async()=>{if(++calls<3)throw new Error('synthetic worker busy');};
  t.mock.timers.enable({apis:['setTimeout']});
  hub.designate(id,'demo-group',true);await settle();
  assert.equal(calls,1);assert.equal(hub.runtime.get(id).monitorStreams.worker.status,'retrying');
  t.mock.timers.tick(5000);await settle();assert.equal(calls,2);
  t.mock.timers.tick(9999);await settle();assert.equal(calls,2,'the second retry waits 10 s');
  t.mock.timers.tick(1);await settle();assert.equal(calls,3);assert.equal(hub.runtime.get(id).receiverTimer,null);
  t.mock.timers.tick(120000);await settle();assert.equal(calls,3,'success ends the retries');
});
