import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {readFile} from 'node:fs/promises';
import {maskCodes} from '../server/mask-codes.mjs';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,adminActor,localActor} from '../server/hub.mjs';
import {Tunnels} from '../server/tunnels.mjs';
import {createApps} from '../server/app.mjs';
import {normalizeMessage} from '../server/drivers.mjs';

const masked=text=>maskCodes({text});

test('codes of 4 to 8 digits are masked beside a cue in every supported spelling',()=>{
  for(const cue of ['驗證碼','驗証碼','认证码','验证码','認證碼','確認碼','校驗碼','動態密碼','一次性密碼','認証コード','認証番号','確認コード','인증번호','OTP','otp','Pin','passcode','one-time password','Verification code','SECURITY CODE','login code','Code','ＯＴＰ'])
    assert.deepEqual(masked(`${cue}: 123456`),{text:`${cue}: ******`,codesMasked:true},cue);
  for(const [text,expected] of [
    ['您的驗證碼為1234，請勿轉傳','您的驗證碼為****，請勿轉傳'],['驗證碼12345678','驗證碼********'],
    ['OTP123456','OTP******'],['您的OTP為123456','您的OTP為******'],['code_123456','code_******'],
    ['驗證碼１２３４５６','驗證碼******'],['code 123 456','code *** ***'],['code 123-456','code ***-***'],
    ['G-123456 is your code','G-****** is your code'],['code 1234 5678','code **** ****'],['PIN 12 34','PIN ** **'],
    ['code 123 456 10 minutes','code *** *** 10 minutes'],['step 10 123 456 code','step 10 *** *** code'],
    ['code 123456 10 minutes','code ****** 10 minutes'],['OTP 123456, 10 minutes','OTP ******, 10 minutes'],['OTP 123456.','OTP ******.'],
    ['驗證碼 123456，消費 NT$1,234.56','驗證碼 ******，消費 NT$1,234.56'],['https://a.invalid/驗證碼123456','https://a.invalid/驗證碼******']
  ])assert.equal(masked(text).text,expected,text);
});

test('a space-split code is masked when a date or another number follows it',()=>{
  for(const [text,expected] of [
    ['Your code is 123 456 2026-12-24 10:30','Your code is *** *** 2026-12-24 10:30'],['驗證碼 123 456 2026/12/24 前有效','驗證碼 *** *** 2026/12/24 前有效'],
    ['code 123 456 300 seconds left','code *** *** 300 seconds left'],['code 012 345 300 seconds left','code *** *** 300 seconds left'],['驗證碼 １２３ ４５６ 2026-12-24','驗證碼 *** *** 2026-12-24'],
    ['code 1234 5678 2026-12-24','code **** **** 2026-12-24'],['code 1234 5678 2026.12.24','code **** **** 2026.12.24'],['code 1234 5678 300 seconds left','code **** **** 300 seconds left']
  ])assert.equal(masked(text).text,expected,text);
});

test('text without a whole-word cue, and digits that belong to something longer, are left alone',()=>{
  for(const text of ['Order 123456','Meet at 1234 5678','decode 123456','postcodes 123456','décode 123456','spinning 1234','opinion 1234','訂單編號 123456',
    'code 123','code 123456789','code 1234567890123456','code 1234 5678 9012 3456','code 1234-5678-9012-3456','code 0912-345-678','code 0912 345 678','code 090 1234 5678','code +886 912 345 678','code 02-1234-5678','code 0800-123456',
    'code 1234.56','code 1,234','code 1,234,567','code 123,456.78','code 2026-12-24','code 2026/12/24','code 12.1234.5','code 1-1234.56','code １２３４５６７８９',
    'code https://a.invalid/123456?x=123456','code line://ti/p/123456','code www.a.invalid/123456','code',''
  ]){const message={text};assert.equal(maskCodes(message),message,text);}
});

test('every human-readable field shares one cue; identifiers, names and the input object never change',()=>{
  const message=Object.freeze({id:'12345678',senderId:'u123456',senderName:'Code 123456',timestamp:'2026-10-15T00:00:00.000Z',contentType:'FLEX',text:'驗證碼\n123456',
    card:Object.freeze({kind:'flex',altText:'654321',textSource:'card'}),media:Object.freeze({kind:'sticker',stickerId:'12345678',customText:'998877'})}),before=structuredClone(message);
  assert.deepEqual(maskCodes(message),{...before,text:'驗證碼\n******',card:{...before.card,altText:'******'},media:{...before.media,customText:'******'},codesMasked:true});
  assert.deepEqual(message,before);
  assert.deepEqual(maskCodes({text:'654321',card:{altText:'Your code'}}),{text:'******',card:{altText:'Your code'},codesMasked:true});
});

