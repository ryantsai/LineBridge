import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {createServer} from 'node:net';
import {resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub} from '../server/hub.mjs';
import {createApps} from '../server/app.mjs';
import {createMcp} from '../server/mcp.mjs';
import {scopeText,scopeChanges,saveTokenScope} from '../public/token-scope.js';

const G='demo-group',O='demo-openchat';
const flex={altText:'Synthetic',acknowledgeTransportSecurity:true,contents:{type:'bubble',body:{type:'box',layout:'vertical',contents:[{type:'text',text:'Synthetic'}]}}};
async function fixture(t){
  const store=new Store(':memory:'),hub=new Hub(store,new Vault(randomBytes(32),'synthetic'));t.after(()=>{hub.close();store.close();});
  const {id}=await hub.addAccount({label:'Synthetic',kind:'demo'});for(const chat of [G,O])hub.designate(id,chat,true);
  const grant=(extra={})=>({accountId:id,read:true,send:true,...extra}),create=extra=>hub.createToken({name:'manual',grants:[grant(extra)]});
  const update=(token,extra,options={})=>hub.updateTokenScope(token.id,{grants:[grant(extra)],currentGrants:store.token(token.id).grants,confirmed:true,...options});
  return {store,hub,id,grant,create,update,actor:token=>hub.authenticate(token.token)};
}

test('a token reads every chat in its scope but sends only to sendChatIds, on every send path',async t=>{
  const f=await fixture(t),driver=f.hub.driver(f.id);let dispatches=0;
  for(const method of ['send','sendFlex','textCapability']){const real=driver[method];driver[method]=async(...args)=>{dispatches++;return real?real.apply(driver,args):{messageId:'synthetic',officialAccount:true};};}
  for(const extra of [{chatIds:[G,O],sendChatIds:[O]},{sendChatIds:[O]}]){
    const token=f.create(extra),actor=f.actor(token);dispatches=0;
    assert.deepEqual(token.grants,[f.grant(extra)]);assert.deepEqual(f.hub.accounts(actor)[0].permissions,f.grant(extra));
    assert.deepEqual(f.hub.chats(actor,f.id).map(c=>c.id).sort(),[G,O]);assert.ok((await f.hub.read(actor,f.id,G)).messages.length);
    f.hub.events(actor,f.id);f.hub.search(actor,{query:'x',accountId:f.id,chatId:G});
    await assert.rejects(f.hub.send(actor,f.id,G,'blocked','send-scope-001'),{status:403,code:'scope_denied'});
    await assert.rejects(f.hub.send(actor,f.id,G,'blocked','send-scope-001','text',{acknowledgeOaTransport:true}),{code:'scope_denied'});
    await assert.rejects(f.hub.sendFlex(actor,f.id,G,flex,'send-scope-002'),{code:'scope_denied'});
    await assert.rejects(f.hub.send(actor,f.id,G,flex,'send-scope-002','flex'),{code:'scope_denied'});
    await assert.rejects(f.hub.textCapability(actor,f.id,G),{code:'scope_denied'});
    assert.equal(dispatches,0);assert.equal(f.hub.sendReceipt(actor,f.id,G,'blocked','send-scope-001').state,'not_found');
    assert.equal((await f.hub.send(actor,f.id,O,'allowed','send-scope-003')).delivery,'sandbox_only');assert.equal(dispatches,1);
  }
});

test('a stored empty sendChatIds means no chat, and omission keeps following the read scope',async t=>{
  const f=await fixture(t),none=f.create(),same=f.create({chatIds:[G]});
  f.store.setTokenGrants(none.id,[f.grant({sendChatIds:[]})]);
  for(const chat of [G,O])await assert.rejects(f.hub.send(f.actor(none),f.id,chat,'blocked','send-empty-001'),{code:'scope_denied'});
  assert.ok((await f.hub.read(f.actor(none),f.id,G)).messages.length);
  assert.equal('sendChatIds' in same.grants[0],false);await f.hub.send(f.actor(same),f.id,G,'allowed','send-same-001');
  await assert.rejects(f.hub.send(f.actor(same),f.id,O,'blocked','send-same-002'),{code:'scope_denied'});
  // An omitted list is a different scope from the stored empty one, so it is stale here.
  assert.throws(()=>f.update(none,{},{currentGrants:[f.grant()]}),{code:'token_scope_changed'});
  assert.throws(()=>f.update(none,{sendChatIds:[]}),{name:'ZodError'});assert.deepEqual(f.store.token(none.id).grants[0].sendChatIds,[]);
  f.update(none,{sendChatIds:[G]});await f.hub.send(f.actor(none),f.id,G,'allowed','send-empty-002');
});