test('hostile text is handled in linear time',()=>{
  const started=performance.now();
  for(const unit of ['1','1 ','12 ','123 ','1234 ','+123 456 ','1-','1.','1,','1,111','123,','1/','://','www.','code','a','驗證','12-3 '])masked(`code ${unit.repeat(100000)}x`);
  assert.ok(performance.now()-started<5000,`${performance.now()-started} ms`);
});

async function fixture(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'test'),hub=new Hub(store,vault);t.after(()=>{hub.close();store.close();});
  const {id}=await hub.addAccount({label:'Synthetic',kind:'demo'});hub.designate(id,'demo-group',true);await hub.monitor(id,true);
  const {token,id:tokenId}=hub.createToken({name:'AI',grants:[{accountId:id,read:true,send:false}]});
  hub.capture(id,'demo-group',{id:'otp',text:'驗證碼 123456',timestamp:'2026-10-15T00:00:00.000Z',contentType:'NONE'});
  return {store,vault,hub,id,token,actor:{id:tokenId}};
}
const cipherText=f=>{const row=f.store.db.prepare("SELECT event_id,cipher FROM messages WHERE message_id='otp'").get();return f.vault.unseal(row.cipher,`message:${row.event_id}`).text;};

test('the account setting masks read, events and search for AI callers only, on the next response',async t=>{
  const f=await fixture(t),find=messages=>messages.find(m=>m.id==='otp');
  const views=async actor=>[find((await f.hub.read(actor,f.id,'demo-group')).messages),f.hub.events(actor,f.id).events[0].message,f.hub.search(actor,{query:'123456'}).results[0].message];
  const texts=async actor=>(await views(actor)).map(m=>[m.text,m.codesMasked]);
  const plain=Array(3).fill(['驗證碼 123456',undefined]),hidden=Array(3).fill(['驗證碼 ******',true]);
  assert.equal(f.hub.maskCodes(f.id),false);assert.deepEqual(await texts(f.actor),plain);
  f.hub.setMaskCodes(f.id,{enabled:true});
  assert.deepEqual(await texts(f.actor),hidden);assert.deepEqual(await texts(localActor),hidden);assert.deepEqual(await texts(adminActor),plain);
  // Upstream messages held by the driver, a failed upstream (archive only) and a change during the read.
  const upstream={id:'live',text:'PIN 4321',card:{kind:'flex',altText:'PIN 4321'},timestamp:'2026-10-16T00:00:00.000Z',senderName:'Bank'},driver=f.hub.driver(f.id);
  driver.read=async()=>({messages:[upstream],cursor:null});
  const live=(await f.hub.read(f.actor,f.id,'demo-group',30,undefined,true)).messages.find(m=>m.id==='live');
  assert.equal(live.text,'PIN ****');assert.equal(live.card.altText,'PIN ****');assert.equal(upstream.text,'PIN 4321');assert.equal(upstream.card.altText,'PIN 4321');
  driver.read=async()=>{throw new Error('synthetic');};
  assert.equal(find((await f.hub.read(f.actor,f.id,'demo-group')).messages).text,'驗證碼 ******');
  f.hub.setMaskCodes(f.id,{enabled:false});
  driver.read=async()=>{f.hub.setMaskCodes(f.id,{enabled:true});return {messages:[upstream],cursor:null};};
  assert.equal((await f.hub.read(f.actor,f.id,'demo-group')).messages.at(-1).text,'PIN ****');
  assert.equal(cipherText(f),'驗證碼 123456');
});

test('the setting is per account, audited, strictly validated and removed with the account',async t=>{
  const f=await fixture(t),other=await f.hub.addAccount({label:'Other',kind:'demo'});
  f.hub.setMaskCodes(f.id,{enabled:true});assert.equal(f.hub.maskCodes(other.id),false);
  assert.deepEqual(f.store.audits(1).map(a=>[a.actor,a.action,a.account_id,a.outcome]),[['local-admin','mask-codes.update',f.id,'enabled']]);
  for(const input of [{},{enabled:'true'},{enabled:true,extra:1},null])assert.throws(()=>f.hub.setMaskCodes(f.id,input));
  assert.throws(()=>f.hub.setMaskCodes('missing',{enabled:true}),{status:404});
  f.hub.setMaskCodes(other.id,{enabled:true});f.hub.remove(f.id);
  assert.deepEqual(f.store.db.prepare("SELECT key FROM settings WHERE key LIKE 'maskCodes:%'").all().map(r=>r.key),[`maskCodes:${other.id}`]);
});