test('narrowing sendChatIds stops queued, prepared and replayed sends before dispatch',async t=>{
  const f=await fixture(t),token=f.create({sendChatIds:[G]}),actor=f.actor(token),driver=f.hub.driver(f.id),send=driver.send.bind(driver);let dispatches=0;
  await f.hub.send(actor,f.id,G,'first','send-narrow-001');
  driver.send=async(chat,text,options,beforeDispatch)=>{f.update(token,{sendChatIds:[O]});beforeDispatch();dispatches++;return send(chat,text);};
  await assert.rejects(f.hub.send(actor,f.id,G,'second','send-narrow-002'),{code:'send_authorization_revoked'});assert.equal(dispatches,0);
  await assert.rejects(f.hub.send(actor,f.id,G,'first','send-narrow-001'),{code:'scope_denied'},'A replay needs current send scope');
  f.update(token,{sendChatIds:[G]});let release;const blocker=f.hub.serialized(f.id,()=>new Promise(resolve=>{release=resolve;})),queued=f.hub.send(actor,f.id,G,'third','send-narrow-003');
  await new Promise(resolve=>setImmediate(resolve));f.update(token,{sendChatIds:[O]});release();await blocker;await assert.rejects(queued,{code:'scope_denied'});assert.equal(dispatches,0);
});

test('createToken and updateTokenScope reject a malformed or stale sending scope',async t=>{
  const f=await fixture(t),token=f.create({chatIds:[G,O],sendChatIds:[G]});
  for(const attempt of [extra=>f.create(extra),extra=>f.update(token,extra)]){
    assert.throws(()=>attempt({send:false,sendChatIds:[G]}),{status:400,code:'send_scope_without_send'});
    assert.throws(()=>attempt({sendChatIds:[]}),{name:'ZodError'});
    assert.throws(()=>attempt({sendChatIds:[G,G]}),{status:400,code:'duplicate_chat'});
    assert.throws(()=>attempt({chatIds:[G],sendChatIds:[G,O]}),{status:400,code:'send_scope_outside_chats'});
    assert.throws(()=>attempt({sendChatIds:['missing']}),error=>['chat_not_designated','chat_not_found'].includes(error.code));
  }
  assert.deepEqual(f.store.token(token.id).grants,[f.grant({chatIds:[G,O],sendChatIds:[G]})]);
  // A concurrent sending-scope change is detected; list order alone is not a change.
  for(const currentGrants of [[f.grant({chatIds:[G,O]})],[f.grant({chatIds:[G,O],sendChatIds:[O]})],[f.grant({chatIds:[G,O],sendChatIds:[]})]])
    assert.throws(()=>f.update(token,{chatIds:[G]},{currentGrants}),{status:409,code:'token_scope_changed'});
  f.update(token,{chatIds:[G,O],sendChatIds:[G,O]});f.update(token,{chatIds:[G,O],sendChatIds:[O]},{currentGrants:[f.grant({chatIds:[O,G],sendChatIds:[O,G]})]});
  // An undesignated chat stays only if the token could already send there.
  f.hub.designate(f.id,G,false);f.hub.designate(f.id,O,false);
  assert.throws(()=>f.update(token,{chatIds:[G,O],sendChatIds:[G,O]}),{status:409,code:'chat_not_designated'});
  f.update(token,{sendChatIds:[O]});assert.throws(()=>f.update(token,{sendChatIds:[G]}),{code:'chat_not_designated'});
  f.update(token,{},{sendFollowsRead:[f.id]});f.update(token,{sendChatIds:[G]});assert.deepEqual(f.store.token(token.id).grants,[f.grant({sendChatIds:[G]})]);
});

test('an update that omits a stored sendChatIds is refused unless it says sending follows reading',async t=>{
  const f=await fixture(t),token=f.create({chatIds:[G,O],sendChatIds:[O]}),stored=()=>f.store.token(token.id).grants,before=stored();
  // A dashboard page from before sendChatIds echoes it in currentGrants but omits it from grants.
  for(const options of [{},{sendFollowsRead:[]},{sendFollowsRead:['other']}])for(const extra of [{},{chatIds:[G]},{chatIds:[G,O],read:false}])
    assert.throws(()=>f.update(token,extra,options),{status:409,code:'send_scope_omitted'});
  assert.throws(()=>f.update(token,{},{sendFollowsRead:true}),{name:'ZodError'});
  assert.deepEqual(stored(),before);await assert.rejects(f.hub.send(f.actor(token),f.id,G,'blocked','send-omit-001'),{code:'scope_denied'});
  f.store.setTokenGrants(token.id,[f.grant({sendChatIds:[]})]);assert.throws(()=>f.update(token,{}),{code:'send_scope_omitted'});
  f.update(token,{send:false});f.update(token,{});f.update(token,{sendChatIds:[O]});
  // The dashboard states the reviewed return to the read scope, and only then.
  const save=async grants=>{let body;await saveTokenScope({token:{...token,grants:stored()},grants,confirm:()=>true,request:async(_path,options)=>{body=JSON.parse(options.body);return f.hub.updateTokenScope(token.id,body);}});return body;};
  assert.deepEqual((await save([f.grant()])).sendFollowsRead,[f.id]);assert.deepEqual(stored(),[f.grant()]);await f.hub.send(f.actor(token),f.id,G,'allowed','send-omit-002');
  for(const extra of [{chatIds:[G,O]},{chatIds:[G,O],sendChatIds:[O]},{send:false}])assert.equal('sendFollowsRead' in await save([f.grant(extra)]),false);
});

test('a large sending scope stays editable through the dashboard API',async t=>{
  const probe=createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r));
  const f=await fixture(t),server=createApps({hub:f.hub,tunnels:{config:()=>({provider:'local'})},root:resolve('.'),adminPort:port}).admin.listen(port,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>{server.closeAllConnections();server.close();});
  const ids=Array.from({length:1000},(_,i)=>`c${String(i).padStart(32,'0')}`),insert=f.store.db.prepare('INSERT INTO chats SELECT account_id,?,name,kind,enabled FROM chats WHERE account_id=? AND id=?');
  for(const id of ids)insert.run(id,f.id,G);
  const token=f.create({chatIds:ids,sendChatIds:ids}),base=`http://127.0.0.1:${port}`,cookie=(await fetch(base)).headers.get('set-cookie').split(';')[0],headers={Cookie:cookie,'Content-Type':'application/json',Origin:base,'X-Line-Bridge':'dashboard'};
  const response=await fetch(`${base}/admin/tokens/${token.id}/grants`,{method:'PUT',headers,body:JSON.stringify({grants:[f.grant({chatIds:ids,sendChatIds:ids.slice(1)})],currentGrants:token.grants,confirmed:true})});
  assert.equal(response.status,200);assert.equal(f.store.token(token.id).grants[0].sendChatIds.length,999);
  // Other dashboard routes keep the small limit.
  assert.equal((await fetch(`${base}/admin/accounts`,{method:'POST',headers,body:JSON.stringify({label:'x'.repeat(40000)})})).status,413);
});

test('a send-only token has no access at all to a chat outside sendChatIds',async t=>{
  const f=await fixture(t),only=extra=>({read:false,...extra});f.hub.setLocalAccess(f.id,{read:false,send:false});
  const token=f.create(only({chatIds:[G,O]})),actor=f.actor(token),receipt=(chat,text='sent',key='send-only-001')=>f.hub.sendReceipt(actor,f.id,chat,text,key).state;
  await f.hub.send(actor,f.id,G,'sent','send-only-001');const sent=receipt(G);assert.notEqual(sent,'not_found');
  f.update(token,only({chatIds:[G,O],sendChatIds:[O]}));
  for(const kind of [['sent','send-only-001'],['other','send-only-002'],[flex,'send-only-003','flex']])assert.throws(()=>f.hub.sendReceipt(actor,f.id,G,...kind),{status:403,code:'scope_denied'});
  assert.equal(receipt(O,'other','send-only-002'),'not_found');
  // Reading the chat is enough to look up an earlier send there.
  f.update(token,{chatIds:[G,O],sendChatIds:[O]});assert.equal(receipt(G),sent);
  // A chat this token can neither read nor send to is not shared with it.
  const conflict=chat=>f.hub.designationConflict(f.id,chat)?.code??null;
  for(const chatIds of [{chatIds:[G,O]},{}]){f.update(token,only({...chatIds,sendChatIds:[O]}));assert.deepEqual([conflict(G),conflict(O)],[null,'manual_grant_conflict']);}
  f.update(token,{sendChatIds:[O]});assert.equal(conflict(G),'manual_grant_conflict');
  f.update(token,only({}),{sendFollowsRead:[f.id]});assert.equal(conflict(G),'manual_grant_conflict');
});