test('a masked Flex card keeps the original searchable in the archive',async t=>{
  const f=await fixture(t);f.hub.setMaskCodes(f.id,{enabled:true});
  f.hub.capture(f.id,'demo-group',normalizeMessage({id:'card',contentType:'FLEX',contentMetadata:{ALT_TEXT:'登入驗證碼 776655',FLEX_JSON:JSON.stringify({type:'bubble',body:{type:'box',contents:[{type:'text',text:'776655'}]}})}}));
  const {message}=f.hub.search(f.actor,{query:'776655'}).results[0];
  assert.equal(message.text,'登入驗證碼 ******\n******');assert.equal(message.card.altText,'登入驗證碼 ******');assert.equal(message.id,'card');
});

test('HTTP, MCP and token-free local responses are masked; only the dashboard session can change the setting',async t=>{
  const f=await fixture(t),root=resolve('.');
  // Port 0 is unknown until listening, and both apps check their Host header, so reserve ports first.
  const {createServer}=await import('node:net'),freePort=async()=>{const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const {port}=s.address();await new Promise(r=>s.close(r));return port;};
  const adminPort=await freePort(),gatewayPort=await freePort(),tunnels=new Tunnels(f.store,f.vault,root,gatewayPort),apps=createApps({hub:f.hub,tunnels,root,adminPort,gatewayPort,requireToken:false});
  const servers=[apps.admin.listen(adminPort,'127.0.0.1'),apps.gateway.listen(gatewayPort,'127.0.0.1')];t.after(()=>{tunnels.close();for(const s of servers){s.closeAllConnections();s.close();}});
  const admin=`http://127.0.0.1:${adminPort}`,base=`http://127.0.0.1:${gatewayPort}`,cookie=(await fetch(admin)).headers.getSetCookie()[0].split(';')[0];
  const path=`/admin/accounts/${f.id}/mask-codes`,json={'Content-Type':'application/json'},session={...json,Cookie:cookie,Origin:admin,'X-Line-Bridge':'dashboard'},body='{"enabled":true}';
  assert.equal((await fetch(admin+path,{method:'PUT',headers:json,body})).status,401);
  assert.equal((await fetch(base+path,{method:'PUT',headers:{...json,Authorization:`Bearer ${f.token}`},body})).status,404);
  assert.equal((await fetch(admin+path,{method:'PUT',headers:session,body:'{"enabled":1}'})).status,400);
  assert.deepEqual(await (await fetch(admin+path,{method:'PUT',headers:session,body})).json(),{enabled:true});
  assert.equal((await (await fetch(`${admin}/admin/state`,{headers:session})).json()).accounts[0].maskCodes,true);
  const call=(name,args)=>fetch(`${base}/mcp`,{method:'POST',headers:{...json,Accept:'application/json, text/event-stream',Authorization:`Bearer ${f.token}`},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}).then(r=>r.json()).then(r=>r.result.content[0].text);
  const room=`${base}/api/v1/accounts/${f.id}`,get=(url,headers={})=>fetch(url,{headers}).then(r=>r.text()),auth={Authorization:`Bearer ${f.token}`};
  for(const reply of [
    await get(`${room}/chats/demo-group/messages`,auth),await get(`${room}/chats/demo-group/messages?fresh=true`),await get(`${room}/events`,auth),await get(`${room}/events`),
    await fetch(`${base}/api/v1/messages/search`,{method:'POST',headers:json,body:'{"query":"驗證碼"}'}).then(r=>r.text()),
    await call('line_read_messages',{accountId:f.id,chatId:'demo-group'}),await call('line_poll_events',{accountId:f.id}),await call('line_search_messages',{query:'驗證碼'})
  ]){assert.match(reply,/驗證碼 \*{6}/);assert.match(reply,/"codesMasked":true/);assert.doesNotMatch(reply,/123456/);}
  for(const url of [`/accounts/${f.id}/chats/demo-group/messages`,`/accounts/${f.id}/events`])assert.match(await get(`${admin}/admin${url}`,session),/驗證碼 123456/);
});

test('the dashboard switch states its limits and saves to the account',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8'),card=source.match(/id="account-mask-codes"[\s\S]*?<\/label>/)[0];
  for(const phrase of ['遮罩驗證碼','盡力','漏','其他數字','圖片','先前'])assert.ok(card.includes(phrase),phrase);
  assert.match(source,/\/mask-codes`,\{method:'PUT'/);
});