test('automatic chat adding never adds a chat to the sending scope',async t=>{
  const f=await fixture(t),token=f.create({chatIds:[G],sendChatIds:[G]});
  f.store.setSetting(`monitor:${f.id}`,true);f.store.setSetting(`localSetup:${f.id}`,{phase:'enabled',autoMonitorNewChats:true,tokenId:token.id,chatIds:[G]});
  f.hub.setLocalAccess(f.id,{read:false,send:false});
  // Without a stored list, the chats before the expansion keep sending; send:false gains no list.
  for(const [before,after] of [[{sendChatIds:[]},{sendChatIds:[]}],[{},{sendChatIds:[G]}],[{send:false},{send:false}]]){
    f.store.setTokenGrants(token.id,[f.grant({chatIds:[G],...before})]);f.store.setSetting(`localSetup:${f.id}`,{phase:'enabled',autoMonitorNewChats:true,tokenId:token.id,chatIds:[G]});
    f.store.db.prepare('DELETE FROM chats WHERE account_id=? AND id=?').run(f.id,O);
    await f.hub.discover(f.id);assert.deepEqual(f.store.token(token.id).grants,[f.grant({chatIds:[G,O],...after})]);
  }
});

test('MCP sends follow sendChatIds and the account list exposes it',async t=>{
  const f=await fixture(t),server=createMcp(f.hub,f.actor(f.create({sendChatIds:[O]}))),client=new Client({name:'synthetic',version:'1.0.0'}),[a,b]=InMemoryTransport.createLinkedPair();
  await server.connect(a);await client.connect(b);t.after(()=>client.close());
  const call=async(name,args={})=>JSON.parse((await client.callTool({name,arguments:args})).content[0].text);
  assert.deepEqual((await call('line_list_accounts'))[0].permissions.sendChatIds,[O]);
  assert.equal((await call('line_send_message',{accountId:f.id,chatId:G,text:'blocked',idempotencyKey:'mcp-scope-001'})).error,'scope_denied');
  assert.equal((await call('line_send_flex',{accountId:f.id,chatId:G,payload:flex,idempotencyKey:'mcp-scope-002'})).error,'scope_denied');
  assert.equal((await call('line_send_message',{accountId:f.id,chatId:O,text:'allowed',idempotencyKey:'mcp-scope-003'})).delivery,'sandbox_only');
});

test('the review summary states every sending-scope change and whether it widens',()=>{
  const names={accountName:()=>'A',chatName:(_a,c)=>({g:'Group',o:'OpenChat'})[c]??c},grant=(chatIds,sendChatIds,send=true)=>[{accountId:'a',read:true,send,...(chatIds?{chatIds}:{}),...(sendChatIds?{sendChatIds}:{})}];
  const changes=(before,after)=>{const {widens,lines}=scopeChanges(before,after,names);return [widens,lines];};
  assert.equal(scopeText(grant()[0]),'所有開放聊天室，傳送與讀取相同');assert.equal(scopeText(grant(['g','o'],['g'])[0]),'2 個指定聊天室，傳送限 1 個指定聊天室');
  assert.equal(scopeText(grant(['g'],[])[0]),'1 個指定聊天室，傳送限 0 個指定聊天室');
  assert.deepEqual(changes(grant(['g','o']),grant(['g','o'],['g'])),[false,['A：傳送改為只限 1 個指定聊天室：Group']]);
  assert.deepEqual(changes(grant(),grant(undefined,['g'])),[false,['A：傳送改為只限 1 個指定聊天室：Group']]);
  assert.deepEqual(changes(grant(['g','o'],['g']),grant(['g','o'])),[true,['A：傳送改為與讀取相同（2 個指定聊天室）']]);
  assert.deepEqual(changes(grant(undefined,['g']),grant()),[true,['A：傳送改為與讀取相同（所有開放聊天室，包含日後開放的聊天室）']]);
  assert.deepEqual(changes(grant(['g'],['g']),grant(['g'])),[false,['A：傳送改為與讀取相同（1 個指定聊天室）']]);
  assert.deepEqual(changes(grant(['g','o'],['g']),grant(['g','o'],['o'])),[true,['A：新增可傳送聊天室 OpenChat','A：移除可傳送聊天室 Group']]);
  assert.deepEqual(changes(grant(['g'],[]),grant(['g'],['g'])),[true,['A：新增可傳送聊天室 Group']]);
  assert.deepEqual(changes(grant(['g'],[]),grant(['g'])),[true,['A：傳送改為與讀取相同（1 個指定聊天室）']]);
  assert.deepEqual(changes(grant(['g'],undefined,false),grant(['g'],['g'])),[true,['A：新增傳送權限','A：傳送只限 1 個指定聊天室：Group']]);
  assert.deepEqual(changes([],grant(['g'],['g'])),[true,['A：新增帳號權限','A：新增聊天室 Group','A：傳送只限 1 個指定聊天室：Group']]);
  assert.deepEqual(changes(grant(['g','o'],['g','o']),grant(['o','g'],['o','g'])),[false,[]]);
});

// Run the real editor code against the markup it renders; only the DOM is simulated.
const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
async function editor(grant,chats){
  const from=source.indexOf('let scopeToken=null'),to=source.indexOf("$('#token-scope-form')",from);assert.ok(from>=0&&to>from,'Scope editor boundaries exist');
  const list={innerHTML:''},context={list,state:{tokens:[{id:'t',name:'T',grants:[grant]}],accounts:[{id:'a',label:'A'}]},api:async()=>chats,accountName:a=>a.label,chatName:c=>c.name,nice:v=>v,escape:v=>String(v),$:s=>s==='#token-scope-list'?list:{showModal(){}},document:{querySelectorAll:()=>[]}};
  await vm.runInNewContext(`${source.slice(from,to)};globalThis.syncScope=syncScope;globalThis.scopeGrant=scopeGrant;openTokenScope('t')`,context);
  const attributes=text=>Object.fromEntries([...text.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(m=>[m[1],m[2]??'']));
  const elements=[...list.innerHTML.matchAll(/<(\w+) ?([^>]*)>/g)].map(m=>{const at=attributes(m[2]);return {tag:m[1],at,checked:'checked' in at,hidden:'hidden' in at,getAttribute:n=>at[n]??null};});
  elements.forEach((e,i)=>{e.closest=tag=>elements.slice(0,i).findLast(x=>x.tag===tag);});
  const match=selector=>{const [,tag,name,value,checked]=/^(\w+)?\[([\w-]+)(?:=([\w-]+))?\](:checked)?$/.exec(selector);return e=>(!tag||e.tag===tag)&&name in e.at&&(value===undefined||e.at[name]===value)&&(!checked||e.checked);};
  const row={getAttribute:()=>'a',dataset:{scopeAccount:'a'},querySelectorAll:s=>elements.filter(match(s)),querySelector:s=>elements.find(match(s))};context.syncScope(row);
  const pick=(value)=>{for(const e of row.querySelectorAll(`input[value]`))if(e.at.name===row.querySelector(`input[value=${value}]`).at.name)e.checked=e.at.value===value;context.syncScope(row);};
  const set=(selector,checked)=>{row.querySelector(selector).checked=checked;context.syncScope(row);};
  return {html:list.innerHTML,pick,set,shown:()=>row.querySelector('[data-send-scope]').hidden?null:row.querySelector('[data-send-chats]').hidden?'same':row.querySelectorAll('[data-send-chat]').filter(e=>!e.closest('label').hidden).map(e=>[e.at['data-send-chat'],e.checked]),grant:()=>JSON.parse(JSON.stringify(context.scopeGrant(row)))};
}
test('the scope editor submits exactly the sending scope it shows',async()=>{
  const chats=[{id:'g',name:'G',kind:'group',enabled:1},{id:'o',name:'O',kind:'openchat',enabled:1},{id:'x',name:'X',kind:'group',enabled:0}],base={accountId:'a',read:true,send:true};
  // Untouched: every stored scope round-trips, so opening and saving never widens sending.
  for(const extra of [{},{send:false},{chatIds:['g','o']},{chatIds:['g','o'],sendChatIds:['o']},{sendChatIds:['g']},{sendChatIds:['x']},{chatIds:['g'],sendChatIds:[]}])
    assert.deepEqual((await editor({...base,...extra},chats)).grant(),{...base,...extra});
  let e=await editor(base,chats);assert.equal(e.shown(),'same');assert.match(e.html,/aria-label="傳送範圍"/);assert.match(e.html,/與讀取相同/);
  e.pick('send-selected');assert.deepEqual(e.shown(),[['g',true],['o',true]]);e.set('[data-send-chat=o]',false);assert.deepEqual(e.grant(),{...base,sendChatIds:['g']});
  // A chat removed from reading leaves the sending list; sending off drops the list.
  e.pick('selected');e.set('[data-scope-chat=g]',false);assert.deepEqual(e.shown(),[['o',false]]);assert.deepEqual(e.grant(),{...base,chatIds:['o'],sendChatIds:[]});
  e.set('[name=send]',false);assert.equal(e.shown(),null);assert.deepEqual(e.grant(),{...base,send:false,chatIds:['o']});
  // Newly readable chats start unselected for sending.
  e=await editor({...base,chatIds:['g'],sendChatIds:['g']},chats);e.set('[data-scope-chat=o]',true);assert.deepEqual(e.shown(),[['g',true],['o',false]]);
  assert.deepEqual(e.grant(),{...base,chatIds:['g','o'],sendChatIds:['g']});
});
